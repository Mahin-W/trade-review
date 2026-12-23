import {sendNotification,safePushFailures} from './push.mjs';
import {ReviewError} from './errors.mjs';
import {HEALTH_ALERT_GRACE_MS} from './health-grace.mjs';
// Completed notifications are kept only long enough to be auditable; the
// dispatcher scans these tables on every run.
const COMPLETED_RETENTION_MS=2*86400000;
const MINUTE=60000,DAY=86400000;
const fail=()=>{throw new ReviewError(503,'Notification storage is unavailable.');};
const kinds=new Set(['research','trade','order','health']);
const easternDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
// A confirmed non-trading day, from the official calendar the watchdog caches.
// The same rule as alertDueAt in health-grace.mjs, applied where events are
// claimed. An incident that resolved is never sent; an event with no incident
// (an execution discrepancy) waits out the same grace from its creation.
const HEALTH_DUE=`(kind!='health' OR CASE WHEN EXISTS(SELECT 1 FROM health_incidents h WHERE h.id=notification_events.subject)
 THEN EXISTS(SELECT 1 FROM health_incidents h WHERE h.id=notification_events.subject AND h.resolved_at IS NULL AND
  CASE WHEN h.component='research' AND h.subject LIKE 'research-%'
  THEN MAX(CAST(unixepoch(substr(h.subject,10,4)||'-'||substr(h.subject,14,2)||'-'||substr(h.subject,16,2)||' '||substr(h.subject,19,2)||':00:00') AS INTEGER)*1000,
   COALESCE((SELECT started_at FROM research_runs r WHERE r.owner='owner' AND r.run_key=substr(h.subject,1,20) AND r.status='STARTED'),0))
  ELSE h.first_seen END<=?)
 ELSE created_at<=? END)`;
// Operational health alerts are held on those days: nothing is trading, so
// nothing is actionable until the next session. A missing or stale calendar row
// means "unknown", and alerts go out as normal rather than being lost.
async function marketClosedToday(db,at){
 try{
  const date=easternDate.format(new Date(at));
  const row=await db.prepare('SELECT session,checked_at FROM health_calendar WHERE trading_date=?').bind(date).first();
  if(!row||!Number.isSafeInteger(row.checked_at)||row.checked_at>at||at-row.checked_at>24*60*MINUTE)return false;
  return JSON.parse(row.session)===null;
 }catch{return false;}
}
const states=new Set(['ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED']);
const components=new Set(['cron','broker','quotes','calendar','research','order','reconciliation','requests','push','backup','protection','pair_bars']);
function payload(value,kind){
 if(!value||Object.getPrototypeOf(value)!==Object.prototype)fail();
 const keys=Object.keys(value).sort().join(',');
 const id=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,120}$/.test(x);
 const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(x);
 if(kind==='research'&&keys==='researchId'&&id(value.researchId))return value;
 const symbol=x=>typeof x==='string'&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(x);
 const qty=x=>typeof x==='string'&&/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(x)&&x.length<=24&&Number(x)>0;
 // Legacy rows carry only the id; current rows name the reviewed trade.
 if(kind==='trade'&&keys==='tradeIntentId'&&id(value.tradeIntentId))return value;
 if(kind==='trade'&&keys==='tradeIntentId,tradeQty,tradeSide,tradeSymbol'&&id(value.tradeIntentId)
  &&symbol(value.tradeSymbol)&&['buy','sell','short','cover'].includes(value.tradeSide)&&qty(value.tradeQty))return value;
 if(kind==='order'&&keys==='tradeIntentId,tradeState'&&id(value.tradeIntentId)&&states.has(value.tradeState))return value;
 if(kind==='order'&&keys==='protectionId,protectionState,tradeIntentId'&&uuid(value.tradeIntentId)&&uuid(value.protectionId)&&states.has(value.protectionState))return value;
 if(kind==='health'&&keys==='healthAlertId,healthComponent,healthState'&&id(value.healthAlertId)&&components.has(value.healthComponent)&&['problem','recovered'].includes(value.healthState))return value;
 fail();
}
export function createNotificationOutbox(env,{now=Date.now,send=sendNotification,alertGraceMs=HEALTH_ALERT_GRACE_MS}={}){
 const db=env.DB,clock=()=>{const at=now();if(!Number.isSafeInteger(at)||at<0)fail();return at;};
 async function enqueue({id,owner,kind,payload:message,createdAt,expiresAt}){
  if(typeof id!=='string'||id.length>240||owner!=='owner'||!kinds.has(kind)||!Number.isSafeInteger(createdAt)||!Number.isSafeInteger(expiresAt)||expiresAt<=createdAt||expiresAt-createdAt>DAY)fail();
  const text=JSON.stringify(payload(message,kind));
  await db.prepare('INSERT OR IGNORE INTO notification_events(id,owner,kind,payload,created_at,expires_at) VALUES(?,?,?,?,?,?)').bind(id,owner,kind,text,createdAt,expiresAt).run();
  const row=await db.prepare('SELECT owner,kind,payload,created_at,expires_at FROM notification_events WHERE id=?').bind(id).first();
  if(!row||row.owner!==owner||row.kind!==kind||row.payload!==text||row.created_at!==createdAt||row.expires_at!==expiresAt)fail();
  return {queued:true,deliveryConfirmed:false};
 }
 async function summary(){const at=clock();const row=await db.prepare('SELECT COUNT(*) AS pending,MIN(created_at) AS oldest FROM notification_events WHERE completed_at IS NULL AND expires_at>?').bind(at).first();return {pending:row?.pending??0,oldestAt:row?.oldest==null?null:new Date(row.oldest).toISOString(),deliveryConfirmed:false};}
 async function dispatch({maxEvents=1,maxDeliveries=2}={}){
  // One event is deliberately the hard limit, regardless of caller input: the
  // enclosing cron still has broker/research checks within Free D1's50calls.
  if(maxEvents!==1||!Number.isInteger(maxDeliveries)||maxDeliveries<1||maxDeliveries>5)fail();
  const at=clock(),token=crypto.randomUUID(),totals={attempted:0,accepted:0,failed:0,removed:0,failures:[]};
  await db.batch([
   db.prepare('UPDATE notification_events SET completed_at=? WHERE completed_at IS NULL AND expires_at<=?').bind(at,at),
   // Only a still-unresolved, current health generation remains relevant after
   // its transport TTL. Renew that window at most once per six hours, retaining
   // every per-device acceptance; expired proposals and resolved alerts stay closed.
   db.prepare(`UPDATE notification_events SET completed_at=NULL,expires_at=?,next_attempt=MIN(next_attempt,?),lease_token=NULL,lease_until=0
    WHERE kind='health' AND expires_at<=? AND lease_until<=? AND EXISTS(SELECT 1 FROM health_incidents h WHERE h.id=notification_events.subject AND h.resolved_at IS NULL AND h.notified_generation<h.generation AND notification_events.id=('health:'||h.id||':'||h.generation))`).bind(at+6*60*MINUTE,at,at,at),
   db.prepare(`UPDATE notification_deliveries SET state='pending',next_attempt=MIN(next_attempt,?) WHERE state='expired' AND event_id IN(SELECT e.id FROM notification_events e JOIN health_incidents h ON h.id=e.subject WHERE e.kind='health' AND e.completed_at IS NULL AND e.expires_at>? AND h.resolved_at IS NULL AND h.notified_generation<h.generation AND e.id=('health:'||h.id||':'||h.generation))`).bind(at,at),
   // An acknowledgement inside the grace period has no alert to follow up.
   db.prepare("UPDATE notification_events SET completed_at=? WHERE completed_at IS NULL AND id LIKE 'execution-audit-resolved:%' AND NOT EXISTS(SELECT 1 FROM notification_deliveries d WHERE d.event_id='execution-audit:'||notification_events.subject AND d.state='accepted')").bind(at),
   db.prepare('DELETE FROM notification_deliveries WHERE event_id IN (SELECT id FROM notification_events WHERE completed_at<?)').bind(at-COMPLETED_RETENTION_MS),
   db.prepare('DELETE FROM notification_events WHERE completed_at<?').bind(at-COMPLETED_RETENTION_MS)
  ]);
  // Among eligible events, protect the nearest relevance deadline: a review
  // card should not wait behind older six-hour notices. Retry delays and live
  // leases still exclude an event before this priority is considered.
  // Health alerts are suppressed on a confirmed non-trading day. Trade, order
  // and research notices are never held: those are the owner's own activity.
  const quiet=await marketClosedToday(db,at);
  const settledBefore=at-alertGraceMs;
  const row=await db.prepare(`UPDATE notification_events SET lease_token=?,lease_until=? WHERE id=(SELECT id FROM notification_events WHERE completed_at IS NULL AND expires_at>? AND next_attempt<=? AND lease_until<=? AND (?=0 OR kind!='health') AND ${HEALTH_DUE} ORDER BY expires_at,next_attempt,created_at,id LIMIT 1) AND completed_at IS NULL AND lease_until<=? RETURNING *`).bind(token,at+2*MINUTE,at,at,at,quiet?1:0,settledBefore,settledBefore,at).first();
  if(!row)return {...totals,pending:(await summary()).pending,deliveryConfirmed:false};
  const message=payload(JSON.parse(row.payload),row.kind);
  const hydration=await db.batch([
   db.prepare(`INSERT OR IGNORE INTO notification_deliveries(event_id,subscription_id) SELECT ?,id FROM subscriptions WHERE owner=? LIMIT 5`).bind(row.id,row.owner),
   db.prepare(`UPDATE notification_deliveries SET state='removed',code='Unregistered' WHERE event_id=? AND state='pending' AND NOT EXISTS(SELECT 1 FROM subscriptions WHERE id=notification_deliveries.subscription_id AND owner=?)`).bind(row.id,row.owner),
   db.prepare("SELECT d.* FROM notification_deliveries d JOIN subscriptions s ON s.id=d.subscription_id AND s.owner=? WHERE d.event_id=? ORDER BY d.subscription_id LIMIT 5").bind(row.owner,row.id)
  ]);
  const due=hydration.at(-1);
  const noSubscribers=due.results.length===0;
  const results=await Promise.all(due.results.filter(delivery=>delivery.state==='pending'&&delivery.next_attempt<=at).slice(0,maxDeliveries).map(async delivery=>{
   if(clock()>=row.expires_at)return {delivery,result:{accepted:0,failed:0,removed:0},expired:true};
   let result;try{result=await send(db,row.owner,env,message,undefined,{now},{subscriptionIds:[delivery.subscription_id],expiresAt:row.expires_at,urgency:row.kind==='trade'||row.kind==='order'?'high':'normal'});}catch{result={accepted:0,failed:1,removed:0,unavailable:true};}
   const valid=['accepted','failed','removed'].every(key=>Number.isSafeInteger(result?.[key])&&result[key]>=0&&result[key]<=1)&&result.accepted+result.failed+result.removed<=1;
   if(!valid||result.unavailable||result.accepted+result.failed+result.removed===0)result={accepted:0,failed:1,removed:0,failures:safePushFailures(result?.failures)};
   totals.attempted++;for(const key of ['accepted','failed','removed'])totals[key]+=result[key];totals.failures.push(...safePushFailures(result.failures));
   return {delivery,result};
  }));
  const finished=clock();
  const writes=results.map(({delivery,result,expired})=>{
   const failure=safePushFailures(result.failures)[0]??null;
   return db.prepare(`UPDATE notification_deliveries SET state=?,attempts=attempts+1,next_attempt=?,accepted_at=?,stage=?,status=?,code=? WHERE event_id=? AND subscription_id=? AND EXISTS(SELECT 1 FROM notification_events WHERE id=? AND lease_token=? AND completed_at IS NULL)`)
    .bind(expired?'expired':result.accepted?'accepted':result.removed?'removed':'pending',finished+Math.min(60*MINUTE,MINUTE*2**Math.min(delivery.attempts,6)),result.accepted?finished:null,failure?.stage??null,failure?.status??null,failure?.code??null,row.id,delivery.subscription_id,row.id,token);
  });
  const committed=await db.batch([...writes,
   db.prepare(`UPDATE notification_events SET completed_at=CASE WHEN EXISTS(SELECT 1 FROM notification_deliveries WHERE event_id=?) AND NOT EXISTS(SELECT 1 FROM notification_deliveries WHERE event_id=? AND state='pending') AND (kind!='health' OR EXISTS(SELECT 1 FROM notification_deliveries WHERE event_id=? AND state='accepted')) THEN ? ELSE completed_at END,next_attempt=COALESCE((SELECT MIN(next_attempt) FROM notification_deliveries WHERE event_id=? AND state='pending'),?),lease_token=NULL,lease_until=0 WHERE id=? AND lease_token=?`).bind(row.id,row.id,row.id,finished,row.id,finished+MINUTE,row.id,token),
   db.prepare(`UPDATE health_incidents SET accepted=(SELECT COUNT(*) FROM notification_deliveries WHERE event_id=? AND state='accepted'),failed=(SELECT COUNT(*) FROM notification_deliveries WHERE event_id=? AND state='pending'),notified_generation=CASE WHEN EXISTS(SELECT 1 FROM notification_events WHERE id=? AND completed_at IS NOT NULL) AND EXISTS(SELECT 1 FROM notification_deliveries WHERE event_id=? AND state='accepted') AND NOT EXISTS(SELECT 1 FROM notification_deliveries WHERE event_id=? AND state IN('pending','expired')) THEN generation ELSE notified_generation END WHERE id=? AND ?='health' AND ('health:'||id||':'||generation)=?`).bind(row.id,row.id,row.id,row.id,row.id,row.subject,row.kind,row.id),
   db.prepare('SELECT COUNT(*) AS pending FROM notification_events WHERE completed_at IS NULL AND expires_at>?').bind(finished)
  ]);
  return {...totals,noSubscribers,kind:row.kind,subject:row.subject,failures:totals.failures.slice(0,5),pending:committed.at(-1).results[0].pending,deliveryConfirmed:false};
 }
 return {enqueue,dispatch,summary};
}
