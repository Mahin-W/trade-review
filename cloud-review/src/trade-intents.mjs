import { ReviewError } from './errors.mjs';
import { watchlistEntry } from './pair-watchlist.mjs';
import { createContextProofStore, validateContextEvidence, LIVE_REVIEW_MILLISECONDS } from './context-proof.mjs';

/**
 * Durable reviewed-intent journal only: no network, broker, environment switch,
 * or dispatch capability. A live row/approval/claim is not live activation.
 *
 * The trusted server binds owner, accountId, mode and policyVersion at creation
 * of this store. The maker can supply only the strict review payload. Human
 * routes must authenticate the owner session and enforce CSRF before passing
 * reviewerId to decideExplicit; a model/machine endpoint must never expose it.
 * Source validation checks syntax only. It does not verify evidence or markets.
 * New approvals and claims require this store's current policyVersion. Older
 * versions remain visible and may be declined or reconciled; their active
 * reservations still block the entire account regardless of policy version.
 * Claims journal a reservation before any future independently gated execution;
 * fresh risk evidence and manual cutover remain outside this storage module.
 */
export const TRADE_INTENT_LIMITS = Object.freeze({
  rationaleCharacters: 4000, riskCharacters: 2000, sources: 12,
  sourceTitleCharacters: 160, sourceUrlCharacters: 2048, payloadBytes: 60000,
  reviewMilliseconds: LIVE_REVIEW_MILLISECONDS, paperReviewMilliseconds: 900000, claimMilliseconds: 300000, pairLeg2ClaimMilliseconds: 600000, listLimit: 100,
  maximumQuantity: 999999999, maximumNotional: 1e12
});
const ACTIVE = ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'];
const TERMINAL = ['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'];
const encoder = new TextEncoder();
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const bad = message => { throw new ReviewError(400, message); };

function shape(value, required, optional = []) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      required.some(key => !own(value, key)) ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || ![...required, ...optional].includes(key))) {
    bad('Trade intent fields do not match the accepted schema.');
  }
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !own(descriptor, 'value')) bad('Trade intent fields must be literal values.');
  }
}

function text(value, max, label, multiline = false) {
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (typeof value !== 'string' || !value.trim() || value.length > max || controls.test(value)) bad(`${label} is missing or invalid.`);
  return value;
}

function clock(now) {
  if (!Number.isSafeInteger(now) || now < 0 || now > Date.parse('9999-12-31T23:44:59.999Z')) {
    throw new ReviewError(503, 'The trade review clock is unavailable.');
  }
  return new Date(now).toISOString();
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(Date.parse(value)).toISOString() !== value) bad('A real ISO UTC timestamp is required.');
  return value;
}

// Normalize maker-supplied publication claims only. Existing stored payloads and
// their hashes are never rewritten; canonical legacy inputs retain their hash.
export function normalizeSourceTimestamp(value) {
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) bad('A real RFC3339 publication timestamp is required.');
  const date = Date.parse(match[1] + 'T00:00:00.000Z');
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== match[1]) bad('A real RFC3339 publication timestamp is required.');
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) bad('A real RFC3339 publication timestamp is required.');
  const normalized = new Date(parsed).toISOString();
  if (!/^\d{4}-/.test(normalized)) bad('Publication timestamp is outside supported bounds.');
  return normalized;
}

function sourceURL(value) {
  text(value, TRADE_INTENT_LIMITS.sourceUrlCharacters, 'Source URL');
  let url;
  try { url = new URL(value); } catch { bad('Source URL must be public HTTPS.'); }
  const host = url.hostname.toLowerCase();
  if (value !== value.trim() || !value.startsWith('https://') || url.protocol !== 'https:' ||
      url.username || url.password || url.port || host.endsWith('.') || !host.includes('.') ||
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':') || host.includes('[') ||
      /(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(host)) bad('Source URL must be public HTTPS without credentials or a custom port.');
  return value;
}

const SHARE_SCALE = 1000000000n;
function decimalUnits(value, places) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) bad('A nonnegative decimal string is required.');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > places || whole.length > 12) bad('Decimal precision exceeds supported bounds.');
  return BigInt(whole) * 10n ** BigInt(places) + BigInt((fraction + '0'.repeat(places)).slice(0, places));
}
function quantityString(units) {
  const whole = units / SHARE_SCALE, fraction = String(units % SHARE_SCALE).padStart(9, '0').replace(/0+$/, '');
  return `${whole}${fraction ? `.${fraction}` : ''}`;
}
function numberDecimal(value) {
  if (!Number.isFinite(value) || value < 0) bad('Invalid observed quantity.');
  const [coefficient, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = whole + fraction, point = whole.length + Number(exponent);
  return point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
}
function journalQuantity(units) {
  const number = Number(quantityString(units));
  if (decimalUnits(numberDecimal(number), 9) !== units) bad('Quantity exceeds exact journal precision.');
  return number;
}

// 'ioc' (immediate-or-cancel) exists ONLY as the first leg of a pair; validatePayload refuses it on any other card.
const RESTING_TIF=['day','gtc','ioc'];
/** The four sides a card may carry. `short` sells shares the account does not
 * own and `cover` buys them back. Alpaca knows only buy and sell, so each maps
 * to one of those at dispatch; everything that moves CASH or bounds a FILL
 * PRICE follows that direction, while everything about OPENING exposure asks
 * the specific side. Keeping the two questions separate is the whole design:
 * a cover pays like a buy but opens nothing, and a short receives like a sell
 * but opens a position with no loss ceiling. */
export const ORDER_SIDES=Object.freeze(['buy','sell','short','cover']);
export const buysShares=side=>side==='buy'||side==='cover';
export const brokerSide=side=>buysShares(side)?'buy':'sell';
export const isShortSide=side=>side==='short'||side==='cover';
/** A GTC limit order the broker holds across sessions until it fills or this
 * app cancels it at the owner's approved expiry. Nothing else distinguishes it
 * from a same-session card: the same hashed envelope, review and approval. */
/** The order of an ORDER card. Protect cards and pair parents carry no `order`
 * key by design; anything that needs one must fail loudly rather than read
 * `undefined` or treat a two-legged parent as a single order. */
export function orderOf(payload){
  if(isPairCard(payload))bad('A pair card is not a single order; act on its derived child orders.');
  if(isProtectCard(payload))bad('A protect card carries no order.');
  if(payload==null||typeof payload!=='object'||payload.order==null)bad('This card carries no order.');
  return payload.order;
}
export const isRestingOrder=payload=>!isPairCard(payload)&&payload?.order?.timeInForce==='gtc';
// Ten days is the ceiling on how long an approval may outlive its reasoning.
export const RESTING_MAX_DAYS=10;
// Matches the journal's own pool trigger. Bounded so one read always sees every
// open resting order; the money is bounded separately by the risk allowance.
export const RESTING_POOL_LIMIT=5;
/** Exact UTC millisecond instant, normalized so the hashed proposal, the value
 * shown for review and the value the owner approves are byte-identical. */
export function normalizeRestUntil(value) {
  text(value, 40, 'Resting expiry');
  const at = Date.parse(value);
  if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) ||
      at <= 0 || at > Date.parse('9999-12-31T00:00:00.000Z')) bad('A UTC resting expiry instant is required.');
  return new Date(at).toISOString();
}
/** The owner's edited expiry, checked against the same bounds the journal
 * trigger enforces, so a rejected edit fails before any approval is written. */
export function approvedRestUntil(payload, value, approvedAt) {
  const proposed = isRestingOrder(payload) ? payload.restUntil : undefined;
  if (proposed === undefined) { if (value !== undefined) bad('A same-session order cannot carry a resting expiry.'); return null; }
  const at = normalizeRestUntil(value === undefined ? proposed : value), approved = Date.parse(timestamp(approvedAt));
  if (Date.parse(at) <= approved) bad('A resting expiry must be later than its approval.');
  if (Date.parse(at) - approved > RESTING_MAX_DAYS * 86400000) bad(`A resting expiry cannot exceed ${RESTING_MAX_DAYS} days after approval.`);
  return at;
}

/** Exact cent-rounded cash and share remainders; no binary subtraction/sizing. */
export function tradeOrderAmounts(order, filledQty = '0') {
  shape(order, ['symbol', 'side', 'qty', 'limitPrice', 'timeInForce']);
  if (typeof order.symbol !== 'string' || !/^[A-Z][A-Z0-9.\-]{0,14}$/.test(order.symbol) ||
      !ORDER_SIDES.includes(order.side) || !RESTING_TIF.includes(order.timeInForce)) bad('Only valid equity DAY or GTC limit orders are supported.');
  const quantity = decimalUnits(order.qty, 9);
  if (quantity <= 0n || quantity > BigInt(TRADE_INTENT_LIMITS.maximumQuantity) * SHARE_SCALE) bad('Quantity is outside supported bounds.');
  const priceUnits = decimalUnits(order.limitPrice, 4);
  if (priceUnits <= 0n || (priceUnits >= 10000n && (order.limitPrice.split('.')[1]?.length ?? 0) > 2)) bad('A supported decimal limit price is required.');
  const filled = decimalUnits(typeof filledQty === 'number' ? numberDecimal(filledQty) : filledQty, 9);
  if (filled > quantity) bad('Filled quantity exceeds the reviewed quantity.');
  const divisor = SHARE_SCALE * 100n;
  const cash = units => Number((units * priceUnits + divisor - 1n) / divisor) / 100;
  const notional = cash(quantity);
  if (notional > TRADE_INTENT_LIMITS.maximumNotional) bad('Order notional is outside supported bounds.');
  return { qty: journalQuantity(quantity), price: Number(order.limitPrice), notional,
    filledQty: journalQuantity(filled), remainingQty: journalQuantity(quantity - filled),
    reservedCash: buysShares(order.side) ? cash(quantity - filled) : 0 };
}

/** Ceiling in integer cents, including provider average prices up to 18 decimals. */
export function filledNotionalCents(order, filledQty, averagePrice) {
  const amount=tradeOrderAmounts(order,filledQty),qty=decimalUnits(filledQty,9);
  if(qty===0n){if(averagePrice!=null&&decimalUnits(averagePrice,18)!==0n)bad('Zero fill cannot carry an execution price.');return '0';}
  const average=decimalUnits(averagePrice,18),limit=decimalUnits(order.limitPrice,18);
  if(average<=0n||(buysShares(order.side)?average>limit:average<limit))bad('Fill price is outside the reviewed limit.');
  const divisor=10n**25n, cents=(qty*average+divisor-1n)/divisor;
  if(cents>BigInt(Number.MAX_SAFE_INTEGER))bad('Execution notional exceeds journal bounds.');
  return String(cents);
}

export function meetsMinimumBuy(order) {
  tradeOrderAmounts(order);
  return decimalUnits(order.qty,9)*decimalUnits(order.limitPrice,4)>=SHARE_SCALE*10000n;
}

/** New buy consent includes an exact regular-session GTC stop. Legacy rows
 * remain hash-compatible; callers apply required=true only before new dispatch. */
// 2% of the reviewed limit. Chosen as the loosest value that still rejects a
// stop inside a liquid name's normal daily range.
export const MIN_STOP_DISTANCE_BASIS_POINTS=200;
// A take-profit closer than this to the entry is not a target, it is a round
// trip waiting to happen on ordinary noise: the exit pair would fill almost at
// once and give the spread back on both sides. One percent is the floor, not a
// recommendation; the distance that suits the name is the model's judgement.
export const MIN_TAKE_PROFIT_BASIS_POINTS=100;
export function validateProtectivePlan(payload,{required=true}={}) {
  const order=orderOf(payload);tradeOrderAmounts(order);
  const plan=payload.protection;
  if(order.side==='sell'||order.side==='cover'){if(plan!==undefined)bad(`A ${order.side} cannot attach a new protective stop.`);return null;}
  // A short's stop is a BUY stop above the entry, and it is never optional:
  // the owner's unhedged choice covers longs, whose worst case is zero, and
  // not a short, whose worst case has no floor. required is ignored here.
  if(order.side==='short')return validateShortStop(order,plan);
  if(plan===undefined){if(required)bad('A buy requires an exact reviewed protective stop.');return null;}
  shape(plan,['type','stopPrice','timeInForce','extendedHours'],['takeProfitPrice']);
  if(plan.type!=='stop'||plan.timeInForce!=='gtc'||plan.extendedHours!==false)bad('Only a regular-session GTC stop-market is supported.');
  if(!/^[1-9]\d{0,8}$/.test(order.qty))bad('Protected new buys require whole shares.');
  const price=decimalUnits(plan.stopPrice,4),limit=decimalUnits(order.limitPrice,4);
  if(price<=0n||price>=limit||(price>=10000n&&(plan.stopPrice.split('.')[1]?.length??0)>2))bad('The exact stop must have supported precision and be below the buy limit.');
  // A stop closer than this to the entry sits inside ordinary intraday noise
  // and simply guarantees selling the first dip: four positions were stopped
  // out within 24 hours each, one after 1.4 hours on a 1.2% stop. This is a
  // floor, not a target; sizing from the name's own volatility is the model's
  // job and lives in the scheduled-task prompts.
  if(limit-price<(limit*BigInt(MIN_STOP_DISTANCE_BASIS_POINTS))/10000n)bad(`The exact stop must sit at least ${MIN_STOP_DISTANCE_BASIS_POINTS/100}% below the buy limit.`);
  // The optional half. Its presence turns the exit into a one-cancels-other
  // pair at the broker; its absence leaves exactly the stop that was always
  // there. The stop is never the optional half.
  if(!own(plan,'takeProfitPrice'))return {type:'stop',stopPrice:plan.stopPrice,timeInForce:'gtc',extendedHours:false};
  const target=decimalUnits(plan.takeProfitPrice,4);
  if(target<=limit||(target>=10000n&&(plan.takeProfitPrice.split('.')[1]?.length??0)>2))bad('The exact take-profit must have supported precision and be above the buy limit.');
  if(target-limit<(limit*BigInt(MIN_TAKE_PROFIT_BASIS_POINTS))/10000n)bad(`The exact take-profit must sit at least ${MIN_TAKE_PROFIT_BASIS_POINTS/100}% above the buy limit.`);
  return {type:'stop',stopPrice:plan.stopPrice,timeInForce:'gtc',extendedHours:false,takeProfitPrice:plan.takeProfitPrice};
}

function validateShortStop(order,plan){
  if(plan===undefined)bad('A short requires an exact reviewed buy-stop above its entry.');
  shape(plan,['type','stopPrice','timeInForce','extendedHours']);
  if(plan.type!=='stop'||plan.timeInForce!=='gtc'||plan.extendedHours!==false)bad('Only a regular-session GTC stop-market is supported.');
  const price=decimalUnits(plan.stopPrice,4),limit=decimalUnits(order.limitPrice,4);
  if(price<=limit||(price>=10000n&&(plan.stopPrice.split('.')[1]?.length??0)>2))bad('The exact buy-stop must have supported precision and be above the short limit.');
  // The same 2% floor a long's stop keeps below its entry, mirrored above: a
  // tighter stop sits inside ordinary noise and simply buys back the first pop.
  if(price-limit<(limit*BigInt(MIN_STOP_DISTANCE_BASIS_POINTS))/10000n)bad(`The exact buy-stop must sit at least ${MIN_STOP_DISTANCE_BASIS_POINTS/100}% above the short limit.`);
  return {type:'stop',stopPrice:plan.stopPrice,timeInForce:'gtc',extendedHours:false};
}

/** A card that places a reviewed protective stop on shares the account ALREADY
 * HOLDS. It buys nothing, reserves no cash and carries no entry order: the
 * shares exist before the card does, so what authorizes the stop is the
 * broker's own position, not a fill this journal recorded.
 *
 * Protection used to arrive only attached to a purchase, which left every
 * holding whose reviewed range had been retired -- and every share acquired
 * outside this app -- permanently unprotectable. AMZN, MRK and KO sat that way.
 *
 * The absent `order` key is deliberate, not an omission. A protect card must
 * never reach the cash-dispatch path, and leaving out the one field every
 * consumer there reads makes that a loud failure rather than a quiet trade
 * nobody approved. */
export const isProtectCard=payload=>payload!=null&&typeof payload==='object'&&own(payload,'protect');
/** The single symbol a card concerns, whichever kind of card it is. */
export const intentSymbol=payload=>{
  // A pair parent has two symbols and no `order` key: like any other order-less
  // payload it has no single symbol. Use pairSymbols for its two.
  if(isPairCard(payload))return undefined;
  return isProtectCard(payload)?payload.protect.symbol:payload?.order?.symbol;
};
// The market sits BETWEEN a stop and its take-profit, so an exit pair on a
// holding must span at least both one-sided minimums; narrower and ordinary
// noise fills one end immediately.
export const MIN_PROTECT_BAND_BASIS_POINTS=MIN_STOP_DISTANCE_BASIS_POINTS+MIN_TAKE_PROFIT_BASIS_POINTS;
export function validateProtectHolding(payload) {
  const plan=payload?.protect;
  shape(plan,['symbol','qty','stopPrice','timeInForce','extendedHours'],['takeProfitPrice']);
  if(typeof plan.symbol!=='string'||!/^[A-Z][A-Z0-9.\-]{0,14}$/.test(plan.symbol))bad('A valid equity symbol is required to protect a holding.');
  if(plan.timeInForce!=='gtc'||plan.extendedHours!==false)bad('Only a regular-session GTC stop-market is supported.');
  // Whole shares only, exactly as a protected new buy requires: the protective
  // journal counts ranges in integers and a fractional stop cannot be covered.
  if(typeof plan.qty!=='string'||!/^[1-9]\d{0,8}$/.test(plan.qty))bad('Protecting a holding requires whole shares.');
  const stop=decimalUnits(plan.stopPrice,4);
  if(stop<=0n||(stop>=10000n&&(plan.stopPrice.split('.')[1]?.length??0)>2))bad('The exact stop must have supported precision and be above zero.');
  const base={symbol:plan.symbol,qty:plan.qty,stopPrice:plan.stopPrice,timeInForce:'gtc',extendedHours:false};
  if(!own(plan,'takeProfitPrice'))return base;
  const target=decimalUnits(plan.takeProfitPrice,4);
  if(target<=stop||(target>=10000n&&(plan.takeProfitPrice.split('.')[1]?.length??0)>2))bad('The exact take-profit must have supported precision and be above the stop.');
  if(target-stop<(stop*BigInt(MIN_PROTECT_BAND_BASIS_POINTS))/10000n)bad(`A protective exit pair must span at least ${MIN_PROTECT_BAND_BASIS_POINTS/100}% between its stop and its take-profit.`);
  return {...base,takeProfitPrice:plan.takeProfitPrice};
}

function assertShortSideRules(order, hasProtection, allowIoc = false) {
  if (isShortSide(order.side)) {
    if (order.timeInForce !== 'day' && !(allowIoc && order.timeInForce === 'ioc')) bad(`A ${order.side} must be a same-session DAY order.`);
    if (!/^[1-9]\d{0,8}$/.test(order.qty)) bad(`A ${order.side} requires whole shares.`);
    if (order.side === 'short' && !hasProtection) bad('A short requires an exact reviewed buy-stop above its entry.');
  }
}

// ---- PAIR cards: one approval, two legs ---------------------------------
// pair-watchlist.mjs imports only allowed-assets.mjs, so this static import is cycle-free.
/** A parent card holding both legs of a pair trade. Like a protect card it has
 * no `order` key, so nothing can dispatch it as a single order; after approval
 * derivePairChildPayloads makes two ordinary order payloads. */
export const isPairCard=payload=>payload!=null&&typeof payload==='object'&&own(payload,'pair');
export const PAIR_ENTRY_Z=1.8, PAIR_MAX_Z=20;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalizeSignal(signal){
  shape(signal,['z','asOf']);
  if(typeof signal.z!=='string'||!/^-?(?:0|[1-9]\d{0,2})(?:\.\d{1,4})?$/.test(signal.z)||/^-0(?:\.0+)?$/.test(signal.z))bad('The signal z-score must be a decimal string with at most 4 decimal places.');
  const units=decimalUnits(signal.z.replace('-',''),4);
  if(units>BigInt(PAIR_MAX_Z)*10000n)bad(`The signal z-score magnitude cannot exceed ${PAIR_MAX_Z}.`);
  return {z:signal.z,asOf:timestamp(signal.asOf),units:signal.z.startsWith('-')?-units:units};
}

function validatePairLegOrder(leg,{side,protected:needsStop,timeInForce}){
  shape(leg,['order'],['protection']);
  const order=leg.order;
  tradeOrderAmounts(order);
  if(order.side!==side)bad(`This pair leg must be a ${side} order.`);
  if(needsStop!==own(leg,'protection'))bad(needsStop?'A short pair leg requires an exact reviewed buy-stop above its entry.':`A pair ${side} leg cannot carry a protective stop.`);
  assertShortSideRules(order,own(leg,'protection'),timeInForce==='ioc');
  if(order.timeInForce!==timeInForce)bad(timeInForce==='ioc'?'Pair leg 1 must be an immediate-or-cancel (ioc) order: it fills now or is cancelled.':'Pair leg 2 must be a same-session DAY order.');
  const protection=needsStop?validateProtectivePlan(leg,{required:true}):null;
  return {order:{symbol:order.symbol,side:order.side,qty:order.qty,limitPrice:order.limitPrice,timeInForce:order.timeInForce},
    ...(protection?{protection}:{})};
}

/** [a, b] (the two leg symbols, leg order) of a pair parent; [] for anything else. */
export const pairSymbols=payload=>{
  if(!isPairCard(payload)||!Array.isArray(payload.pair?.legs))return [];
  const symbols=payload.pair.legs.map(leg=>leg?.order?.symbol);
  return symbols.length===2&&symbols.every(symbol=>typeof symbol==='string')?symbols:[];
};

/** `stored` re-validates a row that was already accepted at creation: STRUCTURAL
 * checks only (shape, sides, whole-share short, stop rule, two different symbols,
 * z format and bound). POLICY checks (current watchlist membership and legs,
 * entry threshold and orientation) depend on mutable configuration and run only
 * at creation, so a later watchlist or threshold change cannot fail an old row. */
function validatePair(pair,{stored=false}={}){
  shape(pair,['kind','watchlistId','legs'],['signal']);
  if(pair.kind!=='entry'&&pair.kind!=='exit')bad("A pair card kind must be 'entry' or 'exit'.");
  if(typeof pair.watchlistId!=='string')bad('A pair watchlist id is required.');
  const entry=stored?null:watchlistEntry(pair.watchlistId);
  if(!stored&&!entry)bad(`Pair ${pair.watchlistId} is not on the pair watchlist.`);
  const entering=pair.kind==='entry';
  if(entering&&!own(pair,'signal'))bad('A pair entry requires a signal.');
  const signal=own(pair,'signal')?normalizeSignal(pair.signal):null;
  if(!Array.isArray(pair.legs)||pair.legs.length!==2)bad('A pair card requires exactly two legs.');
  const [l1,l2]=Array.from(pair.legs);
  const leg1=validatePairLegOrder(l1,{side:entering?'short':'cover',protected:entering,timeInForce:'ioc'});
  const leg2=validatePairLegOrder(l2,{side:entering?'buy':'sell',protected:false,timeInForce:'day'});
  const s1=leg1.order.symbol,s2=leg2.order.symbol;
  if(s1===s2)bad('The two pair legs must be different symbols.');
  if(!stored&&!((s1===entry.a&&s2===entry.b)||(s1===entry.b&&s2===entry.a)))bad(`Pair legs must be exactly ${entry.a} and ${entry.b}.`);
  if(entering&&!stored){
    const abs=signal.units<0n?-signal.units:signal.units;
    if(abs<BigInt(Math.round(PAIR_ENTRY_Z*10000)))bad(`A pair entry needs |z| of at least ${PAIR_ENTRY_Z}; this signal is ${signal.z}.`);
    const shortSymbol=signal.units>0n?entry.a:entry.b;
    if(s1!==shortSymbol)bad(`With z ${signal.z} a pair entry must short ${shortSymbol} and buy ${signal.units>0n?entry.b:entry.a}, not the reverse.`);
  }
  return {kind:pair.kind,watchlistId:pair.watchlistId,...(signal?{signal:{z:signal.z,asOf:signal.asOf}}:{}),legs:[leg1,leg2]};
}

function validatePairLeg(value){
  shape(value,['pairId','leg','parentHash']);
  if(typeof value.pairId!=='string'||!UUID.test(value.pairId))bad('A pair leg needs a UUID pair id.');
  if(value.leg!==1&&value.leg!==2)bad('A pair leg number must be 1 or 2.');
  if(typeof value.parentHash!=='string'||!/^[a-f0-9]{64}$/.test(value.parentHash))bad('A pair leg needs the 64-character parent hash.');
  return {pairId:value.pairId,leg:value.leg,parentHash:value.parentHash};
}

/** The two legs of a pair parent, normalized: [leg1, leg2]. */
export function pairLegs(payload){
  if(!isPairCard(payload))bad('This card is not a pair card.');
  return validatePair(payload.pair,{stored:true}).legs;
}

/** Two ordinary order payloads from an approved parent. Each is run through
 * the normal validator, so a child can never be looser than a normal card. */
export function derivePairChildPayloads(parentPayload,{parentHash,pairId}={}){
  if(!isPairCard(parentPayload))bad('Only a pair card has child orders.');
  const parent=validatePayload(parentPayload).value;
  return parent.pair.legs.map((leg,index)=>validatePayload({
    order:{...leg.order},
    ...(leg.protection?{protection:{...leg.protection}}:{}),
    rationale:parent.rationale,risk:parent.risk,sources:parent.sources.map(source=>({...source})),
    pairLeg:{pairId,leg:index+1,parentHash}
  },{allowPairLeg:true}).value);
}

/** Options are INTERNAL and explicit; the public normalizeTradePayload passes none.
 *  stored: re-validating an already-accepted row (structural checks only, see validatePair).
 *  allowPairLeg: only derivePairChildPayloads and the stored-row path may carry pairLeg. */
export function validatePayload(input, { stored = false, allowPairLeg = false } = {}) {
  // Which kind of card this is decided ONCE, here, by the presence of the
  // `protect` key, and `shape` then forbids every field the other kind uses:
  // a protect card cannot smuggle in an order, a protection plan or a resting
  // expiry, and an order card cannot smuggle in a protect block.
  const protecting = input != null && Object.getPrototypeOf(input) === Object.prototype && own(input, 'protect');
  // A pair parent is a third kind: `pair` replaces `order`, and no protection,
  // restUntil or pairLeg may ride on it.
  const pairing = input != null && Object.getPrototypeOf(input) === Object.prototype && own(input, 'pair');
  if (protecting) shape(input, ['protect', 'rationale', 'risk', 'sources']);
  else if (pairing) shape(input, ['pair', 'rationale', 'risk', 'sources']);
  else shape(input, ['order', 'rationale', 'risk', 'sources'], allowPairLeg ? ['protection', 'restUntil', 'pairLeg'] : ['protection', 'restUntil']);
  const order = protecting || pairing ? null : input.order;
  const resting = !protecting && !pairing && order.timeInForce === 'gtc';
  if (protecting) validateProtectHolding(input);
  else if (pairing) validatePair(input.pair, { stored });
  else {
    tradeOrderAmounts(order);
    // Short-side cards are same-session and whole-share only. Alpaca does not
    // short fractions, and a resting short would open an uncapped position on
    // some later day with no fresh quote, borrow or margin check at all.
    // Immediate-or-cancel is a pair-leg-1 instrument only: a plain card, a pair leg 2 and an
    // unauthenticated route can never carry it, so every ordinary card keeps its exact old rules.
    const ioc = order.timeInForce === 'ioc';
    if (ioc && !(allowPairLeg && own(input, 'pairLeg') && input.pairLeg?.leg === 1)) bad('An immediate-or-cancel order exists only as pair leg 1.');
    assertShortSideRules(order, own(input, 'protection'), ioc);
    if (resting !== own(input, 'restUntil')) bad(resting ? 'A GTC order requires a proposed resting expiry.' : 'A same-session order cannot carry a resting expiry.');
  }
  if (!Array.isArray(input.sources) || input.sources.length < 1 || input.sources.length > TRADE_INTENT_LIMITS.sources) bad('One to twelve sources are required.');
  const sources = Array.from(input.sources, source => {
    shape(source, ['title', 'url'], ['publishedAt']);
    return { title: text(source.title, TRADE_INTENT_LIMITS.sourceTitleCharacters, 'Source title'), url: sourceURL(source.url),
      ...(own(source, 'publishedAt') ? { publishedAt: normalizeSourceTimestamp(source.publishedAt) } : {}) };
  });
  const value = { ...(protecting ? { protect: validateProtectHolding(input) } : pairing ? { pair: validatePair(input.pair, { stored }) }
      : { order: { symbol: order.symbol, side: order.side, qty: order.qty, limitPrice: order.limitPrice, timeInForce: order.timeInForce } }),
    ...(resting ? { restUntil: normalizeRestUntil(input.restUntil) } : {}),
    rationale: text(input.rationale, TRADE_INTENT_LIMITS.rationaleCharacters, 'Rationale', true),
    risk: text(input.risk, TRADE_INTENT_LIMITS.riskCharacters, 'Risk', true), sources,
    ...(!pairing && own(input,'protection')?{protection:validateProtectivePlan(input)}:{}),
    ...(!pairing && !protecting && own(input,'pairLeg')?{pairLeg:validatePairLeg(input.pairLeg)}:{}) };
  const body = JSON.stringify(value);
  if (encoder.encode(body).length > TRADE_INTENT_LIMITS.payloadBytes) bad('Trade intent payload is too large.');
  return { value, body };
}

export const normalizeTradePayload = input => validatePayload(input).value;
/** For a row read back from storage (integrity-path callers only). */
export const normalizeStoredTradePayload = input => validatePayload(input, { stored: true, allowPairLeg: true }).value;

function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  bad('Unsupported hash value.');
}

export async function hashTradeIntent(intent) {
  const content = canonical({ version: intent.evidence ? 'trade-intent-v2' : 'trade-intent-v1', id: intent.id, owner: intent.owner,
    accountId: intent.accountId, mode: intent.mode, policyVersion: intent.policyVersion,
    payload: intent.payload, createdAt: intent.createdAt, expiresAt: intent.expiresAt,
    ...(intent.evidence ? {evidence:intent.evidence} : {}) });
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(content)));
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

export async function hashTradeProposalPayload(payload, contextReceiptId) {
  const { value } = validatePayload(payload);
  if(contextReceiptId!==undefined&& (typeof contextReceiptId!=='string'||!/^[a-f0-9-]{36}$/.test(contextReceiptId)))bad('A context receipt identifier is required.');
  const body=contextReceiptId===undefined?`trade-proposal-request-v1:${canonical(value)}`:`trade-proposal-request-v2:${canonical({payload:value,contextReceiptId})}`;
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(body)));
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

export async function tradeClientOrderIdFor(intent) {
  return `tri-${(await hashTradeIntent(intent)).slice(0, 40)}`;
}

function present(row) {
  if (!row) return null;
  return { id: row.id, owner: row.owner, accountId: row.account_id, mode: row.mode, policyVersion: row.policy_version,
    payload: JSON.parse(row.payload), evidence: row.evidence ? JSON.parse(row.evidence) : null, payloadHash: row.payload_hash, createdAt: row.created_at, expiresAt: row.expires_at,
    approval: row.approval ? JSON.parse(row.approval) : null, state: row.state, clientOrderId: row.client_order_id,
    reservedCash: row.reserved_cash, remainingQty: row.remaining_qty, filledQty: row.filled_qty,
    resting: row.resting === 1, restUntil: row.rest_until ?? null, filledAt: row.filled_at ?? null,
    dispatchStartedAt: row.dispatch_started_at ?? null, filledAveragePrice: row.filled_average_price ?? null, filledNotionalCents: row.filled_notional_cents ?? null,
    brokerOrderId: row.broker_order_id, brokerStatus: row.broker_status, reason: row.reason, reasonDetail: row.reason_detail ?? null, updatedAt: row.updated_at };
}

function hash(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) bad('An exact reviewed payload hash is required.');
}

export function createTradeIntentStore(db, binding) {
  shape(binding, ['owner', 'accountId', 'mode', 'policyVersion']);
  const { owner, accountId, mode, policyVersion } = binding;
  text(owner, 100, 'Owner'); text(accountId, 128, 'Account'); text(policyVersion, 100, 'Policy version');
  if (!['live', 'paper'].includes(mode)) bad('A live or paper account scope is required.');
  const scope = [owner, accountId, mode];
  const proof = (id,symbol,now) => createContextProofStore(db,binding).get(id,{symbol,now});
  // A pair parent trades two symbols, so its evidence must cover BOTH; a single
  // symbol receipt can never vouch for a pair. Every other card is unchanged.
  const proofFor = async (id,payload,now) => {
    if (!isPairCard(payload)) return proof(id,intentSymbol(payload),now);
    const symbols = pairSymbols(payload);
    if (symbols.length !== 2) bad('A pair card needs both leg symbols.');
    const evidence = await proof(id,symbols[0],now);
    if (!evidence.symbols.includes(symbols[1])) throw new ReviewError(409, 'Fresh account-bound market context is required.');
    return evidence;
  };
  const checkEvidence = (evidence,payload,now) => {
    if (!isPairCard(payload)) return validateContextEvidence(evidence,{symbol:intentSymbol(payload),now});
    const symbols = pairSymbols(payload);
    if (symbols.length !== 2) bad('A pair card needs both leg symbols.');
    for (const symbol of symbols) validateContextEvidence(evidence,{symbol,now});
    return evidence;
  };
  const sourceDates = (value,now) => {if(value.sources.some(source=>source.publishedAt&&Date.parse(source.publishedAt)>now))bad('Source publication time cannot be in the future.');};
  const read = async id => present(await db.prepare('SELECT * FROM trade_intents WHERE owner=? AND account_id=? AND mode=? AND id=?').bind(...scope, id).first());
  const expire = async now => db.prepare("UPDATE trade_intents SET state='EXPIRED',updated_at=? WHERE owner=? AND account_id=? AND mode=? AND state IN ('PENDING','APPROVED') AND (expires_at<=? OR (evidence IS NOT NULL AND json_extract(evidence,'$.validUntil')<=?))").bind(now, ...scope, now,now).run();
  async function integrity(item) {
    if (item && await hashTradeIntent(item) !== item.payloadHash) throw new ReviewError(409, 'Stored reviewed content failed its integrity check.');
    return item;
  }

  return {
    async createPending(payload, { now = Date.now(), contextReceiptId, allowPairLeg = false } = {}) {
      // allowPairLeg is internal orchestration only; no HTTP/MCP route passes it.
      const createdAt = clock(now), { value, body } = validatePayload(payload, { allowPairLeg: allowPairLeg === true });
      sourceDates(value,now);
      const evidence=contextReceiptId===undefined?null:await proofFor(contextReceiptId,value,now);
      const intent = { id: crypto.randomUUID(), owner, accountId, mode, policyVersion, payload: value,
        evidence, createdAt, expiresAt: clock(now + (mode==='live'?TRADE_INTENT_LIMITS.reviewMilliseconds:TRADE_INTENT_LIMITS.paperReviewMilliseconds)) };
      const payloadHash = await hashTradeIntent(intent);
      const row = await db.prepare(`INSERT INTO trade_intents
        (id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,state,updated_at,evidence,resting)
        VALUES(?,?,?,?,?,?,?,?,?,'PENDING',?,?,?) RETURNING *`)
        .bind(intent.id, ...scope, policyVersion, body, payloadHash, createdAt, intent.expiresAt, createdAt,evidence?JSON.stringify(evidence):null,isRestingOrder(value)?1:0).first();
      return present(row);
    },

    async createPendingOnce(payload, options) {
      shape(options, ['requestKey', 'requestHash'], ['now','contextReceiptId']);
      const { requestKey, requestHash, now = Date.now(),contextReceiptId } = options;
      if (mode !== 'live' || typeof requestKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(requestKey)) bad('Invalid live proposal request key.');
      hash(requestHash);
      const createdAt = clock(now), { value, body } = validatePayload(payload);
      if (await hashTradeProposalPayload(value,contextReceiptId) !== requestHash) bad('Proposal request digest does not match its exact content.');
      const receipt = () => db.prepare('SELECT * FROM claude_trade_receipts WHERE owner=? AND account_id=? AND mode=? AND request_key=?')
        .bind(...scope, requestKey).first();
      const replay = async row => {
        if (row.payload_hash !== requestHash) throw new ReviewError(409, 'This request key already belongs to different immutable trade content.');
        const intent = await integrity(await read(row.intent_id));
        if (!intent) throw new ReviewError(503, 'The trade proposal receipt could not be verified.');
        return { intent, created: false };
      };
      await expire(createdAt);
      const existing = await receipt();
      if (existing) return replay(existing);
      sourceDates(value,now);
      const evidence=contextReceiptId===undefined?null:await proofFor(contextReceiptId,value,now);
      const intent = { id: crypto.randomUUID(), owner, accountId, mode, policyVersion, payload: value,
        evidence,createdAt, expiresAt: clock(now + TRADE_INTENT_LIMITS.reviewMilliseconds) };
      const payloadHash = await hashTradeIntent(intent);
      // Conditional insertion and the receipt commit together, or both roll
      // back. A crashed response never leaves a second retry free to create an
      // untracked card. Concurrent batches observe the first durable receipt.
      try { await db.batch([
        db.prepare(`INSERT INTO trade_intents
          (id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,state,updated_at,evidence,resting)
          SELECT ?,?,?,?,?,?,?,?,?,'PENDING',?,?,? WHERE NOT EXISTS
          (SELECT 1 FROM claude_trade_receipts WHERE owner=? AND account_id=? AND mode=? AND request_key=?)`)
          .bind(intent.id, ...scope, policyVersion, body, payloadHash, createdAt, intent.expiresAt, createdAt,evidence?JSON.stringify(evidence):null,isRestingOrder(value)?1:0, ...scope, requestKey),
        db.prepare(`INSERT INTO claude_trade_receipts(owner,account_id,mode,request_key,payload_hash,intent_id)
          SELECT ?,?,?,?,?,id FROM trade_intents WHERE id=? AND owner=? AND account_id=? AND mode=?
          ON CONFLICT(owner,account_id,mode,request_key) DO NOTHING`)
          .bind(...scope, requestKey, requestHash, intent.id, ...scope)
      ]); } catch (error) {
        const message = String(error?.message);
        if (message.includes('live_pending_limit')) throw new ReviewError(429, 'The account already has the maximum number of pending reviews.');
        if (/UNIQUE constraint failed: trade_intents.owner, trade_intents.account_id, trade_intents.mode, trade_intents.policy_version, trade_intents.payload/.test(message)) {
          throw new ReviewError(409, 'Identical content is already awaiting human review under another request.');
        }
        throw error;
      }
      const saved = await receipt();
      if (!saved) throw new ReviewError(503, 'No durable trade proposal receipt was obtained.');
      const result = await replay(saved);
      return { ...result, created: saved.intent_id === intent.id };
    },

    async getIntent(id, { now = Date.now() } = {}) {
      await expire(clock(now));
      return integrity(await read(id));
    },

    async listIntents({ now = Date.now(), limit = 50 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > TRADE_INTENT_LIMITS.listLimit) bad('Invalid inbox limit.');
      await expire(clock(now));
      const rows = await db.prepare('SELECT * FROM trade_intents WHERE owner=? AND account_id=? AND mode=? ORDER BY created_at DESC,id DESC LIMIT ?').bind(...scope, limit).all();
      return Promise.all(rows.results.map(row => integrity(present(row))));
    },

    async decideExplicit(id, input) {
      shape(input, ['payloadHash', 'decision', 'reviewerId'], ['now', 'restUntil']);
      const { payloadHash, decision, reviewerId, now = Date.now() } = input;
      if (reviewerId !== owner) throw new ReviewError(403, 'The authenticated owner must make this decision.');
      hash(payloadHash);
      if (!['approve', 'decline'].includes(decision)) bad('An explicit approve or decline decision is required.');
      const at = clock(now);
      await expire(at);
      const item=await integrity(await read(id));
      if(mode==='live'&&decision==='approve')checkEvidence(item?.evidence,item?.payload,now);
      // Claude's proposed expiry is only a recommendation. What binds the order
      // is the value in this approval record, which the owner may have edited,
      // so a resting card is authorized for exactly the life the owner chose.
      if(decision!=='approve'&&own(input,'restUntil'))bad('A declined card cannot set a resting expiry.');
      const restUntil = decision === 'approve' ? approvedRestUntil(item?.payload, own(input,'restUntil') ? input.restUntil : undefined, at) : null;
      const approval = { decision, payloadHash, reviewerId, approvedAt: at, ...(restUntil ? { restUntil } : {}) };
      const row = await db.prepare(`UPDATE trade_intents SET state=?,approval=?,approved_at=?,updated_at=?,rest_until=?
        WHERE owner=? AND account_id=? AND mode=? AND id=? AND payload_hash=? AND state='PENDING'
        AND created_at<=? AND expires_at>? AND (?='decline' OR policy_version=?) RETURNING *`)
        .bind(decision === 'approve' ? 'APPROVED' : 'DECLINED', JSON.stringify(approval), at, at, restUntil,
          ...scope, id, payloadHash, at, at, decision, policyVersion).first();
      if (!row) throw new ReviewError(409, 'This intent expired, changed, was already reviewed, or uses an inactive policy.');
      return present(row);
    },

    /** Pair orchestration only. Builds, but never runs, the statements that make ONE owner approval of a
     *  pair parent atomic: [lead (the pair_positions write), parent PENDING->APPROVED, child 1, child 2].
     *  Each later statement is conditional on the earlier ones having taken effect, so running them in a
     *  single D1 batch leaves either everything or nothing, and a lost race changes no row. `lead` receives
     *  {guard:{sql,args},pairId,leg1IntentId,leg2IntentId} and returns the statement. */
    async preparePairApproval(id, { payloadHash, reviewerId, now = Date.now(), pairId, lead }) {
      if (reviewerId !== owner) throw new ReviewError(403, 'The authenticated owner must make this decision.');
      hash(payloadHash);
      if (mode !== 'live') bad('Pair approval is live only.');
      if (typeof pairId !== 'string' || !UUID.test(pairId) || typeof lead !== 'function') bad('A pair id and lead statement are required.');
      const at = clock(now);
      await expire(at);
      const item = await integrity(await read(id));
      if (!item || !isPairCard(item.payload) || item.payloadHash !== payloadHash || item.state !== 'PENDING' || item.policyVersion !== policyVersion)
        throw new ReviewError(409, 'This intent expired, changed, was already reviewed, or uses an inactive policy.');
      checkEvidence(item.evidence, item.payload, now);
      if (Date.parse(item.evidence.validUntil) <= now + TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds + 60000)
        throw new ReviewError(409, 'Pair context expires too soon for both legs.');
      const payloads = derivePairChildPayloads(item.payload, { parentHash: item.payloadHash, pairId });
      const expiresAt = clock(now + TRADE_INTENT_LIMITS.reviewMilliseconds);
      const children = [];
      for (const payload of payloads) {
        const child = { id: crypto.randomUUID(), owner, accountId, mode, policyVersion, payload, evidence: item.evidence, createdAt: at, expiresAt };
        child.payloadHash = await hashTradeIntent(child);
        children.push({ ...child, approval: { decision: 'approve', payloadHash: child.payloadHash, reviewerId, approvedAt: at } });
      }
      const guard = { sql: `EXISTS(SELECT 1 FROM trade_intents WHERE owner=? AND account_id=? AND mode=? AND id=? AND payload_hash=? AND state='PENDING' AND created_at<=? AND expires_at>? AND policy_version=?)`,
        args: [...scope, id, payloadHash, at, at, policyVersion] };
      const linked = `EXISTS(SELECT 1 FROM pair_positions WHERE id=? AND account_id=? AND leg1_intent_id=? AND leg2_intent_id=? AND state IN ('OPENING','CLOSING'))`;
      const linkArgs = [pairId, accountId, children[0].id, children[1].id];
      const approval = { decision: 'approve', payloadHash, reviewerId, approvedAt: at };
      const statements = [
        lead({ guard, pairId, leg1IntentId: children[0].id, leg2IntentId: children[1].id }),
        db.prepare(`UPDATE trade_intents SET state='APPROVED',approval=?,approved_at=?,updated_at=?,rest_until=NULL
          WHERE owner=? AND account_id=? AND mode=? AND id=? AND payload_hash=? AND state='PENDING'
          AND created_at<=? AND expires_at>? AND policy_version=? AND ${linked}`)
          .bind(JSON.stringify(approval), at, at, ...scope, id, payloadHash, at, at, policyVersion, ...linkArgs),
        ...children.map(child => db.prepare(`INSERT INTO trade_intents
          (id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,state,updated_at,evidence,resting,approval,approved_at)
          SELECT ?,?,?,?,?,?,?,?,?,'APPROVED',?,?,0,?,?
          WHERE EXISTS(SELECT 1 FROM trade_intents WHERE owner=? AND account_id=? AND mode=? AND id=? AND state='APPROVED' AND approved_at=?) AND ${linked}`)
          .bind(child.id, ...scope, policyVersion, JSON.stringify(child.payload), child.payloadHash, at, expiresAt, at, JSON.stringify(child.evidence),
            JSON.stringify(child.approval), at, ...scope, id, at, ...linkArgs))
      ];
      return { statements, approvedAt: at, childIds: children.map(child => child.id), pairId };
    },

    async claimIntent(id, input) {
      shape(input, ['expectedHash', 'clientOrderId', 'reservedCash', 'remainingQty', 'claimedAt']);
      const { expectedHash, clientOrderId, reservedCash, remainingQty, claimedAt } = input;
      hash(expectedHash); timestamp(claimedAt);
      const item = await integrity(await read(id));
      if (!item || item.payloadHash !== expectedHash) return false;
      // A protect card carries no order, reserves no cash and is never
      // dispatched by the execution engine: its stop is claimed by the
      // protective journal, against shares the broker already reports. Refusing
      // it here means the cash path cannot take it even by mistake.
      if (isProtectCard(item.payload)) bad('A protect-a-holding card is not a dispatchable order.');
      if(mode==='live')try{validateContextEvidence(item.evidence,{symbol:intentSymbol(item.payload),now:Date.parse(claimedAt)});}catch{return false;}
      const { qty, notional } = tradeOrderAmounts(orderOf(item.payload));
      if (clientOrderId !== await tradeClientOrderIdFor(item) || remainingQty !== qty ||
          reservedCash !== (buysShares(orderOf(item.payload).side) ? notional : 0)) bad('Reservation must exactly match the reviewed order and stable client ID.');
      if (item.resting !== isRestingOrder(item.payload)) bad('The stored resting classification does not match its reviewed order.');
      if (item.resting && (item.restUntil === null || item.approval?.restUntil !== item.restUntil ||
          Date.parse(item.restUntil) <= Date.parse(claimedAt))) return false;
      const earliest = new Date(Date.parse(claimedAt) - TRADE_INTENT_LIMITS.claimMilliseconds).toISOString();
      const earliestPairLeg2 = new Date(Date.parse(claimedAt) - TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds).toISOString();
      // Single conditional UPDATE owns the reservation. A preceding read does
      // not lock cash; a unique partial index independently enforces exclusivity.
      const row = await db.prepare(`UPDATE trade_intents SET state='SUBMITTING',client_order_id=?,reserved_cash=?,remaining_qty=?,updated_at=?
        WHERE owner=? AND account_id=? AND mode=? AND id=? AND state='APPROVED' AND payload_hash=?
        AND policy_version=?
        AND approved_at>=CASE WHEN json_extract(payload,'$.pairLeg.leg')=2 THEN ? ELSE ? END AND approved_at<=? AND expires_at>? AND created_at<=?
        AND json_extract(approval,'$.decision')='approve' AND json_extract(approval,'$.payloadHash')=payload_hash
        AND json_extract(approval,'$.reviewerId')=owner
        AND NOT EXISTS (SELECT 1 FROM trade_intents blocker WHERE blocker.account_id=? AND blocker.mode=?
          AND (blocker.state IN ('SUBMITTING','UNKNOWN')
            OR (blocker.resting=0 AND blocker.state IN ('ACKNOWLEDGED','PARTIALLY_FILLED')))) RETURNING id`)
        .bind(clientOrderId, reservedCash, remainingQty, claimedAt, ...scope, id, expectedHash,
          policyVersion, earliestPairLeg2, earliest, claimedAt, claimedAt, claimedAt, accountId, mode).first();
      return Boolean(row);
    },

    async finishIntent(id, input) {
      shape(input, ['state', 'reservedCash', 'remainingQty', 'updatedAt'], ['filledQty', 'filledAveragePrice', 'clientOrderId', 'brokerOrderId', 'brokerStatus', 'reason', 'reasonDetail']);
      const { state, reservedCash, remainingQty, updatedAt } = input;
      timestamp(updatedAt);
      if (![...ACTIVE, ...TERMINAL].includes(state) || !Number.isFinite(reservedCash) || reservedCash < 0 ||
          !Number.isFinite(remainingQty) || remainingQty < 0) bad('Invalid execution observation.');
      const filled = input.filledQty ?? null;
      if (filled !== null && (!Number.isFinite(filled) || filled < 0)) bad('Invalid filled quantity.');
      if (TERMINAL.includes(state) && (reservedCash !== 0 || remainingQty !== 0)) bad('A confirmed terminal observation must release its reservation.');
      for (const key of ['clientOrderId', 'brokerOrderId', 'brokerStatus', 'reason']) if (own(input, key)) text(input[key], key === 'reason' ? 1000 : 128, key);
      // Observed market numbers behind a refusal, never free text: a fixed shape
      // so nothing a feed returns can widen what this column may hold.
      if (own(input, 'reasonDetail') && input.reasonDetail !== null) {
        text(input.reasonDetail, 64, 'reasonDetail');
        if (!/^(?:bid [\d.]{1,12} ask [\d.]{1,12}|limit [\d.]{1,12} (?:bid|ask) [\d.]{1,12})$/.test(input.reasonDetail)) bad('Invalid refusal detail.');
      }
      const item = await integrity(await read(id));
      if (!item || !ACTIVE.includes(item.state)) return item;
      const amounts = tradeOrderAmounts(orderOf(item.payload)), { qty, notional } = amounts;
      const observedNotional=own(input,'filledAveragePrice')?filledNotionalCents(orderOf(item.payload),numberDecimal(filled??item.filledQty),input.filledAveragePrice):null;
      if (reservedCash > (buysShares(orderOf(item.payload).side) ? notional : 0) || remainingQty > qty ||
          (filled !== null && filled > qty)) bad('Observation exceeds the reviewed envelope.');
      if (state === 'SUBMITTING' && item.state !== 'SUBMITTING') return item;
      if (state === 'SUBMITTING' && (remainingQty !== qty || reservedCash !== amounts.reservedCash || (filled ?? 0) !== 0)) bad('A submitting intent must retain its full reservation.');
      if (state === 'ACKNOWLEDGED' && (item.state === 'PARTIALLY_FILLED' || (filled ?? item.filledQty) > 0)) return item;
      if (state === 'FILLED' && filled !== qty) bad('A filled observation must account for every reviewed share.');
      if (state === 'PARTIALLY_FILLED' && !(filled > 0 && filled < qty)) bad('A partial fill must provide a nonterminal filled quantity.');
      const nextFilled = filled ?? item.filledQty;
      if (['ACKNOWLEDGED', 'PARTIALLY_FILLED'].includes(state)) {
        const pending = tradeOrderAmounts(orderOf(item.payload), nextFilled);
        if (remainingQty !== pending.remainingQty || reservedCash < pending.reservedCash) bad('Active observation understates its unfilled reservation.');
      }
      // Unknown cannot reduce a known reservation. Out-of-order observations,
      // decreasing fill counts, changed order IDs, and terminal rows are ignored.
      const row = await db.prepare(`UPDATE trade_intents SET state=?,
        reserved_cash=CASE WHEN ?='UNKNOWN' THEN MAX(reserved_cash,?) ELSE ? END,
        remaining_qty=CASE WHEN ?='UNKNOWN' THEN MAX(remaining_qty,?) ELSE ? END,
        filled_qty=COALESCE(?,filled_qty),filled_average_price=COALESCE(?,filled_average_price),
        filled_at=CASE WHEN filled_at IS NULL AND COALESCE(?,filled_qty)>0 THEN ? ELSE filled_at END,
        filled_notional_cents=CASE WHEN ? IS NULL THEN filled_notional_cents ELSE CAST(MAX(COALESCE(CAST(filled_notional_cents AS INTEGER),0),CAST(? AS INTEGER)) AS TEXT) END,
        broker_order_id=COALESCE(?,broker_order_id),
        broker_status=COALESCE(?,broker_status),reason=?,reason_detail=COALESCE(?,reason_detail),updated_at=?
        WHERE owner=? AND account_id=? AND mode=? AND id=?
        AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') AND updated_at<=?
        AND (? IS NULL OR filled_qty<=?) AND (? IS NULL OR client_order_id=?)
        AND (? IS NULL OR broker_order_id IS NULL OR broker_order_id=?)
        AND (?!='SUBMITTING' OR state='SUBMITTING')
        AND (?!='ACKNOWLEDGED' OR (state!='PARTIALLY_FILLED' AND COALESCE(?,filled_qty)=0)) RETURNING *`)
        .bind(state, state, reservedCash, reservedCash, state, remainingQty, remainingQty, filled,
          input.filledAveragePrice ?? null, filled, updatedAt, observedNotional, observedNotional, input.brokerOrderId ?? null, input.brokerStatus ?? null, input.reason ?? null, input.reasonDetail ?? null, updatedAt,
          ...scope, id, updatedAt, filled, filled, input.clientOrderId ?? null, input.clientOrderId ?? null,
          input.brokerOrderId ?? null, input.brokerOrderId ?? null, state, state, filled).first();
      return row ? present(row) : read(id);
    },

    async markDispatchStarted(id,{payloadHash,now=Date.now()}) {
      hash(payloadHash);const at=clock(now);
      const row=await db.prepare(`UPDATE trade_intents SET dispatch_started_at=?,updated_at=?
        WHERE owner=? AND account_id=? AND mode=? AND id=? AND payload_hash=? AND state='SUBMITTING'
        AND dispatch_started_at IS NULL AND approved_at>CASE WHEN json_extract(payload,'$.pairLeg.leg')=2 THEN ? ELSE ? END AND approved_at<=? AND expires_at>?
        AND NOT EXISTS (SELECT 1 FROM live_trading_controls WHERE account_id=? AND paused=1) RETURNING id`)
        .bind(at,at,...scope,id,payloadHash,clock(Math.max(0,now-TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds)),clock(Math.max(0,now-TRADE_INTENT_LIMITS.claimMilliseconds)),at,at,accountId).first();
      return Boolean(row);
    },

    async resolveUnsubmitted(id,{payloadHash,reviewerId,note,now=Date.now()}) {
      hash(payloadHash);text(note,1000,'Recovery note');const at=clock(now);
      if(reviewerId!==owner)throw new ReviewError(403,'The authenticated owner must resolve this claim.');
      const item=await integrity(await read(id));
      if(!item||item.payloadHash!==payloadHash)throw new ReviewError(409,'The reviewed intent does not match.');
      if(item.state==='REJECTED'&&item.reason==='OPERATOR_CONFIRMED_NOT_DISPATCHED')return item;
      await db.batch([
        db.prepare(`UPDATE trade_intents SET state='REJECTED',reserved_cash=0,remaining_qty=0,reason='OPERATOR_CONFIRMED_NOT_DISPATCHED',updated_at=?
          WHERE owner=? AND account_id=? AND mode=? AND id=? AND payload_hash=? AND state IN ('SUBMITTING','UNKNOWN')
          AND dispatch_started_at IS NULL AND broker_order_id IS NULL AND filled_qty=0 AND approved_at<?
          AND NOT EXISTS (SELECT 1 FROM trade_operator_actions WHERE id=?)`)
          .bind(at,...scope,id,payloadHash,clock(Math.max(0,now-TRADE_INTENT_LIMITS.claimMilliseconds)),`legacy-dispatch:${id}`),
        db.prepare(`INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at)
          SELECT ?,account_id,owner,id,'confirm_not_submitted',?,payload_hash,? FROM trade_intents
          WHERE owner=? AND account_id=? AND mode=? AND id=? AND state='REJECTED' AND reason='OPERATOR_CONFIRMED_NOT_DISPATCHED'
          ON CONFLICT(id) DO NOTHING`).bind(`recover:${id}`,note,at,...scope,id)
      ]);
      const saved=await read(id);if(saved.state!=='REJECTED'||saved.reason!=='OPERATOR_CONFIRMED_NOT_DISPATCHED')throw new ReviewError(409,'Dispatch may have occurred. Keep the reservation and reconcile with Alpaca; a missing order is not proof.');
      return saved;
    },

    async recordExecutionAudit(id,{observation,discrepancy,notionalCents=null,now=Date.now()}) {
      const item=await integrity(await read(id));if(!item||!item.clientOrderId)throw new ReviewError(409,'No reviewed broker execution to audit.');
      const body=canonical(observation),at=clock(now);
      if(typeof discrepancy!=='boolean'||body.length>4000||(notionalCents!==null&&!/^(?:0|[1-9]\d{0,15})$/.test(notionalCents)))bad('Invalid execution audit.');
      await db.batch([
        db.prepare('INSERT INTO trade_execution_audits(id,intent_id,account_id,owner,observed_at,observation,discrepancy,notional_cents) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(intent_id,observation) DO NOTHING')
          .bind(crypto.randomUUID(),id,accountId,owner,at,body,discrepancy?1:0,notionalCents),
        db.prepare('INSERT INTO trade_execution_audit_checks(intent_id,checked_at) VALUES(?,?) ON CONFLICT(intent_id) DO UPDATE SET checked_at=excluded.checked_at').bind(id,at)
      ]);
      const row=await db.prepare('SELECT * FROM trade_execution_audits WHERE intent_id=? AND observation=?').bind(id,body).first();
      return {id:row.id,observedAt:row.observed_at,observation:JSON.parse(row.observation),discrepancy:row.discrepancy===1,notionalCents:row.notional_cents};
    },

    async listAuditIntents({now=Date.now(),limit=1}={}) {
      if(!Number.isSafeInteger(limit)||limit<1||limit>25)bad('Invalid audit limit.');
      const rows=await db.prepare(`SELECT t.* FROM trade_intents t LEFT JOIN trade_execution_audit_checks c ON c.intent_id=t.id
        WHERE t.account_id=? AND t.mode=? AND t.client_order_id IS NOT NULL AND t.state IN ('FILLED','CANCELED','EXPIRED','REJECTED')
        AND (t.state!='REJECTED' OR t.broker_order_id IS NOT NULL) AND t.approved_at>=? ORDER BY COALESCE(c.checked_at,''),t.approved_at DESC LIMIT ?`).bind(accountId,mode,clock(Math.max(0,now-7*86400000)),limit).all();
      return Promise.all(rows.results.map(row=>integrity(present(row))));
    },

    async listActiveIntents() {
      const rows = await db.prepare(`SELECT * FROM trade_intents WHERE account_id=? AND mode=?
        AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED')
        ORDER BY resting,created_at,id LIMIT ?`).bind(accountId, mode, RESTING_POOL_LIMIT + 2).all();
      if (rows.results.length > RESTING_POOL_LIMIT + 1 ||
          rows.results.filter(row => row.resting !== 1).length > 1) throw new ReviewError(503, 'The account execution journal is inconsistent.');
      return Promise.all(rows.results.map(row => integrity(present(row))));
    },

    async listReservations(requestAccountId, requestMode) {
      if (requestAccountId !== accountId || requestMode !== mode) throw new ReviewError(403, 'Reservation scope does not match.');
      const rows = await db.prepare(`SELECT * FROM trade_intents WHERE account_id=? AND mode=?
        AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED')`).bind(accountId, mode).all();
      return rows.results.map(row => {
        const item = present(row);
        return { id: item.id, state: item.state, symbol: orderOf(item.payload).symbol, side: orderOf(item.payload).side,
          remainingQty: item.remainingQty, reservedCash: item.reservedCash, clientOrderId: item.clientOrderId,
          resting: item.resting, restUntil: item.restUntil };
      });
    }
  };
}
