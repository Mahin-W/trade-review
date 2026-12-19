import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createTradeIntentStore, tradeClientOrderIdFor } from '../src/trade-intents.mjs';
import { createLiveExecutionEngine } from '../src/live-execution.mjs';
import {mintProof,seedLegacyPending} from './context-fixture.mjs';
const stores=new WeakMap();
const NOW = Date.parse('2026-11-16T15:00:00.000Z');
const iso = value => new Date(value).toISOString();
const scope = { owner: 'owner', accountId: 'live-account', mode: 'live', policyVersion: 'policy-v1' };
const order = { symbol: 'DEMO', side: 'buy', qty: '2', limitPrice: '100.00', timeInForce: 'day' };
const payload = (value,unprotected=false) => ({ order: value, rationale: 'Synthetic execution fixture.', risk: 'No actual broker calls.',
  sources: [{ title: 'Fixture', url: 'https://example.com' }],
  ...(value.side==='buy'&&!unprotected?{protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}:{}) });
const accepted = (body, change = {}) => ({ id: 'broker-order', ...body, asset_class: 'us_equity', order_class: 'simple',
  status: 'new', filled_qty: '0', filled_avg_price: null, ...change });
const code = expected => error => error.code === expected;
async function approved(store, value = order, {createdAt=NOW-1000,approvedAt=NOW-1,legacy=false,unprotected=false}={}) {
  const db=stores.get(store);
  const item=legacy?await seedLegacyPending(db,scope,payload(value,unprotected),createdAt,legacy===true?900000:legacy):await store.createPending(payload(value,unprotected), {
    now:createdAt,contextReceiptId:(await mintProof(db,scope,value.symbol,createdAt)).contextReceiptId });
  return store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: scope.owner, decision: 'approve', now: approvedAt });
}
async function fixture(value = order, dates = {}) {
  const db = database(), store = createTradeIntentStore(db, scope);stores.set(store,db);const item = await approved(store, value, dates);
  let time = NOW;
  const posts = [], checks = [];
  const snapshot = { mode: 'live', account: { id: scope.accountId }, capturedAt: iso(NOW) };
  const broker = { mode: 'live', accountId: scope.accountId,
    async snapshot() { return structuredClone(snapshot); },
    async submitLimitOrder(body) { posts.push(body); return accepted(body); },
    async getOrderByClientId() { return posts.length ? accepted(posts.at(-1)) : null; }
  };
  const options = { store, broker, accountId: scope.accountId, policyVersion: scope.policyVersion,
    now: () => time, validateSnapshot: async input => { checks.push(input);return {validUntil:NOW+10000}; } };
  return { db, store, item, broker, posts, checks, options, snapshot,
    setNow(value) { time = value; }, engine: createLiveExecutionEngine(options) };
}

test('exports a live engine whose transport and validation are explicit dependencies', () => {
  assert.equal(typeof createLiveExecutionEngine, 'function');
});
test('new ninety-minute tickets execute at forty-five and eighty-nine minutes and just before expiry only with a fresh individual approval and snapshot',async()=>{
 for(const delta of [45*60000,89*60000,5399999]){
 const approvedAt=NOW+delta;
 const f=await fixture(order,{createdAt:NOW,approvedAt});try{
  f.setNow(approvedAt);f.options.validateSnapshot=async()=>({validUntil:approvedAt+10000});
  assert.equal(Date.parse(f.item.expiresAt)-Date.parse(f.item.createdAt),5400000);
  const result=await createLiveExecutionEngine(f.options).execute(f.item.id);
  assert.equal(result.state,'ACKNOWLEDGED');assert.equal(f.posts.length,1);
 }finally{f.db.close();}
 }
});
test('exact persisted review deadlines block dispatch for legacy fifteen/thirty/sixty-minute and new ninety-minute tickets',async()=>{
 for(const [duration,legacy] of [[900000,900000],[1800000,1800000],[3600000,3600000],[5400000,false]]){
  const f=await fixture(order,{createdAt:NOW,approvedAt:NOW+duration-1,legacy});try{
   f.setNow(NOW+duration);f.options.validateSnapshot=async()=>({validUntil:NOW+duration+10000});
   const result=await createLiveExecutionEngine(f.options).execute(f.item.id);
   assert.equal(result.state,'EXPIRED');assert.equal(f.posts.length,0);
  }finally{f.db.close();}
 }
});
test('legacy fifteen-minute approval remains executable before its original deadline',async()=>{
 const f=await fixture(order,{legacy:true});try{
  assert.equal(Date.parse(f.item.expiresAt)-Date.parse(f.item.createdAt),900000);
  assert.equal((await f.engine.execute(f.item.id)).state,'ACKNOWLEDGED');assert.equal(f.posts.length,1);
 }finally{f.db.close();}
});
test('one-hour review never extends a ten-second market snapshot at the final POST boundary',async()=>{
 const approvedAt=NOW+45*60000,f=await fixture(order,{createdAt:NOW,approvedAt});try{
  f.setNow(approvedAt);
  const snapshotDeadline=approvedAt+10000;
  f.options.validateSnapshot=async()=>{f.setNow(snapshotDeadline);return {validUntil:snapshotDeadline};};
  const result=await createLiveExecutionEngine(f.options).execute(f.item.id);
  assert.equal(result.state,'REJECTED');assert.equal(result.reason,'STALE_DATA');assert.equal(f.posts.length,0);
 }finally{f.db.close();}
});
test('a slow journal read after validation cannot submit a snapshot beyond its trusted deadline',async()=>{
 const f=await fixture();try{
  const slow={...f.store,async getIntent(...args){const value=await f.store.getIntent(...args);if(f.checks.length)f.setNow(NOW+11001);return value;}};
  const result=await createLiveExecutionEngine({...f.options,store:slow}).execute(f.item.id);
  assert.equal(result.state,'REJECTED');assert.equal(result.reason,'STALE_DATA');assert.equal(f.posts.length,0);
 }finally{f.db.close();}
});
test('a missing or invalid trusted validation deadline cannot submit',async()=>{
 for(const result of [undefined,{}, {validUntil:Infinity},{validUntil:NOW}]){
  const f=await fixture();try{
   const item=await createLiveExecutionEngine({...f.options,validateSnapshot:async()=>result}).execute(f.item.id);
   assert.equal(item.state,'REJECTED');assert.equal(f.posts.length,0);
  }finally{f.db.close();}
 }
});

test('claims exact reviewed reservation before validating then submits the original DAY LIMIT once', async () => {
  const f = await fixture();
  try {
    f.options.validateSnapshot = async input => {
      assert.equal((await f.store.getIntent(f.item.id, { now: NOW })).state, 'SUBMITTING');
      assert.equal(input.intent.id, f.item.id); assert.equal(input.now, NOW);
      assert.deepEqual(input.snapshot, f.snapshot);
      return {validUntil:NOW+10000};
    };
    const result = await createLiveExecutionEngine(f.options).execute(f.item.id);
    assert.equal(result.state, 'ACKNOWLEDGED'); assert.equal(result.reservedCash, 200);
    assert.deepEqual(f.posts[0], { symbol: 'DEMO', side: 'buy', qty: '2', limit_price: '100.00', type: 'limit',
      time_in_force: 'day', extended_hours: false, client_order_id: await tradeClientOrderIdFor(f.item) });
    await f.engine.execute(f.item.id); assert.equal(f.posts.length, 1);
  } finally { f.db.close(); }
});

test('double taps and different simultaneously approved intents produce only one account submission', async () => {
  const f = await fixture();
  try {
    const second = await approved(f.store);
    await Promise.all([f.engine.execute(f.item.id), f.engine.execute(f.item.id), f.engine.execute(second.id)]);
    assert.equal(f.posts.length, 1);
    assert.equal((await f.store.listActiveIntents()).length, 1);
  } finally { f.db.close(); }
});

test('wrong broker mode/account, missing validator and stale policy/approval cannot submit', async () => {
  for (const [change, expected] of [
    [f => { f.broker.mode = 'paper'; }, 'WRONG_ACCOUNT'],
    [f => { f.broker.accountId = 'other'; }, 'WRONG_ACCOUNT'],
    [f => { f.options.validateSnapshot = null; }, 'INVALID_CONFIG'],
    [f => { f.options.policyVersion = 'policy-v2'; }, 'POLICY_CHANGED'],
    [f => { f.setNow(NOW + 300000); }, 'APPROVAL_EXPIRED']
  ]) {
    const f = await fixture();
    try {
      change(f);
      await assert.rejects(async () => createLiveExecutionEngine(f.options).execute(f.item.id), code(expected));
      assert.equal(f.posts.length, 0);
    } finally { f.db.close(); }
  }
});

// 2026-12-18: the approval-to-dispatch window is 300 s (was 60 s). The fixture's
// approval is at NOW-1, so +299 s is inside it and +300 s is outside.
test('an approval 299 seconds old still dispatches; one 300 seconds old is APPROVAL_EXPIRED with no POST', async () => {
  const inside = await fixture();
  try {
    inside.setNow(NOW + 299000); inside.options.validateSnapshot = async () => ({ validUntil: NOW + 399000 });
    assert.equal((await createLiveExecutionEngine(inside.options).execute(inside.item.id)).state, 'ACKNOWLEDGED');
    assert.equal(inside.posts.length, 1);
  } finally { inside.db.close(); }
  const outside = await fixture();
  try {
    outside.setNow(NOW + 300000); outside.options.validateSnapshot = async () => ({ validUntil: NOW + 400000 });
    await assert.rejects(async () => createLiveExecutionEngine(outside.options).execute(outside.item.id), code('APPROVAL_EXPIRED'));
    assert.equal(outside.posts.length, 0);
  } finally { outside.db.close(); }
});

test('snapshot or trusted preflight rejection releases the unsent reservation without a broker request', async () => {
  for (const source of ['snapshot', 'validator']) {
    const f = await fixture();
    try {
      if (source === 'snapshot') f.broker.snapshot = async () => { throw new Error('unavailable'); };
      else f.options.validateSnapshot = async () => { throw Object.assign(new Error('blocked'), { code: 'INSUFFICIENT_CASH' }); };
      const result = await createLiveExecutionEngine(f.options).execute(f.item.id);
      assert.equal(result.state, 'REJECTED'); assert.equal(result.reservedCash, 0); assert.equal(f.posts.length, 0);
      assert.equal(result.reason, source === 'snapshot' ? 'SNAPSHOT_UNAVAILABLE' : 'INSUFFICIENT_CASH');
    } finally { f.db.close(); }
  }
});

test('approval freshness is rechecked after awaited validation and before submission', async () => {
  const f = await fixture();
  try {
    f.options.validateSnapshot = async () => { f.setNow(NOW + 300000); };
    const result = await createLiveExecutionEngine(f.options).execute(f.item.id);
    assert.equal(result.state, 'REJECTED'); assert.equal(result.reason, 'APPROVAL_EXPIRED'); assert.equal(f.posts.length, 0);
  } finally { f.db.close(); }
});

test('reviewed payload mutation and backwards clock movement during validation prevent submission', async () => {
  for (const problem of ['payload', 'clock']) {
    const f = await fixture();
    try {
      f.options.validateSnapshot = async ({ intent }) => {
        if (problem === 'payload') intent.payload.order.qty = '3';
        else f.setNow(NOW - 1);
      };
      const engine = createLiveExecutionEngine(f.options);
      if (problem === 'clock') await assert.rejects(engine.execute(f.item.id), code('INVALID_TIME'));
      else assert.equal((await engine.execute(f.item.id)).reason, 'HASH_MISMATCH');
      assert.equal(f.posts.length, 0);
    } finally { f.db.close(); }
  }
});

test('timeout followed by lookup 404 never retries or releases the uncertain reservation after restart', async () => {
  const f = await fixture();
  try {
    f.broker.submitLimitOrder = async body => { f.posts.push(body); throw new Error('timed out after acceptance'); };
    assert.equal((await f.engine.execute(f.item.id)).state, 'UNKNOWN');
    f.broker.getOrderByClientId = async () => null;
    const restarted = createLiveExecutionEngine({ ...f.options, store: createTradeIntentStore(f.db, scope) });
    const result = await restarted.reconcile(f.item.id);
    assert.equal(result.state, 'UNKNOWN'); assert.equal(result.reservedCash, 200);
    await restarted.execute(f.item.id); assert.equal(f.posts.length, 1);
  } finally { f.db.close(); }
});

test('crash after durable claim but before broker POST requires reconciliation without automatic submission', async () => {
  const f = await fixture();
  try {
    await f.store.claimIntent(f.item.id, { expectedHash: f.item.payloadHash, clientOrderId: await tradeClientOrderIdFor(f.item),
      remainingQty: 2, reservedCash: 200, claimedAt: iso(NOW) });
    await f.engine.execute(f.item.id);
    const result = await f.engine.reconcile(f.item.id);
    assert.equal(result.state, 'UNKNOWN'); assert.equal(result.reservedCash, 200); assert.equal(f.posts.length, 0);
  } finally { f.db.close(); }
});

test('definitive broker refusal releases reserves; a failed result save retains UNKNOWN and never re-posts', async () => {
  for (const source of ['rejected', 'not-submitted', 'save']) {
    const f = await fixture();
    try {
      if (source !== 'save') f.broker.submitLimitOrder = async () => { throw Object.assign(new Error('refused'), {
        outcome: source === 'rejected' ? 'REJECTED' : 'NOT_SUBMITTED'
      }); };
      else {
        const finish = f.store.finishIntent.bind(f.store);
        f.store.finishIntent = async (id, patch) => {
          if (patch.state === 'ACKNOWLEDGED') throw new Error('lost save response');
          return finish(id, patch);
        };
      }
      const result = await f.engine.execute(f.item.id);
      assert.equal(result.state, source === 'save' ? 'UNKNOWN' : 'REJECTED');
      assert.equal(result.reservedCash, source === 'save' ? 200 : 0);
      await f.engine.execute(f.item.id); assert.equal(f.posts.length, source === 'save' ? 1 : 0);
    } finally { f.db.close(); }
  }
});

test('broker envelope, order class, fill and replacement mismatches all remain UNKNOWN', async () => {
  const changes = [{ qty: '3' }, { limit_price: '101' }, { side: 'sell' }, { symbol: 'OTHER' },
    { client_order_id: 'wrong' }, { order_class: 'bracket' }, { asset_class: 'crypto' }, { type: 'market' },
    { time_in_force: 'gtc' }, { extended_hours: true }, { legs: [{ id: 'child' }] },
    { replaced_by: 'replacement' }, { status: 'replaced' }, { filled_qty: undefined }, { status: 'filled', filled_qty: '1', filled_avg_price: '99' },
    { status: 'partially_filled', filled_qty: '1', filled_avg_price: '101' }];
  for (const change of changes) {
    const f = await fixture();
    try {
      f.broker.submitLimitOrder = async body => { f.posts.push(body); return accepted(body, change); };
      const result = await f.engine.execute(f.item.id);
      assert.equal(result.state, 'UNKNOWN', JSON.stringify(change)); assert.equal(result.reservedCash, 200);
    } finally { f.db.close(); }
  }
});

test('fractional sell quantities and fills retain exact reviewed decimals without reserving cash', async () => {
  const f = await fixture({ ...order, side:'sell', qty: '0.3', limitPrice: '0.07' });
  try {
    await f.engine.execute(f.item.id); assert.equal(f.posts[0].qty, '0.3');
    assert.equal((await f.store.getIntent(f.item.id, { now: NOW })).reservedCash, 0);
    f.broker.getOrderByClientId = async () => accepted(f.posts[0], { status: 'partially_filled', filled_qty: '0.1', filled_avg_price: '0.07' });
    const partial = await f.engine.reconcile(f.item.id);
    assert.equal(partial.state, 'PARTIALLY_FILLED'); assert.equal(partial.remainingQty, 0.2); assert.equal(partial.reservedCash, 0);
    f.broker.getOrderByClientId = async () => accepted(f.posts[0], { status: 'filled', filled_qty: '0.300000000', filled_avg_price: '0.07' });
    const filled = await f.engine.reconcile(f.item.id);
    assert.equal(filled.state, 'FILLED'); assert.equal(filled.remainingQty, 0); assert.equal(filled.filledQty, 0.3);
    assert.equal(f.posts.length, 1);
  } finally { f.db.close(); }
});

test('an old unprotected approved buy cannot newly dispatch but its existing order remains reconcilable',async()=>{
 const f=await fixture(order,{unprotected:true});try{
  assert.equal(f.item.payload.protection,undefined);
  await assert.rejects(f.engine.execute(f.item.id),code('PROTECTION_REQUIRED'));
  assert.equal(f.posts.length,0);assert.equal((await f.store.getIntent(f.item.id,{now:NOW})).state,'APPROVED');
  const clientOrderId=await tradeClientOrderIdFor(f.item);
  await f.store.claimIntent(f.item.id,{expectedHash:f.item.payloadHash,clientOrderId,remainingQty:2,reservedCash:200,claimedAt:iso(NOW)});
  f.broker.getOrderByClientId=async()=>accepted({client_order_id:clientOrderId,symbol:'DEMO',side:'buy',qty:'2',limit_price:'100.00',type:'limit',time_in_force:'day',extended_hours:false});
  f.setNow(NOW+3600000);
  const result=await f.engine.reconcile(f.item.id);
  assert.equal(result.state,'ACKNOWLEDGED');assert.equal(result.payload.protection,undefined);assert.equal(result.payloadHash,f.item.payloadHash);
  assert.equal(f.posts.length,0);assert.equal(result.reservedCash,200);
 }finally{f.db.close();}
});

test('broker filled quantity requires an exact decimal string on submission and reconciliation', async () => {
  const invalid = [0, 0.1, 1, null, undefined, false, [], '', '0.1000000000', '1e-1', '-0.1', 'NaN', 'Infinity'];
  for (const phase of ['submission', 'reconciliation']) {
    for (const filled of invalid) {
      const f = await fixture();
      try {
        if (phase === 'submission') {
          f.broker.submitLimitOrder = async body => { f.posts.push(body); return accepted(body, { filled_qty: filled, filled_avg_price: '99.99' }); };
        } else {
          await f.engine.execute(f.item.id);
          f.broker.getOrderByClientId = async () => accepted(f.posts[0], { filled_qty: filled, filled_avg_price: '99.99' });
        }
        const result = await (phase === 'submission' ? f.engine.execute(f.item.id) : f.engine.reconcile(f.item.id));
        assert.equal(result.state, 'UNKNOWN', `${phase}: ${String(filled)}`);
        assert.equal(result.reservedCash, 200); assert.equal(result.remainingQty, 2);
        assert.equal(f.posts.length, 1);
      } finally { f.db.close(); }
    }
  }
});

test('broker filled quantity accepts valid zero and fractional decimal strings through nine places', async () => {
  for (const filled of ['0', '0.000000000', '0.000000001', '0.1', '1.000000000']) {
    const f = await fixture();
    try {
      f.broker.submitLimitOrder = async body => { f.posts.push(body); return accepted(body, {
        status: Number(filled) > 0 ? 'partially_filled' : 'new', filled_qty: filled, filled_avg_price: '99.99'
      }); };
      const result = await f.engine.execute(f.item.id);
      assert.equal(result.state, Number(filled) > 0 ? 'PARTIALLY_FILLED' : 'ACKNOWLEDGED', filled);
      assert.equal(result.filledQty, Number(filled));
    } finally { f.db.close(); }
  }
});

test('old policy reconciliation survives expired approval and pending cancel retains reserve until terminal confirmation', async () => {
  const f = await fixture();
  try {
    await f.engine.execute(f.item.id); f.setNow(NOW + 3600000);
    const engine = createLiveExecutionEngine({ ...f.options, policyVersion: 'policy-v2',
      store: createTradeIntentStore(f.db, { ...scope, policyVersion: 'policy-v2' }) });
    f.broker.getOrderByClientId = async () => accepted(f.posts[0], { status: 'pending_cancel' });
    assert.equal((await engine.reconcile(f.item.id)).reservedCash, 200);
    f.broker.getOrderByClientId = async () => accepted(f.posts[0], { status: 'canceled' });
    assert.equal((await engine.reconcile(f.item.id)).state, 'CANCELED');
    assert.equal((await f.store.listActiveIntents()).length, 0);
  } finally { f.db.close(); }
});

test('a different broker order ID and impossible partial-fill status retain UNKNOWN reserves', async () => {
  for (const change of [{ id: 'different-broker-order' }, { status: 'partially_filled', filled_qty: '0' }]) {
    const f = await fixture();
    try {
      await f.engine.execute(f.item.id);
      f.broker.getOrderByClientId = async () => accepted(f.posts[0], change);
      const result = await f.engine.reconcile(f.item.id);
      assert.equal(result.state, 'UNKNOWN'); assert.equal(result.reservedCash, 200);
    } finally { f.db.close(); }
  }
});

test('late partial reconciliation cannot overwrite terminal confirmation', async () => {
  const f = await fixture();
  let release;
  try {
    await f.engine.execute(f.item.id);
    const delayed = new Promise(resolve => { release = resolve; });
    let calls = 0;
    f.broker.getOrderByClientId = async () => ++calls === 1 ? delayed : accepted(f.posts[0], {
      status: 'filled', filled_qty: '2', filled_avg_price: '99.99'
    });
    const old = f.engine.reconcile(f.item.id);
    while (calls === 0) await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.engine.reconcile(f.item.id)).state, 'FILLED');
    release(accepted(f.posts[0], { status: 'partially_filled', filled_qty: '1', filled_avg_price: '99.99' }));
    assert.equal((await old).state, 'FILLED'); assert.equal(f.posts.length, 1);
  } finally { release?.(null); f.db.close(); }
});
test('actual favorable sell fill notional is durably retained using exact decimal arithmetic',async()=>{
 const f=await fixture({...order,side:'sell'});try{
  f.broker.submitLimitOrder=async body=>{f.posts.push(body);return accepted(body,{status:'filled',filled_qty:body.qty,filled_avg_price:'101.000000000000000001'});};
  const result=await createLiveExecutionEngine(f.options).execute(f.item.id);
  assert.equal(result.state,'FILLED');assert.equal(result.filledNotionalCents,'20201');
  assert.equal((await f.store.getIntent(result.id,{now:NOW})).filledNotionalCents,'20201');
  assert.ok(result.dispatchStartedAt);assert.equal(f.posts.length,1);
 }finally{f.db.close();}
});
test('expired pre-dispatch claim can be fenced and resolved but attempted or legacy dispatch cannot',async()=>{
 const f=await fixture();try{
  const clientOrderId=await tradeClientOrderIdFor(f.item);
  await f.store.claimIntent(f.item.id,{expectedHash:f.item.payloadHash,clientOrderId,reservedCash:200,remainingQty:2,claimedAt:iso(NOW)});
  await assert.rejects(f.store.resolveUnsubmitted(f.item.id,{payloadHash:f.item.payloadHash,reviewerId:'owner',note:'Inspected synthetic pre-dispatch claim.',now:NOW+1000}));
  const result=await f.store.resolveUnsubmitted(f.item.id,{payloadHash:f.item.payloadHash,reviewerId:'owner',note:'Inspected synthetic pre-dispatch claim.',now:NOW+301000});
  assert.equal(result.state,'REJECTED');assert.equal(result.reservedCash,0);
  assert.equal(await f.store.markDispatchStarted(f.item.id,{payloadHash:f.item.payloadHash,now:NOW+301000}),false);
  assert.equal(f.posts.length,0);
 }finally{f.db.close();}
 const g=await fixture();try{
  await g.engine.execute(g.item.id);g.setNow(NOW+301000);
  await assert.rejects(g.store.resolveUnsubmitted(g.item.id,{payloadHash:g.item.payloadHash,reviewerId:'owner',note:'An attempted POST cannot be cleared from a 404.',now:NOW+301000}));
  assert.equal((await g.store.getIntent(g.item.id,{now:NOW+301000})).state,'ACKNOWLEDGED');
 }finally{g.db.close();}
});
test('terminal audit records a correction discrepancy without regressing fills or releasing a new reservation',async()=>{
 const f=await fixture();try{
  f.broker.submitLimitOrder=async body=>{f.posts.push(body);return accepted(body,{status:'filled',filled_qty:body.qty,filled_avg_price:'99'});};
  await f.engine.execute(f.item.id);
  f.broker.getOrderByClientId=async()=>accepted(f.posts[0],{status:'canceled',filled_qty:'1',filled_avg_price:'99'});
  const audited=await f.engine.audit(f.item.id);
  assert.equal(audited.intent.state,'FILLED');assert.equal(audited.intent.filledQty,2);
  assert.equal(audited.audit.discrepancy,true);assert.equal(audited.audit.observation.filledQty,'1');
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_execution_audits WHERE discrepancy=1').first()).n,1);
  await f.engine.audit(f.item.id);assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_execution_audits').first()).n,1);
  assert.equal(f.posts.length,1);
 }finally{f.db.close();}
});

test('fresh missing lookup confirms local quote rejection without inventing a broker discrepancy',async()=>{
 for(const reason of ['WIDE_QUOTE','PRICE_MOVED','STALE_DATA']){
  const f=await fixture();try{
   const engine=createLiveExecutionEngine({...f.options,validateSnapshot:async()=>{throw Object.assign(Error('Synthetic local quote refusal'),{code:reason});}});
   const rejected=await engine.execute(f.item.id);assert.equal(rejected.state,'REJECTED');assert.equal(rejected.dispatchStartedAt,null);
   let lookups=0;f.broker.getOrderByClientId=async()=>{lookups++;return null;};
   const first=await engine.audit(f.item.id);
   assert.deepEqual(first.audit.observation,{kind:'not_submitted',code:'LOCAL_PREFLIGHT_REJECTED',reason});assert.equal(first.audit.discrepancy,false);assert.equal(first.audit.checkedAt,iso(NOW));
   f.setNow(NOW+1000);const again=await engine.audit(f.item.id);assert.equal(again.audit.id,first.audit.id);assert.equal(again.audit.observedAt,first.audit.observedAt);assert.equal(again.audit.checkedAt,iso(NOW+1000));
   assert.deepEqual(again.intent,rejected);assert.equal(lookups,2);assert.equal(f.posts.length,0);
   assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_execution_audits WHERE discrepancy=1').first()).n,0);
  }finally{f.db.close();}
 }
});

test('missing attempted or legacy-uncertain rejection and unknown reservations remain discrepant',async()=>{
 for(const variant of ['generic','attempted','broker-fields','filled','unknown']){
  const f=await fixture();try{
   const clientOrderId=await tradeClientOrderIdFor(f.item);
   await f.store.claimIntent(f.item.id,{expectedHash:f.item.payloadHash,clientOrderId,reservedCash:200,remainingQty:2,claimedAt:iso(NOW)});
   if(variant==='attempted')assert.equal(await f.store.markDispatchStarted(f.item.id,{payloadHash:f.item.payloadHash,now:NOW}),true);
   const input={state:variant==='unknown'?'UNKNOWN':'REJECTED',reason:variant==='generic'?'BROKER_REJECTED':'WIDE_QUOTE',reservedCash:variant==='unknown'?200:0,remainingQty:variant==='unknown'?2:0,updatedAt:iso(NOW)};
   if(variant==='broker-fields')Object.assign(input,{brokerOrderId:'legacy-broker-id',brokerStatus:'rejected'});
   if(variant==='filled')Object.assign(input,{filledQty:1,filledAveragePrice:'99'});
   await f.store.finishIntent(f.item.id,input);f.broker.getOrderByClientId=async()=>null;
   const checked=await f.engine.audit(f.item.id);assert.equal(checked.audit.discrepancy,true);assert.deepEqual(checked.audit.observation,{kind:'missing',code:'ORDER_NOT_FOUND'});
   if(variant==='unknown')assert.equal(checked.intent.reservedCash,200);assert.equal(f.posts.length,0);
  }finally{f.db.close();}
 }
});

test('a local quote refusal journals the numbers it was decided on, beside the code',async()=>{
 // The code alone left card 9a3d91de unanswerable after the fact. The engine has
 // to carry the validator's observed numbers into the journal -- a mutation that
 // drops them here is silent everywhere else.
 const f=await fixture();try{
  const engine=createLiveExecutionEngine({...f.options,validateSnapshot:async()=>{
    throw Object.assign(Error('Synthetic local quote refusal'),{code:'WIDE_QUOTE',detail:'bid 174.05 ask 172.10'});}});
  const rejected=await engine.execute(f.item.id);
  assert.equal(rejected.state,'REJECTED');
  assert.equal(rejected.reason,'WIDE_QUOTE','the code stays a bare code the browser can match');
  assert.equal(rejected.reasonDetail,'bid 174.05 ask 172.10','and the numbers ride beside it');
  assert.equal(f.posts.length,0,'nothing was sent to the broker');
 }finally{f.db.close();}
});

test('a refusal with no observed numbers journals none, and is not an error',async t=>{
 // Not every refusal has a quote behind it: a stale snapshot or an unavailable
 // account has nothing to report, and must not be made to invent a value.
 const f=await fixture();try{
  const engine=createLiveExecutionEngine({...f.options,validateSnapshot:async()=>{
    throw Object.assign(Error('Synthetic stale refusal'),{code:'STALE_DATA'});}});
  const rejected=await engine.execute(f.item.id);
  assert.equal(rejected.state,'REJECTED');assert.equal(rejected.reason,'STALE_DATA');
  assert.equal(rejected.reasonDetail,null);
 }finally{f.db.close();}
});

test('a real broker response contradicts a provable pre-dispatch rejection even when the broker reports rejected with zero fills',async()=>{
 const f=await fixture();try{
  const engine=createLiveExecutionEngine({...f.options,validateSnapshot:async()=>{throw Object.assign(Error('Synthetic local quote refusal'),{code:'WIDE_QUOTE'});}});
  const rejected=await engine.execute(f.item.id);
  f.broker.getOrderByClientId=async()=>accepted({symbol:order.symbol,side:order.side,qty:order.qty,limit_price:order.limitPrice,type:'limit',time_in_force:'day',extended_hours:false,client_order_id:rejected.clientOrderId},{status:'rejected'});
  const checked=await engine.audit(f.item.id);assert.equal(checked.audit.observation.kind,'order');assert.equal(checked.audit.observation.state,'REJECTED');assert.equal(checked.audit.discrepancy,true);
  assert.equal(checked.intent.brokerOrderId,null);assert.equal(f.posts.length,0);
 }finally{f.db.close();}
});


test('the cash engine refuses a protect-a-holding card by name, not as a malformed order',async()=>{
 // Nothing routes a protect card here: approving one goes to the protective
 // journal instead. This is the guard for when something eventually does, and
 // it must name what the card is -- a card with no order -- rather than report
 // it as a broken one and leave whoever reads the journal guessing.
 const db=database(),store=createTradeIntentStore(db,scope);stores.set(store,db);
 try{
  const protectPayload={protect:{symbol:'DEMO',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false},
   rationale:'Synthetic execution fixture.',risk:'No actual broker calls.',sources:[{title:'Fixture',url:'https://example.com'}]};
  const pending=await store.createPending(protectPayload,{now:NOW-1000,
   contextReceiptId:(await mintProof(db,scope,'DEMO',NOW-1000)).contextReceiptId});
  const item=await store.decideExplicit(pending.id,{payloadHash:pending.payloadHash,reviewerId:scope.owner,decision:'approve',now:NOW-1});
  const posts=[];
  const engine=createLiveExecutionEngine({store,accountId:scope.accountId,policyVersion:scope.policyVersion,now:()=>NOW,
   broker:{mode:'live',accountId:scope.accountId,async snapshot(){return {mode:'live',account:{id:scope.accountId},capturedAt:iso(NOW)};},
    async submitLimitOrder(body){posts.push(body);return accepted(body);},async getOrderByClientId(){return null;}},
   validateSnapshot:async()=>({validUntil:NOW+10000})});
  await assert.rejects(engine.execute(item.id),code('NOT_AN_ORDER'));
  assert.equal(posts.length,0);
  assert.equal((await store.getIntent(item.id,{now:NOW})).state,'APPROVED');
 }finally{db.close();}
});
