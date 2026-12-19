import { hashTradeIntent, tradeClientOrderIdFor, tradeOrderAmounts, filledNotionalCents, validateProtectivePlan, isProtectCard, isRestingOrder, brokerSide, buysShares } from './trade-intents.mjs';
import { validateContextEvidence, supportedLiveReviewDuration } from './context-proof.mjs';
import { localPreflightRejection } from '../public/review-contract.js';

const ACTIVE = new Set(['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED']);
const BROKER_ACTIVE = new Set(['new', 'accepted', 'pending_new', 'partially_filled', 'pending_cancel',
  'pending_replace', 'accepted_for_bidding', 'stopped', 'suspended', 'calculated']);
const BROKER_TERMINAL = new Set(['filled', 'canceled', 'expired', 'rejected']);
// A refusal before the one permitted broker POST leaves nothing to find. This
// was decided from a list of rejection reasons, which silently made the rule
// "some refusals cannot have an order" instead of "a refusal that never
// dispatched cannot have an order". ASSET_UNAVAILABLE was off the list, so a
// correct refusal was recorded as a missing broker order and blocked every new
// proposal on the account with no way for the owner to clear it. A missing
// legacy dispatch timestamp alone is still not proof: every hint of an
// attempted dispatch or observed fill keeps the intent unresolved.
function localPreDispatchRejection(intent){
  return localPreflightRejection(intent);
}

export class LiveExecutionError extends Error {
  constructor(code) {
    super(`Trade execution is unavailable (${code}).`);
    this.name = 'LiveExecutionError'; this.code = code; this.status = code === 'INVALID_CONFIG' || code === 'JOURNAL_UNAVAILABLE' ? 503 : 409;
  }
}
// Approval to dispatch: 300 s (owner decision 2026-12-18; was 60 s). Must equal
// TRADE_INTENT_LIMITS.claimMilliseconds, which the claim and dispatch SQL use;
// tests/pair-store-window.test.mjs fails if either drifts.
const APPROVAL_WINDOW_MS = 300000;
// Pair leg 2, measured from the PARENT approval (was 300 s; now 600 s). Must
// equal TRADE_INTENT_LIMITS.pairLeg2ClaimMilliseconds.
const PAIR_LEG2_WINDOW_MS = 600000;
const requireThat = (condition, code) => { if (!condition) throw new LiveExecutionError(code); };
const safeReason = (error, fallback) => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : fallback;
function timestamp(value) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value, 'INVALID_TIME');
  return Date.parse(value);
}
function decimal(value, precision = 18) {
  requireThat(typeof value === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value), 'BROKER_MISMATCH');
  const [whole, fraction = ''] = value.split('.');
  requireThat(whole.length <= 12 && fraction.length <= precision, 'BROKER_MISMATCH');
  return BigInt(whole) * 10n ** BigInt(precision) + BigInt((fraction + '0'.repeat(precision)).slice(0, precision));
}

function outcome(order, intent, clientOrderId) {
  const approved = intent.payload.order;
  requireThat(order && typeof order === 'object' && order.client_order_id === clientOrderId &&
    typeof order.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(order.id) &&
    order.symbol === approved.symbol && order.side === brokerSide(approved.side) && order.asset_class === 'us_equity' &&
    (intent.brokerOrderId == null || intent.brokerOrderId === order.id) &&
    ['simple', ''].includes(order.order_class) && order.type === 'limit' && order.time_in_force === approved.timeInForce &&
    order.extended_hours === false && (order.legs == null || (Array.isArray(order.legs) && order.legs.length === 0)) &&
    order.take_profit == null && order.stop_loss == null && order.replaced_by == null && order.replaces == null,
  'BROKER_MISMATCH');
  requireThat(decimal(order.qty, 9) === decimal(approved.qty, 9) &&
    decimal(order.limit_price) === decimal(approved.limitPrice), 'BROKER_MISMATCH');
  // Broker quantities are exact decimal strings. Do not let the arithmetic
  // helper's trusted numeric-observation support coerce transport responses.
  decimal(order.filled_qty, 9);
  let amounts;
  try { amounts = tradeOrderAmounts(approved, order.filled_qty); }
  catch { throw new LiveExecutionError('BROKER_MISMATCH'); }
  requireThat(BROKER_ACTIVE.has(order.status) || BROKER_TERMINAL.has(order.status), 'UNRESOLVED_ORDER');
  if (amounts.filledQty > 0) {
    const average = decimal(order.filled_avg_price), limit = decimal(approved.limitPrice);
    requireThat(average > 0n && (buysShares(approved.side) ? average <= limit : average >= limit), 'BROKER_MISMATCH');
  }
  if (order.status === 'filled') requireThat(amounts.filledQty === amounts.qty, 'BROKER_MISMATCH');
  if (order.status === 'partially_filled') requireThat(amounts.filledQty > 0 && amounts.filledQty < amounts.qty, 'BROKER_MISMATCH');
  if (BROKER_ACTIVE.has(order.status)) requireThat(amounts.filledQty < amounts.qty, 'BROKER_MISMATCH');
  const terminal = BROKER_TERMINAL.has(order.status);
  return { state: terminal ? order.status.toUpperCase() : amounts.filledQty > 0 ? 'PARTIALLY_FILLED' : 'ACKNOWLEDGED',
    clientOrderId, brokerOrderId: order.id, brokerStatus: order.status, filledQty: amounts.filledQty, filledAveragePrice: amounts.filledQty>0?order.filled_avg_price:null,
    remainingQty: terminal ? 0 : amounts.remainingQty, reservedCash: terminal ? 0 : amounts.reservedCash };
}

/**
 * Live reviewed-order coordinator with injected broker and trusted risk checks.
 * There are no credentials, network functions, retries or approval routes here.
 * A claim is written before snapshot collection. Only its original winner may
 * submit once; restart recovery is lookup-only, including a crash before POST.
 * A validator must independently check account/market/asset/risk evidence and
 * reject unavailable evidence. It cannot resize or alter a reviewed proposal.
 */
export function createLiveExecutionEngine({ store, broker, accountId, policyVersion, validateSnapshot, protectionRequired = true, now = Date.now, pairLegCheck }) {
  requireThat(store && ['getIntent', 'claimIntent', 'finishIntent'].every(name => typeof store[name] === 'function') &&
    broker && ['snapshot', 'submitLimitOrder', 'getOrderByClientId'].every(name => typeof broker[name] === 'function') &&
    typeof accountId === 'string' && accountId.length > 0 && typeof policyVersion === 'string' && policyVersion.length > 0 &&
    typeof validateSnapshot === 'function' && typeof now === 'function', 'INVALID_CONFIG');
  let lastClock = -1;
  function clock() {
    const value = now();
    requireThat(Number.isSafeInteger(value) && value >= 0 && value >= lastClock && value <= Date.parse('9999-12-31T23:44:59.999Z'), 'INVALID_TIME');
    lastClock = value;
    return value;
  }
  function scope() { requireThat(broker.mode === 'live' && broker.accountId === accountId, 'WRONG_ACCOUNT'); }
  const read = id => store.getIntent(id, { now: clock() });
  async function integrity(intent) {
    requireThat(intent && intent.mode === 'live' && intent.accountId === accountId, 'WRONG_ACCOUNT');
    requireThat(await hashTradeIntent(intent) === intent.payloadHash, 'HASH_MISMATCH');
    requireThat(typeof intent.owner === 'string' && intent.owner.length > 0 && intent.approval?.decision === 'approve' &&
      intent.approval.reviewerId === intent.owner && intent.approval.payloadHash === intent.payloadHash, 'NOT_APPROVED');
    const created = timestamp(intent.createdAt), expires = timestamp(intent.expiresAt), approved = timestamp(intent.approval.approvedAt);
    requireThat(supportedLiveReviewDuration(expires - created) && created <= approved && approved < expires, 'INVALID_APPROVAL');
    // A protect-a-holding card has no order to execute: it reserves no cash,
    // buys and sells nothing, and its stop is placed through the protective
    // journal against shares already held. tradeOrderAmounts would reject it
    // anyway, but as a malformed order rather than as what it is -- so say so.
    if (isProtectCard(intent.payload)) throw new LiveExecutionError('NOT_AN_ORDER');
    try { tradeOrderAmounts(intent.payload.order); } catch { throw new LiveExecutionError('INVALID_ORDER'); }
  }
  async function freshApproval(intent) {
    await integrity(intent);
    // A stop is demanded only while policy requires one, but a stop that was
    // reviewed is still validated in full: the owner approved those exact
    // terms and the engine is the last place they can be checked.
    try{validateProtectivePlan(intent.payload,{required:protectionRequired});}catch{throw new LiveExecutionError('PROTECTION_REQUIRED');}
    requireThat(intent.policyVersion === policyVersion, 'POLICY_CHANGED');
    const current = clock(), approved = timestamp(intent.approval.approvedAt);
    // A pair leg is never judged on its own. Its parent card is what the owner
    // approved, and leg 2 may only follow a FULLY filled leg 1. The injected
    // hook owns that D1 lookup; here any doubt at all refuses (fail closed).
    let approvalLimit = approved + APPROVAL_WINDOW_MS;
    if (intent.payload?.pairLeg !== undefined) {
      const leg = intent.payload.pairLeg?.leg;
      requireThat(typeof pairLegCheck === 'function' && (leg === 1 || leg === 2), 'PAIR_UNVERIFIED');
      let verdict;
      try { verdict = await pairLegCheck(structuredClone(intent)); }
      catch (error) { throw new LiveExecutionError(typeof error?.code === 'string' && /^PAIR_[A-Z0-9_]+$/.test(error.code) ? error.code : 'PAIR_UNVERIFIED'); }
      requireThat(verdict && verdict.ok === true, 'PAIR_UNVERIFIED');
      let parentApproved;
      try { parentApproved = typeof verdict.parentApprovedAt === 'string' ? timestamp(verdict.parentApprovedAt) : verdict.parentApprovedAt; }
      catch { throw new LiveExecutionError('PAIR_UNVERIFIED'); }
      requireThat(Number.isSafeInteger(parentApproved) && parentApproved >= 0, 'PAIR_UNVERIFIED');
      if (leg === 1) requireThat(parentApproved === approved, 'PAIR_PARENT_MISMATCH');
      else {
        // Leg 2 gets a bounded ten minutes from the PARENT approval, and its
        // own approval must be that same instant, so it cannot be re-dated.
        requireThat(parentApproved === approved, 'APPROVAL_EXPIRED');
        approvalLimit = parentApproved + PAIR_LEG2_WINDOW_MS;
      }
    }
    requireThat(approved <= current && current <= approvalLimit && current < timestamp(intent.expiresAt), 'APPROVAL_EXPIRED');
    if (isRestingOrder(intent.payload)) {
      requireThat(intent.resting === true && typeof intent.restUntil === 'string' &&
        intent.restUntil === intent.approval.restUntil, 'RESTING_EXPIRY_UNVERIFIED');
      requireThat(current < timestamp(intent.restUntil), 'RESTING_EXPIRED');
    } else requireThat(intent.resting !== true && intent.restUntil == null && intent.approval.restUntil === undefined, 'RESTING_EXPIRY_UNVERIFIED');
    try {validateContextEvidence(intent.evidence,{symbol:intent.payload.order.symbol,now:current});}
    catch {throw new LiveExecutionError('CONTEXT_EXPIRED');}
    return approvalLimit;
  }
  async function save(id, patch) {
    try { return await store.finishIntent(id, { ...patch, updatedAt: new Date(clock()).toISOString() }); }
    catch { throw new LiveExecutionError('JOURNAL_UNAVAILABLE'); }
  }
  async function unknown(intent, clientOrderId, reason) {
    const amounts = tradeOrderAmounts(intent.payload.order);
    return save(intent.id, { state: 'UNKNOWN', clientOrderId, reason,
      reservedCash: amounts.reservedCash, remainingQty: amounts.remainingQty });
  }
  async function rejected(intent, clientOrderId, reason, reasonDetail) {
    // The code says what rule refused the order; the detail says on what numbers.
    // It is journalled beside the code, never folded into it: the browser reads
    // `reason` as a bare code and would hide every card if it stopped being one.
    const patch = { state: 'REJECTED', clientOrderId, reason, reservedCash: 0, remainingQty: 0 };
    if (typeof reasonDetail === 'string' && reasonDetail) patch.reasonDetail = reasonDetail;
    try { return await save(intent.id, patch); }
    catch { return unknown(intent, clientOrderId, 'RESULT_SAVE_UNCERTAIN'); }
  }

  return {
    async execute(id) {
      scope();
      const intent = await read(id);
      requireThat(intent, 'NOT_FOUND');
      requireThat(intent.mode === 'live' && intent.accountId === accountId, 'WRONG_ACCOUNT');
      if (intent.state !== 'APPROVED') return intent;
      await freshApproval(intent);
      const clientOrderId = await tradeClientOrderIdFor(intent), amounts = tradeOrderAmounts(intent.payload.order);
      let claimed;
      try {
        claimed = await store.claimIntent(id, { expectedHash: intent.payloadHash, clientOrderId,
          reservedCash: amounts.reservedCash, remainingQty: amounts.remainingQty, claimedAt: new Date(clock()).toISOString() });
      } catch { throw new LiveExecutionError('JOURNAL_UNAVAILABLE'); }
      if (!claimed) return read(id);
      let stage = 'SNAPSHOT_UNAVAILABLE';
      try {
        const snapshot = await broker.snapshot(intent.payload.order.symbol);
        stage = 'VALIDATION_FAILED';
        const validation=await validateSnapshot({ intent, snapshot, now: clock() });
        scope();
        await freshApproval(intent);
        // A simultaneous recovery may have marked the claim uncertain. That
        // state must be reconciled; it cannot authorize a fresh POST.
        const current = await read(id);
        if (current.state !== 'SUBMITTING' || current.clientOrderId !== clientOrderId) return current;
        const approvalLimit = await freshApproval(current);
        if(!await store.markDispatchStarted(id,{payloadHash:current.payloadHash,now:clock()}))return read(id);
        // No awaited work may occur between this final deadline check and the
        // one permitted POST. Journal/crypto latency cannot age validated data.
        requireThat(Number.isSafeInteger(validation?.validUntil),'STALE_DATA');
        const deadline=Math.min(validation.validUntil,Date.parse(current.evidence.validUntil),timestamp(current.expiresAt),approvalLimit);
        requireThat(Number.isSafeInteger(deadline)&&clock()<deadline,'STALE_DATA');
      } catch (error) {
        const current = await read(id);
        if (current.state !== 'SUBMITTING' || current.clientOrderId !== clientOrderId) return current;
        return rejected(intent, clientOrderId, safeReason(error, stage), error?.detail);
      }
      const order = intent.payload.order;
      let response;
      try {
        response = await broker.submitLimitOrder({ symbol: order.symbol, side: brokerSide(order.side), qty: order.qty,
          limit_price: order.limitPrice, type: 'limit', time_in_force: order.timeInForce, extended_hours: false, client_order_id: clientOrderId });
      } catch (error) {
        if (error?.outcome === 'REJECTED' || error?.outcome === 'NOT_SUBMITTED') return rejected(intent, clientOrderId, 'BROKER_REJECTED');
        return unknown(intent, clientOrderId, 'SUBMISSION_UNCERTAIN');
      }
      try { return await save(id, outcome(response, intent, clientOrderId)); }
      catch (error) { return unknown(intent, clientOrderId, safeReason(error, 'RESULT_UNCERTAIN')); }
    },

    async audit(id) {
      scope();const intent=await read(id);requireThat(intent,'NOT_FOUND');await integrity(intent);
      const clientOrderId=await tradeClientOrderIdFor(intent);requireThat(intent.clientOrderId===clientOrderId,'BROKER_MISMATCH');
      const response=await broker.getOrderByClientId(clientOrderId);
      const checkedAt=new Date(clock()).toISOString(),localRejection=localPreDispatchRejection(intent);
      let observation,discrepancy=true,notionalCents=null;
      if(!response){
        observation=localRejection?{kind:'not_submitted',code:'LOCAL_PREFLIGHT_REJECTED',reason:intent.reason}:{kind:'missing',code:'ORDER_NOT_FOUND'};
        discrepancy=!localRejection;
      }
      else try {
        const result=outcome(response,intent,clientOrderId);
        const norm=value=>value==null?null:String(value).replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');
        notionalCents=filledNotionalCents(intent.payload.order,response.filled_qty,response.filled_avg_price);
        observation={kind:'order',brokerOrderId:result.brokerOrderId,state:result.state,filledQty:norm(response.filled_qty),filledAveragePrice:result.filledQty>0?norm(response.filled_avg_price):null,notionalCents};
        discrepancy=localRejection||result.state!==intent.state||result.filledQty!==intent.filledQty||
          (intent.filledAveragePrice!==null&&observation.filledAveragePrice!==norm(intent.filledAveragePrice));
      }catch(error){observation={kind:'invalid',code:safeReason(error,'BROKER_MISMATCH')};}
      const audit=await store.recordExecutionAudit(id,{observation,discrepancy,notionalCents,now:clock()});
      // Audit rows deduplicate observations. checkedAt records this particular
      // fresh lookup rather than falsely refreshing the immutable observedAt.
      return {intent,audit:{...audit,checkedAt}};
    },

    async reconcile(id) {
      scope();
      const intent = await read(id);
      requireThat(intent, 'NOT_FOUND');
      requireThat(intent.mode === 'live' && intent.accountId === accountId, 'WRONG_ACCOUNT');
      if (!ACTIVE.has(intent.state)) return intent;
      // Active orders remain reconcilable after review expiry or policy change.
      await integrity(intent);
      const clientOrderId = await tradeClientOrderIdFor(intent);
      requireThat(intent.clientOrderId === clientOrderId, 'BROKER_MISMATCH');
      try {
        const response = await broker.getOrderByClientId(clientOrderId);
        if (!response) return unknown(intent, clientOrderId, 'ORDER_NOT_FOUND_REQUIRES_RECONCILIATION');
        return await save(id, outcome(response, intent, clientOrderId));
      } catch (error) { return unknown(intent, clientOrderId, safeReason(error, 'RECONCILIATION_UNAVAILABLE')); }
    }
  };
}

// Shared strict observation parser; this grants no submission capability.
export {outcome as observeLiveOrder};
