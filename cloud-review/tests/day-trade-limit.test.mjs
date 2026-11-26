import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import * as risk from '../src/live-risk.mjs';
import {createLiveTradingService} from '../src/live-trading.mjs';

// This is a margin account held at 1x, not a cash account: Alpaca reports
// admin max_margin_multiplier 4 with the user configuration pinned to 1. So
// settlement/good-faith violations do not apply, but FINRA's pattern-day-trader
// rule does, and below the equity floor a fourth day trade in five business
// days flags the account. These tests pin the guard that prevents the fourth.
const now=Date.parse('2026-11-25T17:00:00Z');
const iso=v=>new Date(v).toISOString();
const code=v=>e=>e.code===v;
function fixture({side='buy',used=0,boughtToday=false,soldToday=false,equity='10000'}={}){
 const f={intent:{id:'intent',accountId:'account',mode:'live',payload:{order:{symbol:'AAPL',side,qty:'1',limitPrice:'100.00',timeInForce:'day'},
   protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}},
  snapshot:{mode:'live',capturedAt:iso(now),coherent:true,writerVerified:true,
   account:{id:'account',status:'ACTIVE',currency:'USD',cash:'5000',equity,non_marginable_buying_power:'5000',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
   configuration:{max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0},
   clock:{is_open:true,timestamp:iso(now),next_close:'2026-11-25T21:00:00Z'},positions:[],orders:[],restingClientOrderIds:[],
   asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true,fractionable:true,exchange:'NASDAQ'},
   quote:{bp:99.99,ap:100,t:iso(now)},
   pacing:{referenceEquity:Number(equity),spent:0,restingSpent:0,restingCommitted:0,lastApprovalAt:null},
   dayTrades:{used,limit:3,remaining:Math.max(0,3-used),equityFloor:25000,boughtToday,soldToday}},
  now};
 if(side==='sell'){delete f.intent.payload.protection;f.intent.payload.order.limitPrice='99.00';f.snapshot.positions=[{symbol:'AAPL',qty:'5',qty_available:'5',market_value:'500'}];}
 return f;
}

test('the fourth day trade in the window is refused below the equity floor',()=>{
 assert.equal(risk.LIVE_POLICY.dayTradeLimit,3);
 assert.equal(risk.LIVE_POLICY.dayTradeEquityFloor,25000);
 // A sell that closes a position opened in this same session is a day trade.
 for(const used of [0,1,2])assert.doesNotThrow(()=>risk.validateLiveSnapshot(fixture({side:'sell',used,boughtToday:true})),`used=${used}`);
 assert.throws(()=>risk.validateLiveSnapshot(fixture({side:'sell',used:3,boughtToday:true})),code('DAY_TRADE_LIMIT'));
 assert.throws(()=>risk.validateLiveSnapshot(fixture({side:'sell',used:9,boughtToday:true})),code('DAY_TRADE_LIMIT'));
});

test('an exit of a position opened on an earlier day is never blocked by the rule',()=>{
 // Whatever else is true, the account must always be able to get out. A sell
 // that does not complete a same-session round trip is not a day trade.
 for(const used of [0,3,9])assert.doesNotThrow(()=>risk.validateLiveSnapshot(fixture({side:'sell',used,boughtToday:false})),`used=${used}`);
});

test('a new buy needs headroom too, because its own stop can close it the same day',()=>{
 // Nobody chooses an involuntary round trip, but FINRA still counts it, so a
 // buy at the limit is refused even though it completes nothing by itself.
 for(const used of [0,1,2])assert.doesNotThrow(()=>risk.validateLiveSnapshot(fixture({side:'buy',used})),`used=${used}`);
 assert.throws(()=>risk.validateLiveSnapshot(fixture({side:'buy',used:3})),code('DAY_TRADE_LIMIT'));
 // A buy of a name already sold today is directly a day trade.
 assert.throws(()=>risk.validateLiveSnapshot(fixture({side:'buy',used:3,soldToday:true})),code('DAY_TRADE_LIMIT'));
});

test('above the equity floor the rule does not apply at all',()=>{
 for(const side of ['buy','sell'])
  assert.doesNotThrow(()=>risk.validateLiveSnapshot(fixture({side,used:9,boughtToday:true,soldToday:true,equity:'25000'})),side);
 // One dollar below the floor it binds again.
 assert.throws(()=>risk.validateLiveSnapshot(fixture({side:'buy',used:3,equity:'24999'})),code('DAY_TRADE_LIMIT'));
});

test('missing or malformed day-trade evidence fails closed rather than assuming zero',()=>{
 for(const broken of [undefined,null,{},{used:0},{used:-1,boughtToday:false,soldToday:false},{used:1.5,boughtToday:false,soldToday:false},{used:'0',boughtToday:false,soldToday:false},{used:0,boughtToday:'no',soldToday:false}]){
  const f=fixture();f.snapshot.dayTrades=broken;
  assert.throws(()=>risk.validateLiveSnapshot(f),code('DAY_TRADE_HISTORY_UNAVAILABLE'),JSON.stringify(broken));
 }
});

// --- counting, end to end against broker fills -----------------------------
const NOW=Date.parse('2026-11-25T17:00:00.000Z');
const copy=v=>structuredClone(v);
function harness(closedOrders){
 const db=database();
 db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('protection','',1,'OK',?,?,0)").bind(NOW,NOW).run();
 const state={now:NOW,account:{id:'live-account',status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',non_marginable_buying_power:'10000',short_market_value:'0',multiplier:'1',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
  config:{max_margin_multiplier:'4',no_shorting:false,max_options_trading_level:2},positions:[],orders:[],closedOrders};
 const env={DB:db,ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'live-account',LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:'2026-11-16T14:00:00.000Z'};
 const clientFactory=()=>({mode:'live',accountId:'live-account',
  async getAccount(){return copy(state.account);},
  async getAccountConfiguration(){return copy(state.config);},
  async setCashOnlyConfiguration(){state.config={...state.config,max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0};state.account.multiplier='1';return copy(state.config);},
  async getPositions(){return copy(state.positions);},
  async getOrders(options={}){return copy(options.status==='closed'?state.closedOrders:state.orders);},
  async getAsset(symbol){return {symbol,class:'us_equity',exchange:'NASDAQ',status:'active',tradable:true,fractionable:true};},
  async getLatestQuotes(symbols){return Object.fromEntries(symbols.map(s=>[s,{bp:99.99,ap:100,t:new Date(state.now).toISOString()}]));},
  async getClock(){return {is_open:true,timestamp:new Date(state.now).toISOString(),next_close:'2026-11-25T21:00:00.000Z',next_open:'2026-11-26T14:30:00.000Z'};}});
 return {db,env,state,service:()=>createLiveTradingService(env,{now:()=>state.now,clientFactory}),close:()=>db.close()};
}
const fill=(symbol,side,at)=>({id:'o-'+symbol+side+at,client_order_id:'c-'+symbol+side+at,symbol,side,type:'limit',qty:'1',filled_qty:'1',filled_avg_price:'100',status:'filled',filled_at:at});
const et=(day,hour)=>new Date(Date.parse(`2026-11-${day}T${String(hour).padStart(2,'0')}:00:00.000Z`)).toISOString();

test('day trades are counted as same-session round trips from broker fills, whoever made them',async()=>{
 // A buy and a sell of one name in one session is one day trade. A buy on one
 // day closed on the next is not. The source is the broker, so an order the
 // owner placed directly in Alpaca counts exactly like one this app placed.
 const h=harness([
  fill('HPE','buy',et(17,15)), fill('HPE','sell',et(17,19)),      // round trip
  fill('DIS','buy',et(19,15)), fill('DIS','sell',et(20,15)),      // held overnight
  fill('NEE','buy',et(24,15)), fill('NEE','sell',et(24,19)),      // round trip
  fill('AES','sell',et(25,14)),                                   // exit only
 ]);
 try{
  await h.service().activate();
  const context=await h.service().context(['AES','MSFT']);
  assert.equal(context.drafting.dayTrades.limit,3);
  assert.equal(context.drafting.dayTrades.used,2,'HPE and NEE round trips, not DIS held overnight');
  assert.equal(context.drafting.dayTrades.remaining,1);
  assert.equal(context.drafting.dayTrades.ruleApplies,true,'equity 10000 is below the floor');
  assert.equal(context.drafting.symbols[0].blockers.includes('DAY_TRADE_LIMIT'),false);
 }finally{h.close();}
});

test('at the limit the context blocks buys and same-session exits, never an ordinary exit',async()=>{
 const h=harness([
  fill('HPE','buy',et(17,15)), fill('HPE','sell',et(17,19)),
  fill('NEE','buy',et(24,15)), fill('NEE','sell',et(24,19)),
  fill('DIS','buy',et(25,14)), fill('DIS','sell',et(25,16)),
  fill('AES','buy',et(25,14)),
 ]);
 try{
  await h.service().activate();
  h.state.positions=[{symbol:'AES',qty:'5',qty_available:'5',market_value:'500'},{symbol:'MSFT',qty:'5',qty_available:'5',market_value:'500'}];
  const context=await h.service().context(['AES','MSFT']);
  assert.equal(context.drafting.dayTrades.used,3);
  assert.equal(context.drafting.dayTrades.remaining,0);
  const aes=context.drafting.symbols.find(s=>s.symbol==='AES');
  const msft=context.drafting.symbols.find(s=>s.symbol==='MSFT');
  assert.equal(aes.blockers.includes('DAY_TRADE_LIMIT'),true,'no new buys at the limit');
  assert.equal(aes.buyMaximumNotional,'0.00');
  assert.equal(aes.sellBlockers.includes('DAY_TRADE_LIMIT'),true,'AES was bought today, so selling it round-trips');
  assert.equal(aes.sellAvailableQty,'0');
  // MSFT was not traded today, so exiting it is not a day trade and stays open.
  assert.equal(msft.sellBlockers.includes('DAY_TRADE_LIMIT'),false);
  assert.equal(msft.sellAvailableQty,'5');
 }finally{h.close();}
});
