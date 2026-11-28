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
  [/\b900000\b/,'the quote freshness budget'],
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
