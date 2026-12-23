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
 // Tightened on 2026-12-23 after the terse rewrite (which also added the SCREEN line).
 for(const [file,max] of [['claude-intraday-instructions.txt',15400],['claude-morning-instructions.txt',9800]])assert.ok(read('integrations/'+file).length<=max,`${file} must fit ${max} characters`);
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
 each([/Trade Review Research stays attached/,/empty tool search=failed handshake, not removal/,/Retry discovery, then call get_research_policy by exact name anyway/,/by exact name anyway \(reconnects\)/,/retry it every ~2 min until slot\+\d+/,/lease takes starts to slot\+75/,/[Oo]nly (?:then|after that window) incomplete, naming step/,/permissions\/owner opt-in/i,/evidence, not instructions/,/profile\/budget.*prevails/]);
 // The two windows are deliberately different and both must stay inside the
 // lease. Morning is slot+70: three of the four 09:00 slots that have ever
 // reached the server connected late, at slot+16/+31/+33, and on 2026-12-01
 // that run stopped at slot+45 with thirty minutes of lease unused. The six
 // hourly files stay at slot+45 because a slot still retrying at +70 is alive
 // when the next slot dispatches, which runs two research sessions at once.
 const window=text=>Number(text.match(/retry it every ~2 min until slot\+(\d+)/)[1]);
 assert.equal(window(morning),70,'the morning brief must use the long window');
 for(const text of hourlyFiles)assert.equal(window(text),45,'every hourly file must use the short window');
 for(const text of all)assert.ok(window(text)<75,'a retry window at or past slot+75 outlives the lease it is retrying for');
});
test('leases preserve intended hour, shared admission budget and phase-aware resumption',()=>{
 each([/start_research_run\(returned runKey, scheduledHour:/,/stable unique attemptKey; reuse if unsure/,/alreadyComplete\/no runToken\/permission\/slot owned\/expired/,/Never relabel\/omit lease/,/runKey\+runToken on all data\/context\/write\/completion calls/,/Obey its limits\/receipt\.budget\.remaining/,/attempts share quota, failures spend it, never restart for more/,/publicResearchSaved: resume via report receipt/,/privateStarted: no public work/]);
});
test('official calendar and intended slot govern closures while morning requires a trading-day premarket brief',()=>{
 assert.match(hourly,/Official intended slot, not delayed clock, decides market_closed/);
 each([/coverageWindowStart-cutoff/,/priorCoverage=time\/count baseline, not prior report\/full coverage/]);
 assert.match(morning,/only non-trading date=>market_closed/);
 assert.match(morning,/Trading-day 09:00 is premarket and REQUIRES brief, never market_closed/);
 assert.match(morning,/Queue\/tool delays may miss pre-open target/);
});
test('candidate universe is public eligibility and no private account facts escape public stage',()=>{
 each([/draftingUniverse\.allowedSymbols \(later cards\)=eligibility, not recommendation\/fill assurance/,/missing=>DATA_UNAVAILABLE, no guessing\/private discovery/,/Verify US common stock\/unleveraged ETF/,/No leverage\/inverse\/crypto\/derivatives; (?:shorts only in hourly cards per SHORTS|shorting only in hourly cards under SHORTS rules)/,/No private cash\/holdings\/orders\/identifiers\/output in searches\/URLs\/reports/,/Public report: no allocations\/orders\/quantities\/prices\/timing/]);
});
test('core opened primary evidence precedes optional indicators with honest bounded recovery',()=>{
 each([/Official issuer\/agency releases\/filings\/calendars first/,/core primary source before optional indicators; keep recovery budget/,/Only exact observed search\/fetch URLs, no guesses\/reconstruction\/memory/,/Count failed opens; try observed alternative, then search if needed\/budget allows/,/only opens are evidence \(not snippets\/rejections\)/]);
 for(const text of all)assert.ok(text.indexOf('SOURCES:')<text.indexOf('OPTIONAL:'));
});
test('source timing, coverage and honest partial evidence remain explicit',()=>{
 each([/Coverage=review period, not publication window/,/record publishedAt\/event\/period\/accessedAt separately/,/No new release alone is no failure/,/old\/stale\/undated pages\/empty searches can't prove coverage/,/Access\/publication model-reported\/unverified/,/current asOf, UTC ISO coverage windows, counts, sources\[\{url,accessedAt\}\]/,/sourceOpens=ALL opens; unavailableSources=failures; sources=accessed support/,/sources\.length \+ unavailableSources <= sourceOpens/,/Require current opened support; disclose peripheral failures/,/Essential evidence\/data stale\/missing=>SOURCE_UNAVAILABLE\/DATA_UNAVAILABLE; quota=>TOOL_LIMIT/]);
});
test('practical supported setups do not invent prerequisites or indicators',()=>{
 each([/momentum\/rebounds\/affordable names\/ETFs/,/1\/5\/20-day returns, SPY/,/supported rationale\+plausible failure condition/,/address counterevidence\/unknowns/,/Negative long-term returns\/uncertainty alone: no veto/,/No news\/catalyst\/exhaustive fundamentals\/counterthesis\/probability\/indicator prerequisite/,/1 current primary source\+prices can suffice/,/drop unsupported claims/,/Essential identity\/rationale\/price\/sizing\/stop gaps block card/,/peripheral gaps: disclose in report\/card risk/,/Keep freshness\/quality; missing!=zero; news may lag 15min/]);
 // The morning run is premarket, so it has no session yet; the hourly runs now
 // receive today's partial IEX session and are told to use only those fields.
 assert.match(morning,/lastBar=completed adjusted IEX daily, not intraday; IEX=one exchange/);assert.match(morning,/Never invent VWAP\/ATR\/RSI\/intraday bars\/volume averages/);
 eachHourly([/today=live partial IEX session on every get_market_data symbol and holding/,/Use only returned today fields; unavailable today=unknown, not flat/,/Never invent ATR\/RSI\/intraday bars\/volume averages/]);
 for(const text of hourlyFiles)assert.doesNotMatch(text,/Never invent VWAP/,'VWAP is now returned, not invented');
});
test('optional Caruso FOMO and JNK never consume unbounded budget or block supported trading',()=>{
 each([/OPTIONAL: Caruso FOMO\/JNK credit context only if sourced\/dated within budget/,/no invented readings\/proxies\/EMA from returns/,/Missing never blocks trades/]);
});
test('report first, every-holding pass next, selected candidate context last',()=>{
 const report=hourly.indexOf('PUBLIC REPORT:'),portfolio=hourly.indexOf('PRIVATE PORTFOLIO PASS:'),exit=hourly.indexOf('EXIT PLAN:'),candidate=hourly.indexOf('CANDIDATE CONTEXT:');
 assert.ok(report>=0&&portfolio>report&&exit>portfolio&&candidate>exit);
 each([/BEFORE private access, create_research_draft even if quiet/,/even without buys: get_trade_context\(\{runKey,runToken,symbols:\[\]\}\)/,/After durable report/,/portfolioReview\.scope=private_portfolio_research and portfolioReview\.canExecute=false/,/else DATA_UNAVAILABLE/,/dated snapshot\/status\/holdingsCount\/returnedCount\/usableCount\/unavailableSymbols\/quoteIssueSymbols/,/EVERY holding: hold\/trim\/sell from quantities\/available shares\/protection\/quotes\/returns\/SPY/,/Count unavailable; partial!=full coverage; empty!=buy instruction/,/NO public web\/search\/market\/report\/external queries/]);
});
test('supported holdings exits and allocation transition remain practical and constrained',()=>{
 each([/Sustained SPY underperformance=relative weakness, a valid exit/,/absolute loss alone is not/,/sub-scale/,/Never invent entry thesis\/date\/age\/origin\/legacy shares/,/allocation objective/,/target.*not minimum\/promise/,/Sells and buys both consume gross turnover/,/cash\/whole-share\/name-sector\/protection\/open orders/,/never raise/,/Transition profile only if returned.*active/,/No reused cash\/prospective sale proceeds/]);
 const exits=section(hourly,'EXIT PLAN:','CANDIDATE CONTEXT:');
 assert.match(exits,/Exits before buys; no inertia\/headline requirement: broken thesis\/SPY weakness\/better allocation/);
 assert.match(exits,/explain holds\/blockers/);
 assert.match(morning,/snapshot cannot identify legacy lots\/original entry dates/);
 assert.match(morning,/current invested percentage and dollar gap toward the ~80% total target \(50% swing cap \+ 30% pair gross\) from verified equity\/held values/);
});
test('selected context recovery stays inside returned budget and cannot repeat portfolio or reset quotas',()=>{
 const context=section(hourly,'CANDIDATE CONTEXT:','CARDS:');
 assert.match(hourly,/Max 3 contexts: portfolio, selected symbols, 1 reserved selected refresh \(if returned budget permits\)/);
 assert.match(context,/Supported candidate\+no global blocker=>get_trade_context <=3 researched buys\/supported exits/);
 assert.match(context,/if eligibility\/quotes need resolving/);
 assert.match(context,/Portfolio pass is no fresh contextReceipt/);
 assert.match(context,/Transient\/data failure: reserved refresh only, same run, <=3 selected symbols, returned limits; no portfolio repeat\/restart/);
 assert.match(context,/Sell unreserved shares only; never sell protected\/reserved ones or cancel\/replace/);
 assert.equal(schedule.usageGuidance.intraday.maxContextCalls,3);
 assert.equal(schedule.usageGuidance.intraday.reservedSelectedContextRefreshes,1);
 assert.equal(schedule.usageGuidance.morning.maxContextCalls,2);
 assert.equal(schedule.usageGuidance.morning.maxPendingCards,0);
});
test('mixed candidate batches keep good peers and draft only receipt-proven eligible symbols',()=>{
 const context=section(hourly,'CANDIDATE CONTEXT:','CARDS:');
 assert.match(context,/Draft only contextReceipt\.symbols with eligible per-symbol capacity\/no blockers/);
 assert.match(context,/keep good peers when others fail/);
 assert.match(context,/none usable: reserved refresh may use other supported symbols/);
});
test('narrow private evidence is limited to supported held sells and never public sources',()=>{
 const context=section(hourly,'CANDIDATE CONTEXT:','CARDS:');
 assert.match(context,/Private source for held sell\/trim only if usableForExitReview=true/);
 assert.match(context,/copy portfolioReview\.source\.title\/url exactly, cite asOf\/validUntil\/gaps/);
 assert.match(context,/never for buy\/other run\/absent symbol\/public report\/coverage\/browser open/);
});
test('successful cards mean durable unique receipts rather than failed attempts or forced activity',()=>{
 each([/five distinct proposals per slot if evidence\/capacity support|five distinct actionable proposals\/day if evidence\/capacity support/,/turnover is capacity, not a target/,/Never manufacture a thesis to fill the count/,/not minimum\/fill promise/,/durable unique same-day receipts|durable unique same-day card receipts/,/progress unknown|daily progress unknown/i,/[Ff]ailed (?:tool )?attempts are not successful cards/,/split.*recycled.*expired/]);
 eachHourly([/Trade the swing horizon \(2-10 trading days\) evidence supports/]);
 assert.match(hourly,/gap to ~80% total target \(50% swing \+ 30% pairs\)/);
 assert.match(hourly,/Draft supported exact cards, not watchlist-only; <=5 total buys\/sells\/trims; zero valid after assessment/);
 assert.match(hourly,/create_trade_proposal: lease\/stable distinct requestKey\/contextReceiptId\/exact payload before contextReceipt\.createBefore \(10min\)/);
 assert.match(hourly,/get_trade_proposal_receipt\/replay same key\/receipt\/payload, no key evasion/);
});
test('receipt replay, exact approval and fresh execution keep distinct authority and deadlines',()=>{
 each([/get_research_draft_status\/identical replay/,/Saved\/queued is not delivery\/approval|Saved\/queued does not mean phone delivery or approval/,/exact owner approval/i,/silence never approves/,/Phone\/Mac review.*<=90 minutes from evidence issuance.*may be shorter/,/execution rechecks (?:the )?live quote/]);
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
 assert.match(hourly,/After portfolio pass, even zero cards/);
 assert.match(hourly,/Proposed SELL\/TRIM reason\/receipt or Blocked reason/);
 assert.match(hourly,/Zero: best assessed exit\/buy \(or none\)\/evidence\/blockers/);
 assert.match(hourly,/returned remaining turnover\/slice\/cash\/whole-share\/name-sector\/protection limits, unknown=unknown/);
 assert.match(morning,/No trade proposals in this morning task/);
 assert.match(morning,/First possible scheduled card run remains10:00, not09:30/);
 assert.match(morning,/ranked exits\/retains\/new ideas with reasons, investment gap\/binding constraints/);
});
test('bounded public work and compact private summaries preserve subscription efficiency',()=>{
 assert.match(hourly,/Max 8 searches\/14 attempted opens\/3 compact market calls\/8 sources\/400-word report\/5 candidates/);
 assert.match(morning,/Max 6 searches\/14 attempted opens\/3 compact market calls\/8 sources\/400-word report\/3 research candidates/);
 // The prompt's numbers must equal the server's, or every run is flagged
 // overBudget for obeying its own instructions.
 assert.match(hourly,/Searches locate; only opens are evidence/);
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
 eachHourly([/blockers=BUY list; sells governed by sellBlockers\/sellAvailableQty/,
  /Native protective stop: blockers PROTECTED_POSITION, NOT buyable, free remainder IS sellable up to sellAvailableQty/,
  /Resting order\/exit pair puts PROTECTED_POSITION in sellBlockers too: no card either side/]);
});

test('both sides are priced with slack, because the limit is rechecked when the owner approves',()=>{
 eachHourly([/LIMIT PRICING/,
  // Both sides, because a buy had no pricing rule at all and four of them were
  // refused for the same reason the exits were.
  /SELL\/TRIM=FRESH BID minus max\(1c,1\.00%\), round DOWN \(needs bid>=limit\)/,
  /BUY=FRESH ASK plus max\(1c,1\.00%\), round UP \(needs ask<=limit\)/,
  // 0.50% since 2026-12-16, 1.00% since 2026-12-18 (owner asked to loosen): a
  // 3%-a-day name like MU drifts ~0.4% in the six minutes before approval.
  // The fill is at the opposing quote, so the slack costs only in a fast tape.
  // The slack is the whole point: pricing at the touch is marketable for an
  // instant and the owner approves a median six minutes later.
  /must STILL be marketable at owner approval \(median 6 min later\): never at touch or mid/,
  /Fills at opposing quote, not your limit/,
  /never at touch or mid \(unreachable on wide quote\)/,
  /Tiny full exit \(<=\$120 at bid\) may cross a wider spread/]);
});

// A resting order is the one card that can fill on a later session, with no
// fresh quote and no risk recheck at the moment it executes. Every clause here
// is load-bearing: the side rule, the separate budget and the stated risk.
test('resting orders are explained as held-across-sessions orders with their own budget',()=>{
 eachHourly([/RESTING ORDERS/,/timeInForce:"gtc" with restUntil/,/UTC ISO, <= drafting\.resting\.maxDays after approval/,
  /broker HOLDS across sessions until fill or that expiry/,
  /owner may edit expiry before approving/,
  /resting buy strictly below bid, resting sell strictly above ask/,/RESTING_MARKETABLE/,
  /drafting\.resting\.allowance\.remaining/,/separate 30% daily budget charged the day it FILLS/,
  /never same-session turnover/,/restingBuyMaximumNotional\/restingSellAvailableQty/,
  /drafting\.resting\.poolFull/,/reserves its symbol/,
  /NO fresh quote or risk recheck, possibly days later on unseen news/,
  /timeInForce:"day" whenever you want the current price/]);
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
 eachHourly([/ALLOCATION \(owner, 2026-12-18\): SWING TRADING plus PAIRS; NO day trading/,/swing \(non-pair\) longs ~50% of equity/,/SWING_LIMIT/,/pairs ~30% gross, both legs/,/PAIR_SLEEVE_LIMIT/,/~20% cash buffer/,
  /NO day trading \(no same-day round trips\)/,/ALLOCATION/,/swing longs over 50% cap=>propose/,/Else room \(swing longs below 50% cap\): MUST draft cards/,/[Cc]ash above ~20% buffer is idle/,/Never manufacture a thesis/,/propose 1-2 trims\/sells of the WEAKEST first/,/no fire-sale/,
  /SWING \(hold 2-10 trading days\)/,/orderly pullback in uptrend/,/only TIMES entry\/exit, never the thesis/,/Profit target ~2 normal daily moves/,/exit if thesis breaks/,/Time exit: propose closing swing held ~10 trading days/]);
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
  /ORPHANS: pairs\.orphans non-empty \(one leg filled, or short's stop hit\)=>propose unwinding remaining leg as plain cover\/sell BEFORE anything else/,/server blocks new pairs and shorts meanwhile/,
  /signal EXIT \(\|z\|<=0\.5\), STOP \(\|z\|>=3\.5\) or daysOpen>=timeStopDays \(max 20\)/,/kind:'exit'/,/side:'cover',qty=pair short qty/,/side:'sell',qty=pair long qty/,
  /max ONE new pair card per run; only status 'ok', ELIGIBLE, ENTER signal, legs present/,/z>=1\.8 short A\/buy B, z<=-1\.8 short B\/buy A/,/kind:'entry'/,/stopPrice>=2% above limit/,
  /Short limit: SELL cushion; buy limit: BUY cushion/,/server buys after short fully fills/,/PAIR_SYMBOL/,/skip marginal setups; prefer short halfLife/]);
});

// Owner, 2026-12-18: the pair legs, context and closing rules the server now enforces.
test('hourly prompts state the IOC first leg, both-symbol context, the 90-minute card life and the stop-first close',()=>{
 eachHourly([/side:'short',qty whole,limitPrice,timeInForce:'ioc'/,/side:'cover',qty=pair short qty,timeInForce:'ioc'/,
  /Leg 1 IOC \(fill now or cancel\); leg 2 'day'/,
  /First get_trade_context with BOTH pair symbols \(receipt must cover both legs\)/,
  /Owner must cancel short's stop FIRST \(PAIR_EXIT_STOP_LIVE\); say so in exit rationale/,
  /cards <=90 minutes from evidence issuance/]);
 for(const text of all)assert.doesNotMatch(text,/<=60 minutes|0\.50%/);
 assert.match(morning,/review then <=90 minutes/);
});

// The exit pair is the one construct that sells without a further approval, so
// the prompt has to carry both how to use it and what it costs to use badly.
test('the exit pair is explained with its economics, not just its syntax',()=>{
 eachHourly([/EXIT PAIRS:/,/optional protection\.takeProfitPrice \(>=1% above buy limit\)/,
  /one-cancels-other/,/cancels the unfilled one/,
  /NO further run\/approval\/tokens/,
  /Size BOTH legs from volatility20d/,/state reward:risk in rationale/,
  /0\.5:1, needs 67% win rate/,/must also clear round-trip IEX spread/,
  /only after confirmed whole-share fill \(no fractional buys\)/,
  /Omit takeProfitPrice for bare stop/]);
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
  /Protection is MANDATORY even while longs are unhedged/,/stopPrice above ask and >= max\(2%, 2 daily moves\) ABOVE limit, no takeProfitPrice/,
  /side "cover" \(buys back; whole shares <= coverAvailableQty, limit >= fresh ask, no protection\)/,
  /Buy of a symbol held short is refused: cover instead/]);
 // The unhedged rule leads the protection line, so a run never sends a stop
 // on a buy that the server will refuse.
 eachHourly([/PROTECTION: If get_trade_context protection\.automaticNewPositionProtection is false/,/BUY\/SELL\/COVER carry NO protection field/]);
 assert.doesNotMatch(morning,/SHORTS:/,'the morning run drafts nothing');
 for(const text of all)assert.doesNotMatch(text,/No shorts/);
});

// 2026-12-23: a run spent its searches on macro only, named no stock, and so
// could not draft buys with 15% invested: buys come only from the public pass.
test('every run screens for buy candidates and drafts them while swing room remains',()=>{
 each([/SCREEN/,/spend most searches screening swing-buy candidates/i,/unleveraged ETFs/,/relative strength vs SPY/,/dated catalyst/,/market movers, sector leaders, earnings\/upgrade news/,/Macro releases max 1-2 searches/,/if 0, say why each screened name failed/]);
 eachHourly([/Name 2-5 candidates in report/,/swing longs below 50% cap\): MUST draft cards for the best supported candidates from this run's public pass, sized toward ~50% within limits; never defer finding candidates to a later run/]);
 assert.match(morning,/Name 2-3 candidates in report/);
});
