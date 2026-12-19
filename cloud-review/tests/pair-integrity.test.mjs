import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createLiveTradingService } from '../src/live-trading.mjs';
import * as ti from '../src/trade-intents.mjs';
const { createTradeIntentStore, hashTradeIntent, normalizeTradePayload, validatePayload, intentSymbol, pairSymbols, derivePairChildPayloads } = ti;

const common = { rationale: 'Synthetic pair fixture.', risk: 'Synthetic risk.', sources: [{ title: 'Src', url: 'https://www.sec.gov/newsroom' }] };
const shortLeg = symbol => ({ order: { symbol, side: 'short', qty: '10', limitPrice: '100.00', timeInForce: 'ioc' },
  protection: { type: 'stop', stopPrice: '103.00', timeInForce: 'gtc', extendedHours: false } });
const buyLeg = symbol => ({ order: { symbol, side: 'buy', qty: '12', limitPrice: '90.00', timeInForce: 'day' } });
const entry = (over = {}, z = '2.5') => ({ pair: { kind: 'entry', watchlistId: 'XOM-CVX', signal: { z, asOf: '2026-12-18T14:30:00.000Z' },
  legs: [shortLeg('XOM'), buyLeg('CVX')], ...over }, ...common });
const PAIR_ID = '11111111-1111-4111-8111-111111111111', PARENT_HASH = 'a'.repeat(64);
const leg = { pairId: PAIR_ID, leg: 1, parentHash: PARENT_HASH };
const NOW = Date.parse('2026-11-16T17:00:00.000Z');
const scope = { owner: 'owner', accountId: 'live-account', mode: 'live', policyVersion: 'policy-v1' };
const copy=value=>structuredClone(value);
const svcPayload=()=>({order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},
 rationale:'Synthetic reviewed test.',risk:'No performance guarantee.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]});
function harness(changes={}){
 const db=database(),calls=[];
 db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('protection','',1,'OK',?,?,0)").bind(changes.now??NOW,changes.now??NOW).run();
 const state={now:NOW,account:{id:'live-account',status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',non_marginable_buying_power:'10000',short_market_value:'0',multiplier:'4',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
  config:{max_margin_multiplier:'4',no_shorting:false,max_options_trading_level:2},positions:[],orders:[],sent:new Map(),accountReads:0,...changes};
 const env={DB:db,ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'live-account',LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:'2026-11-16T14:00:00.000Z'};
 const clientFactory=options=>{
  const record=method=>calls.push({method,privileged:options.allowLiveSubmission===true});
  return {mode:options.mode,accountId:options.expectedAccountId,
   async getAccount(){record('account');state.accountReads++;state.onAccount?.();return copy(state.account);},
   async getAccountConfiguration(){record('configuration');state.onConfiguration?.();return copy(state.config);},
   async setShortingConfiguration(){record('PATCH');record('PATCH-SHORTING');assert.equal(options.allowLiveSubmission,true);state.config={...state.config,max_margin_multiplier:'2',no_shorting:false,max_options_trading_level:0};state.account.multiplier='2';state.account.shorting_enabled=state.brokerAllowsShorting??true;return copy(state.config);},
   async setCashOnlyConfiguration(){record('PATCH');assert.equal(options.allowLiveSubmission,true);if(state.patchError)throw state.patchError;state.config={...state.config,max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0};state.account.multiplier='1';return copy(state.config);},
   async getPositions(){record('positions');return copy(state.positions);},
   async getOrders(options={}){if(options.status==='closed'){record('closed-orders');if(state.closedError)throw state.closedError;return copy(state.closedOrders??[]);}record('orders');state.onOrders?.();return copy(state.orders);},
   async getAsset(symbol){record('asset');return {symbol,class:'us_equity',exchange:'NASDAQ',status:'active',tradable:true,fractionable:true,shortable:true,easy_to_borrow:true,...state.assetChanges};},
   async getLatestQuotes(symbols){record('quotes');const quoteTime=state.quoteSequence?.length?state.quoteSequence.shift():state.quoteTimestamp??new Date(state.now-(state.quoteAgeMs??0)).toISOString();return Object.fromEntries(symbols.map(symbol=>{const price=state.quotePrice?.[symbol]??100;return [symbol,{bp:price-.01,ap:price,t:quoteTime,...state.quoteValues?.[symbol]}];}));},
   async getClock(){record('clock');return {is_open:state.isOpen??true,timestamp:state.clockTimestamp??new Date(state.now).toISOString(),next_close:state.nextClose??'2026-11-16T21:00:00.000Z',next_open:'2026-11-17T14:30:00.000Z'};},
   async submitLimitOrder(order){record('POST');assert.equal(options.allowLiveSubmission,true);const response={...order,id:'broker-'+state.sent.size,filled_qty:'0',status:'new',asset_class:'us_equity',order_class:'simple'};state.sent.set(order.client_order_id,response);if(state.submitError)throw state.submitError;return copy(response);},
   async submitProtectiveStop(order){record('STOP');const response={...order,id:'stop-'+state.sent.size,filled_qty:'0',filled_avg_price:null,status:'new',asset_class:'us_equity',order_class:'simple',limit_price:null};state.sent.set(order.client_order_id,response);state.orders.push(response);return copy(response);},
   async getOrderByClientId(id){record('lookup');return copy(state.sent.get(id)??null);},
   async cancelOrder(id){record('DELETE');assert.equal(options.allowLiveSubmission,true);assert.ok([...state.sent.values()].some(order=>order.id===id));state.onCancel?.(id);return {accepted:true};}
  };
 };
 const service=()=>createLiveTradingService(env,{now:()=>state.now,clientFactory});
 return {db,env,state,calls,service,close:()=>db.close(),writes:()=>calls.filter(c=>['POST','PATCH'].includes(c.method))};
}
const iso = v => new Date(v).toISOString();

// A pair no longer on the watchlist, and a threshold-weak z: valid when created, stale now.
const gone = () => entry({ watchlistId: 'GONE-PAIR' });
const weak = () => entry({}, '0.5');

async function insertRow(db, payload, { policyVersion = scope.policyVersion, tamper = false } = {}) {
  const intent = { id: crypto.randomUUID(), ...scope, policyVersion, payload, evidence: null, createdAt: iso(NOW), expiresAt: iso(NOW + 3600000) };
  const hash = await hashTradeIntent(intent);
  await db.prepare(`INSERT INTO trade_intents (id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,state,updated_at,evidence,resting)
    VALUES(?,?,?,?,?,?,?,?,?,'PENDING',?,NULL,0)`).bind(intent.id, scope.owner, scope.accountId, scope.mode, policyVersion,
    JSON.stringify(tamper ? { ...payload, risk: 'Tampered after review.' } : payload), hash, intent.createdAt, intent.expiresAt, intent.createdAt).run();
  return intent;
}
const storedValue = input => normalizeTradePayload(input);

test('intentSymbol: undefined for a pair parent (no throw), unchanged for order and protect cards', () => {
  const parent = storedValue(entry());
  assert.equal(intentSymbol(parent), undefined);
  assert.equal(intentSymbol({ order: { symbol: 'AAPL' } }), 'AAPL');
  assert.equal(intentSymbol({ protect: { symbol: 'MSFT' } }), 'MSFT');
  assert.equal(intentSymbol({ rationale: 'x' }), undefined);
});

test('pairSymbols: [a, b] for a pair parent, [] for anything else', () => {
  assert.deepEqual(pairSymbols(storedValue(entry())), ['XOM', 'CVX']);
  assert.deepEqual(pairSymbols({ order: { symbol: 'AAPL' } }), []);
  assert.deepEqual(pairSymbols({ protect: { symbol: 'AAPL' } }), []);
  assert.deepEqual(pairSymbols(null), []);
  assert.deepEqual(pairSymbols({ pair: { legs: 'x' } }), []);
});

test('store listIntents with a stored pair parent (even one whose pair left the watchlist) does not throw and includes it', async () => {
  const db = database(), store = createTradeIntentStore(db, scope);
  try {
    const ok = await insertRow(db, storedValue(entry()));
    const stale = await insertRow(db, validatePayload(gone(), { stored: true }).value);
    const listed = await store.listIntents({ now: NOW });
    assert.deepEqual(listed.map(i => i.id).sort(), [ok.id, stale.id].sort());
  } finally { db.close(); }
});

test('service list() with a stored pair parent does not throw and includes the row', async () => {
  const h = harness();
  try {
    await h.service().activate();
    const normal = await h.service().create(svcPayload());
    const row = await h.db.prepare('SELECT policy_version FROM trade_intents WHERE id=?').bind(normal.intent.id).first();
    const parent = await insertRow(h.db, storedValue(entry()), { policyVersion: row.policy_version });
    const stale = await insertRow(h.db, validatePayload(gone(), { stored: true }).value, { policyVersion: row.policy_version });
    const listed = await h.service().list();
    const ids = listed.intents.map(i => i.id);
    assert.ok(ids.includes(parent.id) && ids.includes(stale.id) && ids.includes(normal.intent.id));
    assert.ok(ti.isPairCard(listed.intents.find(i => i.id === parent.id).payload));
  } finally { h.close(); }
});

test('a stored pair parent for a pair no longer on the watchlist validates structurally; a NEW card for it is refused', () => {
  const stale = gone();
  assert.throws(() => normalizeTradePayload(stale), e => e.status === 400 && /watchlist/.test(e.message));
  assert.throws(() => validatePayload(stale), e => e.status === 400);
  assert.ok(ti.isPairCard(validatePayload(stale, { stored: true }).value));
  // Legs no longer match the entry, and a z below today's threshold: both are policy, both stored-ok.
  const wrongLegs = entry(); wrongLegs.pair.legs = [shortLeg('XOM'), buyLeg('COP')];
  assert.throws(() => normalizeTradePayload(wrongLegs), /exactly XOM and CVX/);
  validatePayload(wrongLegs, { stored: true });
  assert.throws(() => normalizeTradePayload(weak()), /\|z\|/);
  validatePayload(weak(), { stored: true });
  validatePayload(entry({}, '-2.5'), { stored: true }); // orientation is policy as well
});

test('structural checks still run on stored rows', () => {
  const bad = (payload, pattern) => assert.throws(() => validatePayload(payload, { stored: true }), e => e.status === 400 && (!pattern || pattern.test(e.message)));
  bad(entry({}, '20.0001'), /z-score/);
  bad(entry({}, '2.12345'), /z-score/);
  const sameSymbol = entry(); sameSymbol.pair.legs = [shortLeg('XOM'), buyLeg('XOM')]; bad(sameSymbol, /different symbols/);
  const frac = entry(); frac.pair.legs[0].order.qty = '10.5'; bad(frac, /whole shares/);
  const noStop = entry(); delete noStop.pair.legs[0].protection; bad(noStop, /buy-stop/);
  const tight = entry(); tight.pair.legs[0].protection.stopPrice = '101.00'; bad(tight, /at least 2%/);
  const swapped = entry(); swapped.pair.legs.reverse(); bad(swapped);
  const noSignal = entry(); delete noSignal.pair.signal; bad(noSignal, /requires a signal/);
  bad({ ...entry(), extra: 1 });
  bad({ ...entry(), pairLeg: leg });
});

test('non-pair payloads validate identically in both modes', () => {
  const order = { order: { symbol: 'AAPL', side: 'buy', qty: '1', limitPrice: '100.00', timeInForce: 'day' }, protection: { type: 'stop', stopPrice: '95.00', timeInForce: 'gtc', extendedHours: false }, ...common };
  const protect = { protect: { symbol: 'AAPL', qty: '1', stopPrice: '95.00', timeInForce: 'gtc', extendedHours: false }, ...common };
  for (const p of [order, { ...order, protection: undefined }, protect]) {
    const clean = JSON.parse(JSON.stringify(p));
    let a, b; try { a = validatePayload(clean).body; } catch (e) { a = e.message; }
    try { b = validatePayload(clean, { stored: true }).body; } catch (e) { b = e.message; }
    assert.equal(a, b);
  }
});

test('a stored row that was tampered with still fails integrity (hash check unchanged)', async () => {
  const db = database(), store = createTradeIntentStore(db, scope);
  try {
    await insertRow(db, storedValue(entry()), { tamper: true });
    await assert.rejects(() => store.listIntents({ now: NOW }), e => e.status === 409 && /integrity/.test(e.message));
  } finally { db.close(); }
});

test('pairLeg is refused through every normal create path; only the internal option allows it', async () => {
  const child = { order: { symbol: 'AAPL', side: 'buy', qty: '1', limitPrice: '100.00', timeInForce: 'day' }, ...common, pairLeg: leg };
  // generic normalizers, used by live-trading create and manual-order
  assert.throws(() => normalizeTradePayload(child), e => e.status === 400);
  await assert.rejects(() => ti.hashTradeProposalPayload(child), e => e.status === 400);
  const db = database(), store = createTradeIntentStore(db, scope);
  try {
    await assert.rejects(() => store.createPending(child, { now: NOW }), e => e.status === 400);
    await assert.rejects(() => store.createPending(child, { now: NOW, allowPairLeg: 'yes' }), e => e.status === 400);
    await assert.rejects(() => store.createPendingOnce(child, { requestKey: 'k1', requestHash: 'b'.repeat(64), now: NOW }), e => e.status === 400);
    const { normalizeManualOrder } = await import('../src/manual-order.mjs');
    assert.throws(() => normalizeManualOrder(child, { origin: 'https://example.com' }), e => e.status === 400);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 0);
    // internal orchestration still can
    assert.equal(validatePayload(child, { allowPairLeg: true }).value.pairLeg.leg, 1);
    const kids = derivePairChildPayloads(entry(), { parentHash: PARENT_HASH, pairId: PAIR_ID });
    assert.equal(kids.length, 2);
    assert.ok((await store.createPending(kids[0], { now: NOW, allowPairLeg: true })).payload.pairLeg);
  } finally { db.close(); }
});

test('old non-pair payload hashes are unchanged', async () => {
  const payload = { order: { symbol: 'AAPL', side: 'buy', qty: '1', limitPrice: '100.00', timeInForce: 'day' }, ...common };
  const normalized = normalizeTradePayload(payload);
  assert.deepEqual(normalized, validatePayload(payload, { stored: true }).value);
  const base = { id: 'x', owner: 'o', accountId: 'a', mode: 'live', policyVersion: 'p', createdAt: iso(NOW), expiresAt: iso(NOW + 1), evidence: null };
  assert.equal(await hashTradeIntent({ ...base, payload: normalized }), await hashTradeIntent({ ...base, payload: validatePayload(payload, { stored: true }).value }));
  assert.equal(Object.keys(normalized).join(), 'order,rationale,risk,sources');
});
