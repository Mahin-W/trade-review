import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { database } from './db.mjs';
import { LIVE_POLICY } from '../src/live-risk.mjs';

const module = await import('../src/research-mcp.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes('/src/research-mcp.mjs')) return {};
  throw error;
});
const now = Date.parse('2026-11-16T15:25:00.000Z');
const origin = 'https://review.example.com';
const token = 'research-test-only-' + 'A'.repeat(32);
const tokenHash = createHash('sha256').update(token).digest('hex');
const init = version => ({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:version,capabilities:{},clientInfo:{name:'research-test',version:'1.0.0'}}});
const call = (name,args={}) => ({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}});
const draft = () => ({runKey:'research-20261116T15',title:'Public market research',report:'Public facts and uncertainty. No trade instruction.',asOf:new Date(now).toISOString(),sources:[{title:'Official source',url:'https://www.sec.gov/newsroom'}]});

function request(message, {method='POST',auth=true,headers={},url=origin+'/mcp/research',raw}={}) {
  return new Request(url,{method,headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',...(auth?{Authorization:'Bearer '+token}:{}),...headers},...(!['GET','HEAD'].includes(method)?{body:raw??JSON.stringify(message)}:{})});
}
async function decode(response) {
  const body = await response.text();
  if (!body) return null;
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const line = body.split('\n').find(line=>line.startsWith('data: ') && line.length>6);
    return line?JSON.parse(line.slice(6)):null;
  }
  return JSON.parse(body);
}
function fixture(t, options={}) {
  assert.equal(typeof module.createResearchMcpHandler,'function','The separate research-only MCP handler must exist.');
  const db=database();t.after(()=>db.close());
  const env={DB:db,APP_ORIGIN:origin,RESEARCH_TOKEN_HASH:tokenHash};
  return {db,env,handle:module.createResearchMcpHandler({now:()=>now,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}],...options})};
}

async function leasedDraft(handle,env){
 const result=(await decode(await handle(request(call('start_research_run',{runKey:draft().runKey,scheduledHour:10,attemptKey:'test-attempt'})),env))).result;
 assert.equal(result.isError,false,JSON.stringify(result));
 return {...draft(),runToken:result.structuredContent.receipt.runToken,coverage:{windowStart:result.structuredContent.receipt.coverageWindowStart,windowEnd:new Date(now).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:draft().sources[0].url,accessedAt:new Date(now).toISOString()}]}};
}

test('requires the dedicated bearer before every protocol action; human cookie and setup code do not authorize',async t=>{
  const {handle,env}=fixture(t);
  for(const method of ['POST','GET','OPTIONS','DELETE']) {
    const response=await handle(request(init('2025-11-25'),{method,auth:false,headers:{Cookie:'__Host-trade_session=human', 'X-Setup-Token':token}}),env);
    assert.equal(response.status,401);
    assert.match(response.headers.get('www-authenticate'),/^Bearer /);
    assert.equal(response.headers.get('access-control-allow-origin'),null);
  }
  assert.equal((await handle(request(init('2025-11-25'),{headers:{Authorization:'Bearer '+token+'wrong'}}),env)).status,401);
});

test('fails closed when connector configuration is missing or points to another origin',async t=>{
  const {handle,env}=fixture(t);
  assert.equal((await handle(request(init('2025-11-25')),{...env,RESEARCH_TOKEN_HASH:undefined})).status,503);
  assert.equal((await handle(request(init('2025-11-25')),{...env,DB:undefined})).status,503);
  assert.equal((await handle(request(init('2025-11-25')),{...env,APP_ORIGIN:'http://review.example.com'})).status,503);
  assert.equal((await handle(request(init('2025-11-25'),{url:'https://other.example.com/mcp/research'}),env)).status,403);
});

test('rejects browser origins and never offers a CORS or cookie fallback',async t=>{
  const {handle,env}=fixture(t);
  for(const incoming of [origin,'https://claude.ai','null','https://evil.example']) {
    const response=await handle(request(init('2025-11-25'),{headers:{Origin:incoming}}),env);
    assert.equal(response.status,403);
    assert.equal(response.headers.get('access-control-allow-origin'),null);
  }
});

test('legacy initialize, initialized, tool discovery and ping work without a server session',async t=>{
  const {handle,env}=fixture(t);
  for(const version of ['2025-11-25','2025-06-18']) {
    const initialized=await handle(request(init(version)),env);
    assert.equal(initialized.status,200);
    assert.equal(initialized.headers.get('mcp-session-id'),null);
    const data=await decode(initialized);
    assert.equal(data.result.protocolVersion,version);
    assert.ok(data.result.capabilities.tools);
  }
  const notified=await handle(request({jsonrpc:'2.0',method:'notifications/initialized'},{headers:{'MCP-Protocol-Version':'2025-11-25'}}),env);
  assert.equal(notified.status,202); assert.equal(await notified.text(),'');
  const response=await handle(request({jsonrpc:'2.0',id:3,method:'tools/list'},{headers:{'MCP-Protocol-Version':'2025-11-25'}}),env);
  const list=await decode(response);
  assert.deepEqual(list.result.tools.map(tool=>tool.name).sort(),['complete_research_run','create_research_draft','get_research_draft_status','get_research_policy','start_research_run']);
  const write=list.result.tools.find(tool=>tool.name==='create_research_draft');
  assert.equal(write.annotations.readOnlyHint,false);
  assert.equal(write.annotations.idempotentHint,true);
  assert.equal(write.inputSchema.additionalProperties,false);
  assert.equal((await decode(await handle(request({jsonrpc:'2.0',id:4,method:'ping'}),env))).error,undefined);
});

test('MCP tools expose public policy, a server run key and no portfolio or execution capability',async t=>{
  const {handle,env}=fixture(t);
  const data=await decode(await handle(request(call('get_research_policy')),env));
  assert.equal(data.result.isError,false);
  const policy=data.result.structuredContent;
  assert.equal(policy.mode,'research');assert.match(policy.runKey,/^manual-20261116T15-/);
  assert.equal(policy.timezone,'America/New_York');assert.equal(policy.serverTime,new Date(now).toISOString());
  assert.equal(policy.limits.reportCharacters,12000);assert.equal(policy.limits.sources,12);
  assert.equal(policy.canTrade,false);
  const unsupported=await decode(await handle(request(call('approve_trade')),env));
  assert.ok(unsupported.error || unsupported.result?.isError);
});

test('public research policy exposes the exact drafting universe without broker or private account access',async t=>{
  let brokerCalls=0,privateCalls=0;
  t.mock.method(globalThis,'fetch',async()=>{brokerCalls++;throw Error('Broker access is forbidden in public policy.');});
  const {handle,env,db}=fixture(t,{
    tradingFactory:()=>{privateCalls++;throw Error('Private service access is forbidden in public policy.');},
    calendarForDate:async()=>{brokerCalls++;throw Error('Calendar access is forbidden in public policy.');}
  });
  const original=db.prepare.bind(db);
  db.prepare=sql=>{assert.doesNotMatch(sql,/claude_trade_access|trade_account_bindings|trade_intents|trade_context_receipts/);return original(sql);};
  const data=await decode(await handle(request(call('get_research_policy')),env));
  assert.equal(data.result.isError,false);
  assert.deepEqual(data.result.structuredContent.draftingUniverse,{
    policyVersion:LIVE_POLICY.version,scope:'server_policy_only',
    allowedSymbols:Object.keys(LIVE_POLICY.allowedAssets).sort()
  });
  assert.ok(data.result.structuredContent.draftingUniverse.allowedSymbols.includes('SPY'));
  assert.ok(data.result.structuredContent.draftingUniverse.allowedSymbols.includes('XLE'));
  assert.ok(!data.result.structuredContent.draftingUniverse.allowedSymbols.includes('TQQQ'));
  assert.equal(data.result.structuredContent.canTrade,false);
  assert.equal(brokerCalls,0);assert.equal(privateCalls,0);
});

test('research heartbeat tools reject unsupported success and record bounded failures and verify claimed reports without creating trades',async t=>{
  const {handle,env,db}=fixture(t);
  const runKey=draft().runKey;
  const started=(await decode(await handle(request(call('start_research_run',{runKey,scheduledHour:10,attemptKey:'test-attempt'})),env))).result;
  assert.equal(started.isError,false);assert.equal(started.structuredContent.receipt.status,'STARTED');
  const runToken=started.structuredContent.receipt.runToken;
  const fake=(await decode(await handle(request(call('complete_research_run',{runKey,runToken,outcome:'report_created',reportId:crypto.randomUUID()})),env))).result;
  assert.equal(fake.isError,true);assert.equal(fake.structuredContent.status,409);
  const done=(await decode(await handle(request(call('complete_research_run',{runKey,runToken,outcome:'failed',failureReason:'DATA_UNAVAILABLE'})),env))).result;
  assert.equal(done.isError,false);assert.equal(done.structuredContent.receipt.outcome,'failed');
  const replay=(await decode(await handle(request(call('complete_research_run',{runKey,runToken,outcome:'failed',failureReason:'DATA_UNAVAILABLE'})),env))).result;
  assert.deepEqual(replay.structuredContent.receipt,done.structuredContent.receipt);
  const injected=await decode(await handle(request(call('start_research_run',{runKey,startedAt:'2099-01-01T00:00:00Z',owner:'other'})),env));
  assert.ok(injected.error||injected.result?.isError);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM research_reports').first()).n,0);
});

test('only operational MCP failures trigger a sanitized health hook and hook failure cannot hide the original result',async t=>{
 const observed=[];const {handle,env}=fixture(t,{onOperationalFailure:async(issue,calledEnv)=>{observed.push({issue,calledEnv});throw Error('private monitor details');}});
 await handle(request(call('start_research_run',{runKey:'research-20261116T16',scheduledHour:11,attemptKey:'not-due'})),env);assert.equal(observed.length,0);
 const failingDb={prepare(){throw Error('private database connection');}};
 const failingEnv={...env,DB:failingDb};const response=await handle(request(call('get_research_policy')),failingEnv);
 assert.equal(response.status,503);assert.equal(observed.length,1);assert.deepEqual(observed[0].issue,{component:'requests',subject:'research-protocol',ok:false,code:'REQUEST_FAILED'});assert.equal(observed[0].calledEnv,failingEnv);
 assert.doesNotMatch(await response.text(),/private/);
});

test('policy baseline failures are sanitized, attributed and cannot be hidden by telemetry failures',async t=>{
 const observed=[];const {handle,env,db}=fixture(t,{onOperationalFailure:async value=>{observed.push(value);throw Error('PRIVATE_MONITOR_SENTINEL');}});
 const original=db.prepare.bind(db);
 db.prepare=sql=>{if(sql.includes("kind='scheduled' AND status='COMPLETED'"))throw Error('PRIVATE_BASELINE_SENTINEL');return original(sql);};
 const response=await handle(request(call('get_research_policy')),env),data=await decode(response);
 assert.equal(response.status,200);assert.equal(data.result.isError,true);assert.equal(data.result.structuredContent?.status,503);
 assert.doesNotMatch(JSON.stringify(data),/PRIVATE_|SELECT|research_runs/);
 assert.deepEqual(observed,[{component:'requests',subject:'research-policy',ok:false,code:'REQUEST_FAILED'}]);
});

test('public calls survive a private opt-in lookup outage without changing discovery or private access',async t=>{
 const {handle,env,db}=fixture(t);const original=db.prepare.bind(db);let failed=false,lookups=0;
 await db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(now).run();
 db.prepare=sql=>{if(sql.includes('SELECT enabled FROM claude_trade_access')){lookups++;if(failed)throw Error('PRIVATE_OPT_IN_SENTINEL');}return original(sql);};
 for(const mode of ['legacy','auto']){
  failed=false;
  const client=new Client({name:'catalog-isolation-test',version:'1.0.0'},{versionNegotiation:{mode}});
  const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp/research'),{requestInit:{headers:{Authorization:'Bearer '+token}},fetch:async(input,options)=>handle(new Request(input,options),env)});
  try{
   await client.connect(transport);const before=(await client.listTools()).tools;assert.equal(before.length,10);
   failed=true;lookups=0;
   const policy=await client.callTool({name:'get_research_policy',arguments:{}});assert.equal(policy.isError,false);assert.equal(lookups,0);
   const status=await client.callTool({name:'get_research_draft_status',arguments:{runKey:draft().runKey}});assert.equal(status.isError,false);assert.equal(lookups,0);
   for(const name of ['start_research_run','complete_research_run','create_research_draft']){
    assert.equal((await client.callTool({name,arguments:{}})).isError,true);assert.equal(lookups,0);
   }
   await assert.rejects(client.listTools());
   await assert.rejects(client.callTool({name:'get_trade_proposal_receipt',arguments:{requestKey:'synthetic'}}));
   assert.equal(lookups,2,'discovery/private work must still consult the opt-in and fail closed');
   failed=false;assert.deepEqual((await client.listTools()).tools,before);
  }finally{await client.close();}
 }
 failed=true;
 const denied=await handle(request(call('get_trade_context',{symbols:[]})),env);assert.equal(denied.status,500);assert.doesNotMatch(await denied.text(),/PRIVATE_OPT_IN_SENTINEL/);
});

test('authenticated SDK and semantic input failures are recorded with bounded subjects and no run or private reads',async t=>{
 const observed=[];const {handle,env,db}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
 for(const args of [{runKey:draft().runKey,scheduledHour:10},{runKey:draft().runKey,attemptKey:'missing-hour'}]){
  observed.length=0;const data=await decode(await handle(request(call('start_research_run',args)),env));assert.equal(data.result.isError,true);
  assert.deepEqual(observed.filter(x=>!x.ok),[{component:'requests',subject:'mcp.input.start_research_run',ok:false,code:'CONNECTOR_INPUT_REJECTED'}]);
  assert.equal(observed.some(x=>x.ok&&x.subject==='mcp.input.start_research_run'),false);
 }
 await db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(now).run();
 observed.length=0;
 const data=await decode(await handle(request(call('get_trade_context',{symbols:['PRIVATE_SYMBOL_SENTINEL']})),env));assert.equal(data.result.isError,true);
 assert.deepEqual(observed.filter(x=>!x.ok),[{component:'requests',subject:'mcp.input.get_trade_context',ok:false,code:'CONNECTOR_INPUT_REJECTED'}]);
 assert.doesNotMatch(JSON.stringify(observed),/PRIVATE_SYMBOL_SENTINEL|runKey|runToken/);
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM research_runs').first()).n,0);
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_context_proofs').first()).n,0);
});

test('input recovery is same-tool only and a valid business denial is not a backend failure',async t=>{
 const observed=[];const {handle,env}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
 await decode(await handle(request(call('start_research_run',{})),env));observed.length=0;
 await decode(await handle(request(call('get_research_policy')),env));
 assert.equal(observed.some(x=>x.subject==='mcp.input.start_research_run'&&x.ok),false);
 observed.length=0;
 const denied=(await decode(await handle(request(call('start_research_run',{runKey:'research-20261116T16',scheduledHour:11,attemptKey:'not-due'})),env))).result;
 assert.equal(denied.structuredContent.status,409);assert.equal(observed.some(x=>!x.ok),false);
 assert.ok(observed.some(x=>x.subject==='mcp.input.start_research_run'&&x.ok));
});

test('a pre-insert run persistence failure remains an operational error even when telemetry is unavailable',async t=>{
 const observed=[];const {handle,env,db}=fixture(t,{onOperationalFailure:async value=>{observed.push(value);throw Error('PRIVATE_MONITOR_SENTINEL');},onOperationalSuccess:async()=>{throw Error('PRIVATE_MONITOR_SENTINEL');}});
 db.batch=async()=>{throw Error('PRIVATE_PERSISTENCE_SENTINEL');};
 const data=await decode(await handle(request(call('start_research_run',{runKey:draft().runKey,scheduledHour:10,attemptKey:'write-failure'})),env));
 assert.equal(data.result.isError,true);assert.equal(data.result.structuredContent.status,503);
 assert.doesNotMatch(JSON.stringify(data),/PRIVATE_/);
 assert.deepEqual(observed,[{component:'requests',subject:'research-start',ok:false,code:'REQUEST_FAILED'}]);
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM research_runs').first()).n,0);
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM research_run_attempts').first()).n,0);
});

test('malformed and unsupported authenticated protocol requests are observed without logging caller text',async t=>{
 const observed=[];const {handle,env}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
 const cases=[request(null,{raw:'{PRIVATE_JSON_SENTINEL'}),request(call('PRIVATE_UNKNOWN_TOOL_SENTINEL')),request({jsonrpc:'2.0',id:4,method:'PRIVATE_METHOD_SENTINEL'}),request(init('2025-11-25'),{headers:{'MCP-Protocol-Version':'PRIVATE_VERSION_SENTINEL'}}),request(null,{method:'GET',headers:{Accept:'application/json'}}),request(null,{method:'DELETE'}),request(null,{method:'OPTIONS'}),request(null,{raw:' '.repeat(65537)})];
 for(const incoming of cases){
  observed.length=0;const response=await handle(incoming,env);await decode(response);
  assert.deepEqual(observed.filter(x=>!x.ok),[{component:'requests',subject:'mcp.protocol',ok:false,code:'CONNECTOR_INPUT_REJECTED'}]);
  assert.equal(observed.some(x=>x.subject==='mcp.protocol'&&x.ok),false);assert.doesNotMatch(JSON.stringify(observed),/PRIVATE_/);
 }
 observed.length=0;await decode(await handle(request({jsonrpc:'2.0',id:5,method:'ping'}),env));assert.ok(observed.some(x=>x.subject==='mcp.protocol'&&x.ok));
 observed.length=0;assert.equal((await handle(request(null,{raw:'{PRIVATE_UNAUTHORIZED',auth:false}),env)).status,401);assert.equal(observed.length,0);
});

test('telemetry stops at an SSE terminal result without waiting for the stream to close',async t=>{
 const observed=[];const {handle,env}=fixture(t,{onOperationalFailure:async value=>observed.push(value)});
 const clone=Response.prototype.clone;
 t.mock.method(Response.prototype,'clone',function(){
  const original=clone.call(this);if(!original.headers.get('content-type')?.includes('text/event-stream'))return original;
  const reader=original.body.getReader();
  return new Response(new ReadableStream({async pull(controller){const next=await reader.read();if(!next.done)controller.enqueue(next.value);},cancel(){return reader.cancel();}}),{headers:original.headers});
 });
 let timer;
 try{
  const response=await Promise.race([handle(request(call('start_research_run',{})),env),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Inspection waited for SSE EOF')),800);})]);
  assert.equal((await decode(response)).result.isError,true);
  assert.deepEqual(observed,[{component:'requests',subject:'mcp.input.start_research_run',ok:false,code:'CONNECTOR_INPUT_REJECTED'}]);
 }finally{clearTimeout(timer);}
});

test('a stalled observation clone has a deadline and cannot replace the SDK response',async t=>{
 const {handle,env}=fixture(t);const clone=Request.prototype.clone;let intercepted=false,canceled=false;
 t.mock.method(Request.prototype,'clone',function(){
  if(intercepted)return clone.call(this);intercepted=true;
  return new Request(this.url,{method:'POST',headers:this.headers,duplex:'half',body:new ReadableStream({cancel(){canceled=true;}})});
 });
 let timer;
 try{
  const response=await Promise.race([handle(request(call('get_research_policy')),env),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Inspection deadline was not enforced')),2500);})]);
  assert.equal((await decode(response)).result.isError,false);assert.equal(canceled,true);
 }finally{clearTimeout(timer);}
});

test('a successful unrelated research operation cannot recover a failed run-receipt operation',async t=>{
 const observed=[];const {handle,env,db}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
 const original=db.prepare.bind(db);let failRuns=true;
 db.prepare=sql=>{if(failRuns&&sql.includes('FROM research_runs'))throw Error('private receipt DB failure');return original(sql);};
 const failed=(await decode(await handle(request(call('start_research_run',{runKey:draft().runKey,scheduledHour:10,attemptKey:'one'})),env))).result;
 assert.equal(failed.isError,true);assert.ok(observed.some(x=>x.subject==='research-start'&&x.ok===false));
 observed.length=0;await decode(await handle(request(call('get_research_policy')),env));assert.equal(observed.some(x=>x.subject==='research-start'&&x.ok===true),false);
 failRuns=false;await decode(await handle(request(call('start_research_run',{runKey:draft().runKey,scheduledHour:10,attemptKey:'one'})),env));assert.ok(observed.some(x=>x.subject==='research-start'&&x.ok===true));
});

test('creates one immutable report, returns receipt, and notifies only on the first successful insert',async t=>{
  const calls=[];
  const {handle,env,db}=fixture(t,{onCreated:async(report,calledEnv)=>{calls.push([report,calledEnv]);return {accepted:1,failed:0,removed:0};}});
  const input=await leasedDraft(handle,env);
  const first=await decode(await handle(request(call('create_research_draft',input)),env));
  assert.equal(first.result.isError,false);
  const result=first.result.structuredContent;
  assert.equal(result.created,true);assert.equal(result.receipt.runKey,input.runKey);
  assert.equal(result.notification.accepted,1);assert.equal(result.notification.deliveryConfirmed,false);
  assert.equal(calls.length,1);assert.equal(calls[0][1],env);
  assert.equal(calls[0][0].report,input.report);
  assert.equal('report' in result.receipt,false);
  const repeated=await decode(await handle(request(call('create_research_draft',input)),env));
  assert.equal(repeated.result.structuredContent.created,false);assert.equal(calls.length,1);
  assert.deepEqual(repeated.result.structuredContent.receipt,result.receipt);
  const status=await decode(await handle(request(call('get_research_draft_status',{runKey:input.runKey})),env));
  assert.deepEqual(status.result.structuredContent.receipt,result.receipt);
  assert.equal(status.result.structuredContent.found,true);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM research_reports').first()).n,1);
});

test('a notification failure never reports that durable creation failed or retries the notification',async t=>{
  let attempts=0;
  const {handle,env}=fixture(t,{onCreated:async()=>{attempts++;throw new Error('private push endpoint secret');}});
  const input=await leasedDraft(handle,env);
  const response=await handle(request(call('create_research_draft',input)),env);
  assert.equal(response.status,200);
  const result=(await decode(response)).result;
  assert.equal(result.isError,false);assert.equal(result.structuredContent.created,true);
  assert.equal(result.structuredContent.notification.unavailable,true);
  assert.doesNotMatch(JSON.stringify(result),/private push endpoint secret/);
  await handle(request(call('create_research_draft',input)),env);
  assert.equal(attempts,1);
});

test('same-key changed content is an MCP tool error carrying409 and never sends another notification',async t=>{
  let notifications=0;
  const {handle,env}=fixture(t,{onCreated:async()=>{notifications++;return {};}});
  const input=await leasedDraft(handle,env);
  await handle(request(call('create_research_draft',input)),env);
  const response=await handle(request(call('create_research_draft',{...input,title:'Different report'})),env);
  assert.equal(response.status,200);
  const result=(await decode(response)).result;
  assert.equal(result.isError,true);assert.equal(result.structuredContent.status,409);
  assert.equal(notifications,1);
});

test('rejects malformed fields, excess size, stale evidence and attempted owner injection',async t=>{
  const {handle,env}=fixture(t);
  const input=await leasedDraft(handle,env);
  for(const malformed of [
    {...input,owner:'other'}, {...input,quantity:5}, {...input,report:'x'.repeat(12001)},
    {...input,title:'x'.repeat(121)}, {...input,sources:[]},
    {...input,sources:[{title:'unsafe',url:'javascript:alert(1)'}]},
    {...input,asOf:'2026-11-14T15:25:00.000Z'}, {...input,asOf:'2026-11-16T15:31:00.000Z'}
  ]) {
    const result=await decode(await handle(request(call('create_research_draft',malformed)),env));
    assert.ok(result.error || result.result?.isError,JSON.stringify(malformed));
  }
  const ownerStatus=await decode(await handle(request(call('get_research_draft_status',{runKey:input.runKey,owner:'other'})),env));
  assert.ok(ownerStatus.error || ownerStatus.result?.isError);
});

test('absent draft returns a bounded receipt lookup, not report history',async t=>{
  const {handle,env}=fixture(t);
  const result=(await decode(await handle(request(call('get_research_draft_status',{runKey:draft().runKey})),env))).result;
  assert.equal(result.isError,false);
  assert.deepEqual(result.structuredContent,{found:false,receipt:null});
});

test('malformed JSON, batching, wrong media types and oversized streamed bodies are rejected',async t=>{
  const {handle,env}=fixture(t);
  for(const raw of ['{','[]','null','42']) {
    const response=await handle(request(null,{raw}),env);
    const data=await decode(response);
    assert.ok(response.status>=400 || data?.error,raw);
  }
  assert.equal((await handle(request(init('2025-11-25'),{headers:{'Content-Type':'text/plain'}}),env)).status,415);
  assert.equal((await handle(request(null,{raw:' '.repeat(65537)}),env)).status,413);
  const response=await handle(request(init('2025-11-25'),{headers:{'MCP-Protocol-Version':'not-supported'}}),env);
  assert.equal(response.status,400);
});

test('authenticated GET/DELETE/OPTIONS do not start an unauthenticated browser or SSE session',async t=>{
  const {handle,env}=fixture(t);
  for(const method of ['GET','DELETE','OPTIONS']) {
    const response=await handle(request(null,{method}),env);
    assert.equal(response.status,405);assert.equal(response.headers.get('access-control-allow-origin'),null);
  }
});

test('optional authenticated SSE discovery keeps its secured405 without an unhealthy or false recovery observation',async t=>{
  const observed=[];
  const {handle,env}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
  for(const accept of ['text/event-stream','application/json, text/event-stream','Text/Event-Stream; charset=utf-8']){
    const response=await handle(request(null,{method:'GET',headers:{Accept:accept}}),env);
    assert.equal(response.status,405);assert.equal(response.headers.get('allow'),'POST');
    assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.equal(response.headers.get('referrer-policy'),'no-referrer');assert.equal(response.headers.get('content-security-policy'),"default-src 'none'; frame-ancestors 'none'");
    assert.equal(response.headers.get('access-control-allow-origin'),null);assert.match((await decode(response)).error,/POST requests only/);
    assert.deepEqual(observed,[]);
  }
  assert.equal((await handle(request(null,{method:'GET',auth:false}),env)).status,401);
  assert.equal((await handle(request(null,{method:'GET',headers:{Origin:origin}}),env)).status,403);
  assert.deepEqual(observed,[]);
});

test('authorized request volume is limited; denied tokens never spend the valid writer budget',async t=>{
  const {handle,env}=fixture(t);
  for(let i=0;i<125;i++) assert.equal((await handle(request(call('get_research_policy'),{auth:false}),env)).status,401);
  for(let i=0;i<120;i++) {
    const response=await handle(request(call('get_research_policy')),env);
    assert.equal(response.status,200);
  }
  assert.equal((await handle(request(call('get_research_policy')),env)).status,429);
});

test('unexpected database failures are sanitized and fail closed',async t=>{
  const {handle,env}=fixture(t);
  const broken={...env,DB:{prepare(){throw new Error('database secret diagnostic');}}};
  const response=await handle(request(call('get_research_policy')),broken);
  assert.equal(response.status,503);
  assert.doesNotMatch(await response.text(),/database secret diagnostic/);
});

test('official SDK clients complete both legacy and current stateless lifecycle',async t=>{
  const observed=[];
  const {handle,env}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
  for(const mode of ['legacy','auto']) {
    observed.length=0;
    const client=new Client({name:'sdk-test',version:'1.0.0'},{versionNegotiation:{mode}});
    const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp/research'),{
      requestInit:{headers:{Authorization:'Bearer '+token}},
      fetch:async(input,options)=>handle(new Request(input,options),env)
    });
    try {
      await client.connect(transport);
      assert.equal(client.getProtocolEra(),mode==='auto'?'modern':'legacy');
      const result=await client.listTools();
      assert.equal(result.tools.length,5);
      assert.deepEqual(observed.filter(value=>!value.ok),[],'Normal SDK discovery must not raise a connector input alert.');
      const policy=await client.callTool({name:'get_research_policy',arguments:{}});
      assert.equal(policy.isError,false);
      assert.ok(policy.content.some(item=>item.type==='text' && item.text.includes('manual-20261116T15-')));
      observed.length=0;
      const invalid=await client.callTool({name:'start_research_run',arguments:{runKey:draft().runKey,scheduledHour:10}});
      assert.equal(invalid.isError,true);
      assert.deepEqual(observed.filter(value=>!value.ok),[{component:'requests',subject:'mcp.input.start_research_run',ok:false,code:'CONNECTOR_INPUT_REJECTED'}]);
    } finally {await client.close();}
  }
});

test('the configured subscription refusal is not recorded as an operational failure',async t=>{
 const observed=[];const {handle,env}=fixture(t,{onOperationalFailure:async value=>observed.push(value),onOperationalSuccess:async value=>observed.push(value)});
 // This server is stateless and sets maxSubscriptions:0, so the SDK refuses the
 // client's optional handshake probe with -32603 "Subscription limit reached"
 // under HTTP 200. Treating that configured answer as an outage drove
 // requests/research-protocol to 685 generations of false alarms over three
 // weeks while every run that reached the Worker still completed.
 const envelope={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}};
 const probe=await handle(request(
  {jsonrpc:'2.0',id:11,method:'subscriptions/listen',params:{notifications:['*'],_meta:envelope}},
  {headers:{'MCP-Protocol-Version':'2026-07-28','Mcp-Method':'subscriptions/listen'}}),env);
 const body=await decode(probe);
 assert.equal(probe.status,200);
 assert.equal(body.error?.code,-32603,'The stateless server must still refuse the optional subscription.');
 assert.deepEqual(observed.filter(x=>!x.ok),[],'A configured refusal must not open a health incident.');
 assert.equal(observed.some(x=>x.subject==='research-protocol'&&x.ok),false,'A refused probe proves neither failure nor recovery.');
 // The guard is scoped to that one method/code pair: a genuine backend fault on
 // a real tool call is still recorded.
 observed.length=0;
 const {handle:broken,env:brokenEnv,db}=fixture(t,{onOperationalFailure:async value=>observed.push(value)});
 db.batch=async()=>{throw Error('PRIVATE_PERSISTENCE_SENTINEL');};
 await decode(await broken(request(call('start_research_run',{runKey:draft().runKey,scheduledHour:10,attemptKey:'still-observed'})),brokenEnv));
 assert.ok(observed.some(x=>!x.ok&&x.code==='REQUEST_FAILED'),'A real failure must still be observed.');
});

test('an honest overrun passes the tool boundary that used to reject it',async t=>{
  // The MCP input schema bounded searches at 6 -- exactly one over the budget
  // of 5 -- so the 13:00 slot on 2026-12-01, which searched 6 times and said
  // so, was refused here before any server rule ran and lost an hour of
  // research that had already been paid for. A boundary that rejects an honest
  // number cannot claw back the work behind it; it only destroys the output and
  // pays better for a smaller lie. It now sits at the edge of plausibility.
  const {handle,env}=fixture(t);
  const input=await leasedDraft(handle,env);
  const absurd=(await decode(await handle(request(call('create_research_draft',{...input,coverage:{...input.coverage,searches:51}})),env))).result;
  assert.equal(absurd.isError,true,'an implausible count is still refused at the boundary');
  const over=(await decode(await handle(request(call('create_research_draft',{...input,coverage:{...input.coverage,searches:7}})),env))).result;
  assert.equal(over.isError,false,JSON.stringify(over));
  assert.equal(over.structuredContent.receipt.runKey,input.runKey);
});
