import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionEngine, hashIntentPayload, clientOrderIdFor, validatePaperOrder} from '../src/execution.mjs';

const start = Date.parse('2026-11-16T15:00:00Z');
const iso = ms => new Date(ms).toISOString();
const scope = {accountId:'paper-account',mode:'paper'};
const metadata = {kind:'equity',leveraged:false,sector:'technology'};

async function intentFor(id='intent-1',overrides={}) {
  const i = {id,...scope,state:'APPROVED',createdAt:iso(start-10000),expiresAt:iso(start+890000),
    payload:{order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},rationale:'Reviewed public information.'},...overrides};
  i.payloadHash = await hashIntentPayload(i);
  i.approval = {decision:'approve',payloadHash:i.payloadHash,reviewerId:'human-owner',approvedAt:iso(start-1000)};
  return i;
}
function snapshotFor() {
  return {mode:'paper',capturedAt:iso(start),
    account:{id:scope.accountId,status:'ACTIVE',currency:'USD',equity:'10000',cash:'10000',
      trading_blocked:false,account_blocked:false,trade_suspended_by_user:false,buying_power:'40000'},
    clock:{is_open:true,timestamp:iso(start)},positions:[],orders:[],
    asset:{symbol:'AAPL',status:'active',tradable:true,class:'us_equity'},
    quote:{bp:99.99,ap:100,t:iso(start)},
    controls:{...scope,checkedAt:iso(start),singleWriterVerified:true,coherentSnapshotVerified:true,settlementVerified:true,
      pdtVerified:true,pacingVerified:true,turnoverRemaining:1000}};
}
function fixtureStore(intents) {
  const rows = new Map(intents.map(i=>[i.id,structuredClone(i)]));
  return {
    rows,
    async getIntent(id) {return structuredClone(rows.get(id));},
    async claimIntent(id,p) {
      const row=rows.get(id);
      if (row.state!=='APPROVED' || row.payloadHash!==p.expectedHash || [...rows.values()].some(r=>r.accountId===row.accountId&&r.mode===row.mode&&['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'].includes(r.state))) return false;
      Object.assign(row,p,{state:'SUBMITTING'}); return true;
    },
    async finishIntent(id,p) {Object.assign(rows.get(id),p);return structuredClone(rows.get(id));},
    async listReservations(accountId,mode) {return [...rows.values()].filter(r=>r.accountId===accountId&&r.mode===mode).map(r=>({id:r.id,state:r.state,...r.payload.order,remainingQty:r.remainingQty,reservedCash:r.reservedCash,clientOrderId:r.clientOrderId}));},
  };
}
function accepted(body,extras={}) {return {id:'broker-1',...body,status:'new',filled_qty:'0',filled_avg_price:null,...extras};}
async function fixture(overrides={}) {
  const intent = await intentFor();
  const store=fixtureStore([intent]);
  const snapshot=snapshotFor();
  const calls=[];
  const broker={...scope,async snapshot(){return structuredClone(snapshot);},
    async submitLimitOrder(body){calls.push(body);return accepted(body);},
    async getOrderByClientId(id){return calls.length?accepted(calls.at(-1)):null;},...overrides};
  const policy={allowedAssets:{AAPL:metadata,OTHER:{...metadata,sector:'other'}}};
  const options={store,broker,scope,policy,now:()=>start};
  return {intent,store,snapshot,calls,broker,policy,options,engine:createExecutionEngine(options)};
}
const code = expected => error=>error.code===expected;

test('approved paper order preserves exact quantity and broker limit, journals first',async()=>{
  const f=await fixture();
  f.broker.submitLimitOrder=async body=>{
    const recorded=await f.store.getIntent(f.intent.id);
    assert.equal(recorded.state,'SUBMITTING');assert.equal(recorded.reservedCash,200);
    f.calls.push(body);return accepted(body);
  };
  const result=await f.engine.execute(f.intent.id);
  assert.equal(result.state,'ACKNOWLEDGED');assert.equal(result.reservedCash,200);
  assert.deepEqual(f.calls[0],{symbol:'AAPL',side:'buy',qty:'2',limit_price:'100.00',type:'limit',time_in_force:'day',extended_hours:false,client_order_id:await clientOrderIdFor(f.intent)});
  await f.engine.execute(f.intent.id);assert.equal(f.calls.length,1);
});

test('simultaneous approvals and different intents cannot acquire the account lock together',async()=>{
  const f=await fixture();
  const second=await intentFor('intent-2');f.store.rows.set(second.id,second);
  const results=await Promise.all([f.engine.execute(f.intent.id),f.engine.execute(f.intent.id),f.engine.execute(second.id)]);
  assert.equal(f.calls.length,1);
  assert.ok(results.some(r=>r.state==='ACKNOWLEDGED'));
  assert.equal((await f.store.getIntent(second.id)).state,'APPROVED');
});

test('paper scope, explicit approval, immutable content and submission deadline are enforced',async()=>{
  for (const [change,expected] of [
    [f=>{f.options.scope={...scope,mode:'live'};},'LIVE_DISABLED'],
    [f=>{f.broker.mode='live';},'LIVE_DISABLED'],
    [f=>{f.broker.accountId='another';},'WRONG_ACCOUNT'],
    [f=>{f.store.rows.get(f.intent.id).approval=null;},'NOT_APPROVED'],
    [f=>{f.store.rows.get(f.intent.id).payload.order.qty='3';},'HASH_MISMATCH'],
    [f=>{f.store.rows.get(f.intent.id).approval.payloadHash='bad';},'NOT_APPROVED'],
    [f=>{f.options.now=()=>start+60000;},'APPROVAL_EXPIRED'],
    [f=>{f.store.rows.get(f.intent.id).approval.approvedAt=iso(start+1);},'APPROVAL_EXPIRED'],
  ]) {
    const f=await fixture();change(f);
    await assert.rejects(createExecutionEngine(f.options).execute(f.intent.id),code(expected));
    assert.equal(f.calls.length,0);
  }
});

test('every field including account, mode, expiry and rationale is hash bound',async()=>{
  const original=await intentFor();
  for (const mutate of [i=>i.accountId='different',i=>i.mode='live',i=>i.expiresAt=iso(start+100),i=>i.payload.rationale='changed',i=>i.id='changed']) {
    const changed=structuredClone(original);mutate(changed);
    assert.notEqual(await hashIntentPayload(changed),original.payloadHash);
  }
  const ordered=structuredClone(original);ordered.payload={rationale:original.payload.rationale,order:original.payload.order};
  assert.equal(await hashIntentPayload(ordered),original.payloadHash);
});

test('missing and stale account/market/risk evidence fails before broker submission',async()=>{
  for (const [mutate,reason] of [
    [s=>{s.mode='live';},'LIVE_DISABLED'],
    [s=>{s.account.id='other';},'WRONG_ACCOUNT'],
    [s=>{s.account.currency='EUR';},'ACCOUNT_BLOCKED'],
    [s=>{delete s.account.account_blocked;},'ACCOUNT_BLOCKED'],
    [s=>{s.account.trading_blocked=true;},'ACCOUNT_BLOCKED'],
    [s=>{s.clock.is_open=false;},'MARKET_CLOSED'],
    [s=>{s.capturedAt=iso(start-10001);},'STALE_DATA'],
    [s=>{s.clock.timestamp=iso(start+1);},'STALE_DATA'],
    [s=>{s.quote.t=iso(start-10001);},'STALE_DATA'],
    [s=>{delete s.controls;},'RISK_EVIDENCE_MISSING'],
    [s=>{s.controls.pdtVerified=false;},'RISK_EVIDENCE_MISSING'],
    [s=>{s.controls.settlementVerified=false;},'RISK_EVIDENCE_MISSING'],
    [s=>{s.controls.singleWriterVerified=false;},'RISK_EVIDENCE_MISSING'],
    [s=>{delete s.controls.coherentSnapshotVerified;},'RISK_EVIDENCE_MISSING'],
    [s=>{s.controls.pacingVerified=false;},'RISK_EVIDENCE_MISSING'],
    [s=>{s.controls.checkedAt=iso(start-10001);},'STALE_DATA'],
    [s=>{s.controls.turnoverRemaining=199;},'TURNOVER_LIMIT'],
    [s=>{s.quote.bp=99;},'WIDE_QUOTE'],
    [s=>{s.quote.ap=100.01;},'PRICE_MOVED'],
    [s=>{s.asset.tradable=false;},'ASSET_UNAVAILABLE'],
    [s=>{s.account.cash='NaN';},'INVALID_DATA'],
    [s=>{s.account.equity='';},'INVALID_DATA'],
    [s=>{s.account.cash='-1';},'INVALID_DATA'],
  ]) {
    const f=await fixture();mutate(f.snapshot);
    const result=await f.engine.execute(f.intent.id);
    assert.equal(result.state,'REJECTED',reason);assert.equal(result.reason,reason);
    assert.equal(result.reservedCash,0);assert.equal(f.calls.length,0);
  }
});

test('large margin buying power cannot substitute for cash; approved quantity is never shrunk',async()=>{
  const f=await fixture();f.snapshot.account.cash='249.99';f.snapshot.account.buying_power='999999';
  const result=await f.engine.execute(f.intent.id);
  assert.equal(result.reason,'INSUFFICIENT_CASH');assert.equal(f.calls.length,0);
});

test('pending buys reserve cash and exposure; local/broker matching IDs are counted once',async()=>{
  const f=await fixture();f.snapshot.account.cash='450';
  const pending={id:'old-order',symbol:'OTHER',side:'buy',status:'new',qty:'2',filled_qty:'0',limit_price:'100',client_order_id:'old-client'};
  f.snapshot.orders.push(pending);
  const reservations=[{id:'old',state:'ACKNOWLEDGED',symbol:'OTHER',side:'buy',remainingQty:2,reservedCash:200,clientOrderId:'old-client'}];
  assert.equal(validatePaperOrder({intent:f.intent,snapshot:f.snapshot,reservations,scope,policy:f.policy,now:start}).reservedCash,200);
  reservations[0].clientOrderId='different';
  assert.throws(()=>validatePaperOrder({intent:f.intent,snapshot:f.snapshot,reservations,scope,policy:f.policy,now:start}),code('INSUFFICIENT_CASH'));
  pending.limit_price=null;
  assert.throws(()=>validatePaperOrder({intent:f.intent,snapshot:f.snapshot,reservations:[],scope,policy:f.policy,now:start}),code('INVALID_DATA'));
});

test('name, gross, sector and missing classifications all reject increases',async()=>{
  for (const [positions,meta,reason] of [
    [[{symbol:'AAPL',qty:'4',market_value:'400'}],{},'NAME_LIMIT'],
    [[{symbol:'OTHER',qty:'80',market_value:'8000'}],{},'GROSS_LIMIT'],
    [[{symbol:'OTHER',qty:'24',market_value:'2400'}],{OTHER:metadata},'SECTOR_LIMIT'],
    [[{symbol:'UNKNOWN',qty:'1',market_value:'100'}],{},'ASSET_UNVERIFIED'],
    [[{symbol:'OTHER',qty:'-1',market_value:'100'}],{},'INVALID_DATA'],
  ]) {
    const f=await fixture();f.snapshot.positions=positions;Object.assign(f.policy.allowedAssets,meta);
    const result=await f.engine.execute(f.intent.id);assert.equal(result.reason,reason);assert.equal(f.calls.length,0);
  }
  const f=await fixture();f.policy.allowedAssets.AAPL={...metadata,leveraged:true};
  assert.equal((await f.engine.execute(f.intent.id)).reason,'ASSET_UNVERIFIED');
});

test('fractional quantities, wrong time-in-force, market fields and invalid ticks are rejected',async()=>{
  for (const patch of [{qty:'1.5'},{qty:'-2'},{qty:'2e0'},{qty:2},{limitPrice:'100.001'},{limitPrice:'NaN'},{timeInForce:'gtc'},{type:'market'}]) {
    const f=await fixture();const i=f.store.rows.get(f.intent.id);Object.assign(i.payload.order,patch);i.payloadHash=await hashIntentPayload(i);i.approval.payloadHash=i.payloadHash;
    await assert.rejects(f.engine.execute(i.id),code('INVALID_ORDER'));assert.equal(f.calls.length,0);
  }
});

test('long-only sells account for already reserved shares',async()=>{
  const f=await fixture();const i=f.store.rows.get(f.intent.id);i.payload.order.side='sell';i.payload.order.limitPrice='99.99';i.payloadHash=await hashIntentPayload(i);i.approval.payloadHash=i.payloadHash;
  f.snapshot.positions=[{symbol:'AAPL',qty:'2',market_value:'200'}];
  f.snapshot.orders=[{symbol:'AAPL',side:'sell',status:'new',qty:'1',filled_qty:'0',client_order_id:'pending-sell'}];
  assert.equal((await f.engine.execute(i.id)).reason,'SHORT_DISABLED');assert.equal(f.calls.length,0);
});

test('snapshot failure rejects unsent intent but a submission timeout retains full reserve',async()=>{
  const f=await fixture();f.broker.snapshot=async()=>{throw new Error('offline');};
  assert.equal((await f.engine.execute(f.intent.id)).reason,'SNAPSHOT_UNAVAILABLE');assert.equal(f.calls.length,0);
  const g=await fixture();g.broker.submitLimitOrder=async body=>{g.calls.push(body);throw Object.assign(new Error('timeout'),{outcome:'UNKNOWN'});};
  let result=await g.engine.execute(g.intent.id);
  assert.equal(result.state,'UNKNOWN');assert.equal(result.reservedCash,200);
  await g.engine.execute(g.intent.id);assert.equal(g.calls.length,1);
  g.broker.getOrderByClientId=async()=>null;
  result=await g.engine.reconcile(g.intent.id);
  assert.equal(result.state,'UNKNOWN');assert.equal(result.reservedCash,200);assert.equal(g.calls.length,1);
});

test('broker rejection is terminal, while malformed or mismatched acceptance remains UNKNOWN',async()=>{
  for (const mutate of [body=>({...accepted(body),qty:'3'}),body=>({...accepted(body),status:'replaced'}),body=>({...accepted(body),client_order_id:'wrong'}),()=>({})]) {
    const f=await fixture();f.broker.submitLimitOrder=async body=>mutate(body);
    const result=await f.engine.execute(f.intent.id);assert.equal(result.state,'UNKNOWN');assert.equal(result.reservedCash,200);
  }
  const f=await fixture();f.broker.submitLimitOrder=async()=>{throw Object.assign(new Error('rejected'),{outcome:'REJECTED'});};
  const result=await f.engine.execute(f.intent.id);assert.equal(result.state,'REJECTED');assert.equal(result.reservedCash,0);
});

test('lookup reconciles a lost acceptance and partial fill without ever posting again',async()=>{
  const f=await fixture();f.broker.submitLimitOrder=async body=>{f.calls.push(body);throw new Error('connection lost after acceptance');};
  await f.engine.execute(f.intent.id);
  f.broker.getOrderByClientId=async()=>accepted(f.calls[0],{status:'partially_filled',filled_qty:'1',filled_avg_price:'99.98'});
  let result=await f.engine.reconcile(f.intent.id);
  assert.equal(result.state,'PARTIALLY_FILLED');assert.equal(result.reservedCash,100);assert.equal(result.remainingQty,1);
  f.broker.getOrderByClientId=async()=>accepted(f.calls[0],{status:'filled',filled_qty:'2',filled_avg_price:'99.98'});
  result=await f.engine.reconcile(f.intent.id);
  assert.equal(result.state,'FILLED');assert.equal(result.reservedCash,0);assert.equal(f.calls.length,1);
});

test('pending cancellation retains reserve until broker confirms cancellation',async()=>{
  const f=await fixture();await f.engine.execute(f.intent.id);
  f.broker.getOrderByClientId=async()=>accepted(f.calls[0],{status:'pending_cancel'});
  assert.equal((await f.engine.reconcile(f.intent.id)).reservedCash,200);
  f.broker.getOrderByClientId=async()=>accepted(f.calls[0],{status:'canceled'});
  const result=await f.engine.reconcile(f.intent.id);assert.equal(result.state,'CANCELED');assert.equal(result.reservedCash,0);
});

test('crash after journaling and before POST never becomes an automatic retry',async()=>{
  const f=await fixture();const row=f.store.rows.get(f.intent.id);
  Object.assign(row,{state:'SUBMITTING',clientOrderId:await clientOrderIdFor(row),reservedCash:200,remainingQty:2});
  const result=await f.engine.reconcile(row.id);
  assert.equal(result.state,'UNKNOWN');await f.engine.execute(row.id);assert.equal(f.calls.length,0);
});

test('approval expiring during broker reads prevents submission',async()=>{
  let current=start;const f=await fixture();f.options.now=()=>current;
  f.broker.snapshot=async()=>{current=start+61000;return snapshotFor();};
  const result=await createExecutionEngine(f.options).execute(f.intent.id);
  assert.equal(result.reason,'APPROVAL_EXPIRED');assert.equal(f.calls.length,0);
});
