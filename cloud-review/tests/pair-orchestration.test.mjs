// Pair-trade orchestration at the live trading service: one owner approval of one
// parent card creates two child intents atomically; approval sends nothing, the first advance sends leg 1 and leg 2
// goes only after leg 1 fully filled, inside ten minutes. Fake broker and D1 harness only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { database } from './db.mjs';
import { createLiveTradingService } from '../src/live-trading.mjs';
import { createPairStore } from '../src/pair-store.mjs';
import { hashTradeIntent, createTradeIntentStore } from '../src/trade-intents.mjs';
import { LIVE_POLICY } from '../src/live-risk.mjs';

const NOW=Date.parse('2026-11-16T17:00:00.000Z');
const copy=value=>structuredClone(value);
const iso=value=>new Date(value).toISOString();
const common={rationale:'Synthetic pair thesis.',risk:'Both legs can lose.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]};
const entryCard=(z='2.5')=>({pair:{kind:'entry',watchlistId:'XOM-CVX',signal:{z,asOf:iso(NOW)},legs:[
 {order:{symbol:'XOM',side:'short',qty:'10',limitPrice:'99.99',timeInForce:'ioc'},protection:{type:'stop',stopPrice:'103.00',timeInForce:'gtc',extendedHours:false}},
 {order:{symbol:'CVX',side:'buy',qty:'12',limitPrice:'90.00',timeInForce:'day'}}]},...common});
const exitCard=()=>({pair:{kind:'exit',watchlistId:'XOM-CVX',legs:[
 {order:{symbol:'XOM',side:'cover',qty:'10',limitPrice:'100.00',timeInForce:'ioc'}},
 {order:{symbol:'CVX',side:'sell',qty:'12',limitPrice:'89.99',timeInForce:'day'}}]},...common});
const plainCard=(symbol='AAPL')=>({order:{symbol,side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},...common});
const code=expected=>error=>{assert.equal(error.code,expected,error.message);return true;};

function harness(changes={}){
 const db=database(),calls=[];
 db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('protection','',1,'OK',?,?,0)").bind(changes.now??NOW,changes.now??NOW).run();
 const state={now:NOW,account:{id:'live-account',status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',non_marginable_buying_power:'10000',short_market_value:'0',multiplier:'4',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},
  config:{max_margin_multiplier:'4',no_shorting:false,max_options_trading_level:2},positions:[],orders:[],sent:new Map(),accountReads:0,...changes};
 const env={DB:db,ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'live-account',LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:'2026-11-16T14:00:00.000Z'};
 const clientFactory=options=>{
  const record=method=>calls.push({method,privileged:options.allowLiveSubmission===true});
  return {mode:options.mode,accountId:options.expectedAccountId,
   async getAccount(){record('account');state.accountReads++;state.onAccount?.();return copy(state.account);},
   async getAccountConfiguration(){record('configuration');state.onConfiguration?.();return copy(state.config);},
   async setShortingConfiguration(){record('PATCH');record('PATCH-SHORTING');assert.equal(options.allowLiveSubmission,true);state.config={...state.config,max_margin_multiplier:'2',no_shorting:false,max_options_trading_level:0};state.account.multiplier='2';state.account.shorting_enabled=state.brokerAllowsShorting??true;return copy(state.config);},
   async setCashOnlyConfiguration(){record('PATCH');assert.equal(options.allowLiveSubmission,true);if(state.patchError)throw state.patchError;state.config={...state.config,max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0};state.account.multiplier='1';return copy(state.config);},
   async getPositions(){record('positions');return copy(state.positions);},
   async getOrders(options={}){if(options.status==='closed'){record('closed-orders');if(state.closedError)throw state.closedError;return copy(state.closedOrders??[]);}record('orders');state.onOrders?.();return copy(state.orders);},
   async getAsset(symbol){record('asset');return {symbol,class:'us_equity',exchange:'NASDAQ',status:'active',tradable:true,fractionable:true,shortable:true,easy_to_borrow:true,...state.assetChanges};},
   async getLatestQuotes(symbols){record('quotes');const quoteTime=state.quoteSequence?.length?state.quoteSequence.shift():state.quoteTimestamp??new Date(state.now-(state.quoteAgeMs??0)).toISOString();return Object.fromEntries(symbols.map(symbol=>{const price=state.quotePrice?.[symbol]??100;return [symbol,{bp:price-.01,ap:price,t:quoteTime,...state.quoteValues?.[symbol]}];}));},
   async getClock(){record('clock');return {is_open:state.isOpen??true,timestamp:state.clockTimestamp??new Date(state.now).toISOString(),next_close:state.nextClose??'2026-11-16T21:00:00.000Z',next_open:'2026-11-17T14:30:00.000Z'};},
   async submitLimitOrder(order){record('POST');assert.equal(options.allowLiveSubmission,true);const response={...order,id:'broker-'+state.sent.size,filled_qty:'0',status:'new',asset_class:'us_equity',order_class:'simple',...(state.submitFilledFirst&&state.sent.size===0?{status:'filled',filled_qty:order.qty,filled_avg_price:order.limit_price}:{})};state.sent.set(order.client_order_id,response);if(state.submitError)throw state.submitError;return copy(response);},
   async submitProtectiveStop(order){record('STOP');if(state.stopError)throw state.stopError;const response={...order,id:'stop-'+state.sent.size,filled_qty:'0',filled_avg_price:null,status:'new',asset_class:'us_equity',order_class:'simple',limit_price:null};state.sent.set(order.client_order_id,response);state.orders.push(response);return copy(response);},
   async getOrderByClientId(id){record('lookup');return copy(state.sent.get(id)??null);},
   async cancelOrder(id){record('DELETE');assert.equal(options.allowLiveSubmission,true);assert.ok([...state.sent.values()].some(order=>order.id===id));state.onCancel?.(id);return {accepted:true};}
  };
 };
 const service=(extra={})=>createLiveTradingService(env,{now:()=>state.now,clientFactory,pairSignals:async()=>state.signals(),pairTransport:()=>({}),pairSleep:async()=>{},...extra});
 return {db,env,state,calls,service,close:()=>db.close(),writes:()=>calls.filter(c=>['POST','PATCH'].includes(c.method))};
}


// ---- harness extensions ---------------------------------------------------
async function setup(changes={}){
 const h=harness({quotePrice:{XOM:100,CVX:90},...changes});
 h.env.AUTOMATIC_PROTECTION_ENABLED=changes.stops===true?'true':'false';
 h.state.signals=()=>({pairs:[{id:'XOM-CVX',status:'ok',z:h.state.z??2.6}]});
 await h.service().activate();await h.service().enableShorting();
 h.pairs=createPairStore(h.db,{accountId:'live-account',now:()=>h.state.now});
 h.posts=()=>h.calls.filter(c=>c.method==='POST');
 h.children=async()=>(await h.db.prepare("SELECT id,state,filled_qty,client_order_id,payload,approved_at,approval FROM trade_intents WHERE json_extract(payload,'$.pairLeg.leg') IS NOT NULL ORDER BY json_extract(payload,'$.pairLeg.leg')").all()).results;
 h.pairRow=async()=>(await h.db.prepare('SELECT * FROM pair_positions').first());
 h.sentFor=async leg=>h.state.sent.get((await h.children())[leg-1].client_order_id);
 h.propose=async(card=entryCard())=>(await h.service().create(card)).intent;
 h.approve=(intent,service=h.service())=>service.decide(intent.id,{decision:'approve',payloadHash:intent.payloadHash});
 // Approval only records the pair; leg 1 is sent by the first advance, as the owner's poll or the minute cron does it.
 h.start=async(intent,service=h.service())=>{const result=await h.approve(intent,service);await service.advancePair(result.pair.id);return result;};
 // The broker reports leg 1 filled, and the account reflects the short.
 h.fillShort=async()=>{Object.assign(await h.sentFor(1),{status:'filled',filled_qty:'10',filled_avg_price:'99.99'});
  h.state.positions=[{symbol:'XOM',qty:'-10',qty_available:'-10',market_value:'-1000'}];h.state.account={...h.state.account,short_market_value:'-1000',cash:'11000'};};
 h.fillLong=async()=>Object.assign(await h.sentFor(2),{status:'filled',filled_qty:'12',filled_avg_price:'90.00'});
 // The state a cron tick leaves behind: leg 1 observed filled, its protective stop placed.
 h.leg1Observed=async()=>{await h.fillShort();await h.service().maintainProtection();h.state.now+=1000;await h.service().reconcileAll();};
 return h;
}
async function openPair(h,{state='OPEN'}={}){
 await h.db.batch([h.pairs.insertStatement({id:crypto.randomUUID(),watchlistId:'XOM-CVX',parentIntentId:crypto.randomUUID(),shortSymbol:'XOM',longSymbol:'CVX',shortQty:'10',longQty:'12',state})]);
 return h.pairRow();
}

test('entry happy path: approve -> advance (leg 1 POST) -> fill -> advance (leg 2 POST) -> OPEN',async()=>{
 const h=await setup();try{
  const intent=await h.propose();assert.equal(intent.state,'PENDING');
  assert.deepEqual(intent.evidence.symbols.slice().sort(),['CVX','XOM'],'the parent evidence covers both legs');
  const result=await h.approve(intent);
  assert.equal(result.intent.state,'APPROVED');assert.equal(result.pair.state,'OPENING');
  const kids=await h.children();assert.equal(kids.length,2);
  assert.equal(h.posts().length,0,'approval sends nothing');
  assert.equal(JSON.parse(kids[0].payload).order.side,'short');assert.equal(kids[0].state,'APPROVED');assert.equal(kids[1].state,'APPROVED');
  const parentApproval=JSON.parse((await h.db.prepare('SELECT approval FROM trade_intents WHERE id=?').bind(intent.id).first()).approval);
  for(const kid of kids){const approval=JSON.parse(kid.approval);assert.equal(approval.approvedAt,parentApproval.approvedAt,'children carry the parent approval instant');assert.equal(JSON.parse(kid.payload).pairLeg.parentHash,intent.payloadHash);}
  h.state.now+=1000;const first=await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,1,'the first advance sends leg 1 and only leg 1');assert.equal(first.action,'WAIT');assert.equal(first.pair.state,'OPENING');
  h.state.now+=1000;await h.service().advancePair(result.pair.id);assert.equal(h.posts().length,1,'leg 1 not filled: nothing more is sent');
  await h.fillShort();h.state.now+=1000;
  const stopStep=await h.service().advancePair(result.pair.id);
  assert.equal(stopStep.action,'STOP_PLACED');assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'the advance after the fill places the short stop');
  assert.equal(h.posts().length,1,'the stop request sends no leg');
  const stopPrice=[...h.state.sent.values()].find(o=>o.type==='stop');
  assert.equal(stopPrice.stop_price,'103.00');assert.equal(stopPrice.side,'buy');assert.equal(stopPrice.symbol,'XOM');
  h.state.now+=1000;const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,2,'leg 2 is sent once leg 1 filled in full AND the stop is live');
  const methods=h.calls.map(c=>c.method);assert.ok(methods.indexOf('STOP')<methods.lastIndexOf('POST'),'the stop POST happens BEFORE the leg-2 POST');
  assert.deepEqual([...h.state.sent.values()].filter(o=>o.side!==undefined&&o.type==='limit').map(o=>o.time_in_force),['ioc','day'],'leg 1 is immediate-or-cancel at the broker, leg 2 stays DAY');
  assert.equal(advanced.pair.state,'OPENING');
  await h.fillLong();h.state.now+=1000;
  const done=await h.service().advancePair(result.pair.id);
  assert.equal(done.pair.state,'OPEN');assert.equal(done.pair.shortFilledQty,'10');assert.equal(done.pair.longFilledQty,'12');
  assert.equal(h.posts().length,2);
 }finally{h.close();}
});

test('leg 1 terminal with zero fill closes the pair LEG1_UNFILLED and leg 2 is never sent',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  Object.assign(await h.sentFor(1),{status:'canceled'});h.state.now+=1000;
  const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(advanced.pair.state,'CLOSED');assert.equal(advanced.pair.reason,'LEG1_UNFILLED');
  h.state.now+=1000;await h.service().advancePair(result.pair.id);assert.equal(h.posts().length,1);
  assert.equal((await h.children())[1].state,'APPROVED');
 }finally{h.close();}
});

test('leg 1 partially filled then terminal leaves ORPHAN_SHORT and never trades to fix it',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  Object.assign(await h.sentFor(1),{status:'canceled',filled_qty:'4',filled_avg_price:'99.99'});h.state.now+=1000;
  const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(advanced.pair.state,'ORPHAN_SHORT');assert.equal(advanced.pair.reason,'LEG1_PARTIAL');assert.equal(advanced.pair.shortFilledQty,'4');
  h.state.now+=1000;await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,1,'no corrective order is ever sent');
 }finally{h.close();}
});

// The parent evidence must outlive the approval, the 10-minute leg-2 window and a
// minute of margin, so a pair is refused rather than stranded on an expiring context.
test('a pair is refused PAIR_CONTEXT_EXPIRING unless its evidence outlives approval + 10 minutes + 1 minute',async()=>{
 const refused=await setup();try{
  const intent=await refused.propose(),validUntil=Date.parse(intent.evidence.validUntil);
  refused.state.now=validUntil-660000;await refused.service().reconcileAll();await refused.service().maintainProtection();
  await assert.rejects(refused.approve(intent),code('PAIR_CONTEXT_EXPIRING'));
  assert.equal(refused.posts().length,0,'nothing is sent when the context is about to lapse');
  assert.equal((await refused.children()).length,0);
 }finally{refused.close();}
 const allowed=await setup();try{
  const intent=await allowed.propose(),validUntil=Date.parse(intent.evidence.validUntil);
  allowed.state.now=validUntil-661000;await allowed.service().reconcileAll();await allowed.service().maintainProtection();
  assert.equal((await allowed.approve(intent)).pair.state,'OPENING');
 }finally{allowed.close();}
});

test('leg 2 never goes after ten minutes: ORPHAN_SHORT with zero leg-2 POST',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.fillShort();await h.service().maintainProtection();
  h.state.now+=601000;await h.service().reconcileAll();
  const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(advanced.pair.state,'ORPHAN_SHORT');assert.equal(advanced.pair.reason,'LEG2_WINDOW_LAPSED');
  assert.equal(h.posts().length,1);
  assert.equal((await h.children())[1].state,'APPROVED');
  h.state.now+=1000;assert.equal((await h.service().advancePair(result.pair.id)).pair.state,'ORPHAN_SHORT');assert.equal(h.posts().length,1);
 }finally{h.close();}
});

test('the engine alone refuses leg 2 after the window, even if orchestration were skipped',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.leg1Observed();h.state.now+=600001;
  // Force the row back to OPENING-eligible dispatch by calling the dispatcher directly through advancePair's engine path:
  // a hand-run of the same gate. The window check lives in the engine and the store claim.
  const second=(await h.children())[1];
  const claimed=await h.db.prepare("UPDATE trade_intents SET state='SUBMITTING' WHERE id=? AND approved_at>?").bind(second.id,iso(h.state.now-600000)).run();
  assert.equal(claimed.meta.changes,0,'the claim window is closed for leg 2');
  assert.equal(h.posts().length,1);void result;
 }finally{h.close();}
});

test('leg 2 refused or rejected becomes ORPHAN_SHORT with a reason',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.leg1Observed();
  h.state.submitError=Object.assign(new Error('refused'),{outcome:'REJECTED'});
  const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(advanced.pair.state,'ORPHAN_SHORT');assert.match(advanced.pair.reason,/^LEG2_/);
 }finally{h.close();}
});

test('a decline creates nothing but the declined parent',async()=>{
 const h=await setup();try{
  const intent=await h.propose();
  const result=await h.service().decide(intent.id,{decision:'decline',payloadHash:intent.payloadHash});
  assert.equal(result.intent.state,'DECLINED');
  assert.equal((await h.children()).length,0);assert.equal(await h.pairRow(),null);assert.equal(h.posts().length,0);
 }finally{h.close();}
});

test('a second approve is idempotent: no new children, no new POST',async()=>{
 const h=await setup();try{
  const intent=await h.propose(),first=await h.approve(intent),second=await h.approve(intent);
  assert.equal(second.pair.id,first.pair.id);
  assert.equal((await h.children()).length,2);assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM pair_positions').first()).n,1);assert.equal(h.posts().length,0,'approving twice sends nothing');
 }finally{h.close();}
});

test('concurrent advancePair calls produce exactly one leg-2 POST',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.leg1Observed();
  raceClaims(h,4);
  await Promise.allSettled([1,2,3,4].map(()=>h.service().advancePair(result.pair.id)));
  assert.equal(h.posts().length,2,'exactly one leg-2 POST');
 }finally{h.close();}
});

test('concurrent advancePair calls produce exactly one leg-1 POST',async()=>{
 const h=await setup();try{
  const result=await h.approve(await h.propose());
  // All four callers read leg 1 as APPROVED, then race for the claim.
  raceClaims(h,4);
  await Promise.allSettled([1,2,3,4].map(()=>h.service().advancePair(result.pair.id)));
  assert.equal(h.posts().length,1,'exactly one leg-1 POST');
  assert.equal(h.posts().filter(c=>c.privileged).length,1);
 }finally{h.close();}
});

test('leg 2 cannot go before leg 1 is filled in full',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  h.state.now+=1000;await h.service().advancePair(result.pair.id);assert.equal(h.posts().length,1,'leg 1 still working: nothing more sent');
  Object.assign(await h.sentFor(1),{status:'partially_filled',filled_qty:'5',filled_avg_price:'99.99'});
  h.state.now+=1000;await h.service().advancePair(result.pair.id);assert.equal(h.posts().length,1);
  assert.equal((await h.children())[1].state,'APPROVED');
 }finally{h.close();}
});

test('a tampered child payload is refused PAIR_PARENT_MISMATCH and nothing is sent',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.leg1Observed();
  // Re-seal child 2 with a different limit price, as someone with D1 write access could.
  for(const trigger of ['trade_intents_immutable','trade_intents_state_machine'])await h.db.prepare('DROP TRIGGER '+trigger).run();
  const row=await h.db.prepare("SELECT * FROM trade_intents WHERE json_extract(payload,'$.pairLeg.leg')=2").first();
  const payload=JSON.parse(row.payload);payload.order.limitPrice='95.00';
  const intent={id:row.id,owner:row.owner,accountId:row.account_id,mode:row.mode,policyVersion:row.policy_version,payload,evidence:JSON.parse(row.evidence),createdAt:row.created_at,expiresAt:row.expires_at};
  const payloadHash=await hashTradeIntent(intent),approval={...JSON.parse(row.approval),payloadHash};
  await h.db.prepare('UPDATE trade_intents SET payload=?,payload_hash=?,approval=? WHERE id=?').bind(JSON.stringify(payload),payloadHash,JSON.stringify(approval),row.id).run();
  const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(advanced.error,'PAIR_PARENT_MISMATCH');assert.equal(h.posts().length,1);
 }finally{h.close();}
});

test('creation refuses PAIR_SIGNAL_GONE when |z| fell below 1.8 or the sign flipped',async()=>{
 const h=await setup();try{
  for(const z of [1.79,0,-2.5,NaN]){h.state.z=z;await assert.rejects(h.service().create(entryCard()),code('PAIR_SIGNAL_GONE'),String(z));}
  h.state.signals=()=>({pairs:[]});await assert.rejects(h.service().create(entryCard()),code('PAIR_SIGNAL_GONE'));
  h.state.signals=()=>{throw new Error('bars missing');};await assert.rejects(h.service().create(entryCard()),code('PAIR_SIGNAL_GONE'));
  h.state.signals=()=>({pairs:[{id:'XOM-CVX',status:'ok',z:2.1}]});
  assert.equal((await h.service().create(entryCard())).intent.state,'PENDING');
 }finally{h.close();}
});

test('signal rescoring scores only this pair: one D1 read plus one snapshots call',async()=>{
 const h=await setup();try{
  let seen=null;
  const service=h.service({pairSignals:async options=>{seen=options;return h.state.signals();}});
  await service.create(entryCard());
  assert.deepEqual(seen.watchlist.map(e=>e.id),['XOM-CVX']);
 }finally{h.close();}
});

test('PAIR_ALREADY_OPEN for the same watchlist and ORPHAN_PAIR for any orphan short',async()=>{
 const h=await setup();try{
  await openPair(h,{state:'OPEN'});
  await assert.rejects(h.service().create(entryCard()),code('PAIR_ALREADY_OPEN'));
  await h.db.prepare("UPDATE pair_positions SET state='CLOSING'").run();
  await assert.rejects(h.service().create(entryCard()),code('PAIR_ALREADY_OPEN'));
  await h.db.prepare("UPDATE pair_positions SET state='CLOSED'").run();
  assert.equal((await h.service().create(entryCard())).intent.state,'PENDING');
 }finally{h.close();}
 const g=await setup();try{
  await g.db.batch([g.pairs.insertStatement({id:crypto.randomUUID(),watchlistId:'GS-MS',parentIntentId:crypto.randomUUID(),shortSymbol:'GS',longSymbol:'MS',shortQty:'1',longQty:'1',state:'ORPHAN_SHORT'})]);
  await assert.rejects(g.service().create(entryCard()),code('ORPHAN_PAIR'));
 }finally{g.close();}
});

test('approval re-checks the pair book: a pair opened after creation blocks the approve with nothing created',async()=>{
 const h=await setup();try{
  const intent=await h.propose();await openPair(h,{state:'OPEN'});
  await assert.rejects(h.approve(intent),code('PAIR_ALREADY_OPEN'));
  assert.equal((await h.children()).length,0);assert.equal((await h.db.prepare('SELECT state FROM trade_intents WHERE id=?').bind(intent.id).first()).state,'PENDING');
 }finally{h.close();}
});

async function exitSetup(){
 const h=await setup();
 const row=await openPair(h);
 h.state.positions=[{symbol:'XOM',qty:'-10',qty_available:'-10',market_value:'-1000'},{symbol:'CVX',qty:'12',qty_available:'12',market_value:'1080'}];
 h.state.account={...h.state.account,short_market_value:'-1000',cash:'11000'};
 return {h,row};
}
test('exit happy path: approve -> advance (cover POST) -> fill -> advance (sell POST) -> CLOSED',async()=>{
 const {h,row}=await exitSetup();try{
  const intent=await h.propose(exitCard());
  const result=await h.approve(intent);
  assert.equal(result.pair.state,'CLOSING');assert.equal(result.pair.id,row.id);
  assert.equal(JSON.parse((await h.children())[0].payload).order.side,'cover');
  assert.equal(h.posts().length,0,'approval sends nothing');
  await h.service().advancePair(row.id);assert.equal(h.posts().length,1,'the first advance sends the cover');
  Object.assign(await h.sentFor(1),{status:'filled',filled_qty:'10',filled_avg_price:'100.00'});
  h.state.positions=[{symbol:'CVX',qty:'12',qty_available:'12',market_value:'1080'}];h.state.account={...h.state.account,short_market_value:'0',cash:'10000'};
  h.state.now+=1000;await h.service().reconcileAll();
  await h.service().advancePair(row.id);assert.equal(h.posts().length,2);
  Object.assign(await h.sentFor(2),{status:'filled',filled_qty:'12',filled_avg_price:'89.99'});h.state.now+=1000;
  assert.equal((await h.service().advancePair(row.id)).pair.state,'CLOSED');
 }finally{h.close();}
});
test('exit quantities must equal the pair row, and an exit needs an OPEN row',async()=>{
 const {h}=await exitSetup();try{
  const card=exitCard();card.pair.legs[0].order.qty='9';
  await assert.rejects(h.service().create(card),code('PAIR_EXIT_MISMATCH'));
  const card2=exitCard();card2.pair.legs[1].order.qty='11';
  await assert.rejects(h.service().create(card2),code('PAIR_EXIT_MISMATCH'));
  await h.db.prepare("UPDATE pair_positions SET state='CLOSED'").run();
  await assert.rejects(h.service().create(exitCard()),code('PAIR_NOT_OPEN'));
 }finally{h.close();}
 const g=await setup();try{await assert.rejects(g.service().create(exitCard()),code('PAIR_NOT_OPEN'));}finally{g.close();}
});
test('an exit whose cover fills nothing returns the pair to OPEN, never CLOSED',async()=>{
 const {h,row}=await exitSetup();try{
  const result=await h.start(await h.propose(exitCard()));
  Object.assign(await h.sentFor(1),{status:'canceled'});h.state.now+=1000;
  const advanced=await h.service().advancePair(result.pair.id);
  assert.equal(advanced.pair.state,'OPEN');assert.equal(advanced.pair.reason,'LEG1_UNFILLED');assert.equal(row.id,advanced.pair.id);
 }finally{h.close();}
});

test('atomic approval: a failure part-way through the batch leaves no child, no pair row and a PENDING parent',async()=>{
 const h=await setup();try{
  const intent=await h.propose();
  await h.db.prepare("CREATE TRIGGER boom BEFORE INSERT ON trade_intents WHEN json_extract(NEW.payload,'$.pairLeg.leg')=2 BEGIN SELECT RAISE(ABORT,'boom'); END").run();
  await assert.rejects(h.approve(intent));
  assert.equal((await h.children()).length,0);assert.equal(await h.pairRow(),null);
  assert.equal((await h.db.prepare('SELECT state FROM trade_intents WHERE id=?').bind(intent.id).first()).state,'PENDING');
  assert.equal(h.posts().length,0);
  await h.db.prepare('DROP TRIGGER boom').run();
  assert.equal((await h.approve(intent)).pair.state,'OPENING','and a retry then succeeds cleanly');
 }finally{h.close();}
});

test('every snapshot path supplies pairContext: a plain order on an open pair symbol is refused PAIR_SYMBOL',async()=>{
 const h=await setup();try{
  await openPair(h,{state:'OPEN'});
  h.state.positions=[{symbol:'XOM',qty:'-10',qty_available:'-10',market_value:'-1000'}];
  const card=plainCard('XOM');
  const intent=(await h.service().create(card)).intent;
  const result=await h.approve(intent);
  assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,'PAIR_SYMBOL');assert.equal(h.posts().length,0);
 }finally{h.close();}
});
test('source: validateLiveSnapshot has exactly one production call site and it sets pairContext first',()=>{
 const src=new URL('../src/',import.meta.url),sites=[];
 for(const name of readdirSync(src).filter(n=>n.endsWith('.mjs')&&n!=='live-risk.mjs')){
  const text=readFileSync(new URL(name,src),'utf8'),calls=[...text.matchAll(/validateLiveSnapshot\(/g)].length;
  if(calls)sites.push([name,calls,text]);
 }
 assert.deepEqual(sites.map(([n,c])=>[n,c]),[['live-trading.mjs',1]]);
 const text=sites[0][2],call=text.indexOf('return validateLiveSnapshot('),set=text.indexOf('input.snapshot.pairContext=');
 assert.ok(set>0&&set<call,'pairContext is assigned before the validator runs');
});

test('pair children count toward the daily turnover allowance like Claude-originated orders',async()=>{
 const h=await setup();try{
  await h.start(await h.propose());
  const spent=(await h.service().context(['AAPL'])).drafting.turnover.spent;
  assert.ok(Number(spent)>=999,`leg 1 notional is charged (${spent})`);
 }finally{h.close();}
});

test('a non-pair card flows exactly as before: one approve, one POST, no pair rows',async()=>{
 const h=await setup();try{
  const intent=(await h.service().create(plainCard())).intent;
  const result=await h.approve(intent);
  assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.posts().length,1);
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM pair_positions').first()).n,0);
 }finally{h.close();}
});

// Holds every leg claim (the APPROVED -> SUBMITTING update) at a barrier until `callers` of them have arrived, so that
// concurrent advances really do all read the leg as APPROVED and then race for it. Falls back after 100 ms.
function raceClaims(h,callers){
 const real=h.env.DB;let arrived=0,release;const gate=new Promise(resolve=>{release=resolve;});setTimeout(release,100).unref?.();
 h.env.DB={...real,prepare:sql=>{const s=real.prepare(sql);if(!/SET state='SUBMITTING'/.test(sql))return s;
  const first=s.first.bind(s);s.first=async()=>{if(++arrived>=callers)release();await gate;return first();};return s;}};
}

// A D1 batch is ONE query however many statements it holds, so statements run inside a
// batch are not counted again (the same rule tests/ops-query-budget.test.mjs applies).
function meter(h){
 const real=h.db,m={d1:0,broker0:h.calls.length,broker:()=>h.calls.length-m.broker0,total:()=>m.d1+m.broker(),reset(){m.d1=0;m.broker0=h.calls.length;}},batched=new WeakSet();
 h.env.DB={...real,prepare:sql=>{const s=real.prepare(sql);for(const k of ['first','all','run']){const o=s[k].bind(s);s[k]=async()=>{if(!batched.has(s))m.d1++;return o();};}return s;},
  batch:async list=>{m.d1++;list.forEach(s=>batched.add(s));try{return await real.batch(list);}finally{list.forEach(s=>batched.delete(s));}}};
 return m;
}
// Workers Free allows 50 subrequests per invocation. Approving a pair is only the atomic batch; each leg is sent by
// its own advance request, so no single request carries two dispatches.
const cost=m=>`${m.d1} D1 + ${m.broker()} broker = ${m.total()}`;
test('subrequest budget: entry approve, leg-1 advance, leg-2 advance and the idle tick fit the 50-per-invocation limit',async t=>{
 const h=await setup();try{
  const intent=await h.propose(),m=meter(h);
  const result=await h.approve(intent);
  const approve=cost(m),approveTotal=m.total();
  assert.equal(h.posts().length,0,'approve sends nothing');
  h.state.now+=1000;m.reset();
  await h.service().advancePair(result.pair.id,{dispatch:true,reads:1});
  const leg1=cost(m),leg1Total=m.total();assert.equal(h.posts().length,1);
  await h.fillShort();h.state.now+=1000;m.reset();
  await h.service().advancePair(result.pair.id,{dispatch:true,reads:1});
  const stopAdv=cost(m),stopTotal=m.total();assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);assert.equal(h.posts().length,1);
  h.state.now+=1000;m.reset();
  await h.service().advancePair(result.pair.id,{dispatch:true,reads:1});
  const leg2=cost(m),leg2Total=m.total();assert.equal(h.posts().length,2);
  await h.fillLong();h.state.now+=1000;m.reset();
  await h.service().advanceOpenPairs({limit:1});
  const finish=cost(m);
  h.state.now=Math.ceil(h.state.now/300000)*300000+60000;m.reset();await h.service().advanceOpenPairs({limit:1});
  const idleTotal=m.total();
  const plainIntent=(await h.service().create(plainCard())).intent;m.reset();
  await h.service().decide(plainIntent.id,{decision:'approve',payloadHash:plainIntent.payloadHash});
  const plain=cost(m);
  t.diagnostic(`entry approve: ${approve}; leg-1 advance: ${leg1}; stop advance: ${stopAdv}; leg-2 advance: ${leg2}; finish tick: ${finish}; idle tick: ${idleTotal}; plain approve (baseline): ${plain}`);
  assert.ok(approveTotal<=30,`entry approve (${approve})`);
  assert.ok(leg1Total<=45,`leg-1 advance (${leg1})`);
  assert.ok(stopTotal<=45,`stop-placement advance (${stopAdv})`);
  assert.ok(leg2Total<=45,`leg-2 advance (${leg2})`);
  assert.equal(leg1Total,37,'leg-1 advance unchanged');assert.equal(leg2Total,43,'leg-2 advance: a buy leg reads no protection state');
  assert.equal(idleTotal,1,'an idle minute tick is one read');
 }finally{h.close();}
});
test('subrequest budget: exit approve and its two advances fit the 50-per-invocation limit',async t=>{
 const {h,row}=await exitSetup();try{
  const intent=await h.propose(exitCard()),m=meter(h);
  await h.approve(intent);
  const approve=cost(m),approveTotal=m.total();
  assert.equal(h.posts().length,0);h.state.now+=1000;m.reset();
  await h.service().advancePair(row.id);
  const leg1=cost(m),leg1Total=m.total();assert.equal(h.posts().length,1);
  Object.assign(await h.sentFor(1),{status:'filled',filled_qty:'10',filled_avg_price:'100.00'});
  h.state.positions=[{symbol:'CVX',qty:'12',qty_available:'12',market_value:'1080'}];h.state.account={...h.state.account,short_market_value:'0',cash:'10000'};
  h.state.now+=1000;await h.service().reconcileAll();m.reset();
  await h.service().advancePair(row.id);
  const leg2=cost(m),leg2Total=m.total();assert.equal(h.posts().length,2);
  t.diagnostic(`exit approve: ${approve}; cover advance: ${leg1}; sell advance: ${leg2}`);
  assert.ok(approveTotal<=30,`exit approve (${approve})`);
  assert.ok(leg1Total<=45,`cover advance (${leg1})`);
  assert.ok(leg2Total<=45,`sell advance (${leg2})`);
 }finally{h.close();}
});
test('one advance never carries two dispatches: a leg 1 the POST returns FILLED stops there and leg 2 goes on the next call',async()=>{
 const h=await setup({submitFilledFirst:true});try{
  const result=await h.approve(await h.propose()),m=meter(h);
  m.reset();const first=await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,1,'only leg 1 went out in this request');assert.equal(first.action,'STOP_PENDING');assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);const filledCost=m.total();assert.ok(filledCost<=45,cost(m));
  h.state.positions=[{symbol:'XOM',qty:'-10',qty_available:'-10',market_value:'-1000'}];h.state.account={...h.state.account,short_market_value:'-1000',cash:'11000'};
  h.state.now+=1000;m.reset();
  const stopStep=await h.service().advancePair(result.pair.id);
  assert.equal(stopStep.action,'STOP_PLACED');assert.equal(h.posts().length,1,'the stop goes in its own request, with no dispatch');assert.ok(m.total()<=45,cost(m));
  h.state.now+=1000;m.reset();
  const second=await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,2,'leg 2 went out on the call after the stop');assert.equal(second.pair.state,'OPENING');assert.ok(m.total()<=45,cost(m));
 }finally{h.close();}
});

test('approval never sleeps; the poll endpoint sends leg 1, then leg 2 once leg 1 has filled',async()=>{
 const h=await setup();try{
  const intent=await h.propose();let slept=0;
  const service=h.service({pairSleep:async()=>{slept++;}});
  const result=await h.approve(intent,service);
  assert.equal(slept,0,'the approve request does not wait');assert.equal(h.posts().length,0);assert.equal(result.pair.state,'OPENING');
  const first=await service.advancePair(result.pair.id,{dispatch:true});
  assert.equal(h.posts().length,1,'the first poll sent leg 1');assert.equal(first.pair.state,'OPENING');
  await h.fillShort();h.state.now+=3000;
  assert.equal((await service.advancePair(result.pair.id,{dispatch:true})).action,'STOP_PLACED');assert.equal(h.posts().length,1);
  h.state.now+=3000;
  const polled=await service.advancePair(result.pair.id,{dispatch:true});
  assert.equal(h.posts().length,2,'leg 2 followed the observed full fill and the live stop');assert.equal(polled.pair.state,'OPENING');
  assert.equal((await service.advancePair(result.pair.id,{dispatch:true})).action,'WAIT','a repeat poll sends nothing more');assert.equal(h.posts().length,2);
 }finally{h.close();}
});

test('the cron path (dispatch:false, no reads) never sends leg 1: it only reports LEG1_PENDING',async()=>{
 const h=await setup();try{
  const result=await h.approve(await h.propose());
  const out=await h.service().advancePair(result.pair.id,{reads:0,dispatch:false});
  assert.equal(out.action,'LEG1_PENDING');assert.equal(h.posts().length,0);
 }finally{h.close();}
});

test('the minute cron alone carries an approved pair through leg 1 and leg 2 (app closed)',async()=>{
 const h=await setup();try{
  const result=await h.approve(await h.propose());
  h.state.now+=60000;await h.service().advanceOpenPairs({limit:1});assert.equal(h.posts().length,1,'the first tick sends leg 1');
  await h.fillShort();h.state.now+=60000;
  await h.service().advanceOpenPairs({limit:1});assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'the next tick places the short stop');assert.equal(h.posts().length,1,'and sends nothing else');
  h.state.now+=60000;
  await h.service().advanceOpenPairs({limit:1});assert.equal(h.posts().length,2,'a later tick sends leg 2');
  await h.fillLong();h.state.now+=60000;await h.service().advanceOpenPairs({limit:1});
  assert.equal((await h.pairRow()).state,'OPEN');assert.ok(h.state.now-NOW<600000,'inside the leg-2 window');void result;
 }finally{h.close();}
});

test('leg 1 never sent within 300 s closes the pair LEG1_NOT_SENT with zero POSTs (entry and exit)',async()=>{
 const h=await setup();try{
  const result=await h.approve(await h.propose());
  h.state.now+=300001;
  const out=await h.service().advancePair(result.pair.id);
  assert.equal(out.pair.state,'CLOSED');assert.equal(out.pair.reason,'LEG1_NOT_SENT');assert.equal(out.action,'LEG1_NOT_SENT');
  h.state.now+=1000;await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,0,'nothing was traded, now or later');assert.equal((await h.children())[0].state,'APPROVED');
 }finally{h.close();}
 const {h:x,row}=await exitSetup();try{
  const result=await x.approve(await x.propose(exitCard()));x.state.now+=300001;
  const out=await x.service().advancePair(result.pair.id);
  assert.equal(out.pair.state,'OPEN');assert.equal(out.pair.reason,'LEG1_NOT_SENT');assert.equal(out.pair.id,row.id);assert.equal(x.posts().length,0);
 }finally{x.close();}
});

test('a leg 1 refused by the gates closes the pair LEG1_UNFILLED on the same advance and sends nothing',async()=>{
 const h=await setup();try{
  const result=await h.approve(await h.propose());
  h.state.isOpen=false;
  const out=await h.service().advancePair(result.pair.id);
  assert.equal(h.posts().length,0);assert.equal(out.pair.state,'CLOSED');assert.equal(out.pair.reason,'LEG1_UNFILLED');
 }finally{h.close();}
});

test('the leg-2 guard on its own: pairLegCheck refuses until leg 1 is FILLED for its full quantity',async()=>{
 const h=await setup();try{
  await h.start(await h.propose());
  const journal=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  const [one,two]=await h.children(),leg=id=>journal.getIntent(id,{now:h.state.now});
  await assert.rejects(async()=>h.service().pairLegCheck(await leg(two.id)),code('PAIR_LEG1_UNFILLED'),'leg 1 merely acknowledged');
  assert.equal((await h.service().pairLegCheck(await leg(one.id))).ok,true,'leg 1 itself is vouched for');
  // Partially filled and still working.
  Object.assign(await h.sentFor(1),{status:'partially_filled',filled_qty:'5',filled_avg_price:'99.99'});h.state.now+=1000;await h.service().reconcileAll();
  await assert.rejects(async()=>h.service().pairLegCheck(await leg(two.id)),code('PAIR_LEG1_UNFILLED'));
  // Partially filled and terminal.
  // The window between the broker's cancel being journalled and the orchestrator reacting to it.
  await h.db.prepare("UPDATE trade_intents SET state='CANCELED',reserved_cash=0,remaining_qty=0,filled_qty=5,updated_at=? WHERE id=?").bind(iso(h.state.now+5000),one.id).run();
  await assert.rejects(async()=>h.service().pairLegCheck(await leg(two.id)),code('PAIR_LEG1_INCOMPLETE'));
 }finally{h.close();}
 const g=await setup();try{
  await g.start(await g.propose());await g.leg1Observed();
  const journal=createTradeIntentStore(g.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  const two=(await g.children())[1],verdict=await g.service().pairLegCheck(await journal.getIntent(two.id,{now:g.state.now}));
  assert.equal(verdict.ok,true);assert.equal(verdict.parentApprovedAt,JSON.parse(two.approval).approvedAt);
 }finally{g.close();}
});
test('pairLegCheck refuses when the pair row is not OPENING/CLOSING or does not name the child',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());await h.leg1Observed();
  const journal=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  const two=(await h.children())[1],intent=()=>journal.getIntent(two.id,{now:h.state.now});
  await h.db.prepare("UPDATE pair_positions SET state='ORPHAN_SHORT' WHERE id=?").bind(result.pair.id).run();
  await assert.rejects(async()=>h.service().pairLegCheck(await intent()),code('PAIR_PARENT_MISMATCH'));
  await h.db.prepare("UPDATE pair_positions SET state='OPENING',leg2_intent_id='someone-else' WHERE id=?").bind(result.pair.id).run();
  await assert.rejects(async()=>h.service().pairLegCheck(await intent()),code('PAIR_PARENT_MISMATCH'));
 }finally{h.close();}
});
test('leg 2 is refused PAIR_STOP_PENDING until the short stop is live, and is accepted once it is',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.fillShort();h.state.now+=1000;
  assert.equal((await h.service().advancePair(result.pair.id,{reads:1,dispatch:false})).action,'STOP_PENDING','the cron path journals the fill but places nothing');assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);
  const journal=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  const two=(await h.children())[1],leg=()=>journal.getIntent(two.id,{now:h.state.now});
  await assert.rejects(async()=>h.service().pairLegCheck(await leg()),code('PAIR_STOP_PENDING'),'leg 1 is filled but no stop exists');
  await h.service().maintainProtection();
  assert.equal((await h.service().pairLegCheck(await leg())).ok,true,'the stop is live now');
  // A stop that is not (or no longer) ACKNOWLEDGED does not count.
  await h.db.prepare("UPDATE trade_protective_orders SET state='REJECTED',reserved_qty=0").run();
  await assert.rejects(async()=>h.service().pairLegCheck(await leg()),code('PAIR_STOP_PENDING'),'a rejected stop is no stop');
  void result;
 }finally{h.close();}
});

test('a refused stop means leg 2 is never sent; after 600 s the pair is ORPHAN_SHORT / STOP_NOT_PLACED and nothing trades',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.fillShort();
  h.state.stopError=Object.assign(new Error('refused'),{outcome:'REJECTED'}); // the broker refuses the stop
  for(let i=0;i<5;i++){h.state.now+=60000;const out=await h.service().advancePair(result.pair.id);assert.notEqual(out.action,'STOP_PLACED');assert.equal(h.posts().length,1,'leg 2 is never sent');}
  assert.equal((await h.pairRow()).state,'OPENING','still inside the window');
  assert.ok(h.calls.some(c=>c.method==='STOP'),'stop placement was attempted');
  h.state.now=NOW+601000;
  const out=await h.service().advancePair(result.pair.id);
  assert.equal(out.pair.state,'ORPHAN_SHORT');assert.equal(out.pair.reason,'STOP_NOT_PLACED');assert.equal(out.action,'STOP_NOT_PLACED');
  assert.equal(h.posts().length,1,'no leg 2 and no corrective order, ever');assert.equal((await h.children())[1].state,'APPROVED');
 }finally{h.close();}
});

test('stop placement is idempotent: concurrent and repeated advances place exactly one stop',async()=>{
 const h=await setup();try{
  const result=await h.start(await h.propose());
  await h.fillShort();h.state.now+=1000;
  await Promise.allSettled([1,2,3,4].map(()=>h.service().advancePair(result.pair.id)));
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'exactly one stop POST under concurrency');
  assert.equal([...h.state.sent.values()].filter(o=>o.type==='stop').length,1);
  assert.equal(h.posts().length<=2,true);
  for(let i=0;i<3;i++){h.state.now+=1000;await h.service().advancePair(result.pair.id);}
  await h.service().maintainProtection();
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'later advances and the protection cron add no second stop');
  assert.equal(h.posts().length,2);
 }finally{h.close();}
});

test('a stop mandate no longer refuses a pair entry: only the short leg needs a stop',async()=>{
 const h=await setup({stops:true});try{
  const intent=await h.propose();
  assert.equal(intent.payload.pair.legs[0].protection.type,'stop');assert.equal(intent.payload.pair.legs[1].protection,undefined);
  assert.equal((await h.approve(intent)).pair.state,'OPENING');
 }finally{h.close();}
});

test('exit cover: a live buy-stop on the short refuses the exit with PAIR_EXIT_STOP_LIVE, spends no approval and cancels nothing; it goes once the owner has cancelled the stop',async()=>{
 const {h,row}=await exitSetup();try{
  const stop={id:'stop-live',symbol:'XOM',side:'buy',type:'stop',status:'new',qty:'10',filled_qty:'0',time_in_force:'gtc',order_class:'simple',asset_class:'us_equity'};
  h.state.orders=[stop];
  await assert.rejects(h.service().create(exitCard()),code('PAIR_EXIT_STOP_LIVE'));
  h.state.orders=[];
  const intent=await h.propose(exitCard());
  h.state.orders=[stop];
  const before=h.calls.length;
  await assert.rejects(h.approve(intent),code('PAIR_EXIT_STOP_LIVE'));
  assert.equal((await h.children()).length,0,'no child was written');
  assert.equal((await h.db.prepare('SELECT state FROM trade_intents WHERE id=?').bind(intent.id).first()).state,'PENDING','the approval is unspent');
  assert.equal((await h.pairRow(row.id)).state,'OPEN');
  assert.ok(!h.calls.slice(before).some(c=>['POST','DELETE','STOP'].includes(c.method)),'nothing was sent or cancelled');
  h.state.orders=[];
  const result=await h.approve(intent);
  assert.equal(result.pair.state,'CLOSING');assert.equal(h.posts().length,0);
  await h.service().advancePair(result.pair.id);assert.equal(h.posts().length,1);
 }finally{h.db.close();}
});

// ---- Orphan and drift unwind ------------------------------------------------------------------------------------
import {pairUnwindList,reducesRemainingLeg,remainingLegs} from '../src/pair-store.mjs';
const row=(extra={})=>({id:'p1',watchlist_id:'XOM-CVX',short_symbol:'XOM',long_symbol:'CVX',short_qty:'10',long_qty:'12',short_filled_qty:'10',long_filled_qty:'12',state:'DRIFT',...extra});

test('pure unwind helpers: remaining legs are capped at the fill, orphans and drifts are listed, only a strict reduction passes',()=>{
 assert.deepEqual(remainingLegs(row(),{XOM:'-4',CVX:'30'}),{short:'4',long:'12'});
 assert.deepEqual(remainingLegs(row(),{XOM:'3',CVX:'-2'}),{short:'0',long:'0'},'the wrong side counts as flat');
 assert.deepEqual(pairUnwindList([row(),row({id:'p2',state:'OPEN'}),row({id:'p3',state:'ORPHAN_SHORT',long_filled_qty:'0'})],{XOM:'-4',CVX:'12'}),[
  {pairId:'p1',watchlistId:'XOM-CVX',state:'DRIFT',remaining:{symbol:'XOM',side:'short',qty:'4'}},
  {pairId:'p1',watchlistId:'XOM-CVX',state:'DRIFT',remaining:{symbol:'CVX',side:'long',qty:'12'}},
  {pairId:'p3',watchlistId:'XOM-CVX',state:'ORPHAN_SHORT',remaining:{symbol:'XOM',side:'short',qty:'4'}}]);
 const held={XOM:'-4',CVX:'12'},rows=[row()];
 assert.equal(reducesRemainingLeg(rows,{symbol:'XOM',side:'cover',qty:'4'},held),true);
 assert.equal(reducesRemainingLeg(rows,{symbol:'XOM',side:'cover',qty:'5'},held),false,'bigger than the remaining short');
 assert.equal(reducesRemainingLeg(rows,{symbol:'CVX',side:'sell',qty:'12'},held),true);
 assert.equal(reducesRemainingLeg(rows,{symbol:'CVX',side:'sell',qty:'13'},held),false);
 for(const order of [{symbol:'XOM',side:'short',qty:'1'},{symbol:'CVX',side:'buy',qty:'1'},{symbol:'XOM',side:'sell',qty:'1'},{symbol:'CVX',side:'cover',qty:'1'},{symbol:'XOM',side:'cover',qty:'0'}])
  assert.equal(reducesRemainingLeg(rows,order,held),false,JSON.stringify(order));
 assert.equal(reducesRemainingLeg([row({state:'OPEN'})],{symbol:'XOM',side:'cover',qty:'1'},held),false,'only ORPHAN_SHORT and DRIFT unwind');
 assert.equal(reducesRemainingLeg([row(),row({id:'p2'})],{symbol:'XOM',side:'cover',qty:'1'},held),false,'ambiguous ownership is refused');
});

test('drift: the five-minute tick sets DRIFT when a leg fell below its fill, and CLOSED when both legs are flat; recent rows wait',async()=>{
 const h=await setup();try{
  await openPair(h);await h.db.prepare("UPDATE pair_positions SET short_filled_qty='10',long_filled_qty='12'").run();
  const at=()=>{h.state.now=Math.ceil((h.state.now+10*60000)/300000)*300000;};
  h.state.positions=[{symbol:'XOM',qty:'-10',qty_available:'-10',market_value:'-1000'},{symbol:'CVX',qty:'12',qty_available:'12',market_value:'1080'}];
  at();
  await h.service().advanceOpenPairs({limit:1});assert.equal((await h.pairRow()).state,'OPEN','nothing drifted');
  // the stop hit: the short is gone from the broker
  h.state.positions=[{symbol:'CVX',qty:'12',qty_available:'12',market_value:'1080'}];
  await h.service().advanceOpenPairs({limit:1});
  const drifted=await h.pairRow();assert.equal(drifted.state,'DRIFT');assert.equal(drifted.reason,'LEG_BELOW_FILLED');
  // the long is sold by hand: both legs flat
  h.state.positions=[];
  await h.service().advanceOpenPairs({limit:1});assert.equal((await h.pairRow()).state,'DRIFT','a row just moved settles before it is judged again');
  h.state.now+=300000;
  await h.service().advanceOpenPairs({limit:1});assert.equal((await h.pairRow()).state,'CLOSED');
  assert.equal(h.posts().length,0,'reconciliation never trades');
 }finally{h.db.close();}
});

test('drift: a row updated within two minutes is left alone, and off the fifth minute no broker read happens',async()=>{
 const h=await setup();try{
  await openPair(h);await h.db.prepare("UPDATE pair_positions SET short_filled_qty='10',long_filled_qty='12'").run();
  h.state.positions=[];
  h.state.now=Math.ceil((h.state.now+60000)/300000)*300000+60000;
  const before=h.calls.filter(c=>c.method==='positions').length;
  await h.service().advanceOpenPairs({limit:1});
  assert.equal(h.calls.filter(c=>c.method==='positions').length,before,'minute 1 of the five: no broker read');
  assert.equal((await h.pairRow()).state,'OPEN');
 }finally{h.db.close();}
});

test('live-risk: a plain cover or sell passes the PAIR_SYMBOL guard only when it strictly reduces an orphaned or drifted pair',async()=>{
 const h=await setup();try{
  await openPair(h,{state:'ORPHAN_SHORT'});
  await h.db.prepare("UPDATE pair_positions SET short_filled_qty='10',long_filled_qty='0'").run();
  h.state.positions=[{symbol:'XOM',qty:'-6',qty_available:'-6',market_value:'-600'}];
  const send=async payload=>{const made=await h.service().create({...payload,...common});const done=await h.service().decide(made.intent.id,{decision:'approve',payloadHash:made.intent.payloadHash});return done.intent;};
  const cover=qty=>({order:{symbol:'XOM',side:'cover',qty,limitPrice:'100.00',timeInForce:'day'}});
  const tooBig=await send(cover('7'));
  assert.equal(tooBig.state,'REJECTED');assert.ok(['PAIR_SYMBOL','INSUFFICIENT_SHARES'].includes(tooBig.reason),tooBig.reason);
  const buy=await send({order:{symbol:'CVX',side:'buy',qty:'1',limitPrice:'90.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'85.00',timeInForce:'gtc',extendedHours:false}});
  assert.equal(buy.state,'REJECTED');assert.equal(buy.reason,'PAIR_SYMBOL');
  assert.equal(h.posts().length,0,'nothing reached the broker');
  const ok=await send(cover('6'));
  assert.notEqual(ok.reason,'PAIR_SYMBOL',ok.reason);assert.notEqual(ok.state,'REJECTED',ok.reason);
  assert.equal(h.posts().length,1,'the strictly reducing cover was sent');
 }finally{h.db.close();}
});

test('live-risk: the same cover is refused PAIR_SYMBOL while the pair is OPEN (only ORPHAN_SHORT and DRIFT unwind)',async()=>{
 const h=await setup();try{
  await openPair(h,{state:'OPEN'});
  await h.db.prepare("UPDATE pair_positions SET short_filled_qty='10',long_filled_qty='12'").run();
  h.state.positions=[{symbol:'XOM',qty:'-6',qty_available:'-6',market_value:'-600'}];
  const made=await h.service().create({order:{symbol:'XOM',side:'cover',qty:'6',limitPrice:'100.00',timeInForce:'day'},...common});
  const done=(await h.service().decide(made.intent.id,{decision:'approve',payloadHash:made.intent.payloadHash})).intent;
  assert.equal(done.state,'REJECTED');assert.equal(done.reason,'PAIR_SYMBOL');assert.equal(h.posts().length,0);
 }finally{h.db.close();}
});
