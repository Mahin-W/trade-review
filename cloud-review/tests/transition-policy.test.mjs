import test from 'node:test';
import assert from 'node:assert/strict';
import {LIVE_POLICY,livePacingAllowance,validateLiveSnapshot} from '../src/live-risk.mjs';
import {database} from './db.mjs';
import {createResearchRuns,createResearchRunGuard,scheduledResearchSlot} from '../src/research-runs.mjs';
import {createResearch} from '../src/research-store.mjs';
const transition=await import('../src/transition-policy.mjs').catch(()=>({}));
const START=Date.parse('2026-11-18T14:45:00.000Z'),END=Date.parse('2026-11-18T17:00:00.000Z');
const config=changes=>({id:'transition-20261118-noon-v1',accountId:'account',activatedAt:'2026-11-18T14:46:00.000Z',startsAt:new Date(START).toISOString(),expiresAt:new Date(END).toISOString(),inventoryHash:'a'.repeat(64),snapshotAt:'2026-11-18T14:45:59.000Z',inventory:[{symbol:'MSFT',maxQty:'20.123456789'}],...changes});
const env=changes=>({ALPACA_EXPECTED_ACCOUNT_ID:'account',LIVE_TRANSITION_CONFIG:JSON.stringify(config(changes))});
function selected(input=env(),at=START+60000){assert.equal(typeof transition.effectiveLivePolicy,'function','temporary policy selector must exist');return transition.effectiveLivePolicy(input,at);}
test('temporary policy is immutable, fixed to Nov18 and ends at exact noon',()=>{
 const policy=selected();assert.notEqual(policy.version,LIVE_POLICY.version);assert.ok(policy.version.length<=100);
 assert.deepEqual([policy.grossPercent,policy.namePercent,policy.sectorPercent,policy.dailyTurnoverPercent,policy.initialTurnoverPercent,policy.slicePercent,policy.minIntervalMinutes],[90,10,50,120,120,10,0]);
 assert.ok(Object.isFrozen(policy)&&Object.isFrozen(policy.transition)&&Object.isFrozen(policy.transition.inventory)&&Object.isFrozen(policy.transition.inventory[0]));
 for(const at of [START-1,START+59999,END,END+1,Date.parse('2026-11-19T15:00:00Z')])assert.equal(selected(env(),at),LIVE_POLICY);
 assert.equal(selected(env(),END-1).version,policy.version);
});
test('malformed, account-mismatched, future or differently dated operator config never widens policy',()=>{
 for(const changes of [{accountId:'other'},{id:'other'},{startsAt:'2026-11-19T14:45:00.000Z'},{expiresAt:'2026-11-18T17:01:00.000Z'},{activatedAt:'2026-11-18T17:00:00.000Z'},{snapshotAt:'2026-11-18T14:46:00.001Z'},{snapshotAt:'2026-11-17T14:45:59.000Z'},{inventoryHash:'g'.repeat(64)},{extra:120},{inventory:[{symbol:'UNKNOWN',maxQty:'1'}]},{inventory:[{symbol:'MSFT',maxQty:'1'},{symbol:'MSFT',maxQty:'2'}]},{inventory:[{symbol:'MSFT',maxQty:'0'}]},{inventory:[{symbol:'MSFT',maxQty:'1.1234567890'}]}])assert.equal(selected(env(changes)),LIVE_POLICY);
 for(const value of [undefined,'',null,'{}','not json','[]','null'])assert.equal(selected({ALPACA_EXPECTED_ACCOUNT_ID:'account',LIVE_TRANSITION_CONFIG:value}),LIVE_POLICY);
 assert.notEqual(selected(env({inventoryHash:'b'.repeat(64)})).version,selected().version);
});
test('transition immediately releases120%, retains conservative reference and all spend, and respects early close',()=>{
 const policy=selected(),clock={is_open:true,next_close:'2026-11-18T21:00:00.000Z'};
 const allowance=livePacingAllowance({equity:10000,referenceEquity:9000,spent:3000,clock,now:START+60000,policy});
 assert.equal(allowance.released,10800);assert.equal(allowance.remaining,7800);assert.equal(allowance.sliceMaximum,900);
 assert.equal(livePacingAllowance({equity:9000,referenceEquity:10000,spent:3000,clock,now:START+60000,policy}).remaining,7800);
 // Spend carries into the base policy, which exhausts at its own smaller
 // release rather than the transition's.
 assert.equal(livePacingAllowance({equity:10000,referenceEquity:10000,spent:3000,clock,now:END,policy:LIVE_POLICY}).remaining,12000);
 assert.equal(livePacingAllowance({equity:10000,referenceEquity:10000,spent:15000,clock,now:END,policy:LIVE_POLICY}).remaining,0);
 const early={is_open:true,next_close:'2026-11-18T16:15:00.000Z'};
 assert.equal(livePacingAllowance({equity:10000,referenceEquity:10000,spent:0,clock:early,now:Date.parse('2026-11-18T16:00:00Z'),policy}).inWindow,false);
});
function snapshot(){const now=START+60000,iso=new Date(now).toISOString(),policy=selected();return {policy,now,intent:{accountId:'account',mode:'live',policyVersion:policy.version,payload:{order:{symbol:'AAPL',side:'buy',qty:'9',limitPrice:'100',timeInForce:'day'},protection:{type:'stop',stopPrice:'95',timeInForce:'gtc',extendedHours:false}}},snapshot:{mode:'live',capturedAt:iso,coherent:true,writerVerified:true,account:{id:'account',status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',non_marginable_buying_power:'10000',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},configuration:{max_margin_multiplier:'1',no_shorting:true},clock:{is_open:true,timestamp:iso,next_close:'2026-11-18T21:00:00.000Z'},positions:[],orders:[],asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true,fractionable:true,exchange:'NASDAQ'},quote:{bp:100,ap:100,t:iso},pacing:{referenceEquity:10000,spent:0,lastApprovalAt:null}}};}
test('transition enforces current policy binding,10% names, zero timed spacing and noon validity',()=>{
 const f=snapshot();assert.doesNotThrow(()=>validateLiveSnapshot(f));f.intent.policyVersion=LIVE_POLICY.version;assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='POLICY_CHANGED');
 f.intent.policyVersion=f.policy.version;f.snapshot.pacing.lastApprovalAt=new Date(f.now-120000).toISOString();assert.doesNotThrow(()=>validateLiveSnapshot(f));
 f.snapshot.pacing.lastApprovalAt=new Date(f.now).toISOString();assert.doesNotThrow(()=>validateLiveSnapshot(f));
 f.snapshot.pacing.lastApprovalAt=new Date(f.now+1).toISOString();assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='PACING_WAIT');
 const near=snapshot();near.now=END-1;near.snapshot.capturedAt=near.snapshot.clock.timestamp=near.snapshot.quote.t=new Date(near.now).toISOString();assert.equal(validateLiveSnapshot(near).validUntil,END);
 near.policy=LIVE_POLICY;assert.throws(()=>validateLiveSnapshot(near),e=>e.code==='POLICY_CHANGED');
});
test('transition sells only remaining original inventory and blocks repurchasing its symbols',()=>{
 const f=snapshot();f.intent.payload.order.symbol='MSFT';f.snapshot.asset.symbol='MSFT';assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='TRANSITION_ORIGINAL_BUY');
 f.intent.payload.order.side='sell';delete f.intent.payload.protection;f.snapshot.positions=[{symbol:'MSFT',qty:'20',qty_available:'19',market_value:'2000'}];assert.doesNotThrow(()=>validateLiveSnapshot(f));
 f.snapshot.positions[0].qty='21';assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='TRANSITION_INVENTORY');
 f.snapshot.positions[0].qty='20';f.intent.payload.order.qty='20';assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='INSUFFICIENT_SHARES');
 f.intent.payload.order={...f.intent.payload.order,symbol:'AAPL',qty:'1'};f.snapshot.asset.symbol='AAPL';f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='TRANSITION_INVENTORY');
});
test('transition retains the base gross and50% sector caps while holding new names to10%',()=>{
 const f=snapshot();
 // Lift only the 50% swing-long cap (copy, the policy is frozen): with no pairs it would refuse before the gross and sector caps under test are reached.
 f.policy=Object.freeze({...f.policy,swingLongPercent:100});f.intent.payload.order.qty='10';assert.doesNotThrow(()=>validateLiveSnapshot(f));f.intent.payload.order.qty='11';assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='NAME_LIMIT');
 f.intent.payload.order.qty='9';f.snapshot.positions=[{symbol:'SPY',qty:'81',qty_available:'81',market_value:'8100'}];assert.doesNotThrow(()=>validateLiveSnapshot(f));f.snapshot.positions[0].market_value='8100.01';assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='GROSS_LIMIT');
 f.snapshot.positions=[{symbol:'PLTR',qty:'41',qty_available:'41',market_value:'4100'}];assert.doesNotThrow(()=>validateLiveSnapshot(f));f.snapshot.positions[0].market_value='4100.01';assert.throws(()=>validateLiveSnapshot(f),e=>e.code==='SECTOR_LIMIT');
});
test('active transition leaves the research proposal quota at five per run',async()=>{
 const db=database(),at=Date.parse('2026-11-18T15:05:00.000Z'),portfolioEnv={...env(),DB:db},calendarForDate=async date=>[{date,open:'09:30',close:'16:00'}];
 try{
  assert.notEqual(selected(portfolioEnv,at).version,LIVE_POLICY.version);
  const runs=createResearchRuns(db,{now:()=>at,calendarForDate,portfolioEnv}),slot=scheduledResearchSlot(at,10),started=await runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'transition-quota'}),lease={runKey:slot.runKey,runToken:started.runToken},url='https://www.sec.gov/';
  assert.equal(started.limits.proposal,5);
  const report={runKey:slot.runKey,title:'Synthetic public evidence',report:'Source-backed fixture only.',asOf:new Date(at).toISOString(),sources:[{title:'SEC',url}]},coverage={windowStart:started.coverageWindowStart,windowEnd:new Date(at).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url,accessedAt:new Date(at).toISOString()}]};
  const saved=await createResearch(db,'owner',report,at,{lease,beforeCreate:()=>runs.prepareReport({...lease,...report,coverage})});await runs.recordReport({...lease,...report,coverage},saved.report);
  const guard=createResearchRunGuard(db,{now:()=>at,portfolioEnv});for(let i=0;i<5;i++)await guard({...lease,payload:{sources:report.sources}},{operation:'proposal'});
  await assert.rejects(guard({...lease,payload:{sources:report.sources}},{operation:'proposal'}),e=>e.status===429);assert.equal((await db.prepare('SELECT used_proposal FROM research_runs').first()).used_proposal,5);
 }finally{db.close();}
});

test('explicit fixed close-window config stays active after noon and expires at1530 Eastern',()=>{
 const extended=env({expiresAt:'2026-11-18T20:30:00.000Z'}),at=Date.parse('2026-11-18T18:00:00.000Z'),p=selected(extended,at);
 assert.notEqual(p,LIVE_POLICY);assert.equal(p.minIntervalMinutes,0);assert.equal(p.transition.expiresAt,'2026-11-18T20:30:00.000Z');
 assert.notEqual(p.version,selected().version);assert.equal(selected(extended,Date.parse('2026-11-18T20:30:00.000Z')),LIVE_POLICY);
});
