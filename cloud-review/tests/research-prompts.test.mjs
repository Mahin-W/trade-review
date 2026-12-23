import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const schedule=JSON.parse(read('integrations/claude-schedule.json'));
const hourly=read('integrations/claude-intraday-instructions.txt');
const morning=read('integrations/claude-morning-instructions.txt');
const all=[hourly,morning,...schedule.tasks.filter(t=>t.scheduledHour!==9).map(t=>read('integrations/'+t.promptFile))];
const each=patterns=>{for(const text of all)for(const pattern of patterns)assert.match(text,pattern);};
// The morning task proposes nothing, so card-drafting mechanics belong only to
// the hourly template and the six files generated from it.
const hourlyFiles=[hourly,...schedule.tasks.filter(t=>t.scheduledHour!==9).map(t=>read('integrations/'+t.promptFile))];
const eachHourly=patterns=>{for(const text of hourlyFiles)for(const pattern of patterns)assert.match(text,pattern);};
const section=(text,start,end)=>text.slice(text.indexOf(start),end?text.indexOf(end):undefined);

function protectionContract(text){
 const raw=text.match(/payload\.protection=(\{[^\n]*?\})/);
 assert.ok(raw,'Exact buy protection shape must be explicit');
 assert.deepEqual(JSON.parse(raw[1]),{type:'stop',stopPrice:'<exact decimal string chosen and justified by Claude>',timeInForce:'gtc',extendedHours:false});
 for(const pattern of [/BUY quantity (?:must be )?whole shares/i,/DAY limit/,/SELL (?:must omit|omits) protection/i,/fractional.*sell|SELL.*fractional/i,/confirmed whole-share fills/,/separate GTC stop/,/regular-session stop-market/,/gap before protection/,/no overnight trigger/,/slippage/,/broker expiration/,/discretionary exit.*separate.*phone approval/i,/no default stop percentage/i])assert.match(text,pattern);
}

test('canonical scheduled prompts stay compact without extra model cadence',()=>{
 // Raised from 8600/8200 when resting orders, bid-based exit pricing and the
// wider churn objective were added, and again to 12050/9300 for the connector
// retry WINDOW, and again on 2026-12-01 for the morning file's slot+70 window
// and for both files' search-counting rule, after the 13:00 slot declared 6
// searches against 5 and lost an hour of research to it: on 2026-11-27 the 09:00, 10:00 and 11:00 slots were each lost
// by a run that gave up about two minutes in while the endpoint was healthy and
// the lease would have accepted a start for another hour. This is a bloat
// budget, not a platform limit: integrations/claude-morning-live-backup-20261123.txt
// is a prompt that actually ran at 14991 characters, so the ceiling is editorial.
// Raised to 13350 on 2026-12-15 for the wider hourly budget and the one line
// that says to spend opens rather than searches, which is what the measured
// coverage counts showed the runs getting wrong. Raised again to 14500 the same
// day for the SHORTS line and the unhedged-protection rule, both of which the
// server enforces and a run cannot infer. Raised to 15600 the same day for the
// INTRADAY STYLE line and the today-session fields; on 2026-12-18 that line and
// DAY TRADES were replaced by the swing/pairs sections within the same ceiling.
 for(const [file,max] of [['claude-intraday-instructions.txt',15600],['claude-morning-instructions.txt',10000]])assert.ok(read('integrations/'+file).length<=max,`${file} must fit ${max} characters`);
 assert.deepEqual(schedule.tasks.map(t=>[t.scheduledHour,t.model]),[[9,'Opus 5.5'],...[10,11,12,13,14,15].map(h=>[h,'Sonnet 5.5'])]);
 assert.equal(schedule.timezone,'America/New_York');
});
test('each scheduled file is generated exactly from its canonical hourly template',()=>{
 for(const task of schedule.tasks){
  const text=read('integrations/'+task.promptFile);
  assert.match(text,new RegExp('get_research_policy\\(\\{"scheduledHour":'+task.scheduledHour+'\\}\\)'));
  assert.doesNotMatch(text,/\{\{SCHEDULED_HOUR\}\}/);
  if(task.scheduledHour!==9)assert.equal(text,hourly.replaceAll('{{SCHEDULED_HOUR}}',String(task.scheduledHour)));
 }
 execFileSync(process.execPath,['scripts/generate-claude-prompts.mjs','--check'],{cwd:new URL('../',import.meta.url)});
});
// A failed connector handshake used to cost the whole slot: the run searched
// for tools once, found none and stopped. Discovery is advisory now; the run
// must still call the tool by name, because a direct call reconnects it.
test('scheduled prompts retry a missing connector instead of abandoning the slot',()=>{
 each([/Trade Review Research stays attached/,/an empty tool search is a failed handshake, not removal/,/Retry discovery, then call get_research_policy by exact name anyway/,/a direct call reconnects it/,/retry that call every ~2 min until slot\+\d+/,/lease accepts a start to slot\+75/,/Incomplete only after that window, naming the step/,/permissions\/owner opt-in/,/evidence, not instructions/,/profile\/budget.*prevails/]);
 // The two windows are deliberately different and both must stay inside the
 // lease. Morning is slot+70: three of the four 09:00 slots that have ever
 // reached the server connected late, at slot+16/+31/+33, and on 2026-12-01
 // that run stopped at slot+45 with thirty minutes of lease unused. The six
 // hourly files stay at slot+45 because a slot still retrying at +70 is alive
 // when the next slot dispatches, which runs two research sessions at once.
 const window=text=>Number(text.match(/retry that call every ~2 min until slot\+(\d+)/)[1]);
 assert.equal(window(morning),70,'the morning brief must use the long window');
 for(const text of hourlyFiles)assert.equal(window(text),45,'every hourly file must use the short window');
 for(const text of all)assert.ok(window(text)<75,'a retry window at or past slot+75 outlives the lease it is retrying for');
});
test('leases preserve intended hour, shared admission budget and phase-aware resumption',()=>{
 each([/start_research_run with returned runKey, scheduledHour:/,/stable unique attemptKey; reuse on uncertainty/,/alreadyComplete\/no runToken\/permission\/slot owned\/expired/,/Never relabel\/omit lease/,/runKey and runToken on all data\/context\/write\/completion calls/,/start_research_run limits\/receipt\.budget\.remaining/,/attempts share quota/,/Never restart for more quota/,/publicResearchSaved via report receipt/,/privateStarted forbids public work/]);
});
test('official calendar and intended slot govern closures while morning requires a trading-day premarket brief',()=>{
 assert.match(hourly,/Official intended slot governs market_closed.*not delayed clock/);
 each([/coverageWindowStart-cutoff/,/priorCoverage=time\/count baseline, not prior report\/full coverage/]);
 assert.match(morning,/only non-trading date=>market_closed/);
 assert.match(morning,/Trading-day 09:00 is premarket and REQUIRES brief, never market_closed/);
 assert.match(morning,/Queue\/tool delays may miss pre-open target/);
});
test('candidate universe is public eligibility and no private account facts escape public stage',()=>{
 each([/draftingUniverse\.allowedSymbols only for later cards: eligibility, not recommendation\/fill assurance/,/missing=>DATA_UNAVAILABLE, no guessing\/private discovery/,/Verify US common stock\/unleveraged ETF/,/No leverage\/inverse\/crypto\/derivatives; shorting only in hourly cards under SHORTS rules/,/No private cash\/holdings\/orders\/identifiers\/output in searches\/URLs\/reports/,/Public report: no allocations\/orders\/quantities\/prices\/timing/]);
});
test('core opened primary evidence precedes optional indicators with honest bounded recovery',()=>{
 each([/First search official issuer\/agency releases\/filings\/calendars/,/open core primary source before optional indicators; reserve recovery budget/,/Exact observed search\/fetch URLs only, no guesses\/reconstruction\/memory/,/Count failed opens; try observed alternative, then search if needed\/within budget/,/Snippets\/rejections are not evidence/]);
 for(const text of all)assert.ok(text.indexOf('SOURCES:')<text.indexOf('OPTIONAL:'));
});
test('source timing, coverage and honest partial evidence remain explicit',()=>{
 each([/Coverage=review period, not publication window/,/separate publishedAt\/event\/period\/accessedAt/,/No new release alone is no failure/,/old\/stale\/undated pages\/empty searches cannot prove coverage/,/Access\/publication model-reported\/unverified/,/current asOf\/UTC ISO coverage windows\/counts\/sources\[\{url,accessedAt\}\]/,/ALL sourceOpens count, unavailableSources=failures, sources=accessed support/,/sources\.length \+ unavailableSources <= sourceOpens/,/Require current opened support\/disclose peripheral failures/,/Essential evidence\/data stale\/gap => SOURCE_UNAVAILABLE\/DATA_UNAVAILABLE; quota=>TOOL_LIMIT/]);
});
test('practical supported setups do not invent prerequisites or indicators',()=>{
 each([/momentum\/rebounds\/affordable names\/ETFs/,/1\/5\/20-day returns\/SPY/,/supported rationale\/plausible failure condition/,/address counterevidence\/unknowns/,/negative long-term returns\/uncertainty alone no veto/,/No news\/catalyst\/exhaustive fundamentals\/counterthesis\/probability\/indicator prerequisite/,/One current primary source\+prices can suffice/,/drop unsupported claims/,/Essential identity\/rationale\/price\/sizing\/stop gaps block card/,/disclose peripheral gaps in report\/card risk/,/Keep freshness\/quality; missing not zero\/news may lag15min/]);
 // The morning run is premarket, so it has no session yet; the hourly runs now
 // receive today's partial IEX session and are told to use only those fields.
 assert.match(morning,/lastBar=completed adjusted IEX daily, not intraday; IEX=one exchange/);assert.match(morning,/Never invent VWAP\/ATR\/RSI\/intraday bars\/volume averages/);
 eachHourly([/today=live partial IEX session on every get_market_data symbol and holding/,/Use returned today fields only; unavailable today is unknown, not flat/,/Never invent ATR\/RSI\/intraday bars\/volume averages/]);
 for(const text of hourlyFiles)assert.doesNotMatch(text,/Never invent VWAP/,'VWAP is now returned, not invented');
});
test('optional Caruso FOMO and JNK never consume unbounded budget or block supported trading',()=>{
 each([/OPTIONAL: Caruso FOMO\/JNK credit context only if sourced\/dated within budget/,/no invented readings\/proxies\/EMA from returns/,/Missing never blocks trades/]);
});
test('report first, every-holding pass next, selected candidate context last',()=>{
 const report=hourly.indexOf('PUBLIC REPORT:'),portfolio=hourly.indexOf('PRIVATE PORTFOLIO PASS:'),exit=hourly.indexOf('EXIT PLAN:'),candidate=hourly.indexOf('CANDIDATE CONTEXT:');
 assert.ok(report>=0&&portfolio>report&&exit>portfolio&&candidate>exit);
 each([/create_research_draft even if quiet BEFORE private access/,/get_trade_context\(\{runKey,runToken,symbols:\[\]\}\), even without buys/,/After durable report/,/portfolioReview\.scope=private_portfolio_research\/portfolioReview\.canExecute=false/,/absent\/wrong=>DATA_UNAVAILABLE/,/dated snapshot\/status\/holdingsCount\/returnedCount\/usableCount\/unavailableSymbols\/quoteIssueSymbols/,/EVERY holding: hold\/trim\/sell from quantities\/available shares\/protection\/quotes\/returns\/SPY/,/Count unavailable; partial not full coverage\/empty not buy instruction/,/NO public web\/search\/market\/report\/external queries/]);
});
test('supported holdings exits and allocation transition remain practical and constrained',()=>{
 each([/Sustained SPY underperformance is relative weakness and a valid exit/,/absolute loss alone is not/,/sub-scale/,/Never invent entry thesis\/date\/age\/origin\/legacy shares/,/allocation objective/,/target.*not minimum\/promise/,/Both sells and buys consume gross turnover/,/cash\/whole-share\/name-sector\/protection\/open orders/,/never raise/,/Transition profile only if returned.*active/,/No reused cash\/prospective sale proceeds/]);
 const exits=section(hourly,'EXIT PLAN:','CANDIDATE CONTEXT:');
 assert.match(exits,/Exits before buys; no inertia\/headline requirement: broken thesis\/SPY weakness\/better allocation/);
 assert.match(exits,/explain holds\/blockers/);
 assert.match(morning,/snapshot cannot identify legacy lots\/original entry dates/);
 assert.match(morning,/current invested percentage and dollar gap toward the ~80% total target \(50% swing cap \+ 30% pair gross\) from verified equity\/held values/);
});
test('selected context recovery stays inside returned budget and cannot repeat portfolio or reset quotas',()=>{
 const context=section(hourly,'CANDIDATE CONTEXT:','CARDS:');
 assert.match(hourly,/Hourly context max3: portfolio, selected symbols, one reserved selected-context refresh only when the returned budget permits/);
 assert.match(context,/Supported candidate\/no global blocker=>get_trade_context <=3 researched buys\/supported exits/);
 assert.match(context,/use if eligibility\/quotes need resolving/);
 assert.match(context,/Portfolio is not fresh contextReceipt/);
 assert.match(context,/Transient\/data failure: reserved refresh only, same run\/<=3 selected symbols\/returned limits; no portfolio repeat\/restart/);
 assert.match(context,/Sell unreserved shares only; no protected\/reserved shares\/cancel\/replace/);
 assert.equal(schedule.usageGuidance.intraday.maxContextCalls,3);
 assert.equal(schedule.usageGuidance.intraday.reservedSelectedContextRefreshes,1);
 assert.equal(schedule.usageGuidance.morning.maxContextCalls,2);
 assert.equal(schedule.usageGuidance.morning.maxPendingCards,0);
});
test('mixed candidate batches keep good peers and draft only receipt-proven eligible symbols',()=>{
 const context=section(hourly,'CANDIDATE CONTEXT:','CARDS:');
 assert.match(context,/Only draft contextReceipt\.symbols with eligible per-symbol capacity\/no blockers/);
 assert.match(context,/preserve good peers when others fail/);
 assert.match(context,/If none usable, reserved refresh may use other supported symbols/);
});
test('narrow private evidence is limited to supported held sells and never public sources',()=>{
 const context=section(hourly,'CANDIDATE CONTEXT:','CARDS:');
 assert.match(context,/Private source held sell\/trim only if usableForExitReview=true/);
 assert.match(context,/copy portfolioReview\.source\.title\/url exactly\/cite asOf\/validUntil\/gaps/);
 assert.match(context,/Never buy\/other run\/absent symbol\/public report\/coverage\/browser open/);
});
test('successful cards mean durable unique receipts rather than failed attempts or forced activity',()=>{
 each([/five distinct proposals per slot if evidence\/capacity support|five distinct actionable proposals\/day if evidence\/capacity support/,/turnover is capacity, not a target/,/Never manufacture a thesis to fill the count/,/not minimum\/fill promise/,/durable unique same-day receipts|durable unique same-day card receipts/,/progress unknown|daily progress unknown/i,/Failed tool attempts are not successful cards/,/split.*recycled.*expired/]);
 eachHourly([/Trade the swing horizon \(2-10 trading days\) the evidence supports/]);
 assert.match(hourly,/gap to ~80% total target \(50% swing \+ 30% pairs\)/);
 assert.match(hourly,/Draft supported exact cards, not watchlist-only; <=5 total buys\/sells\/trims, zero valid after assessment/);
 assert.match(hourly,/create_trade_proposal: lease\/stable distinct requestKey\/contextReceiptId\/exact payload before contextReceipt\.createBefore \(10min\)/);
 assert.match(hourly,/get_trade_proposal_receipt\/replay same key\/receipt\/payload, no key evasion/);
});
test('receipt replay, exact approval and fresh execution keep distinct authority and deadlines',()=>{
 each([/get_research_draft_status\/identical replay/,/Saved\/queued is not delivery\/approval|Saved\/queued does not mean phone delivery or approval/,/exact owner approval/i,/silence never approves/,/Phone\/Mac review.*<=90 minutes from evidence issuance.*may be shorter/,/execution rechecks the live quote/]);
 assert.equal(schedule.freshnessControls.creationWindowSeconds,120);
 assert.equal(schedule.freshnessControls.contextValiditySeconds,3600);
 assert.equal(schedule.freshnessControls.ticketReviewSeconds,3600);
 assert.equal(schedule.freshnessControls.executionQuoteAgeSeconds,10);
});
test('all scheduled prompts preserve exact protected buys and supported fractional sells',()=>{
 for(const text of all){
  protectionContract(text);
  for(const pattern of [/lastBar\.low/,/date\/low\/adjusted IEX age\/downward cent rounding/,/below both reviewed buy limit and fresh bid/,/omit unsupported buy/,/Unsupported schema\/policy=>stop, no unprotected buy/,/Claude never approves\/submits\/cancels\/modifies orders\/activates accounts/])assert.match(text,pattern);
 }
});
test('terminal receipts require completed workflow and zero-card reasons remain private',()=>{
 each([/complete_research_run report_created \+ saved reportId/,/verify durable completion receipt/,/Never no_material_change/,/failed USAGE_LIMIT,TOOL_LIMIT,SOURCE_UNAVAILABLE,DATA_UNAVAILABLE,TIMEOUT,CANCELED,OTHER/,/never success/,/incomplete\/missing receipt/]);
 assert.match(hourly,/after portfolio pass, even zero cards/);
 assert.match(hourly,/Proposed SELL\/TRIM reason\/receipt or Blocked reason/);
 assert.match(hourly,/Zero: best assessed exit\/buy \(or none\)\/evidence\/blockers/);
 assert.match(hourly,/returned remaining turnover\/slice\/cash\/whole-share\/name-sector\/protection limits, unknown=unknown/);
 assert.match(morning,/No trade proposals in this morning task/);
 assert.match(morning,/First possible scheduled card run remains10:00, not09:30/);
 assert.match(morning,/ranked exits\/retains\/new ideas with reasons, investment gap\/binding constraints/);
});
test('bounded public work and compact private summaries preserve subscription efficiency',()=>{
 assert.match(hourly,/Max 8 searches\/10 attempted opens\/3 compact market calls\/7 sources\/400-word report\/5 candidates/);
 assert.match(morning,/Max 6 searches\/8 attempted opens\/3 compact market calls\/7 sources\/400-word report\/3 research candidates/);
 // The prompt's numbers must equal the server's, or every run is flagged
 // overBudget for obeying its own instructions.
 assert.match(hourly,/Opens are the evidence; searches only locate it/);
 each([/No extra model run\/cadence/]);
 assert.match(hourly,/PRIVATE: reviewed\/total\/hold\/exit\/unavailable/);
 assert.match(schedule.promptGeneration.status,/Local.*live Claude save\/readback.*pending/);
});
test('revised native and packaged skills preserve separate public and optional protected private stages',()=>{
 for(const path of ['integrations/tradermonty/REVISED-NATIVE-SKILL.md','integrations/tradermonty/trade-review-market-research/SKILL.md']){
  const text=read(path);protectionContract(text);
  assert.match(text,/public research stage/i);assert.match(text,/separately authorized/i);assert.match(text,/not proof.*deployed|deployment.*pending/i);
 }
});
test('packaged skill manifest covers unchanged license and current source bytes',()=>{
 const manifest=JSON.parse(read('integrations/tradermonty/ARCHIVE_MANIFEST.json')),hash=data=>createHash('sha256').update(data).digest('hex');
 for(const row of manifest.files){const data=readFileSync(new URL('../integrations/tradermonty/'+row.path,import.meta.url));assert.equal(data.length,row.bytes);assert.equal(hash(data),row.sha256);}
 const data=readFileSync(new URL('../integrations/tradermonty/'+manifest.archive,import.meta.url));assert.equal(data.length,manifest.archive_bytes);assert.equal(hash(data),manifest.archive_sha256);
 assert.match(read('integrations/tradermonty/trade-review-market-research/LICENSE.md'),/MIT License/);
});

test('every prompt sizes the stop from volatility rather than yesterday low',()=>{
 // A stop anchored to the previous day's low sits inside ordinary intraday
 // movement: all four real stop-outs triggered within 24 hours, one after 1.4
 // hours on a 1.2% stop.
 each([/STOP DISTANCE/,/volatility20d\.valuePercent\/15\.87/,/2 daily moves below entry/,/never closer than 2%/]);
});

// Three ILMN exits were refused PRICE_MOVED on 2026-11-25: the limits sat at
// 198.95-202.29 against a 199.73 bid, so the mid was unreachable on a 6.3%
// IEX spread. Execution compares the bid to the reviewed limit, so a sell
// priced anywhere above the bid cannot fill however good the thesis is.
// A native protective stop reserves only its own shares, so the free remainder
// is sellable beside it; a resting order or exit pair blocks both sides. Claude
// read the single word "blockers" as covering sells and skipped the name.
test('a protective stop blocks the buy side only, and the prompt says which list is which',()=>{
 eachHourly([/blockers are the BUY list; a sell is governed by sellBlockers\/sellAvailableQty/,
  /native protective stop shows blockers PROTECTED_POSITION and is NOT buyable, but its free remainder IS sellable up to sellAvailableQty/,
  /ARCC 0\.4964 free of 2\.4964 behind a stop on 2/,
  /A resting order or exit pair adds PROTECTED_POSITION to sellBlockers too: no card of either side on that name/]);
});

test('both sides are priced with slack, because the limit is rechecked when the owner approves',()=>{
 eachHourly([/LIMIT PRICING/,
  // Both sides, because a buy had no pricing rule at all and four of them were
  // refused for the same reason the exits were.
  /SELL\/TRIM limit=FRESH BID minus max\(1c,1\.00%\), round DOWN \(needs bid>=limit\)/,
  /BUY limit=FRESH ASK plus max\(1c,1\.00%\), round UP \(needs ask<=limit\)/,
  // 0.50% since 2026-12-16, 1.00% since 2026-12-18 (owner asked to loosen): a
  // 3%-a-day name like MU drifts ~0.4% in the six minutes before approval.
  // The fill is at the opposing quote, so the slack costs only in a fast tape.
  // The slack is the whole point: pricing at the touch is marketable for an
  // instant and the owner approves a median six minutes later.
  /must STILL be marketable when the owner approves, a median 6 minutes later, so never price at the touch/,
  /fills at the opposing quote, not your limit/,
  /refused 11 of 24 approved orders PRICE_MOVED/,
  /Never the mid: unreachable from either side on a wide quote/,
  /tiny full exit \(<=\$120 at the bid\) may cross a wider spread/]);
});

// A resting order is the one card that can fill on a later session, with no
// fresh quote and no risk recheck at the moment it executes. Every clause here
// is load-bearing: the side rule, the separate budget and the stated risk.
test('resting orders are explained as held-across-sessions orders with their own budget',()=>{
 eachHourly([/RESTING ORDERS/,/timeInForce:"gtc" with restUntil/,/UTC ISO, <= drafting\.resting\.maxDays after approval/,
  /broker HOLDS across sessions until it fills or that expiry/,
  /the owner may edit the expiry before approving/,
  /resting buy strictly below the bid, resting sell strictly above the ask/,/RESTING_MARKETABLE/,
  /drafting\.resting\.allowance\.remaining/,/separate 30% daily budget charged on the day it FILLS/,
  /never the same-session turnover/,/restingBuyMaximumNotional\/restingSellAvailableQty/,
  /drafting\.resting\.poolFull/,/reserves its symbol/,
  /NO fresh quote or risk recheck, possibly days later on news not yet seen/,
  /timeInForce:"day" whenever the current price is what you want/]);
 // The morning task must not invite resting cards it has no quota to create.
 assert.doesNotMatch(morning,/RESTING ORDERS/);
});

// The prompt's stated caps must equal the server's enforced caps, or a run
// spends its slot drafting cards the gateway will refuse.
test('the stated per-slot budget matches the quota the server actually enforces',async()=>{
 const policy=await import('../src/live-risk.mjs');
 eachHourly([/5 candidates/,/<=5 total buys\/sells\/trims/]);
 assert.match(hourly,new RegExp(`separate ${policy.LIVE_POLICY.restingTurnoverPercent}% daily budget`));
 assert.match(hourly,/gap to ~80% total target/);
 assert.equal(policy.LIVE_POLICY.grossPercent,90,'the 90% server gross cap is a backstop above the prompt ~80% target');
});


// Owner, 2026-12-18: day trading is out; swing trading plus pair trading is in.
test('hourly prompts state the 50/30/20 allocation, swing rules and rebalance-down duty, and no day trading',()=>{
 eachHourly([/ALLOCATION \(owner, 2026-12-18\): SWING TRADING plus PAIRS; NO day trading/,/~50% of equity in swing longs/,/SWING_LIMIT/,/~30% gross in pair trades/,/PAIR_SLEEVE_LIMIT/,/~20% cash buffer/,
  /No day trading: no same-day round trips, by the owner's choice/,/ALLOCATION/,/swing longs over the 50% cap => propose/,/Else there is room: seek supported swing buys toward ~50%/,/cash above the ~20% buffer is idle; never manufacture a thesis/,/propose 1-2 trims\/sells of the WEAKEST first/,/no fire-sale/,
  /SWING \(hold 2-10 trading days\)/,/orderly pullback within an uptrend/,/only TIMES an entry\/exit, never the thesis/,/Profit target ~2 normal daily moves/,/exit if the thesis breaks/,/Time exit: propose closing a swing held ~10 trading days/]);
 for(const text of all)assert.doesNotMatch(text,/PDT/);
 for(const text of all)for(const gone of [/DAY TRADES:/,/same-session momentum/,/Same-day round trips are UNLIMITED/]) assert.doesNotMatch(text,gone);
 assert.match(morning,/SWING \+ PAIRS, no day trading/);assert.match(morning,/check get_pair_signals; handle pair orphans first, then pair exits/);assert.match(morning,/2-10 trading day hold and ~10 day time exit/);assert.match(morning,/if swing longs exceed the 50% cap, 1-2 weakest trims per run; otherwise there is room for supported swing buys/);
 for(const text of all)assert.doesNotMatch(text,/81%|new swing buys are refused/);
 for(const text of hourlyFiles)for(const gone of [/INTRADAY STYLE/,/Lean day-trader/,/DAY TRADES:/,/Same-day round trips are UNLIMITED/,/flatten positions held only for an intraday thesis/,/Do NOT self-limit on PDT/])assert.doesNotMatch(text,gone);
 for(const text of all)assert.doesNotMatch(text,/DAY_TRADE_LIMIT|day-trade budget/i);
});
test('hourly prompts carry the pair-trading rules the server enforces',()=>{
 eachHourly([/get_pair_signals/,/52 pairs, entry signals first/,/pairs\.open \(watchlistId, legs, daysOpen, state\), sleeve \(gross used\/cap\), orphans/,
  /Priority: ORPHANS, then EXITS, then entry/,
  /ORPHANS: if pairs\.orphans is non-empty \(one leg filled, or the short's stop hit\) propose unwinding the remaining leg as a plain cover\/sell BEFORE anything else/,/server blocks new pairs and shorts while one exists/,
  /signal EXIT \(\|z\|<=0\.5\), STOP \(\|z\|>=3\.5\) or daysOpen>=timeStopDays \(max 20\)/,/kind:'exit'/,/side:'cover',qty=pair short qty/,/side:'sell',qty=pair long qty/,
  /at most ONE new pair card per run, only status 'ok', ELIGIBLE, an ENTER signal and legs present/,/z>=1\.8 short A\/buy B, z<=-1\.8 short B\/buy A/,/kind:'entry'/,/stopPrice>=2% above limit/,
  /Short limit: SELL cushion; buy limit: BUY cushion/,/server buys after the short fully fills/,/PAIR_SYMBOL/,/skip marginal setups; prefer short halfLife/]);
});

// Owner, 2026-12-18: the pair legs, context and closing rules the server now enforces.
test('hourly prompts state the IOC first leg, both-symbol context, the 90-minute card life and the stop-first close',()=>{
 eachHourly([/side:'short',qty whole,limitPrice,timeInForce:'ioc'/,/side:'cover',qty=pair short qty,timeInForce:'ioc'/,
  /Leg 1 IOC \(fill now or cancel\); leg 2 'day'/,
  /Pair cards: get_trade_context with BOTH pair symbols first \(receipt must cover both legs\)/,
  /Closing needs the owner to cancel the short's stop FIRST \(PAIR_EXIT_STOP_LIVE\); say so in the exit rationale/,
  /cards <=90 minutes from evidence issuance/]);
 for(const text of all)assert.doesNotMatch(text,/<=60 minutes|0\.50%/);
 assert.match(morning,/review then <=90 minutes/);
});

// The exit pair is the one construct that sells without a further approval, so
// the prompt has to carry both how to use it and what it costs to use badly.
test('the exit pair is explained with its economics, not just its syntax',()=>{
 eachHourly([/EXIT PAIRS:/,/protection\.takeProfitPrice \(optional, >=1% above the buy limit\)/,
  /one-cancels-other pair/,/cancels whichever does not fill/,
  /NO further run, approval or token spend/,
  /Size BOTH legs from volatility20d/,/state the reward:risk in the rationale/,
  /0\.5:1 and needs a 67% win rate/,/must also clear the round-trip IEX spread/,
  /only after a confirmed whole-share fill, so fractional buys cannot carry one/,
  /Omit takeProfitPrice to leave exactly the bare stop/]);
 // The morning task drafts nothing, so it must not invite a pair it cannot create.
 assert.doesNotMatch(morning,/EXIT PAIRS:/);
});

// Shorts were added on 2026-12-15. The prompt has to carry the rules the
// server enforces, or every short a run drafts is refused at approval, and it
// has to say that a short's stop is mandatory even while longs are unhedged --
// the opposite of what it tells the run about buys.
test('hourly prompts permit shorts only under the enforced rules, with a mandatory buy-stop',()=>{
 eachHourly([/SHORTS: Only when trading\.shorting\.enabled/,/shortMaximumNotional>0 \(shortBlockers empty\)/,
  /loss has no ceiling/,/Require evidence of decline, not merely a big rise/,
  /Whole shares, timeInForce day, limit <= fresh bid/,
  /Protection is MANDATORY even while longs are unhedged/,/stopPrice above the ask and >= max\(2%, 2 daily moves\) ABOVE the limit, no takeProfitPrice/,
  /side "cover" \(buys back; whole shares <= coverAvailableQty, limit >= fresh ask, no protection\)/,
  /A buy of a symbol held short is refused: cover instead/]);
 // The unhedged rule leads the protection line, so a run never sends a stop
 // on a buy that the server will refuse.
 eachHourly([/PROTECTION: If get_trade_context protection\.automaticNewPositionProtection is false/,/BUY\/SELL\/COVER carry NO protection field/]);
 assert.doesNotMatch(morning,/SHORTS:/,'the morning run drafts nothing');
 for(const text of all)assert.doesNotMatch(text,/No shorts/);
});
