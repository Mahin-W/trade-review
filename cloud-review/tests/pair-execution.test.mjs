import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createTradeIntentStore } from '../src/trade-intents.mjs';
import { createLiveExecutionEngine } from '../src/live-execution.mjs';
import { mintProof } from './context-fixture.mjs';

// Pair-leg sequencing at the engine: leg 2 is never sent unless the injected
// pairLegCheck hook vouches for it, and it has a bounded five-minute window.
const NOW = Date.parse('2026-11-16T15:00:00.000Z');
const APPROVED = NOW + 1000; // the owner's approval of the parent card
const iso = value => new Date(value).toISOString();
const scope = { owner: 'owner', accountId: 'live-account', mode: 'live', policyVersion: 'policy-v1' };
const order = { symbol: 'DEMO', side: 'buy', qty: '2', limitPrice: '100.00', timeInForce: 'day' };
const PAIR_ID = '11111111-1111-4111-8111-111111111111', PARENT = 'a'.repeat(64);
const payload = pairLeg => ({ order, rationale: 'Synthetic pair fixture.', risk: 'No actual broker calls.',
  sources: [{ title: 'Fixture', url: 'https://example.com' }], ...(pairLeg ? { pairLeg: { pairId: PAIR_ID, leg: pairLeg, parentHash: PARENT } } : {}) });
const accepted = (body, change = {}) => ({ id: 'broker-order', ...body, asset_class: 'us_equity', order_class: 'simple',
  status: 'new', filled_qty: '0', filled_avg_price: null, ...change });
const code = expected => error => error.code === expected;

async function fixture({ leg, approvedAt = APPROVED, hook } = {}) {
  const db = database(), store = createTradeIntentStore(db, scope);
  const pending = await store.createPending(payload(leg), { now: NOW, allowPairLeg: true,
    contextReceiptId: (await mintProof(db, scope, order.symbol, NOW)).contextReceiptId });
  const item = await store.decideExplicit(pending.id, { payloadHash: pending.payloadHash, reviewerId: scope.owner, decision: 'approve', now: approvedAt });
  let time = approvedAt + 1000;
  const posts = [], hookCalls = [];
  const broker = { mode: 'live', accountId: scope.accountId,
    async snapshot() { return { mode: 'live', account: { id: scope.accountId }, capturedAt: iso(time) }; },
    async submitLimitOrder(body) { posts.push(body); return accepted(body); },
    async getOrderByClientId() { return posts.length ? accepted(posts.at(-1)) : null; } };
  const options = { store, broker, accountId: scope.accountId, policyVersion: scope.policyVersion, protectionRequired: false,
    now: () => time, validateSnapshot: async () => ({ validUntil: time + 600000 }) };
  if (hook) options.pairLegCheck = async intent => { hookCalls.push(intent.id); return hook(intent); };
  return { db, store, item, posts, hookCalls, options, setNow(v) { time = v; }, now: () => time, build: () => createLiveExecutionEngine(options) };
}
const okHook = (parentApprovedAt = APPROVED) => async () => ({ ok: true, parentApprovedAt });
const throwing = c => async () => { const e = new Error('nope'); if (c) e.code = c; throw e; };
// A hook that vouches on the first (pre-claim) call and refuses on the later ones
// proves the refusal is journalled REJECTED, not merely thrown.
const lateRefusal = c => { let n = 0; return async () => { if (n++ === 0) return { ok: true, parentApprovedAt: APPROVED }; throw Object.assign(new Error('x'), { code: c }); }; };

test('(a) a pair leg with no hook is refused PAIR_UNVERIFIED and nothing is POSTed', async () => {
  const f = await fixture({ leg: 2 });
  try {
    await assert.rejects(() => f.build().execute(f.item.id), code('PAIR_UNVERIFIED'));
    assert.equal(f.posts.length, 0);
    // Same refusal after the claim is journalled REJECTED (cannot be mistaken for a missing broker order).
    const g = await fixture({ leg: 2, hook: lateRefusal('PAIR_UNVERIFIED') });
    try {
      const r = await g.build().execute(g.item.id);
      assert.equal(r.state, 'REJECTED'); assert.equal(r.reason, 'PAIR_UNVERIFIED'); assert.equal(g.posts.length, 0);
    } finally { g.db.close(); }
  } finally { f.db.close(); }
});

test('(b) a hook throwing PAIR_LEG1_UNFILLED refuses leg 2 with that reason and no POST', async () => {
  const f = await fixture({ leg: 2, hook: throwing('PAIR_LEG1_UNFILLED') });
  try {
    await assert.rejects(() => f.build().execute(f.item.id), code('PAIR_LEG1_UNFILLED'));
    assert.equal(f.posts.length, 0); assert.equal(f.hookCalls.length, 1);
    const g = await fixture({ leg: 2, hook: lateRefusal('PAIR_LEG1_UNFILLED') });
    try {
      const r = await g.build().execute(g.item.id);
      assert.equal(r.state, 'REJECTED'); assert.equal(r.reason, 'PAIR_LEG1_UNFILLED'); assert.equal(g.posts.length, 0);
    } finally { g.db.close(); }
  } finally { f.db.close(); }
});

test('(c) leg 2 at parent approval + 9:59 with an ok hook sends exactly one POST', async () => {
  const f = await fixture({ leg: 2, hook: okHook() });
  try {
    f.setNow(APPROVED + 599000);
    f.options.validateSnapshot = async () => ({ validUntil: APPROVED + 700000 });
    const r = await f.build().execute(f.item.id);
    assert.equal(r.state, 'ACKNOWLEDGED'); assert.equal(f.posts.length, 1);
  } finally { f.db.close(); }
});

test('(d) leg 2 at parent approval + 10:00.001 is APPROVAL_EXPIRED with no POST', async () => {
  const f = await fixture({ leg: 2, hook: okHook() });
  try {
    f.setNow(APPROVED + 600001);
    await assert.rejects(() => f.build().execute(f.item.id), code('APPROVAL_EXPIRED'));
    assert.equal(f.posts.length, 0);
  } finally { f.db.close(); }
});

test('(d2) leg 2 that crosses 10:00 between the check and the POST is not sent', async () => {
  const f = await fixture({ leg: 2, hook: okHook() });
  try {
    f.setNow(APPROVED + 599000);
    f.options.validateSnapshot = async () => { f.setNow(APPROVED + 599999); return { validUntil: APPROVED + 900000 }; };
    // The final freshApproval sees 9:59.999 (allowed) but the deadline is exactly 10:00, so a slow
    // journal that lands on it must not POST.
    const wrapped = f.options.store;
    f.options.store = { ...wrapped, async markDispatchStarted(...a) { const v = await wrapped.markDispatchStarted(...a); f.setNow(APPROVED + 600000); return v; } };
    const r = await f.build().execute(f.item.id);
    assert.equal(r.state, 'REJECTED'); assert.equal(r.reason, 'STALE_DATA'); assert.equal(f.posts.length, 0);
  } finally { f.db.close(); }
});

test('(e) leg 1 uses the 300 second window: +301s is APPROVAL_EXPIRED, +299s sends', async () => {
  const f = await fixture({ leg: 1, hook: okHook() });
  try {
    f.setNow(APPROVED + 301000);
    await assert.rejects(() => f.build().execute(f.item.id), code('APPROVAL_EXPIRED'));
    assert.equal(f.posts.length, 0);
  } finally { f.db.close(); }
  const g = await fixture({ leg: 1, hook: okHook() });
  try {
    g.setNow(APPROVED + 299000);
    g.options.validateSnapshot = async () => ({ validUntil: APPROVED + 400000 });
    assert.equal((await g.build().execute(g.item.id)).state, 'ACKNOWLEDGED'); assert.equal(g.posts.length, 1);
  } finally { g.db.close(); }
});

test('(f) a non-pair intent is unaffected and its hook is never called', async () => {
  const f = await fixture({ hook: okHook() });
  try {
    assert.equal((await f.build().execute(f.item.id)).state, 'ACKNOWLEDGED');
    assert.equal(f.posts.length, 1); assert.equal(f.hookCalls.length, 0);
  } finally { f.db.close(); }
  const g = await fixture({});
  try {
    g.setNow(APPROVED + 301000);
    await assert.rejects(() => g.build().execute(g.item.id), code('APPROVAL_EXPIRED'));
    assert.equal(g.posts.length, 0);
  } finally { g.db.close(); }
});

test('(g) a hook throwing a non-PAIR error, or returning not-ok, maps to PAIR_UNVERIFIED', async () => {
  for (const hook of [throwing(), throwing('DATABASE_DOWN'), throwing('PAIR_lower'), async () => ({ ok: false }), async () => ({ ok: false, parentApprovedAt: APPROVED }), async () => ({ ok: 1, parentApprovedAt: APPROVED }), async () => undefined]) {
    const f = await fixture({ leg: 2, hook });
    try {
      await assert.rejects(() => f.build().execute(f.item.id), code('PAIR_UNVERIFIED'));
      assert.equal(f.posts.length, 0);
    } finally { f.db.close(); }
  }
});

test('(h) an approval time that differs from the parent approval is refused', async () => {
  for (const delta of [-1000, 1, 1000]) {
    const f = await fixture({ leg: 2, hook: okHook(APPROVED + delta) });
    try {
      await assert.rejects(() => f.build().execute(f.item.id), code('APPROVAL_EXPIRED'));
      assert.equal(f.posts.length, 0);
    } finally { f.db.close(); }
  }
  for (const bad of [undefined, 'garbage', NaN, 1.5]) {
    const f = await fixture({ leg: 2, hook: async () => ({ ok: true, parentApprovedAt: bad }) });
    try {
      await assert.rejects(() => f.build().execute(f.item.id), code('PAIR_UNVERIFIED'));
      assert.equal(f.posts.length, 0);
    } finally { f.db.close(); }
  }
});
