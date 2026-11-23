import {CASH_ONLY_ACTIVATION_VERSION} from '../src/live-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createLiveTradingService} from '../src/live-trading.mjs';
import {hashTradeIntent,tradeClientOrderIdFor} from '../src/trade-intents.mjs';
import {LIVE_POLICY} from '../src/live-risk.mjs';

const NOW=Date.parse('2026-11-17T17:20:00.000Z');
const stamp=offset=>new Date(NOW+offset).toISOString();
const copy=value=>structuredClone(value);

async function seedReviewedFill(db){
 const parent={id:crypto.randomUUID(),owner:'owner',accountId:'synthetic-protection-budget',mode:'live',policyVersion:LIVE_POLICY.version,
  createdAt:stamp(-600000),expiresAt:stamp(1200000),evidence:null,
  payload:{order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},
   protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},
   rationale:'Synthetic previously approved acquisition.',risk:'Synthetic gap risk.',sources:[{title:'Fixture',url:'https://www.sec.gov/'}]}};
 parent.payloadHash=await hashTradeIntent(parent);parent.clientOrderId=await tradeClientOrderIdFor(parent);
 const approval={decision:'approve',reviewerId:parent.owner,payloadHash:parent.payloadHash,approvedAt:stamp(-599999)};
 await db.prepare(`INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,
  client_order_id,reserved_cash,remaining_qty,filled_qty,broker_order_id,broker_status,updated_at,dispatch_started_at,filled_average_price,filled_notional_cents)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,'FILLED',?,0,0,2,'synthetic-entry','filled',?,?,'100.00','20000')`)
  .bind(parent.id,parent.owner,parent.accountId,parent.mode,parent.policyVersion,JSON.stringify(parent.payload),parent.payloadHash,parent.createdAt,parent.expiresAt,
   JSON.stringify(approval),approval.approvedAt,parent.clientOrderId,stamp(-599998),stamp(-599999)).run();
 await db.prepare('INSERT INTO live_trading_activation(account_id,policy_version,activated_at) VALUES(?,?,?)').bind(parent.accountId,CASH_ONLY_ACTIVATION_VERSION,stamp(-86400000)).run();
 return {parent,order:{id:'synthetic-entry',client_order_id:parent.clientOrderId,symbol:'AAPL',side:'buy',qty:'2',limit_price:'100.00',
  type:'limit',time_in_force:'day',extended_hours:false,asset_class:'us_equity',order_class:'simple',status:'filled',filled_qty:'2',filled_avg_price:'100.00'}};
}

for(const outcome of ['accepted','unknown'])test(`actual protective new-child service stays below 50 requests when ${outcome}`,async t=>{
 t.mock.method(globalThis,'fetch',async()=>{assert.fail('Synthetic budget test must never contact a live transport.');});
 const db=database();
 try{
  const {parent,order:entry}=await seedReviewedFill(db),calls=[],openOrders=[],posts=[];
  let queries=0,reads=0,writes=0;
  const env={DB:db,ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'synthetic-key',ALPACA_READ_SECRET:'synthetic-secret',ALPACA_EXPECTED_ACCOUNT_ID:parent.accountId,
   LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:stamp(-86400000)};
  const clientFactory=options=>{
   assert.equal(options.allowLiveSubmission,true);
   const read=(name,value)=>{calls.push(name);reads++;return copy(value);};
   const forbidden=()=>assert.fail('Protection maintenance cannot activate settings, submit an entry, or cancel an order.');
   return {mode:'live',accountId:parent.accountId,
    getAccount:async()=>read('account',{id:parent.accountId,status:'ACTIVE',currency:'USD',cash:'9800',equity:'10000',non_marginable_buying_power:'9800',
     multiplier:'1',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false}),
    getPositions:async()=>read('positions',[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'200'}]),
    getOrders:async()=>read('orders',openOrders),
    getAccountConfiguration:async()=>read('configuration',{max_margin_multiplier:'1',no_shorting:true,suspend_trade:false,closing_transactions_only:false}),
    getClock:async()=>read('clock',{timestamp:stamp(0),is_open:true,next_close:'2026-11-17T21:00:00.000Z',next_open:'2026-11-18T14:30:00.000Z'}),
    getAsset:async symbol=>read('asset',{symbol,class:'us_equity',exchange:'NASDAQ',status:'active',tradable:true,fractionable:true}),
    getOrderByClientId:async id=>{assert.equal(id,parent.clientOrderId,'New-child preflight must verify the actual reviewed parent fill.');return read('parent-fill',entry);},
    submitProtectiveStop:async body=>{
     writes++;calls.push('protective-post');posts.push(copy(body));
     if(outcome==='unknown')throw Object.assign(new Error('Synthetic timeout'),{outcome:'UNKNOWN'});
     const result={...body,id:'synthetic-stop',asset_class:'us_equity',order_class:'simple',filled_qty:'0',filled_avg_price:null,status:'new',limit_price:null};
     openOrders.push(result);return copy(result);
    },submitLimitOrder:forbidden,cancelOrder:forbidden,setCashOnlyConfiguration:forbidden};
  };
  const prepare=db.prepare.bind(db),batch=db.batch.bind(db),batched=new WeakSet();
  db.prepare=sql=>{const statement=prepare(sql);for(const method of ['first','all','run']){const original=statement[method].bind(statement);statement[method]=async()=>{if(!batched.has(statement))queries++;return original();};}return statement;};
  db.batch=async statements=>{queries++;for(const statement of statements)batched.add(statement);try{return await batch(statements);}finally{for(const statement of statements)batched.delete(statement);}};

  const result=await createLiveTradingService(env,{now:()=>NOW,clientFactory}).maintainProtection();
  const measured={queries,reads,writes,total:queries+reads+writes};
  assert.equal(result.processed,true);assert.equal(result.protection.state,outcome==='accepted'?'ACKNOWLEDGED':'UNKNOWN');assert.equal(result.healthy,outcome==='accepted');
  assert.equal(writes,1);assert.equal(reads,11,'Parent verification, coherent nine-read snapshot, then current open-order coverage are required.');
  assert.ok(calls.indexOf('parent-fill')>=0&&calls.indexOf('parent-fill')<calls.indexOf('protective-post'));assert.ok(calls.indexOf('protective-post')>calls.lastIndexOf('configuration'));
  assert.equal(calls.filter(value=>value==='account').length,2);assert.equal(calls.filter(value=>value==='positions').length,2);assert.equal(calls.filter(value=>value==='orders').length,3);
  assert.deepEqual(posts[0],{client_order_id:result.protection.clientOrderId,symbol:'AAPL',side:'sell',qty:'2',stop_price:'95.00',type:'stop',time_in_force:'gtc',extended_hours:false});
  assert.ok(measured.queries<=50,JSON.stringify(measured));assert.ok(measured.total<50,JSON.stringify(measured));
  assert.ok(queries>=15,'Exercise actual storage, activation/discrepancy gates, lease, result and health commits.');
  const saved=await db.prepare('SELECT state,reserved_qty,dispatch_started_at FROM trade_protective_orders WHERE id=?').bind(result.protection.id).first();
  assert.equal(saved.reserved_qty,2);assert.equal(saved.dispatch_started_at,stamp(0));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_protection_lease').first()).n,0);
  t.diagnostic(`Protective ${outcome}: ${measured.queries} D1 + ${measured.reads} broker GET + ${measured.writes} intercepted stop POST = ${measured.total}/50. No live network.`);
 }finally{db.close();}
});
