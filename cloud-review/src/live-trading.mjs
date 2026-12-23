import { createAlpacaClient } from './alpaca.mjs';
import { ReviewError } from './errors.mjs';
import { createTradeIntentStore, buysShares, tradeOrderAmounts, normalizeTradePayload, isPairCard, pairLegs, pairSymbols, derivePairChildPayloads, PAIR_ENTRY_Z, validateProtectivePlan, validateProtectHolding, isProtectCard, intentSymbol, isRestingOrder, RESTING_POOL_LIMIT } from './trade-intents.mjs';
import { createLiveExecutionEngine } from './live-execution.mjs';
import { LIVE_POLICY, nativeProtectiveStop, nativeCoverStop, shortableAsset, CASH_ONLY_ACTIVATION_VERSION, SHORTING_ACTIVATION_VERSION, cashOnlyConfiguration, shortingConfiguration, accountSetupAccepted, eligibleLiveAccount, easternParts, livePacingAllowance, liveRestingAllowance, liveApprovalSpacingMinutes, validateLiveOrderQuote, validateLiveProtectQuote, validateLiveSnapshot,transitionInventoryAllows,WORKING_ORDER_STATES } from './live-risk.mjs';
import { activationFailure } from './activation-diagnostics.mjs';
import { createContextProofStore } from './context-proof.mjs';
import {createProtectionStore,protectedParentQty} from './protection-store.mjs';
import {createProtectionCoordinator,reviewedProtectionCoverage} from './protection.mjs';
import {cancellableProtection} from '../public/review-contract.js';
import {tradeValuation} from './position-valuation.mjs';
import {effectiveLivePolicy,publicTransition} from './transition-policy.mjs';
import {readCurrentQuotes} from './current-quotes.mjs';
import {standaloneBrokerStops,journaledClientIds} from './broker-stops.mjs';
import {createPairStore} from './pair-store.mjs';
import {computePairSignals} from './pair-signals.mjs';
import {watchlistEntry} from './pair-watchlist.mjs';
import {createReadTransport} from './market-data.mjs';

// Reconciliation and protection health are refreshed by cron. These windows
// must exceed the cron period with room for a missed run, or trading blocks
// itself between scheduled checks.
const MONITORING_MAX_AGE_MS=600000;      // 10 min, cron runs every 3
const PROTECTION_MONITOR_MAX_AGE_MS=900000; // 15 min, cron runs every 5
const OWNER='owner';
const fail=(code,status=409)=>{const error=new ReviewError(status,`Live trading is unavailable (${code}).`);error.code=code;throw error;};
const text=value=>typeof value==='string'&&value.length>0&&value.length<=512&&!/[\u0000-\u001f\u007f]/.test(value);
function instant(value){return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));}
function canonical(value){
 if(value===null||['string','boolean'].includes(typeof value))return JSON.stringify(value);
 if(typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
 if(Array.isArray(value))return '['+Array.from(value,canonical).join(',')+']';
 if(value&&Object.getPrototypeOf(value)===Object.prototype){
  const keys=Reflect.ownKeys(value);if(keys.some(key=>typeof key!=='string'||!Object.hasOwn(Object.getOwnPropertyDescriptor(value,key),'value')))fail('INVALID_PAYLOAD',400);
  return '{'+keys.sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
 }
 fail('INVALID_PAYLOAD',400);
}
function decimal(value){
 if(typeof value!=='string'||value.length>64||! /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)||!Number.isFinite(Number(value)))fail('INVALID_BROKER_DATA');
 const [whole,fraction='']=value.split('.'),tail=fraction.replace(/0+$/,'');
 return (whole==='-0'&&!tail?'0':whole)+(tail?'.'+tail:'');
}
function material({account,positions,orders}){
 if(!account||!Array.isArray(positions)||!Array.isArray(orders)||orders.length>=500)fail('INCOMPLETE_SNAPSHOT');
 const a={};
 for(const key of ['id','status','currency','trading_blocked','account_blocked','trade_suspended_by_user'])a[key]=account[key]??null;
 // Only figures that move when the account itself changes. On a margin
 // account non_marginable_buying_power and short_market_value are re-marked
 // with every price tick, so comparing them made two reads a second apart
 // differ and refused every order as ACCOUNT_CHANGED. A fill, deposit or new
 // order still shows up here as cash, a position quantity or an order row.
 for(const key of ['cash','multiplier'])a[key]=decimal(account[key]);
 const p=positions.map(value=>({symbol:value.symbol,qty:decimal(value.qty),available:decimal(value.qty_available)})).sort((a,b)=>a.symbol.localeCompare(b.symbol));
 if(new Set(p.map(value=>value.symbol)).size!==p.length)fail('INVALID_BROKER_DATA');
 const o=orders.map(value=>{
  const row={};
  for(const key of ['id','client_order_id','symbol','side','type','status','time_in_force','order_class','extended_hours','replaces','replaced_by'])row[key]=value[key]??null;
  for(const key of ['qty','filled_qty'])row[key]=decimal(value[key]);
  for(const key of ['limit_price','stop_price','trail_price','trail_percent'])row[key]=value[key]==null?null:decimal(value[key]);
  return row;
 }).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
 if(new Set(o.map(value=>value.id)).size!==o.length)fail('INVALID_BROKER_DATA');
 return canonical({account:a,positions:p,orders:o});
}
function cents(order){
 tradeOrderAmounts(order);
 const units=(value,scale)=>{const [whole,fraction='']=value.split('.');return BigInt(whole)*10n**BigInt(scale)+BigInt(fraction.padEnd(scale,'0'));};
 const product=units(order.qty,9)*units(order.limitPrice,4),divisor=100000000000n;
 return (product+divisor-1n)/divisor;
}

/** Human routes provide authentication/CSRF. This service has no scheduler that
 * approves, resumes an unclaimed approval, retries a POST, or activates itself. */
export function createLiveTradingService(env,{now=Date.now,clientFactory=createAlpacaClient,owner=OWNER,pairSignals=computePairSignals,pairTransport=createReadTransport,pairSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
 if(owner!==OWNER)fail('OWNER_REQUIRED',403);
 const time=()=>{const value=now();if(!Number.isSafeInteger(value)||value<0||value>Date.parse('9999-12-31T23:44:59.999Z'))fail('CLOCK_UNAVAILABLE',503);return value;};
 const policy=()=>effectiveLivePolicy(env,time());
 // Read from the policy rather than the env directly, so the flag and the
 // version that binds an approval can never disagree.
 const stopsRequired=()=>policy().protectionRequired!==false;
 const requirePolicy=selected=>{const current=policy();if(selected.version!==current.version)fail('POLICY_CHANGED');return current;};
 const configured=()=>Boolean(env?.DB?.prepare&&env.ALPACA_READ_MODE==='live'&&text(env.ALPACA_READ_KEY)&&text(env.ALPACA_READ_SECRET)&&text(env.ALPACA_EXPECTED_ACCOUNT_ID)&&env.ALPACA_EXPECTED_ACCOUNT_ID.length<=128);
 function gates(at){
  const reasons=[];
  if(!configured())reasons.push('Live broker configuration is incomplete.');
  if(env?.LIVE_TRADING_ENABLED!=='true')reasons.push('Live execution is disabled by deployment settings.');
  if(!instant(env?.LEGACY_WRITER_STOPPED_AT)||Date.parse(env.LEGACY_WRITER_STOPPED_AT)>at)reasons.push('The previous trading process has not been confirmed stopped.');
  return reasons;
 }
 const requireGates=()=>{if(gates(time()).length)fail('DEPLOYMENT_GATE');};
 const client=(privileged=false)=>{if(!configured())fail('NOT_CONFIGURED',503);return clientFactory({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:'live',expectedAccountId:env.ALPACA_EXPECTED_ACCOUNT_ID,allowLiveSubmission:privileged,now});};
 const store=(selected=policy())=>{if(!configured())fail('NOT_CONFIGURED',503);return createTradeIntentStore(env.DB,{owner:OWNER,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,mode:'live',policyVersion:selected.version});};
 const activation=()=>env.DB.prepare('SELECT activated_at FROM live_trading_activation WHERE account_id=? AND policy_version=?').bind(env.ALPACA_EXPECTED_ACCOUNT_ID,CASH_ONLY_ACTIVATION_VERSION).first();
 const activeRow=(row,at)=>row&&instant(row.activated_at)&&Date.parse(row.activated_at)<=at;
 // Shorting is recorded beside the cash-only activation, never instead of it.
 // The row only says the OWNER switched it on here; whether shorts can open at
 // all is decided each time from the broker's own configuration as well.
 const shortingRow=()=>env.DB.prepare('SELECT activated_at FROM live_trading_activation WHERE account_id=? AND policy_version=?').bind(env.ALPACA_EXPECTED_ACCOUNT_ID,SHORTING_ACTIVATION_VERSION).first();
 const shortingActive=async()=>Boolean(activeRow(await shortingRow(),time()));
 function safeAccount(account,active=false){return account?.id===env.ALPACA_EXPECTED_ACCOUNT_ID&&eligibleLiveAccount(account,{shortingActive:active});}

 async function criticalState(at){
  // One atomic D1 read preserves all three gates and reserves request budget for
  // persisting an uncertain broker result and rendering its final owner response.
  const [healthRows,pausedRows,issueRows]=await env.DB.batch([
   env.DB.prepare("SELECT ok,last_attempt,last_success FROM health_observations WHERE component='reconciliation' AND subject=''"),
   env.DB.prepare('SELECT paused,reason FROM live_trading_controls WHERE account_id=?').bind(env.ALPACA_EXPECTED_ACCOUNT_ID),
   env.DB.prepare("SELECT a.id FROM trade_execution_audits a WHERE a.account_id=? AND a.discrepancy=1 AND NOT EXISTS(SELECT 1 FROM trade_operator_actions o WHERE o.id='audit:'||a.id) LIMIT 1").bind(env.ALPACA_EXPECTED_ACCOUNT_ID)]);
  const health=healthRows.results[0],paused=pausedRows.results[0],issue=issueRows.results[0];
  const monitoringReady=health?.ok===1&&Number.isSafeInteger(health.last_success)&&health.last_success<=at&&at-health.last_success<=MONITORING_MAX_AGE_MS&&health.last_attempt===health.last_success;
  return {monitoringReady,paused:paused?.paused===1,executionDiscrepancy:Boolean(issue)};
 }
 async function requireCritical(){const c=await criticalState(time());if(c.paused)fail('OWNER_PAUSED');if(c.executionDiscrepancy)fail('EXECUTION_DISCREPANCY');if(!c.monitoringReady)fail('RECONCILIATION_STALE');}
 async function recordReconciliation(ok){const at=time();await env.DB.prepare(`INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures)
  VALUES('reconciliation','',?,?,?, ?,?) ON CONFLICT(component,subject) DO UPDATE SET ok=excluded.ok,code=excluded.code,last_attempt=excluded.last_attempt,
  last_success=CASE WHEN excluded.ok=1 THEN excluded.last_attempt ELSE last_success END,failures=CASE WHEN excluded.ok=1 THEN 0 ELSE failures+1 END WHERE last_attempt<=excluded.last_attempt`)
  .bind(ok?1:0,ok?'OK':'RECONCILIATION_FAILED',at,ok?at:null,ok?0:1).run();}

 const protectionStore=()=>createProtectionStore(env.DB,{owner:OWNER,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,now});
 async function protectionState(orders,positions){
  const {health,parents,children}=await protectionStore().coverageSnapshot();
  const coverage=reviewedProtectionCoverage(parents,children,orders),at=time();
  const fresh=health?.ok===1&&Number.isSafeInteger(health.last_success)&&health.last_success<=at&&at-health.last_success<=PROTECTION_MONITOR_MAX_AGE_MS&&health.last_attempt===health.last_success;
  // A short's stop is judged on its own. Legacy long ranges left unresolved by
  // the owner's unhedged choice must not block shorts, and an unprotected short
  // must block new shorts whatever the longs look like. The monitor's health
  // row is shared, so a pass that finished and found only a coverage gap
  // (PROTECTION_UNRESOLVED) still counts as monitored; the shorts' own coverage
  // is recomputed here. A record with no open short behind it is history.
  const monitored=fresh||(health?.ok===0&&health.code==='PROTECTION_UNRESOLVED'&&Number.isSafeInteger(health.last_attempt)&&health.last_attempt<=at&&at-health.last_attempt<=PROTECTION_MONITOR_MAX_AGE_MS);
  const open=positions&&new Set(positions.filter(p=>String(p.qty).startsWith('-')).map(p=>p.symbol));
  const shortParents=parents.filter(p=>p?.payload?.order?.side==='short'&&(!open||open.has(p.payload.order.symbol)));
  const shortCoverage=reviewedProtectionCoverage(shortParents,children,orders);
  return {...coverage,protectionReady:fresh&&coverage.coverageReady,shortProtectionReady:monitored&&shortCoverage.coverageReady};
 }
 function protectionCoordinator(){
  const transport=client(true);
  const broker={...transport,async snapshotProtection(symbol){
   const started=time(),read=async()=>{const [account,positions,orders]=await Promise.all([transport.getAccount(),transport.getPositions(),transport.getOrders()]);return {account,positions,orders};};
   const before=await read(),[configuration,clock,asset]=await Promise.all([transport.getAccountConfiguration(),transport.getClock(),transport.getAsset(symbol)]),after=await read();
   if(material(before)!==material(after))fail('ACCOUNT_CHANGED');
   return {...after,configuration,clock,asset,capturedAt:new Date(started).toISOString(),mode:'live',coherent:true};
  }};
  return createProtectionCoordinator({db:env.DB,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,owner:OWNER,broker,now,claimNewProtection:stopsRequired(),
   async acceptAccount(account,configuration){const active=await shortingActive();return eligibleLiveAccount(account,{shortingActive:active})&&accountSetupAccepted(configuration,{shortingActive:active});},
   async canSubmit(child){requireGates();if(!activeRow(await activation(),time()))fail('ACTIVATION_REQUIRED');const issue=await env.DB.prepare("SELECT a.id FROM trade_execution_audits a WHERE a.intent_id=? AND a.discrepancy=1 AND NOT EXISTS(SELECT 1 FROM trade_operator_actions o WHERE o.id='audit:'||a.id) LIMIT 1").bind(child.parentId).first();if(issue)fail('EXECUTION_DISCREPANCY');}});
 }
 async function maintainProtection(){if(!configured())return {processed:false,protection:null,healthy:false,unresolvedProtection:1};return protectionCoordinator().maintain();}
 // A confirmed buy fill is the moment the position becomes exposed. Waiting for
 // the five-minute protection cron leaves it with neither a stop nor a target
 // for up to five minutes, which is most of a day trade. This attaches the exit
 // immediately instead; the cron stays exactly as it was and remains the
 // fallback, so a failure here costs latency and never coverage. It is
 // best-effort by construction: the durable approval result must never depend
 // on it, so every outcome is swallowed.
 async function attachExitNow(intent){
  if(!['buy','short'].includes(intent?.payload?.order?.side)||!(intent.filledQty>0))return;
  try{await maintainProtection();}catch{/* The cron reattempts on its own schedule. */}
 }
 async function cancelProtection(id,input){
  exactInput(input,['payloadHash','protectionId']);const intent=await owned(id,input.payloadHash),coordinator=protectionCoordinator();
  let child=await coordinator.store.get(input.protectionId);if(!child||child.parentId!==id)fail('NOT_FOUND',404);
  if(!['FILLED','CANCELED','EXPIRED','REJECTED'].includes(child.state))child=await coordinator.reconcile(child);
  if(['FILLED','CANCELED','EXPIRED','REJECTED'].includes(child.state))return {intent,protection:safeChild(child),cancel:{requested:false,confirmed:child.state==='CANCELED'},trading:await status()};
  // A child whose trigger no longer matches its approval sits in UNKNOWN, and
  // UNKNOWN used to be uncancellable -- so NEE's mismatched stop deadlocked the
  // account: the order could not be accepted, could not be cancelled, could not
  // be retired, its shares stayed reserved so the position could not even be
  // sold, and protectionReady blocked every buy for nine days. Cancelling an
  // order that does not match what the owner approved only ever REMOVES an
  // unapproved order, so the owner may do it once a lookup has actually found
  // that order and named the mismatch.
  if(!cancellableProtection(child)||!child.brokerOrderId)fail('UNRESOLVED_ORDER');
  const claimed=await env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id')
   .bind('cancel-protection:'+child.id,env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,id,'cancel_protection','Explicit cancellation of the reviewed protective child.',intent.payloadHash,new Date(time()).toISOString()).first();
  if(claimed){try{await client(true).cancelOrder(child.brokerOrderId);}catch{/* A lost cancellation response is reconciled, never blindly retried. */}}
  child=await coordinator.reconcile(child);
  return {intent,protection:safeChild(child),cancel:{requested:Boolean(claimed),confirmed:child.state==='CANCELED'},trading:await status()};
 }
 // The owner's way out of a stop Trade Review never placed (see broker-stops).
 // Everything is re-read live at the moment of the tap -- the holding, the
 // order and the journal -- so a stale screen cannot name an order that has
 // since changed, and a reviewed stop cannot be routed around its own path.
 // Cancelling only ever REMOVES an order; it places nothing. The cancel is
 // re-sent on each tap while the order is still verified working, because a
 // DELETE that lost its response would otherwise leave the owner no retry: no
 // reconciler watches an order the journal does not know.
 async function cancelBrokerStop(input){
  exactInput(input,['brokerOrderId','symbol']);
  if(typeof input.symbol!=='string'||!/^[A-Z][A-Z0-9.-]{0,14}$/.test(input.symbol)||typeof input.brokerOrderId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(input.brokerOrderId))fail('INVALID_OPERATOR_ACTION',400);
  const read=client(),[positions,orders]=await Promise.all([read.getPositions(),read.getOrders()]);
  const held=positions.find(p=>p.symbol===input.symbol);if(!held||!(Number(held.qty)>0))fail('NOT_HELD',404);
  const candidate=standaloneBrokerStops(orders,input.symbol).find(stop=>stop.id===input.brokerOrderId);
  if(!candidate)fail('NOT_FOUND',404);
  if((await journaledClientIds(env.DB,[candidate.clientOrderId])).size)fail('REVIEWED_STOP');
  const {clientOrderId,...stop}=candidate;
  await env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
   .bind('cancel-broker-stop:'+stop.id,env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,null,'cancel_broker_stop',`Owner cancelled a ${stop.type} on ${input.symbol} that Trade Review did not place.`,null,new Date(time()).toISOString()).run();
  try{await client(true).cancelOrder(stop.id);}catch{/* Confirmed below from the broker, not from this response. */}
  let brokerStatus=null;try{brokerStatus=(await read.getOrderByClientId(clientOrderId))?.status??null;}catch{}
  return {symbol:input.symbol,brokerStop:{...stop,status:brokerStatus??stop.status},cancel:{requested:true,confirmed:brokerStatus==='canceled'},trading:await status()};
 }
 function safeChild(c){return Object.fromEntries(['id','parentId','parentPayloadHash','symbol','qty','stopPrice','takeProfitPrice','state','filledQty','filledAveragePrice','lastFillAt','reservedQty','brokerStatus','reason','createdAt','updatedAt','dispatchStartedAt'].map(k=>[k,c[k]]));}
 // The protection block is a safety default, not a verdict. Any cause can
 // trigger it -- a cancelled stop, a broker rejection, a lookup that never
 // resolved -- and while it holds, NOTHING can be bought on the account. The
 // owner must be able to say "I know, these shares are unprotected, let me
 // trade anyway" without being forced to sell a position to get there. It
 // retires only ranges whose children are all terminal, because a range whose
 // stop may still be live at the broker is not a thing to quietly forget; the
 // caller is told exactly what was cleared and what was not.
 async function overrideProtectionBlock(input){
  if(!input||Object.keys(input).sort().join(',')!=='acknowledge'||input.acknowledge!==true)fail('INVALID_REQUEST',400);
  await requireEnabled();
  const coordinator=protectionCoordinator();
  const parents=await coordinator.store.listParents(),children=await coordinator.store.list();
  const TERMINAL_STATES=new Set(['FILLED','CANCELED','EXPIRED','REJECTED']);
  const unresolved=parents.filter(p=>{
   const rows=children.filter(c=>c.parentId===p.id);
   const covered=rows.filter(c=>['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(c.state)).reduce((n,c)=>n+Number(c.qty)-Number(c.filledQty),0);
   return covered!==Math.floor(Number(protectedParentQty(p)));
  });
  const cleared=[],held=[];
  for(const p of unresolved){
   const rows=children.filter(c=>c.parentId===p.id);
   const symbol=intentSymbol(p.payload);
   if(rows.length&&rows.every(c=>TERMINAL_STATES.has(c.state))){
    await env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
     .bind('override-protection:'+p.id,env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,p.id,'override_protection_block','Owner accepted an unprotected position to resume buying.',p.payloadHash,new Date(time()).toISOString()).run();
    if(await coordinator.store.retire(p,{reason:'OWNER_OVERRODE_BLOCK'}))cleared.push(symbol);else held.push(symbol);
   } else held.push(symbol);
  }
  await coordinator.maintain().catch(()=>{});
  return {cleared,held,trading:await status()};
 }
 async function status(){
  const at=time(),blockReasons=gates(at);let shorting={activated:false,brokerEnabled:false,configured:false,enabled:false},requiresCashOnlyActivation=true,critical={monitoringReady:false,paused:false,executionDiscrepancy:false},protection={protectionReady:false,unresolvedProtection:0};
  if(configured()){
   try{
    critical=await criticalState(at);protection=await protectionState();
    if(critical.paused)blockReasons.push('The owner paused new live submissions.');
    if(!critical.monitoringReady)blockReasons.push('Fresh successful broker reconciliation is required.');
    if(critical.executionDiscrepancy)blockReasons.push('An execution discrepancy requires explicit review.');
    const read=client(),[account,configuration,row,shortRow]=await Promise.all([read.getAccount(),read.getAccountConfiguration(),activation(),shortingRow()]);
    const active=Boolean(activeRow(shortRow,at));
    if(!safeAccount(account,active))blockReasons.push('The live account is ineligible or its identity could not be verified.');
    requiresCashOnlyActivation=!activeRow(row,at)||!accountSetupAccepted(configuration,{shortingActive:active});
    shorting={activated:active,brokerEnabled:account?.shorting_enabled===true,configured:shortingConfiguration(configuration)};
    shorting.enabled=shorting.activated&&shorting.brokerEnabled&&shorting.configured;
    if(requiresCashOnlyActivation)blockReasons.push('Explicit cash-only activation is required for this policy.');
   }catch{blockReasons.push('Fresh broker settings or activation evidence are unavailable.');}
  }
  const selected=policy(),transition=publicTransition(selected);
  return {...critical,...protection,protectionRequired:stopsRequired(),configured:configured(),enabled:blockReasons.length===0,mode:'live',accountLabel:'Existing Alpaca live account',policyVersion:selected.version,blockReasons,requiresCashOnlyActivation,shorting:{...shorting,grossPercent:selected.shortGrossPercent,minimumEquity:selected.shortMinimumEquity},
   limits:Object.fromEntries(['grossPercent','namePercent','sectorPercent','dailyTurnoverPercent','slicePercent','minIntervalMinutes'].map(key=>[key,selected[key]])),...(transition?{transition}:{}),checkedAt:new Date(time()).toISOString()};
 }
 async function requireEnabled(){const trading=await status();if(!trading.enabled)fail('ACTIVATION_REQUIRED');return trading;}
 async function activate(){
  let stage='PREFLIGHT';
  try{
  requireGates();const read=client(),[account,configuration,row,shortRow]=await Promise.all([read.getAccount(),read.getAccountConfiguration(),activation(),shortingRow()]);
  // Open shorts stay eligible once shorting was activated: this tap is also
  // how the owner turns shorting OFF, and that must work with shorts still open.
  const active=Boolean(activeRow(shortRow,time()));
  if(!safeAccount(account,active))fail('ACCOUNT_INELIGIBLE');
  if(activeRow(row,time())&&cashOnlyConfiguration(configuration)){await reconcileAll();stage='STATUS';return {trading:await status()};}
  requireGates();
  // Only this explicit human action can obtain the fixed configuration writer.
  stage='CONFIGURATION_WRITE';await client(true).setCashOnlyConfiguration();
  stage='VERIFY';
  const [verified,config]=await Promise.all([read.getAccount(),read.getAccountConfiguration()]);
  if(!safeAccount(verified,active)||!cashOnlyConfiguration(config))fail('CASH_ONLY_NOT_CONFIRMED');
  requireGates();const at=new Date(time()).toISOString();
  stage='PERSIST';
  await env.DB.prepare('INSERT INTO live_trading_activation(account_id,policy_version,activated_at) VALUES(?,?,?) ON CONFLICT(account_id,policy_version) DO UPDATE SET activated_at=excluded.activated_at').bind(env.ALPACA_EXPECTED_ACCOUNT_ID,CASH_ONLY_ACTIVATION_VERSION,at).run();
  await reconcileAll();stage='STATUS';return {trading:await status()};
  }catch(error){throw activationFailure(stage,error);}
 }
 // The owner's "Enable shorting" tap. Requires the cash-only activation first,
 // writes the one fixed shorting configuration, then requires Alpaca to report
 // shorting_enabled. If it does not, the account is put straight back to
 // cash-only: a 2x multiplier with no shorting to show for it is margin with no
 // purpose, and leaving it would also block every trade here until undone.
 // Turning shorting OFF is the existing cash-only activation, which writes 1x
 // and no_shorting back; the row below then admits nothing, because shorts
 // also require the shorting configuration itself.
 async function enableShorting(){
  let stage='PREFLIGHT';
  try{
   requireGates();const read=client(),[account,configuration,row,shortRow]=await Promise.all([read.getAccount(),read.getAccountConfiguration(),activation(),shortingRow()]);
   const at=time(),active=Boolean(activeRow(shortRow,at));
   if(!safeAccount(account,active)||!activeRow(row,at))fail('ACTIVATION_REQUIRED');
   if(!accountSetupAccepted(configuration,{shortingActive:active}))fail('ACTIVATION_REQUIRED');
   // Alpaca's own floor; new shorts additionally need shortMinimumEquity.
   if(!(Number(decimal(account.equity))>=2000))fail('SHORT_EQUITY');
   if(active&&shortingConfiguration(configuration)&&account.shorting_enabled===true){stage='STATUS';return {trading:await status()};}
   stage='CONFIGURATION_WRITE';await client(true).setShortingConfiguration();
   stage='VERIFY';
   const [verified,config]=await Promise.all([read.getAccount(),read.getAccountConfiguration()]);
   if(!(shortingConfiguration(config)&&verified?.shorting_enabled===true&&verified.id===env.ALPACA_EXPECTED_ACCOUNT_ID)){
    try{await client(true).setCashOnlyConfiguration();}catch{/* Status will show the account needs its cash-only tap. */}
    fail('SHORTING_NOT_CONFIRMED');
   }
   requireGates();stage='PERSIST';
   await env.DB.prepare('INSERT INTO live_trading_activation(account_id,policy_version,activated_at) VALUES(?,?,?) ON CONFLICT(account_id,policy_version) DO UPDATE SET activated_at=excluded.activated_at').bind(env.ALPACA_EXPECTED_ACCOUNT_ID,SHORTING_ACTIVATION_VERSION,new Date(time()).toISOString()).run();
   stage='STATUS';return {trading:await status()};
  }catch(error){throw activationFailure(stage,error);}
 }
 async function pacing(intent,snapshot,at){
  const day=easternParts(at).date,equity=decimal(snapshot.account.equity);
  if(Number(equity)<=0)fail('INVALID_BROKER_DATA');
  // UTC range bounds the query; ET date comparison handles DST without assuming
  // midnight is always the same UTC hour. Include all owners and policy versions.
  const start=new Date(Date.parse(day+'T00:00:00.000Z')).toISOString(),end=new Date(Date.parse(day+'T00:00:00.000Z')+2*86400000).toISOString();
  // D1 executes a batch in order: the immutable daily reference is inserted
  // before it and both bounded fill histories are read in the same transaction.
  const [,referenceRows,rows,claudeRows,protective,restingFills,restingOpen,pairOpen]=await env.DB.batch([
   env.DB.prepare("INSERT INTO live_daily_reference(account_id,mode,trading_date,reference_equity,captured_at) VALUES(?,'live',?,?,?) ON CONFLICT(account_id,mode,trading_date) DO NOTHING").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,day,equity,snapshot.capturedAt),
   env.DB.prepare("SELECT reference_equity FROM live_daily_reference WHERE account_id=? AND mode='live' AND trading_date=?").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,day),
   // The daily turnover allowance paces CLAUDE's churn. Orders the owner wrote
   // themselves are approved one by one by a human and are outside it: they
   // neither consume the allowance nor are capped by it.
   env.DB.prepare("SELECT payload,approved_at,resting,filled_qty,filled_average_price,filled_notional_cents,(SELECT MAX(CAST(a.notional_cents AS INTEGER)) FROM trade_execution_audits a WHERE a.intent_id=trade_intents.id) AS audited_cents FROM trade_intents WHERE account_id=? AND mode='live' AND client_order_id IS NOT NULL AND (EXISTS(SELECT 1 FROM claude_trade_receipts c WHERE c.intent_id=trade_intents.id) OR json_extract(trade_intents.payload,'$.pairLeg.pairId') IS NOT NULL) AND (state!='REJECTED' OR filled_qty>0 OR EXISTS(SELECT 1 FROM trade_execution_audits a WHERE a.intent_id=trade_intents.id AND CAST(a.notional_cents AS INTEGER)>0)) AND id!=? AND approved_at>=? AND approved_at<? ORDER BY approved_at DESC LIMIT 500").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,intent.id,start,end),
   // A pair child is Claude-originated through its parent, so it counts too.
   env.DB.prepare("SELECT 1 AS present FROM claude_trade_receipts WHERE intent_id=? UNION ALL SELECT 1 FROM trade_intents WHERE id=? AND json_extract(payload,'$.pairLeg.pairId') IS NOT NULL LIMIT 1").bind(intent.id,intent.id),
   env.DB.prepare('SELECT filled_notional_cents,last_fill_at FROM trade_protective_orders WHERE account_id=? AND filled_qty>0 AND last_fill_at>=? AND last_fill_at<? LIMIT 500').bind(env.ALPACA_EXPECTED_ACCOUNT_ID,start,end),
   // A resting order is charged on the Eastern day it filled, which is not its
   // approval day, so this is keyed on the first observed fill rather than on
   // approval. Both reads cover every resting order regardless of who wrote it:
   // the budget bounds resting capital, not only Claude's share of it.
   env.DB.prepare("SELECT payload,filled_at,filled_qty,filled_average_price,filled_notional_cents,(SELECT MAX(CAST(a.notional_cents AS INTEGER)) FROM trade_execution_audits a WHERE a.intent_id=trade_intents.id) AS audited_cents FROM trade_intents WHERE account_id=? AND mode='live' AND resting=1 AND filled_at IS NOT NULL AND filled_at>=? AND filled_at<? AND id!=? ORDER BY filled_at DESC LIMIT 100").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,start,end,intent.id),
   env.DB.prepare("SELECT payload FROM trade_intents WHERE account_id=? AND mode='live' AND resting=1 AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') AND id!=? LIMIT ?").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,intent.id,RESTING_POOL_LIMIT+2),
   // Open pair rows ride in this batch so supplying pair context costs no extra D1 invocation.
   pairStore().listOpenStatement()
  ]);
  const reference=referenceRows.results[0];
  if(rows.results.length>=500)fail('PACING_HISTORY_INCOMPLETE');
  let used=0n,lastApprovalAt=null;
  for(const row of rows.results){
   if(!instant(row.approved_at))fail('PACING_HISTORY_INVALID');
   const approved=Date.parse(row.approved_at);if(easternParts(approved).date!==day)continue;
   if(approved>at)fail('PACING_HISTORY_INVALID');
   if(row.filled_qty>0&&row.filled_average_price===null&&row.audited_cents===null)fail('PACING_HISTORY_UNVERIFIED');
   const reviewed=cents(JSON.parse(row.payload).order),observed=row.filled_notional_cents===null?0n:BigInt(row.filled_notional_cents),audited=BigInt(row.audited_cents??0),actual=observed>audited?observed:audited;
   // A resting order never competed for same-session capacity, so it is not
   // charged here. It still counts as an approval for spacing purposes.
   if(row.resting!==1)used+=actual>reviewed?actual:reviewed;
   if(lastApprovalAt===null||approved>Date.parse(lastApprovalAt))lastApprovalAt=row.approved_at;
  }
  if(protective.results.length>=500)fail('PACING_HISTORY_INCOMPLETE');
  // Protective stop fills are involuntary exits, not discretionary turnover.
  // Charging them against the pacing allowance let one triggered stop consume
  // hours of drafting capacity on exactly the days risk was already realized,
  // so their notional is excluded from `used`. The rows are still read and
  // validated: a malformed or future-dated fill remains a hard failure, and
  // protectiveNotional is reported so the exclusion stays observable.
  let protectiveNotional=0n;
  for(const row of protective.results){if(!instant(row.last_fill_at)||Date.parse(row.last_fill_at)>at)fail('PACING_HISTORY_INVALID');if(easternParts(Date.parse(row.last_fill_at)).date===day)protectiveNotional+=BigInt(row.filled_notional_cents);}
  if(protectiveNotional>BigInt(Number.MAX_SAFE_INTEGER))fail('PACING_HISTORY_INVALID');
  if(used>BigInt(Number.MAX_SAFE_INTEGER))fail('PACING_HISTORY_INVALID');
  if(restingFills.results.length>=100||restingOpen.results.length>RESTING_POOL_LIMIT+1)fail('PACING_HISTORY_INCOMPLETE');
  let restingUsed=0n;
  for(const row of restingFills.results){
   if(!instant(row.filled_at)||Date.parse(row.filled_at)>at)fail('PACING_HISTORY_INVALID');
   if(easternParts(Date.parse(row.filled_at)).date!==day)continue;
   if(row.filled_qty>0&&row.filled_average_price===null&&row.audited_cents===null)fail('PACING_HISTORY_UNVERIFIED');
   const reviewed=cents(JSON.parse(row.payload).order),observed=row.filled_notional_cents===null?0n:BigInt(row.filled_notional_cents),audited=BigInt(row.audited_cents??0),actual=observed>audited?observed:audited;
   restingUsed+=actual>reviewed?actual:reviewed;
  }
  let restingCommitted=0n;
  for(const row of restingOpen.results)restingCommitted+=cents(JSON.parse(row.payload).order);
  if(restingUsed>BigInt(Number.MAX_SAFE_INTEGER)||restingCommitted>BigInt(Number.MAX_SAFE_INTEGER))fail('PACING_HISTORY_INVALID');
  return {referenceEquity:decimal(reference?.reference_equity),spent:Number(used)/100,protectiveSpent:Number(protectiveNotional)/100,
   restingSpent:Number(restingUsed)/100,restingCommitted:Number(restingCommitted)/100,lastApprovalAt,pacedByTurnover:claudeRows.results.length>0,pairRows:pairOpen.results};
 }
 // The journal's own record of which open broker orders it placed and still
 // owns. The risk check needs this to tell a reviewed resting order apart from
 // a foreign one, and it must never be derived from what the broker reports.
 async function protectiveExitIds(){
  const children=await protectionStore().list();
  return children.filter(child=>child.takeProfitPrice!=null&&child.clientOrderId&&
   ['CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'].includes(child.state)).map(child=>child.clientOrderId);
 }
 async function restingOrderIds(){
  const rows=await env.DB.prepare("SELECT client_order_id FROM trade_intents WHERE account_id=? AND mode='live' AND resting=1 AND client_order_id IS NOT NULL AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') ORDER BY created_at,id LIMIT ?")
   .bind(env.ALPACA_EXPECTED_ACCOUNT_ID,RESTING_POOL_LIMIT+2).all();
  if(rows.results.length>RESTING_POOL_LIMIT+1)fail('RESTING_POOL_INCONSISTENT',503);
  return rows.results.map(row=>row.client_order_id);
 }

 function engine(journal,privileged=false){
  const transport=client(privileged),selected=policy(),pair=pairHelpers();
  const broker={...transport,mode:'live',accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,
   submitLimitOrder(order){
    // Recheck immediately before entering the transport, including a policy
    // activation/expiry during awaited journal or cryptographic operations.
    if(policy().version!==selected.version){const error=new ReviewError(409,'The reviewed policy changed before dispatch.');error.code='POLICY_CHANGED';error.outcome='NOT_SUBMITTED';throw error;}
    return transport.submitLimitOrder(order);
   },
   async snapshot(symbol){
    requireGates();const started=time();
    const read=async()=>{const [account,positions,orders]=await Promise.all([transport.getAccount(),transport.getPositions(),transport.getOrders()]);return {account,positions,orders};};
    const before=await read();
    const [asset,clock,configuration]=await Promise.all([transport.getAsset(symbol),transport.getClock(),transport.getAccountConfiguration()]);
    const after=await read();
    if(material(before)!==material(after))fail('ACCOUNT_CHANGED');
    requireGates();if(!activeRow(await activation(),time()))fail('ACTIVATION_REQUIRED');
    const quotes=await readCurrentQuotes(s=>transport.getLatestQuotes(s),[symbol],time);
    return {...after,asset,quote:quotes[symbol],clock,configuration,mode:'live',capturedAt:new Date(started).toISOString(),coherent:true,writerVerified:true};
   }};
  return createLiveExecutionEngine({store:journal,broker,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,policyVersion:selected.version,protectionRequired:selected.protectionRequired!==false,now,pairLegCheck:pair.check,
   async validateSnapshot(input){const {pairRows,...pace}=await pacing(input.intent,input.snapshot,input.now);input.snapshot.pacing=pace;input.snapshot.pairContext=await pair.context(input.intent,pairRows);input.snapshot.restingClientOrderIds=await restingOrderIds();input.snapshot.protectiveExitClientOrderIds=await protectiveExitIds();input.snapshot.shortingActive=await shortingActive();if(['buy','short'].includes(input.intent.payload.order.side)){const state=await protectionState(input.snapshot.orders,input.snapshot.positions);input.snapshot.protectionReady=state.protectionReady;input.snapshot.shortProtectionReady=state.shortProtectionReady;}requireGates();await requireCritical();const at=time(),current=effectiveLivePolicy(env,at);if(input.intent.policyVersion!==current.version)fail('POLICY_CHANGED');return validateLiveSnapshot({...input,now:at,policy:current});}});
 }
 async function recoveryJournal(intent){
  if(intent.accountId!==env.ALPACA_EXPECTED_ACCOUNT_ID||intent.mode!=='live')fail('WRONG_ACCOUNT');
  return intent.owner===OWNER?store():createTradeIntentStore(env.DB,{owner:intent.owner,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,mode:'live',policyVersion:policy().version});
 }
 async function reconcileAll(){
  if(!configured())return {intents:[],audits:[]};
  try{
   const journal=store(),active=await journal.listActiveIntents(),intents=[],audits=[];
   for(const intent of active){
    const before=intent.filledQty,reconciled=await engine(await recoveryJournal(intent)).reconcile(intent.id);
    intents.push(reconciled);
    // A fill first seen by reconciliation gets the same immediate attach a fill
    // seen at approval does: a resting order that fills days later is exposed
    // in exactly the same way.
    if(reconciled?.filledQty>before)await attachExitNow(reconciled);
   }
   // Alpaca holds a GTC order for months, so the owner's approved expiry is
   // only real if this withdraws the order. The cancel is retried on every
   // cycle while the order is still open past its expiry, because a single
   // failed attempt must not silently leave the order live; withdrawing an
   // order is idempotent, unlike placing one. The audit row is written once.
   for(let index=0;index<intents.length;index++){
    const intent=intents[index];
    if(!intent?.resting||!['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(intent.state)||!intent.brokerOrderId)continue;
    if(typeof intent.restUntil!=='string'||!(Date.parse(intent.restUntil)<=time()))continue;
    await env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
     .bind(`rest-expire:${intent.id}`,env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,intent.id,'expire_resting','The approved resting expiry passed, so the order is withdrawn at the broker.',intent.payloadHash,new Date(time()).toISOString()).run();
    try{await client(true).cancelOrder(intent.brokerOrderId);}catch{/* A refused withdrawal is retried on the next cycle; the journal stays truthful either way. */}
    intents[index]=await engine(await recoveryJournal(intent)).reconcile(intent.id);
   }
   const recent=await journal.listAuditIntents({now:time(),limit:1});
   for(const intent of recent){if(intents.some(value=>value.id===intent.id))continue;const result=await engine(await recoveryJournal(intent)).audit(intent.id);audits.push({intentId:intent.id,...result.audit});}
   await recordReconciliation(true);
   // Budget-safe pair bookkeeping for the cron: no broker reads and no dispatch, only for a pair whose
   // leg the pass above just reconciled (zero extra queries otherwise). Failures never touch the
   // reconciliation result, and leg 2 is never sent from here.
   const pairs=[];
   for(const pairId of [...new Set(intents.map(value=>value?.payload?.pairLeg?.pairId).filter(Boolean))].slice(0,1)){
    try{pairs.push(await advancePair(pairId,{reads:0,dispatch:false}));}catch{/* the next pass retries */}
   }
   return {intents,audits,pairs};
  }catch(error){await recordReconciliation(false);throw error;}
 }
 function exactInput(input,keys){if(!input||Object.getPrototypeOf(input)!==Object.prototype||Reflect.ownKeys(input).length!==keys.length||keys.some(key=>!Object.hasOwn(input,key)))fail('INVALID_OPERATOR_ACTION',400);}
 async function owned(id,payloadHash){if(typeof id!=='string'||id.length>128||typeof payloadHash!=='string'||!/^[a-f0-9]{64}$/.test(payloadHash))fail('INVALID_OPERATOR_ACTION',400);const intent=await store().getIntent(id,{now:time()});if(!intent)fail('NOT_FOUND',404);if(intent.payloadHash!==payloadHash)fail('HASH_MISMATCH');return intent;}
 async function pause(input){
  exactInput(input,['paused','reason']);if(typeof input.paused!=='boolean'||!text(input.reason))fail('INVALID_OPERATOR_ACTION',400);
  if(!configured())fail('NOT_CONFIGURED',503);const at=new Date(time()).toISOString();
  await env.DB.batch([
   env.DB.prepare('INSERT INTO live_trading_controls(account_id,paused,reason,updated_at) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET paused=excluded.paused,reason=excluded.reason,updated_at=excluded.updated_at').bind(env.ALPACA_EXPECTED_ACCOUNT_ID,input.paused?1:0,input.reason,at),
   env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,action,note,created_at) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,input.paused?'pause':'resume',input.reason,at)
  ]);return {trading:await status()};
 }
 async function reconcile(id,input){
  exactInput(input,['payloadHash']);let intent=await owned(id,input.payloadHash),audit=null;
  if(['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'].includes(intent.state))intent=await engine(store()).reconcile(id);
  else if(intent.clientOrderId){const result=await engine(store()).audit(id);audit=result.audit;}
  await reconcileAll();return {intent,audit,trading:await status()};
 }
 async function recover(id,input){
  const keys=input?.action==='acknowledge_discrepancy'?['action','payloadHash','auditId','note']:['action','payloadHash','note'];exactInput(input,keys);
  if(!['verify_terminal','confirm_not_submitted','acknowledge_discrepancy'].includes(input.action)||!text(input.note))fail('INVALID_OPERATOR_ACTION',400);
  let intent=await owned(id,input.payloadHash);
  if(['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'].includes(intent.state))intent=await engine(store()).reconcile(id);
  if(input.action==='confirm_not_submitted'){const saved=await store().resolveUnsubmitted(id,{payloadHash:input.payloadHash,reviewerId:OWNER,note:input.note,now:time()});await reconcileAll();return {intent:saved,trading:await status()};}
  if(!['FILLED','CANCELED','EXPIRED','REJECTED'].includes(intent.state))fail('UNRESOLVED_ORDER');
  const result=await engine(store()).audit(id);
  if(input.action==='acknowledge_discrepancy'){
   const observation=result.audit.observation;
   const terminalOrder=observation.kind==='order'&&['FILLED','CANCELED','EXPIRED','REJECTED'].includes(observation.state);
   const localRejection=result.audit.discrepancy===false&&observation.kind==='not_submitted'&&observation.code==='LOCAL_PREFLIGHT_REJECTED';
   if(typeof input.auditId!=='string'||!/^[a-f0-9-]{36}$/.test(input.auditId)||(!terminalOrder&&!localRejection))fail('UNRESOLVED_DISCREPANCY');
   const issue=await env.DB.prepare('SELECT id,observation FROM trade_execution_audits WHERE id=? AND intent_id=? AND account_id=? AND owner=? AND discrepancy=1').bind(input.auditId,id,env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER).first();if(!issue)fail('UNRESOLVED_DISCREPANCY');
   // A fresh proven local refusal resolves only the old missing-order mistake,
   // never an actual/invalid broker contradiction. Retain both audit rows and
   // require this explicit owner action; a later read cannot acknowledge it.
   if(localRejection&&canonical(JSON.parse(issue.observation))!==canonical({kind:'missing',code:'ORDER_NOT_FOUND'}))fail('UNRESOLVED_DISCREPANCY');
  }
  await env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').bind(input.action==='acknowledge_discrepancy'?`audit:${input.auditId}`:crypto.randomUUID(),env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,id,input.action,input.note,input.payloadHash,new Date(time()).toISOString()).run();
  await reconcileAll();return {...result,trading:await status()};
 }
 async function cancel(id,input){
  exactInput(input,['payloadHash']);let intent=await owned(id,input.payloadHash);const journal=store();
  if(!intent.clientOrderId)fail('NO_BROKER_ORDER');
  intent=await engine(journal).reconcile(id);
  if(['FILLED','CANCELED','EXPIRED','REJECTED'].includes(intent.state))return {intent,cancel:{requested:false,confirmed:intent.state==='CANCELED'},trading:await status()};
  if(!['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(intent.state)||!intent.brokerOrderId)fail('UNRESOLVED_ORDER');
  const claimed=await env.DB.prepare('INSERT INTO trade_operator_actions(id,account_id,owner,intent_id,action,note,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id').bind(`cancel:${id}`,env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER,id,'cancel','Explicit owner cancellation of exact reviewed app order.',input.payloadHash,new Date(time()).toISOString()).first();
  let accepted=false,uncertain=false;if(claimed)try{accepted=(await client(true).cancelOrder(intent.brokerOrderId))?.accepted===true;}catch{uncertain=true;}
  intent=await engine(journal).reconcile(id);
  return {intent,cancel:{requested:true,accepted,uncertain,confirmed:intent.state==='CANCELED',replayed:!claimed},trading:await status()};
 }
 async function list(){
  if(!configured())return {intents:[],trading:await status()};
  await reconcileAll();const read=client(),[positions,orders,audits]=await Promise.all([read.getPositions(),read.getOrders(),
   env.DB.prepare("SELECT a.id,a.intent_id,a.observed_at,a.observation FROM trade_execution_audits a WHERE a.account_id=? AND a.owner=? AND a.discrepancy=1 AND NOT EXISTS(SELECT 1 FROM trade_operator_actions o WHERE o.id='audit:'||a.id) ORDER BY a.observed_at DESC LIMIT 25").bind(env.ALPACA_EXPECTED_ACCOUNT_ID,OWNER).all()]);
  const intents=await withOrigins(await store().listIntents({now:time(),limit:100}));let closed=[];
  const filled=intents.filter(intent=>intent.filledQty>0);
  if(filled.length)try{
   const after=new Date(Math.min(...filled.map(intent=>Date.parse(intent.createdAt)))).toISOString();
   const result=await read.getOrders({status:'closed',after,limit:500});
   if(Array.isArray(result)&&result.length<500)closed=result;
  }catch{/* Optional fill-time enrichment cannot replace the durable journal. */}
  const checkedAt=time(),candidates=[...orders,...closed];
  return {intents:intents.map(intent=>({...intent,valuation:tradeValuation(intent,{position:positions.find(p=>p.symbol===intentSymbol(intent.payload)),brokerOrder:candidates.find(order=>order?.client_order_id===intent.clientOrderId&&order?.id===intent.brokerOrderId),checkedAt})})),trading:await status(),protection:{...protectionSummary(positions,orders),...await protectionState(orders),reviewedChildren:(await protectionStore().list()).map(safeChild)},
   executionAudits:audits.results.map(row=>({id:row.id,intentId:row.intent_id,observedAt:row.observed_at,observation:JSON.parse(row.observation),discrepancy:true}))};
 }
 // ---- Pair trades -------------------------------------------------------
 // One owner approval of ONE pair parent creates two child intents in a single
 // D1 batch. Leg 1 is dispatched at once; leg 2 only after leg 1 filled in full
 // and within ten minutes of the approval. Nothing here starts a pair except
 // decide(approve) under the owner's session, and nothing trades to repair one.
 // A short's protective buy-stop is "live" only when its protection child is ACKNOWLEDGED at the broker (not merely
 // claimed, uncertain, filled or refused), is the stop the owner approved on this leg (same symbol, side, trigger) and
 // covers the leg's whole filled quantity. Leg 2 of an entry depends on this, and so does stop placement's idempotency.
 const stopProof=new Map();
 async function pairStopLive(leg1,{reuse=false}={}){
  // reuse: the leg-2 gate may trust a positive that advancePair read moments ago in this same request (a per-request
  // service instance), which keeps the leg-2 advance at its old cost. Never trusted for more than 5 s, never across requests.
  if(reuse&&time()-(stopProof.get(leg1?.id)??-Infinity)<=5000)return true;
  const need=Number(leg1?.payload?.order?.qty),stop=leg1?.payload?.protection?.stopPrice;
  if(!(need>0)||typeof stop!=='string')return false;
  const kids=await protectionStore().list(leg1.id);
  const covered=kids.filter(c=>c.state==='ACKNOWLEDGED'&&c.symbol===leg1.payload.order.symbol&&c.side==='buy'&&c.stopPrice===stop&&c.parentPayloadHash===leg1.payloadHash).reduce((n,c)=>n+Number(c.qty),0);
  if(covered>=need){stopProof.set(leg1.id,time());return true;}
  return false;
 }
 const pairStore=()=>createPairStore(env.DB,{accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,now:time});
 const TERMINAL_STATES=['FILLED','CANCELED','EXPIRED','REJECTED'],LIVE_LOOKUP_STATES=['ACKNOWLEDGED','PARTIALLY_FILLED','UNKNOWN'];
 // Leg 1 may be sent within the 300 s approval window, leg 2 within 600 s of the parent approval;
 // these mirror TRADE_INTENT_LIMITS.claimMilliseconds / pairLeg2ClaimMilliseconds.
 const PAIR_LEG1_MS=300000,PAIR_LEG2_MS=600000;
 // One request may spend about 45 of Workers Free's 50 subrequests. A leg dispatch measures about 43 (D1 + broker),
 // so a second dispatch never fits after the first: leg 1 and leg 2 are sent by separate calls.
 const PAIR_REQUEST_BUDGET=45,PAIR_DISPATCH_COST=43;
 const usd=value=>{const text=value.toString().padStart(3,'0');return `${text.slice(0,-2)}.${text.slice(-2)}`;};
 const legAsPayload=leg=>({order:leg.order,...(leg.protection?{protection:leg.protection}:{})});
 const safePair=row=>row?{id:row.id,watchlistId:row.watchlist_id,parentIntentId:row.parent_intent_id,leg1IntentId:row.leg1_intent_id,leg2IntentId:row.leg2_intent_id,
  shortSymbol:row.short_symbol,longSymbol:row.long_symbol,shortQty:row.short_qty,longQty:row.long_qty,shortFilledQty:row.short_filled_qty,longFilledQty:row.long_filled_qty,state:row.state,reason:row.reason,createdAt:row.created_at,updatedAt:row.updated_at}:null;
 // The stored parent a child names, found by its hash and re-verified by integrity.
 async function pairParent(pairLeg){
  const found=await env.DB.prepare("SELECT id FROM trade_intents WHERE owner=? AND account_id=? AND mode='live' AND payload_hash=?").bind(OWNER,env.ALPACA_EXPECTED_ACCOUNT_ID,pairLeg.parentHash).first();
  if(!found)fail('PAIR_PARENT_MISMATCH');
  const parent=await store().getIntent(found.id,{now:time()});
  if(!parent||parent.payloadHash!==pairLeg.parentHash||!isPairCard(parent.payload))fail('PAIR_PARENT_MISMATCH');
  return parent;
 }
 // Per-engine helpers. Immutable facts (the parent, a FILLED leg 1) are memoised
 // for the few awaited milliseconds of one execute(); the pair row is re-read
 // on every call so a concurrent state change still stops dispatch.
 function pairHelpers(){
  const memo={};
  const parentOf=async pl=>{if(!memo.parent||memo.parent.payloadHash!==pl.parentHash)memo.parent=await pairParent(pl);return memo.parent;};
  const check=async intent=>{
   const pl=intent?.payload?.pairLeg;if(!pl)fail('PAIR_UNVERIFIED');
   const ps=pairStore(),row=await ps.byLegIntent(intent.id);
   if(!row||row.id!==pl.pairId||(pl.leg===1?row.leg1_intent_id:row.leg2_intent_id)!==intent.id)fail('PAIR_PARENT_MISMATCH');
   const parent=await parentOf(pl),kind=parent.payload.pair.kind;
   if(parent.state!=='APPROVED'||parent.approval?.decision!=='approve'||parent.approval.reviewerId!==OWNER||parent.approval.payloadHash!==parent.payloadHash)fail('PAIR_PARENT_MISMATCH');
   if(kind==='entry'?(row.state!=='OPENING'||parent.id!==row.parent_intent_id):(row.state!=='CLOSING'||parent.payload.pair.watchlistId!==row.watchlist_id))fail('PAIR_PARENT_MISMATCH');
   let expected;try{expected=derivePairChildPayloads(parent.payload,{parentHash:parent.payloadHash,pairId:pl.pairId})[pl.leg-1];}catch{fail('PAIR_UNVERIFIED');}
   if(!expected||canonical(expected)!==canonical(intent.payload)||canonical(parent.evidence)!==canonical(intent.evidence)||intent.approval?.approvedAt!==parent.approval.approvedAt)fail('PAIR_PARENT_MISMATCH');
   if(pl.leg===2){
    if(memo.leg1!==intent.id+':'+row.leg1_intent_id){
     const first=await store().getIntent(row.leg1_intent_id,{now:time()});
     if(!first||first.payload?.pairLeg?.pairId!==pl.pairId||first.payload.pairLeg.leg!==1||first.approval?.approvedAt!==parent.approval.approvedAt)fail('PAIR_PARENT_MISMATCH');
     const need=Number(first.payload.order.qty),got=Number(first.filledQty??0);
     // Only a FILLED journal row, derived from the broker's own observation, for the FULL quantity passes.
     if(first.state==='FILLED'&&got===need&&need>0){memo.leg1=intent.id+':'+row.leg1_intent_id;memo.first=first;}
     else if(TERMINAL_STATES.includes(first.state)&&got>0)fail('PAIR_LEG1_INCOMPLETE');
     else fail('PAIR_LEG1_UNFILLED');
    }
    // The owner's rule: every short carries its buy-stop. Leg 2 of an ENTRY waits until that stop is live at the broker.
    // (An exit's cover removes the short, so it needs none.) A positive answer is memoised; a negative one never is.
    if(kind==='entry'&&memo.stopLive!==row.leg1_intent_id){
     if(!await pairStopLive(memo.first,{reuse:true}))fail('PAIR_STOP_PENDING');
     memo.stopLive=row.leg1_intent_id;
    }
   }
   return {ok:true,parentApprovedAt:parent.approval.approvedAt};
  };
  const context=async(intent,rows)=>{
   const pl=intent?.payload?.pairLeg;
   if(!pl)return {rows,intentPair:null};
   const parent=await parentOf(pl),legs=pairLegs(parent.payload),kind=parent.payload.pair.kind;
   const intentPair={pairId:pl.pairId,kind,leg:pl.leg,partnerSymbol:legs[2-pl.leg].order.symbol};
   if(kind==='entry'&&pl.leg===1)intentPair.newPairGross=usd(cents(legs[0].order)+cents(legs[1].order));
   return {rows,intentPair};
  };
  return {check,context};
 }
 // Refusals that depend on the pair book. Shared by creation and approval.
 function pairBookChecks(pair,legs,rows){
  const same=rows.filter(row=>row.watchlist_id===pair.watchlistId);
  if(pair.kind==='entry'){
   if(rows.some(row=>row.state==='ORPHAN_SHORT'))fail('ORPHAN_PAIR');
   if(same.length)fail('PAIR_ALREADY_OPEN');
   return null;
  }
  const row=same.find(value=>value.state==='OPEN');
  if(!row)fail('PAIR_NOT_OPEN');
  if(legs[0].order.symbol!==row.short_symbol||legs[1].order.symbol!==row.long_symbol||Number(legs[0].order.qty)!==Number(row.short_qty)||Number(legs[1].order.qty)!==Number(row.long_qty))fail('PAIR_EXIT_MISMATCH');
  return row;
 }
 // An exit cover is refused while a working buy order (the short's reviewed buy-stop) still reserves the short, exactly as
 // an ordinary cover is (live-risk INSUFFICIENT_SHARES). Nothing here cancels that stop: the owner cancels it with the
 // existing cancel-protection tap, then approves the exit. Checking now keeps the approval unspent.
 async function pairExitStopLive(legs){
  const symbol=legs[0].order.symbol;
  let orders;
  try{orders=await client().getOrders();}catch{fail('PAIR_UNVERIFIED',503);}
  if(!Array.isArray(orders))fail('PAIR_UNVERIFIED',503);
  if(orders.some(order=>order?.symbol===symbol&&order.side==='buy'&&WORKING_ORDER_STATES.includes(order.status)))fail('PAIR_EXIT_STOP_LIVE');
 }
 async function createPairProposal(payload,options={}){
  payload=normalizeTradePayload(payload);
  if(!isPairCard(payload))fail('INVALID_REQUEST',400);
  if(!options||Object.getPrototypeOf(options)!==Object.prototype||Object.keys(options).some(key=>!['requestKey','requestHash','contextReceiptId'].includes(key)))fail('INVALID_REQUEST_KEY',400);
  const selected=policy(),journal=store(selected);
  if(Object.hasOwn(options,'requestKey')&&await env.DB.prepare("SELECT 1 AS found FROM claude_trade_receipts WHERE owner=? AND account_id=? AND mode='live' AND request_key=?").bind(OWNER,env.ALPACA_EXPECTED_ACCOUNT_ID,options.requestKey).first()){
   const result=await journal.createPendingOnce(payload,{...options,now:time()});return {...result,trading:await status()};
  }
  const trading=await requireEnabled();
  requirePolicy(selected);if(trading.policyVersion!==selected.version)fail('POLICY_CHANGED');
  const pair=payload.pair,legs=pairLegs(payload),entry=pair.kind==='entry';
  if(entry&&!trading.shorting?.enabled)fail('SHORTING_DISABLED');
  // A pair's buy leg carries no stop of its own (the card format forbids one), so while policy demands a stop on
  // every buy it could never pass the engine. Refuse the pair now rather than strand leg 1 without its hedge.
  if(entry&&stopsRequired())fail('PAIR_STOPS_REQUIRED');
  for(const leg of legs)validateProtectivePlan(legAsPayload(leg),{required:false});
  pairBookChecks(pair,legs,await pairStore().listOpen());
  if(pair.kind==='exit')await pairExitStopLive(legs);
  if(entry){
   // Re-score the pair NOW. Reads exactly this pair's two symbols: one D1 read and one
   // snapshots call, two subrequests (budget three). Anything doubtful refuses.
   let scored;
   try{
    const entryMeta=watchlistEntry(pair.watchlistId);
    const result=await pairSignals({db:env.DB,request:pairTransport(env),now:time(),grossBudget:null,watchlist:[entryMeta]});
    scored=result.pairs.find(row=>row.id===pair.watchlistId);
   }catch{fail('PAIR_SIGNAL_GONE');}
   const z=scored?.z;
   if(!scored||scored.status!=='ok'||typeof z!=='number'||!Number.isFinite(z)||Math.abs(z)<PAIR_ENTRY_Z)fail('PAIR_SIGNAL_GONE');
   const meta=watchlistEntry(pair.watchlistId),shouldShort=z>0?meta.a:meta.b;
   if(legs[0].order.symbol!==shouldShort)fail('PAIR_SIGNAL_GONE');
  }
  await journal.listIntents({now:time(),limit:100});
  const symbols=pairSymbols(payload),legPayloads=legs.map(legAsPayload);
  const receiptPath=Object.hasOwn(options,'requestKey');
  let contextReceiptId=options.contextReceiptId,observed;
  if(receiptPath){
   if(typeof contextReceiptId!=='string')fail('CONTEXT_REQUIRED');
   const quoteReader=client(),quotes=await readCurrentQuotes(s=>quoteReader.getLatestQuotes(s),symbols,time);
   observed=symbols.map(symbol=>quotes[symbol]);
  }else{
   const fresh=await context(symbols);contextReceiptId=fresh.contextReceipt.contextReceiptId;
   observed=symbols.map(symbol=>{const q=fresh.quotes.find(row=>row.symbol===symbol);return {bp:q?.bid,ap:q?.ask,t:q?.timestamp};});
  }
  requirePolicy(selected);
  legPayloads.forEach((leg,index)=>validateLiveOrderQuote(leg,observed[index],time(),{policy:selected}));
  try{
   if(receiptPath){const result=await journal.createPendingOnce(payload,{requestKey:options.requestKey,requestHash:options.requestHash,contextReceiptId,now:time()});return {...result,trading};}
   return {intent:await journal.createPending(payload,{now:time(),contextReceiptId}),trading,created:true};
  }catch(error){
   if(error instanceof ReviewError)throw error;
   if(String(error?.message).includes('live_pending_limit'))fail('PENDING_LIMIT',429);
   fail('JOURNAL_UNAVAILABLE',503);
  }
 }
 async function decidePairApprove(intent,input,trading){
  if(Object.hasOwn(input,'restUntil'))fail('INVALID_DECISION',400);
  const selected=policy(),pair=intent.payload.pair,legs=pairLegs(intent.payload),entry=pair.kind==='entry',ps=pairStore(),journal=store(selected);
  if(entry){
   if(!trading.shorting?.enabled)fail('SHORTING_DISABLED');
   if(stopsRequired()&&!trading.protectionReady)fail('PROTECTION_UNRESOLVED');
  }
  // A pair's buy leg carries no stop of its own (the card format forbids one), so while policy demands a stop on
  // every buy it could never pass the engine. Refuse the pair now rather than strand leg 1 without its hedge.
  if(entry&&stopsRequired())fail('PAIR_STOPS_REQUIRED');
  for(const leg of legs)validateProtectivePlan(legAsPayload(leg),{required:false});
  const at=time();
  // Leg 2 may be sent up to ten minutes after approval, so the evidence must outlive that.
  if(!intent.evidence||!(Date.parse(intent.evidence.validUntil)>at+PAIR_LEG2_MS+60000))fail('PAIR_CONTEXT_EXPIRING');
  const existing=pairBookChecks(pair,legs,await ps.listOpen());
  if(!entry)await pairExitStopLive(legs);
  const pairId=entry?crypto.randomUUID():existing.id;
  const repeatNow=async()=>{const current=await journal.getIntent(intent.id,{now:time()});
   return current?.payloadHash===input.payloadHash&&current.approval?.payloadHash===input.payloadHash&&current.approval?.reviewerId===OWNER&&current.approval?.decision==='approve'?current:null;};
  let prepared;
  try{
   prepared=await journal.preparePairApproval(intent.id,{payloadHash:input.payloadHash,reviewerId:OWNER,now:at,pairId,
    lead:ctx=>entry
     ?ps.openingStatement({id:pairId,watchlistId:pair.watchlistId,parentIntentId:intent.id,leg1IntentId:ctx.leg1IntentId,leg2IntentId:ctx.leg2IntentId,
       shortSymbol:legs[0].order.symbol,longSymbol:legs[1].order.symbol,shortQty:legs[0].order.qty,longQty:legs[1].order.qty},{guard:ctx.guard})
     :ps.closingStatement(pairId,{leg1IntentId:ctx.leg1IntentId,leg2IntentId:ctx.leg2IntentId,guard:ctx.guard})});
   await env.DB.batch(prepared.statements);
  }catch(error){
   const current=await repeatNow();
   if(current)return {intent:current,pair:safePair(await ps.byParent(current.id)),trading};
   throw error;
  }
  const saved=await journal.getIntent(intent.id,{now:time()}),row=await ps.get(pairId);
  if(!saved||saved.state!=='APPROVED'||saved.approval?.approvedAt!==new Date(prepared.approvedAt).toISOString()||!row||row.leg1_intent_id!==prepared.childIds[0]||row.leg2_intent_id!==prepared.childIds[1]||row.state!==(entry?'OPENING':'CLOSING'))fail('PAIR_STATE_CHANGED');
  // Nothing is sent from this request: approving is only the atomic batch, which keeps it far inside the
  // per-invocation subrequest budget. Leg 1 is dispatched by advancePair, through the same engine and gates as any
  // order, from the owner's poll (POST /api/pairs/:id/advance, within seconds) or the minute cron (the fallback).
  return {intent:saved,pair:safePair(row),trading};
 }
 // Idempotent and safe under concurrency: every state change is an optimistic transition and
 // leg 2 can only leave APPROVED through the journal's single atomic claim.
 // reads: broker lookups of leg 1 (spaced 3 s apart, so 3 reads span about 6 s).
 // dispatch: whether leg 2 may be sent from this call (a full dispatch needs its own request budget).
 async function advancePair(pairId,{reads=1,dispatch=true}={}){
  const ps=pairStore(),journal=store();
  let row=await ps.get(pairId);
  if(!row||!['OPENING','CLOSING'].includes(row.state)||!row.leg1_intent_id||!row.leg2_intent_id)return {pair:safePair(row),action:'NONE'};
  const from=row.state,entry=from==='OPENING',orphan=entry?'ORPHAN_SHORT':'DRIFT';
  const done=async(action,to,reason)=>{const moved=to?await ps.transition(pairId,{from:[from],to,patch:{reason:reason??null}}):false;return {pair:safePair(await ps.get(pairId)),action,moved};};
  const refresh=id=>journal.getIntent(id,{now:time()});
  let leg1=await refresh(row.leg1_intent_id);
  if(!leg1)return {pair:safePair(row),action:'NONE'};
  for(let i=0;i<reads&&LIVE_LOOKUP_STATES.includes(leg1.state);i++){
   if(i>0)await pairSleep(3000);
   leg1=await engine(journal).reconcile(leg1.id);
   if(TERMINAL_STATES.includes(leg1.state))break;
  }
  let spent=0;
  if(leg1.state==='APPROVED'){
   // Never sent: the 300 second claim window passed, so nothing is, or can ever be, at the broker.
   if(time()>Date.parse(leg1.approval.approvedAt)+PAIR_LEG1_MS)return done('LEG1_NOT_SENT',entry?'CLOSED':'OPEN','LEG1_NOT_SENT');
   if(!dispatch)return {pair:safePair(row),action:'LEG1_PENDING'};
   // Leg 1 goes out here, through the same engine and gates as any order. The journal's single atomic
   // APPROVED -> SUBMITTING claim means concurrent callers produce exactly one POST; the losers see an error and wait.
   let sent=null,failure;
   try{sent=await engine(journal,true).execute(leg1.id);spent+=PAIR_DISPATCH_COST;}
   catch(error){failure=typeof error?.code==='string'?error.code:'DISPATCH_FAILED';spent+=PAIR_DISPATCH_COST;}
   leg1=sent??await refresh(leg1.id)??leg1;
   // A short leg's protective stop is NOT attached in this request: that costs about 30 more subrequests, which a
   // request that has just dispatched cannot afford. The NEXT advance places it in its own request (see below) and leg 2
   // is refused PAIR_STOP_PENDING until it is live; the protection crons place it as well.
   // A refusal is journalled on the child as terminal; anything still unsent or in flight waits for the next call.
   if(!TERMINAL_STATES.includes(leg1.state))return {pair:safePair(await ps.get(pairId)),action:leg1.state==='APPROVED'?'LEG1_PENDING':'WAIT',...(failure?{error:failure}:{}),dispatched:Boolean(sent)};
   // Only a leg 1 the POST itself returned FILLED may go on, and only if a second dispatch still fits this request's budget.
   if(leg1.state==='FILLED'&&(entry||spent+PAIR_DISPATCH_COST>PAIR_REQUEST_BUDGET))return {pair:safePair(await ps.get(pairId)),action:entry?'STOP_PENDING':'LEG2_PENDING',dispatched:true};
  }
  const q1=Number(leg1.payload.order.qty),f1=Number(leg1.filledQty??0);
  if(f1>0&&entry)await ps.recordFill(pairId,{leg:'short',filledQty:String(f1)});
  if(!TERMINAL_STATES.includes(leg1.state))return {pair:safePair(row),action:'WAIT'};
  if(f1===0)return done('LEG1_UNFILLED',entry?'CLOSED':'OPEN','LEG1_UNFILLED');
  if(leg1.state!=='FILLED'||f1<q1)return done('LEG1_PARTIAL',orphan,'LEG1_PARTIAL');
  let leg2=await refresh(row.leg2_intent_id);
  if(!leg2)return {pair:safePair(row),action:'WAIT'};
  if(entry&&leg2.state==='APPROVED'&&!await pairStopLive(leg1)){
   // Fail closed: leg 2 is never sent while the short has no live protective stop. Placing the stop is a request of its
   // own (about 30 subrequests, never beside a dispatch). If the leg-2 window lapses without one, the short is an orphan
   // the owner must look at; the */3 and */5 crons keep trying to protect it, and nothing is ever bought or covered here.
   if(time()>=Date.parse(leg2.approval.approvedAt)+PAIR_LEG2_MS)return done('STOP_NOT_PLACED',orphan,'STOP_NOT_PLACED');
   if(!dispatch||spent>0)return {pair:safePair(await ps.get(pairId)),action:'STOP_PENDING'};
   let placement;
   try{placement=await protectionCoordinator().protectHolding(leg1);}catch(error){placement={placed:false,reason:typeof error?.code==='string'?error.code:'PROTECTION_UNAVAILABLE'};}
   return {pair:safePair(await ps.get(pairId)),action:placement.placed?'STOP_PLACED':'STOP_PENDING',...(placement.placed||!placement.reason?{}:{error:placement.reason})};
  }
  if(leg2.state==='APPROVED'){
   if(time()>=Date.parse(leg2.approval.approvedAt)+PAIR_LEG2_MS)return done('LEG2_WINDOW_LAPSED',orphan,'LEG2_WINDOW_LAPSED');
   if(!dispatch)return {pair:safePair(row),action:'LEG2_PENDING'};
   try{leg2=await engine(journal,true).execute(leg2.id);}
   catch(error){return {pair:safePair(row),action:'WAIT',error:typeof error?.code==='string'?error.code:'DISPATCH_FAILED'};}
  }else if(LIVE_LOOKUP_STATES.includes(leg2.state)&&reads>0)leg2=await engine(journal).reconcile(leg2.id);
  const q2=Number(leg2.payload.order.qty),f2=Number(leg2.filledQty??0);
  if(f2>0&&entry)await ps.recordFill(pairId,{leg:'long',filledQty:String(f2)});
  if(leg2.state==='FILLED'&&f2===q2)return done('COMPLETE',entry?'OPEN':'CLOSED',null);
  if(TERMINAL_STATES.includes(leg2.state))return done('LEG2_FAILED',orphan,f2>0?'LEG2_INCOMPLETE':`LEG2_${leg2.state}`);
  return {pair:safePair(await ps.get(pairId)),action:'WAIT'};
 }
 // Reconciles pair rows against the broker's positions. It only edits the pair ledger and never trades:
 //  - a row whose legs are all flat (stop hit, manual sale, finished unwind) becomes CLOSED;
 //  - an OPEN row whose broker quantity fell below what the pair filled becomes DRIFT, so the owner is told.
 // A row touched in the last two minutes is skipped: a fill can reach the positions feed a moment after the order.
 const PAIR_DRIFT_SETTLE_MS=120000;
 async function reconcilePairDrift(rows,positionsList){
  if(!Array.isArray(positionsList))return [];
  const positions=Object.fromEntries(positionsList.map(p=>[p.symbol,p.qty])),ps=pairStore(),moved=[];
  for(const row of rows){
   if(!['OPEN','ORPHAN_SHORT','DRIFT'].includes(row.state)||time()-Date.parse(row.updated_at)<PAIR_DRIFT_SETTLE_MS)continue;
   // Flat means the broker holds NOTHING on either pair side, whatever the ledger's fill figures say.
   const shortHeld=Math.max(0,-Number(positions[row.short_symbol]??0)),longHeld=Math.max(0,Number(positions[row.long_symbol]??0)),flat=shortHeld===0&&longHeld===0;
   if(flat){if(await ps.transition(row.id,{from:[row.state],to:'CLOSED',patch:{reason:'BOTH_LEGS_FLAT'}}))moved.push({pairId:row.id,to:'CLOSED'});continue;}
   if(row.state!=='OPEN')continue;
   if(shortHeld<Number(row.short_filled_qty)||longHeld<Number(row.long_filled_qty))
    if(await ps.transition(row.id,{from:['OPEN'],to:'DRIFT',patch:{reason:'LEG_BELOW_FILLED'}}))moved.push({pairId:row.id,to:'DRIFT'});
  }
  return moved;
 }
 // Cron entry. The only read on an idle book is the pair table (indexed, one query). In-flight pairs are advanced; every
 // fifth minute, and only while a pair exists, ONE broker positions read checks the ledger for drift.
 async function advanceOpenPairs({dispatch=true,limit=3}={}){
  if(!configured())return [];
  const rows=await pairStore().listOpen(),out=[];
  for(const row of rows.filter(value=>['OPENING','CLOSING'].includes(value.state)).slice(0,limit))out.push(await advancePair(row.id,{dispatch}).catch(()=>({pair:safePair(row),action:'ERROR'})));
  if(Math.floor(time()/60000)%5===0&&rows.some(row=>['OPEN','ORPHAN_SHORT','DRIFT'].includes(row.state))){
   try{
    const fresh=await pairStore().listOpen(),moved=await reconcilePairDrift(fresh,await client().getPositions());
    for(const item of moved)out.push({pair:safePair(await pairStore().get(item.pairId)),action:'DRIFT_RECONCILED',moved:true});
   }catch{/* the next fifth minute retries; the ledger is only ever edited by confirmed reads */}
  }
  return out;
 }
 async function create(payload,options={}){
  payload=normalizeTradePayload(payload);
  if(isPairCard(payload))return createPairProposal(payload,options);
  if(!options||Object.getPrototypeOf(options)!==Object.prototype||Object.keys(options).some(key=>!['requestKey','requestHash','contextReceiptId'].includes(key)))fail('INVALID_REQUEST_KEY',400);
  const selected=policy(),journal=store(selected);
  if(Object.hasOwn(options,'requestKey')&&await env.DB.prepare("SELECT 1 AS found FROM claude_trade_receipts WHERE owner=? AND account_id=? AND mode='live' AND request_key=?").bind(OWNER,env.ALPACA_EXPECTED_ACCOUNT_ID,options.requestKey).first()){
   const result=await journal.createPendingOnce(payload,{...options,now:time()});return {...result,trading:await status()};
  }
  const trading=await requireEnabled();
  requirePolicy(selected);if(trading.policyVersion!==selected.version)fail('POLICY_CHANGED');
  const protecting=isProtectCard(payload),symbol=intentSymbol(payload);
  if(symbol===undefined)fail('INVALID_REQUEST',400); // a pair parent has no single symbol; it is not created through this path
  // A protect card is deliberately NOT gated on protectionReady. It is the
  // remedy for unresolved protection, so refusing it while protection is
  // unresolved would leave the owner no route back except selling the holding.
  if(protecting)validateProtectHolding(payload);
  else{
   validateProtectivePlan(payload,{required:stopsRequired()});
   if(stopsRequired()&&payload.order.side==='buy'&&!trading.protectionReady)fail('PROTECTION_UNRESOLVED');
  }
  await journal.listIntents({now:time(),limit:100});
  if(Object.hasOwn(options,'requestKey')){
   if(typeof options.contextReceiptId!=='string')fail('CONTEXT_REQUIRED');
   // A two-minute creation receipt does not guarantee current order eligibility.
   // Check the exact terms before saving a card; durable replays return above.
   const quoteReader=client(),quotes=await readCurrentQuotes(s=>quoteReader.getLatestQuotes(s),[symbol],time);
   requirePolicy(selected);
   if(protecting)validateLiveProtectQuote(payload,quotes[symbol],time());
   else validateLiveOrderQuote(payload,quotes[symbol],time(),{policy:selected});
   try{const result=await journal.createPendingOnce(payload,{requestKey:options.requestKey,requestHash:options.requestHash,contextReceiptId:options.contextReceiptId,now:time()});return {...result,trading};}
   catch(error){if(error instanceof ReviewError)throw error;if(String(error?.message).includes('live_pending_limit'))fail('PENDING_LIMIT',429);fail('JOURNAL_UNAVAILABLE',503);}
  }
  const freshContext=await context([symbol]);
  requirePolicy(selected);
  const quote=freshContext.quotes.find(row=>row.symbol===symbol);
  const observed={bp:quote?.bid,ap:quote?.ask,t:quote?.timestamp};
  if(protecting)validateLiveProtectQuote(payload,observed,time());
  else validateLiveOrderQuote(payload,observed,time(),{policy:selected});
  try{return {intent:await journal.createPending(payload,{now:time(),contextReceiptId:freshContext.contextReceipt.contextReceiptId}),trading,created:true};}
  catch(error){
   if(error instanceof ReviewError)throw error;
   const current=await journal.listIntents({now:time(),limit:100}),content=canonical(payload);
   const duplicate=current.find(intent=>intent.state==='PENDING'&&intent.policyVersion===selected.version&&canonical(intent.payload)===content);
   if(duplicate)return {intent:duplicate,trading,created:false};
   if(String(error?.message).includes('live_pending_limit'))fail('PENDING_LIMIT',429);
   fail('JOURNAL_UNAVAILABLE',503);
  }
 }
 async function decide(id,input){
  const decisionKeys=Object.hasOwn(input??{},'restUntil')?3:2;
  if(typeof id!=='string'||id.length>128||!input||Object.getPrototypeOf(input)!==Object.prototype||Reflect.ownKeys(input).length!==decisionKeys||!Object.hasOwn(input,'decision')||!Object.hasOwn(input,'payloadHash')||!['approve','decline'].includes(input.decision)||typeof input.payloadHash!=='string'||!/^[a-f0-9]{64}$/.test(input.payloadHash))fail('INVALID_DECISION',400);
  if(decisionKeys===3&&(input.decision!=='approve'||typeof input.restUntil!=='string'||input.restUntil.length>40))fail('INVALID_DECISION',400);
  const journal=store(),repeat=intent=>intent?.payloadHash===input.payloadHash&&intent.approval?.payloadHash===input.payloadHash&&intent.approval?.reviewerId===OWNER&&intent.approval?.decision===input.decision;
  let intent=await journal.getIntent(id,{now:time()});
  if(!intent)fail('NOT_FOUND',404);
  const protecting=isProtectCard(intent.payload);
  if(input.decision==='approve'&&intent.policyVersion!==policy().version)fail('POLICY_CHANGED');
  if(repeat(intent)){
   // Approving a protect card is only half the act: the stop still has to reach
   // the broker, and the first attempt may have failed its preflight -- a share
   // count the position could not cover, a transient read outage -- leaving a
   // durable claim and no order. Re-approving therefore retries and reports
   // that placement rather than answering with silence, which would read as
   // "no protection was placed" when the opposite may be true. Placement is
   // idempotent: an existing stop is reconciled, never duplicated.
   if(protecting&&input.decision==='approve'){
    const placement=await protectionCoordinator().protectHolding(intent);
    return {intent,protection:placement.protection?safeChild(placement.protection):null,
     placed:placement.placed,placementReason:placement.reason,trading:await status()};
   }
   if(isPairCard(intent.payload))return {intent,pair:safePair(await pairStore().byParent(intent.id)),trading:await status()};
   return {intent,trading:await status()};
  }
  // A pair parent's approval is one atomic batch that creates both children; it
  // never reaches the single-order path below. Declining it falls through and
  // declines the parent alone.
  if(input.decision==='approve'&&isPairCard(intent.payload)){
   return decidePairApprove(intent,input,await requireEnabled());
  }
  if(input.decision==='approve'){
   // The deployment and activation gates apply to a protect card exactly as to
   // any card -- it sends a live sell order to the broker. The protectionReady
   // gate does not: this card EXISTS to resolve unprotected shares, so blocking
   // it on unresolved protection would be a deadlock with no way out but
   // selling the holding.
   if(protecting){validateProtectHolding(intent.payload);await requireEnabled();}
   else{
    validateProtectivePlan(intent.payload,{required:stopsRequired()});
    const trading=await requireEnabled();
    if(stopsRequired()&&intent.payload.order.side==='buy'&&!trading.protectionReady)fail('PROTECTION_UNRESOLVED');
   }
  }
  const currentPolicy=policy();if(input.decision==='approve'&&intent.policyVersion!==currentPolicy.version)fail('POLICY_CHANGED');
  try{intent=await store(currentPolicy).decideExplicit(id,{...input,reviewerId:OWNER,now:time()});}
  catch(error){const current=await journal.getIntent(id,{now:time()});if(repeat(current))return {intent:current,trading:await status()};throw error;}
  if(input.decision==='approve'){
   // A protect card buys and sells nothing, so the execution engine -- which
   // reserves cash and claims a client order id -- has no work here and would
   // refuse the card anyway. Its stop is placed through the protective journal
   // instead, and placed NOW: the claim is only valid while the review window
   // is open, so leaving it to the cron risks an approval quietly lapsing.
   if(protecting){
    const placement=await protectionCoordinator().protectHolding(intent);
    return {intent,protection:placement.protection?safeChild(placement.protection):null,
     placed:placement.placed,placementReason:placement.reason,trading:await status()};
   }
   intent=await engine(journal,true).execute(id);await attachExitNow(intent);
  }
  return {intent,trading:await status()};
 }
 function protectionSummary(positions,orders){
  const units=value=>{if(typeof value!=='string'||!/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(value))throw Error('quantity');const [w,f='']=value.split('.');return BigInt(w)*1000000000n+BigInt(f.padEnd(9,'0'));};
  const quantity=value=>{const tail=String(value%1000000000n).padStart(9,'0').replace(/0+$/,'');return String(value/1000000000n)+(tail?'.'+tail:'');};
  return {automaticNewPositionProtection:stopsRequired(),guaranteedFill:false,positions:positions.map(p=>{
   let protectedUnits=0n,heldUnits=0n,unknown=false;const types=new Set();
   // A reviewed exit pair protects through its stop leg, which the broker
   // reports as a child of an order whose own type is 'limit'. Counting only
   // top-level stop types would report a bracketed position as uncovered.
   const exits=orders.flatMap(o=>o.side==='sell'&&o.order_class==='oco'&&Array.isArray(o.legs)?o.legs.filter(leg=>leg&&leg.stop_price!=null):[]);
   // A short is protected by BUY stops; Alpaca reports its quantity negative.
   const short=typeof p.qty==='string'&&p.qty.startsWith('-'),stopSide=short?'buy':'sell';
   try{heldUnits=units(short?p.qty.slice(1):p.qty);for(const order of [...orders,...exits].filter(o=>o.symbol===p.symbol&&o.side===stopSide&&['stop','stop_limit','trailing_stop'].includes(o.type))){
    if(!['new','accepted','partially_filled','pending_new'].includes(order.status)){unknown=true;continue;}
    const total=units(order.qty),filled=units(order.filled_qty);if(filled>total)throw Error('quantity');protectedUnits+=total-filled;types.add(order.type);
   }if(protectedUnits>heldUnits)unknown=true;}catch{unknown=true;}
   return {symbol:p.symbol,heldQty:p.qty,protectedQty:unknown?null:quantity(protectedUnits),unprotectedQty:unknown?null:quantity(heldUnits-protectedUnits),coverage:unknown?'unknown':protectedUnits===0n?'none':protectedUnits<heldUnits?'partial':'full',orderTypes:[...types].sort(),guaranteedFill:false};
  })};
 }
 async function draftingSummary({account,positions,orders,clock,configuration,active,trading,symbols,quotes,protectiveExits=[],assets={},shortProtectionReady=true},at,selected){
  const shorting=trading.shorting??{activated:false,enabled:false};
  const heldShort=new Set(positions.filter(p=>Number(decimal(p.qty))<0).map(p=>p.symbol));
  let shortExposure=0;for(const p of positions)if(heldShort.has(p.symbol))shortExposure+=Math.abs(Number(decimal(p.market_value)));
  const current=await pacing({id:''},{account,capturedAt:new Date(at).toISOString()},at),equity=Number(decimal(account.equity));
  const {referenceEquity:reference,inWindow,released,remaining,sliceMaximum}=livePacingAllowance({equity,referenceEquity:current.referenceEquity,spent:current.spent,clock,now:at,policy:selected}),buffer=Math.max(5,equity*.005);
  const rest=liveRestingAllowance({referenceEquity:reference,spent:current.restingSpent,committed:current.restingCommitted,policy:selected});
  const restingOpen=active.filter(intent=>intent.resting),restingIds=new Set(restingOpen.map(intent=>intent.clientOrderId));
  const restingPoolFull=restingOpen.length>=selected.restingPoolLimit;
  // Short-sale proceeds sit in cash but are owed back; a buy may not spend them.
  const cash=Math.max(0,Math.floor(Math.min(Number(decimal(account.cash))-shortExposure,Number(decimal(account.non_marginable_buying_power)))*100)/100-buffer);
  const coverCash=Math.max(0,Math.floor(Number(decimal(account.cash))*100)/100-buffer);
  const money=value=>(Math.floor(Math.max(0,value)*100+1e-7)/100).toFixed(2);
  const spacing=liveApprovalSpacingMinutes(selected);
  const next=spacing>0&&current.lastApprovalAt?new Date(Date.parse(current.lastApprovalAt)+spacing*60000).toISOString():null;
  const blockers=[];if(!trading.enabled)blockers.push(trading.paused?'OWNER_PAUSED':!trading.monitoringReady?'RECONCILIATION_STALE':'LIVE_TRADING_DISABLED');
  if(!inWindow)blockers.push('PACING_WINDOW');if(next&&Date.parse(next)>at)blockers.push('PACING_WAIT');
  // An open resting order reserves its own cash or shares at the broker and
  // does not occupy the single same-session slot, so it is not an ACTIVE_ORDER.
  // It still blocks its own symbol, which the per-symbol reasons below cover.
  if(active.some(intent=>!intent.resting))blockers.push('ACTIVE_ORDER');
  if(stopsRequired()&&!trading.protectionReady)blockers.push('PROTECTION_UNRESOLVED');
  if(configuration.suspend_trade===true)blockers.push('TRADING_SUSPENDED');if(!eligibleLiveAccount(account,{shortingActive:shorting.activated})||!accountSetupAccepted(configuration,{shortingActive:shorting.activated}))blockers.push('ACCOUNT_BLOCKED');
  const exitIds=new Set(protectiveExits),working=['new','accepted','partially_filled','pending_new'];
  const expected=o=>(o.type==='limit'&&restingIds.has(o.client_order_id)&&working.includes(o.status))
   ||(o.side==='sell'&&o.order_class==='oco'&&exitIds.has(o.client_order_id)&&[...working,'held'].includes(o.status))
   ||(o.side==='sell'&&['stop','stop_limit','trailing_stop'].includes(o.type)&&working.includes(o.status))
   ||(shorting.activated&&heldShort.has(o.symbol)&&nativeCoverStop(o));
  if(orders.some(o=>!expected(o)))blockers.push('EXTERNAL_ORDER');
  let gross=0,unknown=0;const sectors=new Map();for(const p of positions){if(heldShort.has(p.symbol))continue;const value=Number(decimal(p.market_value));gross+=value;const sector=selected.allowedAssets[p.symbol]?.sector;if(sector)sectors.set(sector,(sectors.get(sector)||0)+value);else unknown+=value;}
  return {indicative:true,pendingDraftsReserveFunds:false,checkedAt:new Date(at).toISOString(),cashBuffer:money(buffer),cashAvailableAfterBuffer:money(cash),
   turnover:{referenceEquity:money(reference),spent:money(current.spent),protectiveExcluded:money(current.protectiveSpent),released:money(released),remaining:money(remaining),sliceMaximum:money(sliceMaximum),nextSubmissionAt:next},
   resting:{maxDays:selected.restingMaxDays,poolLimit:selected.restingPoolLimit,open:restingOpen.length,poolFull:restingPoolFull,
    allowance:{referenceEquity:money(reference),filledToday:money(current.restingSpent),committed:money(current.restingCommitted),released:money(rest.released),remaining:money(rest.remaining)}},
   // Means the same thing as the ACTIVE_ORDER blocker: one same-session order
   // is in flight. An open resting order is reported under resting.open.
   blockers,activeOrder:active.some(intent=>!intent.resting),assetPolicy:Object.entries(selected.allowedAssets).map(([symbol,meta])=>({symbol,sector:meta.sector,kind:meta.kind})),
   symbols:symbols.map(symbol=>{const meta=selected.allowedAssets[symbol],position=positions.find(p=>p.symbol===symbol),reasons=[...blockers],sellBlockers=[];
    // No per-symbol quote blocker is computed here any more, and nothing is
    // re-validated either. A wide-but-ordered book no longer blocks either side,
    // because an order's approved limit bounds its fill and a percentage never
    // did. Every remaining quote failure is already enforced upstream, at the
    // source: readCurrentQuotes rereads and then throws on a stale quote, and a
    // crossed book additionally fails the context mint, whose receipt cannot
    // represent ask < bid. Re-checking here caught nothing a mutation could
    // tell apart, which is how it was found to be redundant.
    // A buy never joins an open order on the name. A sell may, but only beside a
    // native protective stop: that reserves its own shares and leaves the rest
    // as qty_available, which is what sellAvailableQty reports and what the
    // review gate bounds the order by. A resting order or an exit pair can fill
    // on a later session with no fresh check, so those still block the sell too.
    const openOnSymbol=orders.filter(o=>o.symbol===symbol);
    if(openOnSymbol.length){
     reasons.push('PROTECTED_POSITION');
     if(openOnSymbol.some(o=>!nativeProtectiveStop(o)))sellBlockers.push('PROTECTED_POSITION');
    }
    const short=heldShort.has(symbol),long=Boolean(position)&&!short;
    if(short)reasons.push('SHORT_POSITION');
    // Short side. Same account-wide blockers, then its own: switched on, the
    // equity floor, borrow, not long, nothing open on the name, every earlier
    // short confirmed protected, and room left in the 20% short book.
    const shortBlockers=[...blockers];
    if(!shorting.enabled)shortBlockers.push('SHORTING_DISABLED');
    if(equity<selected.shortMinimumEquity)shortBlockers.push('SHORT_EQUITY');
    if(!shortableAsset(assets[symbol]))shortBlockers.push('NOT_SHORTABLE');
    if(long)shortBlockers.push('LONG_POSITION');
    if(openOnSymbol.length)shortBlockers.push('PROTECTED_POSITION');
    if(configuration.closing_transactions_only===true)shortBlockers.push('CLOSING_ONLY');
    if(!shortProtectionReady)shortBlockers.push('PROTECTION_UNRESOLVED');
    const shortRoom=equity*selected.shortGrossPercent/100-shortExposure;
    if(shortRoom<=0)shortBlockers.push('SHORT_LIMIT');
    // Cover side: only a held short, only the shares its stop does not already
    // reserve, and only with cash to buy them back.
    const coverBlockers=[...blockers];
    if(!short)coverBlockers.push('NO_SHORT_POSITION');
    let coverReserved=0;for(const o of openOnSymbol)if(o.side==='buy'&&working.includes(o.status))coverReserved+=Math.max(0,Number(decimal(o.qty))-Number(decimal(o.filled_qty??'0')));
    const coverQty=short?Math.max(0,Math.abs(Number(decimal(position.qty)))-coverReserved):0;
    if(configuration.closing_transactions_only===true)reasons.push('CLOSING_ONLY');
    if(selected.transition){const initial=selected.transition.inventory.find(row=>row.symbol===symbol);if(initial)reasons.push('TRANSITION_ORIGINAL_BUY');if(!transitionInventoryAllows(selected,symbol,position?.qty))sellBlockers.push('TRANSITION_INVENTORY');}
    const exposure=Math.min(cash,equity*selected.grossPercent/100-gross,equity*selected.namePercent/100-Number(position?.market_value??0),equity*selected.sectorPercent/100-(sectors.get(meta.sector)||0)-unknown);
    const headroom=Math.max(0,Math.min(exposure,remaining,sliceMaximum));
    // A resting buy draws on its own allowance instead of the same-session one,
    // so its headroom shares every exposure limit but not the intraday pacing.
    const restingHeadroom=Math.max(0,Math.min(exposure,rest.remaining));
    const sellable=short?'0':decimal(position?.qty_available??'0');
    return {symbol,sector:meta.sector,kind:meta.kind,buyMaximumNotional:money(reasons.length?0:headroom),sellAvailableQty:sellBlockers.length?'0':sellable,blockers:reasons,
     restingBuyMaximumNotional:money(reasons.length||restingPoolFull?0:restingHeadroom),restingSellAvailableQty:sellBlockers.length||restingPoolFull?'0':sellable,
      sellBlockers,
      shortMaximumNotional:money(shortBlockers.length?0:Math.min(shortRoom,remaining,sliceMaximum)),shortBlockers,
      coverAvailableQty:coverBlockers.length?'0':String(coverQty),coverMaximumNotional:money(coverBlockers.length?0:coverCash),coverBlockers};})};
 }
 async function context(symbols=[]){
  if(!Array.isArray(symbols)||symbols.length>5||new Set(symbols).size!==symbols.length||symbols.some(symbol=>typeof symbol!=='string'||!Object.hasOwn(LIVE_POLICY.allowedAssets,symbol)))fail('INVALID_CONTEXT_SYMBOLS',400);
  const startedAt=time(),selected=effectiveLivePolicy(env,startedAt),read=client();
  const [account,positions,clock,trading,orders,configuration,active,protectiveExits]=await Promise.all([read.getAccount(),read.getPositions(),read.getClock(),status(),read.getOrders(),read.getAccountConfiguration(),store().listActiveIntents(),protectiveExitIds()]);
  // Quote age is event time, so do not spend its short freshness window waiting
  // for unrelated broker/configuration reads.
  const quotes=symbols.length?await readCurrentQuotes(s=>read.getLatestQuotes(s),symbols,time):{};
  requirePolicy(selected);if(trading.policyVersion!==selected.version)fail('POLICY_CHANGED');
  if(account?.id!==env.ALPACA_EXPECTED_ACCOUNT_ID||!Array.isArray(positions)||!instant(clock?.timestamp)||!instant(clock?.next_open)||!instant(clock?.next_close)||typeof clock?.is_open!=='boolean')fail('CONTEXT_UNAVAILABLE',503);
  const holdings=positions.map(position=>{
   if(typeof position.symbol!=='string'||!/^[A-Z][A-Z0-9.-]{0,14}$/.test(position.symbol))fail('CONTEXT_UNAVAILABLE',503);
   return {symbol:position.symbol,qty:decimal(position.qty),qtyAvailable:decimal(position.qty_available),marketValue:decimal(position.market_value)};
  });
  const observations=symbols.map(symbol=>{
   const quote=quotes[symbol];
   if(!instant(quote?.t)||![quote?.bp,quote?.ap].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>0&&value<=1e12)||quote.ap<quote.bp)fail('CONTEXT_UNAVAILABLE',503);
   return {symbol,bid:quote.bp,ask:quote.ap,timestamp:quote.t,feed:'iex'};
  });
  const limits={};for(const key of ['grossPercent','namePercent','sectorPercent','dailyTurnoverPercent','slicePercent','minIntervalMinutes','openDelayMinutes','closeBufferMinutes'])limits[key]=selected[key];
  // Borrow status is read only once shorting is switched on, and a failed read
  // counts as not shortable: the gate re-reads it before any short is sent.
  const assets={};
  if(trading.shorting?.enabled)await Promise.all(symbols.map(symbol=>Promise.resolve().then(()=>read.getAsset(symbol)).then(asset=>{assets[symbol]=asset;},()=>{})));
  const protectionNow=await protectionState(orders,positions);
  const output={canExecute:false,trading,asOf:clock.timestamp,cash:decimal(account.cash),equity:decimal(account.equity),positions:holdings,limits,
   protection:{...protectionSummary(positions,orders),...protectionNow},drafting:await draftingSummary({account,positions,orders,clock,configuration,active,trading,symbols,quotes,protectiveExits,assets,shortProtectionReady:protectionNow.shortProtectionReady!==false},time(),selected),
   allowedSymbols:Object.keys(selected.allowedAssets).sort(),clock:{isOpen:clock.is_open,timestamp:clock.timestamp,nextOpen:clock.next_open,nextClose:clock.next_close},quotes:observations};
  requirePolicy(selected);
  const contextReceipt=await createContextProofStore(env.DB,{owner:OWNER,accountId:env.ALPACA_EXPECTED_ACCOUNT_ID,mode:'live',policyVersion:selected.version}).mint(output,{now:time(),startedAt});
  requirePolicy(selected);
  return {...output,contextReceipt};
 }
 async function withOrigins(intents){
  if(!intents.length)return intents;
  try{
   if(intents.some(intent=>intent.owner!==OWNER||intent.accountId!==env.ALPACA_EXPECTED_ACCOUNT_ID||intent.mode!=='live'))throw Error();
   const queries=[];for(let offset=0;offset<intents.length;offset+=90){const ids=intents.slice(offset,offset+90).map(intent=>intent.id);
    queries.push(env.DB.prepare(`SELECT intent_id FROM claude_trade_receipts WHERE owner=? AND account_id=? AND mode='live' AND intent_id IN (${ids.map(()=>'?').join(',')})`).bind(OWNER,env.ALPACA_EXPECTED_ACCOUNT_ID,...ids));}
   const results=await env.DB.batch(queries),ids=new Set(results.flatMap(result=>result.results.map(row=>row.intent_id)));
   return intents.map(intent=>({...intent,origin:ids.has(intent.id)?'claude':'manual'}));
  }catch{return intents.map(intent=>({...intent,origin:null}));}
 }
 const ownerResult=operation=>async(...args)=>{const result=await operation(...args);if(!result?.intent)return result;return {...result,intent:(await withOrigins([result.intent]))[0]};};
 return {status,activate,list,create:ownerResult(create),decide:ownerResult(decide),reconcileAll,reconcile:ownerResult(reconcile),recover:ownerResult(recover),cancel:ownerResult(cancel),cancelProtection:ownerResult(cancelProtection),cancelBrokerStop:ownerResult(cancelBrokerStop),enableShorting,overrideProtectionBlock:ownerResult(overrideProtectionBlock),maintainProtection,pause,context,createPairProposal:ownerResult(createPairProposal),advancePair,advanceOpenPairs,
 // The same hook the engine calls before every pair-leg POST, exposed read-only so it can be tested on its own.
 pairLegCheck:intent=>pairHelpers().check(intent)};
}
