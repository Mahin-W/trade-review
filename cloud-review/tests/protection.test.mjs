import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {hashTradeIntent,tradeClientOrderIdFor} from '../src/trade-intents.mjs';
import {createProtectionStore} from '../src/protection-store.mjs';
const {createProtectionCoordinator}=await import('../src/protection.mjs').catch(()=>({}));
const NOW=Date.parse('2026-11-17T15:00:00Z'),iso=v=>new Date(v).toISOString();
async function fixture({filled=2,qty=2,legacy=false,short=false,claimNewProtection=true}={}){
 const sign=short?'-':'';
 const db=database(),state={now:NOW,posts:[],orders:[],positions:[{symbol:'AAPL',qty:sign+String(filled),qty_available:sign+String(filled),market_value:sign+String(filled*100)}]};
 const p={id:crypto.randomUUID(),owner:'owner',accountId:'fixture-account',mode:'live',policyVersion:'v1',createdAt:iso(NOW-60000),expiresAt:iso(NOW+1740000),evidence:null,
  payload:{order:{symbol:'AAPL',side:short?'short':'buy',qty:String(qty),limitPrice:'100.00',timeInForce:'day'},rationale:'Synthetic only',risk:'Gap risk',sources:[{title:'SEC',url:'https://www.sec.gov/'}],...(legacy?{}:{protection:{type:'stop',stopPrice:short?'103.00':'95.00',timeInForce:'gtc',extendedHours:false}})},state:filled===qty?'FILLED':'PARTIALLY_FILLED',filledQty:filled};
 p.payloadHash=await hashTradeIntent(p);p.clientOrderId=await tradeClientOrderIdFor(p);p.approval={reviewerId:'owner',payloadHash:p.payloadHash,decision:'approve',approvedAt:iso(NOW-1000)};
 await db.prepare(`INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,client_order_id,reserved_cash,remaining_qty,filled_qty,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(p.id,p.owner,p.accountId,p.mode,p.policyVersion,JSON.stringify(p.payload),p.payloadHash,p.createdAt,p.expiresAt,JSON.stringify(p.approval),p.approval.approvedAt,p.state,p.clientOrderId,filled===qty?0:(qty-filled)*100,qty-filled,filled,iso(NOW-1)).run();
 const response=(body,change={})=>({...body,id:'broker-stop-'+state.posts.length,asset_class:'us_equity',order_class:'simple',filled_qty:'0',filled_avg_price:null,status:'new',limit_price:null,...change});
 const broker={mode:'live',accountId:p.accountId,
  async snapshotProtection(){const at=state.now;state.onSnapshot?.();return {mode:'live',coherent:true,capturedAt:iso(at),account:{id:p.accountId,status:'ACTIVE',currency:'USD',cash:'1000',short_market_value:short?String(-filled*100):'0',shorting_enabled:short,trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},configuration:short?{max_margin_multiplier:'2',no_shorting:false}:{max_margin_multiplier:'1',no_shorting:true},clock:{timestamp:iso(at),is_open:false},positions:structuredClone(state.positions),orders:structuredClone(state.orders),asset:{symbol:'AAPL',class:'us_equity',status:'active',tradable:true}};},
  async submitProtectiveStop(body){state.posts.push(body);const result=response(body,state.responseChange);state.orders.push(result);if(state.submitError)throw state.submitError;return result;},
  async getOrders(){return structuredClone(state.orders.filter(o=>!['filled','canceled','expired','rejected'].includes(o.status)));},
  async getOrderByClientId(id){if(id===p.clientOrderId)return {id:'entry-broker',client_order_id:id,symbol:'AAPL',side:short?'sell':'buy',qty:String(qty),limit_price:'100.00',type:'limit',time_in_force:'day',extended_hours:false,asset_class:'us_equity',order_class:'simple',filled_qty:String(state.parentFilled??p.filledQty),filled_avg_price:'100.00',status:(state.parentFilled??p.filledQty)===qty?'filled':'partially_filled'};if(state.lookupError)throw state.lookupError;return state.orders.find(o=>o.client_order_id===id)??null;}
 };
 const make=()=>createProtectionCoordinator({db,accountId:p.accountId,owner:'owner',broker,now:()=>state.now,canSubmit:async()=>{state.beforeSubmit?.();},claimNewProtection,
  ...(short?{acceptAccount:async(account,configuration)=>account.short_market_value.startsWith('-')&&configuration.no_shorting===false}:{})});
 return {db,p,state,broker,response,make,store:createProtectionStore(db,{accountId:p.accountId,now:()=>state.now})};
}

test('confirmed whole-share fills produce one exact GTC stop across concurrent workers and restarts',async()=>{
 const f=await fixture();try{
  const results=await Promise.all([f.make().maintain(),f.make().maintain()]);
  assert.equal(f.state.posts.length,1);const c=(await f.store.list())[0];
  assert.equal(c.state,'ACKNOWLEDGED');assert.deepEqual(f.state.posts[0],{client_order_id:c.clientOrderId,symbol:'AAPL',side:'sell',qty:'2',stop_price:'95.00',type:'stop',time_in_force:'gtc',extended_hours:false});
  assert.ok(results.some(r=>r.healthy));await f.make().maintain();assert.equal(f.state.posts.length,1);
  assert.equal((await f.db.prepare("SELECT ok FROM health_observations WHERE component='protection'").first()).ok,1);
 }finally{f.db.close();}
});
test('timeout then 404 retains one durable reservation and never reposts',async()=>{
 const f=await fixture();try{
  f.state.submitError={outcome:'UNKNOWN'};await f.make().maintain();f.state.orders=[];
  await f.make().maintain();const c=(await f.store.list())[0];
  assert.equal(c.state,'UNKNOWN');assert.equal(c.reservedQty,2);assert.equal(f.state.posts.length,1);
  const result=await f.make().maintain();assert.equal(result.healthy,false);
  assert.equal((await f.db.prepare("SELECT COUNT(*) n FROM notification_events WHERE kind='health'").first()).n,1);
 }finally{f.db.close();}
});
test('partial entry fills cover only whole increments and fractional remainder stays unresolved',async()=>{
 const f=await fixture({filled:1.5,qty:3});try{
  let result=await f.make().maintain();assert.equal(f.state.posts[0].qty,'1');assert.equal(result.healthy,false);
  await f.db.prepare('UPDATE trade_intents SET filled_qty=2,remaining_qty=1,reserved_cash=100,updated_at=? WHERE id=?').bind(iso(NOW+1),f.p.id).run();
  f.state.parentFilled=2;f.state.now++;f.state.positions=[{symbol:'AAPL',qty:'2',qty_available:'1',market_value:'200'}];
  await f.make().maintain();result=await f.make().maintain();assert.equal(f.state.posts.length,2);assert.equal(f.state.posts[1].qty,'1');assert.equal(result.healthy,true);
 }finally{f.db.close();}
});
test('stale snapshot at final dispatch fence and insufficient available shares never send',async()=>{
 for(const kind of ['stale','shares']){const f=await fixture();try{
  if(kind==='stale')f.state.beforeSubmit=()=>{f.state.now+=11000;};else f.state.positions[0].qty_available='1';
  const result=await f.make().maintain();assert.equal(f.state.posts.length,0);assert.equal(result.healthy,false);
 }finally{f.db.close();}}
});
test('stop fill slippage is recorded and a flat terminal parent retires without inventing a replacement',async()=>{
 const f=await fixture();try{
  await f.make().maintain();f.state.now++;Object.assign(f.state.orders[0],{status:'filled',filled_qty:'2',filled_avg_price:'90.123456789'});f.state.positions=[];
  const result=await f.make().maintain();assert.equal(result.healthy,true);assert.equal(f.state.posts.length,1);
  const history=await f.store.list(f.p.id);assert.equal(history[0].filledNotionalCents,'18025');assert.equal(history[0].state,'FILLED');
  await f.make().maintain();assert.equal((await f.store.listParents()).length,0);
 }finally{f.db.close();}
});
test('legacy buys never acquire invented protection and mismatched child responses remain UNKNOWN',async()=>{
 const legacy=await fixture({legacy:true});try{assert.equal((await legacy.make().maintain()).healthy,true);assert.equal(legacy.state.posts.length,0);}finally{legacy.db.close();}
 for(const change of [{stop_price:'94.00'},{qty:'3'},{time_in_force:'day'},{type:'limit'},{side:'buy'},{filled_qty:0}]){const f=await fixture();try{
  f.state.responseChange=change;assert.equal((await f.make().maintain()).healthy,false);assert.equal((await f.store.list())[0].state,'UNKNOWN');assert.equal(f.state.posts.length,1);
 }finally{f.db.close();}}
});


test('different parent fills cannot concurrently reuse shares or trust stale available shares over existing sell reservations',async()=>{
 const f=await fixture();try{
  const p={...f.p,id:crypto.randomUUID()};p.payloadHash=await hashTradeIntent(p);p.clientOrderId=await tradeClientOrderIdFor(p);p.approval={...p.approval,payloadHash:p.payloadHash};
  await f.db.prepare(`INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,client_order_id,reserved_cash,remaining_qty,filled_qty,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?)`).bind(p.id,p.owner,p.accountId,p.mode,p.policyVersion,JSON.stringify(p.payload),p.payloadHash,p.createdAt,p.expiresAt,JSON.stringify(p.approval),p.approval.approvedAt,p.state,p.clientOrderId,p.filledQty,iso(NOW-1)).run();
  const getParent=f.broker.getOrderByClientId;f.broker.getOrderByClientId=async id=>id===p.clientOrderId?{...await getParent(f.p.clientOrderId),client_order_id:id}:getParent(id);
  let release,entered;const barrier=new Promise(r=>release=r),started=new Promise(r=>entered=r),original=f.broker.snapshotProtection;
  f.broker.snapshotProtection=async()=>{const value=await original();entered();await barrier;return value;};
  const first=f.make().maintain();await started;const second=f.make().maintain().then(value=>{release();return value;});
  const results=await Promise.all([first,second]);assert.equal(results.filter(r=>r.busy).length,1);assert.equal(f.state.posts.length,1);
  f.broker.snapshotProtection=original;
  // The fake broker deliberately leaves qty_available at two despite the open
  // two-share sell stop. Independent total-minus-reservations still blocks it.
  await f.make().maintain();assert.equal(f.state.posts.length,1);
  assert.equal(f.state.posts.reduce((n,p)=>n+Number(p.qty),0),2);
 }finally{f.db.close();}
});
test('protection health incidents use a phone-valid UUID and deduplicate failure/recovery generations',async()=>{
 const f=await fixture({filled:1.5,qty:3});try{
  await f.make().maintain();await f.make().maintain();
  const events=await f.db.prepare("SELECT payload FROM notification_events WHERE kind='health'").all();assert.equal(events.results.length,1);
  const payload=JSON.parse(events.results[0].payload);assert.match(payload.healthAlertId,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);assert.equal(payload.healthComponent,'protection');
  assert.equal((await f.db.prepare("SELECT generation FROM health_incidents WHERE component='protection'").first()).generation,1);
 }finally{f.db.close();}
});


test('a parent fill correction cannot place a stop against unrelated available holdings',async()=>{
 const f=await fixture();try{
  f.state.positions=[{symbol:'AAPL',qty:'20',qty_available:'20',market_value:'2000'}];f.state.parentFilled=1;
  const result=await f.make().maintain();assert.equal(result.healthy,false);assert.equal(f.state.posts.length,0);assert.equal((await f.store.list())[0].state,'CLAIMED');
 }finally{f.db.close();}
});

test('protective stop lifecycle notifications identify the child sale and supersede only that child',async()=>{
 const f=await fixture();try{
  await f.make().maintain();const child=(await f.store.list())[0];
  let events=(await f.db.prepare("SELECT * FROM notification_events WHERE kind='order' AND subject=?").bind(child.id).all()).results;
  assert.equal(events.length,1);assert.equal(events[0].id,`protection:${child.id}:ACKNOWLEDGED`);
  assert.deepEqual(JSON.parse(events[0].payload),{tradeIntentId:f.p.id,protectionId:child.id,protectionState:'ACKNOWLEDGED'});
  assert.equal(events[0].expires_at-events[0].created_at,86400000);
  f.state.lookupError=true;await f.make().maintain();f.state.lookupError=false;await f.make().maintain();
  assert.equal((await f.db.prepare('SELECT completed_at FROM notification_events WHERE id=?').bind(events[0].id).first()).completed_at,null);
  await f.db.prepare("INSERT INTO notification_events(id,owner,kind,subject,payload,created_at,expires_at) VALUES('unrelated-parent','owner','order',?,?,?,?)").bind(f.p.id,JSON.stringify({tradeIntentId:f.p.id,tradeState:'FILLED'}),NOW,NOW+86400000).run();
  f.state.now++;Object.assign(f.state.orders[0],{status:'partially_filled',filled_qty:'1',filled_avg_price:'94'});await f.make().maintain();
  events=(await f.db.prepare("SELECT * FROM notification_events WHERE kind='order' AND subject=? ORDER BY created_at").bind(child.id).all()).results;
  assert.equal(events.length,2);assert.notEqual(events[0].completed_at,null);assert.equal(events[1].completed_at,null);
  f.state.now++;Object.assign(f.state.orders[0],{status:'filled',filled_qty:'2',filled_avg_price:'93'});await f.make().maintain();
  events=(await f.db.prepare("SELECT * FROM notification_events WHERE kind='order' AND subject=? AND completed_at IS NULL").bind(child.id).all()).results;
  assert.equal(events.length,1);assert.equal(JSON.parse(events[0].payload).protectionState,'FILLED');
  assert.equal((await f.db.prepare("SELECT completed_at FROM notification_events WHERE id='unrelated-parent'").first()).completed_at,null);
 }finally{f.db.close();}
});

test('continuing partial entry fills cannot starve reconciliation of a stop that already sold its shares',async()=>{
 const f=await fixture({filled:2,qty:10});try{
  await f.make().maintain();const first=(await f.store.list())[0];
  Object.assign(f.state.orders[0],{status:'filled',filled_qty:'2',filled_avg_price:'94'});
  f.state.now++;f.state.parentFilled=3;f.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];
  await f.db.prepare('UPDATE trade_intents SET filled_qty=3,remaining_qty=7,reserved_cash=700,updated_at=? WHERE id=?').bind(iso(f.state.now),f.p.id).run();
  await f.make().maintain();assert.equal((await f.store.get(first.id)).state,'FILLED');assert.equal(f.state.posts.length,1);
  f.state.now++;f.state.parentFilled=4;f.state.positions=[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'200'}];
  await f.db.prepare('UPDATE trade_intents SET filled_qty=4,remaining_qty=6,reserved_cash=600,updated_at=? WHERE id=?').bind(iso(f.state.now),f.p.id).run();
  await f.make().maintain();assert.equal(f.state.posts.length,2);assert.equal(f.state.posts[1].qty,'2');
 }finally{f.db.close();}
});

test('a failed protective observation records the reason it actually failed for',async()=>{
 // Alpaca lowered NEE's reviewed GTC stop from 77.96 to 77.33 for a dividend.
 // observation() refused it, which is correct -- an unapproved trigger must
 // fail closed. What was wrong is that both catch blocks flattened every cause
 // to "uncertain", so nine days of health alerts and a fully blocked buy path
 // pointed at the network instead of at a changed trigger.
 // The submission path, where the broker accepts terms that do not match:
 const onSubmit=await fixture();
 try{
  onSubmit.state.responseChange={stop_price:'94.00'};
  assert.equal((await onSubmit.make().maintain()).healthy,false);
  const child=(await onSubmit.store.list())[0];
  assert.equal(child.state,'UNKNOWN','An unapproved trigger must still fail closed.');
  assert.equal(child.reason,'PROTECTION_MISMATCH','The reason must name the real failure, not the network.');
 }finally{onSubmit.db.close();}
 // And the reconcile path, which is the one NEE actually took: an already
 // dispatched stop whose trigger the broker later moved.
 const onReconcile=await fixture();
 try{
  assert.equal((await onReconcile.make().maintain()).healthy,true);
  assert.equal((await onReconcile.store.list())[0].state,'ACKNOWLEDGED');
  // The broker later moves the trigger on the order it already holds.
  for(const o of onReconcile.state.orders)if(o.type==='stop')o.stop_price='94.00';
  assert.equal((await onReconcile.make().maintain()).healthy,false);
  const child=(await onReconcile.store.list())[0];
  assert.equal(child.state,'UNKNOWN');
  assert.equal(child.reason,'PROTECTION_MISMATCH','A broker-moved trigger is a mismatch, not a lookup problem.');
 }finally{onReconcile.db.close();}
});

test('a stop with a cancel in flight is still working, not an unresolved outage',async()=>{
 // On 2026-11-27 the owner cancelled the DIS and IEF stops. Alpaca reported
 // pending_cancel for a few seconds; observation() called that neither open nor
 // terminal, so both children dropped to UNKNOWN still holding their share
 // reservations -- the positions had just lost their stops and now could not be
 // sold either. An order with a cancel in flight is still at the exchange and
 // can still trigger, so it stays ACKNOWLEDGED until the broker confirms.
 for(const status of ['pending_cancel','pending_replace']){
  const f=await fixture();
  try{
   assert.equal((await f.make().maintain()).healthy,true);
   assert.equal((await f.store.list())[0].state,'ACKNOWLEDGED');
   for(const o of f.state.orders)if(o.type==='stop')o.status=status;
   f.state.now++;
   assert.equal((await f.make().maintain()).healthy,true,`${status} is not an outage`);
   const child=(await f.store.list())[0];
   assert.equal(child.state,'ACKNOWLEDGED',`${status} must keep protecting`);
   assert.equal(child.reservedQty,child.qty,'and keep its whole reservation while it can still trigger');
  }finally{f.db.close();}
 }
 // Once the broker confirms the cancellation the child goes terminal and the
 // share is released, so the position can be sold.
 const f=await fixture();
 try{
  await f.make().maintain();
  for(const o of f.state.orders)if(o.type==='stop')o.status='canceled';
  f.state.now++;
  await f.make().maintain();
  const child=(await f.store.list())[0];
  assert.equal(child.state,'CANCELED');
  assert.equal(child.reservedQty,0);
 }finally{f.db.close();}
});

// A short's stop is the one thing between it and an unbounded loss, so it is
// claimed even while the owner has long stops switched off, and it goes out as
// a BUY over the short shares, at the exact approved trigger.
test('a filled short gets its exact GTC buy-stop even with long protection off',async()=>{
 const f=await fixture({short:true,claimNewProtection:false});try{
  const result=await f.make().maintain();
  assert.equal(f.state.posts.length,1,'the short was left without its stop');
  const c=(await f.store.list())[0];
  assert.deepEqual(f.state.posts[0],{client_order_id:c.clientOrderId,symbol:'AAPL',side:'buy',qty:'2',stop_price:'103.00',type:'stop',time_in_force:'gtc',extended_hours:false});
  assert.equal(c.state,'ACKNOWLEDGED');assert.equal(c.side,'buy');assert.equal(result.healthy,true);
  await f.make().maintain();assert.equal(f.state.posts.length,1,'never a second stop');
 }finally{f.db.close();}
 // The long path is unchanged: with protection off, a filled buy gets nothing.
 const long=await fixture({claimNewProtection:false});try{await long.make().maintain();assert.equal(long.state.posts.length,0);}finally{long.db.close();}
});
test('a short\'s buy-stop is never sent over a long position or more shares than are short',async()=>{
 // The position flipped long: a buy-stop would ADD to it, not protect it.
 const flipped=await fixture({short:true});try{
  flipped.state.positions=[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'200'}];
  const result=await flipped.make().maintain();assert.equal(flipped.state.posts.length,0);assert.equal(result.healthy,false);
 }finally{flipped.db.close();}
 // Only one short share is free; another buy order already reserves the rest.
 const reserved=await fixture({short:true});try{
  reserved.state.orders=[{id:'other',client_order_id:'other',symbol:'AAPL',side:'buy',type:'limit',status:'new',qty:'1',filled_qty:'0',time_in_force:'day',asset_class:'us_equity',order_class:'simple',limit_price:'99.00'}];
  reserved.state.positions[0].qty_available='-1';
  await reserved.make().maintain();assert.equal(reserved.state.posts.length,0);
 }finally{reserved.db.close();}
});
test('a broker reply that flips the short stop to a sell is not trusted',async()=>{
 const f=await fixture({short:true});try{
  f.state.responseChange={side:'sell'};
  assert.equal((await f.make().maintain()).healthy,false);
  assert.equal((await f.store.list())[0].state,'UNKNOWN');assert.equal(f.state.posts.length,1);
 }finally{f.db.close();}
});
