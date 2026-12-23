// Independent front-to-back verification of the 2026-12-18 strategy switch (swing / pair / cash) under the
// PRODUCTION wrangler vars. Everything enters through the public doors: the worker fetch handler (the owner's
// browser routes), the minute / */3 / */5 cron entry functions, and the MCP trade tools. The broker and D1 are the
// repo's fakes. Nothing here edits product code; where behaviour is surprising the test PINS and names it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { database } from './db.mjs';
import { mintProof } from './context-fixture.mjs';
import { createHandler, runScheduledProtection, runScheduledChecks } from '../src/worker.mjs';
import { runPairAdvance, runProtectionCron } from '../src/cron-jobs.mjs';
import { createLiveTradingService } from '../src/live-trading.mjs';
import { registerTradeTools } from '../src/trade-mcp.mjs';
import { PAIR_WATCHLIST } from '../src/pair-watchlist.mjs';

// ---- production configuration, read from wrangler.jsonc so the test cannot drift from what ships -------------
const wrangler = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n'));
const PROD = wrangler.vars;
assert.equal(PROD.AUTOMATIC_PROTECTION_ENABLED, 'false', 'this suite verifies the unhedged production configuration');
const ORIGIN = PROD.APP_ORIGIN;

const ET_FRIDAY_10_00 = Date.parse('2026-12-18T15:00:00.000Z'); // 10:00 ET, after the 09:45 open floor
const CLOSE = '2026-12-18T21:00:00.000Z';                       // 16:00 ET
const iso = ms => new Date(ms).toISOString();
const copy = value => structuredClone(value);
const MIN = 60000;

const common = { rationale: 'Synthetic pair thesis.', risk: 'Both legs can lose.', sources: [{ title: 'SEC', url: 'https://www.sec.gov/' }] };
const entryPayload = ({ z = '2.5', asOf } = {}) => ({ pair: { kind: 'entry', watchlistId: 'XOM-CVX', signal: { z, asOf: asOf ?? iso(ET_FRIDAY_10_00) }, legs: [
  { order: { symbol: 'XOM', side: 'short', qty: '10', limitPrice: '99.99', timeInForce: 'ioc' }, protection: { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false } },
  { order: { symbol: 'CVX', side: 'buy', qty: '12', limitPrice: '90.00', timeInForce: 'day' } }] }, ...common });
const exitPayload = () => ({ pair: { kind: 'exit', watchlistId: 'XOM-CVX', legs: [
  { order: { symbol: 'XOM', side: 'cover', qty: '10', limitPrice: '100.00', timeInForce: 'ioc' } },
  { order: { symbol: 'CVX', side: 'sell', qty: '12', limitPrice: '89.99', timeInForce: 'day' } }] }, ...common });
const plain = (symbol, side, qty, limitPrice) => ({ order: { symbol, side, qty, limitPrice, timeInForce: 'day' } });

// ---- the rig: production env + fake broker + real worker handler + real trading service ---------------------
function rig(changes = {}) {
  const db = database(), calls = [];
  const state = {
    now: ET_FRIDAY_10_00, nextClose: CLOSE, isOpen: true, quotePrice: { XOM: 100, CVX: 90, AAPL: 100, KO: 100, JPM: 100, PG: 100, WMT: 100 }, quoteAgeMs: 0, quoteAge: {},
    account: { id: 'live-account', status: 'ACTIVE', currency: 'USD', cash: '10000', equity: '10000', non_marginable_buying_power: '10000', short_market_value: '0', multiplier: '4', trading_blocked: false, account_blocked: false, trade_suspended_by_user: false },
    config: { max_margin_multiplier: '4', no_shorting: false, max_options_trading_level: 2 }, positions: [], sent: new Map(), z: 2.6, ...changes };
  const env = { ...PROD, DB: db, ALPACA_READ_KEY: 'fixture-key', ALPACA_READ_SECRET: 'fixture-secret', ALPACA_READ_MODE: 'live', ALPACA_EXPECTED_ACCOUNT_ID: 'live-account' };
  const working = ['new', 'accepted', 'pending_new', 'partially_filled', 'held', 'pending_cancel'];
  const clientFactory = options => {
    const record = method => calls.push({ method, privileged: options.allowLiveSubmission === true });
    return { mode: options.mode, accountId: options.expectedAccountId,
      async getAccount() { record('account'); return copy(state.account); },
      async getAccountConfiguration() { record('configuration'); return copy(state.config); },
      async setShortingConfiguration() { record('PATCH'); state.config = { ...state.config, max_margin_multiplier: '2', no_shorting: false, max_options_trading_level: 0 }; state.account.multiplier = '2'; state.account.shorting_enabled = true; return copy(state.config); },
      async setCashOnlyConfiguration() { record('PATCH'); state.config = { ...state.config, max_margin_multiplier: '1', no_shorting: true, max_options_trading_level: 0 }; state.account.multiplier = '1'; return copy(state.config); },
      async getPositions() { record('positions'); return copy(state.positions); },
      async getOrders(opts = {}) { if (opts.status === 'closed') { record('closed-orders'); return []; } record('orders'); return copy([...state.sent.values()].filter(o => working.includes(o.status))); },
      async getAsset(symbol) { record('asset'); return { symbol, class: 'us_equity', exchange: 'NYSE', status: 'active', tradable: true, fractionable: true, shortable: true, easy_to_borrow: true }; },
      async getLatestQuotes(symbols) { record('quotes'); return Object.fromEntries(symbols.map(symbol => { const price = state.quotePrice[symbol] ?? 100, age = state.quoteAge[symbol] ?? state.quoteAgeMs; return [symbol, { bp: price - .01, ap: price, t: iso(state.now - age) }]; })); },
      async getClock() { record('clock'); return { is_open: state.isOpen, timestamp: iso(state.now), next_close: state.nextClose, next_open: '2026-12-21T14:30:00.000Z' }; },
      async submitLimitOrder(order) { record('POST'); assert.equal(options.allowLiveSubmission, true);
        const response = { ...order, id: 'broker-' + state.sent.size, filled_qty: '0', status: 'new', asset_class: 'us_equity', order_class: 'simple' };
        state.sent.set(order.client_order_id, response); if (state.submitError?.(order)) throw state.submitError(order); return copy(response); },
      async submitProtectiveStop(order) { record('STOP'); if (state.stopRefused) throw Object.assign(new Error('refused'), { outcome: 'REJECTED' }); const response = { ...order, id: 'stop-' + state.sent.size, filled_qty: '0', filled_avg_price: null, status: 'new', asset_class: 'us_equity', order_class: 'simple', limit_price: null };
        state.sent.set(order.client_order_id, response); return copy(response); },
      async getOrderByClientId(id) { record('lookup'); return copy(state.sent.get(id) ?? null); },
      async cancelOrder(id) { record('DELETE'); const found = [...state.sent.values()].find(order => order.id === id); assert.ok(found, 'cancel of an unknown broker order'); found.status = 'canceled'; return { accepted: true }; } };
  };
  const rowFor = meta => { const z = state.z, up = z > 0;
    return { ...meta, status: 'ok', eligibility: 'ELIGIBLE', reasons: [], beta: 1.2, alpha: .1, pValue: .012, halfLife: 7.6, correlation: .91, z, zWindow: 60, timeStopDays: 15, signal: Math.abs(z) < 2 ? 'HOLD' : up ? 'ENTER_SHORT_A_LONG_B' : 'ENTER_LONG_A_SHORT_B', provisional: true, stale: false,
      prices: { a: state.quotePrice[meta.a] ?? 100, b: state.quotePrice[meta.b] ?? 100 },
      legs: Math.abs(z) >= 2 ? { short: { symbol: up ? meta.a : meta.b, qty: 10, priceHint: 100 }, long: { symbol: up ? meta.b : meta.a, qty: 12, priceHint: 90 }, imbalancePercent: 4 } : null }; };
  const signalRow = () => rowFor(PAIR_WATCHLIST.find(entry => entry.id === 'XOM-CVX'));
  const pairSignals = async args => ({ asOf: iso(state.now), pairs: (args?.watchlist ?? PAIR_WATCHLIST).map(rowFor) });
  const factory = async (_env, opts = {}) => createLiveTradingService(env, { now: () => state.now, clientFactory, pairSignals, pairTransport: () => ({}), pairSleep: async () => {}, ...opts });
  const watchdogFactory = () => ({ observe: async () => {}, recordPush: async () => {}, status: async () => ({}), runChecks: async ({ reconcile }) => reconcile() });
  const handle = createHandler({ authorize: async () => ({ id: 'owner', name: 'Owner' }), now: () => state.now, tradingFactory: factory, watchdogFactory, push: async () => ({ accepted: 0 }), ownerQuoteReader: async (_e, { symbols }) => ({ schemaVersion: 1, checkedAt: iso(state.now), canExecute: false, feed: 'iex', note: 'Observed IEX quote for display.',
    quotes: Object.fromEntries(symbols.map(symbol => { const price = state.quotePrice[symbol] ?? 100, age = state.quoteAge[symbol] ?? state.quoteAgeMs; return [symbol, { bid: (price - .01).toFixed(4), ask: price.toFixed(4), spread: '0.0100', observedAt: iso(state.now - age), status: 'available' }]; })) }) });
  const h = { db, env, state, calls, signalRow, pairSignals, factory, watchdogFactory, close: () => db.close() };
  h.http = async (path, { method = 'GET', body, origin = ORIGIN } = {}) => {
    const response = await handle(new Request(ORIGIN + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) }), env);
    return { status: response.status, body: await response.json() };
  };
  h.posts = () => calls.filter(c => c.method === 'POST');
  h.stops = () => calls.filter(c => c.method === 'STOP');
  // ---- cron entry functions, exactly as worker.scheduled wires them
  h.minuteCron = () => runPairAdvance(env, { tradingFactory: factory });
  h.protectionCron = () => runProtectionCron(env, { protection: e => runScheduledProtection(e, { tradingFactory: factory }), selfHeal: async () => {} });
  h.reconcileCron = () => runScheduledChecks(env, { tradingFactory: factory, watchdogFactory });
  h.intents = async () => (await h.http('/api/trade-intents')).body;
  h.children = async () => (await db.prepare("SELECT id,state,filled_qty,client_order_id,payload,reason,approved_at FROM trade_intents WHERE json_extract(payload,'$.pairLeg.leg') IS NOT NULL ORDER BY approved_at,json_extract(payload,'$.pairLeg.leg')").all()).results;
  h.pairRow = async () => db.prepare('SELECT * FROM pair_positions ORDER BY created_at DESC').first();
  h.pairState = async () => (await h.pairRow())?.state ?? null;
  h.sentFor = async leg => { const rows = await h.children(); return state.sent.get(rows.slice(-2)[leg - 1].client_order_id); }; // the newest pair generation
  h.refresh = () => { state.sent.forEach(() => {}); };
  // The broker book follows the positions: equity stays 10000.
  h.setPositions = map => {
    state.positions = Object.entries(map).filter(([, qty]) => qty !== 0).map(([symbol, qty]) => { const price = state.quotePrice[symbol] ?? 100; return { symbol, qty: String(qty), qty_available: String(qty), market_value: (qty * price).toFixed(2), avg_entry_price: String(price), current_price: String(price), side: qty < 0 ? 'short' : 'long' }; });
    const longMV = state.positions.filter(p => Number(p.qty) > 0).reduce((n, p) => n + Number(p.market_value), 0), shortMV = state.positions.filter(p => Number(p.qty) < 0).reduce((n, p) => n - Number(p.market_value), 0);
    state.account = { ...state.account, cash: String(10000 - longMV + shortMV), short_market_value: String(-shortMV), non_marginable_buying_power: String(Math.max(0, 10000 - longMV)) };
  };
  return h;
}

async function ready(changes) {
  const h = rig(changes);
  // The state the */5 protection cron leaves behind: a fresh, healthy protection observation.
  await h.db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('protection','',1,'OK',?,?,0)").bind(h.state.now, h.state.now).run();
  const service = await h.factory(h.env);
  await service.activate(); await service.enableShorting();
  return h;
}
const approve = (h, intent) => h.http(`/api/trade-intents/${intent.id}/decision`, { method: 'POST', body: { decision: 'approve', payloadHash: intent.payloadHash } });
const advance = (h, pairId) => h.http(`/api/pairs/${pairId}/advance`, { method: 'POST', body: {} });
const code = response => /\(([A-Z0-9_]+)\)/.exec(response.body?.error ?? '')?.[1] ?? null;
// An owner-route create that the browser would do: a plain card created through POST /api/trade-intents.
const createPlain = async (h, order) => (await h.http('/api/trade-intents', { method: 'POST', body: order }));

// ---- MCP, as the research agent calls it ---------------------------------------------------------------------
async function mcp(h) {
  await h.db.prepare('INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES(?,?,?) ON CONFLICT(owner) DO NOTHING').bind('owner', 1, h.state.now).run();
  const tools = new Map(), server = { registerTool: (name, definition, callback) => tools.set(name, { definition, callback }) };
  await registerTradeTools(server, { env: h.env, now: () => h.state.now, runGuard: async input => ({ runKey: input.runKey }), pairSignals: h.pairSignals, pairTransport: () => 'transport',
    tradingFactory: async () => h.factory(h.env) });
  const lease = { runKey: 'research-20261218T15', runToken: 'b3d6b3d6-1111-4111-8111-b3d6b3d6b3d6' };
  return { lease, invoke: async (name, input) => (await tools.get(name).callback({ ...lease, ...input })).structuredContent, tools };
}
let requestCounter = 0;
async function propose(h, payload = entryPayload(), symbols = ['XOM', 'CVX']) {
  const m = await mcp(h);
  const context = await m.invoke('get_trade_context', { symbols });
  assert.equal(context.isError, undefined, JSON.stringify(context));
  const out = await m.invoke('create_trade_proposal', { requestKey: `e2e-request-${++requestCounter}`, contextReceiptId: context.contextReceipt.contextReceiptId, payload });
  return { out, context, m };
}
// Propose through MCP, then read the card the way the browser does.
async function proposeAndFind(h, payload, symbols) {
  const { out, ...rest } = await propose(h, payload, symbols);
  assert.equal(out.isError, undefined, JSON.stringify(out));
  const list = await h.intents();
  const intent = list.intents.find(item => item.id === out.receipt.id);
  assert.ok(intent, 'the new card is in GET /api/trade-intents');
  return { intent, list, out, ...rest };
}
// Fill helpers: the broker reports an order filled and the positions follow.
const fill = (order, qty = order.qty, price = order.limit_price ?? '100.00') => Object.assign(order, { status: 'filled', filled_qty: String(qty), filled_avg_price: String(price) });

// Open a fresh XOM-CVX pair through the front door. Returns after both legs filled and the pair is OPEN.
async function openPairViaRoutes(h, { protect = true } = {}) {
  const { intent } = await proposeAndFind(h, entryPayload());
  const approved = await approve(h, intent);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const pairId = approved.body.pair.id;
  h.state.now += 1000; await advance(h, pairId);
  fill(await h.sentFor(1), 10, '99.99'); h.setPositions({ XOM: -10 });
  h.state.now += 1000; await advance(h, pairId);                 // observes the fill, places the short's stop (its own request)
  h.state.now += 1000; await advance(h, pairId);                 // sends leg 2, now that the stop is live
  fill(await h.sentFor(2), 12, '90.00'); h.setPositions({ XOM: -10, CVX: 12 });
  h.state.now += 1000; const done = await advance(h, pairId);
  assert.equal(done.body.pair.state, 'OPEN', JSON.stringify(done.body));
  return { pairId, intent };
}

// =====================================================================================================
// 1. Pair entry, full lifecycle, and the CRITICAL CHECK
// =====================================================================================================
test('1. pair entry lifecycle through MCP, the browser routes and the advance route (production config)', async () => {
  const h = await ready();
  try {
    // MCP get_pair_signals shows the entry
    const m = await mcp(h);
    const signals = await m.invoke('get_pair_signals', {});
    assert.equal(signals.isError, undefined, JSON.stringify(signals));
    const row = signals.pairs.find(pair => pair.id === 'XOM-CVX');
    assert.equal(row.signal, 'ENTER_SHORT_A_LONG_B'); assert.deepEqual(row.legs.short, { symbol: 'XOM', qty: 10, priceHint: 100 });
    assert.deepEqual(signals.sleeve, { cap: 3000, used: 0, remaining: 3000 });
    // get_trade_context covers both symbols, with the pairs section
    const context = await m.invoke('get_trade_context', { symbols: ['XOM', 'CVX'] });
    assert.deepEqual(context.contextReceipt.symbols.slice().sort(), ['CVX', 'XOM']); assert.deepEqual(context.quotes.map(q => q.symbol).sort(), ['CVX', 'XOM']);
    assert.deepEqual(context.pairs.open, []); assert.deepEqual(context.pairs.sleeve, { cap: 3000, used: 0, remaining: 3000 });
    const created = await m.invoke('create_trade_proposal', { requestKey: 'e2e-lifecycle', contextReceiptId: context.contextReceipt.contextReceiptId, payload: entryPayload() });
    assert.equal(created.isError, undefined, JSON.stringify(created)); assert.equal(created.created, true);
    // the browser sees it
    const list = await h.intents();
    const intent = list.intents.find(item => item.id === created.receipt.id);
    assert.equal(intent.state, 'PENDING'); assert.equal(intent.payload.pair.kind, 'entry'); assert.equal(intent.payloadHash, created.receipt.payloadHash);
    assert.deepEqual(intent.evidence.symbols.slice().sort(), ['CVX', 'XOM']);
    assert.equal(Date.parse(intent.expiresAt) - Date.parse(intent.createdAt), 90 * MIN, 'cards live 90 minutes');
    // approving with a WRONG hash is refused and creates nothing
    const wrong = await h.http(`/api/trade-intents/${intent.id}/decision`, { method: 'POST', body: { decision: 'approve', payloadHash: 'f'.repeat(64) } });
    assert.ok(wrong.status >= 400, 'a wrong payload hash is refused'); assert.equal((await h.children()).length, 0);
    // owner approves: only the atomic batch, nothing sent
    const approved = await approve(h, intent);
    assert.equal(approved.status, 200, JSON.stringify(approved.body)); assert.equal(approved.body.pair.state, 'OPENING');
    assert.equal(h.posts().length, 0, 'approval sends nothing');
    assert.equal((await h.children()).length, 2);
    const pairId = approved.body.pair.id;
    // the advance route sends leg 1 (IOC) and only leg 1
    h.state.now += 2000; const first = await advance(h, pairId);
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(h.posts().length, 1);
    const leg1 = await h.sentFor(1); assert.equal(leg1.time_in_force, 'ioc'); assert.equal(leg1.symbol, 'XOM'); assert.equal(leg1.side, 'sell');
    // another poll while leg 1 is unfilled sends nothing more
    h.state.now += 3000; await advance(h, pairId); assert.equal(h.posts().length, 1);
    // broker fills leg 1; the next advance places the short's buy-stop (a request of its own, no dispatch), and only the one after sends leg 2
    fill(leg1, 10, '99.99'); h.setPositions({ XOM: -10 });
    h.state.now += 3000; const stopStep = await advance(h, pairId);
    assert.equal(stopStep.body.action, 'STOP_PLACED', JSON.stringify(stopStep.body)); assert.equal(h.stops().length, 1); assert.equal(h.posts().length, 1, 'no leg 2 yet');
    h.state.now += 3000; const second = await advance(h, pairId);
    assert.equal(h.posts().length, 2, JSON.stringify(second.body));
    assert.ok(h.calls.findIndex(c => c.method === 'STOP') < h.calls.map(c => c.method).lastIndexOf('POST'), 'the stop precedes leg 2');
    const leg2 = await h.sentFor(2); assert.equal(leg2.time_in_force, 'day'); assert.equal(leg2.symbol, 'CVX'); assert.equal(leg2.side, 'buy');
    fill(leg2, 12, '90.00'); h.setPositions({ XOM: -10, CVX: 12 });
    h.state.now += 3000; const done = await advance(h, pairId);
    assert.equal(done.body.pair.state, 'OPEN'); assert.equal(done.body.pair.shortFilledQty, '10'); assert.equal(done.body.pair.longFilledQty, '12');
    // the card shows as approved/filled to the browser and the pair is in the context
    const after = await m.invoke('get_trade_context', { symbols: ['AAPL'] });
    assert.equal(after.pairs.open.length, 1); assert.equal(after.pairs.open[0].state, 'OPEN');
  } finally { h.close(); }
});

test('1b. CRITICAL: under production config the short\'s buy-stop exists BEFORE leg 2 is sent, and a refused stop means leg 2 is never sent', async () => {
  const h = await ready();
  try {
    assert.equal(h.env.AUTOMATIC_PROTECTION_ENABLED, 'false');
    const { intent } = await proposeAndFind(h, entryPayload());
    const approved = await approve(h, intent); const pairId = approved.body.pair.id;
    h.state.now += 2000; await advance(h, pairId);
    fill(await h.sentFor(1), 10, '99.99'); h.setPositions({ XOM: -10 });
    // The IOC filled and NO protection cron has run. The next advance places the stop and sends NOTHING else.
    h.state.now += 1000; const stopStep = await advance(h, pairId);
    assert.equal(stopStep.body.action, 'STOP_PLACED', JSON.stringify(stopStep.body));
    assert.equal(h.stops().length, 1, 'the stop exists before leg 2'); assert.equal(h.posts().length, 1, 'leg 2 was NOT sent in the stop request');
    const stop = [...h.state.sent.values()].find(order => order.type === 'stop');
    assert.equal(stop.symbol, 'XOM'); assert.equal(stop.side, 'buy'); assert.equal(stop.qty, '10'); assert.equal(stop.stop_price, '103.00'); assert.equal(stop.time_in_force, 'gtc');
    h.state.now += 1000; await advance(h, pairId);
    assert.equal(h.posts().length, 2, 'leg 2 goes once the stop is live');
    const order = h.calls.map(c => c.method); assert.ok(order.indexOf('STOP') < order.lastIndexOf('POST'), 'STOP precedes the leg-2 POST');
    // A broker that refuses the stop: leg 2 is never sent, the pair becomes ORPHAN_SHORT / STOP_NOT_PLACED after the 600 s window.
    const g = await ready();
    try {
      g.state.stopRefused = true;
      const { intent: i2 } = await proposeAndFind(g, entryPayload()); const t0 = g.state.now, p2 = (await approve(g, i2)).body.pair.id;
      g.state.now += 2000; await advance(g, p2); fill(await g.sentFor(1), 10, '99.99'); g.setPositions({ XOM: -10 });
      for (let i = 0; i < 4; i++) { g.state.now += 60000; await g.minuteCron(); }
      assert.equal(g.posts().length, 1, 'leg 2 is never sent without a live stop');
      g.state.now = t0 + 601000; const last = await advance(g, p2);
      assert.equal(last.body.pair.state, 'ORPHAN_SHORT'); assert.equal(last.body.pair.reason, 'STOP_NOT_PLACED'); assert.equal(g.posts().length, 1);
    } finally { g.close(); }
  } finally { h.close(); }
});

test('1c. the */3 reconcile cron places the short\'s stop when it is the one to see the fill', async () => {
  const h = await ready();
  try {
    const { intent } = await proposeAndFind(h, entryPayload());
    const pairId = (await approve(h, intent)).body.pair.id;
    h.state.now += 2000; await advance(h, pairId);
    fill(await h.sentFor(1), 10, '99.99'); h.setPositions({ XOM: -10 });
    h.state.now += 1000; await h.reconcileCron();
    assert.equal(h.stops().length, 1, 'reconcile observes the first fill and attaches the exit at once');
  } finally { h.close(); }
});

// =====================================================================================================
// 2. Pair exit
// =====================================================================================================
const protectionIds = async h => ((await h.intents()).protection?.reviewedChildren ?? []);
// The owner's existing path to cancel a short's reviewed buy-stop: the cancel-protection route on the leg-1 intent.
async function ownerCancelsShortStop(h) {
  const leg1 = (await h.children())[0], child = (await protectionIds(h)).find(c => c.parentId === leg1.id);
  assert.ok(child, 'the short has a reviewed protective child');
  const intent = (await h.intents()).intents.find(i => i.id === leg1.id);
  return h.http(`/api/trade-intents/${leg1.id}/cancel-protection`, { method: 'POST', body: { payloadHash: intent.payloadHash, protectionId: child.id } });
}

test('2. pair exit: refused while the short\'s stop is live, then cover -> sell -> CLOSED after the owner cancels the stop', async () => {
  const h = await ready();
  try {
    const { pairId } = await openPairViaRoutes(h);
    assert.equal(h.stops().length, 1);
    // (a) refused at CREATE while the stop is live
    const blocked = await propose(h, exitPayload());
    assert.equal(blocked.out.status, 409); assert.match(blocked.out.error, /PAIR_EXIT_STOP_LIVE/);
    // The refusal names the holding and the exact tap.
    assert.match(blocked.out.error, new RegExp(`Open the ${exitPayload().pair.legs[0].order.symbol} holding, tap "Cancel this stop"`));
    // (b) the owner cancels the stop through the existing owner path
    const cancelled = await ownerCancelsShortStop(h);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body)); assert.equal(cancelled.body.cancel.confirmed, true);
    // (c) does the protection cron quietly re-arm the stop on the still-open short before the exit goes through?
    h.state.now += 4 * MIN;
    const stopsBefore = h.stops().length; await h.protectionCron();
    const rearmed = h.stops().length > stopsBefore;
    // Pin the behaviour, either way, so a change is noticed.
    assert.equal(rearmed, false, 'the */5 cron must not re-arm a stop the owner just cancelled for an exit (if this fails: the exit can be raced by the cron)');
    // (d) exit card is creatable now
    const { intent } = await proposeAndFind(h, exitPayload());
    // (e) a working buy on XOM appears (a stop re-armed by hand) -> refused at APPROVE
    state_inject: {
      h.state.sent.set('manual-xom-stop', { id: 'manual-xom-stop', client_order_id: 'manual-xom-stop', symbol: 'XOM', side: 'buy', type: 'stop', status: 'new', qty: '10', filled_qty: '0', stop_price: '103.00', time_in_force: 'gtc', asset_class: 'us_equity', order_class: 'simple' });
      const refused = await approve(h, intent);
      assert.equal(code(refused), 'PAIR_EXIT_STOP_LIVE', JSON.stringify(refused.body));
      assert.equal(h.posts().length, 2, 'nothing sent'); h.state.sent.delete('manual-xom-stop');
    }
    // (f) stop gone -> approve; cover (IOC) then sell then CLOSED
    const approved = await approve(h, intent);
    assert.equal(approved.status, 200, JSON.stringify(approved.body)); assert.equal(approved.body.pair.state, 'CLOSING'); assert.equal(approved.body.pair.id, pairId);
    const postsBefore = h.posts().length;
    h.state.now += 1000; await advance(h, pairId);
    assert.equal(h.posts().length, postsBefore + 1, 'leg 1 (cover) only');
    const cover = await h.sentFor(1); assert.equal(cover.side, 'buy'); assert.equal(cover.time_in_force, 'ioc'); assert.equal(cover.symbol, 'XOM');
    fill(cover, 10, '100.00'); h.setPositions({ CVX: 12 });
    h.state.now += 3000; await advance(h, pairId);
    assert.equal(h.posts().length, postsBefore + 2);
    const sell = await h.sentFor(2); assert.equal(sell.side, 'sell'); assert.equal(sell.symbol, 'CVX');
    fill(sell, 12, '89.99'); h.setPositions({});
    h.state.now += 3000; const done = await advance(h, pairId);
    assert.equal(done.body.pair.state, 'CLOSED'); assert.equal(done.body.action, 'COMPLETE');
  } finally { h.close(); }
});

// =====================================================================================================
// 3. Stop hit -> DRIFT -> plain reducing sell -> CLOSED
// =====================================================================================================
test('3. the short\'s stop fills: the 5-minute minute-cron tick marks DRIFT, a plain sell is allowed up to the remaining qty only, then CLOSED', async () => {
  const h = await ready();
  try {
    const { pairId } = await openPairViaRoutes(h);
    // before the stop: the long leg belongs to the pair, a plain sell is refused
    const early = await createPlain(h, plain('CVX', 'sell', '12', '89.99')); assert.equal(early.status, 201, JSON.stringify(early.body));
    const earlyRefused = await approve(h, early.body.intent);
    assert.equal(code(earlyRefused) ?? (await h.intents()).intents.find(i => i.id === early.body.intent.id)?.reason, 'PAIR_SYMBOL', JSON.stringify(earlyRefused.body));
    // the broker fills the short's buy-stop
    const stop = [...h.state.sent.values()].find(order => order.type === 'stop'); fill(stop, 10, '103.00'); h.setPositions({ CVX: 12 });
    // align to a 5-minute mark, past the 2-minute settle window
    h.state.now = Math.ceil((h.state.now + 3 * MIN) / (5 * MIN)) * 5 * MIN;
    await h.protectionCron(); await h.minuteCron();
    assert.equal(await h.pairState(), 'DRIFT', 'the pair row is marked DRIFT');
    // the owner holds 20 CVX at the broker (12 from the pair, 8 bought outside), so remaining-leg is the only thing that bounds a sale
    h.setPositions({ CVX: 20 });
    const tooBig = await createPlain(h, plain('CVX', 'sell', '13', '89.99'));
    assert.equal(tooBig.status, 201, JSON.stringify(tooBig.body));
    const refused = await approve(h, tooBig.body.intent);
    const refusedReason = code(refused) ?? (await h.intents()).intents.find(i => i.id === tooBig.body.intent.id)?.reason;
    assert.equal(refusedReason, 'PAIR_SYMBOL', 'selling more than the pair\'s remaining leg is refused: ' + JSON.stringify(refused.body));
    h.state.now += 11 * 1000;
    const ok = await createPlain(h, plain('CVX', 'sell', '12', '89.99'));
    const accepted = await approve(h, ok.body.intent);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body)); assert.equal(h.posts().length, 3);
    // the sale fills; broker flat in CVX except the 8 outside shares? keep it simple: flat
    fill([...h.state.sent.values()].at(-1), 12, '89.99'); h.setPositions({});
    h.state.now = Math.ceil((h.state.now + 3 * MIN) / (5 * MIN)) * 5 * MIN;
    await h.reconcileCron(); await h.minuteCron();
    assert.equal(await h.pairState(), 'CLOSED'); assert.equal((await h.pairRow()).reason, 'BOTH_LEGS_FLAT');
    void pairId;
  } finally { h.close(); }
});

// ---- shared helpers for the remaining scenarios ---------------------------------------------------------
// Either an HTTP refusal (code in the message) or an approved-then-REJECTED card (code in reason).
async function outcome(h, response, intentId) {
  if (response.status >= 400) return { ok: false, code: code(response), status: response.status };
  const intent = response.body.intent ?? (await h.intents()).intents.find(i => i.id === intentId);
  if (intent?.state === 'REJECTED' || intent?.state === 'EXPIRED') return { ok: false, code: intent.reason ?? intent.state, status: response.status };
  return { ok: true, intent };
}
// Advance time the way production does: the */3 reconcile and */5 protection crons keep the health gates fresh.
async function tick(h, ms) {
  const end = h.state.now + ms;
  while (h.state.now < end) { h.state.now = Math.min(end, h.state.now + 3 * MIN); await h.reconcileCron(); await h.protectionCron(); }
}
const placePlain = async (h, order) => { const made = await createPlain(h, order); assert.equal(made.status, 201, JSON.stringify(made.body)); return made.body.intent; };

// =====================================================================================================
// 4. Leg failures
// =====================================================================================================
test('4a. IOC leg 1 cancelled with no fill -> CLOSED, no leg-2 POST', async () => {
  const h = await ready();
  try {
    const { intent } = await proposeAndFind(h, entryPayload()); const pairId = (await approve(h, intent)).body.pair.id;
    h.state.now += 2000; await advance(h, pairId); (await h.sentFor(1)).status = 'canceled';
    h.state.now += 3000; const r = await advance(h, pairId);
    assert.equal(r.body.pair.state, 'CLOSED'); assert.equal(r.body.pair.reason, 'LEG1_UNFILLED');
    h.state.now += 3000; await advance(h, pairId); await h.minuteCron();
    assert.equal(h.posts().length, 1, 'no leg-2 POST, ever'); assert.equal(h.stops().length, 0);
  } finally { h.close(); }
});

test('4b. IOC leg 1 partially fills -> ORPHAN_SHORT; a new pair is refused ORPHAN_PAIR; an unwind cover is allowed', async () => {
  const h = await ready();
  try {
    const { intent } = await proposeAndFind(h, entryPayload()); const pairId = (await approve(h, intent)).body.pair.id;
    h.state.now += 2000; await advance(h, pairId);
    Object.assign(await h.sentFor(1), { status: 'canceled', filled_qty: '4', filled_avg_price: '99.99' }); h.setPositions({ XOM: -4 });
    h.state.now += 3000; const r = await advance(h, pairId);
    assert.equal(r.body.pair.state, 'ORPHAN_SHORT'); assert.equal(r.body.pair.reason, 'LEG1_PARTIAL'); assert.equal(h.posts().length, 1, 'nothing trades to repair it');
    // the partial short still gets its buy-stop
    h.state.now += 3000; await h.reconcileCron(); await h.protectionCron();
    assert.equal(h.stops().length, 1); assert.equal([...h.state.sent.values()].find(o => o.type === 'stop').qty, '4');
    // a second pair (different symbols) is refused
    const ko = entryPayload(); ko.pair.watchlistId = 'KO-PEP'; ko.pair.legs[0].order.symbol = 'KO'; ko.pair.legs[1].order.symbol = 'PEP'; ko.pair.legs[1].order.limitPrice = '100.00';
    const refused = await propose(h, ko, ['KO', 'PEP']);
    assert.equal(refused.out.status, 409); assert.match(refused.out.error, /ORPHAN_PAIR/);
    // an unwind cover of at most the remaining 4 is allowed; 5 is not
    h.state.now += 3000;
    const big = await placePlain(h, plain('XOM', 'cover', '5', '100.00')); assert.equal((await outcome(h, await approve(h, big), big.id)).ok, false);
    // PINNED: while the partial short's own buy-stop is live, a cover is refused INSUFFICIENT_SHARES (the stop reserves the shares).
    const blockedByStop = await placePlain(h, plain('XOM', 'cover', '4', '100.00')); const stopLive = await outcome(h, await approve(h, blockedByStop), blockedByStop.id);
    assert.equal(stopLive.code, 'INSUFFICIENT_SHARES', JSON.stringify(stopLive));
    const cancelled = await ownerCancelsShortStop(h); assert.equal(cancelled.body.cancel.confirmed, true);
    h.state.now += 12000;
    const cover = await placePlain(h, plain('XOM', 'cover', '4', '100.00')); const done = await outcome(h, await approve(h, cover), cover.id);
    assert.equal(done.ok, true, JSON.stringify(done)); assert.equal(h.posts().length, 2);
  } finally { h.close(); }
});

test('4c. leg 2 rejected with PRICE_MOVED -> ORPHAN_SHORT, no corrective order', async () => {
  const h = await ready();
  try {
    const { intent } = await proposeAndFind(h, entryPayload()); const pairId = (await approve(h, intent)).body.pair.id;
    h.state.now += 2000; await advance(h, pairId); fill(await h.sentFor(1), 10, '99.99'); h.setPositions({ XOM: -10 });
    h.state.quotePrice.CVX = 95;                                 // the buy limit of 90.00 is now below the ask
    h.state.now += 3000; await advance(h, pairId); h.state.now += 3000; const r = await advance(h, pairId);
    assert.equal(r.body.pair.state, 'ORPHAN_SHORT', JSON.stringify(r.body)); assert.match(r.body.pair.reason, /^LEG2_/);
    assert.equal((await h.children())[1].reason, 'PRICE_MOVED'); assert.equal(h.posts().length, 1);
  } finally { h.close(); }
});

test('4d. the phone never polls: the minute cron alone completes the pair inside both windows', async () => {
  const h = await ready();
  try {
    const { intent } = await proposeAndFind(h, entryPayload()); const approvedAt = h.state.now; const pairId = (await approve(h, intent)).body.pair.id;
    h.state.now += 55000; await h.minuteCron(); assert.equal(h.posts().length, 1, 'tick 1 sends leg 1');
    fill(await h.sentFor(1), 10, '99.99'); h.setPositions({ XOM: -10 });
    h.state.now += 60000; await h.minuteCron(); assert.equal(h.stops().length, 1, 'tick 2 places the short\'s stop'); assert.equal(h.posts().length, 1, 'and sends nothing else');
    h.state.now += 60000; await h.minuteCron(); assert.equal(h.posts().length, 2, 'tick 3 sends leg 2');
    fill(await h.sentFor(2), 12, '90.00'); h.setPositions({ XOM: -10, CVX: 12 });
    h.state.now += 60000; await h.minuteCron();
    assert.equal(await h.pairState(), 'OPEN'); assert.ok(h.state.now - approvedAt < 600000, 'inside the leg-2 window');
    await h.protectionCron(); assert.equal(h.stops().length, 1, 'still exactly one stop');
  } finally { h.close(); }
});

// =====================================================================================================
// 5. Swing
// =====================================================================================================
test('5. swing: 49.9% allowed, 50.1% SWING_LIMIT; PAIR_SYMBOL on pair symbols; a non-pair sell works', async () => {
  const h = await ready();
  try {
    h.setPositions({ KO: 20, JPM: 20 });                          // 4000 of 10000 = 40% in two sectors
    const ok = await placePlain(h, plain('AAPL', 'buy', '9.9', '100.00'));
    const allowed = await outcome(h, await approve(h, ok), ok.id); assert.equal(allowed.ok, true, JSON.stringify(allowed)); assert.equal(h.posts().length, 1);
    const h2 = await ready(); try {
      h2.setPositions({ KO: 20, JPM: 20 });
      const over = await placePlain(h2, plain('AAPL', 'buy', '10.1', '100.00'));
      const refused = await outcome(h2, await approve(h2, over), over.id); assert.equal(refused.code, 'SWING_LIMIT', JSON.stringify(refused)); assert.equal(h2.posts().length, 0);
    } finally { h2.close(); }
    // an open pair: plain buy/sell/cover of its symbols are refused, a non-pair sell works
    const h3 = await ready(); try {
      const { pairId } = await openPairViaRoutes(h3); void pairId;
      h3.setPositions({ XOM: -10, CVX: 12, KO: 20 }); h3.state.now += 4 * MIN; await h3.reconcileCron(); await h3.protectionCron();
      const posts = h3.posts().length;
      for (const [symbol, side, qty, limit] of [['CVX', 'buy', '1', '90.00'], ['CVX', 'sell', '1', '89.99'], ['XOM', 'buy', '1', '100.00'], ['XOM', 'cover', '1', '100.00']]) {
        const card = await placePlain(h3, plain(symbol, side, qty, limit)); const r = await outcome(h3, await approve(h3, card), card.id);
        // PINNED: the long leg gets PAIR_SYMBOL; the short leg's buy/cover hit PROTECTED_POSITION (its live stop) first. All refused.
        assert.equal(r.ok, false); assert.ok(['PAIR_SYMBOL', 'PROTECTED_POSITION'].includes(r.code), `${side} ${symbol}: ${JSON.stringify(r)}`);
        if (symbol === 'CVX') assert.equal(r.code, 'PAIR_SYMBOL');
      }
      assert.equal(h3.posts().length, posts);
      const ko = await placePlain(h3, plain('KO', 'sell', '20', '99.99')); const sold = await outcome(h3, await approve(h3, ko), ko.id);
      assert.equal(sold.ok, true, JSON.stringify(sold)); assert.equal(h3.posts().length, posts + 1);
    } finally { h3.close(); }
  } finally { h.close(); }
});

// =====================================================================================================
// 6. Leniency
// =====================================================================================================
test('6a. a plain card approved at 89 minutes dispatches; at 91 minutes it is EXPIRED', async () => {
  const h = await ready(), g = await ready();
  try {
    const early = await placePlain(h, plain('AAPL', 'buy', '1', '100.00')); await tick(h, 89 * MIN);
    assert.equal((await outcome(h, await approve(h, early), early.id)).ok, true); assert.equal(h.posts().length, 1);
    const late = await placePlain(g, plain('AAPL', 'buy', '1', '100.00')); await tick(g, 91 * MIN);
    const r = await outcome(g, await approve(g, late), late.id); assert.equal(r.ok, false); assert.equal(g.posts().length, 0);
    assert.equal((await g.intents()).intents.find(i => i.id === late.id).state, 'EXPIRED');
  } finally { h.close(); g.close(); }
});

test('6a2. a PAIR card must be approved within 79 minutes (evidence must outlive approval + 10 min + 1 min)', async () => {
  const h = await ready(), g = await ready();
  try {
    const a = await proposeAndFind(h, entryPayload()); await tick(h, 78 * MIN);
    assert.equal((await approve(h, a.intent)).status, 200);
    const b = await proposeAndFind(g, entryPayload()); await tick(g, 80 * MIN);
    const r = await approve(g, b.intent); assert.equal(code(r), 'PAIR_CONTEXT_EXPIRING', JSON.stringify(r.body));
  } finally { h.close(); g.close(); }
});

test('6b. pair legs: leg 1 dispatches at 4:59 and not at 5:01; leg 2 at 9:59 and not at 10:01', async () => {
  const ok = await ready(), late = await ready();
  try {
    const a = await proposeAndFind(ok, entryPayload()); const pa = (await approve(ok, a.intent)).body.pair.id;
    await tick(ok, 4 * MIN); ok.state.now += 59000; await advance(ok, pa); assert.equal(ok.posts().length, 1, 'sent at 4:59');
    const b = await proposeAndFind(late, entryPayload()); const pb = (await approve(late, b.intent)).body.pair.id;
    await tick(late, 4 * MIN); late.state.now += 61000; const r = await advance(late, pb);
    assert.equal(late.posts().length, 0, 'refused at 5:01'); assert.equal(r.body.pair.state, 'CLOSED'); assert.equal(r.body.pair.reason, 'LEG1_NOT_SENT');
    // leg 2
    const l2ok = await ready(), l2late = await ready();
    try {
      for (const [rig2, offset, expectSent] of [[l2ok, 599000, true], [l2late, 601000, false]]) {
        const c = await proposeAndFind(rig2, entryPayload()); const t0 = rig2.state.now; const id = (await approve(rig2, c.intent)).body.pair.id;
        rig2.state.now += 2000; await advance(rig2, id); fill(await rig2.sentFor(1), 10, '99.99'); rig2.setPositions({ XOM: -10 });
        rig2.state.now += 1000; await rig2.reconcileCron(); await tick(rig2, 0);
        while (t0 + offset - rig2.state.now > 3 * MIN) { rig2.state.now += 3 * MIN; await rig2.reconcileCron(); await rig2.protectionCron(); }
        rig2.state.now = t0 + offset; const r2 = await advance(rig2, id);
        assert.equal(rig2.posts().length, expectSent ? 2 : 1, JSON.stringify(r2.body));
        if (!expectSent) assert.equal(r2.body.pair.state, 'ORPHAN_SHORT');
      }
    } finally { l2ok.close(); l2late.close(); }
  } finally { ok.close(); late.close(); }
});

test('6c. a 25-minute-old quote is accepted; a 31-minute-old quote is refused STALE_DATA', async () => {
  const a = await ready(), b = await ready(), c = await ready();
  try {
    a.state.quoteAgeMs = 25 * MIN; const card = await placePlain(a, plain('AAPL', 'buy', '1', '100.00'));
    assert.equal((await outcome(a, await approve(a, card), card.id)).ok, true); assert.equal(a.posts().length, 1);
    b.state.quoteAgeMs = 31 * MIN; const made = await createPlain(b, plain('AAPL', 'buy', '1', '100.00'));
    assert.ok(made.status >= 400 && /stale/i.test(made.body.error), JSON.stringify(made.body)); // refused at creation too (message, no code)
    const fresh = await placePlain(c, plain('AAPL', 'buy', '1', '100.00')); c.state.quoteAgeMs = 31 * MIN;
    const r = await outcome(c, await approve(c, fresh), fresh.id); assert.equal(r.code, 'STALE_DATA'); assert.equal(c.posts().length, 0);
  } finally { a.close(); b.close(); c.close(); }
});

test('6d. the 20th pending card is accepted, the 21st is refused', async () => {
  const h = await ready();
  try {
    const symbols = ['AAPL', 'MSFT', 'NVDA', 'AMD', 'INTC', 'CSCO', 'ORCL', 'IBM', 'QCOM', 'TXN', 'JPM', 'BAC', 'WFC', 'GS', 'MS', 'JNJ', 'PFE', 'MRK', 'WMT', 'COST', 'KO'];
    for (let i = 0; i < 20; i++) { const r = await createPlain(h, plain(symbols[i], 'buy', '1', '100.00')); assert.equal(r.status, 201, `card ${i + 1}: ${JSON.stringify(r.body)}`); }
    const twentyFirst = await createPlain(h, plain(symbols[20], 'buy', '1', '100.00'));
    assert.equal(twentyFirst.status, 429, JSON.stringify(twentyFirst.body)); assert.match(twentyFirst.body.error, /PENDING_LIMIT|maximum number of pending/);
  } finally { h.close(); }
});

test('6e. close buffer is 15 minutes: 15:44 ET dispatches, 15:46 ET is refused PACING_WINDOW', async () => {
  const a = await ready({ now: Date.parse('2026-12-18T20:44:00.000Z') }), b = await ready({ now: Date.parse('2026-12-18T20:46:00.000Z') });
  try {
    const ok = await placePlain(a, plain('AAPL', 'buy', '1', '100.00')); assert.equal((await outcome(a, await approve(a, ok), ok.id)).ok, true);
    const no = await placePlain(b, plain('AAPL', 'buy', '1', '100.00')); const r = await outcome(b, await approve(b, no), no.id);
    assert.equal(r.code, 'PACING_WINDOW', JSON.stringify(r)); assert.equal(b.posts().length, 0);
  } finally { a.close(); b.close(); }
});

// =====================================================================================================
// Browser harness: the real public/app.js in a VM, its fetch wired to the REAL worker handler + rig.
// =====================================================================================================
const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const markup = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const contractImport = /^import \{[^}]*\} from '\.\/review-contract\.js';\n/;
assert.match(appSource, contractImport);
const uiSource = readFileSync(new URL('../public/review-contract.js', import.meta.url), 'utf8').replaceAll(/^export /gm, '') + '\n'
  + appSource.replace(contractImport, '').replace("import('/vendor/passkeys.js')", 'Promise.reject(new Error("passkeys unused"))');
class Element {
  constructor(tag = 'div') { Object.assign(this, { tagName: tag.toUpperCase(), hidden: false, disabled: false, textContent: '', value: '', className: '', children: [], parent: null, dataset: {}, events: new Map(), attributes: new Map(), classList: { toggle() {} }, style: {} }); }
  append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  setAttribute(n, v) { this.attributes.set(n, String(v)); } getAttribute(n) { return this.attributes.get(n); } removeAttribute(n) { this.attributes.delete(n); }
  closest(sel) { for (let n = this; n; n = n.parent) { if (n.tagName === sel.toUpperCase()) return n; if (sel.startsWith('.') && n.className.split(' ').includes(sel.slice(1))) return n; } return null; }
  focus() {} select() {} addEventListener(name, cb) { this.events.set(name, cb); }
  set innerHTML(_v) { throw new Error('innerHTML must not be used'); }
}
const descendants = el => [el, ...el.children.flatMap(descendants)];
async function browser(h) {
  const elements = new Map(), requests = [];
  const document = { getElementById(id) { if (!elements.has(id)) { const el = new Element(); el.hidden = /\bhidden(?:\s|>|=)/.test(markup.match(new RegExp(`<[^>]+id="${id}"[^>]*>`))?.[0] || ''); elements.set(id, el); } return elements.get(id); },
    createElement: tag => new Element(tag), createElementNS: (_n, tag) => new Element(tag), querySelectorAll: () => [], addEventListener() {}, visibilityState: 'visible' };
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => 'application/json' }, json: async () => body });
  const fetch = async (path, options = {}) => {
    requests.push({ path, method: options.method ?? 'GET', body: options.body });
    if (path === '/api/auth/status') return reply(200, { enrolled: true, authenticated: true });
    if (path === '/api/session') return reply(200, { user: { name: 'Owner' }, vapidPublicKey: null });
    if (path === '/api/broker') return reply(200, { configured: false, executionEnabled: false });
    if (path === '/api/research') return reply(200, { reports: [] });
    if (/^\/api\/(trade-intents|quotes|pairs|trading)/.test(path)) { const r = await h.http(path, { method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : undefined }); return reply(r.status, r.body); }
    return reply(503, { error: 'unavailable' });
  };
  const storage = { getItem() {}, setItem() {} };
  const context = vm.createContext({ document, location: new URL('https://review.example/'), history: { replaceState() {} }, URL, URLSearchParams, AbortController, Date, setTimeout, clearTimeout, atob, setInterval() {},
    confirm: () => true, localStorage: storage, sessionStorage: storage, console: { log() {}, error() {}, warn() {} },
    window: { isSecureContext: true, PublicKeyCredential: function () {}, matchMedia: () => ({ matches: false }), addEventListener() {} }, navigator: { credentials: {} }, fetch });
  vm.runInContext(uiSource, context);
  const settle = async () => { for (let i = 0; i < 20; i++) { await new Promise(setImmediate); if (vm.runInContext('!state.loading&&!state.authBusy&&!state.busy', context)) return; } throw new Error('UI did not settle'); };
  await settle();
  const b = { elements, requests, settle, run: code => vm.runInContext(code, context),
    nodes: () => [...descendants(elements.get('trade-intents') ?? new Element()), ...descendants(elements.get('claude-intents') ?? new Element())],
    text: () => b.nodes().map(n => n.textContent).join(' '), button: label => b.nodes().find(n => n.tagName === 'BUTTON' && n.textContent === label),
    reload: async () => { await b.run('refreshTrades?.()'); } };
  return b;
}

test('1d. the browser renders the pair parent card created through MCP', async () => {
  const h = await ready();
  try {
    await proposeAndFind(h, entryPayload());
    const b = await browser(h);
    assert.equal(b.run('state.intents.length'), 1, 'the pair card passes the browser contract (not hidden)');
    assert.match(b.text(), /XOM/); assert.match(b.text(), /CVX/);
  } finally { h.close(); }
});

// =====================================================================================================
// 7. Retry with fresh data
// =====================================================================================================
const ticket = b => Object.fromEntries(['symbol', 'side', 'qty', 'limit', 'stop'].map(k => [k, b.elements.get('trade-' + k)?.value]));
async function blockedCard(h, order, protection) {
  const made = await h.http('/api/trade-intents', { method: 'POST', body: { order, ...(protection ? { protection } : {}) } });
  assert.equal(made.status, 201, JSON.stringify(made.body)); return made.body.intent;
}
test('7. retry reprices from a quote that changed after the card was made; nothing is sent', async () => {
  // BUY: card made at ask 100, market runs to 105 (PRICE_MOVED), then to 120 before the owner taps retry.
  const h = await ready();
  try {
    const card = await blockedCard(h, { symbol: 'AAPL', side: 'buy', qty: '4', limitPrice: '100.00', timeInForce: 'day' });
    h.state.quotePrice.AAPL = 105; const refused = await outcome(h, await approve(h, card), card.id); assert.equal(refused.code, 'PRICE_MOVED');
    h.state.quotePrice.AAPL = 120;
    const b = await browser(h); const posts = h.posts().length, writes = b.requests.filter(r => r.method === 'POST').length;
    const retry = b.button('Retry with fresh data'); assert.ok(retry, 'a PRICE_MOVED card offers retry');
    retry.events.get('click')(); await b.settle();
    assert.equal(ticket(b).limit, '121.20', 'ceil(ask 120.00 x 1.01)'); assert.equal(ticket(b).qty, '4'); assert.equal(ticket(b).symbol, 'AAPL');
    assert.equal(h.posts().length, posts, 'no broker order'); assert.equal(b.requests.filter(r => r.method === 'POST').length, writes, 'no create/approve request from the browser');
    assert.equal((await h.intents()).intents.length, 1, 'no new card until the owner presses create');
  } finally { h.close(); }
  // SHORT: card at bid 99.99, market falls to 90 (PRICE_MOVED), then to 80 before the tap.
  const g = await ready();
  try {
    const card = await blockedCard(g, { symbol: 'KO', side: 'short', qty: '5', limitPrice: '99.99', timeInForce: 'day' }, { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false });
    g.state.quotePrice.KO = 90; const refused = await outcome(g, await approve(g, card), card.id); assert.equal(refused.code, 'PRICE_MOVED', JSON.stringify(refused));
    g.state.quotePrice.KO = 80;
    const b = await browser(g); b.button('Retry with fresh data').events.get('click')(); await b.settle();
    const bid = 79.99, limit = Math.floor(Math.round(bid * 100 * 0.99 * 1e6) / 1e6) / 100;
    assert.equal(ticket(b).limit, limit.toFixed(2), 'floor(bid x 0.99)');
    const stop = Number(ticket(b).stop); assert.ok(stop >= limit * 1.02, `stop ${stop} at least 2% above ${limit}`); assert.ok(stop > 80, 'stop strictly above the ask');
    assert.equal(g.posts().length, 0);
  } finally { g.close(); }
  // a 31-minute-old quote is refused by the browser and prepares nothing
  const s = await ready();
  try {
    const card = await blockedCard(s, { symbol: 'AAPL', side: 'buy', qty: '4', limitPrice: '100.00', timeInForce: 'day' });
    s.state.quotePrice.AAPL = 105; await approve(s, card); s.state.quoteAgeMs = 31 * MIN;
    const b = await browser(s); b.button('Retry with fresh data').events.get('click')(); await b.settle();
    assert.equal(ticket(b).limit, ''); assert.match(b.elements.get('error').textContent, /31 minutes old/);
  } finally { s.close(); }
});

// =====================================================================================================
// 8. Old cards
// =====================================================================================================
test('8. a legacy 60-minute card under the previous policy is displayed, and approving it is refused cleanly', async () => {
  const { seedLegacyPending } = await import('./context-fixture.mjs');
  const h = await ready();
  try {
    const legacy = await seedLegacyPending(h.db, { owner: 'owner', accountId: 'live-account', mode: 'live', policyVersion: 'phone-live-v7-20261217' }, { order: { symbol: 'AAPL', side: 'buy', qty: '1', limitPrice: '100.00', timeInForce: 'day' }, ...common }, h.state.now, 3600000);
    const fresh = await placePlain(h, plain('JPM', 'buy', '1', '100.00'));
    const list = await h.intents(); assert.equal(list.intents.length, 2, 'the server lists both');
    const b = await browser(h);
    assert.equal(b.run('state.intents.length'), 2, 'the browser keeps both: the legacy card does not fail validation');
    assert.match(b.text(), /AAPL/); assert.match(b.text(), /JPM/);
    const r = await approve(h, legacy);
    assert.equal(r.status, 409); assert.equal(code(r), 'POLICY_CHANGED', JSON.stringify(r.body)); assert.equal(h.posts().length, 0);
    assert.equal((await h.intents()).intents.length, 2, 'the list still loads after the refusal');
    const ok = await outcome(h, await approve(h, fresh), fresh.id); assert.equal(ok.ok, true, 'a current card is unaffected');
    const declined = await h.http(`/api/trade-intents/${legacy.id}/decision`, { method: 'POST', body: { decision: 'decline', payloadHash: legacy.payloadHash } });
    assert.equal(declined.status, 200); assert.equal(declined.body.intent.state, 'DECLINED');
  } finally { h.close(); }
});
