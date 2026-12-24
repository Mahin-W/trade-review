import { HISTORY_RANGES } from '../public/review-contract.js';
import { authenticate, authStatus, handleAuth } from './passkeys.mjs';
import { ReviewError } from './errors.mjs';
import { createDemo, listProposals, decide } from './store.mjs';
import { saveSubscription, sendNotification } from './push.mjs';
import { listResearch } from './research-store.mjs';
import { createResearchMcpHandler } from './research-mcp.mjs';
import { readBrokerStatus } from './broker-status.mjs';
import { readOwnerQuotes, requestedQuoteSymbols } from './owner-quotes.mjs';
import { sanitizeActivationDiagnostic } from './activation-diagnostics.mjs';
import { createWatchdog } from './watchdog.mjs';
import { normalizeManualOrder } from './manual-order.mjs';
import * as cronJobs from './cron-jobs.mjs';
import {readStatusGrid,GRID_TTL} from './status-grid.mjs';

const security = {
  'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()'
};
const json = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{...security,'Content-Type':'application/json; charset=utf-8'}});
function method(request, expected) { if (request.method !== expected) throw new ReviewError(405,'This request method is not supported.'); }
function empty(body) { if (!body || Array.isArray(body) || Object.keys(body).length) throw new ReviewError(400,'This test accepts no trading parameters.'); }
async function bodyJSON(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') throw new ReviewError(415,'Use a JSON request.');
  const reader = request.body?.getReader();
  if (!reader) throw new ReviewError(400,'A JSON body is required.');
  let size = 0;
  const chunks = [];
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 16384) { await reader.cancel(); throw new ReviewError(413,'Request is too large.'); }
    chunks.push(value);
  }
  const buffer = new Uint8Array(size);
  let offset=0;
  for (const chunk of chunks) {buffer.set(chunk,offset);offset+=chunk.length;}
  let value;
  try {value=JSON.parse(new TextDecoder().decode(buffer));} catch {throw new ReviewError(400,'Invalid JSON request.');}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReviewError(400,'A JSON object is required.');
  return value;
}

const liveTradingFactory=async(env,options)=>{
  const {createLiveTradingService}=await import('./live-trading.mjs');
  return createLiveTradingService(env,options);
};
const readPrivatePortfolioReview=async(env,scope)=>{
  const {getPortfolioReview}=await import('./portfolio-review.mjs');
  return getPortfolioReview(env,scope);
};
const readPrivateHoldingDetails=async(env,scope,options)=>{
  const {readHoldingDetails}=await import('./holding-details.mjs');
  return readHoldingDetails(env,scope,options);
};
const readPrivateHoldingHistory=async(env,scope,options)=>{
  const {readHoldingHistory}=await import('./holding-history.mjs');
  return readHoldingHistory(env,scope,options);
};
const readPrivateHoldingOpened=async(env,scope,options)=>{
  const {readHoldingOpened}=await import('./holding-opened.mjs');
  return readHoldingOpened(env,scope,options);
};
const readPrivateOlderBars=async(env,scope,options)=>{
  const {readOlderBars}=await import('./holding-history.mjs');
  return readOlderBars(env,scope,options);
};
const readPrivatePortfolioHistory=async(env,scope,options)=>{
  const {readPortfolioHistory}=await import('./portfolio-history.mjs');
  return readPortfolioHistory(env,scope,options);
};
async function withTradeAccess(result,env,owner){
  if(!result.trading)return result;
  const row=await env.DB.prepare('SELECT enabled FROM claude_trade_access WHERE owner=?').bind(owner).first();
  return {...result,trading:{...result.trading,claudeDraftsEnabled:row?.enabled===1}};
}
async function authorizeMonitor(request,env){
  if(!/^[a-f0-9]{64}$/.test(env.MONITOR_TOKEN_HASH??''))throw new ReviewError(503,'Independent monitoring is not configured.');
  const match=request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/);
  if(!match)throw new ReviewError(401,'A dedicated monitor credential is required.');
  const actual=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(match[1])))].map(n=>n.toString(16).padStart(2,'0')).join('');
  let difference=0;for(let i=0;i<64;i++)difference|=actual.charCodeAt(i)^env.MONITOR_TOKEN_HASH.charCodeAt(i);
  if(difference)throw new ReviewError(401,'The monitor credential is invalid.');
  if(request.headers.has('Origin'))throw new ReviewError(403,'The monitor endpoint is server-only.');
}
export function createHandler({authorize=authenticate,now=Date.now,push=sendNotification,brokerStatus=readBrokerStatus,tradingFactory=liveTradingFactory,watchdogFactory=createWatchdog,portfolioReviewReader=readPrivatePortfolioReview,holdingDetailsReader=readPrivateHoldingDetails,holdingHistoryReader=readPrivateHoldingHistory,holdingOpenedReader=readPrivateHoldingOpened,olderBarsReader=readPrivateOlderBars,portfolioHistoryReader=readPrivatePortfolioHistory,ownerQuoteReader=readOwnerQuotes} = {}) {
  const watchdog=env=>watchdogFactory(env,{now,push});
  // Telemetry must never turn a durable trade result into an apparent failure.
  const observe=async(env,value)=>{try{await watchdog(env).observe(value);}catch{}};
  const notify=async(env,owner,message,kind,subject='')=>{
    let result;try{result=await push(env.DB,owner,env,message);}catch{result={unavailable:true};}
    try{await watchdog(env).recordPush(result,{kind,subject});}catch{}
    return result;
  };
  // D1 triggers enqueue item notifications atomically with the saved item.
  // Cron drains that queue within its bounded query budget; HTTP replay never
  // sends a duplicate item or turns push failure into an ambiguous trade write.
  const queuedNotification=async()=>({queued:true,attempted:false,deliveryConfirmed:false});
  const researchMcp=createResearchMcpHandler({now,tradingFactory,onCreated:queuedNotification,onTradeCreated:queuedNotification,onOperationalFailure:(value,env)=>observe(env,value),onOperationalSuccess:(value,env)=>observe(env,value)});
  // Per isolate: an open Status tab costs one aggregation per five minutes.
  const grids=new WeakMap();
  return async function handle(request,env) {
    const response=await route(request,env),version=env.CF_VERSION_METADATA?.id;
    // Lets an already-open page notice a deploy and reload itself.
    if(version&&new URL(request.url).pathname.startsWith('/api/'))response.headers.set('X-App-Version',version);
    return response;
  };
  async function route(request,env) {
    const url=new URL(request.url);
    try {
      if (url.pathname === '/mcp/research') return await researchMcp(request,env);
      if (!url.pathname.startsWith('/api/')) {
        if (!['GET','HEAD'].includes(request.method)) throw new ReviewError(405,'This request method is not supported.');
        const asset = env.ASSETS ? await env.ASSETS.fetch(request) : new Response('Not found',{status:404});
        const headers = new Headers(asset.headers);
        for (const [key,value] of Object.entries(security)) headers.set(key,value);
        return new Response(asset.body,{status:asset.status,headers});
      }
      if (!env.APP_ORIGIN || !env.DB) throw new ReviewError(503,'Private review storage is not configured yet.');
      if (url.origin !== env.APP_ORIGIN) throw new ReviewError(403,'Use the configured Trade Review address.');
      if (!['GET','POST'].includes(request.method)) throw new ReviewError(405,'This request method is not supported.');
      if(url.pathname.startsWith('/api/monitor/')){
        await authorizeMonitor(request,env);
        if(url.pathname==='/api/monitor/status'){method(request,'GET');return json(await watchdog(env).status());}
        if(url.pathname==='/api/monitor/subscriptions'){
          method(request,'GET');
          const subscriptions=await env.DB.prepare("SELECT id,owner,endpoint,subscription,created_at FROM subscriptions WHERE owner='owner' LIMIT 5").all();
          const cache=await env.DB.prepare('SELECT * FROM push_auth_cache WHERE expires_at>? LIMIT 5').bind(now()).all();
          return json({subscriptions:subscriptions.results,vapidCache:cache.results});
        }
        if(url.pathname==='/api/monitor/heartbeat'){
          method(request,'POST');const heartbeat=await bodyJSON(request);
          if(Object.keys(heartbeat).length){
            if(Object.keys(heartbeat).join(',')!=='readiness')throw new ReviewError(400,'Use the bounded backup readiness report.');
            await watchdog(env).recordBackup(heartbeat.readiness);
          }
          await watchdog(env).observe({component:'backup',ok:true});return json({ok:true});
        }
        throw new ReviewError(404,'This monitor action does not exist.');
      }
      let body;
      if (request.method === 'POST') {
        if (request.headers.get('Origin') !== env.APP_ORIGIN) throw new ReviewError(403,'Open Trade Review to submit this action.');
        body=await bodyJSON(request);
      }
      if (url.pathname === '/api/auth/status') {
        method(request,'GET');
        return json(await authStatus(request,env));
      }
      if (url.pathname.startsWith('/api/auth/')) {
        method(request,'POST');
        const response=await handleAuth(request,env,url.pathname,body);
        const headers=new Headers(response.headers);
        for (const [key,value] of Object.entries(security)) headers.set(key,value);
        return new Response(response.body,{status:response.status,headers});
      }
      const user=await authorize(request,env);
      if (!user?.id) throw new ReviewError(401,'Please sign in to Trade Review.');
      if(url.pathname==='/api/health'){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        return json(await watchdog(env).status());
      }
      if(url.pathname==='/api/health/grid'){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        const at=now();let saved=grids.get(env.DB);
        if(!saved||at-saved.at>=GRID_TTL||at<saved.at){saved={at,grid:await readStatusGrid(env.DB,{at,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID??''})};grids.set(env.DB,saved);}
        return json(saved.grid);
      }
      const portfolioReview=url.pathname.match(/^\/api\/trading\/portfolio-reviews\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/);
      if(portfolioReview){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        return json(await portfolioReviewReader(env,{id:portfolioReview[1],owner:user.id}));
      }
      if(url.pathname==='/api/portfolio/history'){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if([...url.searchParams.keys()].join(',')!=='range'||!HISTORY_RANGES.includes(url.searchParams.get('range')))throw new ReviewError(400,'Choose one supported portfolio-history range.');
        const result=await portfolioHistoryReader(env,{owner:user.id,range:url.searchParams.get('range')},{now});
        const providerFailed=result.coverage?.history==='unavailable'||['TIMEOUT','TRANSPORT_ERROR','PROVIDER_UNAVAILABLE','ACCESS_DENIED','RATE_LIMITED','REDIRECT_BLOCKED','BODY_LIMIT','INVALID_RESPONSE'].includes(result.reason);
        await observe(env,{component:'requests',subject:'api.portfolio',ok:!providerFailed,...(providerFailed?{code:'REQUEST_FAILED'}:{})});return json(result);
      }
      if(url.pathname==='/api/holdings/history'){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if([...url.searchParams.keys()].join(',')!=='range'||!HISTORY_RANGES.includes(url.searchParams.get('range')))throw new ReviewError(400,'Choose one supported price-history range.');
        const result=await holdingHistoryReader(env,{owner:user.id,range:url.searchParams.get('range')},{now});
        await observe(env,{component:'requests',subject:'api.holdings',ok:true});return json(result);
      }
      const holdingOpened=url.pathname.match(/^\/api\/holdings\/([A-Z][A-Z0-9.-]{0,14})\/opened$/);
      if(holdingOpened){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        const result=await holdingOpenedReader(env,{symbol:holdingOpened[1],owner:user.id},{now});
        await observe(env,{component:'requests',subject:'api.holdings',ok:true});
        return json(result);
      }
      const olderBars=url.pathname.match(/^\/api\/holdings\/([A-Z][A-Z0-9.-]{0,14})\/bars$/);
      if(olderBars){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if([...url.searchParams.keys()].sort().join(',')!=='before,range')throw new ReviewError(400,'Request one supported history page.');
        // Not recorded in health: panning asks often and each record is a database write.
        return json(await olderBarsReader(env,{symbol:olderBars[1],owner:user.id,range:url.searchParams.get('range'),before:url.searchParams.get('before')},{now}));
      }
      const holdingDetails=url.pathname.match(/^\/api\/holdings\/([A-Z][A-Z0-9.-]{0,14})\/details$/);
      if(holdingDetails){
        method(request,'GET');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        const result=await holdingDetailsReader(env,{symbol:holdingDetails[1],owner:user.id},{now});
        await observe(env,{component:'requests',subject:'api.holdings',ok:true});
        return json(result);
      }
      if (url.pathname === '/api/trading/claude-access') {
        method(request,'POST');
        if(user.id!=='owner'||Object.keys(body).join(',')!=='enabled'||typeof body.enabled!=='boolean')throw new ReviewError(400,'Choose whether to allow Claude trade drafts.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        const status=await trading.status();
        if(body.enabled&&!status.enabled)throw new ReviewError(409,'Enable cash-only trading before allowing Claude access.');
        await env.DB.prepare('INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at').bind(user.id,body.enabled?1:0,now()).run();
        await observe(env,{component:'requests',subject:'api.settings',ok:true});
        return json(await withTradeAccess({trading:status},env,user.id));
      }
      if (url.pathname === '/api/trading/activate') {
        method(request,'POST');empty(body);
        const trading=await tradingFactory(env,{now,owner:user.id});
        const result=await withTradeAccess(await trading.activate(),env,user.id);
        await observe(env,{component:'requests',subject:'api.settings',ok:true});return json(result);
      }
      if(url.pathname==='/api/trading/enable-shorting'){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');empty(body);
        const trading=await tradingFactory(env,{now,owner:user.id});
        const result=await withTradeAccess(await trading.enableShorting(),env,user.id);
        await observe(env,{component:'requests',subject:'api.settings',ok:true});return json(result);
      }
      if(url.pathname==='/api/trading/pause'){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if(Object.keys(body).sort().join(',')!=='paused,reason'||typeof body.paused!=='boolean'||typeof body.reason!=='string'||body.reason.length<1||body.reason.length>512)throw new ReviewError(400,'Choose whether to pause new orders and give a brief reason.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading.pause(body),env,user.id));
      }
      if(url.pathname==='/api/trading/protection-override'){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if(Object.keys(body).sort().join(',')!=='acknowledge'||body.acknowledge!==true)throw new ReviewError(400,'Confirm that you accept holding an unprotected position.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading.overrideProtectionBlock(body),env,user.id));
      }
      if(url.pathname==='/api/trading/cancel-broker-stop'){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if(Object.keys(body).sort().join(',')!=='brokerOrderId,symbol'||!/^[A-Z][A-Z0-9.-]{0,14}$/.test(body.symbol??'')||!/^[A-Za-z0-9_-]{1,128}$/.test(body.brokerOrderId??''))throw new ReviewError(400,'Name the held symbol and the exact broker stop to cancel.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading.cancelBrokerStop(body),env,user.id));
      }
      if (url.pathname === '/api/trade-intents') {
        if(request.method==='GET'){const trading=await tradingFactory(env,{now,owner:user.id});const result=await withTradeAccess(await trading.list(),env,user.id);await observe(env,{component:'requests',subject:'api.trades',ok:true});return json(result);}
        method(request,'POST');
        if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        const payload=normalizeManualOrder(body,{origin:env.APP_ORIGIN});
        const trading=await tradingFactory(env,{now,owner:user.id});
        const saved=await trading.create(payload);
        return json(await withTradeAccess({...saved,notification:await queuedNotification()},env,user.id),saved.created===false?200:201);
      }
      const tradeDecision=url.pathname.match(/^\/api\/trade-intents\/([a-f0-9-]{36})\/decision$/);
      if(tradeDecision){
        method(request,'POST');
        // restUntil is the owner's own edit of a resting card's hard expiry. It
        // is accepted only alongside an approval; the journal rejects it on any
        // card that is not resting, and binds it into the approval record.
        const decisionFields=Object.keys(body).sort().join(',');
        if(decisionFields!=='decision,payloadHash'&&decisionFields!=='decision,payloadHash,restUntil')throw new ReviewError(400,'Use the exact reviewed hash and an explicit decision.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading.decide(tradeDecision[1],body),env,user.id));
      }
      // Asks the server to continue a pair the owner ALREADY approved. It confers no authority: it sends only a
      // leg that was approved with the parent, after the same journal, window and risk checks, and it is
      // idempotent (one claim per leg). The same owner session, origin and CSRF checks as the decision route apply.
      const pairAdvance=url.pathname.match(/^\/api\/pairs\/([a-f0-9-]{36})\/advance$/);
      if(pairAdvance){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if(Object.keys(body).length)throw new ReviewError(400,'This action takes no input.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading.advancePair(pairAdvance[1],{dispatch:true}),env,user.id));
      }
      const protectiveCancel=url.pathname.match(/^\/api\/trade-intents\/([a-f0-9-]{36})\/cancel-protection$/);
      if(protectiveCancel){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        if(Object.keys(body).sort().join(',')!=='payloadHash,protectionId'||!/^[a-f0-9]{64}$/i.test(body.payloadHash??'')||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.protectionId??''))throw new ReviewError(400,'Use the exact reviewed parent hash and protective order identifier.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading.cancelProtection(protectiveCancel[1],body),env,user.id));
      }
      const tradeControl=url.pathname.match(/^\/api\/trade-intents\/([a-f0-9-]{36})\/(reconcile|recover|cancel)$/);
      if(tradeControl){
        method(request,'POST');if(user.id!=='owner')throw new ReviewError(403,'Owner access is required.');
        const action=tradeControl[2],keys=Object.keys(body).sort().join(',');
        if(typeof body.payloadHash!=='string'||!/^[a-f0-9]{64}$/i.test(body.payloadHash))throw new ReviewError(400,'Use the exact saved review hash.');
        if(action==='recover'){
          const extra=body.action==='acknowledge_discrepancy';
          if(!['verify_terminal','confirm_not_submitted','acknowledge_discrepancy'].includes(body.action)||keys!==(extra?'action,auditId,note,payloadHash':'action,note,payloadHash')||typeof body.note!=='string'||body.note.length<1||body.note.length>512||(extra&&!/^[a-f0-9-]{36}$/.test(body.auditId??'')))throw new ReviewError(400,'Choose a supported recovery action for this exact review and record a note.');
        }else if(keys!=='payloadHash')throw new ReviewError(400,'Use only the exact saved review hash.');
        const trading=await tradingFactory(env,{now,owner:user.id});
        return json(await withTradeAccess(await trading[action](tradeControl[1],body),env,user.id));
      }
      if (url.pathname === '/api/session') {
        method(request,'GET');
        return json({mode:'test',user:{name:user.name},vapidPublicKey:env.VAPID_PUBLIC_KEY || null});
      }
      if (url.pathname === '/api/broker') {
        method(request,'GET');
        const result=await brokerStatus(env,{now});
        if(result.configured!==false)await observe(env,{component:'requests',subject:'api.broker',ok:true});
        return json(result);
      }
      if (url.pathname === '/api/quotes') {
        method(request,'GET');
        const symbols=requestedQuoteSymbols(url.searchParams.get('symbols'));
        const result=await ownerQuoteReader(env,{symbols,owner:user.id},{now});
        await observe(env,{component:'quotes',subject:'api.quotes',ok:true});
        return json(result);
      }
      if (url.pathname === '/api/proposals') {
        method(request,'GET');
        return json({proposals:await listProposals(env.DB,user.id,now())});
      }
      if (url.pathname === '/api/research') {
        method(request,'GET');
        return json({reports:await listResearch(env.DB,user.id,now())});
      }
      if (url.pathname === '/api/demo') {
        method(request,'POST'); empty(body);
        const proposal=await createDemo(env.DB,user.id,now());
        const notification=await notify(env,user.id,{proposalId:proposal.id},'notification',proposal.id);
        return json({proposal,notification},201);
      }
      if (url.pathname === '/api/subscriptions') {
        method(request,'POST');
        if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) throw new ReviewError(503,'Notifications are not configured yet.');
        await saveSubscription(env.DB,user.id,body,now());
        return json({ok:true});
      }
      if (url.pathname === '/api/notifications/test') {
        method(request,'POST'); empty(body);
        return json(await notify(env,user.id,{},'test'));
      }
      const decision = url.pathname.match(/^\/api\/proposals\/([a-f0-9-]{36})\/decision$/);
      if (decision) {
        method(request,'POST');
        if (Object.keys(body).some(k=>!['decision','hash'].includes(k))) throw new ReviewError(400,'Unexpected review fields.');
        return json({proposal:await decide(env.DB,user.id,decision[1],body.hash,body.decision,now())});
      }
      throw new ReviewError(404,'This action does not exist.');
    } catch (error) {
      const status=Number.isInteger(error.status) && error.status>=400 && error.status<500 || error instanceof ReviewError ? error.status : 503;
      if(status>=500&&!url.pathname.startsWith('/api/monitor/')){
        const subject=url.pathname==='/api/broker'?'api.broker':url.pathname.startsWith('/api/portfolio/')?'api.portfolio':url.pathname.startsWith('/api/holdings/')?'api.holdings':url.pathname.startsWith('/api/trade-intents')?'api.trades':url.pathname.startsWith('/api/trading/')?'api.settings':'api.other';
        await observe(env,{component:'requests',subject,ok:false,code:'REQUEST_FAILED'});
      }
      if(url.pathname==='/api/trading/activate'||url.pathname==='/api/trading/enable-shorting'){
        const diagnostic=sanitizeActivationDiagnostic(error.activationDiagnostic);
        return json({error:'Account setting changes could not be confirmed. Refresh before trying again.',...(diagnostic?{activationDiagnostic:diagnostic}:{})},status);
      }
      return json({error:status===503 && !(error instanceof ReviewError) ? 'Trade Review is temporarily unavailable. Refresh before trying again.' : error.message},status);
    }
  }
}

// Only the authenticated decision route may submit a discretionary entry/exit.
// Normal scheduled recovery is lookup-only. The separate protective invocation
// may place only an exact protective stop already authorized by a buy review.
export async function reconcileScheduled(env){
  const trading=await liveTradingFactory(env,{owner:'owner'});
  return trading.reconcileAll();
}
export async function runScheduledChecks(env,{tradingFactory=liveTradingFactory,watchdogFactory=createWatchdog}={}){
  return watchdogFactory(env).runChecks({reconcile:async()=>{
    const trading=await tradingFactory(env,{owner:'owner'});
    return trading.reconcileAll();
  }});
}
export async function runScheduledProtection(env,{tradingFactory=liveTradingFactory}={}){
  const trading=await tradingFactory(env,{owner:'owner'});
  return trading.maintainProtection();
}
// Cron job bodies live in cron-jobs.mjs: the Workers runtime treats every named export of this entry module as a
// handler, so non-handler exports must not be added here. The two dependencies defined in this file are injected.
const runPairAdvance=(env)=>cronJobs.runPairAdvance(env,{tradingFactory:liveTradingFactory});
const runProtectionCron=(env)=>cronJobs.runProtectionCron(env,{protection:runScheduledProtection});
const {PAIR_BARS_CRON,PAIR_ADVANCE_CRON,runPairBarsRefresh}=cronJobs;
export default {fetch:createHandler(),async scheduled(event,env){
  if(event.cron==='*/5 * * * *')await runProtectionCron(env);
  else if(event.cron===PAIR_BARS_CRON)await runPairBarsRefresh(env);
  else if(event.cron===PAIR_ADVANCE_CRON)await runPairAdvance(env);
  else await runScheduledChecks(env);
}};
