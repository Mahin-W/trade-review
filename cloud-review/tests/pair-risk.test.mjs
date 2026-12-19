// Owner allocation (2026-12-18): swing longs <= 50% of equity, pair sleeve
// <= 30% gross, a pair symbol is tradable only through its pair. Each test pins
// one guard in validateLiveSnapshot; plain-buy behaviour below the caps is
// pinned unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as risk from '../src/live-risk.mjs';

const now=Date.parse('2026-11-16T17:00:00Z');
const iso=n=>new Date(n).toISOString();
const PAIR_ID='11111111-1111-4111-8111-111111111111',HASH='a'.repeat(64);
const asset=symbol=>({symbol,class:'us_equity',status:'active',tradable:true,fractionable:true,shortable:true,easy_to_borrow:true,exchange:'NASDAQ'});
const row=(o={})=>({id:'22222222-2222-4222-8222-222222222222',short_symbol:'XOM',long_symbol:'CVX',short_qty:'100',long_qty:'100',short_filled_qty:'100',long_filled_qty:'100',state:'OPEN',...o});
const pos=(symbol,qty,value)=>({symbol,qty:String(qty),qty_available:String(qty),market_value:String(value)});
const ctx=(rows=[],intentPair=null)=>({rows,intentPair});
const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};
const ok=f=>assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
const refused=(f,expected)=>assert.throws(()=>risk.validateLiveSnapshot(f),code(expected));

// Equity 100,000 and ample cash; the AAPL quote is 99.99/100.
function base(order,{positions=[],pairContext=ctx(),protection,pairLeg}={}){
 const payload={order:{symbol:'AAPL',timeInForce:'day',limitPrice:'100.00',...order}};
 if(protection!==false)payload.protection=protection??(order.side==='short'
  ?{type:'stop',stopPrice:'103.00',timeInForce:'gtc',extendedHours:false}:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false});
 if(order.side==='sell'||order.side==='cover')delete payload.protection;
 if(pairLeg)payload.pairLeg=pairLeg;
 const symbol=payload.order.symbol;
 const snapshot={mode:'live',capturedAt:iso(now),coherent:true,writerVerified:true,
  account:{id:'account',status:'ACTIVE',currency:'USD',cash:'100000',equity:'100000',non_marginable_buying_power:'100000',short_market_value:'0',shorting_enabled:true,trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
  configuration:{max_margin_multiplier:'2',no_shorting:false,max_options_trading_level:0},
  clock:{is_open:true,timestamp:iso(now),next_close:'2026-11-16T21:00:00Z'},positions,orders:[],
  asset:asset(symbol),quote:order.side==='short'?{bp:100,ap:100.01,t:iso(now)}:{bp:99.99,ap:100,t:iso(now)},shortingActive:true,shortProtectionReady:true,
  pacing:{referenceEquity:100000,spent:0,lastApprovalAt:null}};
 if(pairContext!==undefined)snapshot.pairContext=pairContext;
 return {intent:{id:'intent',accountId:'account',mode:'live',payload},snapshot,now};
}
const buy=(qty,opts)=>base({side:'buy',qty:String(qty)},opts);
const leg=(n)=>({pairId:PAIR_ID,leg:n,parentHash:HASH});
// Entry leg 1: short AAPL against partner MSFT; newPairGross is both legs' notional.
const entry1=(newPairGross,{qty='100',rows=[],positions=[],orders=[]}={})=>{
 const f=base({side:'short',qty},{positions,pairLeg:leg(1),pairContext:ctx(rows,{pairId:PAIR_ID,kind:'entry',leg:1,partnerSymbol:'MSFT',newPairGross})});
 f.snapshot.orders=orders;return f;
};
// An existing OPEN pair: short 100 XOM and long 100 CVX, 100 each, 20,000 gross.
const openPairPositions=()=>[pos('XOM',-100,-10000),pos('CVX',100,10000)];

test('policy carries the owner allocation and keeps the account-wide gross backstop',()=>{
 assert.equal(risk.LIVE_POLICY.swingLongPercent,50);
 assert.equal(risk.LIVE_POLICY.pairSleevePercent,30);
 assert.equal(risk.LIVE_POLICY.grossPercent,90);
 assert.equal(risk.LIVE_POLICY.shortGrossPercent,20);
});

test('existing checks are unchanged for a plain buy below the caps, with or without an empty pair context',()=>{
 ok(buy(100));ok(buy(100,{pairContext:undefined}));ok(buy(100,{pairContext:ctx([row({state:'CLOSED',short_symbol:'AAPL'})])}));
 // Every pre-existing refusal still fires first-hand.
 const closed=buy(100);closed.snapshot.clock.is_open=false;refused(closed,'MARKET_CLOSED');
 const cash=buy(100);cash.snapshot.account.cash='5000';refused(cash,'INSUFFICIENT_CASH');
 const name=buy(100,{positions:[pos('AAPL',350,35000)]});refused(name,'NAME_LIMIT');
 const owned=row({short_symbol:'XOM',long_symbol:'MSFT',long_qty:'450',long_filled_qty:'450'});
 const sector=buy(100,{positions:[pos('MSFT',450,45000),pos('XOM',-100,-10000)],pairContext:ctx([owned])});refused(sector,'SECTOR_LIMIT');
 const gross=buy(100,{positions:[pos('KO',450,45000),pos('PG',400,40000)]});refused(gross,'GROSS_LIMIT');
});

test('swing cap: exactly 50% of equity is allowed, one cent more is refused',()=>{
 ok(buy(100,{positions:[pos('KO',400,40000)]}));
 refused(buy(100,{positions:[pos('KO',400,40000.01)]}),'SWING_LIMIT');
});

test('a pair leg-2 buy is not counted against the swing cap, but still passes cash and the other limits',()=>{
 const rows=[row({id:'p',short_symbol:'XOM',long_symbol:'AAPL',long_filled_qty:'0',state:'OPENING'})];
 const ip={pairId:PAIR_ID,kind:'entry',leg:2,partnerSymbol:'XOM'};
 const make=(positions,qty)=>base({side:'buy',qty:String(qty)},{positions,pairLeg:leg(2),pairContext:ctx(rows,ip)});
 // 45,000 of swing longs plus 10,000 would breach 50% for a swing buy, not for leg 2.
 const swingPositions=[pos('KO',450,45000),pos('XOM',-100,-10000)];
 refused(buy(100,{positions:swingPositions.slice(0,1).concat(pos('PG',50,5000))}),'SWING_LIMIT');
 ok(make(swingPositions,100));
 const cash=make(swingPositions,100);cash.snapshot.account.cash='5000';refused(cash,'INSUFFICIENT_CASH');
 const gross=make([pos('KO',450,45000),pos('PG',400,40000),pos('XOM',-100,-10000)],100);refused(gross,'GROSS_LIMIT');
 const name=make([pos('AAPL',350,35000),pos('XOM',-100,-10000)],100);refused(name,'NAME_LIMIT');
});

test('pair-owned longs are not double counted as swing longs',()=>{
 // 30,000 of MSFT is wholly pair-owned: only KO's 40,000 plus the 10,000 buy count.
 const pairRow=row({short_symbol:'XOM',long_symbol:'MSFT',long_qty:'300',long_filled_qty:'300'});
 const positions=[pos('MSFT',300,30000),pos('KO',400,40000),pos('XOM',-100,-10000)];
 ok(buy(100,{positions,pairContext:ctx([pairRow])}));
 refused(buy(100,{positions:[pos('MSFT',300,30000),pos('KO',400,40000.01),pos('XOM',-100,-10000)],pairContext:ctx([pairRow])}),'SWING_LIMIT');
 // Only the pair-owned share of a larger holding is excluded: 200 of 400 MSFT.
 const half=row({short_symbol:'XOM',long_symbol:'MSFT',long_qty:'200',long_filled_qty:'200'});
 ok(buy(100,{positions:[pos('MSFT',400,40000),pos('KO',200,20000),pos('XOM',-100,-10000)],pairContext:ctx([half])}));
 refused(buy(100,{positions:[pos('MSFT',400,40000),pos('KO',200,20000.01),pos('XOM',-100,-10000)],pairContext:ctx([half])}),'SWING_LIMIT');
 // With no pair rows the same holdings are all swing and the cap bites.
 refused(buy(100,{positions}),'SWING_LIMIT');
});

test('gross and sector limits still bind when pair-owned longs exist (sector counts pair longs)',()=>{
 // 42,000 of MSFT is wholly pair-owned, so it is exempt from the swing cap but
 // still counts toward gross and toward its sector. (Above the 30% sleeve on
 // purpose: a plain buy does not check the sleeve, and 50 + 30 < 90 otherwise.)
 const pairRow=row({short_symbol:'XOM',long_symbol:'MSFT',long_qty:'420',long_filled_qty:'420'});
 const withPair=(positions,qty)=>buy(qty,{positions:[pos('MSFT',420,42000),pos('XOM',-100,-10000),...positions],pairContext:ctx([pairRow])});
 // Gross: 45,000 swing + 42,000 pair = 87,000. A 3,000 buy lands exactly on 90%.
 const ko=[pos('KO',450,45000)];
 ok(withPair(ko,30));
 refused(withPair(ko,31),'GROSS_LIMIT');
 // Swing stays under 50% here (45,000 + 3,100), so the refusal is the gross cap, not SWING_LIMIT.
 // Sector: technology holds 42,000 of pair-owned MSFT; AAPL is technology too.
 const pg=[pos('PG',300,30000)];
 ok(withPair(pg,80));
 refused(withPair(pg,81),'SECTOR_LIMIT');
});

test('pair sleeve: exactly 30% gross is allowed, one cent more is refused, both legs of every open pair count',()=>{
 const rows=[row()],positions=openPairPositions(); // 20,000 gross already
 ok(entry1('10000.00',{rows,positions}));
 refused(entry1('10000.01',{rows,positions}),'PAIR_SLEEVE_LIMIT');
 // An empty sleeve: the new pair alone is held to 30%.
 ok(entry1('30000.00'));refused(entry1('30000.01'),'PAIR_SLEEVE_LIMIT');
 // Several open pairs are summed together.
 const two=[row(),row({id:'33333333-3333-4333-8333-333333333333',short_symbol:'COP',long_symbol:'EOG',short_qty:'50',long_qty:'50',short_filled_qty:'50',long_filled_qty:'50'})];
 const positions2=[...positions,pos('COP',-50,-2500),pos('EOG',50,2500)];
 ok(entry1('5000.00',{qty:'50',rows:two,positions:positions2}));
 refused(entry1('5000.01',{qty:'50',rows:two,positions:positions2}),'PAIR_SLEEVE_LIMIT');
});

test('the 20% short cap still applies to an entry leg 1',()=>{
 refused(entry1('1000.00',{qty:'201'}),'SHORT_LIMIT');
});

test('PAIR_SYMBOL: a plain buy, sell, short or cover of a symbol in an open pair is refused',()=>{
 const rows=[row({short_symbol:'XOM',long_symbol:'AAPL',long_qty:'10',long_filled_qty:'10'})];
 const positions=[pos('XOM',-100,-10000),pos('AAPL',10,1000)];
 refused(buy(1,{positions,pairContext:ctx(rows)}),'PAIR_SYMBOL');
 const sell=base({side:'sell',qty:'5',limitPrice:'99.99'},{positions,pairContext:ctx(rows)});refused(sell,'PAIR_SYMBOL');
 const cover=base({side:'cover',qty:'5',symbol:'XOM',limitPrice:'100.02'},{positions,pairContext:ctx(rows)});
 cover.snapshot.asset=asset('XOM');refused(cover,'PAIR_SYMBOL');
 const short=base({side:'short',qty:'5'},{positions:[],pairContext:ctx([row({short_symbol:'MSFT',long_symbol:'AAPL',state:'OPENING'})])});refused(short,'PAIR_SYMBOL');
 // A CLOSED row frees the symbol; an unrelated symbol is untouched.
 ok(buy(1,{pairContext:ctx([row({short_symbol:'XOM',long_symbol:'AAPL',state:'CLOSED'})])}));
 ok(buy(1,{pairContext:ctx([row()])}));
});

test('PAIR_SYMBOL_HELD: entry leg 1 is refused when its own or the partner symbol is held or has an open order',()=>{
 ok(entry1('10000.00'));
 refused(entry1('10000.00',{positions:[pos('AAPL',3,300)]}),'PAIR_SYMBOL_HELD');
 refused(entry1('10000.00',{positions:[pos('MSFT',3,300)]}),'PAIR_SYMBOL_HELD');
 const working=(symbol)=>[{id:'o',client_order_id:'external',symbol,side:'buy',type:'limit',status:'new',qty:'1',filled_qty:'0'}];
 // The generic open-order refusals fire first for the order's own symbol; the partner's is this guard's.
 assert.throws(()=>risk.validateLiveSnapshot(entry1('10000.00',{orders:working('AAPL')})));
 refused(entry1('10000.00',{orders:working('MSFT')}),'EXTERNAL_ORDER');
 const partnerStop=entry1('10000.00',{orders:[{id:'s',client_order_id:'stop',symbol:'MSFT',side:'sell',type:'stop',status:'new',qty:'1',filled_qty:'0'}]});
 refused(partnerStop,'PAIR_SYMBOL_HELD');
 // A symbol already inside another open pair cannot be reused.
 refused(entry1('1000.00',{rows:[row({short_symbol:'MSFT',long_symbol:'CVX'})]}),'PAIR_SYMBOL');
});

test('missing or malformed pair context never lets a pair leg through',()=>{
 const noContext=entry1('10000.00');delete noContext.snapshot.pairContext;refused(noContext,'PAIR_UNVERIFIED');
 refused({...entry1('10000.00'),snapshot:{...entry1('10000.00').snapshot,pairContext:null}},'PAIR_UNVERIFIED');
 const noIntent=entry1('10000.00');noIntent.snapshot.pairContext.intentPair=null;refused(noIntent,'PAIR_UNVERIFIED');
 for(const bad of [{rows:'x',intentPair:null},{rows:[{}],intentPair:null},'x',{intentPair:null}]){
  const f=buy(1);f.snapshot.pairContext=bad;refused(f,'PAIR_UNVERIFIED');
 }
 // The context must describe this exact leg.
 const wrongKind=entry1('10000.00');wrongKind.snapshot.pairContext.intentPair.kind='exit';refused(wrongKind,'PAIR_UNVERIFIED');
 const wrongPair=entry1('10000.00');wrongPair.snapshot.pairContext.intentPair.pairId='99999999-9999-4999-8999-999999999999';refused(wrongPair,'PAIR_UNVERIFIED');
 const wrongLeg=entry1('10000.00');wrongLeg.snapshot.pairContext.intentPair.leg=2;refused(wrongLeg,'PAIR_UNVERIFIED');
 const noGross=entry1('10000.00');delete noGross.snapshot.pairContext.intentPair.newPairGross;refused(noGross,'PAIR_UNVERIFIED');
 // A plain order must not arrive with a pair intent attached.
 const stray=buy(1,{pairContext:ctx([],{pairId:PAIR_ID,kind:'entry',leg:1,partnerSymbol:'MSFT',newPairGross:'1.00'})});refused(stray,'PAIR_UNVERIFIED');
});

test('every new refusal code is in the shared pre-POST list',async()=>{
 const contract=await import('../public/review-contract.js');
 for(const c of ['SWING_LIMIT','PAIR_SLEEVE_LIMIT','PAIR_SYMBOL','PAIR_SYMBOL_HELD','PAIR_UNVERIFIED'])assert.ok(contract.PREFLIGHT_REJECTIONS.includes(c),c);
});
