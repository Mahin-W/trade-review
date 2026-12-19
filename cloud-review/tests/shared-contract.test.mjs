import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import * as contract from '../public/review-contract.js';

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const sources=[...readdirSync(new URL('../src',import.meta.url)).filter(f=>f.endsWith('.mjs')).map(f=>'src/'+f),'public/app.js'];
// Numeric budgets are only ambiguous outside these files: the same number can
// legitimately mean something else elsewhere (an intent expiry, say). These are
// the modules that implement the shared worker/browser contract.
const contractFiles=['src/context-proof.mjs','src/freshness.mjs','src/history-window.mjs','src/portfolio-history.mjs','src/holding-history.mjs','src/live-risk.mjs','src/worker.mjs','public/app.js'];

test('values both sides depend on live only in the shared contract',()=>{
 // Each pattern is a rule the worker enforces and the browser re-checks. When
 // one side was written out by hand it drifted on 2026-11-19 and silently hid
 // valid trade cards, so a literal copy outside the contract fails here.
 // Structural copies are unambiguous wherever they appear.
 const structural=[
  [/\['1H','1D','1W','1M','3M','1Y','5Y'\]/,'the history range list'],
  [/'1D':'5Min'/,'a range-to-timeframe map']
 ];
 // Numeric budgets are checked only in the modules that implement the contract.
 const numeric=[
  [/\b900000\b/,'the legacy quote freshness budget'],
  [/\b1800000\b/,'the quote freshness budget'],
  [/\b604800000\b/,'the daily baseline lookback'],
  [/window===120000|=== *issued\+120000|\[120000,600000\]/,'the context creation window'],
  [/duration===900000|\[900000,1800000,3600000\]/,'the supported review durations']
 ];
 for(const file of sources){
  const text=read(file);
  const patterns=[...structural,...(contractFiles.includes(file)?numeric:[])];
  for(const [pattern,what] of patterns){
   assert.equal(pattern.test(text),false,`${file} hard-codes ${what}. Import it from public/review-contract.js instead.`);
  }
 }
});

test('the 90-minute review lifetime and every legacy deadline are supported, and nothing in between',() => {
 assert.equal(contract.LIVE_REVIEW_MILLISECONDS,5400000);
 assert.deepEqual([...contract.SUPPORTED_REVIEW_DURATIONS],[900000,1800000,3600000,5400000]);
 for(const ms of [900000,1800000,3600000,5400000])assert.equal(contract.supportedLiveReviewDuration(ms),true,String(ms));
 for(const ms of [0,600000,4500000,5400001,7200000])assert.equal(contract.supportedLiveReviewDuration(ms),false,String(ms));
 assert.equal(contract.QUOTE_MAX_AGE_MS,1800000,'quote freshness is 30 minutes');
 assert.equal(contract.SYSTEM_MAX_AGE_MS,10000,'account and clock freshness stay at 10 seconds');
 assert.ok(contract.PREFLIGHT_REJECTIONS.includes('PAIR_EXIT_STOP_LIVE'));
});
test('the contract stays internally consistent', () => {
 assert.ok(contract.SUPPORTED_CREATE_WINDOWS.includes(contract.CREATE_WINDOW_MILLISECONDS));
 assert.ok(contract.SUPPORTED_REVIEW_DURATIONS.includes(contract.LIVE_REVIEW_MILLISECONDS));
 // A proof must still be usable for creation while it is inside its review
 // window, and a quote must be bindable for the whole creation window.
 assert.ok(contract.CREATE_WINDOW_MILLISECONDS <= Math.min(...contract.SUPPORTED_REVIEW_DURATIONS));
 assert.ok(contract.CREATE_WINDOW_MILLISECONDS <= contract.QUOTE_MAX_AGE_MS);
 assert.ok(contract.SYSTEM_MAX_AGE_MS < contract.QUOTE_MAX_AGE_MS);
 for(const range of contract.HISTORY_RANGES){
  assert.ok(contract.PORTFOLIO_FRAMES[range],`${range} needs a portfolio frame`);
  assert.ok(contract.HOLDING_FRAMES[range],`${range} needs a holding frame`);
 }
 assert.ok(contract.INTRADAY_RANGES.every(range=>contract.HISTORY_RANGES.includes(range)));
});

test('every published risk limit satisfies the ceiling the browser checks it against',async()=>{
 // The browser re-verifies the trading status before it will populate its
 // inbox. On 2026-11-26 the server's dailyTurnoverPercent was raised to 150
 // while public/app.js still hard-coded "<=120", so validTrading rejected every
 // status payload, state.intents was never populated, and EVERY proposal became
 // invisible behind a generic "could not be verified" message. A real pending
 // ILMN exit sat unseen for a full session. The ceiling lives in the shared
 // contract now; this fails if either side moves past the other again.
 const {LIVE_POLICY}=await import('../src/live-risk.mjs');
 const {effectiveLivePolicy}=await import('../src/transition-policy.mjs');
 for(const key of ['dailyTurnoverPercent','initialTurnoverPercent','restingTurnoverPercent']){
  const value=LIVE_POLICY[key];
  if(value===undefined)continue;
  assert.ok(contract.withinTurnoverCeiling(value),
   `LIVE_POLICY.${key} is ${value}, past the browser ceiling of ${contract.MAX_DAILY_TURNOVER_PERCENT}; the browser would hide every card.`);
 }
 for(const key of ['grossPercent','namePercent','sectorPercent','slicePercent']){
  const value=LIVE_POLICY[key];
  assert.ok(Number.isFinite(value)&&value>0&&value<=contract.MAX_ALLOCATION_PERCENT,
   `LIVE_POLICY.${key} is ${value}; the browser bounds it at ${contract.MAX_ALLOCATION_PERCENT}.`);
 }
 // The temporary transition policy publishes its own limits through the same
 // status payload, so it is held to the same ceiling.
 const base=effectiveLivePolicy({},Date.now());
 assert.ok(contract.withinTurnoverCeiling(base.dailyTurnoverPercent));
 // A hand-written ceiling in the browser is what drifted; it must not return.
 assert.doesNotMatch(read('public/app.js'),/dailyTurnoverPercent\s*[<>]=?\s*\d+/,
  'public/app.js must use the shared ceiling, not a literal comparison.');
});

test('the owner-cancellable protection states live only in the contract',()=>{
 // The render gate, the click handler beneath it and the server gate each held
 // their own copy of this state list. On 2026-11-27 two were widened to let the
 // owner clear a stop the broker had moved (UNKNOWN + PROTECTION_MISMATCH) and
 // the click handler was missed, so the control rendered, the tap returned on a
 // stale list, and no request was ever sent -- a button that did nothing while
 // NEE's unapproved stop kept every buy blocked. One definition, three callers.
 // The working-state pair legitimately appears elsewhere for other decisions
 // (cancelling a parent order, reservation invariants, coverage accounting), so
 // the rule is scoped to the thing that drifted: deciding cancellability from a
 // hand-written reason comparison, and the two consumers using the predicate.
 for(const file of ['public/app.js','src/live-trading.mjs']){
  const text=read(file);
  assert.doesNotMatch(text,/reason\s*===?\s*'PROTECTION_MISMATCH'/,
   `${file} compares reason to a literal. Use cancellableProtection from public/review-contract.js.`);
  assert.match(text,/cancellableProtection/,
   `${file} must decide cancellability through the shared predicate.`);
 }
 const child={state:'UNKNOWN',reason:contract.PROTECTION_MISMATCH_REASON};
 assert.equal(contract.cancellableProtection(child),true,'a broker-moved stop must stay cancellable');
 for(const state of contract.WORKING_PROTECTION_STATES){
  assert.equal(contract.cancellableProtection({state}),true,`${state} must be cancellable`);
 }
 // Fail closed everywhere else: an uncertain lookup is not licence to cancel,
 // and a settled order must not be cancelled twice.
 assert.equal(contract.cancellableProtection({state:'UNKNOWN',reason:'PROTECTION_LOOKUP_UNCERTAIN'}),false);
 assert.equal(contract.cancellableProtection({state:'UNKNOWN'}),false);
 for(const state of ['CLAIMED','FILLED','CANCELED','EXPIRED','REJECTED']){
  assert.equal(contract.cancellableProtection({state,reason:contract.PROTECTION_MISMATCH_REASON}),false,`${state} must not be cancellable`);
 }
 assert.equal(contract.cancellableProtection(undefined),false);
 assert.equal(contract.cancellableProtection(null),false);
});

test('every pre-POST refusal code is in the shared list, and the list is the only copy',()=>{
 // A refusal raised before the one permitted broker POST cannot have left an
 // order behind. That is decided from the reason, because a null dispatch
 // timestamp is NOT proof on its own -- legacy rows predate the column and a
 // generic BROKER_REJECTED means the POST did happen. So the list's
 // completeness is load-bearing, and it was incomplete: five codes server-side,
 // only three in the browser. CFR was correctly refused ASSET_UNAVAILABLE on
 // 2026-11-30, the audit read that as a real ORDER_NOT_FOUND, and that single
 // row blocked EVERY new proposal on the account -- with the acknowledge
 // control gated on the same list, so there was no owner exit from it either.
 // This reads live-risk.mjs so a new check cannot silently fall off the list.
 // The code is the first quoted UPPER_CASE string in the call, whatever the
 // condition before it contains. The old pattern allowed at most one comma
 // before the code, so INSUFFICIENT_CASH -- behind Math.min(cash,...) -- and
 // TRANSITION_INVENTORY were never checked, and both were missing.
 const raised=[...read('src/live-risk.mjs').matchAll(/(?:check|fail)\([^;]*?'([A-Z][A-Z0-9_]{3,})'/g)].map(m=>m[1]);
 assert.ok(raised.length>=30,'expected to find the validator refusal codes');
 for(const code of new Set(raised))
  assert.ok(contract.PREFLIGHT_REJECTIONS.includes(code),
   `live-risk.mjs can raise ${code} before the POST, but PREFLIGHT_REJECTIONS omits it; that refusal would be recorded as a missing broker order and block every new proposal.`);
 // The worker's own snapshot, gate and pacing checks run between the claim and
 // markDispatchStarted as well. Scanning only live-risk.mjs missed them, and an
 // ACCOUNT_CHANGED refusal was audited as a missing order on 2026-12-16.
 const worker=read('src/live-trading.mjs');
 const region=(start,end)=>{const a=worker.indexOf(start),b=worker.indexOf(end,a+1);assert.ok(a>=0&&b>a,`live-trading.mjs region ${start} moved`);return worker.slice(a,b);};
 const preDispatch=[region('function material(','\nfunction cents('),region(' const requireGates=',' const client='),
  region(' async function requireCritical(',' async function recordReconciliation('),region(' async function pacing(','\n }\n'),
  region(' async function restingOrderIds(',' function engine('),region(' function engine(',' async function recoveryJournal(')].join('\n');
 const workerRaised=[...preDispatch.matchAll(/fail\('([A-Z][A-Z0-9_]{3,})'/g)].map(m=>m[1]);
 assert.ok(workerRaised.includes('ACCOUNT_CHANGED')&&workerRaised.includes('RECONCILIATION_STALE'),'expected to find the worker pre-dispatch codes');
 for(const code of new Set(workerRaised))
  assert.ok(contract.PREFLIGHT_REJECTIONS.includes(code),
   `live-trading.mjs can raise ${code} before the POST, but PREFLIGHT_REJECTIONS omits it; that refusal would be recorded as a missing broker order and block every new proposal.`);
 // The engine re-checks the approval after the claim, before the POST. An
 // integrity failure is deliberately left out: a tampered row stays a lock.
 const engineSrc=read('src/live-execution.mjs'),fa=engineSrc.indexOf('async function freshApproval('),faEnd=engineSrc.indexOf('\n  }\n',fa);
 assert.ok(fa>=0&&faEnd>fa,'freshApproval moved');
 const approvalCodes=[...engineSrc.slice(fa,faEnd).matchAll(/(?:requireThat\([^;]*?|LiveExecutionError\()'([A-Z][A-Z0-9_]{3,})'/g)].map(m=>m[1]);
 assert.ok(approvalCodes.includes('APPROVAL_EXPIRED'),'expected the approval freshness code');
 for(const code of new Set(approvalCodes))assert.ok(contract.PREFLIGHT_REJECTIONS.includes(code),`freshApproval can raise ${code} before the POST, but PREFLIGHT_REJECTIONS omits it.`);
 // The module that makes the safety decision must hold no list of its own.
 assert.doesNotMatch(read('src/live-execution.mjs'),/'WIDE_QUOTE'/,
  'src/live-execution.mjs keeps its own rejection-reason list. Use the shared contract.');
 for(const file of ['public/app.js','src/live-execution.mjs'])
  assert.match(read(file),/localPreflightRejection/,`${file} must decide this through the shared predicate.`);
 // public/app.js still names quote reasons, for per-reason wording and the
 // retry affordance. That is presentation, not the no-submission decision --
 // but it must stay a subset, or it would explain a refusal the contract does
 // not consider pre-POST at all.
 for(const quoteReason of [...read('public/app.js').matchAll(/'(WIDE_QUOTE|PRICE_MOVED|STALE_DATA|RESTING_MARKETABLE|RESTING_EXPIRED)'/g)].map(m=>m[1]))
  assert.ok(contract.PREFLIGHT_REJECTIONS.includes(quoteReason),`${quoteReason} is explained in the browser but is not a pre-POST reason.`);
 const sent={state:'REJECTED',reason:'ASSET_UNAVAILABLE',dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,
  filledQty:0,reservedCash:0,remainingQty:0,filledAveragePrice:null,filledNotionalCents:null};
 for(const reason of ['ASSET_UNAVAILABLE','WIDE_QUOTE','PRICE_MOVED','STALE_DATA','RESTING_MARKETABLE','RESTING_EXPIRED','PROTECTION_UNRESOLVED','PACING_WINDOW','MARKET_CLOSED','ACCOUNT_CHANGED','RECONCILIATION_STALE'])
  assert.equal(contract.localPreflightRejection({...sent,reason}),true,`${reason} is refused before the POST`);
 // A reason that is not provably pre-POST stays unresolved, however clean the
 // row looks. This is the safety property the reason list exists for.
 for(const reason of ['BROKER_REJECTED','SUBMISSION_UNCERTAIN','RESULT_UNCERTAIN','OPERATOR_CONFIRMED_NOT_DISPATCHED',undefined,null,''])
  assert.equal(contract.localPreflightRejection({...sent,reason}),false,`${String(reason)} must stay unresolved`);
 // Every hint of a dispatch or a fill keeps it unresolved: fail closed.
 for(const [field,value] of [['dispatchStartedAt','2026-11-30T15:21:19.000Z'],['brokerOrderId','broker-1'],['brokerStatus','new'],
  ['filledQty',1],['reservedCash',10],['remainingQty',1],['filledAveragePrice','84.46'],['filledNotionalCents','100']])
  assert.equal(contract.localPreflightRejection({...sent,[field]:value}),false,`${field} present must stay unresolved`);
 for(const state of ['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED'])
  assert.equal(contract.localPreflightRejection({...sent,state}),false,`${state} is not a local refusal`);
 assert.equal(contract.localPreflightRejection(undefined),false);
 assert.equal(contract.localPreflightRejection(null),false);
});
