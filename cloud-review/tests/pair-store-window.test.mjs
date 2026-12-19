import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { database } from './db.mjs';
import { createTradeIntentStore, tradeClientOrderIdFor, normalizeTradePayload, TRADE_INTENT_LIMITS } from '../src/trade-intents.mjs';
import { mintProof } from './context-fixture.mjs';

// The store, not the engine, owns the approved_at window in SQL. Only a stored
// payload with pairLeg.leg === 2 gets ten minutes; everything else keeps 300 seconds.
const NOW = Date.parse('2026-11-16T15:00:00.000Z');
const APPROVED = NOW + 1000;
const iso = v => new Date(v).toISOString();
const scope = { owner: 'owner', accountId: 'live-account', mode: 'live', policyVersion: 'policy-v1' };
const order = { symbol: 'DEMO', side: 'buy', qty: '2', limitPrice: '100.00', timeInForce: 'day' };
const PAIR_ID = '11111111-1111-4111-8111-111111111111', PARENT = 'a'.repeat(64);
const body = pairLeg => ({ order, rationale: 'Synthetic.', risk: 'No broker calls.', sources: [{ title: 'Fixture', url: 'https://example.com' }],
  ...(pairLeg === undefined ? {} : { pairLeg }) });
const leg = n => ({ pairId: PAIR_ID, leg: n, parentHash: PARENT });

async function approved(pairLeg) {
  const db = database(), store = createTradeIntentStore(db, scope);
  const pending = await store.createPending(body(pairLeg), { now: NOW, allowPairLeg: true, contextReceiptId: (await mintProof(db, scope, order.symbol, NOW)).contextReceiptId });
  const item = await store.decideExplicit(pending.id, { payloadHash: pending.payloadHash, reviewerId: scope.owner, decision: 'approve', now: APPROVED });
  return { db, store, item };
}
const claim = async (store, item, at) => store.claimIntent(item.id, { expectedHash: item.payloadHash, clientOrderId: await tradeClientOrderIdFor(item),
  reservedCash: 200, remainingQty: 2, claimedAt: iso(at) });
const dispatch = (store, item, at) => store.markDispatchStarted(item.id, { payloadHash: item.payloadHash, now: at });

async function window(pairLeg, offset) {
  const { db, store, item } = await approved(pairLeg);
  try {
    const claimed = await claim(store, item, APPROVED + offset);
    return { claimed, dispatched: claimed ? await dispatch(store, item, APPROVED + offset) : null };
  } finally { db.close(); }
}

test('leg 2 at +9:59 can be claimed and marked dispatched', async () => {
  assert.deepEqual(await window(leg(2), 599000), { claimed: true, dispatched: true });
});
test('leg 2 at +10:01 cannot be claimed', async () => {
  assert.equal((await window(leg(2), 601000)).claimed, false);
});
test('leg 2 claimed in time but dispatched at +10:01 is refused by markDispatchStarted', async () => {
  const { db, store, item } = await approved(leg(2));
  try {
    assert.equal(await claim(store, item, APPROVED + 599000), true);
    assert.equal(await dispatch(store, item, APPROVED + 601000), false);
  } finally { db.close(); }
});
// 2026-12-18: approval-to-dispatch is 300 seconds (was 60). These are the exact edges.
test('leg 1 at +301s cannot be claimed; leg 1 at +299s can', async () => {
  assert.equal((await window(leg(1), 301000)).claimed, false);
  assert.deepEqual(await window(leg(1), 299000), { claimed: true, dispatched: true });
});
test('leg 1 claimed at +299s but dispatched at +301s is refused', async () => {
  const { db, store, item } = await approved(leg(1));
  try {
    assert.equal(await claim(store, item, APPROVED + 299000), true);
    assert.equal(await dispatch(store, item, APPROVED + 301000), false);
  } finally { db.close(); }
});
test('a non-pair intent at +301s cannot be claimed or dispatched; +299s can', async () => {
  assert.equal((await window(undefined, 301000)).claimed, false);
  assert.deepEqual(await window(undefined, 299000), { claimed: true, dispatched: true });
  const { db, store, item } = await approved(undefined);
  try {
    assert.equal(await claim(store, item, APPROVED + 299000), true);
    assert.equal(await dispatch(store, item, APPROVED + 301000), false);
  } finally { db.close(); }
});
test('the old 60 second window is gone: a non-pair intent at +61s is still claimable', async () => {
  assert.deepEqual(await window(undefined, 61000), { claimed: true, dispatched: true });
});
test('the validator refuses a malformed pairLeg, so it can never be stored', async () => {
  for (const bad of [{ ...leg(2), leg: 3 }, { ...leg(2), leg: '2' }, { ...leg(2), leg: 2.0001 }, { ...leg(2), pairId: 'x' }, { ...leg(2), parentHash: 'abc' },
    { pairId: PAIR_ID, leg: 2 }, { ...leg(2), extra: true }, 2, 'leg2', [], null])
    assert.throws(() => normalizeTradePayload(body(bad)), undefined, JSON.stringify(bad));
  const db = database(), store = createTradeIntentStore(db, scope);
  try {
    const contextReceiptId = (await mintProof(db, scope, order.symbol, NOW)).contextReceiptId;
    await assert.rejects(() => store.createPending(body({ ...leg(2), leg: '2' }), { now: NOW, allowPairLeg: true, contextReceiptId }));
  } finally { db.close(); }
});
test('window constants match the engine and the store source', () => {
  const engine = readFileSync(new URL('../src/live-execution.mjs', import.meta.url), 'utf8');
  assert.equal(Number(/const PAIR_LEG2_WINDOW_MS\s*=\s*(\d+)/.exec(engine)[1]), TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds);
  assert.equal(Number(/const APPROVAL_WINDOW_MS\s*=\s*(\d+)/.exec(engine)[1]), TRADE_INTENT_LIMITS.claimMilliseconds);
  const orchestrator = readFileSync(new URL('../src/live-trading.mjs', import.meta.url), 'utf8');
  const [, leg1, leg2] = /const PAIR_LEG1_MS=(\d+),PAIR_LEG2_MS=(\d+)/.exec(orchestrator);
  assert.equal(Number(leg1), TRADE_INTENT_LIMITS.claimMilliseconds);
  assert.equal(Number(leg2), TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds);
  assert.equal(TRADE_INTENT_LIMITS.claimMilliseconds, 300000);
  assert.equal(TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds, 600000);
});
