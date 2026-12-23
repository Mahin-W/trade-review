import {observeLiveOrder} from './live-execution.mjs';
import {ReviewError} from './errors.mjs';
import {createProtectionStore,protectedParentQty,protectionOwedQty} from './protection-store.mjs';
import {cashOnlyConfiguration,eligibleLiveAccount} from './live-risk.mjs';

const INCIDENT_ID='00000000-0000-4000-8000-000000000002';
const ACTIVE=new Set(['CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED']);
const TERMINAL=new Set(['FILLED','CANCELED','EXPIRED','REJECTED']);
// An order with a cancel or replace in flight is STILL WORKING at the
// exchange and can still trigger, so it is open until the broker confirms
// otherwise. Leaving these out cost real protection on 2026-11-27: the owner
// cancelled the DIS and IEF stops, Alpaca reported pending_cancel for a few
// seconds, observation() called that neither open nor terminal, and both
// children dropped to UNKNOWN holding their share reservations -- so the
// positions could not be sold either, right after losing their stops.
const OPEN=new Set(['new','accepted','pending_new','partially_filled','pending_cancel','pending_replace']);
const fail=code=>{const e=new ReviewError(409,`Reviewed protection is unavailable (${code}).`);e.code=code;throw e;};
const check=(condition,code='PROTECTION_UNAVAILABLE')=>{if(!condition)fail(code);};
function units(value,places=9){
 check(typeof value==='string'&&/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value));
 const [w,f='']=value.split('.');check(w.length<=12&&f.length<=places);
 return BigInt(w)*10n**BigInt(places)+BigInt(f.padEnd(places,'0'));
}
function numberText(value){
 check(typeof value==='number'&&Number.isFinite(value)&&value>=0);
 const [c,e='0']=String(value).split('e'),[w,f='']=c.split('.'),digits=w+f,point=w.length+Number(e);
 return point<=0?'0.'+'0'.repeat(-point)+digits:point>=digits.length?digits+'0'.repeat(point-digits.length):digits.slice(0,point)+'.'+digits.slice(point);
}
const q=value=>units(typeof value==='number'?numberText(value):value);
// Alpaca reports a short with a NEGATIVE quantity. Every share count this file
// compares is a magnitude, so a signed broker value is read as its absolute
// value and its sign is checked separately where the side matters.
const magnitude=value=>units(typeof value==='string'&&value.startsWith('-')?value.slice(1):value);
const decimal=value=>{const w=value/1000000000n,f=String(value%1000000000n).padStart(9,'0').replace(/0+$/,'');return String(w)+(f?'.'+f:'');};
// Alpaca holds a one-cancels-other pair as a take-profit parent with the stop
// as its leg, and cancels whichever side does not fill. Fill state therefore
// lives on whichever member executed, which is why the pair is always read
// nested. Anything this cannot account for throws, which sends the child to
// UNKNOWN and raises unresolved protection: visible and blocking, never a
// silent claim that a position is covered when it is not.
const PAIR_RESTING=new Set([...OPEN,'held','accepted','pending_new','new','calculated']);
function pairObservation(order,child){
 check(order&&typeof order.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(order.id)&&order.client_order_id===child.clientOrderId&&
  (child.brokerOrderId==null||order.id===child.brokerOrderId)&&order.symbol===child.symbol&&order.side==='sell'&&
  order.asset_class==='us_equity'&&order.order_class==='oco'&&order.type==='limit'&&order.time_in_force==='gtc'&&
  order.replaces==null&&order.replaced_by==null,'PROTECTION_MISMATCH');
 check(units(order.qty)===q(child.qty)&&units(order.limit_price,4)===units(child.takeProfitPrice,4),'PROTECTION_MISMATCH');
 const legs=Array.isArray(order.legs)?order.legs:[];
 check(legs.length>=1&&legs.length<=3,'PROTECTION_UNRESOLVED');
 // The stop is the half that must exist. Without it there is no protection,
 // whatever the take-profit side reports.
 const stop=legs.find(leg=>leg&&leg.stop_price!=null&&units(leg.stop_price,4)===units(child.stopPrice,4));
 check(stop&&stop.symbol===child.symbol&&stop.side==='sell'&&units(stop.qty)===q(child.qty),'PROTECTION_MISMATCH');
 const members=[order,...legs];
 for(const member of members)check(typeof member.status==='string'&&(PAIR_RESTING.has(member.status)||['filled','canceled','expired','rejected'].includes(member.status)),'PROTECTION_UNRESOLVED');
 // At most one side may sell. Alpaca warns both can fill in a fast market;
 // that is a real oversell and must be surfaced, not averaged away.
 const sold=members.filter(member=>units(member.filled_qty)>0n);
 check(sold.length<=1,'PROTECTION_MISMATCH');
 const fill=sold.length?units(sold[0].filled_qty):0n,total=q(child.qty);
 check(fill<=total,'PROTECTION_MISMATCH');
 if(fill>0n)check(units(sold[0].filled_avg_price,18)>0n,'PROTECTION_MISMATCH');
 const terminal=members.every(member=>['filled','canceled','expired','rejected'].includes(member.status));
 check(terminal||members.some(member=>PAIR_RESTING.has(member.status)),'PROTECTION_UNRESOLVED');
 check(!terminal||fill===total||fill===0n||sold[0].status==='filled'||sold[0].status==='canceled','PROTECTION_MISMATCH');
 const filled=Number(decimal(fill));check(q(filled)===fill,'PROTECTION_MISMATCH');
 // A pair that ended having sold everything is FILLED; one that ended any
 // other way is CANCELED, whether or not part of it sold first.
 return {state:terminal?(fill===total?'FILLED':'CANCELED'):fill>0n?'PARTIALLY_FILLED':'ACKNOWLEDGED',
  filledQty:filled,reservedQty:terminal?0:Number(decimal(total-fill)),
  ...(fill>0n?{filledAveragePrice:sold[0].filled_avg_price}:{}),brokerOrderId:order.id,brokerStatus:order.status};
}
function observation(order,child){
 if(child.takeProfitPrice!=null)return pairObservation(order,child);
 check(order&&typeof order.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(order.id)&&order.client_order_id===child.clientOrderId&&
  (child.brokerOrderId==null||order.id===child.brokerOrderId)&&order.symbol===child.symbol&&order.side===(child.side??'sell')&&order.type==='stop'&&
  order.asset_class==='us_equity'&&['simple',''].includes(order.order_class)&&order.time_in_force==='gtc'&&order.extended_hours===false&&
  order.limit_price==null&&order.replaces==null&&order.replaced_by==null&&order.take_profit==null&&order.stop_loss==null&&
  (order.legs==null||Array.isArray(order.legs)&&order.legs.length===0),'PROTECTION_MISMATCH');
 check(units(order.qty)===q(child.qty),'PROTECTION_MISMATCH');
 const fill=units(order.filled_qty),total=q(child.qty),terminal=['filled','canceled','expired','rejected'].includes(order.status);
 // A cancelled, expired or rejected order that never sold is not protection
 // whatever its trigger says, and recording that honestly is the ONLY way a
 // child whose trigger stopped matching can ever leave UNKNOWN. Without this,
 // cancelling the order changes nothing: the price check threw first, so the
 // child stayed UNKNOWN, its shares stayed reserved and every buy stayed
 // blocked with no path out for anyone, the owner included. A trigger that
 // does not match its approval is still refused on every live order, and on
 // any order that actually sold.
 if(!(terminal&&fill===0n))check(units(order.stop_price,4)===units(child.stopPrice,4),'PROTECTION_MISMATCH');
 check(fill<=total&&(OPEN.has(order.status)||terminal),'PROTECTION_UNRESOLVED');
 check(order.status!=='filled'||fill===total,'PROTECTION_MISMATCH');
 check(!OPEN.has(order.status)||fill<total,'PROTECTION_MISMATCH');
 check(order.status!=='partially_filled'||fill>0n,'PROTECTION_MISMATCH');
 if(fill>0n)check(units(order.filled_avg_price,18)>0n,'PROTECTION_MISMATCH');
 const filled=Number(decimal(fill));check(q(filled)===fill,'PROTECTION_MISMATCH');
 return {state:terminal?order.status.toUpperCase():fill>0n?'PARTIALLY_FILLED':'ACKNOWLEDGED',filledQty:filled,
  reservedQty:terminal?0:Number(decimal(total-fill)),...(fill>0n?{filledAveragePrice:order.filled_avg_price}:{}),brokerOrderId:order.id,brokerStatus:order.status};
}
/** Coverage measures reviewed fills, not all legacy holdings. A stop trigger is
 * neither a guaranteed sale nor protection outside the regular session. */
export function reviewedProtectionCoverage(parents,children,orders){
 let unresolvedProtection=0,pending=0n;
 if(orders!==undefined)check(Array.isArray(orders)&&orders.length<500);
 for(const parent of parents){
  // What this parent owes protection on: a buy owes its confirmed fill, a
  // protect card owes the whole holding its owner approved covering.
  let covered=0n;const bought=q(protectionOwedQty(parent));
  for(const child of children.filter(c=>c.parentId===parent.id)){
   let seen=child;
   if(['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(child.state)&&orders!==undefined){
    try{
     const current=orders.find(o=>o.client_order_id===child.clientOrderId);
     // An OCO pair cannot be judged from a list that does not carry its legs.
     // getOrders() requests nested:'false', so the stop half -- the half that
     // is the protection -- is absent, and pairObservation rightly threw
     // PROTECTION_UNRESOLVED. Reporting that as UNKNOWN turned a pair the
     // nested reconcile() had already confirmed into a permanent coverage gap:
     // the first OCO exit in production pinned protectionReady false and
     // blocked every buy, unexplainably, until someone read the database. An
     // unreadable pair is not an absent one, so defer to the journal state
     // that reconcile() maintains through its own nested read. A pair that is
     // missing from the list, or one whose legs ARE present and wrong, is
     // still unresolved below.
     const unreadablePair=child.takeProfitPrice!=null&&current&&!Array.isArray(current.legs);
     seen=unreadablePair?child:current?{...child,...observation(current,child)}:{...child,state:'UNKNOWN'};
    }catch{seen={...child,state:'UNKNOWN'};}
   }
   covered+=q(child.filledQty);
   if(['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(seen.state))covered+=q(child.qty)-q(child.filledQty);
  }
  if(covered!==bought){unresolvedProtection++;if(covered<bought)pending+=bought-covered;}
 }
 return {unresolvedProtection,pendingProtectionShares:decimal(pending),coverageReady:unresolvedProtection===0};
}

/** One bounded unit per invocation. The dispatch marker is durable before POST;
 * a timeout, crash or 404 after that marker is lookup-only, without reposting. */
// claimNewProtection=false stops this coordinator ARMING new stops while leaving
// everything else running. Reconciliation, retirement and the flat-position
// sweep must keep working: the stops the owner already holds still have to be
// tracked truthfully until they are cancelled, and the health observation the
// desk reads comes from this same loop. Stopping the whole loop would leave
// live stops unmonitored and the monitor stale, which is worse than either
// hedged or unhedged.
// acceptAccount decides which broker settings a stop may be placed under. The
// default is cash-only; the live service passes one that also admits the 2x
// shorting configuration once the owner has activated shorting.
//
// claimNewProtection governs LONG stops only. A short's buy-stop is claimed
// regardless: the owner's unhedged choice was made for positions whose worst
// case is zero, and a short's worst case has no floor.
export function createProtectionCoordinator({db,accountId,owner='owner',broker,now=Date.now,canSubmit=async()=>{},claimNewProtection=true,
 acceptAccount=(account,configuration)=>eligibleLiveAccount(account)&&cashOnlyConfiguration(configuration)}){
 check(db?.prepare&&typeof now==='function'&&typeof canSubmit==='function');
 const store=createProtectionStore(db,{accountId,owner,now});
 const clock=()=>{const at=now();check(Number.isSafeInteger(at)&&at>=0&&at<Date.parse('9999-12-31T23:59:59Z'));return at;};
 const scope=()=>check(broker?.mode==='live'&&broker.accountId===accountId,'WRONG_ACCOUNT');
 // Only an explicit, recorded owner cancellation counts. An EXPIRED or REJECTED
 // child is a failure nobody chose and stays unresolved, as it should.
 const ownerCancelledProtection=async parentId=>Boolean(await db.prepare(
  "SELECT 1 FROM trade_operator_actions WHERE account_id=? AND owner=? AND intent_id=? AND action='cancel_protection' LIMIT 1")
  .bind(accountId,owner,parentId).first());
 async function health(healthy,code){
  const at=clock();await db.batch([
   db.prepare(`INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('protection','',?,?,?,?,?)
    ON CONFLICT(component,subject) DO UPDATE SET ok=excluded.ok,code=excluded.code,last_attempt=excluded.last_attempt,last_success=CASE WHEN excluded.ok=1 THEN excluded.last_attempt ELSE last_success END,
    failures=CASE WHEN excluded.ok=1 THEN 0 ELSE failures+1 END WHERE last_attempt<=excluded.last_attempt`).bind(healthy?1:0,code,at,healthy?at:null,healthy?0:1),
   db.prepare(`INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen,resolved_at)
    SELECT ?,'protection','',?,?,?,? WHERE (?=0 OR EXISTS(SELECT 1 FROM health_incidents WHERE id=?))
    AND EXISTS(SELECT 1 FROM health_observations WHERE component='protection' AND subject='' AND last_attempt=? AND ok=? AND code=?)
    ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen,
    -- A healthy pass must not restamp a closed episode: its reason and end are the history.
    code=CASE WHEN excluded.resolved_at IS NULL THEN excluded.code ELSE code END,
    resolved_at=CASE WHEN excluded.resolved_at IS NULL THEN NULL ELSE COALESCE(resolved_at,excluded.resolved_at) END,
    first_seen=CASE WHEN resolved_at IS NOT NULL AND excluded.resolved_at IS NULL THEN excluded.first_seen ELSE first_seen END,
    generation=generation+CASE WHEN (resolved_at IS NULL)!=(excluded.resolved_at IS NULL) THEN 1 ELSE 0 END
    WHERE last_seen<=excluded.last_seen`).bind(INCIDENT_ID,code,at,at,healthy?at:null,healthy?1:0,INCIDENT_ID,at,healthy?1:0,code)
  ]);
 }
 async function unknown(child,reason){return store.finish(child.id,{state:'UNKNOWN',reservedQty:child.reservedQty,reason,now:clock()});}
 const lookup=child=>broker.getOrderByClientId(child.clientOrderId,child.takeProfitPrice!=null?{nested:true}:undefined);
 async function reconcile(child){
  try{const result=await lookup(child);if(!result)return unknown(child,'PROTECTION_NOT_FOUND');return await store.finish(child.id,{...observation(result,child),now:clock()});}
  catch(error){
   // A bare catch reported every failure here as a lookup problem. Alpaca
   // lowered NEE's reviewed GTC stop from 77.96 to 77.33 for a dividend on
   // 2026-11-18; observation() correctly threw PROTECTION_MISMATCH, but the
   // journal recorded PROTECTION_LOOKUP_UNCERTAIN for nine days -- pointing at
   // the network while the real answer was a changed trigger, with
   // protectionReady blocking every buy the whole time. Keep the thrown code.
   return unknown(child,typeof error?.code==='string'&&error.code.startsWith('PROTECTION_')?error.code:'PROTECTION_LOOKUP_UNCERTAIN');
  }
 }
 async function submit(child,parent,leaseUntil){
  const children=await store.list();
  if(child.dispatchStartedAt)return reconcile(child);
  let snapshot,deadline;
  try{
   scope();await canSubmit(child);
   // Reconfirm the entry fill before authorizing a child. A durable parent
   // journal alone cannot establish that a later broker correction did not
   // bust/reduce the acquisition while older same-symbol holdings remain.
   snapshot=await broker.snapshotProtection(child.symbol);
   // Reconfirming the entry fill guards against a broker correction busting or
   // reducing the acquisition after the journal recorded it. A protect card has
   // no entry to reconfirm -- its shares predate it -- so for one of those the
   // position check below IS the whole authorization, and it is the stronger
   // check of the two: it reads what the account actually holds right now
   // rather than what one historical order reported.
   if(!parent?.payload?.protect){
    const parentOrder=await broker.getOrderByClientId(parent.clientOrderId);
    const entry=observeLiveOrder(parentOrder,parent,parent.clientOrderId);
    check(q(entry.filledQty)>=q(child.toQty),'PROTECTION_PARENT_CHANGED');
   }
   const at=clock(),captured=Date.parse(snapshot?.capturedAt),market=Date.parse(snapshot?.clock?.timestamp);
   check(snapshot?.mode==='live'&&snapshot.coherent===true&&snapshot.account?.id===accountId&&await acceptAccount(snapshot.account,snapshot.configuration));
   for(const flag of ['suspend_trade','closing_transactions_only'])check(!Object.hasOwn(snapshot.configuration,flag)||typeof snapshot.configuration[flag]==='boolean');
   check(snapshot.configuration.suspend_trade!==true);
   check(Number.isFinite(captured)&&Number.isFinite(market)&&captured<=at&&market<=at+2000&&at<captured+10000&&at<market+10000,'STALE_DATA');
   deadline=Math.min(captured,market)+10000;
   check(snapshot.asset?.symbol===child.symbol&&(snapshot.asset.class??snapshot.asset.asset_class)==='us_equity'&&snapshot.asset.status==='active'&&snapshot.asset.tradable===true);
   check(Array.isArray(snapshot.positions)&&Array.isArray(snapshot.orders)&&snapshot.orders.length<500);
   const same=snapshot.orders.find(o=>o.client_order_id===child.clientOrderId);
   // A pair must be re-read nested; the open-orders list carries no legs.
   if(same)return child.takeProfitPrice!=null?reconcile(child):store.finish(child.id,{...observation(same,child),now:clock()});
   const position=snapshot.positions.filter(p=>p.symbol===child.symbol);check(position.length===1,'PROTECTION_SHARES_UNAVAILABLE');
   // A sell-stop needs a long position and a buy-stop a short one. The wrong
   // sign means the shares it would protect are not there in the right form,
   // and a buy-stop over a LONG position would add to it, not protect it.
   const side=child.side??'sell',short=String(position[0].qty).startsWith('-');
   check(side==='buy'?short:!short,'PROTECTION_SHARES_UNAVAILABLE');
   const available=magnitude(position[0].qty_available),held=magnitude(position[0].qty);check(available<=held);
   let openReserved=0n;for(const order of snapshot.orders){if(order.symbol===child.symbol&&order.side===side){const total=units(order.qty),filled=units(order.filled_qty);check(filled<=total);openReserved+=total-filled;}}
   check(openReserved<=held,'PROTECTION_SHARES_UNAVAILABLE');
   let reserved=0n;for(const other of children){if(other.id!==child.id&&other.symbol===child.symbol&&ACTIVE.has(other.state)&&!snapshot.orders.some(o=>o.client_order_id===other.clientOrderId))reserved+=q(other.reservedQty);}
   check(available>=q(child.qty)+reserved&&held-openReserved>=q(child.qty)+reserved,'PROTECTION_SHARES_UNAVAILABLE');
   await canSubmit(child);
  }catch(error){
   // No dispatch was attempted. Keep the durable claim for a later fresh
   // preflight (for example a transient read outage); never change its terms.
   return store.finish(child.id,{state:'CLAIMED',reservedQty:child.qty,reason:'PROTECTION_PREFLIGHT_FAILED',now:clock()});
  }
  if(!await store.markDispatch(child.id))return store.get(child.id);
  try{
   scope();check(clock()<deadline&&clock()<leaseUntil,'STALE_DATA');
   if(child.takeProfitPrice!=null){
    await broker.submitProtectiveExit({client_order_id:child.clientOrderId,symbol:child.symbol,side:'sell',qty:String(child.qty),
     type:'limit',time_in_force:'gtc',order_class:'oco',take_profit:{limit_price:child.takeProfitPrice},stop_loss:{stop_price:child.stopPrice}});
    // The submission response is not nested, so the pair is read back rather
    // than interpreted from the POST: one lookup, no second order.
    const pair=await lookup(child);
    check(pair,'PROTECTION_NOT_FOUND');
    return await store.finish(child.id,{...observation(pair,child),now:clock()});
   }
   const result=await broker.submitProtectiveStop({client_order_id:child.clientOrderId,symbol:child.symbol,side:child.side??'sell',qty:String(child.qty),stop_price:child.stopPrice,type:'stop',time_in_force:'gtc',extended_hours:false});
   return await store.finish(child.id,{...observation(result,child),now:clock()});
  }catch(error){
   if(error?.outcome==='REJECTED'||error?.outcome==='NOT_SUBMITTED'||error?.code==='STALE_DATA')return store.finish(child.id,{state:'REJECTED',reservedQty:0,reason:'PROTECTION_SUBMISSION_REJECTED',now:clock()});
   // The state stays UNKNOWN either way, but the reason must say which thing
   // went wrong. A broker that accepted an order whose terms do not match the
   // approved ones is not the same event as a timeout, and flattening both to
   // "uncertain" is what sent nine days of NEE alerts at the wrong cause.
   return unknown(child,typeof error?.code==='string'&&error.code.startsWith('PROTECTION_')?error.code:'PROTECTION_SUBMISSION_UNCERTAIN');
  }
 }
 return {
  store,
  reconcile,
  /** Place the stop a just-approved protect card authorizes, for that card
   * alone, now. The five-minute cron would find it eventually, but a protect
   * card is claimable ONLY while its review window is open: a cycle busy
   * reconciling something else could let the approval lapse unclaimed, and the
   * owner would have approved protection that silently never arrived. The
   * outcome is returned rather than swallowed, so the approval response can say
   * whether the stop actually reached the broker.
   *
   * Idempotent by construction: an existing child is reconciled, never
   * duplicated, and the claim itself refuses a second range on a protect card. */
  async protectHolding(parent){
   const at=clock(),token=crypto.randomUUID(),leaseUntil=at+60000;
   const lease=await db.prepare('INSERT INTO trade_protection_lease(account_id,token,expires_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at WHERE expires_at<=? RETURNING token').bind(accountId,token,leaseUntil,at).first();
   if(!lease)return {placed:false,busy:true,protection:null,reason:'PROTECTION_BUSY'};
   try{
    scope();
    const existing=(await store.list(parent.id))[0];
    let child=existing??await store.claim(parent);
    if(!child)return {placed:false,busy:false,protection:null,reason:'PROTECTION_NOT_CLAIMED'};
    child=child.state==='CLAIMED'&&!child.dispatchStartedAt?await submit(child,parent,leaseUntil):await reconcile(child);
    return {placed:['ACKNOWLEDGED','PARTIALLY_FILLED','FILLED'].includes(child.state),busy:false,protection:child,reason:child.reason??null};
   }catch(error){return {placed:false,busy:false,protection:null,reason:typeof error?.code==='string'?error.code:'PROTECTION_UNAVAILABLE'};}
   finally{await db.prepare('DELETE FROM trade_protection_lease WHERE account_id=? AND token=?').bind(accountId,token).run();}
  },
  async maintain(){
   let processed=false,child=null,workKind=null;const at=clock(),token=crypto.randomUUID(),leaseUntil=at+60000;
   const lease=await db.prepare('INSERT INTO trade_protection_lease(account_id,token,expires_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET token=excluded.token,expires_at=excluded.expires_at WHERE expires_at<=? RETURNING token').bind(accountId,token,leaseUntil,at).first();
   if(!lease)return {processed:false,protection:null,healthy:false,busy:true,unresolvedProtection:0};
   try{
    scope();let parents=await store.listParents(),children=await store.list();
    const cursor=await db.prepare('SELECT last_kind FROM trade_protection_work WHERE account_id=?').bind(accountId).first();
    // Closed, fully protective-sold ranges cannot become a future reservation.
    for(const p of parents){
     const rows=children.filter(c=>c.parentId===p.id);
     if(!TERMINAL.has(p.state)||!rows.every(c=>TERMINAL.has(c.state)))continue;
     if(rows.reduce((sum,c)=>sum+q(c.filledQty),0n)===q(p.filledQty)){await store.retire(p);processed=true;break;}

    }
    if(!processed){
     if(cursor?.last_kind==='range'&&children.some(c=>ACTIVE.has(c.state))){child=await store.next();workKind='reconcile';}
     if(!child)for(const p of parents){if(!claimNewProtection&&p.payload?.order?.side!=='short')continue;const high=children.filter(c=>c.parentId===p.id).reduce((n,c)=>Math.max(n,c.toQty),0);if(protectedParentQty(p)>high){child=await store.claim(p);if(child){workKind='range';break;}}}
     const flatCandidates=parents.some(p=>TERMINAL.has(p.state)&&children.filter(c=>c.parentId===p.id).every(c=>TERMINAL.has(c.state)));
     if(!child&&(!flatCandidates||Math.floor(clock()/120000)%2===1)){child=await store.next();workKind='reconcile';}
     if(child){processed=true;child=child.state==='CLAIMED'&&!child.dispatchStartedAt?await submit(child,parents.find(p=>p.id===child.parentId),leaseUntil):await reconcile(child);}
    }
    if(!processed){
     // At most one fresh flat-position check in this invocation. Rotate the
     // candidate deterministically so a still-held canceled range cannot
     // prevent later flat ranges from being retired. No authority is in this
     // cursor; every candidate is rechecked against the durable journal.
     // A filled entry that never got a child (long stops are not armed when
     // the account runs unhedged) is a candidate too: once its shares are gone
     // nothing else would ever retire it.
     const candidates=parents.filter(p=>TERMINAL.has(p.state)&&children.filter(c=>c.parentId===p.id).every(c=>TERMINAL.has(c.state)));
     const p=candidates[Math.floor(clock()/240000)%candidates.length];
     if(p){
      const parentSymbol=p.payload.protect?p.payload.protect.symbol:p.payload.order.symbol;
      processed=true;const snapshot=await broker.snapshotProtection(parentSymbol),at=clock(),captured=Date.parse(snapshot?.capturedAt);
      check(snapshot?.mode==='live'&&snapshot.coherent===true&&snapshot.account?.id===accountId&&Number.isFinite(captured)&&captured<=at&&at<captured+10000&&Array.isArray(snapshot.positions));
      const held=snapshot.positions.filter(position=>position.symbol===parentSymbol);check(held.length<=1);
      if(held.length===0||magnitude(held[0].qty)===0n)await store.retire(p,{reason:'VERIFIED_FLAT_POSITION'});
      // The owner cancelled this stop themselves, in this app, and an operator
      // action records that they did. A cancelled stop is a DECISION, not an
      // unresolved order: there is no doubt about what sits at the broker, and
      // the position shows "No stop" wherever it appears. Leaving the parent
      // open instead held protectionReady false and froze every buy on the
      // account -- the same deadlock NEE caused for nine days, reached this
      // time by pressing the Cancel button. Retiring it changes no position and
      // places no order; it only stops a settled question blocking new ones.
      else if(await ownerCancelledProtection(p.id))await store.retire(p,{reason:'OWNER_CANCELLED_PROTECTION'});
     }
    }
    if(child&&workKind)await db.prepare('INSERT INTO trade_protection_work(account_id,last_kind,updated_at) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET last_kind=excluded.last_kind,updated_at=excluded.updated_at WHERE updated_at<=excluded.updated_at').bind(accountId,workKind,clock()).run();
    parents=await store.listParents();children=await store.list();
    // A bounded complete open-order read checks every existing stop's current
    // presence even though only one child journal is reconciled this cycle.
    const orders=parents.length?await broker.getOrders():[];
    // Unhedged by choice: a long without a stop is not a fault, so only shorts
    // are counted toward the health check and the unresolved total.
    const coverage=reviewedProtectionCoverage(claimNewProtection?parents:parents.filter(p=>p.payload?.order?.side==='short'),children,orders),healthy=coverage.coverageReady;
    await health(healthy,healthy?'OK':'PROTECTION_UNRESOLVED');return {processed,protection:child,healthy,...coverage};
   }catch{
    await health(false,'PROTECTION_UNAVAILABLE');return {processed,protection:child,healthy:false,unresolvedProtection:1,pendingProtectionShares:null};
   }finally{await db.prepare('DELETE FROM trade_protection_lease WHERE account_id=? AND token=?').bind(accountId,token).run();}
  }
 };
}
