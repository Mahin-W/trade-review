import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import * as z from 'zod/v4';
import { ReviewError } from './errors.mjs';
import { RESEARCH_LIMITS, createResearch, getResearchStatus, consumeResearchRequest } from './research-store.mjs';
import { registerTradeTools } from './trade-mcp.mjs';
import { createResearchRuns, createResearchRunGuard, scheduledResearchSlot, manualResearchRunKey, validResearchRunKey } from './research-runs.mjs';
import { createAlpacaClient } from './alpaca.mjs';
import { LIVE_POLICY } from './live-risk.mjs';

// SDK 2.x serves modern stateless discovery and the 2025 Streamable HTTP
// handshake from one tool definition. This module is not mounted automatically.
// https://ts.sdk.modelcontextprotocol.io/v2/serving/web-standard.html
const OWNER = 'owner';
const BODY_LIMIT = 65_536;
const PROTOCOLS = new Set(['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
const PUBLIC_TOOL_NAMES = new Set(['get_research_policy','start_research_run','complete_research_run','create_research_draft','get_research_draft_status']);
const TOOL_NAMES = new Set([...PUBLIC_TOOL_NAMES,'get_trade_context','create_trade_proposal','get_trade_proposal_receipt','get_market_data','get_pair_signals']);
const CLIENT_PROTOCOL_ERRORS = new Set([-32700,-32600,-32601,-32602]);
// This server is stateless, so it configures maxSubscriptions:0 and the SDK
// answers subscriptions/listen with -32603 "Subscription limit reached". That
// refusal is the configured answer to an optional capability the client probes
// at handshake -- not an outage. Classifying it as one drove
// requests/research-protocol to 685 generations of false alarms over three
// weeks while every run that reached the Worker still completed. Like the
// optional SSE GET probe above, it proves neither failure nor recovery.
const SUBSCRIPTION_METHODS = new Set(['subscriptions/listen','subscriptions/acknowledged']);
const INTERNAL_ERROR = -32603;
const configuredSubscriptionRefusal = (method,error) =>
  SUBSCRIPTION_METHODS.has(method) && error?.code===INTERNAL_ERROR;
const encoder = new TextEncoder();
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
};
const keySchema = z.string().max(80).refine(validResearchRunKey);
const leaseFields = {runKey:keySchema,runToken:z.string().uuid()};
const policySchema = z.strictObject({scheduledHour:z.number().int().min(9).max(15).optional()});
const startSchema = z.strictObject({runKey:keySchema,scheduledHour:z.number().int().min(9).max(15).optional(),attemptKey:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/)});
// These bounds are the OUTER edge of a plausible run, not the budget. They sat
// one over the budget (6 searches against 5) until 2026-12-01, when the 13:00
// slot declared the truth, was refused here, and lost an hour of research that
// had already been paid for. A boundary that rejects an honest number cannot
// claw back the work that produced it -- it can only destroy the output and
// reward a smaller lie. The budget lives in the prompts and an overrun is
// recorded by src/research-runs.mjs; these numbers only keep nonsense out.
const coverageSchema = z.strictObject({windowStart:z.string().max(24),windowEnd:z.string().max(24),searches:z.number().int().min(0).max(50),sourceOpens:z.number().int().min(0).max(50),unavailableSources:z.number().int().min(0).max(50),sources:z.array(z.strictObject({url:z.string().max(2048),accessedAt:z.string().max(24)})).min(1).max(RESEARCH_LIMITS.sources)});
const draftSchema = z.strictObject({
  ...leaseFields,coverage:coverageSchema,
  title: z.string().min(1).max(RESEARCH_LIMITS.titleCharacters),
  report: z.string().min(1).max(RESEARCH_LIMITS.reportCharacters),
  asOf: z.string().max(24),
  sources: z.array(z.strictObject({
    title: z.string().min(1).max(RESEARCH_LIMITS.sourceTitleCharacters),
    url: z.string().min(1).max(RESEARCH_LIMITS.sourceUrlCharacters),
    publishedAt: z.string().max(24).optional()
  })).min(1).max(RESEARCH_LIMITS.sources)
});
const statusSchema = z.strictObject({runKey:keySchema});
const completionSchema=z.strictObject({...leaseFields,outcome:z.enum(['report_created','no_material_change','market_closed','failed']),reportId:z.string().uuid().optional(),coverage:coverageSchema.optional(),failureReason:z.enum(['USAGE_LIMIT','TOOL_LIMIT','SOURCE_UNAVAILABLE','DATA_UNAVAILABLE','TIMEOUT','CANCELED','OTHER']).optional()});
const annotations = readOnly => ({readOnlyHint:readOnly,destructiveHint:false,idempotentHint:true,openWorldHint:false});

function secured(response) {
  const securedHeaders = new Headers(response.headers);
  for (const [key,value] of Object.entries(headers)) securedHeaders.set(key,value);
  // This is a cloud-to-cloud credential, never a browser/CORS API.
  for (const key of [...securedHeaders.keys()]) if (key.startsWith('access-control-')) securedHeaders.delete(key);
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers:securedHeaders});
}
function failure(status,message) {
  const extra = status===401 ? {'WWW-Authenticate':'Bearer realm="research-only"'} : status===405 ? {Allow:'POST'} : status===429 ? {'Retry-After':'60'} : {};
  return secured(new Response(JSON.stringify({error:message}),{status,headers:{'Content-Type':'application/json',...extra}}));
}
// Observe the SDK's actual JSON/SSE result, including errors emitted before a
// tool callback. Never persist the envelope or arbitrary caller-controlled text.
// Clones are bounded independently of the SDK's request-body limit.
async function envelope(message) {
  let reader,timer,done=false;
  try {
    reader=message.body?.getReader();if(!reader)return null;
    const deadline=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1000);});
    const sse=message.headers.get('content-type')?.includes('text/event-stream'),decoder=new TextDecoder();
    let bytes=0,text='',lines=0;
    while(true){
      const next=await Promise.race([reader.read(),deadline]);if(next===null)return null;
      if(next.done){done=true;break;}
      bytes+=next.value.byteLength;if(bytes>BODY_LIMIT*2)return null;
      text+=decoder.decode(next.value,{stream:true});
      if(sse){
        let end;
        while((end=text.indexOf('\n',lines))!==-1){
          const line=text.slice(lines,end);lines=end+1;
          if(line.startsWith('data: ')){try{const value=JSON.parse(line.slice(6));if(value.result!==undefined||value.error!==undefined)return value;}catch{}}
        }
      }
    }
    if(!sse)return JSON.parse(text+decoder.decode());
  }catch{/* Observation must not change the SDK response. */}
  finally{clearTimeout(timer);if(reader&&!done)void reader.cancel().catch(()=>{});}
  return null;
}
async function authorize(request,env) {
  let origin;
  try {origin=new URL(env.APP_ORIGIN);} catch {throw new ReviewError(503,'Research connector is not configured.');}
  if (origin.protocol!=='https:' || origin.origin!==env.APP_ORIGIN || !env.DB ||
      typeof env.RESEARCH_TOKEN_HASH!=='string' || !/^[a-f0-9]{64}$/i.test(env.RESEARCH_TOKEN_HASH)) {
    throw new ReviewError(503,'Research connector is not configured.');
  }
  const match=request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/i);
  if (!match) throw new ReviewError(401,'A dedicated research connector bearer credential is required.');
  const actual=[...new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(match[1])))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  const expected=env.RESEARCH_TOKEN_HASH.toLowerCase();
  let difference=0;
  for(let i=0;i<actual.length;i++) difference|=actual.charCodeAt(i)^expected.charCodeAt(i);
  if(difference) throw new ReviewError(401,'The research connector credential is invalid.');
  if(new URL(request.url).origin!==origin.origin || request.headers.has('Origin')) {
    throw new ReviewError(403,'Only the configured cloud research endpoint is allowed.');
  }
}

const result = (value,isError=false) => ({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError});
function receipt(report) {
  return {id:report.id,runKey:report.runKey,mode:'research',asOf:report.asOf,createdAt:report.createdAt,contentHash:report.contentHash};
}
function toolFailure(error) {
  const known=error instanceof ReviewError;
  return result({status:known?error.status:503,error:known?error.message:'Research storage is temporarily unavailable. No successful receipt was obtained.'},true);
}
function notificationResult(value) {
  const count=key=>Number.isSafeInteger(value?.[key]) && value[key]>=0 ? Math.min(value[key],5) : 0;
  return {queued:true,attempted:true,accepted:count('accepted'),failed:count('failed'),removed:count('removed'),unavailable:value?.unavailable===true,deliveryConfirmed:false};
}
function policy(now,input,baseline) {
  const slot=input.scheduledHour===undefined?{runKey:manualResearchRunKey(now),scheduledHour:null,slotAt:new Date(now).toISOString()}:scheduledResearchSlot(now,input.scheduledHour);
  return {
    mode:'research',schemaVersion:1,canTrade:false,
    serverTime:new Date(now).toISOString(),timezone:'America/New_York',
    localDate:new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(now),
    ...slot,runKeyTimezone:'UTC',priorCoverage:baseline,
    draftingUniverse:{policyVersion:LIVE_POLICY.version,scope:'server_policy_only',allowedSymbols:Object.keys(LIVE_POLICY.allowedAssets).sort()},
    runKeyRule:'Scheduled tasks must supply their configured scheduledHour. This key identifies the intended Eastern slot, not delayed execution time. No scheduledHour creates a separate manual namespace. Start with a unique stable attemptKey; stop if alreadyComplete or another attempt owns the slot.',
    runReceiptRule:'Start returns runToken and official calendar. Supply runKey/runToken on every data/context/write call. Leases last at most 30 minutes, with two attempts per slot and shared budgets; at most two new manual runs per UTC hour. Save public research plus coverage before any private account context; after private access no more public market/report work. Complete with report_created and its saved ID, supported no_material_change coverage, server-confirmed market_closed, or failed with a bounded reason. Source access/publication claims remain model-reported and unverified.',
    limits:RESEARCH_LIMITS,
    sourceRule:`Every report needs at least ${RESEARCH_LIMITS.minSources} independent, successfully loaded sources. If a page fails (403, paywall, timeout, empty), replace it with another source. A run may list up to ${RESEARCH_LIMITS.runSources} sources from up to ${RESEARCH_LIMITS.runSourceOpens} opens. Prefer pages that reliably load: federalreserve.gov, sec.gov, agency release pages, issuer investor relations, press-release wires; BEA/BLS schedule pages and live blogs often fail.`,
    instructions:'Public-market research only. Save sourced plain text without account facts, order fields or execution instructions. No approval or brokerage action is available. Sources are stored as evidence links and never fetched by this gateway. Draft storage is not human approval or confirmed notification delivery.'
  };
}

export function createResearchMcpHandler({onCreated,now=Date.now,tradingFactory,onTradeCreated,onOperationalFailure,onOperationalSuccess,calendarForDate,runGuard}={}) {
  return async function handleResearchMcp(request,env) {
    // requests/research-protocol reached generation 639 -- roughly that many
    // fail-then-recover cycles -- while every scheduled run kept completing and
    // nothing was reproducible from outside. The incident recorded THAT it
    // failed and never WHY, so the cause stayed invisible for weeks. This logs
    // the reason before recording it: bounded, no credential, no request body.
    const observeFailure=async(error,subject='research-protocol',origin=null)=>{
      const status=error instanceof ReviewError?error.status:503;
      if(status<500||!onOperationalFailure)return;
      try{console.log(JSON.stringify({event:'research_protocol_failed',subject,origin,status,
        name:error?.name??null,message:String(error?.message??'').slice(0,300)}));}catch{/* Diagnostics never change the outcome. */}
      try{await onOperationalFailure({component:'requests',subject,ok:false,code:'REQUEST_FAILED'},env);}catch{/* Monitoring cannot hide the original failure. */}
    };
    const observeSuccess=async subject=>{if(onOperationalSuccess)try{await onOperationalSuccess({component:'requests',subject,ok:true},env);}catch{/* Do not replace a durable result. */}};
    const observeInput=async(ok,subject='mcp.protocol')=>{
      if(ok)return observeSuccess(subject);
      if(onOperationalFailure)try{await onOperationalFailure({component:'requests',subject,ok:false,code:'CONNECTOR_INPUT_REJECTED'},env);}catch{/* Keep the original client error. */}
    };
    const successfulTool=async(subject,value)=>{await observeSuccess(subject);return result(value);};
    const failedTool=async(error,subject)=>{await observeFailure(error,subject);return toolFailure(error);};
    try {
      // Every protocol request, including discovery and unsupported methods,
      // authenticates separately. Human session/setup credentials are not read.
      await authorize(request,env);
      if(request.method!=='POST'){
        // Streamable HTTP clients may probe the optional server SSE channel.
        // A stateless server's 405 is expected; it proves neither failure nor recovery.
        const optionalSse=request.method==='GET'&&(request.headers.get('Accept')??'').split(',').some(type=>type.split(';',1)[0].trim().toLowerCase()==='text/event-stream');
        if(!optionalSse)await observeInput(false);
        return failure(405,'This research endpoint accepts MCP POST requests only.');
      }
      const version=request.headers.get('MCP-Protocol-Version');
      if(version && !PROTOCOLS.has(version)){await observeInput(false);return failure(400,'Unsupported MCP protocol version.');}
      const currentTime=now();
      await consumeResearchRequest(env.DB,OWNER,currentTime);
      const incoming=await envelope(request.clone());
      const inputSubject=incoming?.method==='tools/call'&&TOOL_NAMES.has(incoming.params?.name)?`mcp.input.${incoming.params.name}`:'mcp.protocol';
      const publicCall=incoming?.method==='tools/call'&&PUBLIC_TOOL_NAMES.has(incoming.params?.name);
      let invoked=null;
      const handler=createMcpHandler(async()=>{
        const server=new McpServer({name:'trade-review-research',version:'1.0.0'}, {jsonSchemaValidator:new CfWorkerJsonSchemaValidator()});
        const register=server.registerTool.bind(server);
        server.registerTool=(name,definition,callback)=>register(name,definition,async(...args)=>{
          // The SDK invokes this only after its unchanged schema validates.
          invoked=name;
          const value=await callback(...args);
          const valid=!(value?.isError&&value.structuredContent?.status===400);
          await observeInput(valid,TOOL_NAMES.has(name)?`mcp.input.${name}`:'mcp.protocol');
          if(valid)await observeSuccess('research-protocol');
          return value;
        });
        const runs=createResearchRuns(env.DB,{now,portfolioEnv:env,calendarForDate:calendarForDate??(date=>createAlpacaClient({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:'live',now}).getCalendar(date,date))});
        server.registerTool('get_research_policy',{
          description:'Read public research policy and prior coverage counts. Scheduled tasks supply their configured Eastern hour9–15 for a stable intended slot; omission creates a separate manual run key. This does not read account data.',
          inputSchema:policySchema,annotations:annotations(true)
        },async input=>{try{return await successfulTool('research-policy',policy(currentTime,input,await runs.baseline()));}catch(error){return failedTool(error,'research-policy');}});
        server.registerTool('start_research_run',{
          description:'Record a scheduled research run starting, using server time and a stable hourly run key. Repeating a key returns the original receipt and does not refresh its time. No trade is proposed or executed.',
          inputSchema:startSchema,annotations:annotations(false)
        },async input=>{try{return successfulTool('research-start',{receipt:await runs.start(input)});}catch(error){return failedTool(error,'research-start');}});
        server.registerTool('complete_research_run',{
          description:'Record the immutable terminal research outcome, including no material change or failure. A report_created outcome requires the actual saved report receipt ID for this run. No trade is approved or executed.',
          inputSchema:completionSchema,annotations:annotations(false)
        },async input=>{try{return successfulTool('research-complete',{receipt:await runs.complete(input)});}catch(error){return failedTool(error,'research-complete');}});
        server.registerTool('create_research_draft',{
          description:'Store one immutable sourced research report for human reading. This cannot approve or execute a trade. Reuse the identical run key and content after an uncertain response.',
          inputSchema:draftSchema,annotations:annotations(false)
        },async input=>{
          try {
            const {runToken,coverage,...draft}=input;
            const saved=await createResearch(env.DB,OWNER,draft,currentTime,{lease:input,beforeCreate:()=>runs.prepareReport(input)});
            await runs.recordReport(input,saved.report);
            let notification={queued:true,attempted:false,deliveryConfirmed:false};
            if(saved.created && onCreated) {
              // The SQL outbox trigger committed with the report. This optional
              // hook may dispatch that outbox; it must not send directly.
              try {notification=notificationResult(await onCreated(saved.report,env));}
              catch {notification={queued:true,attempted:true,unavailable:true,deliveryConfirmed:false};}
            }
            return successfulTool('research-create',{receipt:receipt(saved.report),created:saved.created,notification});
          } catch(error) {return failedTool(error,'research-create');}
        });
        server.registerTool('get_research_draft_status',{
          description:'Look up the receipt for one owner research run key after an uncertain submission. Does not return report content, other owners, or approval state.',
          inputSchema:statusSchema,annotations:annotations(true)
        },async input=>{
          try {
            const stored=await getResearchStatus(env.DB,OWNER,input.runKey,currentTime);
            return successfulTool('research-status',{found:stored!==null,receipt:stored});
          } catch(error) {return failedTool(error,'research-status');}
        });
        // Only exact public calls avoid unrelated private-access storage. All
        // discovery and private/unknown requests retain the full fail-closed
        // catalog path; an opt-in lookup failure never advertises fewer tools.
        if(!publicCall)await registerTradeTools(server,{env,now,tradingFactory,onCreated:onTradeCreated,onOperationalFailure,onOperationalSuccess,runGuard:runGuard??createResearchRunGuard(env.DB,{now,portfolioEnv:env})});
        return server;
      },{legacy:'stateless',maxRequestBodySize:BODY_LIMIT,maxSubscriptions:0,keepAliveMs:0});
      const response=await handler.fetch(request);
      const outgoing=await envelope(response.clone());
      if(response.status>=500)await observeFailure(new ReviewError(response.status,'Research protocol failed.'),'research-protocol',`http-${response.status}:${incoming?.method??'unknown'}`);
      else if(response.status>=400||CLIENT_PROTOCOL_ERRORS.has(outgoing?.error?.code)||(!invoked&&outgoing?.result?.isError))await observeInput(false,inputSubject);
      else if(configuredSubscriptionRefusal(incoming?.method,outgoing?.error)){/* Configured refusal of an optional capability. */}
      else if(outgoing?.error)await observeFailure(new ReviewError(503,'Research protocol failed.'),'research-protocol',
        `envelope:${incoming?.method??'unknown'}:code=${outgoing.error?.code??'none'}:${String(outgoing.error?.message??outgoing.error).slice(0,80)}`);
      else if(!invoked&&(outgoing||response.status===202)){await observeInput(true);await observeSuccess('research-protocol');}
      return secured(response);
    } catch(error) {
      await observeFailure(error,'research-protocol','handler-threw');
      return failure(error instanceof ReviewError?error.status:503,error instanceof ReviewError?error.message:'Research connector is temporarily unavailable.');
    }
  };
}
