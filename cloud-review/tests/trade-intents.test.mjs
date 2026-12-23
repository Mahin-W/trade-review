import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { database } from './db.mjs';
import * as tradeIntents from '../src/trade-intents.mjs';
import {mintProof,seedLegacyPending} from './context-fixture.mjs';
const { hashTradeIntent, tradeClientOrderIdFor, TRADE_INTENT_LIMITS, tradeOrderAmounts, hashTradeProposalPayload } = tradeIntents;
const stores=new WeakMap();
function createTradeIntentStore(db,binding){const store=tradeIntents.createTradeIntentStore(db,binding);stores.set(store,{db,binding});return store;}
const scope = { owner: 'owner', accountId: 'live-account', mode: 'live', policyVersion: 'reviewed-v1' };
const NOW = Date.parse('2026-11-16T15:00:00.000Z');
const at = delta => new Date(NOW + delta).toISOString();
const payload = (change = {}) => ({
  order: { symbol: 'DEMO', side: 'buy', qty: '10', limitPrice: '100.00', timeInForce: 'day' },
  rationale: 'Synthetic test fixture; no order is submitted.',
  risk: 'Synthetic risk description.',
  sources: [{ title: 'Source shape fixture', url: 'https://www.sec.gov/newsroom' }], ...change
});
const fail = status => error => error.status === status;
const create = async (store, data = payload(), now = NOW) => {
 const {db,binding}=stores.get(store);
 const subject=data?.order?.symbol??data?.protect?.symbol??'';
 const proof=binding.mode==='live'&&Number.isSafeInteger(now)&&now>=0&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(subject)?await mintProof(db,binding,subject,now):null;
 return store.createPending(data, { now,...(proof?{contextReceiptId:proof.contextReceiptId}:{}) });
};
async function approved(store, data = payload(), now = NOW) {
  const item = await create(store, data, now);
  return store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: scope.owner, decision: 'approve', now: now + 1 });
}
async function claim(store, item, delta = 2, overrides = {}) {
  return store.claimIntent(item.id, { expectedHash: item.payloadHash, clientOrderId: await tradeClientOrderIdFor(item),
    reservedCash: item.payload.order.side === 'buy' ? 1000 : 0, remainingQty: 10, claimedAt: at(delta), ...overrides });
}
const patch = (state, delta, change = {}) => ({ state, reservedCash: 1000, remainingQty: 10, updatedAt: at(delta), ...change });

test('exports a separate persistent trade-intent store', () => {
  assert.equal(typeof createTradeIntentStore, 'function');
  assert.equal(typeof hashTradeIntent, 'function');
  assert.equal(typeof tradeClientOrderIdFor, 'function');
});
test('legacy pending content cannot gain approval without evidence but may be declined',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope),item=await store.createPending(payload(),{now:NOW});
  assert.equal(item.evidence,null);assert.equal(item.payloadHash,await hashTradeIntent(item));
  await assert.rejects(store.decideExplicit(item.id,{decision:'approve',payloadHash:item.payloadHash,reviewerId:scope.owner,now:NOW+1}),fail(409));
  assert.equal((await store.decideExplicit(item.id,{decision:'decline',payloadHash:item.payloadHash,reviewerId:scope.owner,now:NOW+1})).state,'DECLINED');
 }finally{db.close();}
});
test('persisted fifteen-, thirty- and sixty-minute live tickets and their request receipts never gain the ninety-minute deadline',async()=>{
 for(const duration of [900000,1800000,3600000]){
 const db=database();try{
  const store=createTradeIntentStore(db,scope),item=await seedLegacyPending(db,scope,payload(),NOW,duration);
  const contextReceiptId=item.evidence.contextReceiptId,requestHash=await hashTradeProposalPayload(payload(),contextReceiptId),requestKey='legacy-immutable-retry';
  await db.prepare('INSERT INTO claude_trade_receipts(owner,account_id,mode,request_key,payload_hash,intent_id) VALUES(?,?,?,?,?,?)').bind(scope.owner,scope.accountId,scope.mode,requestKey,requestHash,item.id).run();
  const approved=await store.decideExplicit(item.id,{decision:'approve',reviewerId:scope.owner,payloadHash:item.payloadHash,now:NOW+duration-1});
  assert.equal(approved.expiresAt,at(duration));assert.equal(await claim(store,approved,duration),false);
  const replay=await store.createPendingOnce(payload(),{requestKey,requestHash,contextReceiptId,now:NOW+duration});
  assert.equal(replay.created,false);assert.equal(replay.intent.state,'EXPIRED');
  assert.equal(replay.intent.id,item.id);assert.equal(replay.intent.expiresAt,item.expiresAt);assert.equal(replay.intent.payloadHash,item.payloadHash);
  assert.deepEqual(replay.intent.evidence,item.evidence);
 }finally{db.close();}
 }
});
test('paper intents retain fifteen-minute review duration',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,{...scope,mode:'paper'}),item=await create(store);
  assert.equal(item.expiresAt,at(900000));
  assert.equal((await store.getIntent(item.id,{now:NOW+900000})).state,'EXPIRED');
 }finally{db.close();}
});
test('context evidence binds the hash and exact request identity, expires without refreshing replay, and cannot cross accounts',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope),evidence=await mintProof(db,scope,'DEMO',NOW),contextReceiptId=evidence.contextReceiptId;
  const requestHash=await hashTradeProposalPayload(payload(),contextReceiptId),options={requestKey:'proof-replay',requestHash,contextReceiptId,now:NOW+119999};
  const first=await store.createPendingOnce(payload(),options);assert.deepEqual(first.intent.evidence,evidence);
  assert.notEqual(await hashTradeIntent({...first.intent,evidence:null}),first.intent.payloadHash);
  await assert.rejects(db.prepare('UPDATE trade_intents SET evidence=NULL WHERE id=?').bind(first.intent.id).run());
  await assert.rejects(createTradeIntentStore(db,{...scope,accountId:'another'}).createPending(payload(),{contextReceiptId,now:NOW+1}),fail(409));
  const duringReview=await store.createPendingOnce(payload(),{...options,now:NOW+45*60000});
  assert.equal(duringReview.created,false);assert.equal(duringReview.intent.state,'PENDING');assert.equal(duringReview.intent.expiresAt,first.intent.expiresAt);assert.equal(duringReview.intent.payloadHash,first.intent.payloadHash);
  const replay=await store.createPendingOnce(payload(),{...options,now:NOW+5400001});
  assert.equal(replay.created,false);assert.equal(replay.intent.state,'EXPIRED');assert.equal(replay.intent.expiresAt,first.intent.expiresAt);assert.equal(replay.intent.payloadHash,first.intent.payloadHash);
  const next=(await mintProof(db,scope,'DEMO',NOW+5400001)).contextReceiptId;
  await assert.rejects(store.createPendingOnce(payload(),{requestKey:options.requestKey,contextReceiptId:next,requestHash:await hashTradeProposalPayload(payload(),next),now:NOW+5400001}),fail(409));
  await assert.rejects(store.createPending(payload({rationale:'new stale context'}),{contextReceiptId,now:NOW+600000}),fail(409));
 }finally{db.close();}
});
test('new source dates cannot claim the future and old sources remain explicitly unverified',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  await assert.rejects(create(store,payload({sources:[{title:'Future',url:'https://www.sec.gov/',publishedAt:at(1)}]})),fail(400));
  const item=await create(store,payload({sources:[{title:'Historical',url:'https://www.sec.gov/',publishedAt:'2020-01-01T00:00:00.000Z'}]}));
  assert.equal(item.evidence.sourceVerification,'unverified');assert.equal(item.payload.sources[0].publishedAt,'2020-01-01T00:00:00.000Z');
 }finally{db.close();}
});

test('stores exact reviewed live content with server-bound account, mode, policy and ninety-minute expiry', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), input = payload(), item = await create(store, input);
    assert.deepEqual(item.payload, input);
    assert.equal(item.policyVersion, scope.policyVersion);
    assert.equal(item.accountId, scope.accountId);
    assert.equal(item.mode, 'live');
    assert.equal(item.createdAt, at(0)); assert.equal(item.expiresAt, at(5400000));
    assert.equal(item.state, 'PENDING'); assert.equal(item.approval, null);
    assert.equal(item.payloadHash, await hashTradeIntent(item));
    input.order.qty = '200';
    assert.equal((await store.getIntent(item.id, { now: NOW })).payload.order.qty, '10');
    assert.equal((await db.prepare('SELECT count(*) AS n FROM proposals').first()).n, 0);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_intents').first()).n, 0);
    assert.deepEqual((await store.listIntents({ now: NOW })).map(row => row.id), [item.id]);
  } finally { db.close(); }
});

test('hash binds every reviewed field and trusted scope while ignoring JSON key order', async () => {
  const db = database();
  try {
    const item = await create(createTradeIntentStore(db, scope));
    for (const change of [{ owner: 'other' }, { accountId: 'other' }, { mode: 'paper' }, { policyVersion: 'v2' },
      { createdAt: at(1) }, { expiresAt: at(900001) }, { payload: payload({ risk: 'Different risk' }) },
      { payload: payload({ order: { ...item.payload.order, qty: '11' } }) }]) {
      assert.notEqual(await hashTradeIntent({ ...item, ...change }), item.payloadHash);
    }
    assert.equal(await hashTradeIntent({ ...item, payload: { sources: item.payload.sources, risk: item.payload.risk,
      rationale: item.payload.rationale, order: { timeInForce: 'day', limitPrice: '100.00', qty: '10', side: 'buy', symbol: 'DEMO' } } }), item.payloadHash);
    assert.match(await tradeClientOrderIdFor(item), /^tri-[a-f0-9]{40}$/);
    assert.equal(await tradeClientOrderIdFor(item), await tradeClientOrderIdFor(item));
  } finally { db.close(); }
});

test('rejects untrusted metadata, invalid quantities, unsupported envelopes and nonfinite values before storage', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), order = payload().order;
    const invalid = [null, [], {}, payload({ approval: { decision: 'approve' } }), payload({ accountId: 'other' }),
      payload({ mode: 'live' }), payload({ policyVersion: 'fake' }), payload({ controls: { settlementVerified: true } }),
      payload({ riskEvidence: {} }), payload({ id: 'chosen' }), payload({ createdAt: at(0) }),
      payload({ rationale: ' ' }), payload({ risk: '' }), payload({ sources: [] }),
      ...[1, 1.5, '1.1234567891', '01', '0', '-1', '1e2', Infinity, NaN].map(qty => payload({ order: { ...order, qty } })),
      ...['0', '1.001', 'NaN', 'Infinity', '-1', '1e2', 100, Infinity].map(limitPrice => payload({ order: { ...order, limitPrice } })),
      payload({ order: { ...order, type: 'market' } }), payload({ order: { ...order, timeInForce: 'gtc' } }),
      payload({ order: { ...order, side: 'short' } }), payload({ order: { ...order, symbol: 'bad symbol' } }),
      payload({ rationale: 'x'.repeat(TRADE_INTENT_LIMITS.rationaleCharacters + 1) }),
      payload({ risk: 'x'.repeat(TRADE_INTENT_LIMITS.riskCharacters + 1) })];
    for (const data of invalid) await assert.rejects(create(store, data), fail(400));
    for (const now of [NaN, Infinity, -1, 1.5, 'today']) await assert.rejects(create(store, payload(), now), fail(503));
    assert.equal((await db.prepare('SELECT count(*) AS n FROM trade_intents').first()).n, 0);
    const subdollar = await create(store, payload({ order: { ...order, limitPrice: '0.1234' } }));
    assert.equal(subdollar.payload.order.limitPrice, '0.1234');
  } finally { db.close(); }
});

test('shared exact arithmetic supports nine-decimal quantities and precise partial reservations without rounding the reviewed envelope', async () => {
  assert.equal(typeof tradeOrderAmounts, 'function');
  const order = { ...payload().order, qty: '0.3', limitPrice: '0.07' };
  assert.deepEqual(tradeOrderAmounts(order), { qty: 0.3, price: 0.07, notional: 0.03,
    filledQty: 0, remainingQty: 0.3, reservedCash: 0.03 });
  assert.deepEqual(tradeOrderAmounts(order, '0.1'), { qty: 0.3, price: 0.07, notional: 0.03,
    filledQty: 0.1, remainingQty: 0.2, reservedCash: 0.02 });
  assert.equal(tradeOrderAmounts({ ...order, qty: '0.000000001' }).qty, 0.000000001);
  assert.throws(() => tradeOrderAmounts({ ...order, qty: '123456789.123456789' }));
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store, payload({ order }));
    assert.equal(item.payload.order.qty, '0.3');
    assert.equal(await claim(store, item, 2, { remainingQty: 0.3, reservedCash: 0.03 }), true);
    const result = await store.finishIntent(item.id, patch('PARTIALLY_FILLED', 3, {
      filledQty: 0.1, remainingQty: 0.2, reservedCash: 0.02
    }));
    assert.equal(result.remainingQty, 0.2); assert.equal(result.reservedCash, 0.02);
  } finally { db.close(); }
});

test('account active recovery includes older owners and policy versions regardless of inbox pagination', async () => {
  const db = database();
  try {
    const oldStore = createTradeIntentStore(db, scope), active = await approved(oldStore);
    assert.equal(await claim(oldStore, active), true);
    for (let i = 0; i < 51; i++) {
      const recent = await create(oldStore, payload(), NOW + 10 + i);
      await oldStore.decideExplicit(recent.id, { payloadHash: recent.payloadHash, reviewerId: scope.owner,
        decision: 'decline', now: NOW + 10 + i });
    }
    assert.ok(!(await oldStore.listIntents({ now: NOW + 100 })).some(item => item.id === active.id));
    const current = createTradeIntentStore(db, { ...scope, owner: 'new-owner', policyVersion: 'v2' });
    const recovered = await current.listActiveIntents();
    assert.equal(recovered.length, 1); assert.equal(recovered[0].id, active.id);
    assert.equal(recovered[0].owner, scope.owner); assert.equal(recovered[0].policyVersion, scope.policyVersion);
    assert.deepEqual(await createTradeIntentStore(db, { ...scope, accountId: 'other' }).listActiveIntents(), []);
  } finally { db.close(); }
});

function serializedTransactions(db) {
  // D1 serializes atomic batches. The local SQLite shim yields between each
  // statement, so serialize its transaction boundary to match that contract.
  let queued = Promise.resolve();
  return { ...db, batch(statements) {
    const result = queued.then(() => db.batch(statements));
    queued = result.catch(() => {}); return result;
  } };
}

test('idempotent proposal creation atomically binds one intent to a scoped immutable receipt across concurrent retries', async () => {
  const db = database(), durable = serializedTransactions(db);
  try {
    const store = createTradeIntentStore(durable, scope), requestKey = 'claude-test-1';
    assert.equal(typeof store.createPendingOnce, 'function');
    const contextReceiptId=(await mintProof(db,scope,'DEMO',NOW)).contextReceiptId;
    const requestHash = await hashTradeProposalPayload(payload(),contextReceiptId);
    const results = await Promise.all(Array.from({ length: 5 }, () => store.createPendingOnce(payload(), { requestKey, requestHash,contextReceiptId, now: NOW })));
    assert.equal(results.filter(result => result.created).length, 1);
    assert.equal(new Set(results.map(result => result.intent.id)).size, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM claude_trade_receipts').first()).n, 1);
    const item = results[0].intent;
    await store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: scope.owner, decision: 'approve', now: NOW + 1 });
    const replay = await store.createPendingOnce(payload(), { requestKey, requestHash,contextReceiptId, now: NOW + 2 });
    assert.equal(replay.created, false); assert.equal(replay.intent.id, item.id); assert.equal(replay.intent.state, 'APPROVED');
    await assert.rejects(db.prepare("UPDATE claude_trade_receipts SET payload_hash=? WHERE intent_id=?").bind('a'.repeat(64), item.id).run());
  } finally { db.close(); }
});

test('idempotent keys conflict on changed content, cannot trust a supplied wrong digest, and isolate accounts', async () => {
  const db = database(), durable = serializedTransactions(db);
  try {
    const store = createTradeIntentStore(durable, scope), requestKey = 'claude-key', requestHash = await hashTradeProposalPayload(payload());
    await store.createPendingOnce(payload(), { requestKey, requestHash, now: NOW });
    const changed = payload({ risk: 'Changed risk text.' });
    await assert.rejects(store.createPendingOnce(changed, { requestKey, requestHash: await hashTradeProposalPayload(changed), now: NOW }), fail(409));
    await assert.rejects(store.createPendingOnce(changed, { requestKey: 'new-key', requestHash, now: NOW }), fail(400));
    const other = createTradeIntentStore(durable, { ...scope, accountId: 'other' });
    assert.equal((await other.createPendingOnce(payload(), { requestKey, requestHash, now: NOW })).created, true);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 2);
  } finally { db.close(); }
});

test('a receipt-write failure rolls back the pending intent instead of leaving an untracked duplicate', async () => {
  const db = database();
  try {
    const broken = { ...db, batch(statements) { return db.batch([...statements.slice(0, 1), db.prepare('INSERT INTO table_that_does_not_exist VALUES(1)')]); } };
    const store = createTradeIntentStore(broken, scope), requestHash = await hashTradeProposalPayload(payload());
    await assert.rejects(store.createPendingOnce(payload(), { requestKey: 'crash-retry', requestHash, now: NOW }));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM claude_trade_receipts').first()).n, 0);
    const recovered = createTradeIntentStore(db, scope);
    assert.equal((await recovered.createPendingOnce(payload(), { requestKey: 'crash-retry', requestHash, now: NOW })).created, true);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 1);
  } finally { db.close(); }
});

test('validates source URL and optional publication time shape without claiming source verification', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope);
    for (const url of ['http://example.com', 'javascript:alert(1)', 'https://localhost/', 'https://127.0.0.1/',
      'https://user:secret@example.com/', 'https://example.com:8443/', 'https://service.internal/']) {
      await assert.rejects(create(store, payload({ sources: [{ title: 'x', url }] })), fail(400));
    }
    for (const source of [{ title: 'x', url: 'https://example.com', verified: true },
      { title: 'x', url: 'https://example.com', publishedAt: '2026-02-30T00:00:00.000Z' }]) {
      await assert.rejects(create(store, payload({ sources: [source] })), fail(400));
    }
    const item = await create(store, payload({ sources: [{ title: 'x', url: 'https://example.com', publishedAt: at(-1000) }] }));
    assert.deepEqual(item.payload.sources, [{ title: 'x', url: 'https://example.com', publishedAt: at(-1000) }]);
  } finally { db.close(); }
});

test('rejects sparse sources and preserves exact cent reservation for small decimal prices', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope);
    await assert.rejects(create(store, payload({ sources: Array(1) })), fail(400));
    const data = payload({ order: { symbol: 'DEMO', side: 'buy', qty: '4', limitPrice: '0.07', timeInForce: 'day' } });
    const item = await approved(store, data);
    assert.equal(await claim(store, item, 2, { reservedCash: 0.28, remainingQty: 4 }), true);
    const partial = await store.finishIntent(item.id, patch('PARTIALLY_FILLED', 3, {
      filledQty: 1, remainingQty: 3, reservedCash: 0.21
    }));
    assert.equal(partial.reservedCash, 0.21);
  } finally { db.close(); }
});

test('owner/account/mode isolation and exact hash prevent approval replay', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await create(store);
    for (const other of [{ owner: 'other' }, { accountId: 'other' }, { mode: 'paper' }]) {
      const isolated = createTradeIntentStore(db, { ...scope, ...other });
      assert.equal(await isolated.getIntent(item.id, { now: NOW }), null);
      assert.deepEqual(await isolated.listIntents({ now: NOW }), []);
      await assert.rejects(isolated.decideExplicit(item.id, { payloadHash: item.payloadHash,
        reviewerId: other.owner ?? scope.owner, decision: 'approve', now: NOW }), fail(409));
    }
    await assert.rejects(store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: 'machine', decision: 'approve', now: NOW }), fail(403));
    await assert.rejects(store.decideExplicit(item.id, { payloadHash: 'f'.repeat(64), reviewerId: scope.owner, decision: 'approve', now: NOW }), fail(409));
    await assert.rejects(store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: scope.owner, decision: 'approve', now: NOW - 1 }), fail(409));
    assert.equal((await store.getIntent(item.id, { now: NOW })).state, 'PENDING');
  } finally { db.close(); }
});

test('simultaneous approve/decline produces exactly one immutable decision', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await create(store);
    const results = await Promise.allSettled(['approve', 'decline'].map(decision => store.decideExplicit(item.id,
      { payloadHash: item.payloadHash, reviewerId: scope.owner, decision, now: NOW + 1 })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const saved = await store.getIntent(item.id, { now: NOW + 2 });
    assert.equal(saved.approval.reviewerId, scope.owner);
    assert.equal(saved.approval.payloadHash, item.payloadHash);
    assert.equal(saved.approval.approvedAt, at(1));
    await assert.rejects(store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: scope.owner, decision: 'approve', now: NOW + 2 }), fail(409));
  } finally { db.close(); }
});

test('current policy rejects approval and claim of older policy intents while preserving history and explicit decline', async () => {
  const db = database();
  try {
    const oldStore = createTradeIntentStore(db, scope);
    const current = createTradeIntentStore(db, { ...scope, policyVersion: 'reviewed-v2' });
    const pending = await create(oldStore), alreadyApproved = await approved(oldStore, payload({ rationale: 'Already reviewed fixture.' }));
    await assert.rejects(current.decideExplicit(pending.id, { payloadHash: pending.payloadHash,
      reviewerId: scope.owner, decision: 'approve', now: NOW + 2 }), fail(409));
    assert.equal((await current.getIntent(pending.id, { now: NOW + 2 })).state, 'PENDING');
    assert.equal(await claim(current, alreadyApproved, 2), false);
    assert.equal((await current.getIntent(alreadyApproved.id, { now: NOW + 2 })).state, 'APPROVED');
    assert.equal((await current.listIntents({ now: NOW + 2 })).length, 2);
    const declined = await current.decideExplicit(pending.id, { payloadHash: pending.payloadHash,
      reviewerId: scope.owner, decision: 'decline', now: NOW + 3 });
    assert.equal(declined.state, 'DECLINED');
    assert.equal(declined.policyVersion, 'reviewed-v1');
    const fresh = await approved(current);
    assert.equal(fresh.policyVersion, 'reviewed-v2');
    assert.equal(await claim(current, fresh, 4), true);
  } finally { db.close(); }
});

test('policy change retains all old active reservations and permits reconciliation before a current-policy claim', async () => {
  const db = database();
  try {
    const oldStore = createTradeIntentStore(db, scope), active = await approved(oldStore);
    assert.equal(await claim(oldStore, active), true);
    await oldStore.finishIntent(active.id, patch('UNKNOWN', 3));
    const current = createTradeIntentStore(db, { ...scope, policyVersion: 'reviewed-v2' });
    const next = await approved(current);
    const reservations = await current.listReservations(scope.accountId, scope.mode);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].id, active.id);
    assert.equal(reservations[0].reservedCash, 1000);
    assert.equal(await claim(current, next, 4), false);
    const reconciled = await current.finishIntent(active.id, patch('FILLED', 5, {
      filledQty: 10, remainingQty: 0, reservedCash: 0
    }));
    assert.equal(reconciled.state, 'FILLED');
    assert.equal(reconciled.policyVersion, 'reviewed-v1');
    assert.deepEqual(await current.listReservations(scope.accountId, scope.mode), []);
    assert.equal(await claim(current, next, 6), true);
  } finally { db.close(); }
});

test('recreating a current-policy store cannot refresh stale approval or extend the original review deadline', async () => {
  const db = database();
  try {
    let store = createTradeIntentStore(db, scope);
    const stale = await approved(store), pending = await create(store), late = await create(store, payload({ rationale: 'Near-deadline fixture.' }));
    store = createTradeIntentStore(db, scope);
    assert.equal(await claim(store, stale, 300002), false);
    assert.equal((await store.getIntent(stale.id, { now: NOW + 300002 })).approval.approvedAt, at(1));
    const almostExpired = await store.decideExplicit(late.id, { payloadHash: late.payloadHash,
      reviewerId: scope.owner, decision: 'approve', now: NOW + 5399999 });
    assert.equal(await claim(store, almostExpired, 5400000), false);
    await assert.rejects(store.decideExplicit(pending.id, { payloadHash: pending.payloadHash,
      reviewerId: scope.owner, decision: 'approve', now: NOW + 5400000 }), fail(409));
    assert.equal((await store.getIntent(pending.id, { now: NOW + 5400000 })).state, 'EXPIRED');
  } finally { db.close(); }
});

test('silence expires pending intent exactly at deadline and never releases active orders', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await create(store), active = await approved(store, payload({ rationale: 'Active order fixture.' }));
    assert.equal(await claim(store, active), true);
    assert.equal((await store.getIntent(item.id, { now: NOW + 5399999 })).state, 'PENDING');
    assert.equal((await store.getIntent(item.id, { now: NOW + 5400000 })).state, 'EXPIRED');
    await assert.rejects(store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: scope.owner, decision: 'approve', now: NOW + 5400000 }), fail(409));
    assert.equal((await store.getIntent(active.id, { now: NOW + 5400000 })).state, 'SUBMITTING');
    assert.equal((await store.listReservations(scope.accountId, scope.mode))[0].reservedCash, 1000);
  } finally { db.close(); }
});

test('atomic account claim excludes every other owner and preserves independent account/mode scopes', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), items = await Promise.all([approved(store), approved(store, payload({ rationale: 'Second concurrent fixture.' }))]);
    const claims = await Promise.all(items.map(item => claim(store, item)));
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await claim(store, items[claims.indexOf(true)]), false);
    for (const different of [{ accountId: 'second-account' }, { mode: 'paper' }]) {
      const other = createTradeIntentStore(db, { ...scope, ...different }), item = await approved(other);
      assert.equal(await claim(other, item), true);
    }
    const otherOwner = createTradeIntentStore(db, { ...scope, owner: 'second-owner' });
    const pending = await create(otherOwner);
    const item = await otherOwner.decideExplicit(pending.id, { payloadHash: pending.payloadHash,
      reviewerId: 'second-owner', decision: 'approve', now: NOW + 1 });
    assert.equal(await claim(otherOwner, item), false);
    await assert.rejects(store.listReservations('second-account', scope.mode), fail(403));
  } finally { db.close(); }
});

test('claims require exact reservation, deterministic client ID, hash and fresh human approval', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store);
    for (const change of [{ reservedCash: 999 }, { remainingQty: 9 }, { remainingQty: 10.5 },
      { clientOrderId: `tri-${'0'.repeat(40)}` }, { claimedAt: 'nonsense' }]) {
      await assert.rejects(claim(store, item, 2, change), fail(400));
    }
    assert.equal(await claim(store, item, 2, { expectedHash: 'f'.repeat(64) }), false);
    assert.equal(await claim(store, item, 0), false);
    assert.equal(await claim(store, item, 300002), false);
    assert.equal(await claim(store, item, 300001), true);
  } finally { db.close(); }
});

test('unknown outcomes retain reserves and partial results cannot regress by time, filled quantity or state', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store), blocked = await approved(store);
    assert.equal(await claim(store, item), true);
    await store.finishIntent(item.id, patch('UNKNOWN', 3));
    assert.equal(await claim(store, blocked), false);
    await store.finishIntent(item.id, patch('PARTIALLY_FILLED', 5, { reservedCash: 600, remainingQty: 6, filledQty: 4 }));
    const stale = await store.finishIntent(item.id, patch('ACKNOWLEDGED', 4, { filledQty: 0 }));
    assert.equal(stale.state, 'PARTIALLY_FILLED'); assert.equal(stale.filledQty, 4);
    const regression = await store.finishIntent(item.id, patch('ACKNOWLEDGED', 6, { filledQty: 0 }));
    assert.equal(regression.state, 'PARTIALLY_FILLED');
    const sameFillRegression = await store.finishIntent(item.id, patch('ACKNOWLEDGED', 7, { reservedCash: 600, remainingQty: 6, filledQty: 4 }));
    assert.equal(sameFillRegression.state, 'PARTIALLY_FILLED');
    const uncertain = await store.finishIntent(item.id, patch('UNKNOWN', 8, { reservedCash: 0, remainingQty: 0 }));
    assert.equal(uncertain.reservedCash, 600); assert.equal(uncertain.remainingQty, 6);
    assert.equal((await store.listReservations(scope.accountId, scope.mode)).length, 1);
  } finally { db.close(); }
});

test('terminal results never regress or release another account reservation', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store);
    assert.equal(await claim(store, item), true);
    await assert.rejects(store.finishIntent(item.id, patch('FILLED', 3, { filledQty: 10 })), fail(400));
    const filled = await store.finishIntent(item.id, patch('FILLED', 4, { reservedCash: 0, remainingQty: 0, filledQty: 10 }));
    assert.equal(filled.state, 'FILLED');
    const ignored = await store.finishIntent(item.id, patch('UNKNOWN', 5));
    assert.equal(ignored.state, 'FILLED'); assert.equal(ignored.filledQty, 10);
    assert.deepEqual(await store.listReservations(scope.accountId, scope.mode), []);
    const other = createTradeIntentStore(db, { ...scope, accountId: 'other' });
    assert.equal(await other.finishIntent(item.id, patch('CANCELED', 6, { reservedCash: 0, remainingQty: 0 })), null);
  } finally { db.close(); }
});

test('a submitting observation cannot reduce the full reservation and sells cannot reserve fictitious cash', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store);
    assert.equal(await claim(store, item), true);
    await assert.rejects(store.finishIntent(item.id, patch('SUBMITTING', 3, { reservedCash: 0, remainingQty: 0 })), fail(400));
    await store.finishIntent(item.id, patch('CANCELED', 4, { reservedCash: 0, remainingQty: 0 }));
    const sold = await approved(store, payload({ order: { ...payload().order, side: 'sell' } }));
    assert.equal(await claim(store, sold, 5), true);
    await assert.rejects(store.finishIntent(sold.id, patch('ACKNOWLEDGED', 6)), fail(400));
  } finally { db.close(); }
});

test('SQL rejects immutable envelope/approval edits, invalid state transitions and a second active account row', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store), second = await approved(store);
    for (const [column, value] of [['payload', JSON.stringify(payload({ risk: 'changed' }))], ['account_id', 'other'],
      ['mode', 'paper'], ['policy_version', 'v2'], ['payload_hash', 'f'.repeat(64)], ['expires_at', at(999999)],
      ['approval', '{}'], ['state', 'FILLED']]) {
      await assert.rejects(db.prepare(`UPDATE trade_intents SET ${column}=? WHERE id=?`).bind(value, item.id).run());
    }
    assert.equal(await claim(store, item), true);
    await assert.rejects(db.prepare("UPDATE trade_intents SET state='SUBMITTING',client_order_id=?,reserved_cash=1000,remaining_qty=10 WHERE id=?")
      .bind(await tradeClientOrderIdFor(second), second.id).run());
    assert.equal((await store.getIntent(item.id, { now: NOW + 2 })).state, 'SUBMITTING');
  } finally { db.close(); }
});

test('durable file reopen retains unknown reservation and stable client ID', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trade-intents-'));
  let sqlite;
  function open() {
    sqlite = new DatabaseSync(join(dir, 'test.sqlite'));
    return { prepare(sql) { let args = []; return {
      bind(...values) { args = values; return this; },
      async first() { return sqlite.prepare(sql).get(...args) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async run() { const result = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; }
    }; } };
  }
  try {
    let db = open();
    const path = new URL('../migrations/', import.meta.url);
    for (const filename of readdirSync(path).filter(name => name.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL(filename, path), 'utf8'));
    let store = createTradeIntentStore(db, scope);
    const item = await approved(store), second = await approved(store);
    assert.equal(await claim(store, item), true);
    await store.finishIntent(item.id, patch('UNKNOWN', 3));
    sqlite.close(); db = open(); store = createTradeIntentStore(db, scope);
    const recovered = await store.getIntent(item.id, { now: NOW + 4 });
    assert.equal(recovered.state, 'UNKNOWN'); assert.equal(recovered.reservedCash, 1000);
    assert.equal(recovered.clientOrderId, await tradeClientOrderIdFor(item));
    assert.equal(await claim(store, second, 4), false);
  } finally { sqlite?.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('source RFC3339 offsets and provider precision normalize before immutable hashing and receipt replay',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope),contextReceiptId=(await mintProof(db,scope,'DEMO',NOW)).contextReceiptId;
  const dated=value=>payload({sources:[{title:'Provider',url:'https://www.sec.gov/',publishedAt:value}]});
  const canonical=dated('2026-11-16T13:00:00.000Z');
  for(const stamp of ['2026-11-16T13:00:00Z','2026-11-16T08:00:00-05:00','2026-11-16T13:00:00.000000000Z'])assert.equal(await hashTradeProposalPayload(dated(stamp),contextReceiptId),await hashTradeProposalPayload(canonical,contextReceiptId));
  const requestHash=await hashTradeProposalPayload(canonical,contextReceiptId),options={requestKey:'timestamp-normalization',requestHash,contextReceiptId,now:NOW};
  const first=await store.createPendingOnce(dated('2026-11-16T08:00:00-05:00'),options);
  assert.equal(first.intent.payload.sources[0].publishedAt,'2026-11-16T13:00:00.000Z');
  const repeat=await store.createPendingOnce(canonical,{...options,now:NOW+120001});assert.equal(repeat.created,false);assert.equal(repeat.intent.payloadHash,first.intent.payloadHash);assert.equal(repeat.intent.expiresAt,first.intent.expiresAt);
  for(const stamp of ['2026-02-30T00:00:00Z','2026-11-16T24:00:00Z','2026-11-16T13:00:00','2026-11-16'])await assert.rejects(hashTradeProposalPayload(dated(stamp),contextReceiptId));
 }finally{db.close();}
});
test('execution recovery migration preserves legacy reviewed bytes and treats prior active claims as attempted',()=>{
 const sqlite=new DatabaseSync(':memory:');try{
  const dir=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(dir).filter(x=>x.endsWith('.sql')&&x<'0014').sort())sqlite.exec(readFileSync(new URL(file,dir),'utf8'));
  const body=JSON.stringify(payload()),digest='a'.repeat(64),approval=JSON.stringify({decision:'approve',payloadHash:digest,reviewerId:'owner',approvedAt:at(1)});
  sqlite.prepare("INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,client_order_id,reserved_cash,remaining_qty,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'UNKNOWN',?,1000,10,?)").run('legacy-recovery','owner','live-account','live','retired-policy',body,digest,at(0),at(900000),approval,at(1),'tri-legacy-recovery',at(2));
  const reviewed='SELECT payload,payload_hash,approval,created_at,expires_at FROM trade_intents WHERE id=\'legacy-recovery\'',before=sqlite.prepare(reviewed).get();
  sqlite.exec(readFileSync(new URL('0014_execution_recovery.sql',dir),'utf8'));
  assert.deepEqual(sqlite.prepare(reviewed).get(),before);assert.equal(sqlite.prepare('SELECT dispatch_started_at FROM trade_intents').get().dispatch_started_at,at(2));
  assert.throws(()=>sqlite.exec("UPDATE trade_intents SET dispatch_started_at=NULL"),/Dispatch evidence/);
  assert.throws(()=>sqlite.exec("UPDATE trade_intents SET payload='{}'"),/immutable/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='trade_intents_one_active_account'").get().n,1);
 }finally{sqlite.close();}
});
test('dispatch fencing and explicit recovery serialize so exactly one may win without enabling a repost',async()=>{
 for(const resolveFirst of [true,false]){
  const db=database();try{
   const store=createTradeIntentStore(db,scope),item=await approved(store);await claim(store,item);
   const dispatch=()=>store.markDispatchStarted(item.id,{payloadHash:item.payloadHash,now:NOW+3});
   const recover=()=>store.resolveUnsubmitted(item.id,{payloadHash:item.payloadHash,reviewerId:'owner',note:'Verified synthetic expired claim.',now:NOW+301001});
   const first=resolveFirst?await recover():await dispatch();
   if(resolveFirst){assert.equal(first.state,'REJECTED');assert.equal(await dispatch(),false);}
   else {assert.equal(first,true);await assert.rejects(recover());assert.equal((await store.getIntent(item.id,{now:NOW+301001})).reservedCash,1000);}
  }finally{db.close();}
 }
});

test('optional reviewed protection is exact and hash-bound while legacy payloads retain their shape',async()=>{
 const {normalizeTradePayload,validateProtectivePlan,hashTradeProposalPayload}=await import('../src/trade-intents.mjs');
 const value={order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},rationale:'Synthetic',risk:'Gap risk',sources:[{title:'SEC',url:'https://www.sec.gov/'}]};
 const protectedValue={...value,protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}};
 assert.deepEqual(normalizeTradePayload(protectedValue),protectedValue);
 assert.doesNotThrow(()=>validateProtectivePlan(protectedValue));
 assert.notEqual(await hashTradeProposalPayload(protectedValue),await hashTradeProposalPayload({...protectedValue,protection:{...protectedValue.protection,stopPrice:'94.00'}}));
 assert.equal(Object.hasOwn(normalizeTradePayload(value),'protection'),false);
 assert.equal(validateProtectivePlan(value),null);
 for(const change of [{qty:'0.4'},{qty:'1.1'}])assert.throws(()=>validateProtectivePlan({...protectedValue,order:{...value.order,...change}}));
 for(const change of [{stopPrice:'100.00'},{stopPrice:'95.001'},{extendedHours:true},{timeInForce:'day'},{type:'stop_limit'},{extra:true}])assert.throws(()=>normalizeTradePayload({...protectedValue,protection:{...protectedValue.protection,...change}}));
 assert.throws(()=>normalizeTradePayload({...protectedValue,order:{...value.order,side:'sell'}}));
});

// --- The protect-a-holding card --------------------------------------------
// A second kind of card: whole shares of one symbol and the exact stop, over
// shares the account already owns. It carries no order, which is what keeps it
// out of the cash-dispatch path, so the validator's job is to make the two
// kinds impossible to confuse in either direction.
const protectPayload=(change={})=>({
  protect:{symbol:'DEMO',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false,...change},
  rationale:'The holding carries no stop.',risk:'A stop is not a guaranteed fill.',
  sources:[{title:'Source shape fixture',url:'https://www.sec.gov/newsroom'}]
});

test('a protect card normalizes to its exact approved terms and nothing else',()=>{
  const value=tradeIntents.normalizeTradePayload(protectPayload());
  assert.deepEqual(value.protect,{symbol:'DEMO',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false});
  assert.equal(Object.hasOwn(value,'order'),false);
  assert.equal(tradeIntents.isProtectCard(value),true);
  assert.equal(tradeIntents.intentSymbol(value),'DEMO');
  const pair=tradeIntents.normalizeTradePayload(protectPayload({takeProfitPrice:'130.00'}));
  assert.equal(pair.protect.takeProfitPrice,'130.00');
});

test('a card is one kind or the other, never both and never a hybrid',()=>{
  // The two shapes cannot be mixed in either direction. A protect card that
  // could smuggle an order past the validator would be a trade nobody reviewed.
  assert.throws(()=>tradeIntents.normalizeTradePayload({...protectPayload(),order:{symbol:'DEMO',side:'buy',qty:'1',limitPrice:'10.00',timeInForce:'day'}}),fail(400));
  assert.throws(()=>tradeIntents.normalizeTradePayload({...protectPayload(),protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}),fail(400));
  assert.throws(()=>tradeIntents.normalizeTradePayload({...protectPayload(),restUntil:at(86400000)}),fail(400));
  assert.throws(()=>tradeIntents.normalizeTradePayload({...payload(),protect:protectPayload().protect}),fail(400));
  assert.equal(tradeIntents.isProtectCard(tradeIntents.normalizeTradePayload(payload())),false);
});

test('a protect card requires whole shares, a real symbol and a regular-session GTC stop',()=>{
  for(const change of [{qty:'6.5'},{qty:'0'},{qty:''},{qty:6},{symbol:'demo'},{symbol:''},
    {timeInForce:'day'},{extendedHours:true},{stopPrice:'0'},{stopPrice:'-1'},{stopPrice:'90.00001'}]){
    assert.throws(()=>tradeIntents.normalizeTradePayload(protectPayload(change)),fail(400),JSON.stringify(change));
  }
});

test('a take-profit on a holding must span both one-sided minimums above the stop',()=>{
  // The market sits between the two, so a band narrower than stop-distance plus
  // take-profit-distance gets one end filled on ordinary noise.
  assert.equal(tradeIntents.MIN_PROTECT_BAND_BASIS_POINTS,300);
  assert.throws(()=>tradeIntents.normalizeTradePayload(protectPayload({takeProfitPrice:'90.00'})),fail(400));
  assert.throws(()=>tradeIntents.normalizeTradePayload(protectPayload({takeProfitPrice:'89.00'})),fail(400));
  assert.throws(()=>tradeIntents.normalizeTradePayload(protectPayload({takeProfitPrice:'92.69'})),fail(400));
  assert.equal(tradeIntents.normalizeTradePayload(protectPayload({takeProfitPrice:'92.70'})).protect.takeProfitPrice,'92.70');
});

test('a protect card is journaled, hashed and approved like any card but reserves no cash',async()=>{
  const db=database();try{
    const store=createTradeIntentStore(db,scope);
    const item=await create(store,protectPayload());
    assert.equal(item.state,'PENDING');
    assert.equal(item.reservedCash,0);
    assert.equal(item.resting,false);
    assert.equal(item.clientOrderId,null);
    assert.equal(item.payloadHash,await hashTradeIntent(item));
    const decided=await store.decideExplicit(item.id,{payloadHash:item.payloadHash,reviewerId:scope.owner,decision:'approve',now:NOW+1});
    assert.equal(decided.state,'APPROVED');
    assert.equal(decided.clientOrderId,null);
    assert.equal(decided.approval.restUntil,undefined);
  }finally{db.close();}
});

test('a protect card can never be claimed as a dispatchable order',async()=>{
  const db=database();try{
    const store=createTradeIntentStore(db,scope);
    const item=await approved(store,protectPayload());
    // The cash path reserves money and a client order id. A protect card has
    // neither, and must be refused by name rather than failing later as a
    // malformed order.
    await assert.rejects(store.claimIntent(item.id,{expectedHash:item.payloadHash,
      clientOrderId:await tradeClientOrderIdFor(item),reservedCash:0,remainingQty:6,claimedAt:at(2)}),
      error=>error.status===400&&/not a dispatchable order/.test(error.message));
    assert.equal((await store.getIntent(item.id,{now:NOW+3})).state,'APPROVED');
  }finally{db.close();}
});

test('a protect card and an order card for the same symbol hash differently',async()=>{
  // The hash is what the owner's approval is bound to, so two different
  // decisions must never be able to share one.
  const a=await hashTradeProposalPayload(tradeIntents.normalizeTradePayload(protectPayload()));
  const b=await hashTradeProposalPayload(tradeIntents.normalizeTradePayload(payload()));
  assert.notEqual(a,b);
  assert.equal(a,await hashTradeProposalPayload(tradeIntents.normalizeTradePayload(protectPayload())));
});

test('the phone alert for a protect card names the holding it protects',async()=>{
  const db=database();try{
    // The trade push carries the symbol, side and quantity out of the saved
    // payload. A protect card has no order, so without naming its own fields
    // the alert said "undefined" for all three and the owner could not tell
    // what they were being asked to approve.
    const store=createTradeIntentStore(db,scope);
    const item=await create(store,protectPayload());
    const row=await db.prepare('SELECT payload FROM notification_events WHERE subject=?').bind(item.id).first();
    assert.deepEqual(JSON.parse(row.payload),{tradeIntentId:item.id,tradeSymbol:'DEMO',tradeSide:'protect',tradeQty:'6'});
    // An order card is unchanged.
    const buy=await create(store,payload());
    const buyRow=await db.prepare('SELECT payload FROM notification_events WHERE subject=?').bind(buy.id).first();
    assert.deepEqual(JSON.parse(buyRow.payload),{tradeIntentId:buy.id,tradeSymbol:'DEMO',tradeSide:'buy',tradeQty:'10'});
  }finally{db.close();}
});

test('the journal takes refusal numbers in one fixed shape and refuses free text', async () => {
  // This column exists so a WIDE_QUOTE refusal says WHAT it was decided on, and
  // the numbers deliberately do not go into `reason`, which the browser reads as
  // a bare code and matches exactly. The shape is pinned here so nothing a feed
  // or a future caller returns can turn it into arbitrary text on the card.
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store);
    assert.equal(await claim(store, item), true);
    for (const reasonDetail of ['<script>alert(1)</script>', "'; DROP TABLE trade_intents;--",
        'bid one ask two', 'bid 174.05 ask 172.10 plus prose', 'anything at all']) {
      await assert.rejects(
        store.finishIntent(item.id, patch('REJECTED', 3, { reservedCash: 0, remainingQty: 0, reason: 'WIDE_QUOTE', reasonDetail })),
        /Invalid refusal detail/, `the journal must refuse ${JSON.stringify(reasonDetail)}`);
    }
    // Both accepted shapes round-trip, and the code stays a bare code.
    const done = await store.finishIntent(item.id, patch('REJECTED', 3,
      { reservedCash: 0, remainingQty: 0, reason: 'WIDE_QUOTE', reasonDetail: 'bid 174.05 ask 172.10' }));
    assert.equal(done.state, 'REJECTED');
    assert.equal(done.reason, 'WIDE_QUOTE');
    assert.equal(done.reasonDetail, 'bid 174.05 ask 172.10');
  } finally { db.close(); }
});

test('a refusal without observed numbers stores none rather than inventing one', async () => {
  const db = database();
  try {
    const store = createTradeIntentStore(db, scope), item = await approved(store);
    assert.equal(await claim(store, item), true);
    const done = await store.finishIntent(item.id, patch('REJECTED', 3,
      { reservedCash: 0, remainingQty: 0, reason: 'STALE_DATA' }));
    assert.equal(done.reason, 'STALE_DATA');
    assert.equal(done.reasonDetail, null);
  } finally { db.close(); }
});
