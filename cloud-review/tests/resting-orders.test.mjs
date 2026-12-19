import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {database} from './db.mjs';
import * as tradeIntents from '../src/trade-intents.mjs';
import * as risk from '../src/live-risk.mjs';
import {mintProof} from './context-fixture.mjs';

const {createTradeIntentStore,tradeClientOrderIdFor,isRestingOrder,normalizeRestUntil,approvedRestUntil,RESTING_MAX_DAYS,RESTING_POOL_LIMIT}=tradeIntents;
const scope={owner:'owner',accountId:'live-account',mode:'live',policyVersion:'reviewed-v1'};
const NOW=Date.parse('2026-11-25T15:00:00.000Z');
const at=delta=>new Date(NOW+delta).toISOString();
const DAY=86400000;
const REST=at(3*DAY);
const payload=(change={})=>({
 order:{symbol:'DEMO',side:'buy',qty:'10',limitPrice:'100.00',timeInForce:'day'},
 rationale:'Synthetic resting-order fixture; no order is submitted.',
 risk:'Synthetic risk description.',
 sources:[{title:'Source shape fixture',url:'https://www.sec.gov/newsroom'}],...change});
// A resting card is the same envelope with a gtc life and a proposed expiry.
const resting=(change={})=>payload({order:{symbol:'DEMO',side:'buy',qty:'10',limitPrice:'100.00',timeInForce:'gtc'},restUntil:REST,...change});

async function create(db,store,data,now=NOW){
 const proof=await mintProof(db,scope,data.order.symbol,now);
 return store.createPending(data,{now,contextReceiptId:proof.contextReceiptId});
}
async function approve(store,item,{now=NOW+1,restUntil}={}){
 return store.decideExplicit(item.id,{payloadHash:item.payloadHash,reviewerId:scope.owner,decision:'approve',now,
  ...(restUntil===undefined?{}:{restUntil})});
}
async function claim(store,item,delta=2,overrides={}){
 return store.claimIntent(item.id,{expectedHash:item.payloadHash,clientOrderId:await tradeClientOrderIdFor(item),
  reservedCash:item.payload.order.side==='buy'?1000:0,remainingQty:10,claimedAt:at(delta),...overrides});
}

test('a gtc order requires a proposed expiry and a same-session order may not carry one',()=>{
 assert.equal(isRestingOrder(resting()),true);
 assert.equal(isRestingOrder(payload()),false);
 assert.doesNotThrow(()=>tradeIntents.normalizeTradePayload(resting()));
 const normalized=tradeIntents.normalizeTradePayload(resting());
 assert.equal(normalized.order.timeInForce,'gtc');
 assert.equal(normalized.restUntil,REST);
 // Exactly one of the two shapes is valid, in both directions.
 const missing=resting();delete missing.restUntil;
 assert.throws(()=>tradeIntents.normalizeTradePayload(missing),error=>error.status===400);
 assert.throws(()=>tradeIntents.normalizeTradePayload(payload({restUntil:REST})),error=>error.status===400);
 // The hashed expiry is a normalized UTC instant, so what is shown, approved
 // and hashed cannot differ by formatting.
 assert.equal(normalizeRestUntil('2026-11-28T15:00:00Z'),'2026-11-28T15:00:00.000Z');
 for(const bad of ['2026-11-28','2026-11-28T15:00:00+01:00','not-a-time','',null,undefined,'2026-13-01T00:00:00Z'])
  assert.throws(()=>normalizeRestUntil(bad),error=>error.status===400);
 for(const tif of ['opg','fok','DAY','',null])
  assert.throws(()=>tradeIntents.tradeOrderAmounts({symbol:'DEMO',side:'buy',qty:'1',limitPrice:'1.00',timeInForce:tif}),error=>error.status===400);
 // 'ioc' is priced like any order but exists only as pair leg 1, so a plain card is refused.
 assert.throws(()=>tradeIntents.normalizeTradePayload(payload({order:{...payload().order,timeInForce:'ioc'}})),error=>error.status===400);
});

test('the owner edits the expiry Claude proposed and the approval binds their value, not the proposal',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const card=await create(db,store,resting());
  assert.equal(card.resting,true);
  assert.equal(card.restUntil,null,'a pending card carries no owner decision yet');
  const edited=at(5*DAY);
  const approvedCard=await approve(store,card,{restUntil:edited});
  assert.equal(approvedCard.restUntil,edited);
  assert.equal(approvedCard.approval.restUntil,edited,'the approval record itself carries the bound expiry');
  assert.equal(approvedCard.payload.restUntil,REST,'the proposal stays exactly as it was hashed');
  // Set once, with the approval, and never again.
  await assert.rejects(db.prepare('UPDATE trade_intents SET rest_until=? WHERE id=?').bind(at(6*DAY),card.id).run(),/written once/);
 }finally{db.close();}
});

test('an unedited resting approval falls back to the proposed expiry',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const approvedCard=await approve(store,await create(db,store,resting()));
  assert.equal(approvedCard.restUntil,REST);
  assert.equal(approvedCard.approval.restUntil,REST);
 }finally{db.close();}
});

test('an expiry outside the approved bounds is refused before anything is written',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const bounds=[at(-DAY),at(0),at(RESTING_MAX_DAYS*DAY+60000),'2026-11-28','',null];
  for(let index=0;index<bounds.length;index++){
   const bad=bounds[index];
   const card=await create(db,store,resting({rationale:`Synthetic resting bound fixture ${index}.`}));
   await assert.rejects(approve(store,card,{restUntil:bad}),error=>error.status===400);
   const stored=await store.getIntent(card.id,{now:NOW+2});
   assert.equal(stored.state,'PENDING','a refused expiry leaves the card reviewable');
   assert.equal(stored.restUntil,null);
  }
  // Exactly ten days is the documented ceiling and must still be allowed.
  const edge=await create(db,store,resting({rationale:'Synthetic resting edge fixture.'}));
  const approvedEdge=await approve(store,edge,{restUntil:at(RESTING_MAX_DAYS*DAY+1)});
  assert.equal(approvedEdge.restUntil,at(RESTING_MAX_DAYS*DAY+1));
 }finally{db.close();}
});

test('a same-session card and a declined card cannot acquire a resting expiry',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const plain=await create(db,store,payload());
  await assert.rejects(approve(store,plain,{restUntil:REST}),error=>error.status===400);
  const approvedPlain=await approve(store,plain);
  assert.equal(approvedPlain.restUntil,null);
  assert.equal(approvedPlain.approval.restUntil,undefined);
  const card=await create(db,store,resting());
  await assert.rejects(store.decideExplicit(card.id,{payloadHash:card.payloadHash,reviewerId:scope.owner,decision:'decline',restUntil:REST,now:NOW+1}),error=>error.status===400);
  const declined=await store.decideExplicit(card.id,{payloadHash:card.payloadHash,reviewerId:scope.owner,decision:'decline',now:NOW+1});
  assert.equal(declined.state,'DECLINED');
  assert.equal(declined.restUntil,null);
 }finally{db.close();}
});

test('approvedRestUntil applies the same bounds the journal trigger enforces',()=>{
 const approvedAt=at(0);
 assert.equal(approvedRestUntil(resting(),undefined,approvedAt),REST);
 assert.equal(approvedRestUntil(resting(),at(2*DAY),approvedAt),at(2*DAY));
 assert.equal(approvedRestUntil(payload(),undefined,approvedAt),null);
 assert.throws(()=>approvedRestUntil(payload(),REST,approvedAt),error=>error.status===400);
 assert.throws(()=>approvedRestUntil(resting(),at(0),approvedAt),error=>error.status===400);
 assert.throws(()=>approvedRestUntil(resting(),at(RESTING_MAX_DAYS*DAY+1000),approvedAt),error=>error.status===400);
});

test('a resting order at the broker does not occupy the single same-session slot',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const rest=await approve(store,await create(db,store,resting()));
  assert.equal(await claim(store,rest),true);
  await store.finishIntent(rest.id,{state:'ACKNOWLEDGED',reservedCash:1000,remainingQty:10,updatedAt:at(3),
   clientOrderId:await tradeClientOrderIdFor(rest),brokerOrderId:'broker-resting',brokerStatus:'new'});
  // The resting order's cash is reserved by the broker for as long as it is
  // open, so a later same-session card is still admissible.
  const day=await approve(store,await create(db,store,payload({order:{symbol:'MSFT',side:'buy',qty:'10',limitPrice:'100.00',timeInForce:'day'}}),NOW+10),{now:NOW+11});
  assert.equal(await claim(store,day,12),true);
  const active=await store.listActiveIntents();
  assert.equal(active.length,2);
  assert.equal(active.filter(item=>item.resting).length,1);
  // Dispatch itself stays serialized: nothing else may be in flight.
  const third=await approve(store,await create(db,store,resting({order:{symbol:'NVDA',side:'buy',qty:'10',limitPrice:'100.00',timeInForce:'gtc'}}),NOW+20),{now:NOW+21});
  assert.equal(await claim(store,third,22),false,'a submitting order blocks every new dispatch');
 }finally{db.close();}
});

test('two open same-session orders remain impossible at the database level',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const first=await approve(store,await create(db,store,payload()));
  assert.equal(await claim(store,first),true);
  await store.finishIntent(first.id,{state:'ACKNOWLEDGED',reservedCash:1000,remainingQty:10,updatedAt:at(3),
   clientOrderId:await tradeClientOrderIdFor(first),brokerOrderId:'broker-day',brokerStatus:'new'});
  const second=await approve(store,await create(db,store,payload({order:{symbol:'MSFT',side:'buy',qty:'10',limitPrice:'100.00',timeInForce:'day'}}),NOW+10),{now:NOW+11});
  assert.equal(await claim(store,second,12),false);
 }finally{db.close();}
});

test('the resting pool is bounded so one journal read always sees every open order',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const symbols=['DEMO','MSFT','NVDA','AAPL','AMZN','GOOG'];
  for(let index=0;index<symbols.length;index++){
   const offset=index*100;
   const card=await approve(store,await create(db,store,resting({order:{symbol:symbols[index],side:'buy',qty:'10',limitPrice:'100.00',timeInForce:'gtc'}}),NOW+offset),{now:NOW+offset+1});
   if(index<RESTING_POOL_LIMIT){
    assert.equal(await claim(store,card,offset+2),true);
    await store.finishIntent(card.id,{state:'ACKNOWLEDGED',reservedCash:1000,remainingQty:10,updatedAt:at(offset+3),
     clientOrderId:await tradeClientOrderIdFor(card),brokerOrderId:`broker-${index}`,brokerStatus:'new'});
   }else await assert.rejects(claim(store,card,offset+2),/resting_pool_limit/);
  }
  const active=await store.listActiveIntents();
  assert.equal(active.length,RESTING_POOL_LIMIT);
  assert.equal(active.every(item=>item.resting),true);
 }finally{db.close();}
});

test('a resting fill records the day it landed on, exactly once',async()=>{
 const db=database();try{
  const store=createTradeIntentStore(db,scope);
  const card=await approve(store,await create(db,store,resting()));
  await claim(store,card);
  const clientOrderId=await tradeClientOrderIdFor(card);
  const open=await store.finishIntent(card.id,{state:'ACKNOWLEDGED',reservedCash:1000,remainingQty:10,updatedAt:at(3),clientOrderId,brokerOrderId:'broker-one',brokerStatus:'new'});
  assert.equal(open.filledAt,null,'an unfilled resting order has no fill day');
  const partial=await store.finishIntent(card.id,{state:'PARTIALLY_FILLED',reservedCash:600,remainingQty:6,filledQty:4,filledAveragePrice:'99.00',updatedAt:at(2*DAY),clientOrderId,brokerOrderId:'broker-one',brokerStatus:'partially_filled'});
  assert.equal(partial.filledAt,at(2*DAY));
  const done=await store.finishIntent(card.id,{state:'FILLED',reservedCash:0,remainingQty:0,filledQty:10,filledAveragePrice:'99.00',updatedAt:at(2*DAY+3600000),clientOrderId,brokerOrderId:'broker-one',brokerStatus:'filled'});
  assert.equal(done.filledAt,at(2*DAY),'the first observed fill is the one the allowance is charged to');
  await assert.rejects(db.prepare('UPDATE trade_intents SET filled_at=? WHERE id=?').bind(at(9*DAY),card.id).run(),/written once/);
  // A resting fill with no recorded day would be unaccountable, so it is refused.
  await assert.rejects(db.prepare("UPDATE trade_intents SET filled_at=NULL,updated_at=? WHERE id=?").bind(at(3*DAY),card.id).run(),/written once/);
 }finally{db.close();}
});

test('the one-active index is scoped to same-session orders in the final schema',()=>{
 const sqlite=new DatabaseSync(':memory:');try{
  const dir=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(dir).filter(name=>name.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL(file,dir),'utf8'));
  const names=sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='trade_intents'").all().map(row=>row.name);
  assert.equal(names.includes('trade_intents_one_active_day'),true);
  assert.equal(names.includes('trade_intents_one_active_account'),false,'the unscoped lock must be gone, not merely shadowed');
  const sql=sqlite.prepare("SELECT sql FROM sqlite_master WHERE name='trade_intents_one_active_day'").get().sql;
  assert.match(sql,/resting=0/);
 }finally{sqlite.close();}
});

// --- risk layer -------------------------------------------------------------
// A resting order is admitted by the same validator as a same-session card. The
// fixtures below differ from the day-order fixtures only where they must.
const riskNow=Date.parse('2026-11-25T17:00:00Z');
const iso=value=>new Date(value).toISOString();
function restingFixture(change={}){
 const until=iso(riskNow+3*DAY),approvedAt=iso(riskNow-30000);
 return {intent:{id:'intent',accountId:'account',mode:'live',resting:true,restUntil:until,
  approval:{decision:'approve',reviewerId:'owner',approvedAt,restUntil:until},
  payload:{order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'gtc'},restUntil:until,
   protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}},
  snapshot:{mode:'live',capturedAt:iso(riskNow),coherent:true,writerVerified:true,
   account:{id:'account',status:'ACTIVE',currency:'USD',cash:'1000',equity:'10000',non_marginable_buying_power:'900',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
   configuration:{max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0},
   clock:{is_open:true,timestamp:iso(riskNow),next_close:'2026-11-25T21:00:00Z'},positions:[],orders:[],restingClientOrderIds:[],
   asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true,fractionable:true,exchange:'NASDAQ'},
   // A resting buy waits below the market, so the quote sits above its limit.
   quote:{bp:105,ap:105.05,t:iso(riskNow)},
   pacing:{referenceEquity:10000,spent:0,restingSpent:0,restingCommitted:0,lastApprovalAt:null}},
  now:riskNow,...change};
}
const code=value=>error=>error.code===value;

test('a resting limit must wait away from the market instead of filling on arrival',()=>{
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(restingFixture()));
 // At or through the bid a resting buy is just a same-session order priced badly.
 for(const limitPrice of ['105.00','105.06','110.00']){
  const f=restingFixture();f.intent.payload.order.limitPrice=limitPrice;
  assert.throws(()=>risk.validateLiveSnapshot(f),code('RESTING_MARKETABLE'));
  assert.throws(()=>risk.validateLiveOrderQuote(f.intent.payload,f.snapshot.quote,riskNow),code('RESTING_MARKETABLE'));
 }
 const sell=restingFixture();
 delete sell.intent.payload.protection;
 sell.intent.payload.order={...sell.intent.payload.order,side:'sell',limitPrice:'120.00'};
 sell.snapshot.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'105'}];
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(sell));
 for(const limitPrice of ['105.05','105.00','100.00']){
  const f=structuredClone(sell);f.intent.payload.order.limitPrice=limitPrice;
  assert.throws(()=>risk.validateLiveSnapshot(f),code('RESTING_MARKETABLE'));
 }
 // The same-session rule is untouched: a day order must still be marketable.
 const day=restingFixture();
 day.intent={...day.intent,resting:false,restUntil:null,approval:{...day.intent.approval,restUntil:undefined},
  payload:{...day.intent.payload,restUntil:undefined,order:{...day.intent.payload.order,timeInForce:'day'}}};
 delete day.intent.payload.restUntil;delete day.intent.approval.restUntil;
 assert.throws(()=>risk.validateLiveSnapshot(day),code('PRICE_MOVED'));
});

test('a resting order is charged to its own daily allowance and never to same-session turnover',()=>{
 assert.equal(risk.LIVE_POLICY.restingTurnoverPercent,30);
 assert.equal(risk.LIVE_POLICY.dailyTurnoverPercent,150);
 // Same-session turnover fully spent: a resting order is still admissible.
 const exhausted=restingFixture();exhausted.snapshot.pacing.spent=20000;
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(exhausted));
 // The same numbers block a same-session order, which proves the separation.
 const day=restingFixture();day.snapshot.pacing.spent=20000;
 day.intent={...day.intent,resting:false,restUntil:null,
  payload:{...day.intent.payload,order:{...day.intent.payload.order,timeInForce:'day',limitPrice:'106.00'}}};
 delete day.intent.payload.restUntil;delete day.intent.approval.restUntil;
 assert.throws(()=>risk.validateLiveSnapshot(day),code('TURNOVER_LIMIT'));
 // 30% of a 10000 reference is 3000. Today's resting fills and every open
 // resting order are charged against it together.
 for(const [restingSpent,restingCommitted,allowed] of [[2900,0,true],[2901,0,false],[0,2900,true],[1500,1400,true],[1500,1401,false]]){
  const f=restingFixture();f.snapshot.pacing.restingSpent=restingSpent;f.snapshot.pacing.restingCommitted=restingCommitted;
  if(allowed)assert.doesNotThrow(()=>risk.validateLiveSnapshot(f));
  else assert.throws(()=>risk.validateLiveSnapshot(f),code('RESTING_TURNOVER_LIMIT'));
 }
 // An order the owner wrote themselves is outside both allowances, as before.
 const owner=restingFixture();owner.snapshot.pacing={...owner.snapshot.pacing,restingSpent:9999,pacedByTurnover:false};
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(owner));
});

test('the resting allowance arithmetic counts fills and open commitments together',()=>{
 assert.equal(typeof risk.liveRestingAllowance,'function');
 const allowance=risk.liveRestingAllowance({referenceEquity:10000,spent:1000,committed:500});
 assert.equal(allowance.released,3000);
 assert.equal(allowance.used,1500);
 assert.equal(allowance.remaining,1500);
 assert.equal(risk.liveRestingAllowance({referenceEquity:10000,spent:4000,committed:0}).remaining,0,'an overspent allowance never goes negative');
 for(const bad of [{referenceEquity:0,spent:0,committed:0},{referenceEquity:10000,spent:-1,committed:0},{referenceEquity:10000,spent:0,committed:'x'}])
  assert.throws(()=>risk.liveRestingAllowance(bad),code('INVALID_DATA'));
});

test('an open order this journal placed is expected state; one it cannot name is not',()=>{
 const open={id:'broker-resting',client_order_id:'tri-known-resting',symbol:'MSFT',side:'buy',type:'limit',
  qty:'1',filled_qty:'0',limit_price:'90.00',status:'new'};
 const known=restingFixture();
 known.snapshot.orders=[open];known.snapshot.restingClientOrderIds=['tri-known-resting'];
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(known));
 // The allowance comes from the journal's own list, never from the broker.
 const unknown=restingFixture();unknown.snapshot.orders=[open];unknown.snapshot.restingClientOrderIds=[];
 assert.throws(()=>risk.validateLiveSnapshot(unknown),code('EXTERNAL_ORDER'));
 const wrongType=restingFixture();
 wrongType.snapshot.orders=[{...open,type:'market'}];wrongType.snapshot.restingClientOrderIds=['tri-known-resting'];
 assert.throws(()=>risk.validateLiveSnapshot(wrongType),code('EXTERNAL_ORDER'));
 const closed=restingFixture();
 closed.snapshot.orders=[{...open,status:'held'}];closed.snapshot.restingClientOrderIds=['tri-known-resting'];
 assert.throws(()=>risk.validateLiveSnapshot(closed),code('EXTERNAL_ORDER'));
 // A reviewed resting order still reserves its own symbol at the broker.
 const sameSymbol=restingFixture();
 sameSymbol.snapshot.orders=[{...open,symbol:'AAPL'}];sameSymbol.snapshot.restingClientOrderIds=['tri-known-resting'];
 assert.throws(()=>risk.validateLiveSnapshot(sameSymbol),code('PROTECTED_POSITION'));
 // Native protective sell stops remain acceptable alongside a resting order.
 const withStop=restingFixture();
 withStop.snapshot.orders=[open,{id:'broker-stop',client_order_id:'stop-one',symbol:'NVDA',side:'sell',type:'stop',qty:'1',filled_qty:'0',status:'new'}];
 withStop.snapshot.restingClientOrderIds=['tri-known-resting'];
 assert.doesNotThrow(()=>risk.validateLiveSnapshot(withStop));
 const overflowing=restingFixture();
 overflowing.snapshot.restingClientOrderIds=Array.from({length:RESTING_POOL_LIMIT+1},(_,index)=>`tri-${index}`);
 assert.throws(()=>risk.validateLiveSnapshot(overflowing),code('INVALID_DATA'));
});

test('a resting order is admissible only while the expiry its approval carries is ahead of it',()=>{
 const expired=restingFixture();
 expired.intent.restUntil=iso(riskNow-1000);
 expired.intent.approval.restUntil=expired.intent.restUntil;
 expired.intent.payload.restUntil=expired.intent.restUntil;
 assert.throws(()=>risk.validateLiveSnapshot(expired),code('RESTING_EXPIRED'));
 // The column and the approval record must agree, or nothing is authorized.
 const drifted=restingFixture();drifted.intent.restUntil=iso(riskNow+4*DAY);
 assert.throws(()=>risk.validateLiveSnapshot(drifted),code('RESTING_EXPIRY_UNVERIFIED'));
 for(const broken of [{resting:false},{restUntil:null},{restUntil:'later'}]){
  const f=restingFixture();Object.assign(f.intent,broken);
  assert.throws(()=>risk.validateLiveSnapshot(f),code('RESTING_EXPIRY_UNVERIFIED'));
 }
 const tooLong=restingFixture();
 tooLong.intent.restUntil=iso(Date.parse(tooLong.intent.approval.approvedAt)+(RESTING_MAX_DAYS*DAY)+1000);
 tooLong.intent.approval.restUntil=tooLong.intent.restUntil;
 assert.throws(()=>risk.validateLiveSnapshot(tooLong),code('RESTING_EXPIRY_UNVERIFIED'));
 // A same-session card carrying a resting expiry is equally unauthorized.
 const confused=restingFixture();
 confused.intent.payload.order.timeInForce='day';confused.intent.payload.order.limitPrice='106.00';
 assert.throws(()=>risk.validateLiveSnapshot(confused),code('RESTING_EXPIRY_UNVERIFIED'));
});
