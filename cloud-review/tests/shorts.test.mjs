// Short selling, added 2026-12-15 at the owner's request with four decisions:
// shorting is switched on by the owner's own tap (Alpaca 2x is required to
// short at all), every short carries a mandatory buy-stop, the short book is
// capped at 20% of equity, and buys still spend only cash. Each test below
// pins one of those rules at the layer that enforces it.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as risk from '../src/live-risk.mjs';
import { validateProtectivePlan, tradeOrderAmounts, normalizeTradePayload, brokerSide, buysShares } from '../src/trade-intents.mjs';
import { ownerPositions } from '../src/position-valuation.mjs';

const now=Date.parse('2026-11-16T17:00:00Z');
const iso=n=>new Date(n).toISOString();
const review={rationale:'Thesis.',risk:'Risk.',sources:[{title:'Source',url:'https://example.com/a'}]};
const shortPayload=(changes={},protection={})=>({order:{symbol:'AAPL',side:'short',qty:'5',limitPrice:'100.00',timeInForce:'day',...changes},
 protection:{type:'stop',stopPrice:'103.00',timeInForce:'gtc',extendedHours:false,...protection}});
const coverStop=(changes={})=>({id:'cover-stop',client_order_id:'cover-stop-client',symbol:'AAPL',side:'buy',type:'stop',status:'new',qty:'5',filled_qty:'0',time_in_force:'gtc',stop_price:'103.00',...changes});

function shortFixture(){
 return {intent:{id:'intent',accountId:'account',mode:'live',payload:shortPayload()},snapshot:{mode:'live',capturedAt:iso(now),coherent:true,writerVerified:true,
  account:{id:'account',status:'ACTIVE',currency:'USD',cash:'1000',equity:'10000',non_marginable_buying_power:'900',short_market_value:'0',shorting_enabled:true,trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
  configuration:{max_margin_multiplier:'2',no_shorting:false,max_options_trading_level:0},
  clock:{is_open:true,timestamp:iso(now),next_close:'2026-11-16T21:00:00Z'},positions:[],orders:[],
  asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true,fractionable:true,shortable:true,easy_to_borrow:true,exchange:'NASDAQ'},
  quote:{bp:100,ap:100.01,t:iso(now)},shortingActive:true,shortProtectionReady:true,
  pacing:{referenceEquity:10000,spent:0,lastApprovalAt:null}},now};
}
// An open short of 5 AAPL, protected by its own buy-stop, with the cover card.
function coverFixture({orders=[coverStop({qty:'3'})],qty='2'}={}){
 const f=shortFixture();
 f.intent.payload={order:{symbol:'AAPL',side:'cover',qty,limitPrice:'100.02',timeInForce:'day'}};
 f.snapshot.account={...f.snapshot.account,short_market_value:'-500',cash:'1500'};
 f.snapshot.positions=[{symbol:'AAPL',qty:'-5',qty_available:'-2',market_value:'-500'}];
 f.snapshot.orders=orders;
 return f;
}
const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};

test('card format: a short must carry an exact buy-stop at least 2% above its limit, and a cover none',()=>{
 assert.doesNotThrow(()=>validateProtectivePlan(shortPayload()));
 // Required even when long stops are not.
 assert.throws(()=>validateProtectivePlan({order:shortPayload().order},{required:false}));
 for(const bad of [{stopPrice:'100.00'},{stopPrice:'99.00'},{stopPrice:'101.99'},{takeProfitPrice:'95.00'},{timeInForce:'day'},{extendedHours:true},{type:'stop_limit'}])
  assert.throws(()=>validateProtectivePlan(shortPayload({},bad)),undefined,JSON.stringify(bad));
 assert.doesNotThrow(()=>validateProtectivePlan(shortPayload({},{stopPrice:'102.00'})),'exactly 2% is allowed');
 assert.throws(()=>validateProtectivePlan({order:{symbol:'AAPL',side:'cover',qty:'1',limitPrice:'100.00',timeInForce:'day'},protection:shortPayload().protection}));
 // Same-session, whole-share only, both directions.
 for(const order of [{qty:'1.5'},{timeInForce:'gtc'}])
  assert.throws(()=>normalizeTradePayload({...shortPayload(order),...review,...(order.timeInForce==='gtc'?{restUntil:iso(now+86400000)}:{})}),undefined,JSON.stringify(order));
 assert.throws(()=>normalizeTradePayload({order:{symbol:'AAPL',side:'cover',qty:'1.5',limitPrice:'100.00',timeInForce:'day'},...review}));
 assert.doesNotThrow(()=>normalizeTradePayload({...shortPayload(),...review}));
});

test('sides map to the broker correctly: a short is a sell, a cover a buy, and only buys reserve cash',()=>{
 assert.equal(brokerSide('short'),'sell');assert.equal(brokerSide('cover'),'buy');
 assert.equal(brokerSide('buy'),'buy');assert.equal(brokerSide('sell'),'sell');
 assert.equal(buysShares('cover'),true);assert.equal(buysShares('short'),false);
 assert.equal(tradeOrderAmounts({symbol:'AAPL',side:'cover',qty:'2',limitPrice:'10.00',timeInForce:'day'}).reservedCash,20);
 assert.equal(tradeOrderAmounts({symbol:'AAPL',side:'short',qty:'2',limitPrice:'10.00',timeInForce:'day'}).reservedCash,0);
});

test('a valid short passes the review gate, and every short rule refuses on its own',()=>{
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(shortFixture()));
 const cases=[
  ['SHORTING_DISABLED',f=>{f.snapshot.account.shorting_enabled=false;}],
  ['CASH_ONLY_SETUP',f=>{f.snapshot.shortingActive=false;}],
  ['SHORTING_DISABLED',f=>{f.snapshot.configuration={max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0};}],
  ['SHORT_EQUITY',f=>{f.snapshot.account.equity='2099.99';f.snapshot.pacing.referenceEquity=2099.99;f.intent.payload.order.qty='1';}],
  ['NOT_SHORTABLE',f=>{f.snapshot.asset.easy_to_borrow=false;}],
  ['NOT_SHORTABLE',f=>{f.snapshot.asset.shortable=false;}],
  ['LONG_POSITION',f=>{f.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];}],
  ['PROTECTION_UNRESOLVED',f=>{f.snapshot.shortProtectionReady=false;}],
  ['SHORT_LIMIT',f=>{f.snapshot.account.short_market_value='-1600';f.snapshot.positions=[{symbol:'MSFT',qty:'-4',qty_available:'-4',market_value:'-1600'}];}],
  ['PROTECTION_REQUIRED',f=>{delete f.intent.payload.protection;}],
  ['PROTECTION_PRICE',f=>{f.snapshot.quote={bp:103.5,ap:103.6,t:iso(now)};f.intent.payload.order.limitPrice='100.00';}],
  ['PRICE_MOVED',f=>{f.snapshot.quote={bp:99.99,ap:100,t:iso(now)};}],
  ['CLOSING_ONLY',f=>{f.snapshot.configuration.closing_transactions_only=true;}],
 ];
 for(const [expected,change] of cases){const f=shortFixture();change(f);assert.throws(()=>risk.validateLiveSnapshot(f),code(expected),expected);}
 // The 20% book: 1,500 already short plus this 500 is exactly 2,000 of 10,000.
 const edge=shortFixture();edge.snapshot.account.short_market_value='-1500';edge.snapshot.positions=[{symbol:'MSFT',qty:'-3',qty_available:'-3',market_value:'-1500'}];
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(edge));
});

test('an open short makes the account ineligible unless shorting was activated here',()=>{
 const f=coverFixture();
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 f.snapshot.shortingActive=false;f.snapshot.configuration={max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0};
 assert.throws(()=>risk.validateLiveSnapshot(f),code('ACCOUNT_BLOCKED'));
 assert.equal(risk.eligibleLiveAccount({...f.snapshot.account}),false);
 assert.equal(risk.eligibleLiveAccount({...f.snapshot.account},{shortingActive:true}),true);
 // A POSITIVE short value is nonsense and never accepted.
 assert.equal(risk.eligibleLiveAccount({...f.snapshot.account,short_market_value:'5'},{shortingActive:true}),false);
});

test('a cover may use only short shares its stop does not reserve, and only on a held short',()=>{
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(coverFixture()));
 assert.throws(()=>risk.validateLiveSnapshot(coverFixture({qty:'3'})),code('INSUFFICIENT_SHARES'));
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(coverFixture({orders:[],qty:'5'})));
 assert.throws(()=>risk.validateLiveSnapshot(coverFixture({orders:[],qty:'6'})),code('INSUFFICIENT_SHARES'));
 const flat=coverFixture({orders:[]});flat.snapshot.positions=[];flat.snapshot.account.short_market_value='0';
 assert.throws(()=>risk.validateLiveSnapshot(flat),code('NO_SHORT_POSITION'));
 const long=coverFixture({orders:[]});long.snapshot.positions=[{symbol:'AAPL',qty:'5',qty_available:'5',market_value:'500'}];long.snapshot.account.short_market_value='0';
 assert.throws(()=>risk.validateLiveSnapshot(long),code('NO_SHORT_POSITION'));
 // A cover buys, so it must be marketable against the ASK.
 const moved=coverFixture();moved.snapshot.quote={bp:100.02,ap:100.03,t:iso(now)};
 assert.throws(()=>risk.validateLiveSnapshot(moved),code('PRICE_MOVED'));
 // Closing-only accounts may still cover.
 const closing=coverFixture();closing.snapshot.configuration.closing_transactions_only=true;
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(closing));
});

test('a buy-stop is broker-managed protection only over a held short; anywhere else it is an unexplained order',()=>{
 // Over the short: recognised, and a cover of the free remainder may join it.
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(coverFixture()));
 // The same buy-stop with shorting not activated, or on a name not held
 // short, would BUY into strength: an entry order nobody reviewed.
 const f=shortFixture();f.intent.payload.order.symbol='MSFT';f.snapshot.asset.symbol='MSFT';
 f.snapshot.orders=[coverStop()];
 assert.throws(()=>risk.validateLiveSnapshot(f),code('EXTERNAL_ORDER'));
 // A new short on the name its own stop guards is refused: the shares are reserved.
 const g=coverFixture();g.intent.payload=shortPayload();
 assert.throws(()=>risk.validateLiveSnapshot(g),code('PROTECTED_POSITION'));
});

test('buys never spend short-sale proceeds and never add to a symbol held short',()=>{
 // Cash 1,500, of which 500 is short proceeds owed back, less the 50 buffer:
 // 950 is spendable. 10 shares (1,000.10) would fit the raw cash and must not.
 const f=coverFixture({orders:[]});
 f.intent.payload={order:{symbol:'MSFT',side:'buy',qty:'10',limitPrice:'100.01',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}};
 f.snapshot.asset={...f.snapshot.asset,symbol:'MSFT'};f.snapshot.account.non_marginable_buying_power='5000';
 assert.throws(()=>risk.validateLiveSnapshot(f),code('INSUFFICIENT_CASH'));
 f.intent.payload.order.qty='9';
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
 const same=coverFixture({orders:[]});
 same.intent.payload={order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'100.02',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}};
 assert.throws(()=>risk.validateLiveSnapshot(same),code('SHORT_POSITION'));
});

test('holdings: a short offers Cover, never Sell, for the shares its stop leaves free',()=>{
 const account={status:'ACTIVE',trading_blocked:false,account_blocked:false};
 const [row]=ownerPositions([{symbol:'AAPL',qty:'-5',qty_available:'-2',market_value:'-500',asset_class:'us_equity'}],{orders:[coverStop({qty:'3'})],account,checkedAt:now});
 assert.equal(row.side,'short');assert.equal(row.canPrepareSell,false);assert.ok(row.sellBlockers.includes('SHORT_POSITION'));
 assert.equal(row.canPrepareCover,true);assert.equal(row.coverAvailableQty,'2');
 const [reserved]=ownerPositions([{symbol:'AAPL',qty:'-5',qty_available:'0',market_value:'-500'}],{orders:[coverStop()],account,checkedAt:now});
 assert.equal(reserved.canPrepareCover,false);assert.equal(reserved.coverAvailableQty,'0');
 const [other]=ownerPositions([{symbol:'AAPL',qty:'-5',qty_available:'-5',market_value:'-500'}],{orders:[{...coverStop(),type:'limit'}],account,checkedAt:now});
 assert.ok(other.coverBlockers.includes('OPEN_ORDER'));
 const [long]=ownerPositions([{symbol:'AAPL',qty:'5',qty_available:'5',market_value:'500'}],{orders:[],account,checkedAt:now});
 assert.equal(long.side,'long');assert.equal(long.canPrepareCover,false);assert.equal(long.canPrepareSell,true);
});
