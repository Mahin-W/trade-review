import { ReviewError } from './errors.mjs';
import { tradeOrderAmounts, buysShares, meetsMinimumBuy, validateProtectivePlan, validateProtectHolding, isProtectCard, isRestingOrder, MIN_STOP_DISTANCE_BASIS_POINTS, RESTING_MAX_DAYS, RESTING_POOL_LIMIT } from './trade-intents.mjs';
import { ALLOWED_ASSETS } from './allowed-assets.mjs';
import { pairOwnedQuantity, sleeveGross, reducesRemainingLeg } from './pair-store.mjs';
import { QUOTE_MAX_AGE_MS, SYSTEM_MAX_AGE_MS, FUTURE_SKEW_MS, ABSOLUTE_MAX_AGE_MS } from './freshness.mjs';
export const CASH_ONLY_ACTIVATION_VERSION='phone-live-v1-20261116';
// Shorting is a separate, owner-tapped activation on top of the cash-only one.
// Alpaca lets only a margin account short, so it moves the broker multiplier
// from 1 to 2; this app's own gate still spends only cash on buys, so the
// margin exists to collateralise shorts and for nothing else.
export const SHORTING_ACTIVATION_VERSION='live-shorting-v1-20261215';
// Turnover is a flat daily cap, not an intraday drip: initialTurnoverPercent
// equals dailyTurnoverPercent, so the whole allowance is available as soon as
// the pacing window opens. slicePercent is 100 to retire the per-order cap;
// a single order is still bound by cash, the per-name and sector limits on
// buys, and available shares on sells.
// namePercent is 35 so a whole single share of a higher-priced name is buyable
// on a small account; sectorPercent must stay above it or the sector cap would
// bind first and silently reproduce the per-name block it replaces.
//
// dailyTurnoverPercent is 150 because a same-day round trip spends the
// allowance twice, once entering and once exiting. At 50 that was roughly three
// round trips a day, which is a cap on day trading rather than pacing for it.
// It stays finite as a circuit breaker: if anything ever loops, the account
// stops rather than churns. It is pacing, not a risk limit, and it has almost
// never been what blocked a card -- one of twenty-two in the seven sessions to
// 2026-11-25, against nine refused for PRICE_MOVED. What actually bounds
// profitable churn at this size is the IEX spread, which no setting can widen.
// grossPercent is 90 rather than higher on purpose. Every point of gross is
// cash that a resting buy cannot reserve, and a resting order holds its cash at
// the broker for days, so being fully invested and waiting below the market are
// directly in tension. 90 deploys more while leaving a tenth for resting bids.
// Per-name and sector limits are deliberately unchanged: they are the risk
// limits, not the pacing, and loosening them concentrates rather than
// accelerates.
// restingTurnoverPercent is a second, independent daily budget for orders the
// broker holds across sessions. It is deliberately larger than the same-session
// allowance and deliberately separate from it: a resting order competes for
// neither the intraday pacing nor the capacity Claude needs to react today, and
// is charged to the Eastern day it actually fills on.
// Protective stops are a standing sell order, so the broker reserves the shares
// they cover and reports them as unavailable. On a fully covered holding that
// leaves nothing to sell, which is why the owner chose to run unhedged: stops
// that lock the book conflict with rotating it. protectionRequired=false drops
// the mandatory stop on every buy, stops the maintenance loop placing new ones,
// and stops coverage gating buys. Nothing then caps a gap down. It is a policy
// flag and not a deletion so the invariant is one deploy setting away, and it
// is read as !=='false' so a missing or misspelt value keeps protection on.
export const protectionRequiredFrom=env=>env?.AUTOMATIC_PROTECTION_ENABLED!=='false';
export const LIVE_POLICY=Object.freeze({version:'phone-live-v8-20261218',protectionRequired:true,grossPercent:90,namePercent:35,sectorPercent:50,
 // Owner allocation (2026-12-18): swing (non-pair) longs at most half the account
 // and pair trades at most 30% GROSS (both legs, all open pairs), leaving about
 // 20% cash. grossPercent stays as the account-wide backstop and counts pair longs.
 swingLongPercent:50,pairSleevePercent:30,
 restingTurnoverPercent:30,restingMaxDays:RESTING_MAX_DAYS,restingPoolLimit:RESTING_POOL_LIMIT,
 dailyTurnoverPercent:150,initialTurnoverPercent:150,slicePercent:100,
 // The owner's short limits (2026-12-15): the whole short book stays within 20%
 // of equity, and no short opens below $2,100 equity -- a cushion over the
 // $2,000 Alpaca requires to short at all, below which margin switches off
 // with the position still open.
 shortGrossPercent:20,shortMinimumEquity:2100,openDelayMinutes:15,closeBufferMinutes:15,minIntervalMinutes:0,
 quoteMaxAgeMilliseconds:QUOTE_MAX_AGE_MS,systemMaxAgeMilliseconds:SYSTEM_MAX_AGE_MS,maxQuoteSpreadPercent:1,
 // A tiny leftover position can be permanently unsellable: on IEX an odd lot of
 // a high-priced name quotes several percent wide, so the 1% guard strands it.
 // A full exit worth less than this may cross a wider spread, because the few
 // cents lost are smaller than the cost of holding dust forever. Sized off the
 // live BID, never the reviewed limit, so a low limit cannot fake a small exit.
 //
 // The percentage alone was the wrong instrument. ILMN's 0.1747-share stub was
 // quoted 191.79/212.76 on 2026-11-25, a 10.4% spread that the 8% allowance
 // refused -- yet crossing it costs $1.83, because the position is $33. What
 // actually matters is the dollars given up, so the allowance is now bounded
 // twice and must satisfy both: a percentage ceiling that still refuses a
 // broken book, and an absolute cost ceiling measured against the midpoint.
 // The value ceiling was 60, which stranded real stubs: a 0.499-share GH
 // holding worth $82.54 was refused WIDE_QUOTE with no other way out of it.
 // What actually bounds the damage is dustExitMaxSpreadCost, the dollars
 // given up against the midpoint, and that is unchanged at $4. Raising the
 // value ceiling to 120 covers every stub this account has accumulated
 // while the worst concession stays four dollars -- 3.3% of a $120 position,
 // against the 6.7% already permitted at $60.
 dustExitMaxValue:120,dustExitSpreadPercent:25,dustExitMaxSpreadCost:4,
 // Primary listing venues. A venue list goes stale on its own, without anything
 // in this repo changing: an issuer can move its listing while the position is
 // held, and then an exchange the list has never heard of is reported for a
 // name that was eligible when it was bought. CFR did exactly that -- NYSE
 // through 2026-11-11, TXSE from 2026-11-12 -- and the held 0.3033 shares
 // became unsellable here with every other check passing, which matters because
 // this desk is the only route to the account. TXSE is an SEC-registered
 // national securities exchange; this records a venue that now exists, and is
 // not a relaxation of any limit. Keep this the single definition: the review
 // gate and the holdings view must refuse the same venues, or the desk offers a
 // Sell button that is guaranteed to fail.
 listedExchanges:Object.freeze(['NYSE','NASDAQ','ARCA','AMEX','BATS','TXSE']),
 allowedAssets:ALLOWED_ASSETS});
// Working broker states and the one definition of a native protective stop.
// Both the review gate and the holdings view classify orders with these, so the
// screen cannot offer a Sell the gate refuses, or hide one it would now allow.
export const WORKING_ORDER_STATES=Object.freeze(['new','accepted','partially_filled','pending_new']);
export const nativeProtectiveStop=order=>order?.side==='sell'
  &&['stop','stop_limit','trailing_stop'].includes(order.type)
  &&WORKING_ORDER_STATES.includes(order.status);
// The mirror image on a short: a working BUY stop that closes the position if
// the price rises through it. It reserves the short shares the same way a
// sell stop reserves long ones.
export const nativeCoverStop=order=>order?.side==='buy'
  &&['stop','stop_limit','trailing_stop'].includes(order.type)
  &&WORKING_ORDER_STATES.includes(order.status);
// Easy-to-borrow only. A hard-to-borrow short needs a 100-share locate and pays
// a daily fee, and a name can move from easy to hard overnight; refusing at
// entry is the one point this app controls.
export const shortableAsset=asset=>asset?.shortable===true&&asset.easy_to_borrow===true;
const fail=(code,message,detail)=>{const error=new ReviewError(409,message);error.code=code;if(detail)error.detail=detail;throw error;};
const check=(v,code,message,detail)=>{if(!v)fail(code,message,detail);};
// The numbers a quote refusal was actually decided on. Without them a refusal
// records only its code, and a crossed IEX book is indistinguishable after the
// fact from a genuinely wide market -- which is exactly what card 9a3d91de left
// unanswerable. Fixed decimals so the shape the journal accepts stays narrow.
const money=v=>Number(v).toFixed(2);
const quoteDetail=(bid,ask)=>`bid ${money(bid)} ask ${money(ask)}`;
function n(value,label,{positive=false,signed=false}={}){
 check((typeof value==='string'&&/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value))||typeof value==='number','INVALID_DATA',`${label} is unavailable.`);
 const num=Number(value);check(Number.isFinite(num)&&Math.abs(num)<=1e12&&(signed|| (positive?num>0:num>=0)),'INVALID_DATA',`${label} is invalid.`);return num;
}
function fresh(value,now,label,maxAge=SYSTEM_MAX_AGE_MS){const t=Date.parse(value);const limit=Math.min(maxAge,ABSOLUTE_MAX_AGE_MS);check(typeof value==='string'&&Number.isFinite(t)&&t<=now+FUTURE_SKEW_MS&&t>=now-limit,'STALE_DATA',`${label} is stale or unavailable.`);}
// Draft eligibility and execution must agree on the same current IEX quote.
// This is a preflight check, never a substitute for a fresh execution snapshot.
// A LIMIT order cannot fill outside its limit, so for an order the spread is
// not what protects the fill price -- the owner-approved limit is, and
// marketability below already enforces it (buy: ask <= limit, sell: bid >=
// limit). The repo makes exactly this argument about quote AGE in
// freshness.mjs; it was never followed through to the spread.
//
// What a percentage spread check actually was here is a data-quality heuristic
// on a single venue, and IEX carries a few percent of US volume, so it fired on
// books that were not broken at all. Card 9a3d91de was refused on a spread over
// $1.73 on PG, which PG does not trade at. The cost was real refusals; the
// protection it offered a limit order was already provided by the limit.
//
// A CROSSED book (ask < bid) is different: that is data corruption, not a wide
// market, and it still refuses -- in quoteNumbers, for every caller.
//
// The percentage check is kept for protect-a-holding cards, and only there: a
// stop becomes a MARKET order when it triggers, so nothing bounds its fill.
// That is the whole line -- a limit order is bounded by its limit, a stop is not.
export function validateLiveQuote(quote,now){
 return quoteNumbers(quote,now);
}
// Now reached only by protect-a-holding cards, where a triggered stop becomes a
// market order and the spread is the whole exposure. A holding small enough to
// be dust, valued at the live bid, may cross a wider spread so a tiny position
// is not permanently unprotectable on a thin IEX book; the dollar ceiling is
// what keeps that leniency honest. Orders no longer come through here at all --
// their approved limit bounds the fill, which a percentage never did.
function spreadLimitFor(sellQty,bid,ask,policy=LIVE_POLICY){
 const quantity=Number(sellQty),proceeds=quantity*bid;
 if(!(Number.isFinite(proceeds)&&proceeds>0&&proceeds<=policy.dustExitMaxValue))return policy.maxQuoteSpreadPercent;
 // What crossing actually costs: the distance from the midpoint, in dollars.
 // A wide percentage on a tiny stub is cheap; the same percentage on a larger
 // position is not, so the dollar ceiling is what keeps the allowance honest.
 const cost=quantity*(ask-bid)/2;
 if(!(Number.isFinite(cost)&&cost<=policy.dustExitMaxSpreadCost))return policy.maxQuoteSpreadPercent;
 return policy.dustExitSpreadPercent;
}
function quoteNumbers(quote,now){
 fresh(quote?.t,now,'IEX quote',LIVE_POLICY.quoteMaxAgeMilliseconds);
 const bid=n(quote.bp,'Bid',{positive:true}),ask=n(quote.ap,'Ask',{positive:true});
 check(ask>=bid,'WIDE_QUOTE','The IEX quote is crossed.',quoteDetail(bid,ask));
 return {bid,ask};
}
function spreadCheck({bid,ask},maxPercent){
 check((ask-bid)/((ask+bid)/2)<=maxPercent/100,'WIDE_QUOTE',`The IEX quote is crossed or its spread exceeds ${maxPercent}%.`,quoteDetail(bid,ask));
}
// The reviewed limit is a maximum buy price or minimum sell price. A favorable
// move does not change that authorization; the current quote must still make
// the exact order marketable and keep a reviewed buy stop below the bid.
const PROTECT_QUOTE_SPREAD_PERCENT=2;
/** A protect-a-holding card places a stop over shares already owned, so there
 * is no limit price to make marketable. What must be true instead is that the
 * stop is not already triggered: a stop at or above the bid is not protection,
 * it is a market sell dressed as one, and it would sell the holding the instant
 * it reached the broker. The same 2% floor a protected buy applies below its
 * entry applies here below the bid, for the same reason -- a stop inside
 * ordinary intraday noise just guarantees selling the first dip. */
export function validateLiveProtectQuote(payload,quote,now){
 const plan=validateProtectHolding(payload);
 const {bid,ask}=quoteNumbers(quote,now);
 // A stop placed over shares already held can tolerate a wider book than an
 // order that must fill now: 2% (owner decision 2026-12-18; orders stay at 1%).
 // The crossed-book refusal above is unchanged.
 spreadCheck({bid,ask},Math.max(PROTECT_QUOTE_SPREAD_PERCENT,spreadLimitFor(plan.qty,bid,ask)));
 const stop=Number(plan.stopPrice);
 check(stop<bid,'PROTECTION_PRICE','The reviewed protective stop must be below the current bid.');
 check(bid-stop>=bid*MIN_STOP_DISTANCE_BASIS_POINTS/10000,'PROTECTION_PRICE',`The reviewed protective stop must sit at least ${MIN_STOP_DISTANCE_BASIS_POINTS/100}% below the current bid.`);
 if(plan.takeProfitPrice!==undefined)check(Number(plan.takeProfitPrice)>ask,'PROTECTION_PRICE','The reviewed take-profit must be above the current ask.');
 return {bid,ask};
}
export function validateLiveOrderQuote(payload,quote,now,{policy=LIVE_POLICY}={}){
 const order=payload?.order,{price,qty}=tradeOrderAmounts(order);
 const {bid,ask}=quoteNumbers(quote,now);
 // A same-session order must be marketable right now. A resting order is the
 // opposite instrument: it exists to wait for a price the market is not at, so
 // its limit must sit strictly away from the current quote. A resting buy
 // priced at or through the ask would fill instantly at a price the owner never
 // meant to pay today, which is what a same-session card is for.
 if(isRestingOrder(payload)){
  check(buysShares(order.side)?price<bid:price>ask,'RESTING_MARKETABLE','A resting limit must sit away from the current quote; use a same-session order to trade at the current price.');
 }else check(buysShares(order.side)?ask<=price:bid>=price,'PRICE_MOVED','The current quote is outside the reviewed price limit.',`limit ${money(price)} ${buysShares(order.side)?'ask':'bid'} ${money(buysShares(order.side)?ask:bid)}`);
 if(order.side==='short'){
  // Always required, whatever the long policy says, and it must not already be
  // triggered: a buy-stop at or below the ask would cover the instant it landed.
  try{validateProtectivePlan(payload);}catch{fail('PROTECTION_REQUIRED','A short requires whole shares and an exact reviewed GTC buy-stop.');}
  check(Number(payload.protection.stopPrice)>ask,'PROTECTION_PRICE','The reviewed buy-stop must be above the current ask.');
 }
 if(order.side==='buy'){
  // A stop that IS offered is still checked exactly as before, whether or not
  // policy demands one: an unhedged account is the owner's choice, a stop
  // sitting above the bid is a broken order.
  try{validateProtectivePlan(payload,{required:policy.protectionRequired!==false});}
  catch{fail('PROTECTION_REQUIRED','A new buy requires whole shares and an exact reviewed GTC stop.');}
  if(payload.protection!==undefined)check(Number(payload.protection.stopPrice)<bid,'PROTECTION_PRICE','The reviewed protective stop must be below the current bid.');
 }
 return {bid,ask};
}
export function cashOnlyConfiguration(config){
 // Some live accounts omit options metadata. Do not infer account-wide options
 // permission from absence; this app independently permits US equities only.
 return config?.max_margin_multiplier==='1'&&config.no_shorting===true&&
  (!Object.hasOwn(config,'max_options_trading_level')||config.max_options_trading_level===0);
}
export function shortingConfiguration(config){
 return config?.max_margin_multiplier==='2'&&config.no_shorting===false&&
  (!Object.hasOwn(config,'max_options_trading_level')||config.max_options_trading_level===0);
}
/** Which broker settings this app will trade under. Cash-only always; the 2x
 * shorting configuration only once the owner has activated shorting here --
 * a multiplier somebody raised elsewhere is still refused. */
export function accountSetupAccepted(config,{shortingActive=false}={}){
 return cashOnlyConfiguration(config)||(shortingActive===true&&shortingConfiguration(config));
}
export function eligibleLiveAccount(account,{shortingActive=false}={}){
 const money=value=>typeof value==='string'&&/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)&&Number.isFinite(Number(value));
 // Alpaca reports short exposure as a NEGATIVE market value. Any short is
 // refused until shorting is activated; after that only the sign is checked
 // here, and the size is the short book limit's job.
 const short=money(account?.short_market_value)?Number(account.short_market_value):NaN;
 return account?.status==='ACTIVE'&&account.currency==='USD'&&account.trading_blocked===false&&account.account_blocked===false&&account.trade_suspended_by_user===false&&(short===0||(shortingActive===true&&short<0))&&money(account.cash)&&Number(account.cash)>=0;
}
export function easternParts(value){
 const values=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(value).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
 return {date:`${values.year}-${values.month}-${values.day}`,minutes:Number(values.hour)*60+Number(values.minute)+Number(values.second)/60};
}
// Shared by the indicative drafting budget and final execution validation.
// The daily reference cannot grow with intraday equity. Outside the permitted
// session window there is no executable allowance, including the close buffer.
export function livePacingAllowance({equity,referenceEquity,spent,clock,now,policy=LIVE_POLICY}){
 check(Number.isSafeInteger(now)&&now>=0,'PACING_UNAVAILABLE','The pacing clock is unavailable.');
 const reference=Math.min(n(equity,'Account equity',{positive:true}),n(referenceEquity,'Daily reference equity',{positive:true})),used=n(spent,'Used daily turnover');
 const day=easternParts(now),closeAt=typeof clock?.next_close==='string'?Date.parse(clock.next_close):NaN,close=Number.isFinite(closeAt)?easternParts(closeAt):null;
 const start=570+policy.openDelayMinutes,officialEnd=close?close.minutes-policy.closeBufferMinutes:NaN;
 const end=policy.transition?Math.min(officialEnd,easternParts(Date.parse(policy.transition.expiresAt)).minutes):officialEnd;
 const transitionWindow=!policy.transition||(now>=Math.max(Date.parse(policy.transition.startsAt),Date.parse(policy.transition.activatedAt))&&now<Date.parse(policy.transition.expiresAt));
 const inWindow=transitionWindow&&clock?.is_open===true&&day.date===close?.date&&end>start&&day.minutes>=start&&day.minutes<end;
 const fraction=inWindow?(day.minutes-start)/(end-start):0;
 const released=inWindow?reference*(policy.initialTurnoverPercent+(policy.dailyTurnoverPercent-policy.initialTurnoverPercent)*fraction)/100:0;
 return {referenceEquity:reference,inWindow,released,remaining:Math.max(0,released-used),sliceMaximum:reference*policy.slicePercent/100};
}
// The resting allowance is a separate daily budget. Open resting orders are
// charged against it alongside today's resting fills, because the fill day is
// unknowable at approval: without charging the open ones, the same 30% could be
// committed on Monday and spent again on Tuesday when Monday's order lands.
// A partly filled order is therefore counted on both sides, which overstates
// rather than understates what is committed.
export function liveRestingAllowance({referenceEquity,spent,committed,policy=LIVE_POLICY}){
 const reference=n(referenceEquity,'Daily reference equity',{positive:true});
 const used=n(spent,'Used resting allowance')+n(committed,'Committed resting notional');
 const released=reference*policy.restingTurnoverPercent/100;
 return {referenceEquity:reference,released,used,remaining:Math.max(0,released-used)};
}
export function transitionInventoryAllows(policy,symbol,heldQty){
 if(!policy.transition)return true;
 const initial=policy.transition.inventory.find(row=>row.symbol===symbol);
 const units=value=>{if(typeof value!=='string'||! /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(value))return null;const [w,f='']=value.split('.');return BigInt(w)*1000000000n+BigInt(f.padEnd(9,'0'));};
 const held=units(heldQty),maximum=units(initial?.maxQty);
 return held!==null&&maximum!==null&&held<=maximum;
}
// A zero interval explicitly disables timed spacing. Positive intervals retain
// the dispatch-latency allowance required by the base policy.
export function liveApprovalSpacingMinutes(policy=LIVE_POLICY){return policy.minIntervalMinutes===0?0:policy.minIntervalMinutes+5;}
// Pair context is supplied by the orchestration layer on every snapshot. A value
// that is present but malformed is never trusted. Absent context is only
// tolerated for an order with no pairLeg, and then no pair rows are assumed.
const cents=value=>Math.round(value*100);
function pairContextOf(snapshot,o,pairLeg){
 const ctx=snapshot.pairContext;
 if(ctx===undefined||ctx===null){
  check(pairLeg===undefined,'PAIR_UNVERIFIED','Pair context is unavailable for a pair leg.');
  return {rows:[],intentPair:null};
 }
 check(typeof ctx==='object'&&Array.isArray(ctx.rows)&&ctx.rows.every(r=>r&&typeof r==='object'&&typeof r.short_symbol==='string'&&typeof r.long_symbol==='string'&&typeof r.state==='string')
  &&(ctx.intentPair===null||(typeof ctx.intentPair==='object'&&ctx.intentPair!==undefined)),'PAIR_UNVERIFIED','Pair context is malformed.');
 const ip=ctx.intentPair;
 if(pairLeg===undefined){check(ip===null,'PAIR_UNVERIFIED','Pair context names a pair for an order that is not a pair leg.');}
 else{
  const entry=ip?.kind==='entry',exit=ip?.kind==='exit';
  const expected=ip?.leg===1?(entry?'short':'cover'):(entry?'buy':'sell');
  check(ip&&typeof ip==='object'&&(entry||exit)&&(pairLeg.leg===1||pairLeg.leg===2)&&ip.leg===pairLeg.leg&&ip.pairId===pairLeg.pairId&&o.side===expected
   &&typeof ip.partnerSymbol==='string'&&ip.partnerSymbol!==o.symbol,'PAIR_UNVERIFIED','Pair context does not match this pair leg.');
  if(entry&&ip.leg===1)check(typeof ip.newPairGross==='string'&&/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(ip.newPairGross),'PAIR_UNVERIFIED','The new pair gross is unavailable.');
 }
 return {rows:ctx.rows.filter(r=>r.state!=='CLOSED'),intentPair:ip};
}
export function validateLiveSnapshot({intent,snapshot,now,policy=LIVE_POLICY}){
 const s=snapshot,a=s?.account,o=intent?.payload?.order;
 check((intent?.policyVersion===undefined&&policy===LIVE_POLICY)||intent?.policyVersion===policy.version,'POLICY_CHANGED','The reviewed trading policy is no longer active.');
 if(policy.transition)check(now>=Math.max(Date.parse(policy.transition.startsAt),Date.parse(policy.transition.activatedAt))&&now<Date.parse(policy.transition.expiresAt),'POLICY_CHANGED','The temporary trading policy expired.');
 check(Number.isSafeInteger(now)&&s?.mode==='live'&&intent.mode==='live'&&a?.id===intent.accountId,'WRONG_ACCOUNT','Live account identity does not match.');
 check(s.coherent===true&&s.writerVerified===true,'INCOHERENT_SNAPSHOT','The account snapshot or exclusive writer could not be verified.');
 fresh(s.capturedAt,now,'Account snapshot');fresh(s.clock?.timestamp,now,'Market clock');
 check(s.clock.is_open===true,'MARKET_CLOSED','The regular market session is closed.');
 const shortingActive=s.shortingActive===true;
 check(accountSetupAccepted(s.configuration,{shortingActive}),'CASH_ONLY_SETUP','Cash-only account settings must be enabled first.');
 check(eligibleLiveAccount(a,{shortingActive}),'ACCOUNT_BLOCKED','The account is blocked, has a cash debit, or contains a short position.');
 const equity=n(a.equity,'Account equity',{positive:true}),cash=n(a.cash,'Available cash'),nonMarginCapacity=n(a.non_marginable_buying_power,'Non-margin buying capacity');
 const amount=tradeOrderAmounts(o),notional=amount.notional,qty=amount.qty;
 for(const flag of ['suspend_trade','closing_transactions_only'])check(!Object.hasOwn(s.configuration,flag)||typeof s.configuration[flag]==='boolean','INVALID_DATA','Account trading restriction is invalid.');
 check(s.configuration.suspend_trade!==true,'TRADING_SUSPENDED','The account configuration suspends new orders.');
 // A sell closes a long and a cover closes a short; nothing else may trade on
 // a closing-only account. The share checks below still bound both.
 check(s.configuration.closing_transactions_only!==true||o.side==='sell'||o.side==='cover','CLOSING_ONLY','The account is restricted to closing existing positions.');
 // A resting order is submitted during a session like any other, but it is only
 // admissible while the expiry the owner approved is still ahead of it.
 const resting=isRestingOrder(intent.payload);
 if(resting){
  check(intent.resting===true&&typeof intent.restUntil==='string'&&intent.restUntil===intent.approval?.restUntil,'RESTING_EXPIRY_UNVERIFIED','The approved resting expiry could not be verified.');
  const until=Date.parse(intent.restUntil);
  check(Number.isFinite(until)&&until>now,'RESTING_EXPIRED','The approved resting expiry has passed.');
  check(until-Date.parse(intent.approval.approvedAt)<=policy.restingMaxDays*86400000,'RESTING_EXPIRY_UNVERIFIED',`A resting expiry cannot exceed ${policy.restingMaxDays} days after approval.`);
 }else check(intent.resting!==true&&intent.restUntil==null,'RESTING_EXPIRY_UNVERIFIED','A same-session order cannot carry a resting expiry.');
 const meta=policy.allowedAssets[o.symbol];check(meta,'ASSET_UNVERIFIED','Asset classification is not in the verified trading policy.');
 check(s.asset?.symbol===o.symbol&&s.asset.status==='active'&&s.asset.tradable===true&&(s.asset.class??s.asset.asset_class)==='us_equity'&&policy.listedExchanges.includes(s.asset.exchange),'ASSET_UNAVAILABLE','Asset is not an eligible listed US equity.');
 check(!Object.hasOwn(s.configuration,'fractional_trading')||typeof s.configuration.fractional_trading==='boolean','INVALID_DATA','Account fractional trading permission is invalid.');
 // This optional account flag can prohibit an otherwise fractionable asset.
 // Absence preserves compatibility; an explicit prohibition is never enabled.
 if(!Number.isInteger(qty))check(s.asset.fractionable===true&&s.configuration.fractional_trading!==false,'FRACTIONAL_UNAVAILABLE','Fractional orders are unavailable for this asset or account.');
 validateLiveOrderQuote(intent.payload,s.quote,now,{policy});
 check(Array.isArray(s.positions)&&Array.isArray(s.orders),'INVALID_DATA','Holdings and open orders are unavailable.');
 // The journal permits one discretionary active same-session order plus the
 // bounded set of reviewed resting orders it has already dispatched. Existing
 // native sell stops remain broker-managed. Every other open order, including a
 // limit order this journal cannot name, requires reconciliation. The reviewed
 // list is the journal's own, never anything read back from the broker.
 const reviewedResting=new Set(Array.isArray(s.restingClientOrderIds)?s.restingClientOrderIds.filter(value=>typeof value==='string'):[]);
 check(reviewedResting.size<=(policy.restingPoolLimit??RESTING_POOL_LIMIT),'INVALID_DATA','Reviewed resting orders exceed the bounded pool.');
 // A reviewed exit pair sits at the broker as a SELL LIMIT with the stop as its
 // leg, so it matches none of the protective order types. Without naming the
 // journal's own pairs here, attaching one would block every later trade.
 const reviewedExits=new Set(Array.isArray(s.protectiveExitClientOrderIds)?s.protectiveExitClientOrderIds.filter(value=>typeof value==='string'):[]);
 // 'held' is admissible only for an exit pair, whose take-profit parent waits
 // in that state by design. A resting or native order in 'held' is unexplained.
 const working=[...WORKING_ORDER_STATES];
 const heldShort=new Set(s.positions.filter(p=>typeof p?.qty==='string'&&p.qty.startsWith('-')&&Number(p.qty)<0).map(p=>p.symbol));
 for(const order of s.orders){
  const named=typeof order.client_order_id==='string';
  const resting=order.type==='limit'&&named&&reviewedResting.has(order.client_order_id)&&working.includes(order.status);
  const exitPair=order.side==='sell'&&order.order_class==='oco'&&named&&reviewedExits.has(order.client_order_id)&&[...working,'held'].includes(order.status);
  const native=nativeProtectiveStop(order);
  // A native protective stop reserves only its own shares. Alpaca reports what
  // is left as qty_available, INSUFFICIENT_SHARES below bounds the order by
  // exactly that, and the account configuration refuses short sales outright --
  // so selling the genuinely free remainder beside a stop cannot oversell, and
  // refusing it stranded ARCC's 0.4964 free shares behind a stop covering the
  // other 2. A resting order or an exit pair is different: both can fill on a
  // later session with no fresh quote or risk recheck, so their reservation is
  // not something a second card may trade against. A BUY still never joins any
  // open order on the name.
  // A short's buy-stop is the same broker-managed protection seen from the
  // other side, and a cover of the free remainder beside it is the mirror case.
  // Only on a symbol actually held short, and only once shorting is active.
  // Anywhere else a working buy-stop is an ENTRY order in disguise, buying
  // into strength, and it stays an unexplained order.
  const coverStop=shortingActive&&nativeCoverStop(order)&&heldShort.has(order.symbol);
  check(resting||exitPair||native||coverStop,'EXTERNAL_ORDER','An existing order must be resolved before another trade.');
  const freeRemainderSell=native&&o.side==='sell',freeRemainderCover=coverStop&&o.side==='cover';
  check(order.symbol!==o.symbol||freeRemainderSell||freeRemainderCover,'PROTECTED_POSITION','An existing order already reserves this position; manage it in Alpaca before selling or adding.');
 }
 // Long gross, sectors and names count long holdings only; a short is
 // measured on its own, as shortExposure, against its own limit. Alpaca reports
 // a short with negative quantity and negative market value.
 let gross=0,unknown=0,shortExposure=0;const sectors=new Map(),positions=new Map();
 for(const p of s.positions){
  check(typeof p.symbol==='string'&&!positions.has(p.symbol),'INVALID_DATA','Duplicate or invalid holding.');
  const held=n(p.qty,'Held shares',{signed:true}),available=n(p.qty_available,'Available shares',{signed:true}),value=n(p.market_value,'Position value',{signed:true});
  check(Math.abs(available)<=Math.abs(held)&&(available===0||Math.sign(available)===Math.sign(held)),'INVALID_DATA','Available shares exceed holdings.');
  check(held>=0||shortingActive,'ACCOUNT_BLOCKED','The account contains a short position.');
  positions.set(p.symbol,{held,available,value});
  if(held<0){shortExposure+=Math.abs(value);continue;}
  gross+=value;
  const sector=policy.allowedAssets[p.symbol]?.sector;
  if(sector)sectors.set(sector,(sectors.get(sector)||0)+value);else unknown+=value;
 }
 const position=positions.get(o.symbol),buffer=Math.max(5,equity*.005);
 const pairLeg=intent.payload.pairLeg;
 const {rows:pairRows,intentPair}=pairContextOf(s,o,pairLeg);
 const entryLeg1=pairLeg?.leg===1&&intentPair?.kind==='entry';
 // A symbol inside an open pair is managed only through that pair. Native
 // protective stops and protect cards never reach this validator.
 const inPair=symbol=>pairRows.some(r=>(r.short_symbol===symbol||r.long_symbol===symbol)&&!(entryLeg1&&r.id!==undefined&&r.id===pairLeg.pairId));
 // The ONE exception: a plain cover or sell that strictly reduces what is left of an orphaned or drifted pair.
 // Everything else on a pair symbol, including any buy or short, is still refused.
 const unwinding=()=>{try{return reducesRemainingLeg(pairRows,o,Object.fromEntries(s.positions.map(p=>[p.symbol,p.qty])));}catch{return false;}};
 if(pairLeg===undefined)check(!inPair(o.symbol)||unwinding(),'PAIR_SYMBOL','This symbol belongs to an open pair and can only be traded through that pair.');
 if(entryLeg1){
  check(!inPair(o.symbol)&&!inPair(intentPair.partnerSymbol),'PAIR_SYMBOL','A symbol of this pair already belongs to an open pair.');
  const busy=symbol=>(positions.get(symbol)&&positions.get(symbol).held!==0)||s.orders.some(order=>order.symbol===symbol&&WORKING_ORDER_STATES.includes(order.status));
  check(!busy(o.symbol)&&!busy(intentPair.partnerSymbol),'PAIR_SYMBOL_HELD','A symbol of this pair is already held or has an open order.');
  check(Number.isFinite(policy.pairSleevePercent),'PAIR_UNVERIFIED','The pair sleeve limit is unavailable.');
  const prices={},heldQtys={};
  for(const p of s.positions){const h=Math.abs(Number(p.qty));if(h>0){prices[p.symbol]=String(Math.abs(Number(p.market_value))/h);heldQtys[p.symbol]=p.qty;}}
  let sleeve;try{sleeve=sleeveGross(pairRows,prices,heldQtys);}catch{fail('PAIR_UNVERIFIED','The pair sleeve could not be measured.');}
  check(cents(Number(sleeve))*100+cents(Number(intentPair.newPairGross))*100<=cents(equity)*policy.pairSleevePercent,'PAIR_SLEEVE_LIMIT',`The pair would exceed the ${policy.pairSleevePercent}% pair sleeve limit.`);
 }
 if(o.side==='buy'){
  check(!(position?.held<0),'SHORT_POSITION','This symbol is held short; buy it back with a cover instead.');
  if(policy.transition)check(!policy.transition.inventory.some(row=>row.symbol===o.symbol),'TRANSITION_ORIGINAL_BUY','Original transition inventory cannot be repurchased during the transition.');
  // Gating buys on coverage is only coherent while something is maintaining
  // coverage. With protection off every holding reads as a gap, so this would
  // block every buy for ever -- the nine-day NEE deadlock on every symbol.
  if(policy.protectionRequired!==false)check(s.protectionReady!==false,'PROTECTION_UNRESOLVED','Existing reviewed protection is unresolved.');
  check(meetsMinimumBuy(o),'MINIMUM_BUY','Buy orders must have at least one dollar of reviewed notional value.');
  // Short-sale proceeds land in cash but are owed back, so a long may not
  // spend them: that would be buying stock with borrowed money.
  check(notional<=Math.floor(Math.min(cash-shortExposure,nonMarginCapacity)*100)/100-buffer,'INSUFFICIENT_CASH','The order exceeds available cash after reservations and the cash buffer.');
  check(gross+notional<=equity*policy.grossPercent/100,'GROSS_LIMIT',`The order would exceed the ${policy.grossPercent}% stock exposure limit.`);
  // Swing longs exclude what an open pair owns; a pair's own long leg skips this.
  if(pairLeg===undefined){
   check(Number.isFinite(policy.swingLongPercent),'PAIR_UNVERIFIED','The swing limit is unavailable.');
   let swing=cents(notional);
   for(const p of s.positions){
    const held=positions.get(p.symbol);if(!(held.held>0))continue;
    let owned;try{owned=Number(pairOwnedQuantity(pairRows,p.symbol,p.qty));}catch{fail('PAIR_UNVERIFIED','Pair ownership could not be measured.');}
    swing+=Math.max(0,cents(held.value)-cents(held.value*Math.min(owned,held.held)/held.held));
   }
   check(swing*100<=cents(equity)*policy.swingLongPercent,'SWING_LIMIT',`The order would exceed the ${policy.swingLongPercent}% swing long limit.`);
  }
  check((positions.get(o.symbol)?.value||0)+notional<=equity*policy.namePercent/100,'NAME_LIMIT',`The order would exceed the ${policy.namePercent}% per-name limit.`);
  check((sectors.get(meta.sector)||0)+unknown+notional<=equity*policy.sectorPercent/100,'SECTOR_LIMIT',`The order would exceed the ${policy.sectorPercent}% sector limit, including unclassified holdings.`);
 }else if(o.side==='short'){
  check(shortingActive&&shortingConfiguration(s.configuration)&&a.shorting_enabled===true,'SHORTING_DISABLED','Shorting is not activated on this account.');
  check(equity>=policy.shortMinimumEquity,'SHORT_EQUITY',`No new short below $${policy.shortMinimumEquity} equity.`);
  check(shortableAsset(s.asset),'NOT_SHORTABLE','This symbol is not easy to borrow at Alpaca.');
  check(!(position?.held>0),'LONG_POSITION','This symbol is held long; sell it before shorting.');
  // A new short is refused while any earlier short's buy-stop is unresolved:
  // that stop is the only thing capping a loss with no floor.
  check(s.shortProtectionReady!==false,'PROTECTION_UNRESOLVED','An existing short is not confirmed protected.');
  check(shortExposure+notional<=equity*policy.shortGrossPercent/100,'SHORT_LIMIT',`The short would exceed the ${policy.shortGrossPercent}% short book limit.`);
 }else if(o.side==='cover'){
  check(position?.held<0,'NO_SHORT_POSITION','This symbol is not held short.');
  // Shares a working buy-stop already reserves are not free to cover: two
  // closing orders for the same shares would buy back more than is short.
  let reserved=0;for(const order of s.orders)if(order.symbol===o.symbol&&order.side==='buy'&&WORKING_ORDER_STATES.includes(order.status))reserved+=Math.max(0,n(order.qty,'Order quantity')-n(order.filled_qty,'Filled quantity'));
  check(qty<=Math.abs(position.held)-reserved,'INSUFFICIENT_SHARES','The cover exceeds the short shares not already reserved by its stop.');
  check(notional<=Math.floor(cash*100)/100-buffer,'INSUFFICIENT_CASH','The cover exceeds available cash after the cash buffer.');
 }else{
  if(policy.transition){
   check(transitionInventoryAllows(policy,o.symbol,s.positions.find(row=>row.symbol===o.symbol)?.qty),'TRANSITION_INVENTORY','Only verified remaining initial transition inventory may be sold.');
  }
  check(qty<=(position?.held>0?position.available:0),'INSUFFICIENT_SHARES','The sell exceeds available shares; reserved shares and short sales are blocked.');
 }
 // There is deliberately no day-trade count here. FINRA retired the
 // pattern-day-trader rule on 2026-06-04 and Alpaca removed pattern_day_trader
 // and daytrade_count from the account object on 2026-07-06; same-day round
 // trips are unlimited. The replacement Intraday Margin Rule charges an
 // intraday margin DEFICIT, which only arises from a debit balance or a short.
 // This policy permits neither: purchases are bounded by settled reported cash
 // and non-margin capacity below, and shorting is refused outright, so the new
 // rule is satisfied by the constraints that already exist.
 const pacing=s.pacing;check(pacing,'PACING_UNAVAILABLE','Trading pacing evidence is unavailable.');
 const allowance=livePacingAllowance({equity,referenceEquity:pacing.referenceEquity,spent:pacing.spent,clock:s.clock,now,policy});
 check(allowance.inWindow,'PACING_WINDOW','Trading pacing allows orders from 9:45 AM until the final 15 minutes of the session.');
 // Dispatch may follow approval by up to 300 seconds, so fifteen minutes from
 // approval conservatively preserves ten minutes between actual submissions.
 if(pacing.lastApprovalAt!==null){const last=typeof pacing.lastApprovalAt==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(pacing.lastApprovalAt)?Date.parse(pacing.lastApprovalAt):NaN;check(Number.isFinite(last)&&last<=now&&now-last>=liveApprovalSpacingMinutes(policy)*60000,'PACING_WAIT',`Trading pacing requires ${liveApprovalSpacingMinutes(policy)} minutes between approvals.`);}
 // Only Claude-drafted orders are paced by the daily turnover allowance; an
 // order the owner wrote and approved themselves is not capped by it. A resting
 // order is paced by its own allowance instead of this one, never by both.
 if(resting){
  if(pacing.pacedByTurnover!==false){
   const rest=liveRestingAllowance({referenceEquity:allowance.referenceEquity,spent:pacing.restingSpent,committed:pacing.restingCommitted,policy});
   check(notional<=rest.remaining,'RESTING_TURNOVER_LIMIT',`The order exceeds the ${policy.restingTurnoverPercent}% daily resting allowance, counting today's resting fills and every open resting order.`);
  }
 }else if(pacing.pacedByTurnover!==false)check(notional<=allowance.remaining,'TURNOVER_LIMIT','The order exceeds the turnover allowance released so far today.');
 check(notional<=allowance.sliceMaximum,'SLICE_LIMIT',`The order exceeds the ${policy.slicePercent}% per-order pacing limit.`);
 return {reservedCash:buysShares(o.side)?notional:0,remainingQty:qty,
  validUntil:Math.min(Math.min(Date.parse(s.capturedAt),Date.parse(s.clock.timestamp))+(policy.systemMaxAgeMilliseconds??SYSTEM_MAX_AGE_MS),Date.parse(s.quote.t)+(policy.quoteMaxAgeMilliseconds??QUOTE_MAX_AGE_MS),Date.parse(s.clock.next_close)-policy.closeBufferMinutes*60000,policy.transition?Date.parse(policy.transition.expiresAt):Infinity)};
}
