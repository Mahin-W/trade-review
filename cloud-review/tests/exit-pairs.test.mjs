import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {hashTradeIntent,tradeClientOrderIdFor} from '../src/trade-intents.mjs';
import {createProtectionStore} from '../src/protection-store.mjs';
import {createProtectionCoordinator,reviewedProtectionCoverage} from '../src/protection.mjs';

// A reviewed exit pair is the one place this system lets a position be sold
// with no further approval, so every shape the broker can hand back is pinned
// here. The rule throughout: anything unaccountable must raise unresolved
// protection, which is visible and blocks new buys, never a silent claim that
// a position is covered.
const NOW=Date.parse('2026-11-26T15:00:00Z'),iso=v=>new Date(v).toISOString();
const STOP='95.00',TARGET='108.00';

async function fixture({takeProfitPrice=TARGET}={}){
 const db=database(),qty=2;
 const state={now:NOW,posts:[],stops:[],pair:null,lookupError:null,
  positions:[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'200'}]};
 const protection={type:'stop',stopPrice:STOP,timeInForce:'gtc',extendedHours:false,
  ...(takeProfitPrice?{takeProfitPrice}:{})};
 const p={id:crypto.randomUUID(),owner:'owner',accountId:'fixture-account',mode:'live',policyVersion:'v1',
  createdAt:iso(NOW-60000),expiresAt:iso(NOW+1740000),evidence:null,
  payload:{order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},
   rationale:'Synthetic only',risk:'Gap risk',sources:[{title:'SEC',url:'https://www.sec.gov/'}],protection},
  state:'FILLED',filledQty:2};
 p.payloadHash=await hashTradeIntent(p);p.clientOrderId=await tradeClientOrderIdFor(p);
 p.approval={reviewerId:'owner',payloadHash:p.payloadHash,decision:'approve',approvedAt:iso(NOW-1000)};
 await db.prepare(`INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,client_order_id,reserved_cash,remaining_qty,filled_qty,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .bind(p.id,p.owner,p.accountId,p.mode,p.policyVersion,JSON.stringify(p.payload),p.payloadHash,p.createdAt,p.expiresAt,JSON.stringify(p.approval),p.approval.approvedAt,p.state,p.clientOrderId,0,0,2,iso(NOW-1)).run();

 // Alpaca holds the take-profit as the parent and the stop as its leg.
 const leg=(change={})=>({id:'oco-stop',client_order_id:'leg-stop',symbol:'AAPL',side:'sell',qty:'2',
  filled_qty:'0',filled_avg_price:null,type:'stop',time_in_force:'gtc',stop_price:STOP,limit_price:null,
  status:'held',asset_class:'us_equity',order_class:'oco',...change});
 const parent=(clientOrderId,change={},legs)=>({id:'oco-parent',client_order_id:clientOrderId,symbol:'AAPL',side:'sell',
  qty:'2',filled_qty:'0',filled_avg_price:null,type:'limit',time_in_force:'gtc',limit_price:TARGET,stop_price:null,
  status:'held',asset_class:'us_equity',order_class:'oco',extended_hours:false,replaces:null,replaced_by:null,
  legs:legs??[leg()],...change});

 const broker={mode:'live',accountId:p.accountId,
  async snapshotProtection(){return {mode:'live',coherent:true,capturedAt:iso(state.now),
   account:{id:p.accountId,status:'ACTIVE',currency:'USD',cash:'1000',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
   configuration:{max_margin_multiplier:'1',no_shorting:true},clock:{timestamp:iso(state.now),is_open:false},
   positions:structuredClone(state.positions),orders:state.pair?[structuredClone(state.pair)]:[],
   asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true}};},
  async submitProtectiveExit(body){state.posts.push(body);state.pair=parent(body.client_order_id);return structuredClone(state.pair);},
  async submitProtectiveStop(body){state.stops.push(body);return {...body,id:'plain-stop',asset_class:'us_equity',order_class:'simple',filled_qty:'0',filled_avg_price:null,status:'new',limit_price:null};},
  async getOrders(){return state.pair?[structuredClone(state.pair)]:[];},
  async getOrderByClientId(id,options){
   if(id===p.clientOrderId)return {id:'entry-broker',client_order_id:id,symbol:'AAPL',side:'buy',qty:'2',limit_price:'100.00',
    type:'limit',time_in_force:'day',extended_hours:false,asset_class:'us_equity',order_class:'simple',
    filled_qty:'2',filled_avg_price:'100.00',status:'filled'};
   if(state.lookupError)throw state.lookupError;
   if(!state.pair||state.pair.client_order_id!==id)return null;
   // A pair is only ever read nested; the coordinator must ask for it.
   assert.equal(options?.nested,true,'an exit pair must be read nested');
   return structuredClone(state.pair);
  }};
 const make=()=>createProtectionCoordinator({db,accountId:p.accountId,owner:'owner',broker,now:()=>state.now,canSubmit:async()=>{}});
 return {db,p,state,make,leg,parent,store:createProtectionStore(db,{accountId:p.accountId,now:()=>state.now})};
}

test('an approved take-profit attaches a one-cancels-other pair, not a bare stop',async()=>{
 const f=await fixture();try{
  await f.make().maintain();
  assert.equal(f.state.stops.length,0,'a reviewed pair must not fall back to a bare stop');
  assert.equal(f.state.posts.length,1);
  const child=(await f.store.list())[0];
  assert.deepEqual(f.state.posts[0],{client_order_id:child.clientOrderId,symbol:'AAPL',side:'sell',qty:'2',
   type:'limit',time_in_force:'gtc',order_class:'oco',take_profit:{limit_price:TARGET},stop_loss:{stop_price:STOP}});
  assert.equal(child.state,'ACKNOWLEDGED');
  assert.equal(child.takeProfitPrice,TARGET);
  assert.equal(child.stopPrice,STOP);
  assert.equal(child.reservedQty,2);
  // Exactly one submission, however often maintenance runs.
  await f.make().maintain();assert.equal(f.state.posts.length,1);
 }finally{f.db.close();}
});

test('a buy with no reviewed take-profit still gets exactly the bare stop it always did',async()=>{
 const f=await fixture({takeProfitPrice:null});try{
  await f.make().maintain();
  assert.equal(f.state.posts.length,0,'no pair without a reviewed target');
  assert.equal(f.state.stops.length,1);
  assert.equal(f.state.stops[0].stop_price,STOP);
  assert.equal(f.state.stops[0].type,'stop');
  assert.equal((await f.store.list())[0].takeProfitPrice,null);
 }finally{f.db.close();}
});

test('a fill on the take-profit side closes the pair',async()=>{
 const f=await fixture();try{
  await f.make().maintain();
  f.state.pair={...f.state.pair,filled_qty:'2',filled_avg_price:TARGET,status:'filled',
   legs:[f.leg({status:'canceled'})]};
  const child=await f.make().maintain().then(()=>f.store.list()).then(rows=>rows[0]);
  assert.equal(child.state,'FILLED');
  assert.equal(child.filledQty,2);
  assert.equal(child.filledAveragePrice,TARGET);
  assert.equal(child.reservedQty,0);
 }finally{f.db.close();}
});

// The case the nested read exists for. Alpaca cancels the take-profit parent
// when the stop leg executes, so the parent reports zero filled and the sale
// is only visible on the leg. Reading the parent alone would record a position
// as unsold that the broker had already sold.
test('a fill on the stop leg closes the pair, although the parent reports nothing',async()=>{
 const f=await fixture();try{
  await f.make().maintain();
  f.state.pair={...f.state.pair,status:'canceled',filled_qty:'0',filled_avg_price:null,
   legs:[f.leg({status:'filled',filled_qty:'2',filled_avg_price:'94.80'})]};
  await f.make().maintain();
  const child=(await f.store.list())[0];
  assert.equal(child.state,'FILLED');
  assert.equal(child.filledQty,2);
  assert.equal(child.filledAveragePrice,'94.80','the price comes from the leg that actually sold');
  assert.equal(child.reservedQty,0);
 }finally{f.db.close();}
});

test('a partial fill on one side leaves the rest reserved',async()=>{
 const f=await fixture();try{
  await f.make().maintain();
  f.state.pair={...f.state.pair,legs:[f.leg({status:'partially_filled',filled_qty:'1',filled_avg_price:'94.90'})]};
  await f.make().maintain();
  const child=(await f.store.list())[0];
  assert.equal(child.state,'PARTIALLY_FILLED');
  assert.equal(child.filledQty,1);
  assert.equal(child.reservedQty,1);
 }finally{f.db.close();}
});

test('both sides reporting a sale is an oversell and is never averaged away',async()=>{
 const f=await fixture();try{
  await f.make().maintain();
  // Alpaca documents that in a fast market both legs can fill before the
  // cancellation lands. That is a real oversell; it must surface, not resolve.
  f.state.pair={...f.state.pair,filled_qty:'2',filled_avg_price:TARGET,status:'filled',
   legs:[f.leg({status:'filled',filled_qty:'2',filled_avg_price:'94.80'})]};
  const result=await f.make().maintain();
  const child=(await f.store.list())[0];
  assert.equal(child.state,'UNKNOWN');
  assert.equal(result.healthy,false);
  assert.equal(child.reservedQty,2,'an uncertain pair keeps its reservation');
 }finally{f.db.close();}
});

test('a pair that cannot be accounted for fails closed rather than claiming coverage',async()=>{
 const shapes={
  'no legs at all':pair=>({...pair,legs:[]}),
  'legs omitted entirely':pair=>{const copy={...pair};delete copy.legs;return copy;},
  'no stop leg among them':(pair,f)=>({...pair,legs:[f.leg({stop_price:null,type:'limit'})]}),
  'a stop at the wrong trigger':(pair,f)=>({...pair,legs:[f.leg({stop_price:'90.00'})]}),
  'a stop for the wrong quantity':(pair,f)=>({...pair,legs:[f.leg({qty:'1'})]}),
  'a target at the wrong price':pair=>({...pair,limit_price:'111.00'}),
  'the wrong quantity on the parent':pair=>({...pair,qty:'3'}),
  'a status nobody recognises':pair=>({...pair,status:'invented'}),
  'the order class silently changed':pair=>({...pair,order_class:'simple'}),
  'a fill with no price':pair=>({...pair,filled_qty:'2',filled_avg_price:null,status:'filled'}),
  'more filled than approved':pair=>({...pair,filled_qty:'3',filled_avg_price:TARGET,status:'filled'})
 };
 for(const [name,mutate] of Object.entries(shapes)){
  const f=await fixture();try{
   await f.make().maintain();
   assert.equal((await f.store.list())[0].state,'ACKNOWLEDGED',name);
   f.state.pair=mutate(f.state.pair,f);
   const result=await f.make().maintain();
   const child=(await f.store.list())[0];
   assert.equal(child.state,'UNKNOWN',name);
   assert.equal(child.reservedQty,2,name);
   assert.equal(result.healthy,false,name);
  }finally{f.db.close();}
 }
});

test('a confirmed pair stays covered when read from the non-nested order list the desk actually passes',async()=>{
 // getOrders() requests nested:'false', so an OCO entry arrives with no legs
 // at all -- the stop half is simply absent from the list. pairObservation
 // requires a stop leg and threw PROTECTION_UNRESOLVED, which this reported as
 // UNKNOWN for a pair the nested reconcile had already confirmed. On the first
 // OCO exit in production (PG, December 7) that pinned protectionReady false
 // and blocked every buy, with nothing on screen that could explain it.
 const f=await fixture();try{
  await f.make().maintain();
  const parents=await f.store.listParents(),covered=await f.store.list();
  assert.equal(covered[0].state,'ACKNOWLEDGED','the pair is confirmed in the journal');
  const {legs,...flat}=f.state.pair;
  assert.equal(legs.length,1,'the nested shape does carry the stop leg');
  const coverage=reviewedProtectionCoverage(parents,covered,[flat]);
  assert.equal(coverage.coverageReady,true,'a list that cannot show legs must not invent a coverage gap');
  assert.equal(coverage.unresolvedProtection,0);
  assert.equal(coverage.pendingProtectionShares,'0');
 }finally{f.db.close();}
});

test('a pair missing from the order list is still unresolved, nested or not',async()=>{
 // The fallback is only for a pair the list cannot describe. A pair the broker
 // does not report at all is a real gap and must keep blocking.
 const f=await fixture();try{
  await f.make().maintain();
  const parents=await f.store.listParents(),covered=await f.store.list();
  const coverage=reviewedProtectionCoverage(parents,covered,[]);
  assert.equal(coverage.coverageReady,false,'absent is not the same as unreadable');
  assert.equal(coverage.unresolvedProtection,1);
 }finally{f.db.close();}
});

test('a nested pair that is genuinely broken is still caught',async()=>{
 // The fallback must not become a blanket excuse: when the legs ARE present,
 // every check still runs.
 const f=await fixture();try{
  await f.make().maintain();
  const parents=await f.store.listParents(),covered=await f.store.list();
  const wrongStop={...f.state.pair,legs:[{...f.state.pair.legs[0],stop_price:'1.00'}]};
  assert.equal(reviewedProtectionCoverage(parents,covered,[wrongStop]).coverageReady,false,
   'a stop at the wrong trigger is not protection');
  const noStop={...f.state.pair,legs:[{...f.state.pair.legs[0],stop_price:null}]};
  assert.equal(reviewedProtectionCoverage(parents,covered,[noStop]).coverageReady,false,
   'a pair whose stop half is gone is not protection');
 }finally{f.db.close();}
});

test('an unresolved pair reports the position as uncovered to the rest of the system',async()=>{
 const f=await fixture();try{
  await f.make().maintain();
  const parents=await f.store.listParents(),covered=await f.store.list();
  assert.equal(reviewedProtectionCoverage(parents,covered,[f.state.pair]).coverageReady,true);
  // Once the pair cannot be observed, coverage must stop claiming the shares.
  f.state.pair={...f.state.pair,status:'invented'};
  await f.make().maintain();
  const after=await f.store.list();
  const coverage=reviewedProtectionCoverage(parents,after,[f.state.pair]);
  assert.equal(coverage.coverageReady,false);
  assert.equal(coverage.unresolvedProtection,1);
 }finally{f.db.close();}
});
