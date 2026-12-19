import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { database } from './db.mjs';
import { mintProof } from './context-fixture.mjs';
import { registerTradeTools } from '../src/trade-mcp.mjs';
import { ReviewError } from '../src/errors.mjs';
import { createPairStore } from '../src/pair-store.mjs';
import { buildPairContext, computeSleeve, tradingDaysBetween } from '../src/pair-context.mjs';
import { PAIR_WATCHLIST } from '../src/pair-watchlist.mjs';

const NOW = Date.parse('2026-12-18T15:00:00.000Z'), ACCOUNT = 'synthetic-pair-account';
const scope = { owner: 'owner', accountId: ACCOUNT, mode: 'live', policyVersion: 'policy-v1' };
const lease = { runKey: 'research-20261218T15', runToken: 'b3d6b3d6-1111-4111-8111-b3d6b3d6b3d6' };
const iso = ms => new Date(ms).toISOString();

function accountContext(symbols, { equity = '100000.00', positions = [] } = {}) {
  return { canExecute: false, asOf: iso(NOW), cash: '50000.00', equity,
    trading: { configured: true, enabled: true, mode: 'live', policyVersion: scope.policyVersion, requiresCashOnlyActivation: false, checkedAt: iso(NOW) },
    positions, limits: { grossPercent: 80, namePercent: 5, sectorPercent: 25, dailyTurnoverPercent: 20, slicePercent: 2, minIntervalMinutes: 10, openDelayMinutes: 15, closeBufferMinutes: 30 },
    allowedSymbols: ['AAPL', 'XOM', 'CVX'], clock: { isOpen: true, timestamp: iso(NOW), nextOpen: '2026-12-21T14:30:00.000Z', nextClose: '2026-12-18T21:00:00.000Z' },
    quotes: symbols.map(symbol => ({ symbol, bid: 99.99, ask: 100, timestamp: iso(NOW), feed: 'iex' })) };
}
const position = (symbol, qty, marketValue) => ({ symbol, qty, qtyAvailable: qty, marketValue });

async function harness(t, { equity, positions = [], pairSignals, calls = {} } = {}) {
  const db = database(); t.after(() => db.close());
  await db.prepare('INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES(?,?,?)').bind('owner', 1, NOW).run();
  const env = { DB: db, ALPACA_EXPECTED_ACCOUNT_ID: ACCOUNT, ALPACA_READ_MODE: 'live', ALPACA_READ_KEY: 'k', ALPACA_READ_SECRET: 's' };
  const tools = new Map(), server = { registerTool: (name, definition, callback) => tools.set(name, { definition, callback }) };
  const guarded = [];
  await registerTradeTools(server, { env, now: () => NOW, runGuard: async (input, options) => { guarded.push(options.operation); return { runKey: input.runKey, publicResearchSaved: false }; },
    pairSignals: pairSignals ?? (async () => ({ asOf: iso(NOW), pairs: [] })), pairTransport: () => 'transport',
    tradingFactory: async () => ({
      context: async symbols => ({ ...accountContext(symbols, { equity, positions }), contextReceipt: await mintProof(db, scope, symbols[0] ?? 'AAPL', NOW) }),
      create: async (payload, options) => { calls.create = { payload, options }; throw new ReviewError(409, 'routed to create'); } }) });
  const invoke = async (name, input) => (await tools.get(name).callback(input)).structuredContent;
  return { db, env, tools, invoke, guarded, schema: name => tools.get(name).definition.inputSchema };
}

const rows52 = () => PAIR_WATCHLIST.map((entry, index) => {
  const entering = index < 6, z = entering ? (index % 2 ? -2.4567 : 2.4567) : index < 9 ? 0.1234 : index < 11 ? 4.2 : 0.8;
  const signal = entering ? (z > 0 ? 'ENTER_SHORT_A_LONG_B' : 'ENTER_LONG_A_SHORT_B') : index < 9 ? 'EXIT' : index < 11 ? 'STOP' : 'HOLD';
  const rejected = index >= 30;
  return { ...entry, status: 'ok', eligibility: rejected ? 'REJECTED' : 'ELIGIBLE', reasons: rejected ? ['PVALUE_TOO_HIGH', 'HALF_LIFE_TOO_LONG'] : [],
    beta: 1.2345678, alpha: 0.1, pValue: 0.0123456, halfLife: 7.65432, correlation: 0.912345, z, zWindow: 60, timeStopDays: 15, signal, provisional: true, stale: false,
    prices: { a: 123.456789, b: 98.7654321 },
    legs: entering ? { short: { symbol: entry.a, qty: 33, priceHint: 123.456789 }, long: { symbol: entry.b, qty: 41.25, priceHint: 98.7654321 }, imbalancePercent: 1.23456 } : null };
});

const common = { rationale: 'Synthetic pair fixture.', risk: 'Synthetic risk.', sources: [{ title: 'Src', url: 'https://www.sec.gov/newsroom' }] };
const entryPayload = () => ({ pair: { kind: 'entry', watchlistId: 'XOM-CVX', signal: { z: '2.5', asOf: '2026-12-18T14:30:00.000Z' }, legs: [
  { order: { symbol: 'XOM', side: 'short', qty: '10', limitPrice: '100.00', timeInForce: 'ioc' }, protection: { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false } },
  { order: { symbol: 'CVX', side: 'buy', qty: '12', limitPrice: '90.00', timeInForce: 'day' } }] }, ...common });
const exitPayload = () => ({ pair: { kind: 'exit', watchlistId: 'XOM-CVX', legs: [
  { order: { symbol: 'XOM', side: 'cover', qty: '10', limitPrice: '95.00', timeInForce: 'ioc' } },
  { order: { symbol: 'CVX', side: 'sell', qty: '12', limitPrice: '91.00', timeInForce: 'day' } }] }, ...common });
const proposal = payload => ({ ...lease, requestKey: 'pair-request-1', contextReceiptId: '11111111-1111-4111-8111-111111111111', payload });

async function openPair(db, { id = 'pair-1', state = 'OPEN', shortFilled = '10', longFilled = '12', created = '2026-12-14T15:00:00.000Z', watchlistId = 'XOM-CVX', parent = 'parent-1' } = {}) {
  await createPairStore(db, { accountId: ACCOUNT, now: () => Date.parse(created) }).insertStatement({ id, watchlistId, parentIntentId: parent, shortSymbol: 'XOM', longSymbol: 'CVX', shortQty: '10', longQty: '12', state }).run();
  await db.prepare('UPDATE pair_positions SET short_filled_qty=?,long_filled_qty=? WHERE id=?').bind(shortFilled, longFilled, id).run();
}

test('get_pair_signals: compact output stays under 12 KB for the full 52-pair watchlist', async t => {
  assert.equal(PAIR_WATCHLIST.length, 52);
  const h = await harness(t, { pairSignals: async () => ({ asOf: iso(NOW), pairs: rows52() }) });
  const out = await h.invoke('get_pair_signals', { ...lease });
  assert.equal(out.isError, undefined);
  assert.equal(out.pairs.length, 52);
  assert.ok(JSON.stringify(out).length < 12000, `size ${JSON.stringify(out).length}`);
  const first = out.pairs[0];
  assert.deepEqual(Object.keys(first).sort(), ['correlation', 'eligibility', 'halfLife', 'id', 'legs', 'pValue', 'prices', 'signal', 'status', 'timeStopDays', 'z'].sort());
  assert.equal(first.z, 2.46); assert.equal(first.halfLife, 7.7); assert.equal(first.correlation, 0.91); assert.equal(first.pValue, 0.012);
  assert.deepEqual(first.prices, { a: 123.46, b: 98.77 });
  assert.deepEqual(first.legs.short, { symbol: PAIR_WATCHLIST[0].a, qty: 33, priceHint: 123.46 }); assert.equal(first.legs.imbalancePercent, 1.2);
  const hold = out.pairs.find(p => p.signal === 'HOLD'); assert.equal('legs' in hold, false);
  const rejected = out.pairs.find(p => p.eligibility === 'REJECTED');
  assert.deepEqual(rejected.reasons, ['PVALUE_TOO_HIGH', 'HALF_LIFE_TOO_LONG']);
  assert.equal(out.pairs.find(p => p.eligibility === 'ELIGIBLE').reasons, undefined);
  assert.deepEqual(Object.keys(out).sort(), ['asOf', 'pairs', 'sleeve']);
  assert.deepEqual(h.guarded, ['context']);
});

test('get_pair_signals: sleeve is 30% of equity less filled pair gross, and the per-pair budget is min(remaining, half the cap)', async t => {
  const seen = [];
  const make = async (equity, positions) => {
    const h = await harness(t, { equity, positions, pairSignals: async args => { seen.push(args.grossBudget); return { asOf: iso(NOW), pairs: [] }; } });
    await openPair(h.db);
    return h.invoke('get_pair_signals', { ...lease });
  };
  const book = [position('XOM', '-10', '-1000.00'), position('CVX', '12', '1080.00')]; // 10 x 100 + 12 x 90 = 2080
  assert.deepEqual((await make('100000.00', book)).sleeve, { cap: 30000, used: 2080, remaining: 27920 });
  assert.equal(seen.at(-1), 15000);
  assert.deepEqual((await make('20000.00', book)).sleeve, { cap: 6000, used: 2080, remaining: 3920 });
  assert.equal(seen.at(-1), 3000);
  assert.deepEqual((await make('10000.00', book)).sleeve, { cap: 3000, used: 2080, remaining: 920 });
  assert.equal(seen.at(-1), 920);
  assert.deepEqual((await make('5000.00', book)).sleeve, { cap: 1500, used: 2080, remaining: 0 });
  assert.equal(seen.at(-1), 0);
  // An unheld symbol contributes nothing: the sleeve never counts shares the account does not hold.
  assert.equal(computeSleeve({ rows: await createPairStore((await harness(t)).db, { accountId: ACCOUNT }).listOpen(), positions: [], equity: '1000' }).used, 0);
});

test('get_pair_signals: onlySignals keeps ENTER/EXIT/STOP and open pairs only', async t => {
  const h = await harness(t, { pairSignals: async () => ({ asOf: iso(NOW), pairs: rows52() }) });
  const held = rows52()[20].id; // a HOLD pair
  await openPair(h.db, { watchlistId: held });
  const all = await h.invoke('get_pair_signals', { ...lease });
  const some = await h.invoke('get_pair_signals', { ...lease, onlySignals: true });
  assert.equal(all.pairs.length, 52);
  assert.equal(some.pairs.length, 6 + 3 + 2 + 1);
  assert.ok(some.pairs.every(p => p.open === true || ['ENTER_SHORT_A_LONG_B', 'ENTER_LONG_A_SHORT_B', 'EXIT', 'STOP'].includes(p.signal)));
  assert.equal(some.pairs.filter(p => p.open).length, 1); assert.equal(some.pairs.find(p => p.open).id, held);
  assert.equal(some.pairs.find(p => p.signal === 'HOLD' && !p.open), undefined);
  assert.ok(JSON.stringify(some).length < JSON.stringify(all).length);
});

test('get_pair_signals fails closed: strict input, no leaked errors, unavailable data', async t => {
  const h = await harness(t, { pairSignals: async () => { throw new Error('PRIVATE_SENTINEL'); } });
  assert.equal(h.schema('get_pair_signals').safeParse({ ...lease, onlySignals: 'yes' }).success, false);
  assert.equal(h.schema('get_pair_signals').safeParse({ ...lease, extra: 1 }).success, false);
  assert.equal(h.schema('get_pair_signals').safeParse({ onlySignals: true }).success, false);
  const out = await h.invoke('get_pair_signals', { ...lease });
  assert.equal(out.status, 503); assert.doesNotMatch(JSON.stringify(out), /PRIVATE_SENTINEL/);
});

test('get_trade_context includes the pairs section: open book, sleeve and orphans', async t => {
  const positions = [position('XOM', '-10', '-1000.00'), position('CVX', '12', '1080.00')];
  const h = await harness(t, { equity: '50000.00', positions });
  await openPair(h.db);
  await openPair(h.db, { id: 'pair-2', state: 'ORPHAN_SHORT', longFilled: '0', parent: 'parent-2', watchlistId: 'KO-PEP' });
  await h.db.prepare("UPDATE pair_positions SET short_symbol='KO',long_symbol='PEP' WHERE id='pair-2'").run();
  const out = await h.invoke('get_trade_context', { ...lease, symbols: ['AAPL'] });
  assert.equal(out.isError, undefined, JSON.stringify(out));
  assert.equal(out.pairs.open.length, 1);
  const open = out.pairs.open[0];
  assert.deepEqual({ ...open, daysOpen: undefined }, { pairId: 'pair-1', watchlistId: 'XOM-CVX', state: 'OPEN', short: { symbol: 'XOM', qty: '10', filledQty: '10' },
    long: { symbol: 'CVX', qty: '12', filledQty: '12' }, openedAt: '2026-12-14T15:00:00.000Z', daysOpen: undefined, zNow: null });
  assert.equal(open.daysOpen, 4); // Mon 12-14 to Fri 12-18
  assert.deepEqual(out.pairs.sleeve, { cap: 15000, used: 2080, remaining: 12920 });
  assert.deepEqual(out.pairs.orphans, [{ pairId: 'pair-2', watchlistId: 'KO-PEP', state: 'ORPHAN_SHORT', remaining: { symbol: 'KO', side: 'short', qty: '10' } }]);
  assert.ok(out.contextReceipt.contextReceiptId);
});

test('pair context helpers: trading-day count and standalone builder', async t => {
  assert.equal(tradingDaysBetween(Date.parse('2026-12-18T15:00:00Z'), Date.parse('2026-12-18T20:00:00Z')), 0);
  assert.equal(tradingDaysBetween(Date.parse('2026-12-18T15:00:00Z'), Date.parse('2026-12-21T15:00:00Z')), 1); // Fri -> Mon
  const db = database(); t.after(() => db.close());
  assert.deepEqual(await buildPairContext({ db, accountId: ACCOUNT, now: NOW, positions: [], equity: '1000' }), { open: [], sleeve: { cap: 300, used: 0, remaining: 300 }, orphans: [] });
});

test('create_trade_proposal: pair entry and exit payloads pass the schema and reach create unchanged', async t => {
  const calls = {};
  const h = await harness(t, { calls });
  for (const build of [entryPayload, exitPayload]) {
    assert.equal(h.schema('create_trade_proposal').safeParse(proposal(build())).success, true);
    delete calls.create;
    const out = await h.invoke('create_trade_proposal', proposal(build()));
    assert.equal(out.status, 409); assert.equal(out.error, 'routed to create');
    assert.deepEqual(calls.create.payload, build());
    assert.equal(calls.create.options.requestKey, 'pair-request-1');
    assert.equal(calls.create.options.contextReceiptId, '11111111-1111-4111-8111-111111111111');
    assert.match(calls.create.options.requestHash, /^[a-f0-9]{64}$/);
  }
});

test('create_trade_proposal: unknown keys, pairLeg and a day-order first leg are rejected at the schema', async t => {
  const h = await harness(t), schema = h.schema('create_trade_proposal');
  const refused = payload => assert.equal(schema.safeParse(proposal(payload)).success, false, JSON.stringify(payload));
  refused({ ...entryPayload(), pairLeg: { pairId: '11111111-1111-4111-8111-111111111111', leg: 1, parentHash: 'a'.repeat(64) } });
  refused({ ...entryPayload(), extra: 1 });
  const nested = entryPayload(); nested.pair.extra = 1; refused(nested);
  const sig = entryPayload(); sig.pair.signal.extra = 1; refused(sig);
  const leg = entryPayload(); leg.pair.legs[1].extra = 1; refused(leg);
  const ord = entryPayload(); ord.pair.legs[0].order.extra = 1; refused(ord);
  const inLeg = entryPayload(); inLeg.pair.legs[0].order.pairLeg = { pairId: '11111111-1111-4111-8111-111111111111', leg: 1, parentHash: 'a'.repeat(64) }; refused(inLeg);
  const day = entryPayload(); day.pair.legs[0].order.timeInForce = 'day'; refused(day);
  const dayExit = exitPayload(); dayExit.pair.legs[0].order.timeInForce = 'day'; refused(dayExit);
  const gtc2 = entryPayload(); gtc2.pair.legs[1].order.timeInForce = 'ioc'; refused(gtc2);
  const noStop = entryPayload(); delete noStop.pair.legs[0].protection; refused(noStop);
  const buyStop = entryPayload(); buyStop.pair.legs[1].protection = entryPayload().pair.legs[0].protection; refused(buyStop);
  const frac = entryPayload(); frac.pair.legs[0].order.qty = '10.5'; refused(frac);
  const noSignal = entryPayload(); delete noSignal.pair.signal; refused(noSignal);
  const exitSignal = exitPayload(); exitSignal.pair.signal = entryPayload().pair.signal; refused(exitSignal);
  const oneLeg = entryPayload(); oneLeg.pair.legs.pop(); refused(oneLeg);
  const both = { ...entryPayload(), order: { symbol: 'AAPL', side: 'buy', qty: '1', limitPrice: '1.00', timeInForce: 'day' } }; refused(both);
  // An ioc order is never valid outside a pair card.
  refused({ order: { symbol: 'AAPL', side: 'buy', qty: '1', limitPrice: '100.00', timeInForce: 'ioc' }, ...common });
  // Server-side refusal is still the final authority: a z below the entry threshold never reaches create.
  const calls = {}, weak = await harness(t, { calls }), low = entryPayload(); low.pair.signal.z = '1.0';
  const out = await weak.invoke('create_trade_proposal', proposal(low));
  assert.equal(out.status, 400); assert.equal(calls.create, undefined);
});
