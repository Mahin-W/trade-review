import test from 'node:test';
import assert from 'node:assert/strict';
import * as ti from '../src/trade-intents.mjs';
const { hashTradeIntent, isPairCard, pairLegs, derivePairChildPayloads, normalizeTradePayload, validatePayload } = ti;
const internal = payload => validatePayload(payload, { allowPairLeg: true }).value;

const common = { rationale: 'Synthetic pair fixture.', risk: 'Synthetic risk.', sources: [{ title: 'Src', url: 'https://www.sec.gov/newsroom' }] };
const shortLeg = (symbol = 'XOM') => ({ order: { symbol, side: 'short', qty: '10', limitPrice: '100.00', timeInForce: 'ioc' },
  protection: { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false } });
const buyLeg = (symbol = 'CVX') => ({ order: { symbol, side: 'buy', qty: '12', limitPrice: '90.00', timeInForce: 'day' } });
const entry = (z = '2.5', shortSym = 'XOM', buySym = 'CVX', over = {}) => ({
  pair: { kind: 'entry', watchlistId: 'XOM-CVX', signal: { z, asOf: '2026-12-18T14:30:00.000Z' }, legs: [shortLeg(shortSym), buyLeg(buySym)], ...over }, ...common });
const exit = (signal) => ({ pair: { kind: 'exit', watchlistId: 'XOM-CVX', ...(signal ? { signal } : {}),
  legs: [{ order: { symbol: 'XOM', side: 'cover', qty: '10', limitPrice: '95.00', timeInForce: 'ioc' } },
         { order: { symbol: 'CVX', side: 'sell', qty: '12', limitPrice: '91.00', timeInForce: 'day' } }] }, ...common });
const refused = (payload, pattern) => assert.throws(() => normalizeTradePayload(payload), error => error.status === 400 && (!pattern || pattern.test(error.message)));
const PARENT_HASH = 'a'.repeat(64), PAIR_ID = '11111111-1111-4111-8111-111111111111';

test('valid entry in both orientations', () => {
  assert.ok(isPairCard(normalizeTradePayload(entry('2.5'))));
  assert.ok(isPairCard(normalizeTradePayload(entry('-2.0', 'CVX', 'XOM'))));
  assert.ok(isPairCard(normalizeTradePayload(entry('20', 'XOM', 'CVX'))));
});

test('valid exit, with and without a signal', () => {
  assert.equal(pairLegs(normalizeTradePayload(exit())).length, 2);
  normalizeTradePayload(exit({ z: '0.1234', asOf: '2026-12-18T14:30:00.000Z' }));
});

test('wrong orientation and weak signal are refused for entry', () => {
  refused(entry('2.5', 'CVX', 'XOM'), /must short XOM/);
  refused(entry('-2.5', 'XOM', 'CVX'), /must short CVX/);
  refused(entry('1.7999'), /\|z\|/);
  assert.ok(isPairCard(normalizeTradePayload(entry('1.8'))));
  refused(entry('-1.5', 'CVX', 'XOM'), /\|z\|/);
  refused(entry('20.0001'), /z-score/);
  refused(entry('2.12345'), /z-score/);
  refused({ pair: { ...entry().pair, signal: undefined }, ...common });
  const { signal, ...noSignal } = entry().pair; refused({ pair: noSignal, ...common }, /requires a signal/);
});

test('off-watchlist, duplicate symbol, fractional short, missing stop are refused', () => {
  refused(entry('2.5', 'XOM', 'CVX', { watchlistId: 'AAPL-MSFT' }), /watchlist/);
  refused(entry('2.5', 'XOM', 'XOM'), /different symbols/);
  refused(entry('2.5', 'XOM', 'COP'), /exactly XOM and CVX/);
  const frac = entry(); frac.pair.legs[0].order.qty = '10.5'; refused(frac, /whole shares/);
  const nostop = entry(); delete nostop.pair.legs[0].protection; refused(nostop, /buy-stop/);
  const tight = entry(); tight.pair.legs[0].protection.stopPrice = '101.00'; refused(tight, /at least 2%/);
  const buyStop = entry(); buyStop.pair.legs[1].protection = shortLeg().protection; refused(buyStop, /cannot carry/);
  const gtc = entry(); gtc.pair.legs[1].order.timeInForce = 'gtc'; refused(gtc);
  const wrongSide = entry(); wrongSide.pair.legs[1].order.side = 'sell'; refused(wrongSide);
});

test('unknown keys, order, protection and restUntil on a parent are refused', () => {
  refused({ ...entry(), extra: 1 });
  refused({ ...entry(), order: buyLeg().order });
  refused({ ...entry(), protection: shortLeg().protection });
  refused({ ...entry(), restUntil: '2026-12-20T00:00:00.000Z' });
  refused({ ...entry(), pairLeg: { pairId: PAIR_ID, leg: 1, parentHash: PARENT_HASH } });
  const inner = entry(); inner.pair.extra = 1; refused(inner);
  const sig = entry(); sig.pair.signal.extra = 1; refused(sig);
  const leg = entry(); leg.pair.legs[1].extra = 1; refused(leg);
  refused(entry('2.5', 'XOM', 'CVX', { kind: 'flip' }));
});

test('children derive, validate, and leg 1 equals the parent leg exactly', () => {
  for (const parent of [entry(), entry('-3', 'CVX', 'XOM'), exit()]) {
    const normalized = normalizeTradePayload(parent);
    const children = derivePairChildPayloads(parent, { parentHash: PARENT_HASH, pairId: PAIR_ID });
    assert.equal(children.length, 2);
    const [l1, l2] = pairLegs(normalized);
    assert.deepEqual(children[0].order, l1.order);
    assert.deepEqual(children[0].protection, l1.protection);
    assert.deepEqual(children[1].order, l2.order);
    assert.equal(children[1].protection, undefined);
    children.forEach((child, index) => {
      assert.deepEqual(child.pairLeg, { pairId: PAIR_ID, leg: index + 1, parentHash: PARENT_HASH });
      assert.deepEqual(internal(child), child);
      refused(child);
      assert.equal(isPairCard(child), false);
    });
  }
});

test('children reject a bad pairLeg; pairLeg is refused on a protect card', () => {
  assert.throws(() => derivePairChildPayloads(entry(), { parentHash: 'xyz', pairId: PAIR_ID }));
  assert.throws(() => derivePairChildPayloads(entry(), { parentHash: PARENT_HASH, pairId: 'not-a-uuid' }));
  assert.throws(() => derivePairChildPayloads(common, { parentHash: PARENT_HASH, pairId: PAIR_ID }));
  const [child] = derivePairChildPayloads(entry(), { parentHash: PARENT_HASH, pairId: PAIR_ID });
  assert.throws(() => internal({ ...child, pairLeg: { ...child.pairLeg, leg: 3 } }), e => e.status === 400);
  assert.throws(() => internal({ ...child, pairLeg: { ...child.pairLeg, extra: 1 } }), e => e.status === 400);
  const protect = { protect: { symbol: 'DEMO', qty: '5', stopPrice: '90.00', timeInForce: 'gtc', extendedHours: false }, ...common };
  normalizeTradePayload(protect);
  refused({ ...protect, pairLeg: child.pairLeg });
});

test('helpers refuse to treat a pair parent as an order', () => {
  const parent = normalizeTradePayload(entry());
  assert.equal(ti.isRestingOrder(parent), false);
  assert.equal(ti.intentSymbol(parent), undefined);
  assert.throws(() => ti.validateProtectivePlan(parent), error => error.status === 400);
  assert.throws(() => ti.orderOf(parent), error => error.status === 400);
  assert.throws(() => pairLegs(common));
});

// Hashes computed with the UNMODIFIED trade-intents.mjs, before any pair edit.
const base = { id: '11111111-1111-4111-8111-111111111111', owner: 'owner', accountId: 'live-account', mode: 'live',
  policyVersion: 'reviewed-v1', createdAt: '2026-11-16T15:00:00.000Z', expiresAt: '2026-11-16T16:00:00.000Z' };
const pinCommon = { rationale: 'Pinned fixture.', risk: 'Pinned risk.', sources: [{ title: 'Src', url: 'https://www.sec.gov/newsroom' }] };
const PINS = [
  ['normal buy', { order: { symbol: 'DEMO', side: 'buy', qty: '10', limitPrice: '100.00', timeInForce: 'day' }, ...pinCommon },
    '2936c475d5b6345f0404b8ef96d13e6f0cd440f31045638a392fa00a255d734c'],
  ['short with protection', { order: { symbol: 'DEMO', side: 'short', qty: '10', limitPrice: '100.00', timeInForce: 'day' },
    protection: { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false }, ...pinCommon },
    '8dc62ee49cacd62718a6bf0b19fcd3b015cc5b8c0309162f77bf33103023cb23'],
  ['protect card', { protect: { symbol: 'DEMO', qty: '5', stopPrice: '90.00', timeInForce: 'gtc', extendedHours: false }, ...pinCommon },
    '360221e5d579981c493689065258924c590f996c347ba3d92dd70da577a98b3c']
];
for (const [name, payload, expected] of PINS) {
  test(`hash stability: ${name}`, async () => {
    assert.equal(await hashTradeIntent({ ...base, payload }), expected);
    assert.equal(await hashTradeIntent({ ...base, payload: normalizeTradePayload(payload) }), expected);
  });
}

test('pairLeg is covered by the hash', async () => {
  const [child] = derivePairChildPayloads(entry(), { parentHash: PARENT_HASH, pairId: PAIR_ID });
  const { pairLeg, ...without } = child;
  assert.notEqual(await hashTradeIntent({ ...base, payload: child }), await hashTradeIntent({ ...base, payload: without }));
});

test('immediate-or-cancel: required on pair leg 1, forbidden on leg 2, and refused on every ordinary card', () => {
  const day1 = entry(); day1.pair.legs[0].order.timeInForce = 'day'; refused(day1, /immediate-or-cancel/);
  const ioc2 = entry(); ioc2.pair.legs[1].order.timeInForce = 'ioc'; refused(ioc2, /DAY/);
  const exitDay = exit(); exitDay.pair.legs[0].order.timeInForce = 'day'; refused(exitDay, /immediate-or-cancel/);
  for (const side of ['buy', 'sell', 'short', 'cover']) {
    const card = { order: { symbol: 'DEMO', side, qty: '10', limitPrice: '100.00', timeInForce: 'ioc' }, ...(side === 'short' ? { protection: { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false } } : {}), ...common };
    refused(card, /only as pair leg 1/);
  }
  // Not even the internal pair-leg path admits it on leg 2 or without a pairLeg tag.
  const leg = { pairId: PAIR_ID, leg: 2, parentHash: PARENT_HASH };
  const child = { order: { symbol: 'DEMO', side: 'buy', qty: '1', limitPrice: '100.00', timeInForce: 'ioc' }, ...common, pairLeg: leg };
  assert.throws(() => validatePayload(child, { allowPairLeg: true }));
  assert.throws(() => validatePayload({ ...child, pairLeg: undefined, order: child.order }, { allowPairLeg: true }));
  assert.doesNotThrow(() => validatePayload({ ...child, pairLeg: { ...leg, leg: 1 } }, { allowPairLeg: true }));
});
