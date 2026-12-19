import test from 'node:test';
import assert from 'node:assert/strict';
const risk=await import('../src/live-risk.mjs').catch(()=>({}));
const now=Date.parse('2026-11-16T17:00:00Z');
const iso=n=>new Date(n).toISOString();
function fixture(){return {intent:{id:'intent',accountId:'account',mode:'live',payload:{order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}},snapshot:{mode:'live',capturedAt:iso(now),coherent:true,writerVerified:true,
 account:{id:'account',status:'ACTIVE',currency:'USD',cash:'1000',equity:'10000',non_marginable_buying_power:'900',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
 configuration:{max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0},
 clock:{is_open:true,timestamp:iso(now),next_close:'2026-11-16T21:00:00Z'},positions:[],orders:[],
 asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true,fractionable:true,exchange:'NASDAQ'},quote:{bp:99.99,ap:100,t:iso(now)},
 pacing:{referenceEquity:10000,spent:0,lastApprovalAt:null}},now};}
test('live risk validator exists',()=>assert.equal(typeof risk.validateLiveSnapshot,'function'));
test('eligible protected whole-share DAY limit passes actual numeric cash checks',()=>assert.doesNotThrow(()=>risk.validateLiveSnapshot(fixture())));
test('shared quote eligibility refuses a crossed book, not a merely wide one, and preserves freshness boundaries',()=>{
 assert.equal(typeof risk.validateLiveQuote,'function');
 // A limit order cannot fill outside its limit, so a wide-but-ordered book no
 // longer refuses: the approved limit bounds the fill and marketability
 // enforces it (buy ask<=limit, sell bid>=limit). Card 9a3d91de was refused on
 // a spread over $1.73 on PG, which PG does not trade at. What the percentage
 // was really doing on a single venue was guessing at data quality.
 for(const [bp,ap] of [[99.5,100.5],[99.495,100.505],[99.5,105],[50,150]])
  assert.doesNotThrow(()=>risk.validateLiveQuote({bp,ap,t:iso(now)},now),`bid ${bp} ask ${ap} is wide, not broken`);
 // Through the whole snapshot too, so drafting and execution agree.
 {const f=fixture();f.snapshot.quote={bp:99.5,ap:105,t:iso(now)};f.intent.payload.order.limitPrice='105.01';
  assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));}
 // Crossed is data corruption rather than a wide market, and still refuses --
 // for every caller, because the check lives in quoteNumbers.
 for(const quote of [{bp:100,ap:99,t:iso(now)},{bp:100.01,ap:100,t:iso(now)}])
  assert.throws(()=>risk.validateLiveQuote(quote,now),error=>error.code==='WIDE_QUOTE');
 {const f=fixture();f.snapshot.quote={bp:100,ap:99,t:iso(now)};
  assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='WIDE_QUOTE');}
 // Freshness is untouched by any of this.
 assert.doesNotThrow(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now-10000)},now));
 assert.doesNotThrow(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now-600000)},now));
 assert.throws(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now-1800001)},now),error=>error.code==='STALE_DATA');
 assert.throws(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now-86400000)},now),error=>error.code==='STALE_DATA');
 assert.throws(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now+2001)},now),error=>error.code==='STALE_DATA');
});
test('the observed HPE quote passes spread eligibility without relaxing its exact reviewed limit-price bounds',()=>{
 const f=fixture();f.intent.payload.order={...f.intent.payload.order,symbol:'HPE',limitPrice:'46.09'};f.intent.payload.protection.stopPrice='44.00';f.snapshot.asset.symbol='HPE';f.snapshot.quote={bp:45.69,ap:46.09,t:iso(now)};
 assert.doesNotThrow(()=>risk.validateLiveQuote(f.snapshot.quote,now));assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.intent.payload.order.limitPrice='46.08';assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PRICE_MOVED');
 f.intent.payload.order.limitPrice='46.56';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.intent.payload.order.limitPrice='46.09';f.snapshot.quote.t=iso(now-1800001);assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='STALE_DATA');
});
test('favorable quote moves preserve exact limits while worse prices and crossed protective triggers are blocked',()=>{
 assert.equal(typeof risk.validateLiveOrderQuote,'function');
 for(const side of ['buy','sell']){
  const f=fixture();f.intent.payload.order.side=side;
  if(side==='sell'){delete f.intent.payload.protection;f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];}
  f.snapshot.quote={bp:side==='buy'?97:103,ap:side==='buy'?97.01:103.01,t:iso(now)};
  const before=structuredClone(f.intent.payload);
  assert.doesNotThrow(()=>risk.validateLiveOrderQuote(f.intent.payload,f.snapshot.quote,now));
  assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));assert.deepEqual(f.intent.payload,before);
  f.snapshot.quote=side==='buy'?{bp:99.99,ap:100,t:iso(now)}:{bp:100,ap:100.01,t:iso(now)};
  assert.doesNotThrow(()=>risk.validateLiveOrderQuote(f.intent.payload,f.snapshot.quote,now));
  f.snapshot.quote=side==='buy'?{bp:100,ap:100.01,t:iso(now)}:{bp:99.99,ap:100,t:iso(now)};
  assert.throws(()=>risk.validateLiveOrderQuote(f.intent.payload,f.snapshot.quote,now),error=>error.code==='PRICE_MOVED');
  assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PRICE_MOVED');
 }
 const buy=fixture();buy.snapshot.quote={bp:95,ap:95.01,t:iso(now)};
 assert.throws(()=>risk.validateLiveOrderQuote(buy.intent.payload,buy.snapshot.quote,now),error=>error.code==='PROTECTION_PRICE');
 assert.throws(()=>risk.validateLiveSnapshot(buy),error=>error.code==='PROTECTION_PRICE');
 buy.snapshot.quote={bp:95.01,ap:95.02,t:iso(now)};assert.doesNotThrow(()=>risk.validateLiveOrderQuote(buy.intent.payload,buy.snapshot.quote,now));
 buy.snapshot.quote.t=iso(now-1800001);assert.throws(()=>risk.validateLiveOrderQuote(buy.intent.payload,buy.snapshot.quote,now),error=>error.code==='STALE_DATA');
});
test('fractional sales respect account permission without disabling whole-share orders',()=>{
 const sale=()=>{const f=fixture();f.intent.payload.order={...f.intent.payload.order,side:'sell',qty:'0.4',limitPrice:'99.99'};delete f.intent.payload.protection;f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];return f;};
 const disabled=sale();disabled.snapshot.configuration.fractional_trading=false;
 assert.throws(()=>risk.validateLiveSnapshot(disabled),error=>error.code==='FRACTIONAL_UNAVAILABLE');
 const enabled=sale();enabled.snapshot.configuration.fractional_trading=true;assert.doesNotThrow(()=>risk.validateLiveSnapshot(enabled));
 const whole=fixture();whole.snapshot.configuration.fractional_trading=false;assert.doesNotThrow(()=>risk.validateLiveSnapshot(whole));
 const absent=sale();assert.doesNotThrow(()=>risk.validateLiveSnapshot(absent));
 for(const value of [null,0,1,'false','true']){const invalid=sale();invalid.snapshot.configuration.fractional_trading=value;assert.throws(()=>risk.validateLiveSnapshot(invalid),error=>error.code==='INVALID_DATA');}
});
test('explicit configuration suspension blocks buys and sells even when account flags are clear',()=>{
 for(const side of ['buy','sell']){
  const f=fixture();f.intent.payload.order.side=side;
  if(side==='sell'){f.intent.payload.order.limitPrice='99.99';f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];}
  f.snapshot.configuration.suspend_trade=false;assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
  f.snapshot.configuration.suspend_trade=true;
  assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='TRADING_SUSPENDED');
 }
});
test('closing-only configuration blocks purchases but preserves covered long-position sales',()=>{
 const buy=fixture();buy.snapshot.configuration.closing_transactions_only=false;assert.doesNotThrow(()=>risk.validateLiveSnapshot(buy));
 buy.snapshot.configuration.closing_transactions_only=true;
 assert.throws(()=>risk.validateLiveSnapshot(buy),error=>error.code==='CLOSING_ONLY');
 const sell=fixture();sell.snapshot.configuration.closing_transactions_only=true;
 sell.intent.payload.order.side='sell';sell.intent.payload.order.limitPrice='99.99';
 sell.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(sell));
 sell.intent.payload.order.qty='1.1';assert.throws(()=>risk.validateLiveSnapshot(sell),error=>error.code==='INSUFFICIENT_SHARES');
});
test('present configuration restriction flags must be booleans while absence stays compatible',()=>{
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(fixture()));
 for(const flag of ['suspend_trade','closing_transactions_only'])for(const value of [null,undefined,0,1,'false','true']){
  const f=fixture();f.snapshot.configuration[flag]=value;
  assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='INVALID_DATA');
 }
});
test('margin settings, missing settled capacity, stale quotes and nonfractionable assets reject',()=>{
 for(const change of [f=>f.snapshot.configuration.max_margin_multiplier='4',f=>delete f.snapshot.account.non_marginable_buying_power,f=>f.snapshot.quote.t=iso(now-1800001),f=>{f.snapshot.asset.fractionable=false;f.intent.payload.order.qty='0.4';},f=>f.snapshot.account.cash='-1']){
  const f=fixture();change(f);assert.throws(()=>risk.validateLiveSnapshot(f));
 }
});
test('buy uses the lesser cash ceiling and includes cash buffer',()=>{
 const f=fixture();f.snapshot.account.cash='50';f.snapshot.account.non_marginable_buying_power='5000';assert.throws(()=>risk.validateLiveSnapshot(f),/cash/i);
 f.snapshot.account.cash='5000';f.snapshot.account.non_marginable_buying_power='50';assert.throws(()=>risk.validateLiveSnapshot(f),/cash/i);
});
test('protected shares, external buy orders and unknown asset classifications block',()=>{
 const f=fixture();f.intent.payload.order.side='sell';f.intent.payload.order.limitPrice='99.99';f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'0.2',market_value:'100'}];assert.throws(()=>risk.validateLiveSnapshot(f),/shares/i);
 const g=fixture();g.snapshot.orders=[{side:'buy',symbol:'MSFT',status:'new',type:'limit',qty:'1',filled_qty:'0',limit_price:'100'}];assert.throws(()=>risk.validateLiveSnapshot(g),/order/i);
 const h=fixture();h.intent.payload.order.symbol='UNVERIFIED';h.snapshot.asset.symbol='UNVERIFIED';assert.throws(()=>risk.validateLiveSnapshot(h),/classification/i);
});
test('opening allowance, daily budget and close buffer remain while timed cadence is removed',()=>{
 for(const time of ['2026-11-16T14:35:00Z','2026-11-16T20:45:00Z']){const f=fixture();f.now=Date.parse(time);f.snapshot.capturedAt=f.snapshot.clock.timestamp=f.snapshot.quote.t=time;assert.throws(()=>risk.validateLiveSnapshot(f),/pacing/i);}
 const f=fixture();f.snapshot.pacing.lastApprovalAt=iso(now);assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 const g=fixture();g.snapshot.pacing.spent=15000;assert.throws(()=>risk.validateLiveSnapshot(g),/turnover/i);
 const h=fixture();h.snapshot.clock.next_close='2026-11-16T17:15:00Z';assert.throws(()=>risk.validateLiveSnapshot(h),/pacing/i);
});
test('cash-only configuration never changes existing holdings or protective orders',()=>{
 const f=fixture();f.snapshot.orders=[{symbol:'ARCC',side:'sell',type:'trailing_stop',status:'new',qty:'2',filled_qty:'0'}];const before=structuredClone(f);risk.validateLiveSnapshot(f);assert.deepEqual(f,before);
});
test('changed snapshots and shorts reject before submission',()=>{
 const f=fixture();f.snapshot.coherent=false;assert.throws(()=>risk.validateLiveSnapshot(f),/snapshot/i);
 const g=fixture();g.snapshot.account.short_market_value='-100';assert.throws(()=>risk.validateLiveSnapshot(g),/short/i);
});
test('null or coerced account numbers and missing cadence evidence fail closed',()=>{
 for(const value of [null,'',false,[],undefined]){
  const f=fixture();f.snapshot.account.short_market_value=value;assert.throws(()=>risk.validateLiveSnapshot(f),/account|short/i);
  const g=fixture();g.snapshot.pacing.lastApprovalAt=value;if(value!==null)assert.throws(()=>risk.validateLiveSnapshot(g),/pacing/i);
 }
});
test('omitted optional options metadata does not invent permissions or block equity-only execution',()=>{
 const f=fixture();delete f.snapshot.configuration.max_options_trading_level;
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 assert.equal(f.snapshot.configuration.max_options_trading_level,undefined);
 for(const level of [null,1,'0']){const g=fixture();g.snapshot.configuration.max_options_trading_level=level;assert.throws(()=>risk.validateLiveSnapshot(g),/settings/i);}
 const option=fixture();delete option.snapshot.configuration.max_options_trading_level;option.snapshot.asset.class='us_option';assert.throws(()=>risk.validateLiveSnapshot(option),/equity/i);
});
test('whole-share buys below one dollar reject while small covered fractional sells remain permitted',()=>{
 const f=fixture();f.intent.payload.order.limitPrice='0.50';f.intent.payload.protection.stopPrice='0.40';f.snapshot.quote={bp:.4999,ap:.5,t:iso(now)};
 assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='MINIMUM_BUY');
 f.intent.payload.order.qty='2';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.intent.payload.order.side='sell';f.intent.payload.order.qty='0.1';f.intent.payload.order.limitPrice='0.4999';delete f.intent.payload.protection;
 f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'.5'}];f.snapshot.positions[0].market_value='0.5';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
});

test('new buys require a reviewed whole-share stop below the fresh bid and healthy coverage',()=>{
 const f=fixture();f.intent.payload.order.qty='1';delete f.intent.payload.protection;
 assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PROTECTION_REQUIRED');
 f.intent.payload.protection={type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false};
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 // A stop above the fresh bid is still its own distinct rejection. The quote is
 // widened here so the stop can clear the 2% minimum distance and still sit
 // above the bid, which a one-cent spread makes impossible.
 f.snapshot.quote.bp=96;f.snapshot.quote.ap=96.5;
 f.intent.payload.protection.stopPrice='97.00';assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PROTECTION_PRICE');
 f.snapshot.quote.bp=99.99;f.snapshot.quote.ap=100;
 f.intent.payload.protection.stopPrice='95.00';f.snapshot.protectionReady=false;
 assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PROTECTION_UNRESOLVED');
 delete f.snapshot.protectionReady;f.intent.payload.order.qty='0.4';
 assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PROTECTION_REQUIRED');
});

function timed(time,{close='2026-11-16T21:00:00Z',qty='1',spent=0}={}){
 const f=fixture();f.now=Date.parse(time);f.snapshot.capturedAt=f.snapshot.clock.timestamp=f.snapshot.quote.t=time;
 f.snapshot.clock.next_close=close;f.intent.payload.order.qty=qty;f.snapshot.pacing.spent=spent;return f;
}
test('the full daily turnover is unavailable at9:44 and entirely available at9:45, with no intraday drip',()=>{
 assert.throws(()=>risk.validateLiveSnapshot(timed('2026-11-16T14:44:00Z')),e=>e.code==='PACING_WINDOW');
 // The whole 150% is released the moment the window opens; there is no ramp.
 const open=timed('2026-11-16T14:45:00Z');
 const a=risk.livePacingAllowance({equity:10000,referenceEquity:10000,spent:0,clock:open.snapshot.clock,now:open.now});
 assert.equal(a.released,15000);assert.equal(a.remaining,15000);
 // Spend still reduces the allowance and still binds exactly.
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(timed('2026-11-16T14:45:00Z',{qty:'2',spent:14800})));
 assert.throws(()=>risk.validateLiveSnapshot(timed('2026-11-16T14:45:00Z',{qty:'2',spent:14800.01})),e=>e.code==='TURNOVER_LIMIT');
});
test('the allowance is a flat150% for full and early sessions and never exceeds it',()=>{
 assert.equal(typeof risk.livePacingAllowance,'function');
 // Same released figure early and late in the session, and for an early close.
 for(const [time,close] of [['2026-11-16T14:46:00Z','2026-11-16T21:00:00Z'],['2026-11-16T17:37:30Z','2026-11-16T21:00:00Z'],['2026-11-16T16:07:30Z','2026-11-16T18:00:00Z']]){
  const f=timed(time,{close});const a=risk.livePacingAllowance({equity:10000,referenceEquity:10000,spent:800,clock:f.snapshot.clock,now:f.now});
  assert.equal(a.inWindow,true);assert.equal(a.released,15000);assert.equal(a.remaining,14200);
  // Probe the turnover edge with spend, not order size, so cash and per-name
  // limits cannot mask it: 150% of 10000 leaves exactly 200 at spent=14800.
  assert.doesNotThrow(()=>risk.validateLiveSnapshot(timed(time,{close,qty:'2',spent:14800})));
  assert.throws(()=>risk.validateLiveSnapshot(timed(time,{close,qty:'2',spent:14800.01})),e=>e.code==='TURNOVER_LIMIT');
 }
 // The 150% cap still exhausts, and the window shuts 15 minutes early (was 30 until 2026-12-18).
 for(const [time,close] of [['2026-11-16T20:44:59Z','2026-11-16T21:00:00Z'],['2026-11-16T17:44:59Z','2026-11-16T18:00:00Z']]){
  const f=timed(time,{close}),a=risk.livePacingAllowance({equity:10000,referenceEquity:10000,spent:15000,clock:f.snapshot.clock,now:f.now});
  assert.equal(a.released,15000);assert.equal(a.remaining,0);assert.throws(()=>risk.validateLiveSnapshot({...f,snapshot:{...f.snapshot,pacing:{...f.snapshot.pacing,spent:15000}}}),e=>e.code==='TURNOVER_LIMIT');
  f.now+=1000;f.snapshot.capturedAt=f.snapshot.clock.timestamp=f.snapshot.quote.t=iso(f.now);
  assert.throws(()=>risk.validateLiveSnapshot(f),e=>e.code==='PACING_WINDOW');
 }
});
test('no per-order slice cap remains: exits are bounded by shares held and buys by the per-name limit',()=>{
 const f=timed('2026-11-16T17:37:30Z',{qty:'5'});assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 // A buy is still concentration-bound, now at 35% of equity. Fund the fixture
 // past its 850 cash ceiling so the concentration caps are what actually bind.
 f.snapshot.account.cash='10000';f.snapshot.account.non_marginable_buying_power='10000';
 f.intent.payload.order.qty='36';assert.throws(()=>risk.validateLiveSnapshot(f),e=>e.code==='NAME_LIMIT');
 // The flat daily turnover still bounds any single order however large the
 // name cap is. At 150% the name cap binds long before it on a fresh day, so
 // this probes the turnover edge with spend rather than with size.
 f.intent.payload.order.qty='21';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.snapshot.pacing.spent=12901;assert.throws(()=>risk.validateLiveSnapshot(f),e=>e.code==='TURNOVER_LIMIT');
 f.snapshot.pacing.spent=0;
 f.intent.payload.order.qty='5';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.intent.payload.order.side='sell';f.snapshot.quote.bp=100;f.snapshot.quote.ap=100.01;delete f.intent.payload.protection;
 f.snapshot.positions=[{symbol:'AAPL',qty:'10',qty_available:'10',market_value:'1000'}];
 // An exit larger than the old 5% slice now succeeds; the whole position can go
 // in one order, and only the shares actually available bound it.
 f.intent.payload.order.qty='5.01';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.intent.payload.order.qty='10';assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.intent.payload.order.qty='10.01';assert.throws(()=>risk.validateLiveSnapshot(f),e=>e.code==='INSUFFICIENT_SHARES');
 f.intent.payload.order.qty='5';f.snapshot.pacing.lastApprovalAt=iso(f.now);assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.snapshot.pacing.lastApprovalAt=iso(f.now-11*60000);assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
});

test('shared allowance uses the lesser daily reference, excludes closed or next-day sessions and rejects malformed spend',()=>{
 const f=timed('2026-11-16T17:37:30Z'),input={equity:10000,referenceEquity:9000,spent:0,clock:f.snapshot.clock,now:f.now};
 const first=risk.livePacingAllowance(input),declined=risk.livePacingAllowance({...input,equity:9000,referenceEquity:10000});
 assert.equal(first.released,13500);assert.deepEqual(first,declined);
 for(const clock of [{...input.clock,is_open:false},{...input.clock,next_close:'2026-11-17T21:00:00Z'}])assert.equal(risk.livePacingAllowance({...input,clock}).remaining,0);
 for(const spent of [-1,null,'',NaN])assert.throws(()=>risk.livePacingAllowance({...input,spent}));
});

test('quote freshness is minutes while account and clock freshness stay seconds',()=>{
 // A reviewed DAY limit order caps its own execution price, so a minutes-old IEX
 // quote cannot fill worse than approved. A stale ACCOUNT snapshot can
 // double-spend cash, so that budget is intentionally unchanged.
 assert.equal(risk.LIVE_POLICY.quoteMaxAgeMilliseconds,1800000);
 assert.equal(risk.LIVE_POLICY.systemMaxAgeMilliseconds,10000);
 for(const age of [0,60000,600000,1800000])assert.doesNotThrow(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now-age)},now),`quote age ${age} should pass`);
 for(const age of [1800001,3600000,86400000])assert.throws(()=>risk.validateLiveQuote({bp:99.99,ap:100,t:iso(now-age)},now),error=>error.code==='STALE_DATA',`quote age ${age} should fail`);
 const stale=fixture();stale.snapshot.capturedAt=iso(now-10001);
 assert.throws(()=>risk.validateLiveSnapshot(stale),error=>error.code==='STALE_DATA');
 const staleClock=fixture();staleClock.snapshot.clock={...staleClock.snapshot.clock,timestamp:iso(now-10001)};
 assert.throws(()=>risk.validateLiveSnapshot(staleClock),error=>error.code==='STALE_DATA');
});

test('a wide book no longer bounds an exit by size; the approved limit does',()=>{
 // This replaces a size-and-percentage allowance on the ORDER path. It is gone
 // because it was never what protected the fill: a sell fills at or above its
 // limit or not at all, whatever the spread, so refusing a 10-share exit on a
 // 4% book withheld an exit the limit had already made safe.
 const wide=f=>{f.snapshot.quote.bp=96;f.snapshot.quote.ap=100;return f;};  // 4.08% spread
 const sell=(qty,limit)=>{
  const f=wide(fixture());
  f.intent.payload.order={...f.intent.payload.order,side:'sell',qty,limitPrice:limit};
  delete f.intent.payload.protection;
  f.snapshot.positions=[{symbol:'AAPL',qty:'50',qty_available:'50',market_value:'4800'}];
  return f;
 };
 // Dust and a large exit alike, now that size is not the question.
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(sell('0.2','90.00')));
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(sell('10','90.00')));
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(sell('10','1.00')));
 // A buy on the same wide book, equally.
 const buy=wide(fixture());buy.intent.payload.order={...buy.intent.payload.order,qty:'1',limitPrice:'100.00'};
 buy.intent.payload.protection.stopPrice='90.00';
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(buy));
 // What still bounds it is the limit. A sell wanting more than the bid is
 // refused, and the refusal names the price, not the spread.
 assert.throws(()=>risk.validateLiveSnapshot(sell('10','96.01')),e=>e.code==='PRICE_MOVED');
 // And a crossed book refuses whatever the size or the limit.
 const broken=sell('0.2','70.00');broken.snapshot.quote.bp=100;broken.snapshot.quote.ap=99;
 assert.throws(()=>risk.validateLiveSnapshot(broken),e=>e.code==='WIDE_QUOTE');
});

test('the dust allowance survives where it still means something: a stop with no limit to bound it',()=>{
 // A triggered stop becomes a MARKET order, so nothing caps its fill and the
 // spread is the whole exposure. That is why the percentage and its dollar
 // ceiling stay on this path and only this path.
 const card=(change={})=>({protect:{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false,...change},
  rationale:'x',risk:'y',sources:[{title:'Fixture',url:'https://www.sec.gov/'}]});
 // A protect card is whole-shares only, so dust here is a cheap single share,
 // never a fraction -- worth pinning, since the fractional stubs this allowance
 // was originally written for cannot reach this path at all.
 assert.throws(()=>risk.validateLiveProtectQuote(card({qty:'0.2'}),{bp:99.99,ap:100,t:iso(now)},now),
  e=>e.status===400&&/whole shares/.test(e.message));
 // 4.08% over 6 shares worth ~576 dollars: not dust, so 1% refuses it.
 const wide={bp:96,ap:100,t:iso(now)};
 assert.throws(()=>risk.validateLiveProtectQuote(card(),wide,now),e=>e.code==='WIDE_QUOTE');
 // The same book over one share worth 96 dollars is dust: the wider cap applies
 // and the concession is 2 dollars.
 assert.doesNotThrow(()=>risk.validateLiveProtectQuote(card({qty:'1'}),wide,now));
 // Bounded twice. At bid 70 / ask 100 the single share is still under the value
 // ceiling, but the 15-dollar concession breaks the cost ceiling, so it loses
 // the wider cap and 1% refuses it again.
 assert.throws(()=>risk.validateLiveProtectQuote(card({qty:'1'}),{bp:70,ap:100,t:iso(now)},now),
  e=>e.code==='WIDE_QUOTE');
});
// Owner, 2026-12-18: a stop over shares already held tolerates a 2% book (was 1%);
// an order that must fill now stays at 1%, and a crossed book is refused either way.
test('a protect card accepts a spread up to 2% of the midpoint, refuses more, and still refuses a crossed book',()=>{
 const card={protect:{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false},
  rationale:'x',risk:'y',sources:[{title:'Fixture',url:'https://www.sec.gov/'}]};
 const spread=(bid,ask)=>(ask-bid)/((ask+bid)/2)*100;
 assert.ok(spread(99,100.9)>1&&spread(99,100.9)<2);
 assert.doesNotThrow(()=>risk.validateLiveProtectQuote(card,{bp:99,ap:100.9,t:iso(now)},now),'1.9% is now fine for a stop');
 assert.ok(spread(98,100.5)>2);
 assert.throws(()=>risk.validateLiveProtectQuote(card,{bp:98,ap:100.5,t:iso(now)},now),e=>e.code==='WIDE_QUOTE');
 assert.throws(()=>risk.validateLiveProtectQuote(card,{bp:100,ap:99,t:iso(now)},now),e=>e.code==='WIDE_QUOTE','crossed');
 assert.equal(risk.LIVE_POLICY.maxQuoteSpreadPercent,1,'orders keep the 1% spread cap');
});
test('the real ILMN book that once blocked three exits now blocks nothing',()=>{
 // Real numbers from 2026-11-25: bid 199.73 / ask 212.76, a 6.32% IEX spread,
 // against a 0.174741332-share position worth about $34.90 at the bid. That
 // book once needed a size-and-dollar allowance to be sellable at all, and
 // three sell cards in one day were drafted against a position the server had
 // already decided could not be sold.
 //
 // Under the limit-bounds-the-fill rule the whole question dissolves: the book
 // is wide, not crossed, so it refuses no one -- any size, any side, with or
 // without a quantity to describe. The sellQty argument is gone, and passing
 // one is simply ignored rather than changing the answer.
 const now=Date.parse('2026-11-25T20:51:11.000Z');
 const quote={bp:199.73,ap:212.76,t:new Date(now).toISOString()};
 assert.doesNotThrow(()=>risk.validateLiveQuote(quote,now));
 for(const sellQty of ['0.174741332','5','0',undefined])
  assert.doesNotThrow(()=>risk.validateLiveQuote(quote,now,{sellQty}),`sellQty ${sellQty} must not change the answer`);
 // Even a book far wider than any allowance ever granted.
 assert.doesNotThrow(()=>risk.validateLiveQuote({bp:150,ap:212.76,t:new Date(now).toISOString()},now));
 // Crossing it is what still refuses.
 assert.throws(()=>risk.validateLiveQuote({bp:212.76,ap:199.73,t:new Date(now).toISOString()},now),
  e=>e.code==='WIDE_QUOTE');
});
test('a stop inside the minimum distance is refused, however the quote looks',()=>{
 // Every real stop-out so far triggered within 24 hours, one after 1.4 hours on
 // a 1.2% stop. A stop that close is inside ordinary intraday movement.
 const buy=(stop)=>{const f=fixture();f.intent.payload.order.qty='1';
  f.intent.payload.protection={type:'stop',stopPrice:stop,timeInForce:'gtc',extendedHours:false};return f;};
 for(const tooTight of ['99.00','98.50','98.01'])
  assert.throws(()=>risk.validateLiveSnapshot(buy(tooTight)),e=>e.code==='PROTECTION_REQUIRED',`${tooTight} must be refused`);
 // Exactly 2% below the 100.00 limit is allowed, as is anything wider.
 for(const ok of ['98.00','95.00','90.00'])
  assert.doesNotThrow(()=>risk.validateLiveSnapshot(buy(ok)),`${ok} must be allowed`);
});

test('a recorded listing venue is tradable, an unrecorded one is refused, and no module keeps its own venue list',()=>{
 // CFR moved its primary listing NYSE -> TXSE on 2026-11-12 while the shares
 // were held. Status, tradability, asset class, policy membership, available
 // quantity and even the dust-spread allowance all passed; the exit was
 // refused ASSET_UNAVAILABLE on the venue alone, and this desk is the owner's
 // only route to the account. A venue list goes stale without anything here
 // changing, so it is policy data with one definition, not a literal.
 assert.ok(Array.isArray(risk.LIVE_POLICY.listedExchanges)&&risk.LIVE_POLICY.listedExchanges.includes('TXSE'));
 for(const exchange of risk.LIVE_POLICY.listedExchanges){
  const f=fixture();f.snapshot.asset.exchange=exchange;
  assert.doesNotThrow(()=>risk.validateLiveSnapshot(f),`${exchange} is recorded and must be tradable`);
 }
 // Fail closed everywhere else: an unknown venue is not licence to trade.
 for(const exchange of ['OTC','PINK','OTCBB','','txse','NYSE ',null,undefined,0,['NYSE']]){
  const f=fixture();f.snapshot.asset.exchange=exchange;
  assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='ASSET_UNAVAILABLE',`${String(exchange)} must be refused`);
 }
 // The review gate and the holdings view must refuse the same venues. When only
 // one of them knew the list, the desk rendered an enabled Sell button whose
 // request could not succeed -- the same render/act split as the dead cancel.
 for(const file of ['src/live-risk.mjs','src/position-valuation.mjs']){
  const text=readFileSync(new URL('../'+file,import.meta.url),'utf8');
  const copies=(text.match(/\[\s*'NYSE'/g)||[]).length;
  assert.equal(copies,file==='src/live-risk.mjs'?1:0,
   `${file} keeps ${copies} venue list literal(s); the only one allowed is LIVE_POLICY.listedExchanges.`);
  assert.match(text,/listedExchanges/,`${file} must decide venue eligibility through the shared list.`);
 }
 assert.match(readFileSync(new URL('../src/live-risk.mjs',import.meta.url),'utf8'),
  /listedExchanges:Object\.freeze\(\[\s*'NYSE'/,'the one venue literal must be the policy definition itself.');
});
import {readFileSync} from 'node:fs';

test('a stub the account actually holds can be exited, with the dollars given up still capped',()=>{
 // A 0.499-share GH holding worth $82.54 was refused WIDE_QUOTE with no other
 // way out of it: the value ceiling was $60, so the stub was permanently
 // unsellable here, and this desk is the only route to the account.
 assert.equal(82.54<=risk.LIVE_POLICY.dustExitMaxValue,true,'the stranded GH stub is now inside the dust allowance');
 // What bounds the damage is the absolute cost, not the position size. At the
 // ceiling it is still four dollars.
 assert.equal(risk.LIVE_POLICY.dustExitMaxSpreadCost,4,'the dollars given up are unchanged');
 // So the widest spread a ceiling-sized stub may cross is bounded by cost, not
 // by the 25% percentage allowance: $4 of midpoint on $120 is about 6.7%.
 const midpointCost=risk.LIVE_POLICY.dustExitMaxSpreadCost/risk.LIVE_POLICY.dustExitMaxValue*100*2;
 assert.ok(midpointCost<risk.LIVE_POLICY.dustExitSpreadPercent,
  'at the value ceiling the cost ceiling binds first, so raising the value cap cannot widen the worst loss');
 // And an ordinary-sized sell is untouched by any of this.
 assert.equal(risk.LIVE_POLICY.maxQuoteSpreadPercent,1);
});

// The relaxation that lets ARCC's free remainder out from behind its stop has
// three boundaries, and each is the reason the rule was conservative before.
const stopOrder=(changes={})=>({id:'native-stop',client_order_id:'native-stop-client',symbol:'AAPL',
 side:'sell',type:'trailing_stop',status:'new',qty:'2',filled_qty:'0',time_in_force:'gtc',...changes});
function sellFixture(orders,qty='0.4964'){
 const f=fixture();
 f.intent.payload={order:{symbol:'AAPL',side:'sell',qty,limitPrice:'19.00',timeInForce:'day'}};
 f.snapshot.quote={bp:19.05,ap:19.06,t:iso(now)};
 f.snapshot.positions=[{symbol:'AAPL',qty:'2.4964',qty_available:'0.4964',market_value:'48'}];
 f.snapshot.orders=orders;
 return f;
}

test('a sell of the free remainder is admitted beside a native protective stop',()=>{
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(sellFixture([stopOrder()])));
 // The shares the stop holds are still not for sale.
 assert.throws(()=>risk.validateLiveSnapshot(sellFixture([stopOrder()],'1.5')),
  error=>error.code==='INSUFFICIENT_SHARES');
});

test('the relaxation does not reach buys, which never join an open order',()=>{
 const f=sellFixture([stopOrder()]);
 f.intent.payload={order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'19.10',timeInForce:'day'},
  protection:{type:'stop',stopPrice:'18.00',timeInForce:'gtc',extendedHours:false}};
 f.snapshot.quote={bp:19.05,ap:19.06,t:iso(now)};
 assert.throws(()=>risk.validateLiveSnapshot(f),error=>error.code==='PROTECTED_POSITION');
});

test('the relaxation does not reach resting orders or exit pairs, which fill with no fresh check',()=>{
 // A reviewed resting limit can fill on a later session against no quote or
 // risk recheck, so its reservation is not something a second card may trade
 // against -- unlike a stop, which reserves only its own shares right now.
 const resting=sellFixture([{id:'rest',client_order_id:'rest-client',symbol:'AAPL',side:'buy',
  type:'limit',status:'new',qty:'1',filled_qty:'0',time_in_force:'gtc',limit_price:'18.00'}]);
 resting.snapshot.restingClientOrderIds=['rest-client'];
 assert.throws(()=>risk.validateLiveSnapshot(resting),error=>error.code==='PROTECTED_POSITION');

 const pair=sellFixture([{id:'oco',client_order_id:'oco-client',symbol:'AAPL',side:'sell',
  type:'limit',order_class:'oco',status:'held',qty:'2',filled_qty:'0',time_in_force:'gtc',limit_price:'25.00'}]);
 pair.snapshot.protectiveExitClientOrderIds=['oco-client'];
 assert.throws(()=>risk.validateLiveSnapshot(pair),error=>error.code==='PROTECTED_POSITION');
});

test('a stop that is not working no longer reserves anything, and an unknown order still blocks',()=>{
 // A filled or cancelled stop holds no shares, so it is not a protective stop
 // for this purpose; it is an unexplained order and EXTERNAL_ORDER catches it.
 assert.throws(()=>risk.validateLiveSnapshot(sellFixture([stopOrder({status:'filled'})])),
  error=>error.code==='EXTERNAL_ORDER');
 assert.throws(()=>risk.validateLiveSnapshot(sellFixture([stopOrder({side:'buy',type:'stop'})])),
  error=>error.code==='EXTERNAL_ORDER');
});

test('the protect-a-holding quote check validates the card itself, not only its price against the quote',()=>{
 // Callers reach this with a payload they are expected to have normalized, so
 // it re-derives the terms rather than trusting the object it was handed. A
 // malformed card must be refused here even when the quote is perfectly fine.
 const quote={bp:99.99,ap:100,t:iso(now)};
 const card=(change={})=>({protect:{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false,...change},
  rationale:'x',risk:'y',sources:[{title:'Fixture',url:'https://www.sec.gov/'}]});
 assert.doesNotThrow(()=>risk.validateLiveProtectQuote(card(),quote,now));
 for(const change of [{qty:'6.5'},{qty:'0'},{symbol:'aapl'},{timeInForce:'day'},{extendedHours:true},{stopPrice:'0'}]){
  assert.throws(()=>risk.validateLiveProtectQuote(card(change),quote,now),
   error=>error.status===400,JSON.stringify(change));
 }
 // And a stop through the bid is still refused as already triggered.
 assert.throws(()=>risk.validateLiveProtectQuote(card({stopPrice:'100.00'}),quote,now),
  error=>error.code==='PROTECTION_PRICE'&&/below the current bid/.test(error.message));
})
