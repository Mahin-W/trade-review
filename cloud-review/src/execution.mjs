/**
 * Reviewed paper execution only. This module deliberately has no live override.
 *
 * Trusted caller contract:
 * - scope = {accountId, mode:'paper'}; broker.mode/accountId must match.
 * - policy.allowedAssets is independently verified, never proposal/model data:
 *   {SYMBOL:{kind:'equity'|'unleveraged_etf', leveraged:false, sector:'...'}}.
 * - snapshot.controls is fresh, scoped evidence from the single-writer/risk layer:
 *   {accountId, mode, checkedAt, singleWriterVerified, coherentSnapshotVerified,
 *    settlementVerified, pdtVerified, pacingVerified, turnoverRemaining}.
 *   Missing checks block orders. Parallel endpoint reads alone cannot establish
 *   coherentSnapshotVerified; a trusted producer must detect fills/state changes
 *   across collection and reconcile every broker/local reservation first.
 * - An intent has id, accountId, mode, createdAt, expiresAt, payloadHash,
 *   payload:{order:{symbol,side,qty,limitPrice,timeInForce:'day'},...reviewed facts},
 *   approval:{decision:'approve',payloadHash,reviewerId,approvedAt}, state.
 *   qty and limitPrice are decimal strings. All payload fields are hash-bound.
 *
 * Durable store contract (all operations account/mode scoped by the stored row):
 * getIntent(id), listReservations(accountId, mode),
 * claimIntent(id,{expectedHash,clientOrderId,reservedCash,claimedAt}) -> boolean,
 * finishIntent(id,patch) -> saved intent.
 * claimIntent atomically compares APPROVED+hash+approval and takes an account-wide
 * lock if no SUBMITTING/UNKNOWN/ACKNOWLEDGED/PARTIALLY_FILLED row exists.
 * Claim BEFORE reading fresh broker
 * state; otherwise separate intents can race on a stale cash snapshot.
 * finishIntent persists state before releasing that lock. All active reservations
 * include SUBMITTING/UNKNOWN/ACKNOWLEDGED/PARTIALLY_FILLED until confirmed terminal.
 * Partial reservations retain remaining quantity, original limit and client ID.
 * Rows/payload/approval are immutable apart from lifecycle fields.
 *
 * UNKNOWN is never resubmitted. Lookup 404 does not prove a timed-out POST failed.
 * A crash after claim and before POST therefore requires reconciliation/manual
 * resolution, sacrificing availability rather than risking duplicate execution.
 */

export class ExecutionError extends Error {
  constructor(code, message) { super(message); this.name = 'ExecutionError'; this.code = code; }
}

const ACTIVE = new Set(['new', 'accepted', 'pending_new', 'partially_filled',
  'pending_cancel', 'pending_replace', 'accepted_for_bidding', 'stopped', 'suspended', 'calculated']);
const TERMINAL = new Set(['filled', 'canceled', 'expired', 'rejected']);
const RESERVING = new Set(['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED']);
const fail = (code, message) => { throw new ExecutionError(code, message); };
function requireThat(condition, code, message) { if (!condition) fail(code, message); }
function number(value, name, {positive = false} = {}) {
  requireThat(typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)), 'INVALID_DATA', `${name} is not a decimal`);
  const n = Number(value);
  requireThat(Number.isFinite(n) && Math.abs(n) <= 1e12 && (positive ? n > 0 : n >= 0), 'INVALID_DATA', `${name} is out of range`);
  return n;
}
function time(value, name) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value), 'INVALID_TIME', `${name} must be a UTC timestamp`);
  const n = Date.parse(value);
  requireThat(Number.isFinite(n) && new Date(n).toISOString().slice(0,19) === value.slice(0,19), 'INVALID_TIME', `${name} is invalid`);
  return n;
}
function brokerTime(value, name) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value), 'INVALID_TIME', `${name} must be an RFC3339 timestamp`);
  // Validate the written calendar separately; Date.parse normalizes dates such
  // as February 30 instead of rejecting them. Offset clocks are normal at Alpaca.
  time(value.replace(/(?:Z|[+-]\d{2}:\d{2})$/, 'Z'), name);
  const n = Date.parse(value);
  requireThat(Number.isFinite(n), 'INVALID_TIME', `${name} is invalid`);
  return n;
}
function fresh(value, now, name, broker = false) {
  const t = broker ? brokerTime(value, name) : time(value, name);
  requireThat(t <= now && now - t <= 10000, 'STALE_DATA', `${name} is stale or in the future`);
}
function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  fail('INVALID_PAYLOAD', 'Payload contains an unsupported value');
}
export async function hashIntentPayload(intent) {
  const body = canonical({id:intent.id, accountId:intent.accountId, mode:intent.mode,
    createdAt:intent.createdAt, expiresAt:intent.expiresAt, payload:intent.payload});
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}
export async function clientOrderIdFor(intent) {
  return `trp-${(await hashIntentPayload(intent)).slice(0, 40)}`;
}
function orderNumbers(order) {
  requireThat(order && Object.getPrototypeOf(order) === Object.prototype, 'INVALID_ORDER', 'Order is required');
  requireThat(Object.keys(order).sort().join(',') === 'limitPrice,qty,side,symbol,timeInForce', 'INVALID_ORDER', 'Unsupported order fields');
  requireThat(typeof order.symbol === 'string' && /^[A-Z][A-Z0-9.\-]{0,14}$/.test(order.symbol), 'INVALID_ORDER', 'Invalid symbol');
  requireThat(order.side === 'buy' || order.side === 'sell', 'INVALID_ORDER', 'Only buy or sell is supported');
  requireThat(order.timeInForce === 'day', 'INVALID_ORDER', 'Only regular-session DAY limit orders are supported');
  requireThat(typeof order.qty === 'string' && /^[1-9]\d{0,8}$/.test(order.qty), 'INVALID_ORDER', 'Whole-share quantity is required');
  requireThat(typeof order.limitPrice === 'string' && /^\d+(?:\.\d{1,4})?$/.test(order.limitPrice), 'INVALID_ORDER', 'Decimal limit price is required');
  const qty = number(order.qty, 'quantity', {positive:true});
  const price = number(order.limitPrice, 'limit price', {positive:true});
  requireThat(price < 1 || (order.limitPrice.split('.')[1]?.length ?? 0) <= 2, 'INVALID_ORDER', 'Unsupported price tick');
  return {qty, price, notional:Math.ceil(qty * price * 100) / 100};
}
async function validateApproval(intent, scope, now) {
  requireThat(scope?.mode === 'paper' && intent.mode === 'paper', 'LIVE_DISABLED', 'Live execution is not implemented');
  requireThat(typeof scope.accountId === 'string' && scope.accountId && intent.accountId === scope.accountId, 'WRONG_ACCOUNT', 'Account does not match');
  requireThat(typeof intent.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(intent.id), 'INVALID_INTENT', 'Invalid intent ID');
  requireThat(await hashIntentPayload(intent) === intent.payloadHash, 'HASH_MISMATCH', 'Reviewed content changed');
  const approval = intent.approval;
  requireThat(approval?.decision === 'approve' && typeof approval.reviewerId === 'string' && approval.reviewerId.length > 0 && approval.payloadHash === intent.payloadHash, 'NOT_APPROVED', 'Explicit human approval is required');
  const created = time(intent.createdAt, 'createdAt');
  const expires = time(intent.expiresAt, 'expiresAt');
  const approved = time(approval.approvedAt, 'approvedAt');
  requireThat(expires > created && expires - created <= 900000, 'INVALID_EXPIRY', 'Review deadline exceeds 15 minutes');
  requireThat(created <= approved && approved < expires && approved <= now && now < expires && now - approved <= 60000, 'APPROVAL_EXPIRED', 'Approval is expired or outside the submission window');
  orderNumbers(intent.payload.order);
}
function assetMetadata(policy, symbol) {
  const m = policy?.allowedAssets?.[symbol];
  requireThat(m && ['equity', 'unleveraged_etf'].includes(m.kind) && m.leveraged === false && typeof m.sector === 'string' && m.sector.trim(), 'ASSET_UNVERIFIED', `Asset classification missing for ${symbol}`);
  return m;
}
function pendingExposure(snapshot, reservations, currentId) {
  const entries = [];
  const seen = new Set();
  for (const o of snapshot.orders) {
    requireThat(o && typeof o.symbol === 'string' && ['buy','sell'].includes(o.side) && typeof o.status === 'string', 'INVALID_DATA', 'Invalid broker order');
    if (TERMINAL.has(o.status)) continue;
    requireThat(ACTIVE.has(o.status), 'UNRESOLVED_ORDER', 'Unrecognized broker order status');
    const qty = number(o.qty, 'pending quantity', {positive:true});
    const filled = number(o.filled_qty, 'pending fill quantity');
    requireThat(filled <= qty, 'INVALID_DATA', 'Pending fills exceed quantity');
    const price = o.side === 'buy' ? number(o.limit_price, 'pending buy limit', {positive:true}) : 0;
    if (o.client_order_id) seen.add(o.client_order_id);
    entries.push({symbol:o.symbol,side:o.side,qty:qty-filled,cash:Math.ceil((qty-filled)*price*100)/100});
  }
  for (const r of reservations) {
    if (r.id === currentId || !RESERVING.has(r.state) || seen.has(r.clientOrderId)) continue;
    requireThat(typeof r.symbol === 'string' && ['buy','sell'].includes(r.side), 'INVALID_DATA', 'Invalid local reservation');
    const qty = number(r.remainingQty, 'reserved quantity');
    const cash = number(r.reservedCash, 'reserved cash');
    requireThat(r.side !== 'buy' || qty === 0 || cash > 0, 'INVALID_DATA', 'Missing buy reservation');
    entries.push({symbol:r.symbol,side:r.side,qty,cash});
  }
  return entries;
}

/** Throws on any incomplete/infeasible envelope; never resizes an order. */
export function validatePaperOrder({intent,snapshot,reservations = [],scope,policy,now}) {
  requireThat(scope.mode === 'paper' && snapshot.mode === 'paper' && intent.mode === 'paper', 'LIVE_DISABLED', 'Live execution is not implemented');
  requireThat(snapshot.account?.id === scope.accountId && intent.accountId === scope.accountId, 'WRONG_ACCOUNT', 'Broker account does not match');
  fresh(snapshot.capturedAt, now, 'snapshot');
  fresh(snapshot.clock?.timestamp, now, 'clock', true);
  requireThat(snapshot.clock?.is_open === true, 'MARKET_CLOSED', 'Regular market session is closed');
  const account = snapshot.account;
  requireThat(account.status === 'ACTIVE' && account.currency === 'USD' && account.trading_blocked === false && account.account_blocked === false && account.trade_suspended_by_user === false, 'ACCOUNT_BLOCKED', 'Account is not explicitly eligible');
  const equity = number(account.equity, 'equity', {positive:true});
  const cash = Math.floor(number(account.cash, 'cash') * 100) / 100;
  const controls = snapshot.controls;
  requireThat(controls?.accountId === scope.accountId && controls.mode === scope.mode, 'RISK_EVIDENCE_MISSING', 'Risk checks are not scoped to this account');
  fresh(controls.checkedAt, now, 'risk checks');
  requireThat(['singleWriterVerified','coherentSnapshotVerified','settlementVerified','pdtVerified','pacingVerified'].every(k => controls[k] === true), 'RISK_EVIDENCE_MISSING', 'Required risk checks are incomplete');
  const {qty,price,notional} = orderNumbers(intent.payload.order);
  requireThat(notional <= number(controls.turnoverRemaining, 'remaining turnover'), 'TURNOVER_LIMIT', 'Order exceeds released turnover allowance');
  const order = intent.payload.order;
  const metadata = assetMetadata(policy, order.symbol);
  requireThat(snapshot.asset?.symbol === order.symbol && snapshot.asset.status === 'active' && snapshot.asset.tradable === true && (snapshot.asset.class ?? snapshot.asset.asset_class) === 'us_equity', 'ASSET_UNAVAILABLE', 'Asset is not a tradable US equity');
  const quote = snapshot.quote;
  fresh(quote?.t, now, 'quote', true);
  const bid = number(quote.bp, 'bid', {positive:true});
  const ask = number(quote.ap, 'ask', {positive:true});
  requireThat(ask >= bid && (ask-bid)/((ask+bid)/2) <= 0.003, 'WIDE_QUOTE', 'Quote is crossed or too wide');
  requireThat(order.side === 'buy' ? ask <= price : bid >= price, 'PRICE_MOVED', 'Market price is outside the approved limit');
  requireThat(Array.isArray(snapshot.positions) && Array.isArray(snapshot.orders) && Array.isArray(reservations), 'INVALID_DATA', 'Positions and pending orders are required');
  const positions = new Map();
  let gross = 0;
  const sectors = new Map();
  for (const p of snapshot.positions) {
    requireThat(typeof p.symbol === 'string' && !positions.has(p.symbol), 'INVALID_DATA', 'Invalid or duplicate position');
    const positionQty = number(p.qty, 'position quantity');
    const value = number(p.market_value, 'position value');
    const m = assetMetadata(policy,p.symbol);
    positions.set(p.symbol,{qty:positionQty,value});
    gross += value;
    sectors.set(m.sector,(sectors.get(m.sector) ?? 0)+value);
  }
  const pending = pendingExposure(snapshot,reservations,intent.id);
  let reservedCash = 0;
  let pendingName = 0;
  let pendingSell = 0;
  for (const p of pending) {
    if (p.symbol === order.symbol && p.side !== order.side) fail('OPPOSING_ORDER', 'An opposing order is already pending');
    if (p.side === 'buy') {
      const m = assetMetadata(policy,p.symbol);
      reservedCash += p.cash;
      gross += p.cash;
      sectors.set(m.sector,(sectors.get(m.sector) ?? 0)+p.cash);
      if (p.symbol === order.symbol) pendingName += p.cash;
    } else if (p.symbol === order.symbol) pendingSell += p.qty;
  }
  const holding = positions.get(order.symbol) ?? {qty:0,value:0};
  if (order.side === 'buy') {
    const cashBuffer = Math.max(5,equity*0.005);
    requireThat(notional <= cash-reservedCash-cashBuffer, 'INSUFFICIENT_CASH', 'Insufficient unreserved cash; margin buying power is not used');
    requireThat(gross+notional <= equity*0.8, 'GROSS_LIMIT', 'Gross exposure would exceed 80%');
    requireThat(holding.value+pendingName+notional <= equity*0.05, 'NAME_LIMIT', 'Name exposure would exceed 5%');
    requireThat((sectors.get(metadata.sector) ?? 0)+notional <= equity*0.25, 'SECTOR_LIMIT', 'Sector exposure would exceed 25%');
  } else {
    requireThat(qty <= holding.qty-pendingSell, 'SHORT_DISABLED', 'Sell exceeds unreserved shares');
  }
  return {reservedCash:order.side === 'buy' ? notional : 0, remainingQty:qty};
}

function outcome(order,intent,clientOrderId) {
  const approved = intent.payload.order;
  const {qty,price} = orderNumbers(approved);
  requireThat(order?.client_order_id === clientOrderId && typeof order.id === 'string' && order.id && order.symbol === approved.symbol && order.side === approved.side && order.type === 'limit' && order.time_in_force === 'day' && order.extended_hours === false, 'BROKER_MISMATCH', 'Broker returned a different order');
  requireThat(number(order.qty,'broker quantity',{positive:true}) === qty && number(order.limit_price,'broker limit',{positive:true}) === price, 'BROKER_MISMATCH', 'Broker changed the approved envelope');
  const filled = number(order.filled_qty,'filled quantity');
  requireThat(filled <= qty, 'BROKER_MISMATCH', 'Broker fills exceed approved quantity');
  requireThat(ACTIVE.has(order.status) || TERMINAL.has(order.status), 'UNRESOLVED_ORDER', 'Unknown broker order status');
  if (filled > 0) {
    const average = number(order.filled_avg_price,'average fill price',{positive:true});
    requireThat(approved.side === 'buy' ? average <= price : average >= price, 'BROKER_MISMATCH', 'Fill exceeded the approved limit');
  }
  if (order.status === 'filled') requireThat(filled === qty, 'BROKER_MISMATCH', 'Filled order has remaining quantity');
  const terminal = TERMINAL.has(order.status);
  const state = terminal ? order.status.toUpperCase() : filled > 0 ? 'PARTIALLY_FILLED' : 'ACKNOWLEDGED';
  return {state, brokerOrderId:order.id, brokerStatus:order.status, filledQty:filled,
    remainingQty:terminal ? 0 : qty-filled,
    reservedCash:terminal || approved.side !== 'buy' ? 0 : Math.ceil((qty-filled)*price*100)/100};
}

export function createExecutionEngine({store,broker,scope,policy,now = Date.now}) {
  function scopeCheck() {
    requireThat(scope?.mode === 'paper' && broker.mode === 'paper', 'LIVE_DISABLED', 'Live execution is not implemented');
    requireThat(broker.accountId === scope.accountId && typeof scope.accountId === 'string' && scope.accountId, 'WRONG_ACCOUNT', 'Broker is not bound to the intended account');
  }
  async function unknown(intent, clientOrderId, reason) {
    const {qty,notional} = orderNumbers(intent.payload.order);
    return store.finishIntent(intent.id,{state:'UNKNOWN',clientOrderId,reason,
      remainingQty:qty,reservedCash:intent.payload.order.side === 'buy' ? notional : 0,updatedAt:new Date(now()).toISOString()});
  }
  return {
    async execute(id) {
      scopeCheck();
      const intent = await store.getIntent(id);
      requireThat(intent, 'NOT_FOUND', 'Intent not found');
      requireThat(intent.accountId === scope.accountId && intent.mode === scope.mode, 'WRONG_ACCOUNT', 'Intent account does not match');
      if (intent.state !== 'APPROVED') return intent;
      await validateApproval(intent,scope,now());
      const clientOrderId = await clientOrderIdFor(intent);
      const {notional,qty} = orderNumbers(intent.payload.order);
      const claimed = await store.claimIntent(id,{expectedHash:intent.payloadHash,clientOrderId,
        reservedCash:intent.payload.order.side === 'buy' ? notional : 0,
        remainingQty:qty,claimedAt:new Date(now()).toISOString()});
      if (!claimed) return store.getIntent(id);
      let snapshot;
      try {
        snapshot = await broker.snapshot(intent.payload.order.symbol);
        const reservations = await store.listReservations(scope.accountId,scope.mode);
        await validateApproval(intent,scope,now());
        validatePaperOrder({intent,snapshot,reservations,scope,policy,now:now()});
      } catch (error) {
        return store.finishIntent(id,{state:'REJECTED',reservedCash:0,remainingQty:0,
          reason:error instanceof ExecutionError ? error.code : 'SNAPSHOT_UNAVAILABLE',updatedAt:new Date(now()).toISOString()});
      }
      const o = intent.payload.order;
      try {
        const response = await broker.submitLimitOrder({symbol:o.symbol,side:o.side,qty:o.qty,
          limit_price:o.limitPrice,type:'limit',time_in_force:'day',extended_hours:false,client_order_id:clientOrderId});
        const patch = outcome(response,intent,clientOrderId);
        return await store.finishIntent(id,{...patch,updatedAt:new Date(now()).toISOString()});
      } catch (error) {
        if (error.outcome === 'REJECTED' || error.outcome === 'NOT_SUBMITTED') {
          return store.finishIntent(id,{state:'REJECTED',reservedCash:0,remainingQty:0,reason:'BROKER_REJECTED',updatedAt:new Date(now()).toISOString()});
        }
        return unknown(intent,clientOrderId,error instanceof ExecutionError ? error.code : 'SUBMISSION_UNCERTAIN');
      }
    },
    async reconcile(id) {
      scopeCheck();
      const intent = await store.getIntent(id);
      requireThat(intent && intent.accountId === scope.accountId && intent.mode === scope.mode, 'WRONG_ACCOUNT', 'Intent account does not match');
      requireThat(await hashIntentPayload(intent) === intent.payloadHash, 'HASH_MISMATCH', 'Intent changed');
      if (!RESERVING.has(intent.state)) return intent;
      const expectedId = await clientOrderIdFor(intent);
      requireThat(intent.clientOrderId === expectedId, 'BROKER_MISMATCH', 'Stored client order ID changed');
      try {
        const order = await broker.getOrderByClientId(expectedId);
        if (!order) return unknown(intent,expectedId,'ORDER_NOT_FOUND_REQUIRES_RECONCILIATION');
        return await store.finishIntent(id,{...outcome(order,intent,expectedId),updatedAt:new Date(now()).toISOString()});
      } catch (error) {
        return unknown(intent,expectedId,error instanceof ExecutionError ? error.code : 'RECONCILIATION_UNAVAILABLE');
      }
    },
  };
}
