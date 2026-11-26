import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createResearchRuns,createResearchRunGuard,scheduledResearchSlot,manualResearchRunKey} from '../src/research-runs.mjs';
import {createPortfolioReview} from '../src/portfolio-review.mjs';
import {createResearch} from '../src/research-store.mjs';
import {registerTradeTools} from '../src/trade-mcp.mjs';
import {createContextProofStore} from '../src/context-proof.mjs';
import {createTradeIntentStore} from '../src/trade-intents.mjs';
import {ReviewError} from '../src/errors.mjs';
const AT=Date.parse('2026-11-17T15:02:00Z');
const calendar=async date=>[{date,open:'09:30',close:'16:00'}];
function fixture(t){const db=database();t.after(()=>db.close());let now=AT;return {db,get now(){return now;},set now(v){now=v;},runs:createResearchRuns(db,{now:()=>now,calendarForDate:calendar,portfolioEnv:{ALPACA_EXPECTED_ACCOUNT_ID:'fixture'}}),guard:createResearchRunGuard(db,{now:()=>now})};}
async function publicStage(f,attemptKey='recovery',scheduledHour=10){
 const slot=scheduledResearchSlot(f.now,scheduledHour),started=await f.runs.start({runKey:slot.runKey,scheduledHour,attemptKey});
 const lease={runKey:slot.runKey,runToken:started.runToken},source={title:'SEC fixture',url:'https://www.sec.gov/'};
 const payload={runKey:slot.runKey,title:'Public fixture',report:'Synthetic source-backed observations.',asOf:new Date(f.now).toISOString(),sources:[source]};
 const coverage={windowStart:started.coverageWindowStart,windowEnd:new Date(f.now).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:source.url,accessedAt:new Date(f.now).toISOString()}]};
 const saved=await createResearch(f.db,'owner',payload,f.now,{lease,beforeCreate:()=>f.runs.prepareReport({...lease,...payload,coverage})});
 await f.runs.recordReport({...lease,...payload,coverage},saved.report);return {started,lease,report:saved.report,source};
}
async function privateTools(f,{beforeContext=async()=>{},beforeCreate=async()=>{}}={}){
 const binding={owner:'owner',accountId:'fixture',mode:'live',policyVersion:'fixture-policy'};
 const store=createTradeIntentStore(f.db,binding),tools=new Map(),env={DB:f.db,APP_ORIGIN:'https://review.example.com',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'fixture'};
 await f.db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(f.now).run();
 await registerTradeTools({registerTool:(name,_definition,callback)=>tools.set(name,callback)},{env,now:()=>f.now,tradingFactory:async()=>({
  context:async symbols=>{
   await beforeContext(symbols);const stamp=new Date(f.now).toISOString();
   const output={canExecute:false,asOf:stamp,cash:'1000',equity:'1000',positions:[],allowedSymbols:['AAPL'],
    trading:{configured:true,enabled:true,mode:'live',policyVersion:binding.policyVersion,requiresCashOnlyActivation:false,checkedAt:stamp},
    limits:{grossPercent:80,namePercent:5,sectorPercent:25,dailyTurnoverPercent:20,slicePercent:2,minIntervalMinutes:10,openDelayMinutes:15,closeBufferMinutes:30},
    clock:{isOpen:true,timestamp:stamp,nextOpen:'2026-11-18T14:30:00.000Z',nextClose:'2026-11-17T21:00:00.000Z'},
    quotes:symbols.map(symbol=>({symbol,bid:99,ask:100,timestamp:stamp,feed:'iex'}))};
   return {...output,contextReceipt:await createContextProofStore(f.db,binding).mint(output,{now:f.now,startedAt:f.now})};
  },create:async(payload,input)=>{await beforeCreate(payload,input);return store.createPendingOnce(payload,{...input,now:f.now});}
 })});
 return {invoke:async(name,input)=>(await tools.get(name)(input)).structuredContent};
}

test('a failed selected-symbol context has one bounded refresh after the required portfolio pass',async t=>{
 const f=fixture(t),stage=await publicStage(f);let selectedCalls=0;
 const tools=await privateTools(f,{beforeContext:async symbols=>{if(symbols.length&&++selectedCalls===1)throw new ReviewError(409,'The current IEX quote is stale.');}});
 const portfolio=await tools.invoke('get_trade_context',{...stage.lease,symbols:[]});assert.equal(portfolio.portfolioReview.status,'empty');
 const stale=await tools.invoke('get_trade_context',{...stage.lease,symbols:['AAPL']});assert.equal(stale.status,409);assert.match(stale.error,/stale/);
 const recovered=await tools.invoke('get_trade_context',{...stage.lease,symbols:['AAPL']});assert.equal(recovered.status,undefined,JSON.stringify(recovered));assert.equal(recovered.canExecute,false);assert.deepEqual(recovered.contextReceipt.symbols,['AAPL']);
 assert.equal((await tools.invoke('get_trade_context',{...stage.lease,symbols:['AAPL']})).status,429);assert.equal(selectedCalls,2);
 assert.equal((await f.db.prepare('SELECT used_context FROM research_runs').first()).used_context,3);
 await assert.rejects(f.guard({...stage.lease,symbols:['SPY']},{operation:'market'}),e=>e.status===409);
 await assert.rejects(f.runs.prepareReport({...stage.lease,...stage.report,coverage:{}}),e=>e.status===409);
 const completed=await f.runs.complete({...stage.lease,outcome:'report_created',reportId:stage.report.id});assert.equal(completed.status,'COMPLETED');
});
test('start receipt shows remaining shared budget and resumable phases after failure without refreshing the lease',async t=>{
 const f=fixture(t),stage=await publicStage(f),input={runKey:stage.lease.runKey,scheduledHour:10,attemptKey:'recovery'};
 await f.guard({...stage.lease,symbols:[]},{operation:'context'});await f.guard({...stage.lease,symbols:['AAPL']},{operation:'context'});
 const replay=await f.runs.start(input);assert.equal(replay.runToken,stage.started.runToken);assert.equal(replay.expiresAt,stage.started.expiresAt);
 assert.deepEqual(replay.budget,{used:{market:0,context:2,proposal:0},remaining:{market:3,context:1,proposal:5}});
 assert.equal(replay.publicResearchSaved,true);assert.equal(replay.privateStarted,true);
 await f.runs.complete({...stage.lease,outcome:'failed',failureReason:'DATA_UNAVAILABLE'});
 const second=await f.runs.start({...input,attemptKey:'second'});assert.notEqual(second.runToken,stage.started.runToken);assert.deepEqual(second.budget,replay.budget);
 await f.guard({runKey:second.runKey,runToken:second.runToken,symbols:['AAPL']},{operation:'context'});
 const old=await f.runs.start(input);assert.equal(old.status,'FAILED');assert.equal(old.runToken,null);assert.equal(old.budget.remaining.context,0);
 await assert.rejects(f.guard({...stage.lease,symbols:['AAPL']},{operation:'context'}),e=>e.status===409);
 await assert.rejects(f.guard({runKey:second.runKey,runToken:second.runToken,symbols:['AAPL']},{operation:'context'}),e=>e.status===429);
 await f.runs.complete({runKey:second.runKey,runToken:second.runToken,outcome:'failed',failureReason:'TOOL_LIMIT'});
 await assert.rejects(f.runs.start({...input,attemptKey:'third'}),e=>e.status===429);
});
test('hourly refresh reserve rejects an extra empty portfolio pass without consuming the selected-symbol refresh',async t=>{
 const f=fixture(t),{lease}=await publicStage(f);
 await f.guard({...lease,symbols:[]},{operation:'context'});await f.guard({...lease,symbols:['AAPL']},{operation:'context'});
 await assert.rejects(f.guard({...lease,symbols:[]},{operation:'context'}),e=>e.status===409);
 for(const symbols of [['AAPL','MSFT','NVDA','AMD'],['AAPL','MSFT','NVDA','AMD','SPY']])await assert.rejects(f.guard({...lease,symbols},{operation:'context'}),e=>e.status===409);
 assert.equal((await f.db.prepare('SELECT used_context FROM research_runs').first()).used_context,2);
 await assert.doesNotReject(f.guard({...lease,symbols:['AAPL']},{operation:'context'}));
});
test('concurrent hourly refreshes admit one call and cannot race an empty pass into the reserve',async t=>{
 const f=fixture(t),{lease}=await publicStage(f);
 await f.guard({...lease,symbols:[]},{operation:'context'});await f.guard({...lease,symbols:['AAPL']},{operation:'context'});
 const calls=await Promise.allSettled([[],['AAPL'],['AAPL'],['MSFT']].map(symbols=>f.guard({...lease,symbols},{operation:'context'})));
 assert.equal(calls.filter(r=>r.status==='fulfilled').length,1);assert.equal(calls[0].status,'rejected');
 assert.equal((await f.db.prepare('SELECT used_context FROM research_runs').first()).used_context,3);
});
test('morning retains two contexts and no proposals, including after a second attempt',async t=>{
 const f=fixture(t),stage=await publicStage(f,'morning',9);assert.equal(stage.started.limits.context,2);assert.equal(stage.started.limits.proposal,0);
 for(const symbols of [[],['AAPL']])await f.guard({...stage.lease,symbols},{operation:'context'});
 await assert.rejects(f.guard({...stage.lease,symbols:['AAPL']},{operation:'context'}),e=>e.status===429);
 await assert.rejects(f.guard({...stage.lease,payload:{sources:[stage.source]}},{operation:'proposal'}),e=>e.status===429);
 await f.runs.complete({...stage.lease,outcome:'failed',failureReason:'TOOL_LIMIT'});
 const second=await f.runs.start({runKey:stage.lease.runKey,scheduledHour:9,attemptKey:'morning-retry'});assert.equal(second.budget.remaining.context,0);assert.equal(second.budget.remaining.proposal,0);
 assert.equal((await f.db.prepare('SELECT used_proposal FROM research_runs').first()).used_proposal,0);
});
test('a failed required portfolio context keeps its public report but cannot claim report completion',async t=>{
 const f=fixture(t),stage=await publicStage(f),tools=await privateTools(f,{beforeContext:async()=>{throw new ReviewError(503,'Synthetic portfolio data unavailable.');}});
 assert.equal((await tools.invoke('get_trade_context',{...stage.lease,symbols:[]})).status,503);
 await assert.rejects(f.runs.complete({...stage.lease,outcome:'report_created',reportId:stage.report.id}),e=>e.status===409);
 const completed=await f.runs.complete({...stage.lease,outcome:'failed',failureReason:'DATA_UNAVAILABLE'});assert.equal(completed.status,'FAILED');
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,0);
 assert.equal((await f.db.prepare('SELECT public_report_id FROM research_runs').first()).public_report_id,stage.report.id);
});
test('proposal pre-commit failures stay charged while exact durable replay recovers without consuming more quota',async t=>{
 const f=fixture(t),stage=await publicStage(f);let createCalls=0;
 const tools=await privateTools(f,{beforeCreate:async()=>{if(++createCalls===1)throw new ReviewError(409,'Synthetic unavailable candidate.');}});
 await tools.invoke('get_trade_context',{...stage.lease,symbols:[]});
 const context=await tools.invoke('get_trade_context',{...stage.lease,symbols:['AAPL']});
 const input={...stage.lease,requestKey:'bounded-proposal',contextReceiptId:context.contextReceipt.contextReceiptId,payload:{order:{symbol:'AAPL',side:'buy',qty:'0.1',limitPrice:'100',timeInForce:'day'},rationale:'Synthetic fixture.',risk:'Synthetic fixture.',sources:[stage.source]}};
 assert.equal((await tools.invoke('create_trade_proposal',input)).status,409);assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,0);
 const saved=await tools.invoke('create_trade_proposal',input);assert.equal(saved.created,true);
 const replay=await tools.invoke('create_trade_proposal',input);assert.equal(replay.created,false);assert.deepEqual(replay.receipt,saved.receipt);assert.equal(createCalls,2);
 assert.equal((await f.db.prepare('SELECT used_proposal FROM research_runs').first()).used_proposal,2);
 for(const label of ['third','fourth','fifth']){
  const extra=await tools.invoke('create_trade_proposal',{...input,requestKey:`${label}-call`,payload:{...input.payload,rationale:`${label} synthetic fixture.`}});
  assert.equal(extra.created,true,label);
 }
 assert.equal((await tools.invoke('create_trade_proposal',{...input,requestKey:'sixth-call',payload:{...input.payload,rationale:'Sixth synthetic fixture.'}})).status,429);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,4);assert.equal(createCalls,5);
});
test('delayed morning and hourly work have distinct slots and a lease cannot be stolen by another attempt',async t=>{
 const f=fixture(t),morning=scheduledResearchSlot(AT,9),hourly=scheduledResearchSlot(AT,10);
 assert.notEqual(morning.runKey,hourly.runKey);
 const input={runKey:morning.runKey,scheduledHour:9,attemptKey:'first-attempt'};
 const a=await f.runs.start(input);assert.match(a.runToken,/^[a-f0-9-]{36}$/);
 assert.deepEqual(await f.runs.start(input),a);
 await assert.rejects(f.runs.start({...input,attemptKey:'other-attempt'}),e=>e.status===409);
 assert.equal(a.slotAt,'2026-11-17T14:00:00.000Z');
});
test('manual work uses another namespace, mandatory paired leases and bounded calls',async t=>{
 const f=fixture(t),key=manualResearchRunKey(AT),a=await f.runs.start({runKey:key,attemptKey:'manual'});
 assert.match(key,/^manual-/);await assert.rejects(f.guard({},{operation:'market'}),e=>e.status===400);
 for(let i=0;i<3;i++)await f.guard({runKey:key,runToken:a.runToken,symbols:['SPY']},{operation:'market'});
 await assert.rejects(f.guard({runKey:key,runToken:a.runToken,symbols:['SPY']},{operation:'market'}),e=>e.status===429);
});
test('open session cannot complete market_closed, unsupported no-change cannot report success, expired lease cannot complete',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),a=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'one'});
 const input={runKey:slot.runKey,runToken:a.runToken};
 await assert.rejects(f.runs.complete({...input,outcome:'market_closed'}),e=>e.status===409);
 await assert.rejects(f.runs.complete({...input,outcome:'no_material_change'}),e=>e.status===409);
 f.now+=31*60000;await assert.rejects(f.runs.complete({...input,outcome:'no_material_change'}),e=>e.status===409);
});
test('no-change requires fresh complete SPY benchmark evidence as well as the requested symbols',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10);
 await f.db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,kind,scheduled_hour,slot_at) VALUES('owner',?,'STARTED',?,'scheduled',10,?)").bind(slot.runKey,AT,Date.parse(slot.slotAt)).run();
 const started=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'benchmark'});
 const lease={runKey:slot.runKey,runToken:started.runToken};
 const coverage={windowStart:started.coverageWindowStart,windowEnd:new Date(AT).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:'https://www.sec.gov/',accessedAt:new Date(AT).toISOString()}]};
 const good={symbol:'SPY',quote:{isFresh:true},history:{status:'complete'}};
 const output={retrievedAt:new Date(AT).toISOString(),calendar:{status:'available'},symbols:[{...good,symbol:'AAPL'}]};
 for(const benchmark of [undefined,{...good,quote:{isFresh:false,reason:'PROVIDER_UNAVAILABLE'}},{...good,quote:{isFresh:false,reason:'STALE'}},{...good,history:{status:'missing',reason:'PROVIDER_UNAVAILABLE'}},{...good,history:{status:'partial'}},{...good,symbol:'OTHER'}]){
  await f.runs.recordMarket(lease,{...output,benchmark});
  await assert.rejects(f.runs.complete({...lease,outcome:'no_material_change',coverage}),error=>error.status===409);
  const row=await f.db.prepare('SELECT status,market_evidence FROM research_runs WHERE run_key=?').bind(slot.runKey).first();
  assert.equal(row.status,'STARTED');assert.equal(JSON.parse(row.market_evidence).complete,false);
 }
 await f.runs.recordMarket(lease,{...output,benchmark:good});
 const receipt=await f.runs.complete({...lease,outcome:'no_material_change',coverage});
 assert.equal(receipt.status,'COMPLETED');assert.equal(receipt.outcome,'no_material_change');
});
test('a supported partial report keeps honest failed-source counts, its immutable retry and private drafting eligibility',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),started=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'partial'});
 const lease={runKey:slot.runKey,runToken:started.runToken},url='https://www.sec.gov/';
 const coverage={windowStart:started.coverageWindowStart,windowEnd:new Date(AT).toISOString(),searches:1,sourceOpens:2,unavailableSources:1,sources:[{url,accessedAt:new Date(AT).toISOString()}]};
 const payload={runKey:slot.runKey,title:'Observed price setup',report:'Observed data supports the stated setup. Gap: one peripheral source was unavailable; its claim is omitted.',asOf:new Date(AT).toISOString(),sources:[{title:'Opened issuer evidence',url}]};
 const {createResearch,listResearch,getResearchStatus}=await import('../src/research-store.mjs');
 const saved=await createResearch(f.db,'owner',payload,AT,{lease,beforeCreate:()=>f.runs.prepareReport({...lease,...payload,coverage})});
 await f.runs.recordReport({...lease,...payload,coverage},saved.report);
 const before=await f.db.prepare('SELECT payload,content_hash FROM research_reports WHERE id=?').bind(saved.report.id).first();
 const listed=(await listResearch(f.db,'owner',AT))[0];
 assert.deepEqual(listed.sourceCoverage,{sourceCount:1,unavailableSources:1,sourceVerification:'model_reported_unverified'});
 const {sourceCoverage,...immutable}=listed;assert.deepEqual(immutable,saved.report);
 await f.guard({...lease,symbols:['AAPL']},{operation:'context'});
 await f.db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(AT).run();
 await createPortfolioReview({DB:f.db,APP_ORIGIN:'https://review.example.com',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'fixture'},
  {...lease,context:{asOf:new Date(AT).toISOString(),positions:[]}},{now:()=>AT,readMarket:async()=>assert.fail('Empty holdings must not fetch')});
 await f.guard({...lease,payload:{sources:payload.sources}},{operation:'proposal'});
 const completed=await f.runs.complete({...lease,outcome:'report_created',reportId:saved.report.id});assert.equal(completed.status,'COMPLETED');
 const replay=await createResearch(f.db,'owner',payload,AT+86400000);assert.equal(replay.created,false);assert.deepEqual(replay.report,saved.report);
 assert.equal('sourceCoverage' in await getResearchStatus(f.db,'owner',slot.runKey,AT),false);
 assert.deepEqual(await f.db.prepare('SELECT payload,content_hash FROM research_reports WHERE id=?').bind(saved.report.id).first(),before);
});
test('partial coverage cannot manufacture successful opens or complete no-change',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),started=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'counts'});
 const lease={runKey:slot.runKey,runToken:started.runToken};
 const coverage={windowStart:started.coverageWindowStart,windowEnd:new Date(AT).toISOString(),searches:1,sourceOpens:1,unavailableSources:1,sources:[{url:'https://www.sec.gov/',accessedAt:new Date(AT).toISOString()}]};
 const payload={...lease,title:'Synthetic',report:'Supported content with a disclosed peripheral gap.',asOf:new Date(AT).toISOString(),sources:[{title:'SEC',url:'https://www.sec.gov/'}],coverage};
 await assert.rejects(f.runs.prepareReport(payload),e=>e.status===409);
 const valid={...coverage,sourceOpens:2};
 await assert.doesNotReject(f.runs.prepareReport({...payload,coverage:valid}));
 for(const sources of [[],[{url:'https://www.sec.gov/',accessedAt:new Date(AT-60000).toISOString()}]])await assert.rejects(f.runs.prepareReport({...payload,coverage:{...valid,sources}}),e=>e.status===409);
 const benchmark={symbol:'SPY',quote:{isFresh:true},history:{status:'complete'}};
 await f.runs.recordMarket(lease,{retrievedAt:new Date(AT).toISOString(),calendar:{status:'available'},symbols:[benchmark],benchmark});
 await assert.rejects(f.runs.complete({...lease,outcome:'no_material_change',coverage:valid}),e=>e.status===409);
 assert.equal((await f.db.prepare('SELECT status FROM research_runs WHERE run_key=?').bind(slot.runKey).first()).status,'STARTED');
});
test('a failed attempt keeps its own receipt after a later attempt succeeds and shares the consumed budget',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),one=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'one'});
 const first={runKey:slot.runKey,runToken:one.runToken};
 for(let call=0;call<3;call++)await f.guard({...first,symbols:['SPY']},{operation:'market'});
 const failed=await f.runs.complete({...first,outcome:'failed',failureReason:'DATA_UNAVAILABLE'});
 const two=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'two'});
 await assert.rejects(f.guard({runKey:slot.runKey,runToken:two.runToken,symbols:['SPY']},{operation:'market'}),e=>e.status===429);
 await f.runs.complete({runKey:slot.runKey,runToken:two.runToken,outcome:'failed',failureReason:'TOOL_LIMIT'});
 assert.deepEqual(await f.runs.complete({...first,outcome:'failed',failureReason:'DATA_UNAVAILABLE'}),failed);
 await assert.rejects(f.runs.complete({...first,outcome:'failed',failureReason:'OTHER'}),e=>e.status===409);
});
test('read-only manual context can close the public phase without inventing a report but cannot propose',async t=>{
 const f=fixture(t),runKey=manualResearchRunKey(AT),a=await f.runs.start({runKey,attemptKey:'manual'}),input={runKey,runToken:a.runToken};
 await f.guard(input,{operation:'context'});
 await assert.rejects(f.guard({...input,symbols:['SPY']},{operation:'market'}),e=>e.status===409);
 await assert.rejects(f.guard({...input,payload:{sources:[{url:'https://www.sec.gov/'}]}},{operation:'proposal'}),e=>e.status===409);
});
test('an expired attempt replay cannot return an apparently usable lease',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),input={runKey:slot.runKey,scheduledHour:10,attemptKey:'one'};
 await f.runs.start(input);f.now+=31*60000;
 const expired=await f.runs.start(input);assert.equal(expired.runToken,null);assert.equal(expired.status,'FAILED');assert.equal(expired.outcome,'failed');
});
test('a report insert rechecks its lease atomically after validation, and terminal slots cannot acquire reports',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),a=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'one'}),lease={runKey:slot.runKey,runToken:a.runToken};
 const {createResearch}=await import('../src/research-store.mjs');
 const draft={runKey:slot.runKey,title:'Synthetic',report:'Fixture.',asOf:new Date(AT).toISOString(),sources:[{title:'SEC',url:'https://www.sec.gov/'}]};
 await assert.rejects(createResearch(f.db,'owner',draft,AT,{lease,beforeCreate:async()=>{await f.runs.complete({...lease,outcome:'failed',failureReason:'CANCELED'});}}),e=>e.status===409);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM research_reports').first()).n,0);
});
test('a saved report cannot later claim no-change even when its attachment response was lost',async t=>{
 const f=fixture(t),slot=scheduledResearchSlot(AT,10),a=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'one'}),lease={runKey:slot.runKey,runToken:a.runToken};
 const {createResearch}=await import('../src/research-store.mjs');
 const c={windowStart:a.coverageWindowStart,windowEnd:new Date(AT).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:'https://www.sec.gov/',accessedAt:new Date(AT).toISOString()}]};
 await createResearch(f.db,'owner',{runKey:slot.runKey,title:'Synthetic',report:'Fixture.',asOf:new Date(AT).toISOString(),sources:[{title:'SEC',url:'https://www.sec.gov/'}]},AT);
 await f.runs.recordMarket(lease,{retrievedAt:new Date(AT).toISOString(),calendar:{status:'available'},symbols:[{symbol:'SPY',quote:{isFresh:true},history:{status:'complete'}}]});
 await assert.rejects(f.runs.complete({...lease,outcome:'no_material_change',coverage:c}),e=>e.status===409);
});
test('manual namespace cannot expand budgets through unlimited new leases, including concurrent starts',async t=>{
 const f=fixture(t),inputs=Array.from({length:3},(_,i)=>({runKey:manualResearchRunKey(AT),attemptKey:'manual-'+i}));
 const results=await Promise.allSettled(inputs.map(input=>f.runs.start(input)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,2);assert.equal(results.find(r=>r.status==='rejected').reason.status,429);
 const i=results.findIndex(r=>r.status==='fulfilled');assert.deepEqual(await f.runs.start(inputs[i]),results[i].value);
 const scheduled=scheduledResearchSlot(AT,10);assert.equal((await f.runs.start({runKey:scheduled.runKey,scheduledHour:10,attemptKey:'scheduled'})).status,'STARTED');
});
test('run retention admits scheduled work after more than1024 valid manual histories within thirty days',async t=>{
 const f=fixture(t),start=AT-23*86400000;
 // Two new manual runs per hour for23days is within the configured admission
 // rate and retention. It must not block the next intended scheduled slot.
 await f.db.batch(Array.from({length:1100},(_,i)=>{const at=start+i*1800000;return f.db.prepare("INSERT INTO research_runs(owner,run_key,status,outcome,started_at,finished_at,kind,slot_at,attempt_count,failure_reason) VALUES('owner',?,'FAILED','failed',?,?,'manual',?,1,'OTHER')").bind(manualResearchRunKey(at),at,at+1000,at);}));
 const slot=scheduledResearchSlot(AT,10),lease=await f.runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'scheduled'});assert.equal(lease.status,'STARTED');
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM research_runs').first()).n,1101);
});
