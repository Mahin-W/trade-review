import * as z from 'zod/v4';
import { supportedLiveReviewDuration } from './context-proof.mjs';
import { ReviewError } from './errors.mjs';
import { TRADE_INTENT_LIMITS, hashTradeProposalPayload } from './trade-intents.mjs';
import { createResearchRunGuard } from './research-runs.mjs';
import { registerMarketDataTool } from './market-data-mcp.mjs';
import {createPortfolioReview} from './portfolio-review.mjs';
import {protectionRequiredFrom} from './live-risk.mjs';
import {computePairSignals} from './pair-signals.mjs';
import {createReadTransport} from './market-data.mjs';
import {createPairStore} from './pair-store.mjs';
import {buildPairContext,computeSleeve} from './pair-context.mjs';

const OWNER = 'owner';
const symbol = z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/);
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/);
const time = z.string().max(40).refine(value => Number.isFinite(Date.parse(value)));
const decimal = z.string().max(40).regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/).refine(value => Number.isFinite(Number(value)) && Math.abs(Number(value)) <= 1e12);
const number = z.number().finite().min(0).max(1e12);
const price=z.string().regex(/^(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/);
const reviewFields={
  rationale: z.string().min(1).max(TRADE_INTENT_LIMITS.rationaleCharacters),
  risk: z.string().min(1).max(TRADE_INTENT_LIMITS.riskCharacters),
  sources: z.array(z.strictObject({ title: z.string().min(1).max(TRADE_INTENT_LIMITS.sourceTitleCharacters),
    url: z.string().min(1).max(TRADE_INTENT_LIMITS.sourceUrlCharacters), publishedAt: z.string().max(40).optional() }))
    .min(1).max(TRADE_INTENT_LIMITS.sources)
};
const orderPayloadSchema = z.strictObject({
  order: z.strictObject({ symbol, side: z.enum(['buy', 'sell', 'short', 'cover']),
    qty: z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/),
    limitPrice: price, timeInForce: z.enum(['day','gtc']) }),
  // Required for a gtc order and forbidden otherwise. This is the expiry being
  // proposed; the owner may edit it before approving, and their value is what
  // binds the order.
  restUntil: z.string().max(40).optional(),
  protection:z.strictObject({type:z.literal('stop'),stopPrice:price,timeInForce:z.literal('gtc'),extendedHours:z.literal(false),
   // Optional upper exit leg. Supplying it makes the attached exit a
   // one-cancels-other pair instead of a bare stop; omitting it changes nothing.
   takeProfitPrice:price.optional()}).optional(),
  ...reviewFields
});
// A protect-a-holding card: a stop over shares the account ALREADY owns. No
// order, no limit price, no cash. It carries whole shares because the
// protective journal counts coverage in integer ranges.
const protectPayloadSchema = z.strictObject({
  protect: z.strictObject({ symbol, qty: z.string().regex(/^[1-9]\d{0,8}$/),
    stopPrice: price, timeInForce: z.literal('gtc'), extendedHours: z.literal(false),
    takeProfitPrice: price.optional() }),
  ...reviewFields
});
// A pair card: two legs of one hedged trade. Strict at every level, and it has no
// `pairLeg` key anywhere: only the server derives child orders and stamps that field.
// Leg 1 (the short or its cover) is immediate-or-cancel; leg 2 is a same-session day order.
// The server validator (trade-intents.mjs) stays the final authority on every value.
const wholeQty=z.string().regex(/^[1-9]\d{0,8}$/);
const pairLeg=(side,tif,qty)=>z.strictObject({symbol,side:z.literal(side),qty,limitPrice:price,timeInForce:z.literal(tif)});
const pairStop=z.strictObject({type:z.literal('stop'),stopPrice:price,timeInForce:z.literal('gtc'),extendedHours:z.literal(false)});
const pairWatchlistId=z.string().regex(/^[A-Z][A-Z0-9.]{0,14}-[A-Z][A-Z0-9.]{0,14}$/);
const pairSignal=z.strictObject({z:z.string().regex(/^-?(?:0|[1-9]\d{0,2})(?:\.\d{1,4})?$/),asOf:time});
const pairBuyQty=z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/);
const pairEntry=z.strictObject({kind:z.literal('entry'),watchlistId:pairWatchlistId,signal:pairSignal,legs:z.tuple([
  z.strictObject({order:pairLeg('short','ioc',wholeQty),protection:pairStop}),
  z.strictObject({order:pairLeg('buy','day',pairBuyQty)})])});
const pairExit=z.strictObject({kind:z.literal('exit'),watchlistId:pairWatchlistId,legs:z.tuple([
  z.strictObject({order:pairLeg('cover','ioc',wholeQty)}),
  z.strictObject({order:pairLeg('sell','day',pairBuyQty)})])});
const pairPayloadSchema = z.strictObject({ pair: z.union([pairEntry, pairExit]), ...reviewFields });
// Protect first: a payload carrying `protect` must be read as one, never fall
// through to the order branch and be reported as a malformed order. A payload
// carrying `pair` is read as a pair card for the same reason.
const payloadSchema = z.union([pairPayloadSchema, protectPayloadSchema, orderPayloadSchema]);
const money=z.number().finite().min(0).max(1e12);
const sleeveSchema=z.strictObject({cap:money,used:money,remaining:money});
const pairsContextSchema=z.strictObject({
  open:z.array(z.strictObject({pairId:z.string().min(1).max(64),watchlistId:pairWatchlistId,state:z.enum(['OPENING','OPEN','CLOSING']),
    short:z.strictObject({symbol,qty:decimal,filledQty:decimal}),long:z.strictObject({symbol,qty:decimal,filledQty:decimal}),
    openedAt:time,daysOpen:z.number().int().min(0).max(10000),zNow:z.number().finite().nullable()})).max(100),
  sleeve:sleeveSchema,
  orphans:z.array(z.strictObject({pairId:z.string().min(1).max(64),watchlistId:pairWatchlistId,state:z.enum(['ORPHAN_SHORT','DRIFT']),
    remaining:z.strictObject({symbol,side:z.enum(['short','long']),qty:decimal})})).max(100)});
const pairSignalsOutput=z.strictObject({asOf:time,sleeve:sleeveSchema,pairs:z.array(z.strictObject({
  id:pairWatchlistId,status:z.enum(['ok','stale_data','insufficient_data','no_price']),eligibility:z.string().max(32),
  z:z.number().finite().nullable(),signal:z.string().max(32).nullable(),halfLife:z.number().finite().nullable(),timeStopDays:z.number().finite().nullable(),
  correlation:z.number().finite().nullable(),pValue:z.number().finite().nullable(),
  prices:z.strictObject({a:z.number().finite().nullable(),b:z.number().finite().nullable()}),
  legs:z.strictObject({short:z.strictObject({symbol,qty:z.number().finite(),priceHint:z.number().finite()}),
    long:z.strictObject({symbol,qty:z.number().finite(),priceHint:z.number().finite()}),imbalancePercent:z.number().finite()}).optional(),
  open:z.literal(true).optional(),reasons:z.array(z.string().max(64)).max(16).optional()})).max(200)});
const round=(value,places)=>typeof value==='number'&&Number.isFinite(value)?Math.round(value*10**places)/10**places:null;
const SIGNALS=new Set(['ENTER_SHORT_A_LONG_B','ENTER_LONG_A_SHORT_B','EXIT','STOP']);
function compactPair(row,isOpen){
  const legs=row.legs?{short:{symbol:row.legs.short.symbol,qty:row.legs.short.qty,priceHint:round(row.legs.short.priceHint,2)},
    long:{symbol:row.legs.long.symbol,qty:row.legs.long.qty,priceHint:round(row.legs.long.priceHint,2)},imbalancePercent:round(row.legs.imbalancePercent,1)}:null;
  const rejected=row.status!=='ok'||row.eligibility!=='ELIGIBLE';
  return {id:row.id,status:row.status,eligibility:row.eligibility,z:round(row.z,2),signal:row.signal??null,halfLife:round(row.halfLife,1),
    timeStopDays:typeof row.timeStopDays==='number'?row.timeStopDays:null,correlation:round(row.correlation,2),pValue:round(row.pValue,3),
    prices:{a:round(row.prices?.a,2),b:round(row.prices?.b,2)},
    ...(legs?{legs}:{}),...(isOpen?{open:true}:{}),...(rejected&&Array.isArray(row.reasons)&&row.reasons.length?{reasons:row.reasons.slice(0,16)}:{})};
}
const runFields={runKey:z.string().min(1).max(80),runToken:z.string().uuid()};
const blocker=z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const assetInfo={symbol,sector:z.string().min(1).max(64),kind:z.enum(['equity','unleveraged_etf'])};
// Output objects deliberately strip unknown fields at every level. A future
// service addition cannot accidentally publish an account ID, token or secret.
const contextSchema = z.object({
  contextReceipt:z.object({version:z.literal(1),contextReceiptId:z.string().uuid(),contextHash:z.string().regex(/^[a-f0-9]{64}$/),issuedAt:time,createBefore:time,validUntil:time,symbols:z.array(symbol).max(5),quotesAsOf:z.array(z.object({symbol,timestamp:time})).max(5),sourceVerification:z.literal('unverified')}),
  canExecute: z.literal(false), asOf: time, cash: decimal, equity: decimal,
  trading: z.object({ configured: z.boolean(), enabled: z.boolean(), mode: z.literal('live'),
    policyVersion: z.string().min(1).max(100), requiresCashOnlyActivation: z.boolean(), checkedAt: time,
    shorting:z.object({activated:z.boolean(),brokerEnabled:z.boolean(),configured:z.boolean(),enabled:z.boolean(),grossPercent:z.number().finite().min(0).max(100),minimumEquity:z.number().finite().min(0)}).optional(),protectionReady:z.boolean().optional(),unresolvedProtection:z.number().int().nonnegative().optional(),paused:z.boolean().optional(),monitoringReady:z.boolean().optional(),executionDiscrepancy:z.boolean().optional(),blockReasons:z.array(z.string().max(256)).max(16).optional(),transition:z.object({id:z.literal('transition-20261118-noon-v1'),active:z.literal(true),activatedAt:time,expiresAt:time,inventoryHash:z.string().regex(/^[a-f0-9]{64}$/)}).optional() }),
  positions: z.array(z.object({ symbol, qty: decimal, qtyAvailable: decimal, marketValue: decimal, avgEntryPrice: z.string().max(40).optional(), unrealizedPercent: z.number().finite().optional() })).max(1000),
  limits: z.object(Object.fromEntries(['grossPercent', 'namePercent', 'sectorPercent', 'dailyTurnoverPercent', 'slicePercent',
    'minIntervalMinutes', 'openDelayMinutes', 'closeBufferMinutes'].map(name => [name, z.number().finite().min(0).max(name==='dailyTurnoverPercent'?400:100)]))),
  drafting:z.object({indicative:z.literal(true),pendingDraftsReserveFunds:z.literal(false),checkedAt:time,cashBuffer:decimal,cashAvailableAfterBuffer:decimal,
    turnover:z.object({referenceEquity:decimal,spent:decimal,protectiveExcluded:decimal,released:decimal,remaining:decimal,sliceMaximum:decimal,nextSubmissionAt:time.nullable()}),
    resting:z.object({maxDays:z.number().int().min(1).max(30),poolLimit:z.number().int().min(0).max(20),open:z.number().int().min(0).max(20),poolFull:z.boolean(),
     allowance:z.object({referenceEquity:decimal,filledToday:decimal,committed:decimal,released:decimal,remaining:decimal})}),
    blockers:z.array(blocker).max(16),activeOrder:z.boolean(),assetPolicy:z.array(z.object(assetInfo)).max(256),
    symbols:z.array(z.object({...assetInfo,buyMaximumNotional:decimal,sellAvailableQty:decimal,restingBuyMaximumNotional:decimal,restingSellAvailableQty:decimal,blockers:z.array(blocker).max(16),sellBlockers:z.array(blocker).max(16).optional(),
     shortMaximumNotional:decimal.optional(),shortBlockers:z.array(blocker).max(24).optional(),coverAvailableQty:decimal.optional(),coverMaximumNotional:decimal.optional(),coverBlockers:z.array(blocker).max(24).optional()})).max(5)}).optional(),
  protection:z.object({automaticNewPositionProtection:z.boolean(),unresolvedProtection:z.number().int().nonnegative().optional(),pendingProtectionShares:decimal.optional(),guaranteedFill:z.literal(false),positions:z.array(z.object({symbol,heldQty:decimal,protectedQty:decimal.nullable(),unprotectedQty:decimal.nullable(),coverage:z.enum(['none','partial','full','unknown']),orderTypes:z.array(z.enum(['stop','stop_limit','trailing_stop'])).max(3),guaranteedFill:z.literal(false)})).max(1000)}).optional(),
  allowedSymbols: z.array(symbol).max(256),
  clock: z.object({ isOpen: z.boolean(), timestamp: time, nextOpen: time, nextClose: time }),
  quotes: z.array(z.object({ symbol, bid: number.positive(), ask: number.positive(), timestamp: time, feed: z.literal('iex') })).max(5)
});
const annotations = readOnly => ({ readOnlyHint: readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const result = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError });
const failure = error => result({ status: error instanceof ReviewError ? error.status : 503,
  error: error instanceof ReviewError ? error.message : 'Trade drafting is unavailable. No new successful receipt was obtained.' }, true);
function notification(value) {
  const count = key => Number.isSafeInteger(value?.[key]) && value[key] >= 0 ? Math.min(value[key], 5) : 0;
  return { attempted: true, accepted: count('accepted'), failed: count('failed'), removed: count('removed'),
    unavailable: value?.unavailable === true, deliveryConfirmed: false };
}
function receipt(row) {
  if (!row || !/^[a-f0-9-]{36}$/.test(row.id) || !/^[a-f0-9]{64}$/.test(row.intent_hash) ||
      !Number.isFinite(Date.parse(row.created_at)) || !supportedLiveReviewDuration(Date.parse(row.expires_at) - Date.parse(row.created_at)) ||
      typeof row.policy_version !== 'string' || !row.policy_version || row.policy_version.length > 100) {
    throw new ReviewError(503, 'The stored proposal receipt could not be verified.');
  }
  return { id: row.id, requestKey: row.request_key, mode: 'live', kind: 'trade_proposal',
    payloadHash: row.intent_hash, policyVersion: row.policy_version, createdAt: row.created_at,
    expiresAt: row.expires_at, canExecute: false };
}

/**
 * Adds proposal-only tools after explicit owner opt-in. No execution/activation
 * methods are ever registered or called. Existing research credentials alone do
 * not grant account context or proposal creation. The server-owned service must
 * implement create(payload,{requestKey,requestHash}) atomically with its receipt.
 */
export async function registerTradeTools(server, { env, now = Date.now, tradingFactory, onCreated, onOperationalFailure, onOperationalSuccess, runGuard, pairSignals = computePairSignals, pairTransport = createReadTransport } = {}) {
  const guard=runGuard??createResearchRunGuard(env.DB,{now,portfolioEnv:env});
  const observed=async(ok,subject)=>{
    const callback=ok?onOperationalSuccess:onOperationalFailure;
    if(typeof callback==='function')try{await callback({component:'requests',subject,ok,...(ok?{}:{code:'REQUEST_FAILED'})},env);}catch{/* Telemetry cannot change a durable result. */}
  };
  const success=async(subject,value)=>{await observed(true,subject);return result(value);};
  const failed=async(subject,error)=>{if((error instanceof ReviewError?error.status:503)>=500)await observed(false,subject);return failure(error);};
  const enabled = async () => (await env.DB.prepare('SELECT enabled FROM claude_trade_access WHERE owner=?').bind(OWNER).first())?.enabled === 1;
  if (!await enabled()) return false;
  async function requireAccess() {
    if (!await enabled()) throw new ReviewError(403, 'The owner has not enabled Claude trade drafts.');
    if (env.ALPACA_READ_MODE !== 'live' || typeof env.ALPACA_EXPECTED_ACCOUNT_ID !== 'string' ||
        !env.ALPACA_EXPECTED_ACCOUNT_ID || env.ALPACA_EXPECTED_ACCOUNT_ID.length > 128) {
      throw new ReviewError(503, 'The live draft account binding is unavailable.');
    }
  }
  async function service() {
    await requireAccess();
    if (typeof tradingFactory !== 'function') throw new ReviewError(503, 'The trade drafting service is unavailable.');
    return tradingFactory(env, { owner: OWNER, now });
  }
  function stored(requestKey) {
    return env.DB.prepare(`SELECT r.request_key,r.payload_hash AS request_hash,t.id,t.payload_hash AS intent_hash,
      t.policy_version,t.created_at,t.expires_at FROM claude_trade_receipts r JOIN trade_intents t
      ON t.id=r.intent_id AND t.owner=r.owner AND t.account_id=r.account_id AND t.mode=r.mode
      WHERE r.owner=? AND r.account_id=? AND r.mode='live' AND r.request_key=?`)
      .bind(OWNER, env.ALPACA_EXPECTED_ACCOUNT_ID, requestKey).first();
  }
  server.registerTool('get_trade_context', {
    description: 'Use the active research lease after saving public research. Read owner-authorized holdings, cash, fresh IEX quotes, indicative released turnover, the separate resting-order allowance and per-symbol limits/blockers, protection coverage and the current risk policy. Returns a server contextReceipt valid for creating a proposal for its symbols within two minutes. Empty symbols reads the portfolio without order coverage. Source URLs and narrative claims are not verified. Cannot approve or execute.',
    inputSchema: z.strictObject({ ...runFields, symbols: z.array(symbol).max(5).refine(values => new Set(values).size === values.length) }),
    annotations: annotations(true)
  }, async input => {
    const contextSubject=`trade-context:${[...input.symbols].sort().join(':')||'portfolio'}`;
    try {
      await requireAccess();const guarded=await guard(input,{operation:'context'});
      const trading = await service(), raw = await trading.context(input.symbols), output = contextSchema.parse(raw);
      if (output.quotes.length !== input.symbols.length || new Set(output.quotes.map(quote => quote.symbol)).size !== output.quotes.length ||
          output.quotes.some(quote => !input.symbols.includes(quote.symbol))) throw new Error('Unverified quote scope');
      // The exact context proof was already minted. Additional dated research
      // neither adds covered order symbols nor extends that proof's deadlines.
      if(input.symbols.length===0&&guarded?.publicResearchSaved===true)output.portfolioReview=await createPortfolioReview(env,{runKey:input.runKey,runToken:input.runToken,context:output},{now});
      // Pair book, sleeve and orphans. These sit outside the minted receipt, which covers quotes only. A failed
      // read is reported as null, never as an empty book: a run must not infer that no pair is open.
      try{output.pairs=pairsContextSchema.parse(await buildPairContext({db:env.DB,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,now,positions:output.positions,equity:output.equity}));}
      catch{output.pairs=null;}
      return success(contextSubject,output);
    } catch (error) { return failed(contextSubject,error); }
  });
  server.registerTool('get_pair_signals', {
    description: 'Score the watched pairs (mean-reversion spreads) from cached daily closes plus today\'s live IEX trade. Returns the pair sleeve {cap, used, remaining} in dollars and, per pair: id, status, eligibility, z, signal, halfLife, timeStopDays, correlation, pValue, prices, and for an eligible entry the sized legs (present only then: short and long symbol, whole-share qty, priceHint, imbalancePercent); reasons explain a rejection; open:true marks a pair already in the book. Entries come first. onlySignals:true keeps only ENTER/EXIT/STOP signals and open pairs. Spends one context call of the run budget and needs saved public research. Read-only: a pair card still needs create_trade_proposal with a fresh get_trade_context receipt covering both symbols. Cannot approve or execute.',
    inputSchema: z.strictObject({ ...runFields, onlySignals: z.boolean().optional() }), annotations: annotations(true)
  }, async input => {
    const subject='pair-signals';
    try {
      await requireAccess(); await guard(input,{operation:'context'});
      const trading = await service(), account = contextSchema.parse(await trading.context([]));
      const rows = await createPairStore(env.DB,{accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,now}).listOpen();
      const sleeve = computeSleeve({rows,positions:account.positions,equity:account.equity});
      // About half the sleeve per pair, and never more than is left.
      const grossBudget = Math.min(sleeve.remaining,Math.round(sleeve.cap/2*100)/100);
      const scored = await pairSignals({db:env.DB,request:pairTransport(env),now,grossBudget});
      const openIds = new Set(rows.map(row=>row.watchlist_id));
      let pairs = scored.pairs.map(row=>compactPair(row,openIds.has(row.id)));
      if (input.onlySignals===true) pairs = pairs.filter(row=>row.open===true||SIGNALS.has(row.signal));
      return success(subject,pairSignalsOutput.parse({asOf:scored.asOf,sleeve,pairs}));
    } catch (error) { return failed(subject,error); }
  });
  server.registerTool('create_trade_proposal', {
    description: `Create one immutable pending trade review card after reading fresh get_trade_context for its symbol. New cards require that contextReceiptId within ten minutes. Retry the identical requestKey, contextReceiptId and payload after uncertain responses; expiry never refreshes. ${protectionRequiredFrom(env)?`A buy does not require protection. It may carry an optional stop; supply protection.takeProfitPrice to attach a one-cancels-other exit pair instead of a bare stop: the broker then sells at the target or the stop, whichever comes first, with no further run or approval.`:`Do NOT send protection with an order: this account is run unhedged by the owner's decision, and a stop or exit pair reserves the shares it buys and leaves them unsellable. A buy, sell or cover payload must carry no protection field at all.`} SHORTS: side short sells shares the account does not own and side cover buys them back. Only when drafting.symbols[].shortMaximumNotional is above zero (shortBlockers empty): whole shares, timeInForce day, marketable (limit at or below the bid), and protection is REQUIRED: {type:'stop',stopPrice,timeInForce:'gtc',extendedHours:false}, stopPrice at least 2% above the limit and above the ask, no takeProfitPrice. The app places that buy-stop after the short fills. A cover is whole shares, day, at most coverAvailableQty, limit at or above the ask, no protection. A long buy of a symbol held short is refused: cover it instead. timeInForce day is a same-session order and must be marketable against the current quote. timeInForce gtc is a resting order the broker holds across sessions until it fills or its expiry: supply restUntil, a UTC instant within drafting.resting.maxDays, and price a resting buy strictly below the bid or a resting sell strictly above the ask. The owner may edit restUntil before approving. ${protectionRequiredFrom(env)?`Instead of an order, send protect to put a stop on shares ALREADY HELD, for a holding protection.positions reports as coverage none or partial: give the symbol, whole shares no greater than its unprotectedQty, and a stopPrice at least 2% below the current bid, optionally with takeProfitPrice above the ask to make it an exit pair. A protect card buys nothing, spends no cash and consumes no turnover allowance, and it is accepted even while protectionReady is false, because it is the remedy for that.`:"Protect-a-holding cards are NOT accepted on this account: it is run unhedged by the owner's decision, and a new stop would reserve the shares at the broker and leave the holding unsellable. Do not propose one, and do not treat coverage none or an unresolved protection check as a problem to fix."} PAIRS: a payload {pair:{kind:'entry'|'exit',watchlistId,signal:{z,asOf} (entry only),legs:[leg1,leg2]},rationale,risk,sources} trades both sides of one watched pair. Use get_pair_signals for the sized legs, and send get_trade_context for BOTH symbols first so its contextReceiptId covers both. Entry: leg1 {order:{symbol,side:'short',qty whole,limitPrice,timeInForce:'ioc'},protection:{type:'stop',stopPrice,timeInForce:'gtc',extendedHours:false}}, leg2 {order:{symbol,side:'buy',qty,limitPrice,timeInForce:'day'}}. Exit: leg1 a cover with 'ioc', leg2 a sell with 'day'. Leg 1 must be 'ioc'; the server re-checks the z-score live and refuses a duplicate or orphaned pair. Human review is separate. Source publication dates are claims, not verified news. Cannot approve or execute.`,
    inputSchema: z.strictObject({ ...runFields, requestKey: key, contextReceiptId:z.string().uuid().optional(), payload: payloadSchema }), annotations: annotations(false)
  }, async input => {
    try {
      await requireAccess();
      // The owner runs this account unhedged by explicit decision. A stop over
      // shares already held contradicts it and, because a standing stop makes
      // the broker report qty_available 0, is precisely what leaves a holding
      // unsellable. The capability stays for the owner by hand and for a
      // mandate being turned back on; it is simply not proposed while off.
      if(!protectionRequiredFrom(env)){
        if(input.payload?.protect!==undefined){
          throw new ReviewError(409,'Automatic protection is off for this account, so a protect-a-holding card is not accepted: a new stop reserves the shares at the broker and blocks selling them. Propose a buy or a sell instead.');
        }
        // Gating `protect` alone left the other half open: a buy may carry its
        // own stop or exit pair, and arming one reserves the shares it just
        // bought. The owner's decision was to cancel stops AND stop creating
        // them, so a buy that arrives wearing one recreates the same block one
        // share at a time. Observed live: card 9a3d91de, BUY 1 PG with a
        // 168.20/181.50 pair, over a PG share already reserved by an older stop.
        // A short is the exception and must carry its stop: the unhedged choice
        // was made for longs, whose worst case is zero. A short's is not.
        if(input.payload?.protection!==undefined&&input.payload?.order?.side!=='short'){
          throw new ReviewError(409,'Automatic protection is off for this account, so a buy must not carry a stop or exit pair: arming one reserves the shares it buys and leaves them unsellable. Send the same order without protection.');
        }
      }
      // This invokes the same strict canonical validation as journal storage,
      // including URLs, timestamps, decimal precision and forbidden extra fields.
      const requestHash = await hashTradeProposalPayload(input.payload,input.contextReceiptId), existing = await stored(input.requestKey);
      if (existing) {
        if (existing.request_hash !== requestHash) throw new ReviewError(409, 'This request key already belongs to different immutable trade content.');
        return success('trade-create',{ receipt: receipt(existing), created: false, notification: { attempted: false, deliveryConfirmed: false } });
      }
      if(!input.contextReceiptId)throw new ReviewError(409,'Read fresh trade context for this symbol and supply its contextReceiptId before creating a new proposal.');
      await guard(input,{operation:'proposal'});
      const trading = await service();
      const saved = await trading.create(input.payload, { requestKey: input.requestKey, requestHash,contextReceiptId:input.contextReceiptId });
      const durable = await stored(input.requestKey);
      if (!durable || durable.request_hash !== requestHash || durable.id !== saved?.intent?.id || typeof saved.created !== 'boolean') {
        throw new ReviewError(503, 'No verified durable trade proposal receipt was obtained.');
      }
      let notified = { attempted: false, deliveryConfirmed: false };
      if (saved.created && onCreated) {
        try { notified = notification(await onCreated(saved.intent, env)); }
        catch { notified = { attempted: true, unavailable: true, deliveryConfirmed: false }; }
      }
      return success('trade-create',{ receipt: receipt(durable), created: saved.created, notification: notified });
    } catch (error) {
      // A blocked card previously left no trace anywhere: the MCP returns a
      // handled failure result with HTTP 200, so neither the tail nor the
      // database showed why. The per-run budget was still charged.
      try{console.log(JSON.stringify({event:'trade_proposal_blocked',runKey:input?.runKey??null,
        requestKey:input?.requestKey??null,symbol:input?.payload?.order?.symbol??input?.payload?.protect?.symbol??input?.payload?.pair?.watchlistId??null,
        side:input?.payload?.order?.side??(input?.payload?.protect?'protect':input?.payload?.pair?`pair-${input.payload.pair.kind}`:null),contextReceiptId:input?.contextReceiptId??null,
        code:error?.code??null,status:error instanceof ReviewError?error.status:null,
        message:String(error?.message??'').slice(0,300)}));}catch{}
      return failed('trade-create',error);
    }
  });
  server.registerTool('get_trade_proposal_receipt', {
    description: 'Look up the immutable receipt for one exact requestKey after an uncertain creation response. Does not expose review decisions, order status, account identifiers or execution controls.',
    inputSchema: z.strictObject({ requestKey: key }), annotations: annotations(true)
  }, async input => {
    try {
      await requireAccess(); const row = await stored(input.requestKey);
      return success('trade-receipt',{ found: row !== null, receipt: row ? receipt(row) : null });
    } catch (error) { return failed('trade-receipt',error); }
  });
  await registerMarketDataTool(server,{env,now,requireAccess,onOperationalFailure,onOperationalSuccess,runGuard:guard});
  return true;
}
