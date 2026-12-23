import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createLiveTradingService } from '../src/live-trading.mjs';
import { createTradeIntentStore, hashTradeIntent, hashTradeProposalPayload, tradeClientOrderIdFor, tradeOrderAmounts } from '../src/trade-intents.mjs';
import { LIVE_POLICY,CASH_ONLY_ACTIVATION_VERSION } from '../src/live-risk.mjs';
import {effectiveLivePolicy} from '../src/transition-policy.mjs';
import { AlpacaError } from '../src/alpaca.mjs';

const NOW=Date.parse('2026-11-16T17:00:00.000Z');
const copy=value=>structuredClone(value);
const payload=()=>({order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},
 rationale:'Synthetic reviewed test.',risk:'No performance guarantee.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]});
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
   async submitLimitOrder(order){record('POST');assert.equal(options.allowLiveSubmission,true);const response={...order,id:'broker-'+state.sent.size,filled_qty:'0',status:'new',asset_class:'us_equity',order_class:'simple'};state.sent.set(order.client_order_id,response);if(state.submitError)throw state.submitError;return copy(response);},
   async submitProtectiveStop(order){record('STOP');const response={...order,id:'stop-'+state.sent.size,filled_qty:'0',filled_avg_price:null,status:'new',asset_class:'us_equity',order_class:'simple',limit_price:null};state.sent.set(order.client_order_id,response);state.orders.push(response);return copy(response);},
   async getOrderByClientId(id){record('lookup');return copy(state.sent.get(id)??null);},
   async cancelOrder(id){record('DELETE');assert.equal(options.allowLiveSubmission,true);assert.ok([...state.sent.values()].some(order=>order.id===id));state.onCancel?.(id);return {accepted:true};}
  };
 };
 const service=()=>createLiveTradingService(env,{now:()=>state.now,clientFactory});
 return {db,env,state,calls,service,close:()=>db.close(),writes:()=>calls.filter(c=>['POST','PATCH'].includes(c.method))};
}

// The turnover allowance paces Claude's orders only, so a test that exercises
// it must mark its intents as Claude-drafted the way the MCP path does.
async function markClaude(h,intent){
 await h.db.prepare("INSERT OR IGNORE INTO claude_trade_receipts(owner,account_id,mode,request_key,payload_hash,intent_id) VALUES('owner','live-account','live',?,?,?)")
  .bind('req-'+intent.id.slice(0,20),intent.payloadHash,intent.id).run();
 return intent;
}
const TRANSITION_START=Date.parse('2026-11-18T14:45:00.000Z'),TRANSITION_END=Date.parse('2026-11-18T17:00:00.000Z');
function installTransition(h){h.env.LIVE_TRANSITION_CONFIG=JSON.stringify({id:'transition-20261118-noon-v1',accountId:'live-account',activatedAt:'2026-11-18T14:45:00.000Z',startsAt:'2026-11-18T14:45:00.000Z',expiresAt:'2026-11-18T17:00:00.000Z',inventoryHash:'a'.repeat(64),snapshotAt:'2026-11-18T14:44:59.000Z',inventory:[{symbol:'ARCC',maxQty:'20'}]});}
async function transitionHarness(at=TRANSITION_START){const h=harness({now:at,nextClose:'2026-11-18T21:00:00.000Z'});await h.service().activate();installTransition(h);return h;}
test('operator transition reuses base activation and binds status, contexts and cards to selected limits',async()=>{
 const h=await transitionHarness();try{
  h.state.positions=[{symbol:'ARCC',qty:'20',qty_available:'20',market_value:'2000'}];
  const status=await h.service().status(),policy=effectiveLivePolicy(h.env,h.state.now);assert.equal(status.enabled,true);assert.equal(status.requiresCashOnlyActivation,false);assert.equal(status.policyVersion,policy.version);
  assert.equal(status.limits.namePercent,10);assert.equal(status.limits.dailyTurnoverPercent,120);assert.equal(status.limits.slicePercent,10);assert.equal(status.limits.minIntervalMinutes,0);
  assert.deepEqual(status.transition,{id:'transition-20261118-noon-v1',active:true,activatedAt:'2026-11-18T14:45:00.000Z',expiresAt:'2026-11-18T17:00:00.000Z',inventoryHash:'a'.repeat(64)});
  assert.doesNotMatch(JSON.stringify(status),/live-account|maxQty|"inventory"/);
  const context=await h.service().context(['AAPL','ARCC']);assert.equal(context.limits.dailyTurnoverPercent,120);assert.equal(context.drafting.turnover.released,'12000.00');assert.equal(context.drafting.turnover.sliceMaximum,'1000.00');
  assert.equal(context.drafting.symbols[0].buyMaximumNotional,'1000.00');assert.equal(context.drafting.symbols[0].sellAvailableQty,'0');assert.deepEqual(context.drafting.symbols[0].sellBlockers,['TRANSITION_INVENTORY']);
  assert.ok(context.drafting.symbols[1].blockers.includes('TRANSITION_ORIGINAL_BUY'));assert.equal(context.drafting.symbols[1].sellAvailableQty,'20');
  const data=payload();data.order.qty='9';const saved=await h.service().create(data);assert.equal(saved.intent.policyVersion,policy.version);
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
  assert.equal((await h.db.prepare('SELECT policy_version FROM live_trading_activation').first()).policy_version,CASH_ONLY_ACTIVATION_VERSION);
 }finally{h.close();}
});
test('old base pending cards cannot inherit transition allowances',async()=>{
 const h=harness({now:TRANSITION_START,nextClose:'2026-11-18T21:00:00.000Z'});try{
  await h.service().activate();const saved=await h.service().create(payload());installTransition(h);
  await assert.rejects(h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash}));assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('exact noon rejects cached transition approval and restores base limits without reactivation',async()=>{
 const h=await transitionHarness(TRANSITION_END-1000);try{
  const saved=await h.service().create(payload());h.state.now=TRANSITION_END;await h.service().reconcileAll();
  await assert.rejects(h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash}));const status=await h.service().status();
  assert.equal(status.policyVersion,LIVE_POLICY.version);assert.equal(status.enabled,true);assert.equal(status.requiresCashOnlyActivation,false);assert.equal(status.transition,undefined);assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('policy crossing noon during broker reads rejects dispatch before any POST',async()=>{
 const h=await transitionHarness(TRANSITION_END-1000);try{
  const saved=await h.service().create(payload());let reads=0;h.state.onOrders=()=>{if(++reads===2)h.state.now=TRANSITION_END;};
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,'POLICY_CHANGED');assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('context crossing transition boundary fails instead of mixing selected policy versions',async()=>{
 const h=await transitionHarness(TRANSITION_END-1);try{
  h.state.onOrders=()=>{h.state.now=TRANSITION_END;};await assert.rejects(h.service().context(['AAPL']),error=>error.code==='POLICY_CHANGED');assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('turnover spent during transition carries into base daily pacing after noon',async()=>{
 const h=await transitionHarness();try{
  const data=payload();data.order.qty='10';const saved=await h.service().create(data);await markClaude(h,saved.intent);const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(result.intent.state,'ACKNOWLEDGED');
  const order=[...h.state.sent.values()][0];Object.assign(order,{status:'canceled'});h.state.now=TRANSITION_END;await h.service().reconcileAll();await h.service().maintainProtection();
  const context=await h.service().context(['MSFT']);assert.equal(context.limits.dailyTurnoverPercent,150);assert.equal(context.drafting.turnover.spent,'1000.00');assert.equal(context.drafting.turnover.remaining,'14000.00');assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 }finally{h.close();}
});
test('draft transition inventory checks preserve nine-decimal broker quantities',async()=>{
 const h=await transitionHarness();try{
  const c=JSON.parse(h.env.LIVE_TRANSITION_CONFIG);c.inventory=[{symbol:'ARCC',maxQty:'200000000.000000001'}];h.env.LIVE_TRANSITION_CONFIG=JSON.stringify(c);h.state.positions=[{symbol:'ARCC',qty:'200000000.000000002',qty_available:'1',market_value:'100'}];
  const context=await h.service().context(['ARCC']);assert.equal(context.drafting.symbols[0].sellAvailableQty,'0');assert.deepEqual(context.drafting.symbols[0].sellBlockers,['TRANSITION_INVENTORY']);
 }finally{h.close();}
});
test('journal work crossing exact noon cannot dispatch a previously validated transition order',async()=>{
 const h=await transitionHarness(TRANSITION_END-1);try{
  const saved=await h.service().create(payload()),prepare=h.db.prepare.bind(h.db);let crossed=false;
  h.env.DB={...h.db,prepare(sql){const statement=prepare(sql);if(sql.startsWith('UPDATE trade_intents SET dispatch_started_at=')){const first=statement.first.bind(statement);statement.first=async()=>{const result=await first();crossed=true;h.state.now=TRANSITION_END;return result;};}return statement;}};
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(crossed,true);assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,'STALE_DATA');assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
for(const temporary of [false,true])test(`journal work crossing the official close buffer cannot dispatch a validated ${temporary?'transition':'base'} order`,async()=>{
 const boundary=Date.parse('2026-11-18T16:00:00.000Z'),h=temporary?await transitionHarness(boundary-1):harness({now:boundary-1,nextClose:'2026-11-18T16:15:00.000Z'});try{
  if(!temporary)await h.service().activate();h.state.nextClose='2026-11-18T16:15:00.000Z';
  const saved=await h.service().create(payload()),prepare=h.db.prepare.bind(h.db);let crossed=false;
  h.env.DB={...h.db,prepare(sql){const statement=prepare(sql);if(sql.startsWith('UPDATE trade_intents SET dispatch_started_at=')){const first=statement.first.bind(statement);statement.first=async()=>{const result=await first();crossed=true;h.state.now=boundary;return result;};}return statement;}};
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(crossed,true);assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,'STALE_DATA');assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('transition fills remain lookup-reconcilable and protected after expiry without transition configuration',async()=>{
 const h=await transitionHarness(TRANSITION_END-1000);try{
  const saved=await h.service().create(payload()),submitted=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];h.state.now=TRANSITION_END;delete h.env.LIVE_TRANSITION_CONFIG;
  // Reconciliation now attaches the exit as soon as it observes the fill,
  // rather than leaving the position bare until the next protection cron.
  await h.service().reconcileAll();
  const stops=[...h.state.sent.values()].filter(order=>order.type==='stop');assert.equal(stops.length,1);assert.equal(stops[0].qty,'1');assert.equal(stops[0].stop_price,'95.00');assert.equal(stops[0].time_in_force,'gtc');
  assert.equal(h.calls.filter(c=>c.method==='POST').length,1,'the entry is still the only discretionary submission');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  // The cron remains the fallback and is idempotent: running it finds the exit
  // already in place and submits nothing further.
  const maintained=await h.service().maintainProtection();assert.equal(maintained.healthy,true);
  await h.service().maintainProtection();assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
 }finally{h.close();}
});
test('temporary turnover does not expand twenty pending cards',async()=>{
 const h=await transitionHarness();try{
  for(let i=0;i<20;i++)await h.service().create({...payload(),rationale:`Distinct transition card ${i}.`});
  await assert.rejects(h.service().create({...payload(),rationale:'Twenty-first transition card.'}),error=>error.code==='PENDING_LIMIT');assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM trade_intents WHERE state='PENDING'").first()).n,20);assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});

test('missing configuration returns a safe disabled status without broker calls',async()=>{
 const service=createLiveTradingService({}, {now:()=>NOW,clientFactory:()=>assert.fail('No broker client without credentials')});
 const status=await service.status();
 assert.equal(status.configured,false);assert.equal(status.enabled,false);assert.equal(status.mode,'live');
 assert.ok(status.blockReasons.length);assert.equal(status.policyVersion,LIVE_POLICY.version);
 assert.doesNotMatch(JSON.stringify(status),/fixture-secret|live-account/);
});
test('intent origin comes only from its durable machine receipt across create, list and owner decisions',async()=>{
 const h=harness();try{
  await h.service().activate();const manualPayload={...payload(),rationale:'Claude-like words are not provenance.'},manual=await h.service().create(manualPayload);
  assert.equal(manual.intent.origin,'manual');
  const data={...payload(),rationale:'Manual-looking words do not erase the machine receipt.'},context=await h.service().context(['AAPL']);
  const machine=await h.service().create(data,{requestKey:'origin-fixture',contextReceiptId:context.contextReceipt.contextReceiptId,requestHash:await hashTradeProposalPayload(data,context.contextReceipt.contextReceiptId)});
  assert.equal(machine.intent.origin,'claude');
  const listed=await h.service().list();assert.equal(listed.intents.find(i=>i.id===manual.intent.id).origin,'manual');assert.equal(listed.intents.find(i=>i.id===machine.intent.id).origin,'claude');
  const declined=await h.service().decide(machine.intent.id,{decision:'decline',payloadHash:machine.intent.payloadHash});assert.equal(declined.intent.origin,'claude');
  assert.equal((await h.service().decide(machine.intent.id,{decision:'decline',payloadHash:machine.intent.payloadHash})).intent.origin,'claude');
 }finally{h.close();}
});
test('list enriches exact fills using one optional closed-order read; failure preserves the journal and never submits',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  const order=[...h.state.sent.values()][0];Object.assign(order,{status:'filled',filled_qty:'1',filled_avg_price:'100.00',filled_at:new Date(NOW+1000).toISOString()});h.state.closedOrders=[order];h.state.now=NOW+3000;
  h.state.positions=[{symbol:'AAPL',qty:'1.5',qty_available:'1.5',market_value:'165',current_price:'110.00',avg_entry_price:'80'}];
  const before=h.calls.filter(c=>c.method==='POST').length;
  // Measured as a delta: approval also reads closed orders now, to count day
  // trades, so an absolute count would stop describing what list() itself does.
  const closedBefore=h.calls.filter(c=>c.method==='closed-orders').length;
  const listed=await h.service().list(),intent=listed.intents.find(i=>i.id===created.intent.id);
  assert.equal(intent.state,'FILLED');assert.equal(intent.valuation.fillAveragePrice,'100.00');assert.equal(intent.valuation.filledAt,new Date(NOW+1000).toISOString());assert.equal(intent.valuation.priceChangeSinceFillPercent,10);
  assert.equal(intent.valuation.attributableUnrealizedPl,null);assert.equal(h.calls.filter(c=>c.method==='closed-orders').length-closedBefore,1);
  h.state.closedError=Error('private transport detail');const unavailable=await h.service().list();assert.equal(unavailable.intents[0].state,'FILLED');assert.equal(unavailable.intents[0].valuation.fillTimeStatus,'unavailable');
  assert.equal(h.calls.filter(c=>c.method==='POST').length,before);assert.doesNotMatch(JSON.stringify(unavailable),/private transport detail/);
 }finally{h.close();}
});
test('an unavailable optional origin lookup cannot hide a durable approval result or cause another submission',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload()),prepare=h.db.prepare.bind(h.db);
  h.db.prepare=sql=>{if(sql.startsWith('SELECT intent_id FROM claude_trade_receipts'))throw Error('private origin lookup failure');return prepare(sql);};
  const input={decision:'approve',payloadHash:created.intent.payloadHash},approved=await h.service().decide(created.intent.id,input);
  assert.equal(approved.intent.state,'ACKNOWLEDGED');assert.equal(approved.intent.origin,null);assert.doesNotMatch(JSON.stringify(approved),/private origin lookup failure/);
  const replay=await h.service().decide(created.intent.id,input);assert.equal(replay.intent.state,'ACKNOWLEDGED');assert.equal(replay.intent.origin,null);
  assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 }finally{h.close();}
});
test('human creation binds fresh context automatically and stale context cannot mint an actionable draft',async()=>{
 const h=harness();try{
  await h.service().activate();const result=await h.service().create(payload());
  assert.deepEqual(result.intent.evidence.symbols,['AAPL']);assert.equal(result.intent.evidence.sourceVerification,'unverified');
  h.state.quoteTimestamp=new Date(NOW-1800001).toISOString();
  await assert.rejects(h.service().context(['AAPL']));
  await assert.rejects(h.service().create({...payload(),rationale:'new stale attempt'}));
  h.state.isOpen=false;const portfolio=await h.service().context([]);
  assert.deepEqual(portfolio.contextReceipt.symbols,[]);assert.equal(portfolio.clock.isOpen,false);
  assert.equal(h.writes().filter(x=>x.method==='POST').length,0);
 }finally{h.close();}
});

test('a wide book is no longer a per-symbol blocker, and a crossed one takes the whole context',async()=>{
 // There is no per-symbol quote blocker left. A wide-but-ordered book does not
 // block, because an order's approved limit bounds its fill. A crossed book
 // never reaches per-symbol eligibility at all: the context receipt cannot
 // represent ask < bid, so the whole context is refused -- which is stricter
 // than the blocker this replaces, not weaker.
 {const h=harness({quoteValues:{AAPL:{bp:95,ap:105}}});try{   // 10% spread
   await h.service().activate();const context=await h.service().context(['AAPL','MSFT']);
   for(const symbol of ['AAPL','MSFT']){
    const row=context.drafting.symbols.find(r=>r.symbol===symbol);
    assert.ok(!row.blockers.includes('WIDE_QUOTE'),`${symbol} must carry no quote blocker`);
    assert.ok(Number(row.buyMaximumNotional)>0,`${symbol} keeps its buy headroom`);
   }
   assert.deepEqual(context.contextReceipt.symbols,['AAPL','MSFT']);assert.equal(context.canExecute,false);
  }finally{h.close();}}
 // One crossed symbol refuses the context outright, for every symbol in it.
 {const h=harness({quoteValues:{AAPL:{bp:100,ap:99}}});try{
   await h.service().activate();
   await assert.rejects(h.service().context(['AAPL','MSFT']),error=>error.code==='CONTEXT_UNAVAILABLE');
  }finally{h.close();}}
});

test('the wider approved spread cap is shared by HPE context, new card creation and final execution',async()=>{
 const h=harness({quoteValues:{HPE:{bp:45.69,ap:46.09}}});try{
  await h.service().activate();const context=await h.service().context(['HPE']);
  assert.ok(!context.drafting.symbols[0].blockers.includes('WIDE_QUOTE'));assert.ok(Number(context.drafting.symbols[0].buyMaximumNotional)>0);
  const input=payload();input.order.symbol='HPE';input.order.limitPrice='46.09';input.protection.stopPrice='44.00';
  const contextReceiptId=context.contextReceipt.contextReceiptId,saved=await h.service().create(input,{requestKey:'hpe-spread',contextReceiptId,requestHash:await hashTradeProposalPayload(input,contextReceiptId)});
  assert.equal(saved.created,true);const approved=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(approved.intent.state,'ACKNOWLEDGED');assert.deepEqual(approved.intent.payload,input);
  assert.equal(h.writes().filter(row=>row.method==='POST').length,1);
 }finally{h.close();}
});

test('manual drafting refuses a crossed quote before storing a card or notification',async()=>{
 // On this path a crossed book is caught by the context mint, which cannot
 // represent ask < bid, so it surfaces as CONTEXT_UNAVAILABLE rather than
 // WIDE_QUOTE. WIDE_QUOTE is still what the APPROVAL path reports, where no
 // context is minted -- covered separately below.
 // A wide book is accepted now; a crossed one is still refused, and still
 // before anything is written or any notification is raised.
 // bid 98 / ask 100 is a 2.02% spread -- twice the cap that used to refuse it --
 // and the default card's 100.00 limit still covers the ask, so the limit, not
 // the spread, is what decides.
 {const h=harness({quoteValues:{AAPL:{bp:98,ap:100}}});try{
   await h.service().activate();
   assert.equal((await h.service().create(payload())).created,true,'a wide book no longer refuses a draft');
  }finally{h.close();}}
 // And when the ask runs past that limit it is refused by PRICE_MOVED, naming
 // the price rather than the spread.
 {const h=harness({quoteValues:{AAPL:{bp:95,ap:105}}});try{
   await h.service().activate();
   await assert.rejects(h.service().create(payload()),error=>error.code==='PRICE_MOVED');
  }finally{h.close();}}
 const h=harness({quoteValues:{AAPL:{bp:100,ap:99}}});try{
  await h.service().activate();
  await assert.rejects(h.service().create(payload()),error=>error.code==='CONTEXT_UNAVAILABLE');
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,0);
  assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM notification_events WHERE kind='trade'").first()).n,0);
  h.state.quoteValues.AAPL={bp:99.99,ap:100};assert.equal((await h.service().create(payload())).created,true);
  assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
 }finally{h.close();}
});

test('new manual and machine cards share marketable-limit and current-stop checks before durable creation',async()=>{
 for(const machine of [false,true])for(const scenario of ['buy-price','sell-price','stop']){
  const h=harness();try{
   await h.service().activate();const input=payload();
   if(scenario==='sell-price'){input.order.side='sell';delete input.protection;h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];}
   const context=machine?await h.service().context(['AAPL']):null;
   const options=machine?{requestKey:'current-order-eligibility',contextReceiptId:context.contextReceipt.contextReceiptId,requestHash:await hashTradeProposalPayload(input,context.contextReceipt.contextReceiptId)}:{};
   h.state.quoteValues={AAPL:scenario==='buy-price'?{bp:100,ap:100.01}:scenario==='sell-price'?{bp:99.99,ap:100}:{bp:95,ap:95.01}};
   await assert.rejects(h.service().create(input,options),error=>error.code===(scenario==='stop'?'PROTECTION_PRICE':'PRICE_MOVED'));
   for(const table of ['trade_intents','claude_trade_receipts'])assert.equal((await h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n,0);
   assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM notification_events WHERE kind='trade'").first()).n,0);
   assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
  }finally{h.close();}
 }
});

test('better buy and sell prices submit only the unchanged reviewed limit and quantity',async()=>{
 for(const side of ['buy','sell']){
  const h=harness();try{
   await h.service().activate();const input=payload();input.order={...input.order,symbol:'HPE',side,qty:'2',limitPrice:'46.10'};
   // 45.31 was the real HPE stop: 1.71% below entry, now under the minimum.
   if(side==='buy')input.protection.stopPrice='45.00';else{delete input.protection;h.state.positions=[{symbol:'HPE',qty:'2',qty_available:'2',market_value:'92.20'}];}
   h.state.quoteValues={HPE:side==='buy'?{bp:46.09,ap:46.10}:{bp:46.10,ap:46.11}};
   const saved=await h.service().create(input);
   h.state.quoteValues.HPE=side==='buy'?{bp:45.59,ap:45.60}:{bp:47,ap:47.01};
   const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
   assert.equal(result.intent.state,'ACKNOWLEDGED');assert.deepEqual(result.intent.payload,input);
   assert.equal(h.writes().filter(row=>row.method==='POST').length,1);
   const sent=[...h.state.sent.values()][0];assert.equal(sent.limit_price,'46.10');assert.equal(sent.qty,'2');assert.equal(sent.side,side);
  }finally{h.close();}
 }
});

test('approval freshly rejects an adverse quote or breached stop and never resurrects that saved card',async()=>{
 for(const scenario of ['price','stop']){
  const h=harness();try{
   await h.service().activate();const input=payload(),context=await h.service().context(['AAPL']),contextReceiptId=context.contextReceipt.contextReceiptId;
   const options={requestKey:'immutable-quote-rejection',contextReceiptId,requestHash:await hashTradeProposalPayload(input,contextReceiptId)};
   const saved=await h.service().create(input,options);
   h.state.quoteValues={AAPL:scenario==='price'?{bp:100,ap:100.01}:{bp:95,ap:95.01}};
   const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
   assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,scenario==='price'?'PRICE_MOVED':'PROTECTION_PRICE');assert.equal(result.intent.dispatchStartedAt,null);
   h.state.quoteValues.AAPL={bp:99.99,ap:100};const quotesBefore=h.calls.filter(row=>row.method==='quotes').length;
   const replay=await h.service().create(input,options),approval=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
   assert.equal(replay.created,false);assert.deepEqual(replay.intent,result.intent);assert.deepEqual(approval.intent,result.intent);
   assert.equal(h.calls.filter(row=>row.method==='quotes').length,quotesBefore);assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
  }finally{h.close();}
 }
});

test('machine creation rechecks a widened quote, saves no failed receipt, and immutable replay never requalifies a saved card',async()=>{
 const h=harness();try{
  await h.service().activate();const context=await h.service().context(['AAPL']),input=payload();
  const contextReceiptId=context.contextReceipt.contextReceiptId,options={requestKey:'quote-eligibility',contextReceiptId,requestHash:await hashTradeProposalPayload(input,contextReceiptId)};
  h.state.quoteValues={AAPL:{bp:100,ap:99}};
  await assert.rejects(h.service().create(input,options),error=>error.code==='WIDE_QUOTE');
  for(const table of ['trade_intents','claude_trade_receipts','notification_events'])assert.equal((await h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n,0);
  h.state.quoteValues.AAPL={bp:99.99,ap:100};h.state.quoteTimestamp=new Date(NOW-1800001).toISOString();
  await assert.rejects(h.service().create(input,options),error=>error.code==='STALE_DATA');
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,0);
  h.state.quoteTimestamp=new Date(NOW).toISOString();const saved=await h.service().create(input,options);assert.equal(saved.created,true);
  h.state.quoteValues.AAPL={bp:100,ap:99};const beforeQuotes=h.calls.filter(row=>row.method==='quotes').length;
  const replay=await h.service().create(input,options);assert.equal(replay.created,false);assert.equal(replay.intent.id,saved.intent.id);assert.equal(replay.intent.payloadHash,saved.intent.payloadHash);assert.equal(replay.intent.expiresAt,saved.intent.expiresAt);
  assert.equal(h.calls.filter(row=>row.method==='quotes').length,beforeQuotes);
  const rejected=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(rejected.intent.state,'REJECTED');assert.equal(rejected.intent.reason,'WIDE_QUOTE');assert.equal(rejected.intent.payloadHash,saved.intent.payloadHash);
  assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
 }finally{h.close();}
});

test('a context minted on a wide book still creates a card against a fresh broker quote',async()=>{
 // This used to start from a context the spread guard had blocked. There is no
 // such context any more -- a wide book mints normally, and a crossed one mints
 // not at all -- so what it now pins is that creation still rechecks the live
 // quote rather than trusting the receipt it was handed.
 const h=harness({quoteValues:{AAPL:{bp:98,ap:100}}});try{
  await h.service().activate();const context=await h.service().context(['AAPL']),input=payload(),contextReceiptId=context.contextReceipt.contextReceiptId;
  assert.equal(context.drafting.symbols[0].blockers.includes('WIDE_QUOTE'),false);
  h.state.quoteValues.AAPL={bp:99.99,ap:100};const saved=await h.service().create(input,{requestKey:'narrowed-quote',contextReceiptId,requestHash:await hashTradeProposalPayload(input,contextReceiptId)});
  assert.equal(saved.created,true);assert.equal((await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash})).intent.state,'ACKNOWLEDGED');
  assert.equal(h.writes().filter(row=>row.method==='POST').length,1);
 }finally{h.close();}
});

test('activation is explicit and sends only fixed configuration change, then persists current policy',async()=>{
 const h=harness();try{
  assert.equal((await h.service().status()).enabled,false);assert.equal(h.writes().length,0);
  assert.equal((await h.service().activate()).trading.enabled,true);
  assert.deepEqual(h.writes().map(c=>c.method),['PATCH']);
  const status=await h.service().status();assert.equal(status.enabled,true);assert.equal(status.requiresCashOnlyActivation,false);
  assert.doesNotMatch(JSON.stringify(status),/fixture-key|fixture-secret|live-account|10000/);
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS total FROM live_trading_activation').first()).total,1);
  await h.service().activate();assert.equal(h.writes().length,1);
 }finally{h.close();}
});

test('deployment, writer, account and fresh configuration gates fail closed',async()=>{
 for(const change of [{LIVE_TRADING_ENABLED:'false'},{LEGACY_WRITER_STOPPED_AT:'not-a-date'},{LEGACY_WRITER_STOPPED_AT:'2027-01-01T00:00:00.000Z'},{ALPACA_READ_MODE:'paper'}]){
  const h=harness();try{Object.assign(h.env,change);assert.equal((await h.service().status()).enabled,false);await assert.rejects(h.service().activate());assert.equal(h.writes().length,0);}finally{h.close();}
 }
 const h=harness();try{
  h.state.account.id='other-account';await assert.rejects(h.service().activate());assert.equal(h.writes().length,0);
  h.state.account.id='live-account';await h.service().activate();h.state.config.no_shorting=false;
  assert.equal((await h.service().status()).enabled,false);await assert.rejects(h.service().create(payload()));assert.equal(h.writes().length,1);
 }finally{h.close();}
});

test('activation failures identify their phase without leaking messages or retrying a write',async()=>{
 for(const stage of ['PREFLIGHT','CONFIGURATION_WRITE','VERIFY']){
  const h=harness();try{
   const error=new AlpacaError('BROKER_REJECTED',{status:422});error.message='PRIVATE_BROKER_BODY';
   let reads=0;
   if(stage==='CONFIGURATION_WRITE')h.state.patchError=error;
   else h.state.onConfiguration=()=>{if(++reads===(stage==='PREFLIGHT'?1:2))throw error;};
   await assert.rejects(h.service().activate(),failure=>{
    assert.deepEqual(failure.activationDiagnostic,{stage,code:'BROKER_REJECTED',brokerStatus:422});
    assert.doesNotMatch(JSON.stringify(failure)+failure.message,/PRIVATE_BROKER_BODY/);return true;
   });
   assert.equal(h.writes().length,stage==='PREFLIGHT'?0:1);
   assert.equal((await h.db.prepare('SELECT COUNT(*) AS total FROM live_trading_activation').first()).total,0);
  }finally{h.close();}
 }
 const h=harness({patchError:Object.assign(new Error('PRIVATE_DATABASE_OR_TRANSPORT'),{code:'PRIVATE_CODE',status:499})});try{
  await assert.rejects(h.service().activate(),error=>{assert.deepEqual(error.activationDiagnostic,{stage:'CONFIGURATION_WRITE',code:'UNAVAILABLE',brokerStatus:null});assert.doesNotMatch(JSON.stringify(error)+error.message,/PRIVATE/);return true;});
 }finally{h.close();}
});

test('creating and listing proposals never submits and exact pending retries deduplicate',async()=>{
 const h=harness();try{
  await h.service().activate();
  const [one,two]=await Promise.all([h.service().create(payload()),h.service().create(payload())]);
  assert.equal(one.intent.id,two.intent.id);assert.equal([one.created,two.created].filter(Boolean).length,1);
  assert.equal(one.intent.state,'PENDING');
  const list=await h.service().list();assert.equal(list.intents.length,1);assert.equal(list.trading.enabled,true);
  assert.deepEqual(h.writes().map(c=>c.method),['PATCH']);
 }finally{h.close();}
});

test('pending cap holds under concurrent distinct creation and does not count expired intents',async()=>{
 const h=harness();try{
  await h.service().activate();
  const results=await Promise.allSettled(Array.from({length:24},(_,i)=>h.service().create({...payload(),rationale:'Synthetic '+i})));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,20);
  assert.ok(results.filter(r=>r.status==='rejected').every(r=>r.reason.status===429));
  h.state.now+=5400001;await h.service().reconcileAll();await h.service().maintainProtection();
  assert.equal((await h.service().create(payload())).created,true);
  assert.deepEqual(h.writes().map(c=>c.method),['PATCH']);
 }finally{h.close();}
});

test('exact owner approval submits once and repeated or concurrent approval never refreshes authorization',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());
  const decision={decision:'approve',payloadHash:created.intent.payloadHash};
  const results=await Promise.all([h.service().decide(created.intent.id,decision),h.service().decide(created.intent.id,decision)]);
  assert.ok(results.some(r=>r.intent.state==='ACKNOWLEDGED'));
  assert.equal(h.writes().filter(c=>c.method==='POST').length,1);
  const reviewed=(await h.service().list()).intents[0];const at=reviewed.approval.approvedAt;
  h.state.now+=1000;await h.service().decide(created.intent.id,decision);
  assert.equal((await h.service().list()).intents[0].approval.approvedAt,at);
  assert.equal(h.writes().filter(c=>c.method==='POST').length,1);
  await assert.rejects(h.service().decide(created.intent.id,{decision:'decline',payloadHash:created.intent.payloadHash}));
  await assert.rejects(h.service().decide(created.intent.id,{...decision,quantity:'2'}));
 }finally{h.close();}
});

test('material account changes during double-read collection reject before POST',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());
  let orders=0;h.state.onOrders=()=>{orders++;if(orders===1)h.state.account.cash='9000';};
  const result=await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  assert.equal(result.intent.state,'REJECTED');assert.equal(h.writes().filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});

test('reconciliation remains lookup-only when deployment activation is disabled',async()=>{
 const h=harness({submitError:Object.assign(new Error('timeout'),{outcome:'UNKNOWN'})});try{
  await h.service().activate();const created=await h.service().create(payload());
  const result=await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  assert.equal(result.intent.state,'UNKNOWN');h.env.LIVE_TRADING_ENABLED='false';
  for(const value of h.state.sent.values())Object.assign(value,{status:'filled',filled_qty:value.qty,filled_avg_price:'100.00'});
  await h.service().reconcileAll();const list=await h.service().list();assert.equal(list.intents[0].state,'FILLED');assert.equal(list.trading.enabled,false);
  assert.equal(h.writes().filter(c=>c.method==='POST').length,1);
  assert.ok(h.calls.filter(c=>c.method==='lookup').every(c=>!c.privileged));
 }finally{h.close();}
});

test('old-owner recovery is lookup-only after expiry and leaves human and other-account scopes unchanged',async()=>{
 const h=harness();try{
  h.env.LIVE_TRADING_ENABLED='false';
  const oldScope={owner:'previous-owner',accountId:'live-account',mode:'live',policyVersion:'retired-policy'};
  async function claimed(scope){
   const journal=createTradeIntentStore(h.db,scope),intent={...scope,id:crypto.randomUUID(),payload:payload(),createdAt:new Date(NOW-1000).toISOString(),expiresAt:new Date(NOW+899000).toISOString()};
   intent.payloadHash=await hashTradeIntent(intent);
   const clientOrderId=await tradeClientOrderIdFor(intent),amounts=tradeOrderAmounts(intent.payload.order);
   const approvedAt=new Date(NOW-1).toISOString(),approval=JSON.stringify({decision:'approve',payloadHash:intent.payloadHash,reviewerId:scope.owner,approvedAt});
   await h.db.prepare("INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,state,updated_at,approval,approved_at,client_order_id,reserved_cash,remaining_qty) VALUES(?,?,?,?,?,?,?,?,?,'SUBMITTING',?,?,?,?,?,?)").bind(intent.id,scope.owner,scope.accountId,scope.mode,scope.policyVersion,JSON.stringify(intent.payload),intent.payloadHash,intent.createdAt,intent.expiresAt,new Date(NOW).toISOString(),approval,approvedAt,clientOrderId,amounts.reservedCash,amounts.remainingQty).run();
   return {journal,intent,clientOrderId};
  }
  const old=await claimed(oldScope),other=await claimed({...oldScope,accountId:'other-account'});
  const order=old.intent.payload.order;
  h.state.sent.set(old.clientOrderId,{id:'existing-old-order',client_order_id:old.clientOrderId,symbol:order.symbol,side:order.side,qty:order.qty,limit_price:order.limitPrice,type:'limit',time_in_force:'day',extended_hours:false,asset_class:'us_equity',order_class:'',status:'filled',filled_qty:order.qty,filled_avg_price:'100'});
  h.state.now=NOW+900001;
  const result=await h.service().reconcileAll();
  assert.equal(result.intents.length,1);assert.equal(result.intents[0].state,'FILLED');assert.equal(result.intents[0].owner,oldScope.owner);
  assert.equal((await old.journal.getIntent(old.intent.id,{now:h.state.now})).state,'FILLED');
  assert.equal((await other.journal.getIntent(other.intent.id,{now:h.state.now})).state,'SUBMITTING');
  await assert.rejects(h.service().decide(old.intent.id,{decision:'approve',payloadHash:old.intent.payloadHash}),error=>error.code==='NOT_FOUND');
  assert.deepEqual((await h.service().list()).intents,[]);
  const lookups=h.calls.filter(call=>call.method==='lookup');assert.equal(lookups.length,2);assert.ok(lookups.every(call=>call.privileged===false));
  assert.equal(h.writes().length,0);
 }finally{h.close();}
});

test('GET list never resumes an approved but unclaimed intent',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());
  const store=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  await store.decideExplicit(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash,reviewerId:'owner',now:h.state.now});
  await h.service().list();await h.service().reconcileAll();
  await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  assert.equal(h.writes().filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});

test('Claude context is bounded, sanitized and read-only even before live activation',async()=>{
 const h=harness();try{
  h.state.positions=[{symbol:'AAPL',qty:'0.2',qty_available:'0.1',market_value:'20.00',account_id:'secret-account'}];
  const context=await h.service().context(['AAPL']);
  assert.equal(context.canExecute,false);assert.equal(context.trading.enabled,false);
  assert.deepEqual(context.positions,[{symbol:'AAPL',qty:'0.2',qtyAvailable:'0.1',marketValue:'20'}]);
  assert.deepEqual(context.quotes,[{symbol:'AAPL',bid:99.99,ask:100,timestamp:new Date(NOW).toISOString(),feed:'iex'}]);
  assert.equal(context.cash,'10000');assert.equal(context.limits.slicePercent,100);
  assert.doesNotMatch(JSON.stringify(context),/fixture-secret|fixture-key|live-account|secret-account|account_id/);
  await assert.rejects(h.service().context(['AAPL','MSFT','NVDA','TSLA','SPY','QQQ']));
  await assert.rejects(h.service().context(['NOTVERIFIED']));
  await assert.rejects(h.service().context(['AAPL','AAPL']));
  assert.equal(h.writes().length,0);
 }finally{h.close();}
});

test('snapshot tolerates equivalent decimal encodings and changing market marks',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());
  // Margin accounts re-mark these on every tick (2026-12-16: 1412.20 then
  // 1412.17 a second later); they are not an account change.
  let orders=0;h.state.onOrders=()=>{orders++;if(orders===1){h.state.account.cash='10000.00';h.state.account.equity='9999.99';h.state.account.non_marginable_buying_power='9999.97';}};
  const result=await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.writes().filter(c=>c.method==='POST').length,1);
 }finally{h.close();}
});

test('changed available shares and protective order fills are detected during snapshot collection',async()=>{
 for(const field of ['shares','fill']){
  const h=harness();try{
   h.state.positions=[{symbol:'AAPL',qty:'0.2',qty_available:'0.2',market_value:'20'}];
   h.state.orders=[{id:'protective-order',symbol:'ARCC',side:'sell',type:'trailing_stop',status:'new',qty:'2',filled_qty:'0',time_in_force:'gtc',trail_percent:'2'}];
   await h.service().activate();const created=await h.service().create(payload());
   let orders=0;h.state.onOrders=()=>{orders++;if(orders===1&&field==='shares')h.state.positions[0].qty_available='0.1';if(orders===2&&field==='fill')h.state.orders[0].filled_qty='1';};
   const result=await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
   assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,'ACCOUNT_CHANGED');assert.equal(h.writes().filter(c=>c.method==='POST').length,0);
  }finally{h.close();}
 }
});

test('daily reference survives service recreation and prevents a rising market from expanding the allowance',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload());
  await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  for(const value of h.state.sent.values())Object.assign(value,{status:'filled',filled_qty:value.qty,filled_avg_price:'100.00'});
  await h.service().reconcileAll();h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];h.state.now+=11*60000;h.state.account.equity='20000';await h.service().reconcileAll();await h.service().maintainProtection();
  const next=payload();next.order.symbol='MSFT';next.order.qty='6';const second=await h.service().create(next);
  const result=await h.service().decide(second.intent.id,{decision:'approve',payloadHash:second.intent.payloadHash});
  // No per-order slice cap remains, so this 600 order is now accepted.
  assert.equal(result.intent.state,'ACKNOWLEDGED');
  // The allowance is still the flat share of the PINNED 10000 reference, not of
  // the doubled 20000 equity: a rising market cannot expand the daily budget.
  const context=await h.service().context(['MSFT']);
  assert.equal(context.drafting.turnover.referenceEquity,'10000.00');
  assert.equal(context.drafting.turnover.released,'15000.00');
  assert.equal((await h.db.prepare('SELECT reference_equity FROM live_daily_reference').first()).reference_equity,'10000');
  assert.equal(h.writes().filter(c=>c.method==='POST').length,2);
 }finally{h.close();}
});

test('two independently approved trades submit within one hour after terminal reconciliation with fresh context and permitted budgets',async()=>{
 const h=harness();try{
  await h.service().activate();
  const first=await h.service().create(payload());
  assert.equal(h.writes().filter(c=>c.method==='POST').length,0);
  const firstApproved=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  assert.equal(firstApproved.intent.state,'ACKNOWLEDGED');
  assert.equal(firstApproved.intent.approval.reviewerId,'owner');

  // The first real-world outcome is simulated through broker reconciliation,
  // with its cash and holdings effects included in the next fresh snapshot.
  const filled=h.state.sent.get(firstApproved.intent.clientOrderId);
  Object.assign(filled,{status:'filled',filled_qty:filled.qty,filled_avg_price:'100.00'});
  h.state.account.cash='9900';h.state.account.non_marginable_buying_power='9900';
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];
  const reconciled=await h.service().reconcileAll();
  assert.equal(reconciled.intents[0].state,'FILLED');
  assert.equal(reconciled.intents[0].reservedCash,0);
  assert.equal(h.writes().filter(c=>c.method==='POST').length,1);

  h.state.now=NOW+11*60000;await h.service().reconcileAll();await h.service().maintainProtection();
  const next=payload();next.order.symbol='MSFT';next.order.qty='1';next.rationale='Independent second synthetic candidate.';
  const second=await h.service().create(next);
  assert.notEqual(second.intent.id,first.intent.id);
  assert.notEqual(second.intent.evidence.contextReceiptId,first.intent.evidence.contextReceiptId);
  assert.equal(second.intent.evidence.issuedAt,new Date(h.state.now).toISOString());
  assert.equal(second.intent.evidence.quotesAsOf[0].timestamp,new Date(h.state.now).toISOString());
  assert.ok(h.state.now<Date.parse(second.intent.evidence.createBefore));
  assert.ok(h.state.now<Date.parse(second.intent.evidence.validUntil));
  assert.equal(h.writes().filter(c=>c.method==='POST').length,1,'A second draft cannot authorize submission');

  const secondApproved=await h.service().decide(second.intent.id,{decision:'approve',payloadHash:second.intent.payloadHash});
  assert.equal(secondApproved.intent.state,'ACKNOWLEDGED');
  assert.equal(secondApproved.intent.approval.decision,'approve');
  assert.equal(secondApproved.intent.approval.reviewerId,'owner');
  assert.equal(secondApproved.intent.approval.payloadHash,second.intent.payloadHash);
  const firstAt=firstApproved.intent.approval.approvedAt,secondAt=secondApproved.intent.approval.approvedAt;
  assert.equal(firstAt.slice(0,13),secondAt.slice(0,13));
  assert.equal(Date.parse(secondAt)-Date.parse(firstAt),11*60000);
  assert.notEqual(secondApproved.intent.clientOrderId,firstApproved.intent.clientOrderId);
  assert.equal(h.writes().filter(c=>c.method==='POST').length,2);
  assert.equal(h.state.sent.size,3);assert.equal([...h.state.sent.values()].filter(order=>order.type==='stop').length,1);
  assert.equal((await h.db.prepare('SELECT reference_equity FROM live_daily_reference').first()).reference_equity,'10000');
 }finally{h.close();}
});

test('machine request receipts replay after expiry without creating or submitting another card',async()=>{
 const h=harness();try{
  await h.service().activate();const draft=payload(),contextReceiptId=(await h.service().context(['AAPL'])).contextReceipt.contextReceiptId,options={requestKey:'context-draft-1',contextReceiptId,requestHash:await hashTradeProposalPayload(draft,contextReceiptId)};
  const first=await h.service().create(draft,options);assert.equal(first.created,true);
  const second=await h.service().create(draft,options);assert.equal(second.created,false);assert.equal(second.intent.id,first.intent.id);
  h.state.now+=5400001;
  const expired=await h.service().create(draft,options);assert.equal(expired.created,false);assert.equal(expired.intent.state,'EXPIRED');assert.equal(expired.intent.id,first.intent.id);
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS total FROM trade_intents').first()).total,1);
  assert.equal(h.writes().filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('favorable sell fills charge actual gross turnover before a later reviewed order',async()=>{
 const h=harness({now:Date.parse('2026-11-16T15:20:00Z'),positions:[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'202'}]});try{
  // Bid 100 also satisfies the exact reviewed sell limit; actual execution can improve it.
  const make=h.service;const original=h.state.now;
  h.state.account.equity='1200';
  await make().activate();
  const sale=payload();sale.order={...sale.order,side:'sell',qty:'2',limitPrice:'99.99'};delete sale.protection;
  const first=await make().create(sale);await markClaude(h,first.intent);await make().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  for(const value of h.state.sent.values())Object.assign(value,{status:'filled',filled_qty:'2',filled_avg_price:'101'});
  await make().reconcileAll();h.state.now=original+11*60000;h.state.positions=[];await make().reconcileAll();await make().maintainProtection();
  // The reviewed sell was 2 x 99.99 = 199.98 but it actually filled at 101, so
  // 202 left the account. Turnover must charge the larger figure it observed,
  // never the smaller one it approved: that is the whole property here.
  const charged=await make().context(['MSFT']);
  assert.equal(charged.drafting.turnover.spent,'202.00');
  assert.equal(charged.drafting.turnover.referenceEquity,'1200.00');
  assert.equal(charged.drafting.turnover.released,'1800.00');
  assert.equal(charged.drafting.turnover.remaining,'1598.00');
  // A later reviewed order is then judged against the reduced remainder.
  const buy=payload();buy.order={...buy.order,symbol:'MSFT',qty:'1',limitPrice:'40.00'};buy.protection.stopPrice='38.00';h.state.quotePrice={MSFT:40};buy.rationale='Independent second reviewed trade.';
  const next=await make().create(buy);await markClaude(h,next.intent);const result=await make().decide(next.intent.id,{decision:'approve',payloadHash:next.intent.payloadHash});
  assert.equal(result.intent.state,'ACKNOWLEDGED');
  assert.equal((await make().context(['MSFT'])).drafting.turnover.spent,'242.00','the new order adds its own reviewed notional');
  assert.equal(h.writes().filter(c=>c.method==='POST').length,2);
 }finally{h.close();}
});
test('explicit pause is durable and blocks approvals while lookup-only recovery remains available',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());
  const paused=await h.service().pause({paused:true,reason:'Owner requested pause.'});assert.equal(paused.trading.paused,true);
  await assert.rejects(h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash}));
  await h.service().reconcileAll();assert.equal((await h.service().status()).enabled,false);
  await h.service().pause({paused:false,reason:'Owner explicitly resumed.'});assert.equal((await h.service().status()).enabled,true);
  assert.equal(h.writes().filter(x=>x.method==='POST').length,0);
 }finally{h.close();}
});
test('stale critical reconciliation blocks execution and GET recovery bootstraps it without depending on push health',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());h.state.now+=600001;
  assert.equal((await h.service().status()).monitoringReady,false);
  await assert.rejects(h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash}));
  await h.service().reconcileAll();
  await h.db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('push','',0,'FAILED',?,NULL,3)").bind(h.state.now).run();
  assert.equal((await h.service().status()).monitoringReady,true);
  assert.equal((await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash})).intent.state,'ACKNOWLEDGED');
  assert.equal(h.writes().filter(x=>x.method==='POST').length,1);
 }finally{h.close();}
});
test('context exposes released budget, policy classifications and precise native protection coverage',async()=>{
 const h=harness({positions:[{symbol:'AAPL',qty:'2.5',qty_available:'0.5',market_value:'250'}],orders:[{id:'native-stop',client_order_id:'native-stop-client',symbol:'AAPL',side:'sell',type:'trailing_stop',status:'new',qty:'2',filled_qty:'0',time_in_force:'gtc'}]});try{
  await h.service().activate();const result=await h.service().context(['AAPL']);
  assert.equal(result.drafting.indicative,true);assert.equal(result.drafting.cashBuffer,'50.00');assert.equal(result.drafting.cashAvailableAfterBuffer,'9950.00');
  assert.equal(result.drafting.turnover.spent,'0.00');assert.equal(result.drafting.turnover.sliceMaximum,'10000.00');
  assert.equal(result.drafting.symbols[0].sector,'technology');assert.equal(result.drafting.symbols[0].buyMaximumNotional,'0.00');assert.ok(result.drafting.symbols[0].blockers.includes('PROTECTED_POSITION'));
  assert.deepEqual(result.protection.positions[0],{symbol:'AAPL',heldQty:'2.5',protectedQty:'2',unprotectedQty:'0.5',coverage:'partial',orderTypes:['trailing_stop'],guaranteedFill:false});
  assert.equal(result.protection.automaticNewPositionProtection,true);assert.doesNotMatch(JSON.stringify(result),/native-stop|live-account|fixture-secret/);
 }finally{h.close();}
});

test('drafting and approval share one flat150% release, bounded per order by that release',async()=>{
 // released is identical at every in-window time: no drip. The daily release is
 // now 15000 while the per-name cap is 3500, so the per-name cap is the smaller
 // bound and buyMaximumNotional tracks that instead.
 const rows=[
  ['2026-11-16T14:44:00Z','2026-11-16T21:00:00Z','0.00','0.00'],
  ['2026-11-16T14:45:00Z','2026-11-16T21:00:00Z','15000.00','3500.00'],
  ['2026-11-16T17:37:30Z','2026-11-16T21:00:00Z','15000.00','3500.00'],
  ['2026-11-16T16:07:30Z','2026-11-16T18:00:00Z','15000.00','3500.00'],
  // The window shuts 15 minutes before the close (was 30 until 2026-12-18).
  ['2026-11-16T20:44:00Z','2026-11-16T21:00:00Z','15000.00','3500.00'],
  ['2026-11-16T17:44:00Z','2026-11-16T18:00:00Z','15000.00','3500.00'],
  ['2026-11-16T20:45:00Z','2026-11-16T21:00:00Z','0.00','0.00'],
  ['2026-11-16T17:45:00Z','2026-11-16T18:00:00Z','0.00','0.00']
 ];
 for(const [date,nextClose,released,maximum] of rows){
  const h=harness({now:Date.parse(date),nextClose});try{
   await h.service().activate();const context=await h.service().context(['AAPL']);
   assert.equal(context.limits.slicePercent,100);assert.equal(context.drafting.turnover.sliceMaximum,'10000.00');
   assert.equal(context.drafting.turnover.released,released);assert.equal(context.drafting.symbols[0].buyMaximumNotional,maximum);
   if(maximum!=='0.00'){
    const proposal={...payload(),order:{...payload().order,qty:String(Number(maximum)/100)}};
    const saved=await h.service().create(proposal),result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
    assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.writes().filter(x=>x.method==='POST').length,1);
   }
  }finally{h.close();}
 }
});
test('owner cancellation is bound to one reviewed app order and never treats acceptance as canceled',async()=>{
 const h=harness();try{
  await h.service().activate();const created=await h.service().create(payload());
  await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  await assert.rejects(h.service().cancel(created.intent.id,{payloadHash:'0'.repeat(64)}));
  const result=await h.service().cancel(created.intent.id,{payloadHash:created.intent.payloadHash});
  assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(result.cancel.requested,true);assert.equal(result.cancel.confirmed,false);
  await h.service().cancel(created.intent.id,{payloadHash:created.intent.payloadHash});
  assert.equal(h.calls.filter(x=>x.method==='DELETE').length,1);assert.equal(h.writes().filter(x=>x.method==='POST').length,1);
 }finally{h.close();}
});
test('terminal corrections remain immutable audits and require explicit verified owner acknowledgement',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload());await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  const response=[...h.state.sent.values()][0];Object.assign(response,{status:'filled',filled_qty:'1',filled_avg_price:'99'});await h.service().reconcileAll();
  Object.assign(response,{status:'canceled',filled_qty:'0.5',filled_avg_price:'99'});
  const checked=await h.service().reconcile(first.intent.id,{payloadHash:first.intent.payloadHash});
  assert.equal(checked.intent.state,'FILLED');assert.equal(checked.audit.discrepancy,true);assert.equal(checked.trading.executionDiscrepancy,true);
  const input={action:'acknowledge_discrepancy',payloadHash:first.intent.payloadHash,auditId:checked.audit.id,note:'Owner inspected the broker correction and current account.'};
  const noted=await h.service().recover(first.intent.id,input);assert.equal(noted.intent.state,'FILLED');assert.equal(noted.trading.executionDiscrepancy,false);
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_execution_audits WHERE discrepancy=1').first()).n,1);
  assert.equal(h.writes().filter(x=>x.method==='POST').length,1);
  assert.ok((await h.db.prepare("SELECT COUNT(*) AS n FROM notification_events WHERE id=?").bind('execution-audit:'+checked.audit.id).first()).n===1);
 }finally{h.close();}
});
test('a corrected active or missing broker order cannot be acknowledged away',async()=>{
 for(const missing of [false,true]){
  const h=harness();try{
   await h.service().activate();const first=await h.service().create(payload());await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
   const response=[...h.state.sent.values()][0];Object.assign(response,{status:'filled',filled_qty:'1',filled_avg_price:'99'});await h.service().reconcileAll();
   if(missing)h.state.sent.clear();else Object.assign(response,{status:'new',filled_qty:'0',filled_avg_price:null});
   const checked=await h.service().reconcile(first.intent.id,{payloadHash:first.intent.payloadHash});
   await assert.rejects(h.service().recover(first.intent.id,{action:'acknowledge_discrepancy',payloadHash:first.intent.payloadHash,auditId:checked.audit.id,note:'Cannot erase an unresolved broker state.'}));
   assert.equal((await h.service().status()).enabled,false);assert.equal(h.writes().filter(x=>x.method==='POST').length,1);
  }finally{h.close();}
 }
});
test('equivalent publication timestamps deduplicate human drafts without changing saved content',async()=>{
 const h=harness();try{
  await h.service().activate();const first=payload();first.sources[0].publishedAt='2026-11-16T08:00:00-05:00';
  const one=await h.service().create(first),two=await h.service().create(first);
  assert.equal(two.created,false);assert.equal(two.intent.id,one.intent.id);assert.equal(two.intent.payload.sources[0].publishedAt,'2026-11-16T13:00:00.000Z');
 }finally{h.close();}
});
test('legacy filled history with unobserved execution price blocks new sizing until broker audit backfills evidence',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload());await markClaude(h,first.intent);const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  const journal=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  // An old journal can have a confirmed fill quantity without actual price.
  await journal.finishIntent(first.intent.id,{state:'FILLED',filledQty:1,reservedCash:0,remainingQty:0,updatedAt:new Date(h.state.now).toISOString()});
  const next=payload();next.order.symbol='MSFT';
  await assert.rejects(h.service().context(['MSFT']),error=>error.code==='PACING_HISTORY_UNVERIFIED');
  const brokerOrder=h.state.sent.get(submitted.intent.clientOrderId);Object.assign(brokerOrder,{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  await h.service().reconcileAll();
  assert.equal((await h.service().context(['MSFT'])).drafting.turnover.spent,'100.00');
 }finally{h.close();}
});
test('operator verify-terminal resolves an uncertain submission through broker lookup without another POST',async()=>{
 const h=harness({submitError:Object.assign(Error('synthetic timeout'),{outcome:'UNKNOWN'})});try{
  await h.service().activate();const first=await h.service().create(payload());
  assert.equal((await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash})).intent.state,'UNKNOWN');
  const response=[...h.state.sent.values()][0];Object.assign(response,{status:'filled',filled_qty:response.qty,filled_avg_price:'99'});
  const result=await h.service().recover(first.intent.id,{action:'verify_terminal',payloadHash:first.intent.payloadHash,note:'Explicitly rechecked exact reviewed order.'});
  assert.equal(result.intent.state,'FILLED');assert.equal(result.trading.executionDiscrepancy,false);assert.equal(h.writes().filter(x=>x.method==='POST').length,1);
 }finally{h.close();}
});
test('historical discrepancy stays visible and can be acknowledged after broker evidence returns to the original terminal result',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload());await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  const response=[...h.state.sent.values()][0];Object.assign(response,{status:'filled',filled_qty:'1',filled_avg_price:'99'});await h.service().reconcileAll();
  Object.assign(response,{status:'canceled',filled_qty:'0.5'});const issue=(await h.service().reconcile(first.intent.id,{payloadHash:first.intent.payloadHash})).audit;
  const inbox=await h.service().list();assert.equal(inbox.executionAudits[0].id,issue.id);assert.equal(inbox.executionAudits[0].intentId,first.intent.id);
  Object.assign(response,{status:'filled',filled_qty:'1'});
  const result=await h.service().recover(first.intent.id,{action:'acknowledge_discrepancy',payloadHash:first.intent.payloadHash,auditId:issue.id,note:'Reviewed restored final broker evidence and historical discrepancy.'});
  assert.equal(result.trading.executionDiscrepancy,false);assert.equal(result.intent.state,'FILLED');
 }finally{h.close();}
});

test('checking a local quote rejection does not block trading or change its reviewed card',async()=>{
 const h=harness();try{
  await h.service().activate();const saved=await h.service().create(payload());h.state.quoteValues={AAPL:{bp:100,ap:99}};
  const rejected=(await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash})).intent;
  assert.equal(rejected.reason,'WIDE_QUOTE');assert.equal(rejected.dispatchStartedAt,null);
  const checked=await h.service().reconcile(saved.intent.id,{payloadHash:saved.intent.payloadHash});
  assert.equal(checked.audit.discrepancy,false);assert.equal(checked.audit.observation.kind,'not_submitted');assert.equal(checked.trading.executionDiscrepancy,false);assert.equal(checked.trading.enabled,true);
  assert.deepEqual(checked.intent,rejected);assert.equal((await h.service().list()).executionAudits.length,0);
  assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
 }finally{h.close();}
});

test('owner can additively acknowledge an old false missing-order audit only after fresh proof of local non-dispatch',async()=>{
 const h=harness();try{
  await h.service().activate();const saved=await h.service().create(payload());h.state.quoteValues={AAPL:{bp:100,ap:99}};
  const rejected=(await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash})).intent;
  const journal=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version});
  const old=await journal.recordExecutionAudit(saved.intent.id,{observation:{kind:'missing',code:'ORDER_NOT_FOUND'},discrepancy:true,now:NOW});
  assert.equal((await h.service().status()).executionDiscrepancy,true);
  const checked=await h.service().reconcile(saved.intent.id,{payloadHash:saved.intent.payloadHash});assert.equal(checked.audit.discrepancy,false);assert.equal(checked.trading.executionDiscrepancy,true);
  const input={action:'acknowledge_discrepancy',payloadHash:saved.intent.payloadHash,auditId:old.id,note:'Owner reviewed verified local refusal and absence of a submitted order.'};
  const beforeLookups=h.calls.filter(row=>row.method==='lookup').length,result=await h.service().recover(saved.intent.id,input);
  assert.ok(h.calls.filter(row=>row.method==='lookup').length>beforeLookups);assert.equal(result.trading.executionDiscrepancy,false);assert.equal(result.trading.enabled,true);assert.deepEqual(result.intent,rejected);
  const persisted=await h.db.prepare('SELECT * FROM trade_execution_audits WHERE id=?').bind(old.id).first();assert.equal(persisted.discrepancy,1);assert.deepEqual(JSON.parse(persisted.observation),old.observation);
  await assert.rejects(h.db.prepare('DELETE FROM trade_execution_audits WHERE id=?').bind(old.id).run());
  await h.service().recover(saved.intent.id,input);assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_operator_actions WHERE id=?').bind('audit:'+old.id).first()).n,1);
  assert.equal((await h.service().list()).executionAudits.length,0);assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
 }finally{h.close();}
});

test('local non-dispatch proof cannot acknowledge a different or malformed historical contradiction',async()=>{
 for(const observation of [{kind:'invalid',code:'BROKER_MISMATCH'},{kind:'missing',code:'OTHER'},{kind:'missing',code:'ORDER_NOT_FOUND',extra:true}]){
  const h=harness();try{
   await h.service().activate();const saved=await h.service().create(payload());h.state.quoteValues={AAPL:{bp:100,ap:99}};await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
   const journal=createTradeIntentStore(h.db,{owner:'owner',accountId:'live-account',mode:'live',policyVersion:LIVE_POLICY.version}),old=await journal.recordExecutionAudit(saved.intent.id,{observation,discrepancy:true,now:NOW});
   await assert.rejects(h.service().recover(saved.intent.id,{action:'acknowledge_discrepancy',payloadHash:saved.intent.payloadHash,auditId:old.id,note:'This must not hide a different discrepancy.'}),error=>error.code==='UNRESOLVED_DISCREPANCY');
   assert.equal((await h.service().status()).executionDiscrepancy,true);assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_operator_actions WHERE id=?').bind('audit:'+old.id).first()).n,0);assert.equal(h.writes().filter(row=>row.method==='POST').length,0);
  }finally{h.close();}
 }
});

test('no card waits on protection health: stale, unresolved or unreadable protection blocks no buy or sell',async()=>{
 for(const break_ of [
  h=>h.db.prepare("DELETE FROM health_observations WHERE component='protection'").run(),
  h=>h.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNRESOLVED' WHERE component='protection'").run(),
  h=>h.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNAVAILABLE',last_success=1 WHERE component='protection'").run()]){
  for(const side of ['buy','sell']){
   const h=harness();try{
    await h.service().activate();await break_(h);
    assert.equal((await h.service().status()).protectionReady,false);
    const card=payload();delete card.protection;
    if(side==='sell'){card.order.side='sell';card.order.limitPrice='99.99';h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];}
    const context=await h.service().context(['AAPL']);
    assert.ok(!context.drafting.blockers.includes('PROTECTION_UNRESOLVED'),String(context.drafting.blockers));
    const draft=await h.service().create(card);assert.equal(draft.intent.state,'PENDING');
    assert.equal((await h.service().decide(draft.intent.id,{decision:'approve',payloadHash:draft.intent.payloadHash})).intent.state,'ACKNOWLEDGED');
   }finally{h.close();}
  }
 }
});
test('reviewed protection survives ticket expiry and discretionary pause, without changing its exact GTC stop',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload());const approved=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  const entry=h.state.sent.get(approved.intent.clientOrderId);Object.assign(entry,{status:'filled',filled_qty:'1',filled_avg_price:'99'});h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();await h.service().pause({paused:true,reason:'Stop discretionary entries.'});
  h.state.now+=86400000;h.state.isOpen=false;
  const maintained=await h.service().maintainProtection();assert.equal(maintained.healthy,true);assert.equal(maintained.protection.state,'ACKNOWLEDGED');
  const stop=h.state.sent.get((await h.db.prepare('SELECT client_order_id FROM trade_protective_orders').first()).client_order_id);
  assert.equal(stop.qty,'1');assert.equal(stop.stop_price,'95.00');assert.equal(stop.time_in_force,'gtc');assert.equal(stop.extended_hours,false);
  const list=await h.service().list(),child=list.protection.reviewedChildren[0];assert.equal(child.parentPayloadHash,first.intent.payloadHash);assert.equal(child.parentId,first.intent.id);
  assert.equal(list.trading.paused,true);assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);await h.service().maintainProtection();assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
 }finally{h.close();}
});
test('protective cancellation is separately owner-bound, one-shot and not confirmed until lookup; manual flat exit retires only after confirmation',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload()),submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection;
  await assert.rejects(h.service().cancelProtection(first.intent.id,{payloadHash:'0'.repeat(64),protectionId:child.id}));
  const input={payloadHash:first.intent.payloadHash,protectionId:child.id};let result=await h.service().cancelProtection(first.intent.id,input);
  assert.deepEqual(result.cancel,{requested:true,confirmed:false});await h.service().cancelProtection(first.intent.id,input);assert.equal(h.calls.filter(c=>c.method==='DELETE').length,1);
  const brokerStop=h.state.sent.get(child.clientOrderId);Object.assign(brokerStop,{status:'canceled'});h.state.orders=[];h.state.now++;
  result=await h.service().cancelProtection(first.intent.id,input);assert.equal(result.cancel.confirmed,true);assert.equal(result.trading.protectionReady,false);
  // Cancellation never mints a replacement: the share stays unprotected, which
  // is what the owner asked for. It no longer stays UNRESOLVED either -- a
  // recorded owner cancellation retires the range on a later cycle, so a
  // deliberate choice cannot freeze every buy on the account. See 'a stop the
  // owner cancelled stops blocking buys, without touching the position'.
  await h.service().maintainProtection();assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  h.state.positions=[];h.state.now++;assert.equal((await h.service().maintainProtection()).healthy,true);
  // The owner's cancellation came first, so that is what retired the range --
  // the later flat exit finds nothing left to close.
  assert.equal((await h.db.prepare('SELECT reason FROM trade_protection_retirements').first()).reason,'OWNER_CANCELLED_PROTECTION');
 }finally{h.close();}
});

 test('transition permits sequential reviewed orders without a timed cooldown after terminal reconciliation',async()=>{
 const h=await transitionHarness();try{
  const first=await h.service().create(payload()),sent=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  assert.equal(sent.intent.state,'ACKNOWLEDGED');const broker=h.state.sent.get(sent.intent.clientOrderId);broker.status='canceled';
  await h.service().reconcileAll();await h.service().maintainProtection();
  const context=await h.service().context(['MSFT']);assert.equal(context.drafting.turnover.nextSubmissionAt,null);assert.equal(context.drafting.blockers.includes('PACING_WAIT'),false);
  const next=payload();next.order.symbol='MSFT';const second=await h.service().create(next),result=await h.service().decide(second.intent.id,{decision:'approve',payloadHash:second.intent.payloadHash});
  assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.calls.filter(c=>c.method==='POST').length,2);
 }finally{h.close();}
});

test('existing owner cash-only activation remains valid after a scheduling-only policy revision',async()=>{
 const h=harness();try{
  await h.service().activate();const before=await h.db.prepare('SELECT policy_version FROM live_trading_activation').first();
  assert.equal(before.policy_version,'phone-live-v1-20261116');assert.equal((await h.service().status()).enabled,true);assert.equal((await h.service().status()).limits.minIntervalMinutes,0);
 }finally{h.close();}
});

test('actual broker snapshot validation refreshes a stale quote and sends the original reviewed order once',async()=>{
 const h=harness();try{
  await h.service().activate();const saved=await h.service().create(payload());h.state.quoteSequence=[new Date(NOW-1800001).toISOString(),new Date(NOW).toISOString()];const before=h.calls.filter(c=>c.method==='quotes').length;
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.calls.filter(c=>c.method==='quotes').length-before,2);assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 }finally{h.close();}
});

test('draft context refreshes an old quote without creating a trade or spending a proposal',async()=>{
 const h=harness();try{
  await h.service().activate();h.state.quoteSequence=[new Date(NOW-1800001).toISOString(),new Date(NOW).toISOString()];const before=h.calls.filter(c=>c.method==='quotes').length;
  const context=await h.service().context(['AAPL']);assert.equal(context.quotes[0].timestamp,new Date(NOW).toISOString());assert.equal(h.calls.filter(c=>c.method==='quotes').length-before,2);assert.equal(h.calls.filter(c=>c.method==='POST').length,0);assert.equal((await h.db.prepare('SELECT COUNT(*) AS total FROM trade_intents').first()).total,0);
 }finally{h.close();}
});

test('candidate context gets its quote after slow broker metadata so fresh data does not age during that work',async()=>{
 const h=harness();try{
  await h.service().activate();h.state.quoteAgeMs=8000;let reads=0;h.state.onConfiguration=()=>{if(++reads===2)h.state.now+=4000;};
  const context=await h.service().context(['AAPL']);assert.equal(Date.parse(context.quotes[0].timestamp),h.state.now-8000);assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});
test('execution reads its final quote after the second coherent account read, preserving all10-second checks',async()=>{
 const h=harness();try{
  await h.service().activate();const saved=await h.service().create(payload());h.state.quoteAgeMs=8000;let reads=0;h.state.onOrders=()=>{if(++reads===2)h.state.now+=4000;};
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});assert.equal(result.intent.state,'ACKNOWLEDGED');assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
 }finally{h.close();}
});

async function filledStopHarness(){
 const h=harness();
 await h.service().activate();
 const first=await h.service().create(payload());await markClaude(h,first.intent);
 const approved=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
 Object.assign(h.state.sent.get(approved.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
 h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
 await h.service().reconcileAll();
 const child=(await h.service().maintainProtection()).protection;
 return {h,child};
}

test('a filled protective stop is excluded from daily turnover but stays reported',async()=>{
 const {h,child}=await filledStopHarness();try{
  // The stop triggers later the same session: an involuntary exit, so its
  // notional must not consume the discretionary pacing allowance.
  const at=new Date(h.state.now).toISOString();
  await h.db.prepare("UPDATE trade_protective_orders SET state='FILLED',filled_qty=1,reserved_qty=0,filled_average_price='95.00',filled_notional_cents=9500,last_fill_at=?,updated_at=?,last_checked_at=? WHERE id=?").bind(at,at,at,child.id).run();
  const context=await h.service().context(['MSFT']);
  // Only the reviewed buy is charged; the stop fill is reported separately.
  assert.equal(context.drafting.turnover.spent,'100.00');
  assert.equal(context.drafting.turnover.protectiveExcluded,'95.00');
  assert.equal(context.drafting.blockers.includes('TURNOVER_LIMIT'),false);
 }finally{h.close();}
});

test('a future-dated protective fill still fails pacing after the exclusion',async()=>{
 const {h,child}=await filledStopHarness();try{
  const future=new Date(h.state.now+86400000).toISOString(),at=new Date(h.state.now).toISOString();
  await h.db.prepare("UPDATE trade_protective_orders SET state='FILLED',filled_qty=1,reserved_qty=0,filled_average_price='95.00',filled_notional_cents=9500,last_fill_at=?,updated_at=?,last_checked_at=? WHERE id=?").bind(future,at,at,child.id).run();
  await assert.rejects(h.service().context(['MSFT']),error=>error.code==='PACING_HISTORY_INVALID');
 }finally{h.close();}
});

test('the daily turnover allowance paces Claude orders only, not the owner\'s own tickets',async()=>{
 const h=harness();try{
  await h.service().activate();
  // At a 150% release against a 35% per-name cap and a 90% gross cap, entries
  // alone can no longer exhaust the allowance: the gross cap binds first. That
  // is the point of the raise, and it means the property this test exists for
  // is the ACCOUNTING -- Claude's orders consume the allowance and the owner's
  // do not -- rather than a refusal that entries can no longer provoke. The
  // refusal itself is covered against the risk policy directly in
  // tests/live-risk.mjs, where the spend can be set without trading into it.
  const positions=[];
  const spend=async(symbol,qty,rationale)=>{
   const data=payload();data.order={...data.order,symbol,qty,limitPrice:'100.00'};data.rationale=rationale;
   const card=await h.service().create(data);await markClaude(h,card.intent);
   const result=await h.service().decide(card.intent.id,{decision:'approve',payloadHash:card.intent.payloadHash});
   assert.equal(result.intent.state,'ACKNOWLEDGED',symbol);
   Object.assign(h.state.sent.get(result.intent.clientOrderId),{status:'filled',filled_qty:qty,filled_avg_price:'100'});
   positions.push({symbol,qty,qty_available:qty,market_value:String(Number(qty)*100)});
   h.state.positions=positions.map(row=>({...row}));
   await h.service().reconcileAll();
   for(let pass=0;pass<4;pass++)await h.service().maintainProtection();
   return result.intent;
  };
  await spend('AAPL','20','First reviewed trade charged to the allowance.');
  assert.equal((await h.service().context(['JPM'])).drafting.turnover.spent,'2000.00');
  assert.equal((await h.service().context(['JPM'])).drafting.turnover.remaining,'13000.00');
  await spend('MSFT','15','Second reviewed trade charged to the allowance.');
  assert.equal((await h.service().context(['JPM'])).drafting.turnover.spent,'3500.00');
  assert.equal((await h.service().context(['JPM'])).drafting.turnover.remaining,'11500.00');
  // The owner's own ticket, written and approved by hand, is outside the
  // allowance entirely: it executes and it charges nothing to it.
  const mine=payload();mine.order={...mine.order,symbol:'XOM',qty:'1',limitPrice:'100.00'};
  const manual=await h.service().create(mine);
  assert.equal((await h.service().decide(manual.intent.id,{decision:'approve',payloadHash:manual.intent.payloadHash})).intent.state,'ACKNOWLEDGED');
  assert.equal((await h.service().context(['JPM'])).drafting.turnover.spent,'3500.00','an owner ticket spends none of it');
 }finally{h.close();}
});

test('an owner ticket never consumes the allowance Claude is paced by',async()=>{
 const h=harness();try{
  await h.service().activate();
  const mine=payload();mine.order={...mine.order,qty:'5',limitPrice:'100.00'};
  const manual=await h.service().create(mine);
  assert.equal((await h.service().decide(manual.intent.id,{decision:'approve',payloadHash:manual.intent.payloadHash})).intent.state,'ACKNOWLEDGED');
  // 500 of owner turnover leaves Claude's allowance untouched.
  const context=await h.service().context(['MSFT']);
  assert.equal(context.drafting.turnover.spent,'0.00');
  assert.equal(context.drafting.turnover.remaining,context.drafting.turnover.released);
 }finally{h.close();}
});

test('a wide quote no longer zeroes the sellable quantity, because the limit bounds the exit',async()=>{
 // The inverse of what this used to assert. Zeroing the exit on a wide book
 // withheld sells the approved limit had already made safe: a sell fills at or
 // above its limit or not at all, whatever the spread. On a thin single venue
 // that meant a holding could read as unsellable while the market was fine.
 const h=harness();try{
  await h.service().activate();
  h.state.positions=[{symbol:'AAPL',qty:'3',qty_available:'3',market_value:'300'}];
  const fine=(await h.service().context(['AAPL'])).drafting.symbols[0];
  assert.equal(fine.sellAvailableQty,'3');
  assert.equal(fine.blockers.includes('WIDE_QUOTE'),false);
  // A 10% book: both sides stay open, and no quote blocker is reported.
  h.state.quoteValues={AAPL:{bp:95,ap:105}};
  const wide=(await h.service().context(['AAPL'])).drafting.symbols[0];
  assert.equal(wide.blockers.includes('WIDE_QUOTE'),false);
  assert.ok(Number(wide.buyMaximumNotional)>0);
  assert.equal(wide.sellAvailableQty,'3','the exit stays available on a wide book');
  // Freshness is untouched. It is enforced at the quote SOURCE, by
  // readCurrentQuotes, not in the eligibility summary -- the context's own check
  // validates the timestamp's format, not its age. STALE_DATA specifically, so
  // a stale quote can never be published as eligibility.
  h.state.quoteTimestamp=new Date(NOW-1800001).toISOString();
  await assert.rejects(h.service().context(['AAPL']),error=>error.code==='STALE_DATA');
 }finally{h.close();}
});

// --- resting orders ---------------------------------------------------------
// A resting card is approved through exactly the same route as a same-session
// card. Only its life at the broker, its allowance and its expiry differ.
const restingPayload=(change={})=>({order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'95.00',timeInForce:'gtc'},
 restUntil:new Date(NOW+3*86400000).toISOString(),
 protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false},
 rationale:'Synthetic resting test.',risk:'No performance guarantee.',sources:[{title:'SEC',url:'https://www.sec.gov/'}],...change});

test('an approved resting card is submitted as a GTC order bound to the expiry the owner chose',async()=>{
 const h=harness();try{
  await h.service().activate();
  const saved=await h.service().create(restingPayload());
  assert.equal(saved.intent.resting,true);
  assert.equal(saved.intent.restUntil,null);
  const chosen=new Date(NOW+5*86400000).toISOString();
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash,restUntil:chosen});
  assert.equal(result.intent.state,'ACKNOWLEDGED');
  assert.equal(result.intent.restUntil,chosen,'the order is bound to the owner edit, not the proposal');
  assert.equal(result.intent.approval.restUntil,chosen);
  assert.equal(result.intent.payload.restUntil,restingPayload().restUntil,'the hashed proposal is untouched');
  const sent=[...h.state.sent.values()];
  assert.equal(sent.length,1);
  assert.equal(sent[0].time_in_force,'gtc');
  assert.equal(sent[0].limit_price,'95.00');
  assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
 }finally{h.close();}
});

test('a resting order held at the broker still leaves the same-session slot usable',async()=>{
 const h=harness();try{
  await h.service().activate();
  const saved=await h.service().create(restingPayload());
  const rest=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(rest.intent.state,'ACKNOWLEDGED');
  // Alpaca now reports the resting order open, and the journal must recognize
  // its own order rather than refusing to trade beside it.
  h.state.orders.push(h.state.sent.get(rest.intent.clientOrderId));
  const context=await h.service().context(['MSFT']);
  assert.equal(context.drafting.activeOrder,false,'a resting order does not occupy the same-session slot');
  assert.equal(context.drafting.blockers.includes('ACTIVE_ORDER'),false);
  assert.equal(context.drafting.blockers.includes('EXTERNAL_ORDER'),false);
  assert.equal(context.drafting.resting.open,1);
  const day=await h.service().create({...payload(),order:{symbol:'MSFT',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'}});
  const sent=await h.service().decide(day.intent.id,{decision:'approve',payloadHash:day.intent.payloadHash});
  assert.equal(sent.intent.state,'ACKNOWLEDGED');
  assert.equal(h.calls.filter(call=>call.method==='POST').length,2);
  // Its own symbol stays reserved while the resting order is open.
  const same=await h.service().context(['AAPL']);
  assert.equal(same.drafting.symbols[0].blockers.includes('PROTECTED_POSITION'),true);
 }finally{h.close();}
});

test('the approved resting expiry is enforced by withdrawing the order at the broker',async()=>{
 const h=harness();try{
  await h.service().activate();
  const saved=await h.service().create(restingPayload());
  const rest=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  const until=Date.parse(rest.intent.restUntil);
  h.state.orders.push(h.state.sent.get(rest.intent.clientOrderId));
  // One minute before the expiry nothing is withdrawn.
  h.state.now=until-60000;
  await h.service().reconcileAll();
  assert.equal(h.calls.filter(call=>call.method==='DELETE').length,0);
  // Alpaca would hold this GTC order for months, so the app has to withdraw it.
  h.state.now=until+1000;
  await h.service().reconcileAll();
  const cancels=h.calls.filter(call=>call.method==='DELETE');
  assert.equal(cancels.length,1);
  assert.equal(cancels[0].privileged,true);
  const audit=await h.db.prepare("SELECT action,note FROM trade_operator_actions WHERE id=?").bind(`rest-expire:${rest.intent.id}`).first();
  assert.equal(audit.action,'expire_resting');
  // A withdrawal that the broker has not yet confirmed is retried, not assumed.
  await h.service().reconcileAll();
  assert.equal(h.calls.filter(call=>call.method==='DELETE').length,2);
  const stored=await h.service().list();
  assert.equal(stored.intents.find(item=>item.id===rest.intent.id).state,'ACKNOWLEDGED','the journal stays truthful until the broker confirms');
  // Once Alpaca confirms, the journal closes the order.
  const open=h.state.sent.get(rest.intent.clientOrderId);
  h.state.sent.set(rest.intent.clientOrderId,{...open,status:'canceled'});
  h.state.orders.length=0;
  await h.service().reconcileAll();
  const closed=await h.service().list();
  assert.equal(closed.intents.find(item=>item.id===rest.intent.id).state,'CANCELED');
 }finally{h.close();}
});

test('the resting allowance is reported separately from same-session turnover',async()=>{
 const h=harness();try{
  await h.service().activate();
  const context=await h.service().context(['AAPL']);
  assert.equal(context.drafting.resting.maxDays,LIVE_POLICY.restingMaxDays);
  assert.equal(context.drafting.resting.poolLimit,LIVE_POLICY.restingPoolLimit);
  assert.equal(context.drafting.resting.poolFull,false);
  assert.equal(context.drafting.resting.allowance.released,'3000.00');
  assert.equal(context.drafting.resting.allowance.remaining,'3000.00');
  assert.equal(context.drafting.turnover.released,'15000.00');
  // Both are bounded by the 35% per-name cap here rather than by their
  // allowances, which is what makes the two allowances comparable at all.
  assert.equal(context.drafting.symbols[0].restingBuyMaximumNotional,'3000.00','bounded by the 30% resting allowance');
  assert.equal(context.drafting.symbols[0].buyMaximumNotional,'3500.00','bounded by the 35% per-name cap');
  // A filled resting order consumes the resting allowance and not the other.
  const saved=await h.service().create(restingPayload());
  const rest=await markClaude(h,(await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash})).intent);
  h.state.orders.push(h.state.sent.get(rest.clientOrderId));
  const committed=await h.service().context(['MSFT']);
  assert.equal(committed.drafting.resting.allowance.committed,'95.00');
  assert.equal(committed.drafting.resting.allowance.remaining,'2905.00');
  assert.equal(committed.drafting.turnover.spent,'0.00','an open resting order spends no same-session turnover');
 }finally{h.close();}
});

test('a stop the broker moved away from its approval can be cancelled by the owner and stops reserving its shares',async()=>{
 // NEE deadlocked the live account for nine days. Alpaca held the reviewed stop
 // at a trigger the owner never approved, so observation() refused it (right)
 // and the child sat UNKNOWN. UNKNOWN was uncancellable, retirement is refused
 // while a child is active, no replacement is ever claimed for a range that
 // already has one, the shares stayed RESERVED so the position could not even
 // be sold, and protectionReady blocked every buy. Nobody could get out of it.
 const h=harness();try{
  await h.service().activate();
  const first=await h.service().create(payload());
  const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection;
  assert.equal(child.state,'ACKNOWLEDGED');
  // The broker moves the trigger on the order it already holds.
  const brokerStop=h.state.sent.get(child.clientOrderId);
  brokerStop.stop_price='94.37';
  h.state.now++;
  await h.service().maintainProtection();
  const stuck=(await h.service().list()).protection.reviewedChildren[0];
  assert.equal(stuck.state,'UNKNOWN','An unapproved trigger must still fail closed.');
  assert.equal(stuck.reason,'PROTECTION_MISMATCH','and must say why.');
  assert.equal(stuck.reservedQty,1,'while it reserves the share it claims to protect.');
  assert.equal((await h.service().status()).protectionReady,false);
  // The owner can now remove the order that does not match their approval.
  const input={payloadHash:first.intent.payloadHash,protectionId:child.id};
  h.state.now++;
  let result=await h.service().cancelProtection(first.intent.id,input);
  assert.equal(result.cancel.requested,true,'an UNKNOWN mismatched child must be cancellable');
  Object.assign(brokerStop,{status:'canceled'});h.state.orders=[];h.state.now++;
  result=await h.service().cancelProtection(first.intent.id,input);
  assert.equal(result.cancel.confirmed,true,'a cancelled unsold order is terminal whatever its trigger said');
  const freed=(await h.service().list()).protection.reviewedChildren[0];
  assert.equal(freed.state,'CANCELED');
  assert.equal(freed.reservedQty,0,'the share is released, so the position can be sold');
  // The held share is still deliberately unresolved: cancelling protection does
  // not pretend the position is covered, and selling it is what clears that.
  assert.equal((await h.service().status()).unresolvedProtection,1);
  h.state.positions=[];h.state.now++;
  assert.equal((await h.service().maintainProtection()).healthy,true);
  assert.equal((await h.service().status()).protectionReady,true,'a flat position retires the range and unblocks buys');
 }finally{h.close();}
});

test('the free remainder beside a native protective stop is sellable, and still bounded by available shares',async()=>{
 // ARCC held 2.4964 with 2 reserved under a trailing stop. The desk refused the
 // free 0.4964 four times, because the check was per symbol. Overselling is
 // blocked twice over without it: INSUFFICIENT_SHARES bounds the order by
 // Alpaca's own qty_available, and the account configuration refuses shorts.
 const h=harness({positions:[{symbol:'AAPL',qty:'2.4964',qty_available:'0.4964',market_value:'48'}],
  orders:[{id:'native-stop',client_order_id:'native-stop-client',symbol:'AAPL',side:'sell',type:'trailing_stop',status:'new',qty:'2',filled_qty:'0',time_in_force:'gtc'}]});
 try{
  await h.service().activate();
  const context=await h.service().context(['AAPL']);
  const row=context.drafting.symbols[0];
  // The buy side stays blocked; the sell side is now open on the free part.
  assert.ok(row.blockers.includes('PROTECTED_POSITION'),'a buy never joins an open order');
  assert.equal(row.buyMaximumNotional,'0.00');
  assert.equal(row.sellBlockers.includes('PROTECTED_POSITION'),false,'the sell is not blocked by a protective stop');
  assert.equal(row.sellAvailableQty,'0.4964','and it is offered exactly the free remainder');
  // And the review gate agrees: the same sell is admitted.
  const sell={...payload(),order:{symbol:'AAPL',side:'sell',qty:'0.4964',limitPrice:'19.00',timeInForce:'day'}};
  delete sell.protection;
  const created=await h.service().create(sell);
  assert.equal(created.intent.state,'PENDING','the card can now be drafted at all');
  const sent=await h.service().decide(created.intent.id,{decision:'approve',payloadHash:created.intent.payloadHash});
  assert.equal(sent.intent.state,'ACKNOWLEDGED','and approval reaches the broker instead of PROTECTED_POSITION');
 } finally { h.close?.(); }
});

test('a sell beyond the free remainder is still refused, and a resting order still blocks both sides',async()=>{
 const stop={id:'native-stop',client_order_id:'native-stop-client',symbol:'AAPL',side:'sell',type:'trailing_stop',status:'new',qty:'2',filled_qty:'0',time_in_force:'gtc'};
 const over=harness({positions:[{symbol:'AAPL',qty:'2.4964',qty_available:'0.4964',market_value:'48'}],orders:[stop]});
 try{
  await over.service().activate();
  const sell={...payload(),order:{symbol:'AAPL',side:'sell',qty:'1.5',limitPrice:'19.00',timeInForce:'day'}};
  delete sell.protection;
  // Drafting a card is not the gate; the snapshot check runs at approval, which
  // is where the shares the stop holds are proven still not for sale.
  const drafted=await over.service().create(sell);
  const refused=await over.service().decide(drafted.intent.id,{decision:'approve',payloadHash:drafted.intent.payloadHash});
  assert.equal(refused.intent.state,'REJECTED');
  assert.equal(refused.intent.reason,'INSUFFICIENT_SHARES','qty_available still bounds every sell');
  assert.equal(over.calls.some(call=>call.method==='POST'&&String(call.path).includes('/v2/orders')),false,
   'and nothing reached the broker');
 } finally { over.close?.(); }
});

test('a stop the owner cancelled stops blocking buys, without touching the position',async()=>{
 // Cancelling a stop left its parent open forever, so protectionReady stayed
 // false and every buy on the account was refused at drafting. AMZN and MRK
 // froze the desk that way for a full session: three research runs completed
 // and produced zero cards, with 61% of the account sitting in cash.
 const h=harness();try{
  await h.service().activate();
  const first=await h.service().create(payload());
  const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection;
  const input={payloadHash:first.intent.payloadHash,protectionId:child.id};
  await h.service().cancelProtection(first.intent.id,input);
  Object.assign(h.state.sent.get(child.clientOrderId),{status:'canceled'});h.state.orders=[];h.state.now++;
  const cancelled=await h.service().cancelProtection(first.intent.id,input);
  assert.equal(cancelled.cancel.confirmed,true);
  assert.equal(cancelled.trading.protectionReady,false,'immediately after cancelling, coverage is genuinely unresolved');
  // The scheduler then settles it: the owner decided, and the decision is
  // recorded, so the parent retires. The share is still held and still
  // unprotected -- that stays visible, it simply no longer freezes buying.
  // The scheduler does one bounded unit per run and alternates between
  // reconciling and settling ranges, so this takes a cycle or two -- minutes
  // in production, where it runs every five.
  let after=null;
  for(let cycle=0;cycle<6&&!(after?.healthy);cycle++){h.state.now+=120000;after=await h.service().maintainProtection();}
  assert.equal(after.healthy,true,'coverage resolves without the position changing');
  assert.equal((await h.service().status()).unresolvedProtection,0);
  assert.equal((await h.service().status()).protectionReady,true,'so buys are admissible again');
  assert.deepEqual(h.state.positions,[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}],'and nothing was sold');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'no replacement stop was minted');
  const retirement=await h.db.prepare('SELECT reason FROM trade_protection_retirements').first();
  assert.equal(retirement.reason,'OWNER_CANCELLED_PROTECTION','and the reason records that the owner chose it');
 }finally{h.close();}
});

test('a range whose stop simply filled still retires as a verified flat position',async()=>{
 // The owner-cancellation rule must not swallow the ordinary case: a stop that
 // sold the shares retires because the position is gone, with no operator
 // action involved and nothing to infer from.
 const h=harness();try{
  await h.service().activate();
  const first=await h.service().create(payload());
  const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection;
  // The stop triggers and sells the share; the owner cancelled nothing.
  Object.assign(h.state.sent.get(child.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'95'});
  h.state.orders=[];h.state.positions=[];h.state.now++;
  let healthy=false;
  for(let cycle=0;cycle<6&&!healthy;cycle++){h.state.now+=120000;healthy=(await h.service().maintainProtection()).healthy;}
  assert.equal(healthy,true);
  // However this range closes, it must never be recorded as a choice the owner
  // made: no operator action exists, so there is nothing to infer one from.
  const rows=(await h.db.prepare('SELECT reason FROM trade_protection_retirements').all()).results;
  assert.equal(rows.some(row=>row.reason==='OWNER_CANCELLED_PROTECTION'),false,JSON.stringify(rows));
 }finally{h.close();}
});

test('a stop cancelled by anything but the owner stays unresolved, and still blocks buys',async()=>{
 // The whole justification for retiring a held, unprotected range is that the
 // owner chose it and the choice is recorded. A stop the BROKER cancelled is
 // the opposite: nobody decided, protection failed, and the block is doing its
 // job. Nothing may infer a decision from the cancelled state alone, and no
 // other operator action may stand in for one.
 for(const unrelated of [null,'acknowledge_discrepancy']){
  const h=harness();try{
   await h.service().activate();
   const first=await h.service().create(payload());
   const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
   Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
   h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
   await h.service().reconcileAll();
   const child=(await h.service().maintainProtection()).protection;
   // Cancelled at the broker, with no cancel_protection action anywhere.
   Object.assign(h.state.sent.get(child.clientOrderId),{status:'canceled'});h.state.orders=[];
   if(unrelated)await h.db.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind('x:'+first.intent.id,'live-account','owner',first.intent.id,unrelated,'unrelated',first.intent.payloadHash,new Date().toISOString()).run();
   for(let cycle=0;cycle<6;cycle++){h.state.now+=120000;await h.service().maintainProtection();}
   const status=await h.service().status();
   assert.equal(status.protectionReady,false,`${unrelated??'no action'}: an unchosen cancellation must not clear the block`);
   assert.equal(status.unresolvedProtection,1);
   const rows=(await h.db.prepare('SELECT reason FROM trade_protection_retirements').all()).results;
   assert.equal(rows.some(row=>row.reason==='OWNER_CANCELLED_PROTECTION'),false,JSON.stringify(rows));
  }finally{h.close();}
 }
});

test('the owner can override a protection block without selling anything',async()=>{
 // Whatever stopped the buys, the owner must be able to accept the risk and
 // keep trading. Being locked out of your own account until you sell a
 // position is not a safety property, it is a trap.
 const h=harness();try{
  await h.service().activate();
  const first=await h.service().create(payload());
  const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection;
  // The BROKER cancelled it -- nobody chose this, so it blocks, as it should.
  Object.assign(h.state.sent.get(child.clientOrderId),{status:'canceled'});h.state.orders=[];h.state.now++;
  await h.service().maintainProtection();
  assert.equal((await h.service().status()).protectionReady,false,'the block is real before the override');
  const posts=h.calls.filter(c=>c.method==='POST').length;
  const result=await h.service().overrideProtectionBlock({acknowledge:true});
  assert.deepEqual(result.cleared,['AAPL']);
  assert.deepEqual(result.held,[]);
  assert.equal(result.trading.protectionReady,true,'buys are admissible again');
  assert.deepEqual(h.state.positions,[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}],'nothing was sold');
  assert.equal(h.calls.filter(c=>c.method==='POST').length,posts,'and no order was placed');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'no replacement stop was minted either');
  // The decision is recorded, with the reason naming it as an override.
  const action=await h.db.prepare("SELECT action FROM trade_operator_actions WHERE action='override_protection_block'").first();
  assert.ok(action,'the override is an auditable operator action');
  const retirement=await h.db.prepare('SELECT reason FROM trade_protection_retirements').first();
  assert.equal(retirement.reason,'OWNER_OVERRODE_BLOCK');
 }finally{h.close();}
});

test('an override refuses a range whose stop may still be live at the broker',async()=>{
 // A child in UNKNOWN might be a working stop nobody can see. Retiring it would
 // quietly forget an order that can still sell the shares, so the override
 // leaves it alone and says so instead of pretending it cleared.
 const h=harness();try{
  await h.service().activate();
  const first=await h.service().create(payload());
  const submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection;
  await h.db.prepare("UPDATE trade_protective_orders SET state='UNKNOWN' WHERE id=?").bind(child.id).run();
  const result=await h.service().overrideProtectionBlock({acknowledge:true});
  assert.deepEqual(result.cleared,[]);
  assert.deepEqual(result.held,['AAPL']);
  const retirement=await h.db.prepare('SELECT reason FROM trade_protection_retirements').first();
  assert.equal(retirement,null,'nothing was retired behind an order that may still exist');
 }finally{h.close();}
});

test('an override needs an explicit acknowledgement, and is owner-only',async()=>{
 const h=harness();try{
  await h.service().activate();
  for(const bad of [{},{acknowledge:false},{acknowledge:'yes'},{acknowledge:true,extra:1}])
   await assert.rejects(h.service().overrideProtectionBlock(bad),error=>error.code==='INVALID_REQUEST');
 }finally{h.close();}
});

// --- Protecting a holding the account already owns -------------------------
// Protection used to arrive only bolted to a purchase, so a holding whose
// reviewed range had been retired -- or one bought before this app existed --
// could never be given a stop by any route. These cover the card that closes
// that door: no order, no cash, a stop over shares already held.
const protectPayload=(changes={})=>({protect:{symbol:'AAPL',qty:'6',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false,...changes},
 rationale:'The holding carries no stop and the position is material.',risk:'A stop is not a guaranteed fill and may sell below its trigger.',
 sources:[{title:'SEC',url:'https://www.sec.gov/'}]});
async function protectHarness(changes={}){
 const h=harness(changes);await h.service().activate();
 h.state.positions=[{symbol:'AAPL',qty:'6',qty_available:'6',market_value:'600'}];
 return h;
}

test('a holding already owned can be given a stop by its own card, and the stop reaches the broker',async()=>{
 const h=await protectHarness();try{
  const saved=await h.service().create(protectPayload());
  assert.equal(saved.intent.state,'PENDING');
  // No order means no cash reserved and nothing for the dispatch path to take.
  assert.equal(saved.intent.payload.order,undefined);
  assert.equal(saved.intent.reservedCash,0);
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  // The card itself stays APPROVED: it is not an order and never becomes one.
  assert.equal(result.intent.state,'APPROVED');
  assert.equal(result.placed,true);
  assert.equal(result.protection.symbol,'AAPL');
  assert.equal(result.protection.qty,6);
  assert.equal(result.protection.stopPrice,'95.00');
  assert.equal(result.protection.state,'ACKNOWLEDGED');
  // One protective stop sent, and not a single limit order.
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
  const sent=[...h.state.sent.values()].at(-1);
  assert.equal(sent.side,'sell');assert.equal(sent.type,'stop');assert.equal(sent.qty,'6');
  assert.equal(sent.stop_price,'95.00');assert.equal(sent.time_in_force,'gtc');assert.equal(sent.extended_hours,false);
  // And the holding now reports as covered, which is the whole point.
  const inbox=await h.service().list();
  assert.equal(inbox.protection.positions.find(p=>p.symbol==='AAPL').coverage,'full');
  assert.equal(inbox.protection.coverageReady,true);
 }finally{h.close();}
});

test('a protect card is accepted while protection is unresolved, because it is the remedy',async()=>{
 const h=await protectHarness();try{
  // An unresolved protective range pins protectionReady false and blocks every
  // buy. If it also blocked this card the owner would have no route back but to
  // sell the position, which is exactly the trap being closed.
  await h.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNRESOLVED',failures=3 WHERE component='protection'").run();
  const status=await h.service().status();
  assert.equal(status.protectionReady,false);
  const saved=await h.service().create(protectPayload());
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(result.placed,true);
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  // A buy under the same conditions is accepted too.
  assert.equal((await h.service().create(payload())).intent.state,'PENDING');
 }finally{h.close();}
});

test('a stop at or above the bid is refused, because that is a market sell and not protection',async()=>{
 const h=await protectHarness();try{
  // The fixture quote is bid 99.99 / ask 100. Both of these are refused by the
  // two percent floor as well, so the REASON is what separates the two checks:
  // a stop through the bid is already triggered, which is a different mistake
  // from one that is merely too close, and the owner is told which they made.
  for(const stopPrice of ['100.00','99.99','120.00']){
   await assert.rejects(h.service().create(protectPayload({stopPrice})),
    error=>error.code==='PROTECTION_PRICE'&&/must be below the current bid/.test(error.message),stopPrice);
  }
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);
 }finally{h.close();}
});

test('a stop inside ordinary intraday noise is refused at the same two percent floor a buy uses',async()=>{
 const h=await protectHarness();try{
  // One percent below the bid: closer than the floor, so it only guarantees
  // selling the first dip. Below the bid, though, so it is reported as too
  // close rather than as already triggered.
  await assert.rejects(h.service().create(protectPayload({stopPrice:'99.00'})),
   error=>error.code==='PROTECTION_PRICE'&&/at least 2% below the current bid/.test(error.message));
  // Just outside it is accepted.
  const saved=await h.service().create(protectPayload({stopPrice:'97.98'}));
  assert.equal(saved.intent.payload.protect.stopPrice,'97.98');
 }finally{h.close();}
});

test('protecting more shares than the account holds places no order and leaves the claim waiting',async()=>{
 const h=await protectHarness();try{
  h.state.positions=[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'200'}];
  const saved=await h.service().create(protectPayload());
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(result.placed,false);
  assert.equal(result.protection.state,'CLAIMED');
  assert.equal(result.protection.reason,'PROTECTION_PREFLIGHT_FAILED');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);
 }finally{h.close();}
});

test('shares already reserved by another sell cannot be protected twice over',async()=>{
 const h=await protectHarness();try{
  // All six shares are already committed to a resting sell at the broker.
  h.state.orders=[{id:'other-1',client_order_id:'foreign-1',symbol:'AAPL',side:'sell',type:'limit',status:'new',
   qty:'6',filled_qty:'0',time_in_force:'gtc',order_class:'simple',extended_hours:false,limit_price:'120.00',stop_price:null}];
  const saved=await h.service().create(protectPayload());
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(result.placed,false);
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);
 }finally{h.close();}
});

test('approving the same protect card twice places exactly one stop and reports that one',async()=>{
 const h=await protectHarness();try{
  const saved=await h.service().create(protectPayload());
  const first=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  const second=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  // A repeated approval must answer with the stop that exists, not with
  // silence. Reporting nothing the second time reads as "no protection was
  // placed", which is the opposite of the truth and the worse way to be wrong.
  assert.ok(second.protection,'the second approval must report the existing stop');
  assert.equal(second.protection.id,first.protection.id);
  assert.equal(second.placed,true);
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_protective_orders').first()).n,1);
 }finally{h.close();}
});

test('a declined protect card places nothing and can never be claimed',async()=>{
 const h=await protectHarness();try{
  const saved=await h.service().create(protectPayload());
  const result=await h.service().decide(saved.intent.id,{decision:'decline',payloadHash:saved.intent.payloadHash});
  assert.equal(result.intent.state,'DECLINED');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);
  await h.service().maintainProtection();
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_protective_orders').first()).n,0);
 }finally{h.close();}
});

test('a protect card consumes no turnover allowance, because placing a stop spends nothing',async()=>{
 const h=await protectHarness();try{
  const before=(await h.service().context(['AAPL'])).drafting.turnover.spent;
  const saved=await markClaude(h,(await h.service().create(protectPayload())).intent);
  await h.service().decide(saved.id,{decision:'approve',payloadHash:saved.payloadHash});
  assert.equal((await h.service().context(['AAPL'])).drafting.turnover.spent,before);
 }finally{h.close();}
});

test('an exit pair may be placed over a holding, with the stop below the bid and the target above the ask',async()=>{
 const h=await protectHarness();try{
  await assert.rejects(h.service().create(protectPayload({takeProfitPrice:'99.00'})),error=>error.code==='PROTECTION_PRICE');
  const saved=await h.service().create(protectPayload({takeProfitPrice:'120.00'}));
  assert.equal(saved.intent.payload.protect.takeProfitPrice,'120.00');
 }finally{h.close();}
});

test('a protect card whose first placement failed its preflight is retried by approving again',async()=>{
 const h=await protectHarness();try{
  // The position cannot cover the approved shares yet, so the preflight refuses
  // and leaves a durable claim with no order at the broker.
  h.state.positions=[{symbol:'AAPL',qty:'2',qty_available:'2',market_value:'200'}];
  const saved=await h.service().create(protectPayload());
  const first=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(first.placed,false);
  assert.equal(first.protection.state,'CLAIMED');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,0);
  // The holding is now whole. Approving again must place the stop the owner
  // already approved rather than report nothing and leave it unprotected.
  h.state.positions=[{symbol:'AAPL',qty:'6',qty_available:'6',market_value:'600'}];
  const second=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(second.placed,true);
  assert.equal(second.protection.id,first.protection.id);
  assert.equal(second.protection.state,'ACKNOWLEDGED');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_protective_orders').first()).n,1);
 }finally{h.close();}
});

test('the five minute protection cron also places a stop an approval left unclaimed',async()=>{
 const h=await protectHarness();try{
  // The immediate placement is the primary path, but it must not be the only
  // one: a card approved while the lease was held by another process would
  // otherwise sit approved with nothing at the broker.
  const saved=await h.service().create(protectPayload());
  await h.db.prepare("UPDATE trade_intents SET state='APPROVED',approval=?,approved_at=? WHERE id=?")
   .bind(JSON.stringify({decision:'approve',payloadHash:saved.intent.payloadHash,reviewerId:'owner',approvedAt:new Date(h.state.now).toISOString()}),
    new Date(h.state.now).toISOString(),saved.intent.id).run();
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM trade_protective_orders').first()).n,0);
  const result=await h.service().maintainProtection();
  assert.equal(result.processed,true);
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  assert.equal((await h.db.prepare('SELECT state FROM trade_protective_orders').first()).state,'ACKNOWLEDGED');
 }finally{h.close();}
});

// --- Unhedged mode -------------------------------------------------------
// A protective stop is a standing sell order, so the broker reserves the shares
// it covers. On a fully covered holding that leaves nothing available to sell,
// which is why the owner chose to run unhedged. Turning the mandate off must
// relax exactly three things -- the stop a buy must carry, the coverage gate on
// buys, and the arming of new stops -- and nothing else.
const unhedgedHarness=async(changes={})=>{
 const h=harness(changes);h.env.AUTOMATIC_PROTECTION_ENABLED='false';
 await h.service().activate();
 return h;
};
const bareBuy=()=>{const p=payload();delete p.protection;return p;};

test('with protection off a buy needs no stop, and none is armed for it',async()=>{
 const h=await unhedgedHarness();try{
  const saved=await h.service().create(bareBuy());
  assert.equal(saved.intent.state,'PENDING');
  assert.equal(saved.intent.payload.protection,undefined);
  const decided=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(decided.intent.clientOrderId!=null,true,'the buy must still reach the broker');
  // Fill it: a stop is only ever armed after a confirmed fill, so an unfilled
  // order would prove nothing about whether one would have been armed.
  Object.assign([...h.state.sent.values()][0],{status:'filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  assert.equal((await h.service().list()).intents[0].state,'FILLED');
  // Nothing claimed a protective range for that fill, and the maintenance
  // loop still runs -- it just does not arm anything.
  await h.service().maintainProtection();
  assert.deepEqual((await h.service().list()).protection.reviewedChildren,[]);
 }finally{h.restore?.();}
});

test('with protection off the desk stops advertising a protection mandate it no longer honours',async()=>{
 const h=await unhedgedHarness();
 const listed=await h.service().list();
 assert.equal(listed.protection.automaticNewPositionProtection,false);
 assert.ok(!listed.trading.blockReasons.includes('PROTECTION_UNRESOLVED'));
});

test('an uncovered holding blocks no buy, with protection on or off',async()=>{
 // This is the trap the flag exists to avoid. Cancelling a stop makes
 // covered!==bought, which sets unresolvedProtection and pins protectionReady
 // false. While a mandate is in force that is correct. With no mandate it
 // would block every buy for ever on every symbol -- the nine-day NEE
 // deadlock, permanent and account-wide.
 const on=harness();await on.service().activate();
 on.state.positions=[{symbol:'AAPL',qty:'6',qty_available:'6',market_value:'600'}];
 on.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNRESOLVED' WHERE component='protection'").run();
 assert.equal((await on.service().create(payload())).intent.state,'PENDING');

 const off=await unhedgedHarness();
 off.state.positions=[{symbol:'AAPL',qty:'6',qty_available:'6',market_value:'600'}];
 off.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNRESOLVED' WHERE component='protection'").run();
 const saved=await off.service().create(bareBuy());
 assert.equal(saved.intent.state,'PENDING');
});

test('a quote refusal records the numbers it was decided on, not just its code',async t=>{
 // Card 9a3d91de was refused WIDE_QUOTE on 2026-12-14 and the quote behind it is
 // not recoverable. The code says which rule refused; the detail says on what
 // numbers. Only a crossed book now carries a WIDE_QUOTE detail, since a wide
 // one is no longer refused.
 const {validateLiveOrderQuote,validateLiveQuote}=await import('../src/live-risk.mjs');
 const now=Date.parse('2026-12-14T15:27:59.000Z'),at=new Date(now).toISOString();

 // Crossed: ask below bid.
 const crossed=t=>{try{validateLiveQuote({bp:'174.05',ap:'172.10',t:at},now);return null;}catch(e){return e;}};
 const c=crossed();
 assert.equal(c.code,'WIDE_QUOTE');
 assert.equal(c.detail,'bid 174.05 ask 172.10','a crossed book reports both sides');

 // Wide but not crossed is no longer a refusal at all: an order's approved limit
 // bounds its fill, so there is nothing here to record.
 assert.doesNotThrow(()=>validateLiveQuote({bp:'170.00',ap:'175.00',t:at},now));

 // PRICE_MOVED reports the approved limit against the side that broke it, which
 // is what says how far out of reach the market actually went.
 const payload={order:{symbol:'PG',side:'buy',qty:'1',limitPrice:'173.15',timeInForce:'day'}};
 let moved=null;
 try{validateLiveOrderQuote(payload,{bp:'174.00',ap:'174.02',t:at},now);}catch(e){moved=e;}
 assert.equal(moved.code,'PRICE_MOVED');
 assert.equal(moved.detail,'limit 173.15 ask 174.02');

 // A quote that passes carries no detail: this is for refusals only.
 assert.deepEqual(validateLiveQuote({bp:'173.14',ap:'173.16',t:at},now),{bid:173.14,ask:173.16});
});

test('status tells the client whether stops are mandated, not just whether coverage resolved',async()=>{
 // The browser mirrors the buy gate so the owner is not sent into a refusal.
 // It can only mirror it correctly if this flag ships beside protectionReady:
 // reading coverage alone made the client block buys the server would send,
 // with nothing able to clear it because nothing re-arms a stop.
 const on=harness();await on.service().activate();
 assert.equal((await on.service().status()).protectionRequired,true,'required by default');

 const off=await unhedgedHarness();
 off.state.positions=[{symbol:'AAPL',qty:'6',qty_available:'6',market_value:'600'}];
 off.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNRESOLVED' WHERE component='protection'").run();
 const status=await off.service().status();
 assert.equal(status.protectionRequired,false,'and reported off when the owner turned it off');
 // Coverage is still reported honestly: the flag says the gate is not armed,
 // it does not pretend the holdings are covered.
 assert.equal(status.protectionReady,false,'while coverage is still reported unresolved');
});

test('a stop that is offered anyway is still checked in full',async()=>{
 // Unhedged is the owner's risk choice. A stop sitting at or above the bid is
 // not a risk choice, it is a broken order that sells the instant it lands.
 const h=await unhedgedHarness();
 await assert.rejects(()=>h.service().create({...payload(),protection:{type:'stop',stopPrice:'105.00',timeInForce:'gtc',extendedHours:false}}),
  error=>/stop/i.test(String(error?.message))||typeof error?.code==='string');
 // And a well-formed one is accepted and armed as before.
 const saved=await h.service().create(payload());
 assert.equal(saved.intent.payload.protection.stopPrice,'95.00');
});

test('turning protection off changes the policy version, retiring cards reviewed under the mandate',async()=>{
 // An approval records the version it was reviewed under. A card the owner
 // approved while every buy carried a mandatory stop must not execute under
 // rules that no longer require one.
 const on=harness(),off=await unhedgedHarness();
 const a=(await on.service().status()).policyVersion,b=(await off.service().status()).policyVersion;
 assert.notEqual(a,b);
 assert.match(b,/unhedged/);
});

test('only an explicit false turns protection off',async()=>{
 // Fail-safe: a missing, misspelt or empty value keeps the mandate. A flag
 // that silently disables a money safeguard on a typo is not a safeguard.
 for(const value of [undefined,'','FALSE','false ','0','no','true']){
  const h=harness();
  if(value!==undefined)h.env.AUTOMATIC_PROTECTION_ENABLED=value;
  await h.service().activate();
  assert.equal((await h.service().list()).protection.automaticNewPositionProtection,true,`value ${JSON.stringify(value)} must keep protection on`);
  assert.equal((await h.service().create(bareBuy())).intent.state,'PENDING',`value ${JSON.stringify(value)}: a buy needs no stop`);
 }
});

test('with protection off a reviewed stop that was never armed stays unarmed, while the stops already live keep being reconciled',async()=>{
 // The case that actually matters on a running account. A bare buy has no stop
 // to claim, so the claim gate looks redundant against one; it is not redundant
 // against a parent that WAS reviewed with a stop and is not yet fully covered.
 // Those rows exist on the live desk. Equally, the loop must keep reconciling
 // the stops the owner still holds: they stay live until cancelled, the desk
 // reports their state from this loop, and the health observation the coverage
 // gate reads comes from here too.
 const h=harness();try{
  await h.service().activate();
  const two={...payload(),order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'}};
  const first=await h.service().create(two);
  const approved=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  const entry=h.state.sent.get(approved.intent.clientOrderId);
  // One share fills, so one share's range is claimable and the other is not yet.
  Object.assign(entry,{status:'partially_filled',filled_qty:'1',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];
  await h.service().reconcileAll();
  h.state.now+=86400000;h.state.isOpen=false;
  const armed=await h.service().maintainProtection();
  assert.equal(armed.protection.state,'ACKNOWLEDGED');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);

  // Now the owner turns the mandate off and the second share fills.
  h.env.AUTOMATIC_PROTECTION_ENABLED='false';
  Object.assign(entry,{status:'filled',filled_qty:'2',filled_avg_price:'99'});
  h.state.positions=[{symbol:'AAPL',qty:'2',qty_available:'1',market_value:'198'}];
  await h.service().reconcileAll();
  for(let i=0;i<4;i++){h.state.now+=300000;await h.service().maintainProtection();}
  // No second range was ever armed for the newly filled share.
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  const children=(await h.service().list()).protection.reviewedChildren;
  assert.equal(children.length,1);
  assert.equal(children[0].state,'ACKNOWLEDGED');
  // And the live one is still genuinely reconciled, not merely remembered: the
  // broker cancels it, and the journal must notice without a mandate in force.
  // A stop that sold or vanished is news in unhedged mode too -- the desk and
  // the coverage health observation are both fed from this loop.
  const stopId=[...h.state.sent.keys()].find(key=>key.startsWith('trp-'));
  assert.ok(stopId,'the protective stop must have been submitted');
  Object.assign(h.state.sent.get(stopId),{status:'canceled'});
  for(let i=0;i<6;i++){h.state.now+=300000;await h.service().maintainProtection();}
  assert.equal((await h.service().list()).protection.reviewedChildren[0].state,'CANCELED');
  assert.equal(h.calls.filter(c=>c.method==='STOP').length,1,'and still nothing new was armed');
 }finally{h.close();}
});

test('with protection off a buy is approved and sent even while coverage reads unresolved',async()=>{
 // The execution-time gate, not the creation-time one. With no mandate every
 // holding reads as a coverage gap, so this check would refuse every buy for
 // ever: the nine-day NEE deadlock made permanent and account-wide.
 const h=await unhedgedHarness();try{
  h.state.positions=[{symbol:'MSFT',qty:'4',qty_available:'4',market_value:'400'}];
  h.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNRESOLVED',last_success=? WHERE component='protection'").bind(NOW-86400000).run();
  const saved=await h.service().create(bareBuy());
  const decided=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(decided.intent.clientOrderId!=null,true,'the buy must reach the broker despite unresolved coverage');
  assert.ok(!['REJECTED'].includes(decided.intent.state),`unexpected state ${decided.intent.state} (${decided.intent.reason})`);
 }finally{h.close();}
});

// ARCC's trailing stop was set up outside Trade Review. It reserved both
// shares, the journal had never seen it, and so no control in the app could
// cancel it: the holding was frozen. The owner's cancel must reach exactly
// such an order and nothing else.
const foreignStop=(changes={})=>({id:'ext-arcc-1',client_order_id:'external-arcc',symbol:'ARCC',side:'sell',type:'trailing_stop',qty:'2',filled_qty:'0',
 status:'new',time_in_force:'gtc',order_class:'simple',limit_price:null,stop_price:'18.62',trail_percent:'5',hwm:'19.60',...changes});
function foreignHarness(order=foreignStop()){
 const h=harness();h.state.positions=[{symbol:'ARCC',qty:'2.4964',qty_available:'0.4964',market_value:'48.9'}];
 h.state.orders=[order];h.state.sent.set(order.client_order_id,order);
 h.state.onCancel=id=>{const hit=h.state.orders.find(o=>o.id===id);if(hit)hit.status='canceled';h.state.orders=h.state.orders.filter(o=>o.id!==id);};
 return h;
}
test('the owner can cancel a broker stop Trade Review never placed, and it is audited and confirmed from the broker',async()=>{
 const h=foreignHarness();try{
  const result=await h.service().cancelBrokerStop({symbol:'ARCC',brokerOrderId:'ext-arcc-1'});
  assert.deepEqual(result.cancel,{requested:true,confirmed:true});
  assert.equal(result.brokerStop.status,'canceled');assert.equal(result.brokerStop.type,'trailing_stop');
  assert.equal(result.brokerStop.clientOrderId,undefined,'the client id is the server\'s key, not display data');
  const deletes=h.calls.filter(c=>c.method==='DELETE');assert.equal(deletes.length,1);assert.equal(deletes[0].privileged,true);
  const audit=await h.db.prepare("SELECT action,intent_id FROM trade_operator_actions WHERE id='cancel-broker-stop:ext-arcc-1'").first();
  assert.deepEqual({...audit},{action:'cancel_broker_stop',intent_id:null});
  assert.equal(h.writes().length,0,'cancelling places nothing');
  // Once gone it cannot be named again.
  await assert.rejects(h.service().cancelBrokerStop({symbol:'ARCC',brokerOrderId:'ext-arcc-1'}),e=>e.code==='NOT_FOUND');
 }finally{h.close();}
});
test('an unconfirmed broker-stop cancel says so and may be re-sent while the order is still working',async()=>{
 const h=foreignHarness();h.state.onCancel=()=>{};try{
  const first=await h.service().cancelBrokerStop({symbol:'ARCC',brokerOrderId:'ext-arcc-1'});
  assert.deepEqual(first.cancel,{requested:true,confirmed:false});
  await h.service().cancelBrokerStop({symbol:'ARCC',brokerOrderId:'ext-arcc-1'});
  assert.equal(h.calls.filter(c=>c.method==='DELETE').length,2,'no reconciler watches this order, so the tap is the only retry');
  assert.equal((await h.db.prepare("SELECT COUNT(*) n FROM trade_operator_actions WHERE action='cancel_broker_stop'").first()).n,1);
 }finally{h.close();}
});
test('the broker-stop cancel refuses one leg of an exit pair, a buy-side stop, another symbol and an unheld holding',async()=>{
 for(const [order,symbol,code] of [
  [foreignStop({order_class:'oco',type:'stop'}),'ARCC','NOT_FOUND'],
  [foreignStop({side:'buy'}),'ARCC','NOT_FOUND'],
  [foreignStop({type:'limit',limit_price:'25'}),'ARCC','NOT_FOUND'],
  [foreignStop({status:'pending_cancel'}),'ARCC','NOT_FOUND'],
  [foreignStop({symbol:'AAPL'}),'ARCC','NOT_FOUND'],
  [foreignStop(),'MSFT','NOT_HELD']]){
  const h=foreignHarness(order);try{
   await assert.rejects(h.service().cancelBrokerStop({symbol,brokerOrderId:order.id}),e=>e.code===code,`${JSON.stringify(order).slice(0,80)} -> ${code}`);
   assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
  }finally{h.close();}
 }
 const h=foreignHarness();try{
  for(const input of [{symbol:'ARCC'},{symbol:'ARCC',brokerOrderId:'ext-arcc-1',qty:'2'},{symbol:'arcc',brokerOrderId:'ext-arcc-1'},{symbol:'ARCC',brokerOrderId:'../x'}])
   await assert.rejects(h.service().cancelBrokerStop(input),e=>e.code==='INVALID_OPERATOR_ACTION');
  assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
 }finally{h.close();}
});
test('a stop Trade Review placed cannot be cancelled through the broker-stop path, only its reviewed one',async()=>{
 const h=harness();try{
  await h.service().activate();const first=await h.service().create(payload()),submitted=await h.service().decide(first.intent.id,{decision:'approve',payloadHash:first.intent.payloadHash});
  Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'99'});h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'99'}];await h.service().reconcileAll();
  const child=(await h.service().maintainProtection()).protection,stop=h.state.sent.get(child.clientOrderId);
  assert.ok(stop&&stop.type==='stop');
  await assert.rejects(h.service().cancelBrokerStop({symbol:'AAPL',brokerOrderId:stop.id}),e=>e.code==='REVIEWED_STOP');
  assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
 }finally{h.close();}
});

// ---- Short selling (2026-12-15) ----
const shortCard=()=>({order:{symbol:'AAPL',side:'short',qty:'2',limitPrice:'99.99',timeInForce:'day'},protection:{type:'stop',stopPrice:'102.00',timeInForce:'gtc',extendedHours:false},
 rationale:'Synthetic short thesis.',risk:'Unbounded upside risk.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]});
test('the owner\'s Enable shorting tap writes 2x, requires Alpaca to confirm, and is recorded',async()=>{
 const h=harness();try{
  await h.service().activate();
  let status=await h.service().status();
  assert.equal(status.shorting.enabled,false);assert.equal(status.shorting.grossPercent,20);assert.equal(status.shorting.minimumEquity,2100);
  const result=await h.service().enableShorting();
  assert.equal(result.trading.shorting.enabled,true);assert.equal(result.trading.enabled,true,'2x after the owner tap must not block trading');
  assert.equal(h.calls.filter(c=>c.method==='PATCH-SHORTING').length,1);
  assert.equal(h.state.config.max_margin_multiplier,'2');
  // Idempotent: a second tap writes nothing.
  await h.service().enableShorting();assert.equal(h.calls.filter(c=>c.method==='PATCH-SHORTING').length,1);
  // Turning it off is the cash-only tap, and works with the shorting row present.
  await h.service().activate();status=await h.service().status();
  assert.equal(h.state.config.max_margin_multiplier,'1');assert.equal(status.shorting.enabled,false);assert.equal(status.enabled,true);
 }finally{h.close();}
});
test('if Alpaca does not report shorting enabled, the account is put straight back to cash-only',async()=>{
 const h=harness({brokerAllowsShorting:false});try{
  await h.service().activate();
  await assert.rejects(h.service().enableShorting(),error=>error.activationDiagnostic?.code==='SHORTING_NOT_CONFIRMED');
  assert.equal(h.state.config.max_margin_multiplier,'1');assert.equal(h.state.config.no_shorting,true);
  const status=await h.service().status();assert.equal(status.shorting.activated,false);assert.equal(status.enabled,true);
 }finally{h.close();}
});
test('shorting cannot be switched on before cash-only activation or below Alpaca\'s $2,000 floor',async()=>{
 const h=harness();try{
  await assert.rejects(h.service().enableShorting(),error=>error.activationDiagnostic?.code==='ACTIVATION_REQUIRED');
  // Even with the broker already at cash-only settings, the app's own
  // cash-only activation must come first.
  h.state.config={max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0};
  await assert.rejects(h.service().enableShorting(),error=>error.activationDiagnostic?.code==='ACTIVATION_REQUIRED');
  await h.service().activate();h.state.account.equity='1999.99';
  await assert.rejects(h.service().enableShorting(),error=>error.activationDiagnostic?.code==='SHORT_EQUITY');
  assert.equal(h.calls.filter(c=>c.method==='PATCH-SHORTING').length,0);
 }finally{h.close();}
});
test('a 2x account nobody activated here is still refused: only the owner tap admits it',async()=>{
 const h=harness();try{
  await h.service().activate();
  h.state.config={...h.state.config,max_margin_multiplier:'2',no_shorting:false};
  const status=await h.service().status();assert.equal(status.enabled,false);assert.equal(status.requiresCashOnlyActivation,true);
 }finally{h.close();}
});
test('an approved short goes to Alpaca as a SELL and its fill gets the approved BUY-stop at once',async()=>{
 const h=harness();try{
  await h.service().activate();await h.service().enableShorting();
  const saved=await h.service().create(shortCard());
  const submitted=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  const posts=h.calls.filter(c=>c.method==='POST');assert.equal(posts.length,1);
  const sent=h.state.sent.get(submitted.intent.clientOrderId);assert.equal(sent.side,'sell');assert.equal(sent.qty,'2');assert.equal(sent.limit_price,'99.99');
  Object.assign(sent,{status:'filled',filled_qty:'2',filled_avg_price:'99.99'});
  h.state.positions=[{symbol:'AAPL',qty:'-2',qty_available:'-2',market_value:'-200'}];h.state.account.short_market_value='-200';
  await h.service().reconcileAll();
  const stops=[...h.state.sent.values()].filter(order=>order.type==='stop');
  assert.equal(stops.length,1,'the short was left without its stop');
  assert.equal(stops[0].side,'buy');assert.equal(stops[0].qty,'2');assert.equal(stops[0].stop_price,'102.00');assert.equal(stops[0].time_in_force,'gtc');
  await h.service().maintainProtection();assert.equal(h.calls.filter(c=>c.method==='STOP').length,1);
  // With the short open and protected, trading stays enabled and a cover of
  // the shares the stop does not reserve is offered; here the stop holds all two.
  const status=await h.service().status();assert.equal(status.enabled,true);
 }finally{h.close();}
});
test('a short is refused at approval when the name is hard to borrow, and nothing is sent',async()=>{
 const h=harness({assetChanges:{easy_to_borrow:false}});try{
  await h.service().activate();await h.service().enableShorting();
  const saved=await h.service().create(shortCard());
  const result=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
  assert.equal(result.intent.state,'REJECTED');assert.equal(result.intent.reason,'NOT_SHORTABLE');
  assert.equal(h.calls.filter(c=>c.method==='POST').length,0);
 }finally{h.close();}
});

// 2026-12-23: DUK and KO filled with a protection block the unhedged desk never
// armed. That left the shared protection health failing for two weeks and every
// short and pair entry refused PROTECTION_UNRESOLVED with no short open at all.
async function staleLongHarness(){
 const h=await unhedgedHarness();h.state.account.equity='10000';await h.service().enableShorting();
 const saved=await h.service().create(payload());
 const submitted=await h.service().decide(saved.intent.id,{decision:'approve',payloadHash:saved.intent.payloadHash});
 Object.assign(h.state.sent.get(submitted.intent.clientOrderId),{status:'filled',filled_qty:'1',filled_avg_price:'100'});
 h.state.positions=[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}];
 await h.service().reconcileAll();await h.service().maintainProtection();
 return h;
}
const protectionHealth=async h=>h.db.prepare("SELECT ok,code FROM health_observations WHERE component='protection' AND subject=''").first();
test('a stale unstopped long does not block a new short when no short is open',async()=>{
 const h=await staleLongHarness();try{
  // Planted regression: an unhedged long must never fail the protection check.
  assert.deepEqual({...(await protectionHealth(h))},{ok:1,code:'OK'});
  const context=await h.service().context(['MSFT']);
  assert.ok(!context.drafting.symbols[0].shortBlockers.includes('PROTECTION_UNRESOLVED'),String(context.drafting.symbols[0].shortBlockers));
  const short=shortCard();short.order.symbol='MSFT';
  const card=await h.service().create(short);
  const sent=await h.service().decide(card.intent.id,{decision:'approve',payloadHash:card.intent.payloadHash});
  assert.equal(h.state.sent.get(sent.intent.clientOrderId).side,'sell');
 }finally{h.close();}
});
test('a failed protection monitor still blocks a new short',async()=>{
 const h=await staleLongHarness();try{
  await h.db.prepare("UPDATE health_observations SET ok=0,code='PROTECTION_UNAVAILABLE' WHERE component='protection' AND subject=''").run();
  assert.ok((await h.service().context(['MSFT'])).drafting.symbols[0].shortBlockers.includes('PROTECTION_UNRESOLVED'));
 }finally{h.close();}
});
test('an open short whose stop is gone still blocks another short',async()=>{
 const h=await staleLongHarness();try{
  const card=await h.service().create({...shortCard(),order:{...shortCard().order,symbol:'MSFT'}});
  const sent=await h.service().decide(card.intent.id,{decision:'approve',payloadHash:card.intent.payloadHash});
  Object.assign(h.state.sent.get(sent.intent.clientOrderId),{status:'filled',filled_qty:'2',filled_avg_price:'99.99'});
  h.state.positions.push({symbol:'MSFT',qty:'-2',qty_available:'-2',market_value:'-200'});h.state.account.short_market_value='-200';
  await h.service().reconcileAll();
  // The stop disappears from the broker's open orders.
  h.state.orders.length=0;
  const context=await h.service().context(['NVDA']);
  assert.ok(context.drafting.symbols[0].shortBlockers.includes('PROTECTION_UNRESOLVED'));
 }finally{h.close();}
});
test('an open short whose stop is gone blocks no long buy and no sell',async()=>{
 for(const side of ['buy','sell']){
  const h=await staleLongHarness();try{
   const card=await h.service().create({...shortCard(),order:{...shortCard().order,symbol:'MSFT'}});
   const sent=await h.service().decide(card.intent.id,{decision:'approve',payloadHash:card.intent.payloadHash});
   Object.assign(h.state.sent.get(sent.intent.clientOrderId),{status:'filled',filled_qty:'2',filled_avg_price:'99.99'});
   h.state.positions.push({symbol:'MSFT',qty:'-2',qty_available:'-2',market_value:'-200'});h.state.account.short_market_value='-200';
   await h.service().reconcileAll();h.state.orders.length=0;h.state.now+=3600000;await h.service().reconcileAll();
   const next=payload();delete next.protection;
   if(side==='sell'){next.order.side='sell';next.order.limitPrice='99.99';}
   const draft=await h.service().create(next);
   const done=await h.service().decide(draft.intent.id,{decision:'approve',payloadHash:draft.intent.payloadHash});
   assert.equal(done.intent.state,'ACKNOWLEDGED',String(done.intent.reason));
  }finally{h.close();}
 }
});
test('a filled long with no stop is retired once its shares are gone, not before',async()=>{
 const h=await staleLongHarness();try{
  const retired=async()=>h.db.prepare("SELECT reason FROM trade_protection_retirements").first();
  assert.equal(await retired(),null,'still held');
  h.state.positions=[];h.state.now+=1000;
  await h.service().maintainProtection();
  assert.equal((await retired())?.reason,'VERIFIED_FLAT_POSITION');
  assert.equal((await protectionHealth(h)).code,'OK');
 }finally{h.close();}
});
