// Native workerd/D1 fixture. All outbound IO is intercepted, keys are synthetic,
// and the only allowed POST destination is this test's generic push collector.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';

const times={start:'2026-11-16T13:59:00Z',missed:'2026-11-16T14:26:00Z',complete:'2026-11-16T14:27:00Z',replay:'2026-11-16T14:28:00Z',recovered:'2026-11-16T14:28:00Z',unknown:'2026-11-16T14:29:00Z',unknownAgain:'2026-11-16T14:30:00Z',confirmed:'2026-11-16T14:31:00Z',holiday:'2026-12-25T15:30:00Z'};
const source=`
import {createWatchdog} from './src/watchdog.mjs';
import {createResearchRuns,createResearchRunGuard} from './src/research-runs.mjs';
import {createPortfolioReview} from './src/portfolio-review.mjs';
import {createResearch} from './src/research-store.mjs';
import {createAlpacaClient} from './src/alpaca.mjs';
import {runScheduledChecks} from './src/worker.mjs';
const times=${JSON.stringify(times)};
const id='11111111-1111-4111-8111-111111111111';
export default {async fetch(request,env){
 const operation=new URL(request.url).pathname.slice(1);if(!Object.hasOwn(times,operation))return new Response('Not found',{status:404});
 const at=Date.parse(times[operation]),now=()=>at;
 if(operation==='complete'||operation==='replay'){
  const runs=createResearchRuns(env.DB,{now,portfolioEnv:env,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]});
  const runKey='research-20261116T14';
  if(operation==='replay'){const row=await env.DB.prepare('SELECT run_token,report_id FROM research_run_attempts WHERE run_key=?').bind(runKey).first();return Response.json(await runs.complete({runKey,runToken:row.run_token,outcome:'report_created',reportId:row.report_id}));}
  const lease=await runs.start({runKey,scheduledHour:9,attemptKey:'native-brief'}),stamp=new Date(at).toISOString();
  const input={runKey,runToken:lease.runToken,asOf:stamp,title:'Synthetic',report:'Synthetic fixture only.',sources:[{title:'SEC',url:'https://www.sec.gov/'}],coverage:{windowStart:lease.coverageWindowStart,windowEnd:stamp,searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:'https://www.sec.gov/',accessedAt:stamp}]}};
  const {runToken,coverage,...draft}=input,saved=await createResearch(env.DB,'owner',draft,at,{beforeCreate:()=>runs.prepareReport(input)});await runs.recordReport(input,saved.report);
  await env.DB.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?) ON CONFLICT(owner) DO UPDATE SET enabled=1,updated_at=excluded.updated_at").bind(at).run();
  await createResearchRunGuard(env.DB,{now,portfolioEnv:env})({...input,symbols:[]},{operation:'context'});
  await createPortfolioReview(env,{...input,context:{asOf:stamp,positions:[]}},{now,readMarket:async()=>{throw Error('Empty fixture portfolio must not fetch market data');}});
  return Response.json(await runs.complete({runKey,runToken,outcome:'report_created',reportId:saved.report.id}));
 }
 const push=async(_db,owner,_env,message)=>{
  if(owner!=='owner')throw Error('unexpected owner');
  const response=await fetch('https://push-fixture.invalid/health',{method:'POST',redirect:'manual',headers:{'Content-Type':'application/json'},body:JSON.stringify(message)});
  if(response.status!==201)throw Error('fixture push failed');
  return {accepted:1,failed:0,removed:0};
 };
 const factory=options=>createAlpacaClient({...options,now});
 const watchdogFactory=options=>createWatchdog(options,{now,clientFactory:factory,push});
 const tradingFactory=async()=>({async reconcileAll(){return {intents:operation.startsWith('unknown')?[{id,state:'UNKNOWN',updatedAt:new Date(at).toISOString()}]:operation==='confirmed'?[{id,state:'ACKNOWLEDGED'}]:[]};}});
 // Run the tick exactly as the scheduled handler does -- which discards the
 // return and never builds the health page -- then read the page separately,
 // the way the owner's /api/health does. Asking runScheduledChecks for the
 // payload would have this check exercise a shape production never runs.
 const discarded=await runScheduledChecks(env,{watchdogFactory,tradingFactory});
 if(discarded!==undefined)throw Error('the scheduled tick must not build the health page');
 return Response.json(await watchdogFactory(env).status());
}};
`;
const root=fileURLToPath(new URL('../',import.meta.url));
const bundle=await build({stdin:{contents:source,resolveDir:root,sourcefile:'watchdog-native-fixture.mjs'},bundle:true,write:false,format:'esm',platform:'browser'});
let current='start';const outbound=[],pushes=[],reports=[];
const account={id:'synthetic-watchdog-account',status:'ACTIVE',currency:'USD',cash:'1000',equity:'2000',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false,short_market_value:'0'};
const intercept=async request=>{
 const url=new URL(request.url);outbound.push({origin:url.origin,path:url.pathname,method:request.method});
 if(url.origin==='https://push-fixture.invalid'&&url.pathname==='/health'){
  assert.equal(request.method,'POST');const message=await request.json();
  if(message.researchId){assert.deepEqual(Object.keys(message),['researchId']);reports.push(message);return new Response(null,{status:201});}
  assert.deepEqual(Object.keys(message).sort(),['healthAlertId','healthComponent','healthState']);assert.match(message.healthAlertId,/^[a-f0-9-]{36}$/);assert.ok(['problem','recovered'].includes(message.healthState));assert.ok(['research','order'].includes(message.healthComponent));
  assert.equal(request.headers.has('APCA-API-KEY-ID'),false);pushes.push(message);return new Response(null,{status:201});
 }
 // No unrecognized host or path reaches a real network fallback.
 assert.equal(url.origin,'https://api.alpaca.markets');assert.equal(request.method,'GET');
 assert.equal(request.headers.get('APCA-API-KEY-ID'),'synthetic-watchdog-key');
 switch(url.pathname){
  case '/v2/account':return Response.json(account);
  case '/v2/account/configurations':return Response.json({max_margin_multiplier:'1',no_shorting:true});
  case '/v2/clock':return Response.json({is_open:false,timestamp:times[current],next_open:'2026-12-28T14:30:00Z',next_close:'2026-12-28T21:00:00Z'});
  case '/v2/calendar':{
   const date=new Date(times[current]).toISOString().slice(0,10);assert.equal(url.searchParams.get('start'),date);assert.equal(url.searchParams.get('end'),date);
   return Response.json(current==='holiday'?[]:[{date,open:'09:30',close:'16:00'}]);
  }
  default:throw Error('Unexpected intercepted broker endpoint.');
 }
};
const mf=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,workers:[{
 name:'isolated-watchdog',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-11-15',d1Databases:['DB'],outboundService:intercept,
 bindings:{APP_ORIGIN:'https://review.example.com',ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'synthetic-watchdog-key',ALPACA_READ_SECRET:'synthetic-watchdog-secret',ALPACA_EXPECTED_ACCOUNT_ID:account.id}
}]}));
try{
 const db=await mf.getD1Database('DB'),migrations=new URL('../migrations/',import.meta.url);
 for(const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort())for(const sql of unstable_splitSqlQuery(readFileSync(new URL(file,migrations),'utf8')))await db.prepare(sql).run();
 await db.prepare("INSERT INTO subscriptions VALUES('fixture-device','owner','https://web.push.apple.com/fixture','{}',?)").bind(Date.parse(times.start)).run();
 const call=async operation=>{current=operation;const response=await mf.dispatchFetch('https://isolated.invalid/'+operation);assert.equal(response.status,200);return response.json();};
 assert.equal((await call('start')).healthy,true);assert.equal(pushes.length,0);
 const missed=await call('missed');assert.equal(missed.healthy,false);assert.equal(pushes.length,1);assert.equal(pushes[0].healthState,'problem');
 await call('missed');assert.equal(pushes.length,1,'repeat cron must not resend the accepted generation');
 const receipt=await call('complete');assert.equal(receipt.outcome,'report_created');assert.deepEqual(await call('replay'),receipt,'terminal receipt replay must not refresh completion');
 await call('recovered');const recovered=await call('recovered');assert.equal(recovered.healthy,true);assert.equal(reports.length,1);
 // Recovery is recorded in health, never pushed: only a problem raises an alert.
 assert.equal(pushes.length,1,'a self-recovery adds no alert');assert.equal(pushes.every(x=>x.healthState==='problem'),true);
 assert.equal(outbound.filter(x=>x.path==='/v2/calendar').length,1,'the successful daily market calendar is cached');
 const unknown=await call('unknown'),first=unknown.incidents.find(x=>x.kind==='order').firstSeenAt;
 assert.equal((await call('unknownAgain')).incidents.find(x=>x.kind==='order').firstSeenAt,first);
 assert.equal((await call('confirmed')).incidents.some(x=>x.kind==='order'&&!x.resolvedAt),false);
 const count=pushes.length,holiday=await call('holiday');assert.equal(holiday.healthy,true);assert.equal(pushes.length,count,'official holiday must not create missing research alerts');
 assert.equal(holiday.lastPush.deliveryConfirmed,false);assert.doesNotMatch(JSON.stringify(holiday),/synthetic-watchdog/);
 assert.ok(outbound.every(x=>x.method==='GET'||x.origin==='https://push-fixture.invalid'),'cron never submits, changes or cancels broker orders');
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,0);
 console.log('PASS: native workerd/D1 scheduled watchdog, fixed-origin broker GETs, immutable research receipts, holiday cache, unknown-order age and generic failure/recovery push. No real network fallback or broker write.');
}finally{await mf.dispose();}
