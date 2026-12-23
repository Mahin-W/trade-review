import {createAlpacaClient} from './alpaca.mjs';
import {sendNotification,safePushFailures} from './push.mjs';
import {createNotificationOutbox} from './notification-outbox.mjs';
import {researchRunKey} from './research-store.mjs';
import {ReviewError} from './errors.mjs';
import {alertDueAt,HEALTH_ALERT_GRACE_MS} from './health-grace.mjs';
import {eligibleLiveAccount,accountSetupAccepted,CASH_ONLY_ACTIVATION_VERSION,SHORTING_ACTIVATION_VERSION} from './live-risk.mjs';
const MINUTE=60000,DAY=86400000;
// These three tables are sorted on expressions no index can cover, so every
// read scans all of them. Their retention is therefore not a storage decision
// but the dominant D1 rows-read cost: 470 observations, 97% of them stale
// successful history, were being scanned ~1,200 times a day to display the
// newest row per component. Shortening retention is what makes reads cheap.
// Research alone mints two permanent observation subjects per hourly slot
// (research-20261211T20 and .start) -- 14 new rows a day that are never
// reused. Those rows keep being refreshed while their slot is still inside the
// watchdog's look-back, so retention only bites once a subject goes quiet;
// two days after that is long enough, since the page shows a component's
// newest row and every live component refreshes every tick. The cost of a
// longer window is paid on every read, roughly 1,200 times a day.
const OBSERVATION_RETENTION=2*DAY,INCIDENT_RETENTION=16*DAY,RESEARCH_WINDOW=16*DAY;
export const COMPONENTS=new Set(['cron','broker','quotes','calendar','research','order','reconciliation','requests','push','backup','protection','pair_bars']);
export const CODES=new Set(['OK','UNSPECIFIED','CRON_FAILED','BROKER_UNAVAILABLE','ACCOUNT_BLOCKED','MARKET_CLOSED','STALE_CLOCK','STALE_QUOTE','QUOTE_PROVIDER_UNAVAILABLE','CALENDAR_UNAVAILABLE','RESEARCH_NOT_STARTED','RESEARCH_MISSING','RESEARCH_FAILED','ORDER_UNCERTAIN','ORDER_SUBMITTING_STUCK','RECONCILIATION_FAILED','REQUEST_FAILED','CONNECTOR_INPUT_REJECTED','PUSH_FAILED','PUSH_UNAVAILABLE','NO_SUBSCRIPTIONS','BACKUP_MISSING','MONITOR_CAPACITY','BACKUP_NOT_READY','READINESS_BLOCKED','UNVERIFIED','PROTECTION_UNRESOLVED','PROTECTION_UNAVAILABLE','INVALID_TIME','PAGINATION_LIMIT','INVALID_RESPONSE','MISSING_SYMBOL','DB_ERROR','PROVIDER_UNAVAILABLE']);
const iso=value=>value==null?null:new Date(value).toISOString();
const safeSubject=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{0,100}$/.test(value)?value:'';
const fail=()=>{throw new ReviewError(503,'Operational health storage is unavailable.');};
function eastern(at){const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(at).filter(v=>v.type!=='literal').map(v=>[v.type,v.value]));return {date:`${p.year}-${p.month}-${p.day}`,minutes:Number(p.hour)*60+Number(p.minute)+Number(p.second)/60};}
const minutes=value=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value??'')?Number(value.slice(0,2))*60+Number(value.slice(3)):NaN;
const fresh=(value,at,age)=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&Date.parse(value)<=at+2000&&Date.parse(value)>=at-age;
export function createWatchdog(env,{now=Date.now,clientFactory=createAlpacaClient,push=sendNotification,alertGraceMs=HEALTH_ALERT_GRACE_MS}={}){
 const db=env.DB;
 const clock=()=>{const at=now();if(!Number.isSafeInteger(at)||at<0||at>Date.parse('9999-12-31T23:59:59.999Z'))fail();return at;};
 function observationStatements({component,ok,code='UNSPECIFIED',subject=''},prepend=[],checkPendingPush=false,checkBackupReadiness=false){
  if(!COMPONENTS.has(component)||typeof ok!=='boolean'||safeSubject(subject)!==subject)throw new ReviewError(400,'Invalid health observation.');
  const at=clock(),safe=ok?(code==='MARKET_CLOSED'?'MARKET_CLOSED':'OK'):CODES.has(code)?code:'UNSPECIFIED';
  const derived=checkPendingPush||checkBackupReadiness,failureCode=checkPendingPush?'PUSH_FAILED':checkBackupReadiness?'BACKUP_NOT_READY':safe;
  // Read the durable evidence in the same atomic batch as its observation and
  // incident; a late stale check cannot overwrite a newly stored readiness report.
  const probe=checkPendingPush?'SELECT 1-EXISTS(SELECT 1 FROM notification_deliveries d JOIN notification_events e ON e.id=d.event_id WHERE d.state=\'pending\' AND d.attempts>0 AND e.completed_at IS NULL AND e.expires_at>?) AS ok':'SELECT EXISTS(SELECT 1 FROM backup_readiness WHERE singleton=1 AND checked_at<=? AND checked_at>=? AND signing_ready=1 AND subscription_count>0) AS ok';
  const observation=derived?db.prepare(`INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures)
   SELECT ?,?,p.ok,CASE WHEN p.ok=1 THEN 'OK' ELSE ? END,?,CASE WHEN p.ok=1 THEN ? ELSE NULL END,1-p.ok
   FROM(${probe}) p WHERE 1
   ON CONFLICT(component,subject) DO UPDATE SET ok=excluded.ok,code=excluded.code,last_attempt=excluded.last_attempt,
   last_success=CASE WHEN excluded.ok=1 THEN excluded.last_attempt ELSE last_success END,
   failures=CASE WHEN excluded.ok=1 THEN 0 ELSE failures+1 END WHERE last_attempt<=excluded.last_attempt`).bind(component,subject,failureCode,at,at,...(checkPendingPush?[at]:[at,at-3*MINUTE])):db.prepare(`INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES(?,?,?,?,?,?,?)
   ON CONFLICT(component,subject) DO UPDATE SET ok=excluded.ok,code=excluded.code,last_attempt=excluded.last_attempt,
   last_success=CASE WHEN excluded.ok=1 THEN excluded.last_attempt ELSE last_success END,
   failures=CASE WHEN excluded.ok=1 THEN 0 ELSE failures+1 END WHERE last_attempt<=excluded.last_attempt`).bind(component,subject,ok?1:0,safe,at,ok?at:null,ok?0:1);
  const success=db.prepare('UPDATE health_incidents SET resolved_at=?,last_seen=?,generation=generation+1,attempts=0,next_attempt=0,lease_token=NULL,lease_until=0 WHERE component=? AND subject=? AND resolved_at IS NULL AND last_seen<=? AND EXISTS(SELECT 1 FROM health_observations WHERE component=? AND subject=? AND ok=1 AND last_attempt=?)').bind(at,at,component,subject,at,component,subject,at);
  if(ok&&!derived)return [...prepend,observation,success];
  return [...prepend,
    // Keeps room for a fresh incident even when resolved history fills the
    // table: without it a new critical failure is silently refused, which a
    // planted regression catches. The guard is an OFFSET probe rather than
    // COUNT(*) so it stops at the cap instead of counting every row, and
    // INCIDENT_RETENTION keeps the table small enough for the scan to be cheap.
    db.prepare('DELETE FROM health_incidents WHERE id IN (SELECT id FROM health_incidents WHERE resolved_at IS NOT NULL ORDER BY last_seen LIMIT 32) AND EXISTS(SELECT 1 FROM health_incidents LIMIT 1 OFFSET 254)'),
    observation,
    db.prepare(`INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen) SELECT ?,?,?,?,?,?
    WHERE ((SELECT COUNT(*) FROM health_incidents)<255 OR EXISTS(SELECT 1 FROM health_incidents WHERE component=? AND subject=?)) AND EXISTS(SELECT 1 FROM health_observations WHERE component=? AND subject=? AND ok=0 AND last_attempt=? AND code=?)
    ON CONFLICT(component,subject) DO UPDATE SET code=excluded.code,last_seen=excluded.last_seen,
    first_seen=CASE WHEN resolved_at IS NULL THEN first_seen ELSE excluded.first_seen END,
    -- A check that recovers and fails again within the hour is one continuing
    -- episode, not a new one: bumping generation here would alert every flap.
    generation=generation+CASE WHEN resolved_at IS NULL THEN 0 WHEN excluded.last_seen-resolved_at>=3600000 THEN 1 ELSE 0 END,
    attempts=CASE WHEN resolved_at IS NULL THEN attempts ELSE 0 END,
    next_attempt=CASE WHEN resolved_at IS NULL THEN next_attempt ELSE 0 END,resolved_at=NULL
    WHERE last_seen<=excluded.last_seen`).bind(crypto.randomUUID(),component,subject,failureCode,at,at,component,subject,component,subject,at,failureCode),
    db.prepare(`INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen) SELECT '00000000-0000-4000-8000-000000000001','requests','monitor.capacity','MONITOR_CAPACITY',?,? WHERE NOT EXISTS(SELECT 1 FROM health_incidents WHERE component=? AND subject=?) AND (SELECT COUNT(*) FROM health_incidents)>=255 AND EXISTS(SELECT 1 FROM health_observations WHERE component=? AND subject=? AND ok=0 AND last_attempt=?) ON CONFLICT(component,subject) DO UPDATE SET last_seen=excluded.last_seen,resolved_at=NULL,generation=generation+CASE WHEN resolved_at IS NOT NULL THEN 1 ELSE 0 END`).bind(at,at,component,subject,component,subject,at),
    ...(derived?[success]:[])
   ];
 }
 async function observe(value,prepend=[]){await db.batch(observationStatements(value,prepend));}
 async function recordPush(result,{kind='notification',subject=''}={}){
  const count=key=>Number.isSafeInteger(result?.[key])&&result[key]>=0?Math.min(result[key],5):0;
  const accepted=count('accepted'),failed=count('failed'),removed=count('removed'),at=clock();
  const code=result?.unavailable===true||!result||!['accepted','failed','removed'].every(key=>Number.isSafeInteger(result[key])&&result[key]>=0)?'PUSH_UNAVAILABLE':failed>0||removed>0?'PUSH_FAILED':accepted>0?'OK':'NO_SUBSCRIPTIONS';
  const writes=[db.prepare('DELETE FROM health_push_attempts WHERE attempted_at<? OR id IN (SELECT id FROM health_push_attempts ORDER BY attempted_at DESC LIMIT -1 OFFSET 999)').bind(at-7*DAY),
   db.prepare('INSERT INTO health_push_attempts(id,kind,subject,attempted_at,accepted,failed,removed,code,failures) VALUES(?,?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),['notification','research','trade','health','test'].includes(kind)?kind:'notification',safeSubject(subject),at,accepted,failed,removed,code,JSON.stringify(safePushFailures(result?.failures)))];
  // Persist the channel's own failure without recursively dispatching. A later
  // watchdog tick may retry its generic alert under the same lease/backoff.
  // The successful device may finish after another failed device. Derive
  // channel recovery from the current durable retry queue in this same batch.
  await db.batch(observationStatements({component:'push',ok:code==='OK',code},writes,code==='OK'));
  return {accepted,failed,removed,code,attemptedAt:iso(at),deliveryConfirmed:false};
 }
 async function recordBackup(readiness){
  if(!readiness||Object.keys(readiness).sort().join(',')!=='lastPush,signingReady,subscriptionCount'||typeof readiness.signingReady!=='boolean'||!Number.isInteger(readiness.subscriptionCount)||readiness.subscriptionCount<0||readiness.subscriptionCount>5)throw new ReviewError(400,'Invalid backup readiness.');
  let last=null;if(readiness.lastPush!==null){const row=readiness.lastPush;
   if(!row||Object.keys(row).sort().join(',')!=='accepted,attemptedAt,deliveryConfirmed,failed,removed'||!['accepted','failed','removed'].every(key=>Number.isInteger(row[key])&&row[key]>=0&&row[key]<=5)||row.deliveryConfirmed!==false||!Number.isFinite(Date.parse(row.attemptedAt))||Date.parse(row.attemptedAt)>clock()+MINUTE)throw new ReviewError(400,'Invalid backup readiness.');
   last={accepted:row.accepted,failed:row.failed,removed:row.removed,attemptedAt:new Date(row.attemptedAt).toISOString(),deliveryConfirmed:false};
  }
  await db.batch([
   db.prepare('INSERT INTO backup_readiness(singleton,checked_at,signing_ready,subscription_count,last_push) VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET checked_at=excluded.checked_at,signing_ready=excluded.signing_ready,subscription_count=excluded.subscription_count,last_push=excluded.last_push WHERE checked_at<=excluded.checked_at').bind(clock(),readiness.signingReady?1:0,readiness.subscriptionCount,last?JSON.stringify(last):null),
   ...observationStatements({component:'backup',subject:'readiness',ok:true,code:'BACKUP_NOT_READY'},[],false,true),
   ...observationStatements({component:'backup',ok:true})
  ]);return {ok:true};
 }
 async function dispatchAlerts(){
  const result=await createNotificationOutbox(env,{now,send:push,alertGraceMs}).dispatch({maxDeliveries:1});
  if(result.attempted>0||result.noSubscribers)await recordPush(result,{kind:result.kind==='order'?'trade':result.kind??'health',subject:result.subject??''});
  return result;
 }
 async function calendar(client,date,at){
  const cached=await db.prepare('SELECT session,checked_at FROM health_calendar WHERE trading_date=?').bind(date).first();
  if(cached&&cached.checked_at<=at&&at-cached.checked_at<60*MINUTE)return JSON.parse(cached.session);
  const rows=await client.getCalendar(date,date);
  if(!Array.isArray(rows)||rows.length>1||rows.some(row=>row.date!==date||!Number.isFinite(minutes(row.open))||!Number.isFinite(minutes(row.close))||minutes(row.open)>=minutes(row.close)))throw Error('calendar');
  const session=rows.length?{date,open:rows[0].open,close:rows[0].close}:null;
  await db.batch([db.prepare('DELETE FROM health_calendar WHERE trading_date<?').bind(new Date(at-40*DAY).toISOString().slice(0,10)),
   db.prepare('INSERT INTO health_calendar(trading_date,session,checked_at) VALUES(?,?,?) ON CONFLICT(trading_date) DO UPDATE SET session=excluded.session,checked_at=excluded.checked_at WHERE checked_at<=excluded.checked_at').bind(date,JSON.stringify(session),at)]);
  return session;
 }
 async function research(session,at,startedAt){
  if(!session)return;
  const local=eastern(at),close=minutes(session.close),slots=[];
  for(const hour of [9,10,11,12,13,14,15]){
   if(hour*60>=close||local.minutes<hour*60)continue;
   const slot=Math.floor(at/1000)*1000-Math.round((local.minutes-hour*60)*MINUTE);
   if(slot>=startedAt)slots.push({key:researchRunKey(slot),at:slot,hour});
  }
  if(!slots.length)return;
  const current=slots.at(-1),start=slots.filter(slot=>at>=slot.at+10*MINUTE).at(-1),completion=slots.filter(slot=>at>=slot.at+(slot.hour===9?25:15)*MINUTE).at(-1);
  // One bounded read covers the current slot and preceding completion deadline.
  // It proves server receipt only, never Claude's external permissions or catalog.
  const rows=(await db.prepare("SELECT r.run_key,r.status,r.outcome,r.kind,r.slot_at,r.started_at,r.lease_expires_at,r.finished_at,r.coverage,r.public_report_id,r.market_evidence,EXISTS(SELECT 1 FROM research_run_attempts a WHERE a.run_key=r.run_key AND a.run_token=r.lease_token AND a.status='STARTED' AND a.expires_at=r.lease_expires_at AND a.expires_at>? AND a.started_at>=r.slot_at AND a.started_at<=?) AS active_attempt FROM research_runs r WHERE r.owner='owner' AND r.run_key IN (?,?,?)").bind(at,at,current.key,start?.key??null,completion?.key??null).all()).results;
  const rowFor=slot=>rows.find(row=>row.run_key===slot?.key);
  const belongs=(row,slot)=>Boolean(row&&row.kind==='scheduled'&&row.slot_at===slot.at&&Number.isSafeInteger(row.started_at)&&row.started_at>=slot.at&&row.started_at<=at);
  const finished=(row,slot)=>belongs(row,slot)&&Number.isSafeInteger(row.finished_at)&&row.finished_at>=row.started_at&&row.finished_at<=at;
  const completed=(row,slot)=>finished(row,slot)&&row.status==='COMPLETED'&&row.coverage!==null&&Boolean((row.outcome==='report_created'&&row.public_report_id)||(row.outcome==='no_material_change'&&row.market_evidence!==null));
  const started=(row,slot)=>belongs(row,slot)&&(row.status==='STARTED'?row.active_attempt===1:finished(row,slot));
  const writes=[];
  if(start){const row=rowFor(start),ok=started(row,start);
   writes.push(...observationStatements({component:'research',subject:start.key+'.start',ok,code:row?.status==='STARTED'?'RESEARCH_FAILED':'RESEARCH_NOT_STARTED'}));
  }
  let recovered;
  // A missing start is already one actionable outage. Do not enqueue a second
  // completion alert for that same cause; completion remains due once it starts.
  if(completion){const row=rowFor(completion);if(started(row,completion)){const ok=completed(row,completion);writes.push(...observationStatements({component:'research',subject:completion.key,ok,code:row?.status==='FAILED'?'RESEARCH_FAILED':'RESEARCH_MISSING'}));if(ok)recovered=completion.key;}}
  const latest=rowFor(current);
  if(current.key!==completion?.key&&belongs(latest,current)&&latest.status==='FAILED')writes.push(...observationStatements({component:'research',subject:current.key,ok:false,code:'RESEARCH_FAILED'}));
  if(current.key!==completion?.key&&completed(latest,current)){writes.push(...observationStatements({component:'research',subject:current.key,ok:true}));recovered=current.key;}
  if(recovered){
   // A later successful scheduled run restores research service health. Older
   // missed-run receipts remain absent/failed; we never invent a completion.
   writes.push(
    // Only rows that are not already recovered. Without this guard the sweep
    // rewrote every older research receipt on every cycle and reset
    // last_attempt, which is the column the 30-day prune below reads -- so the
    // rows never aged out, the table grew without bound, and the per-cycle
    // write cost grew with it until the daily D1 write budget was gone by
    // mid-afternoon. A receipt is a historical fact; re-stamping it says
    // nothing and costs a write per row per cycle, forever.
    db.prepare("UPDATE health_observations SET ok=1,code='OK',last_attempt=?,last_success=?,failures=0 WHERE component='research' AND (subject<? OR subject=?) AND last_attempt<=? AND NOT (ok=1 AND code='OK' AND failures=0)").bind(at,at,recovered,recovered+'.start',at),
    db.prepare("UPDATE health_incidents SET resolved_at=?,last_seen=?,generation=generation+1 WHERE component='research' AND (subject<? OR subject=?) AND resolved_at IS NULL AND last_seen<=?").bind(at,at,recovered,recovered+'.start',at)
   );
  }
  if(writes.length)await db.batch(writes);
 }
 // report builds the whole health page: ten queries that read every row of the
 // health tables. The scheduled handler discards the return value, so it is off
 // by default and only the owner's /api/health read pays for it. Building it on
 // every three-minute tick was about 900k D1 rows read a day, for nothing.
 async function runChecks({reconcile,report=false}={}){
  const at=clock();
  const initial=await db.batch([
   db.prepare('INSERT INTO health_monitoring(singleton,started_at) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING').bind(at),
   db.prepare('UPDATE health_monitoring SET protection_started_at=? WHERE singleton=1 AND protection_started_at IS NULL AND ?=1').bind(at,env.LIVE_TRADING_ENABLED==='true'?1:0),
   db.prepare('DELETE FROM health_incidents WHERE resolved_at<? AND lease_until<=?').bind(at-INCIDENT_RETENTION,at),
   db.prepare('DELETE FROM health_incidents WHERE id IN (SELECT id FROM health_incidents WHERE resolved_at IS NOT NULL ORDER BY last_seen LIMIT 32) AND (SELECT COUNT(*) FROM health_incidents)>=255'),
   db.prepare("INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen) SELECT ?,o.component,o.subject,o.code,o.last_attempt,o.last_attempt FROM health_observations o WHERE o.ok=0 AND (SELECT COUNT(*) FROM health_incidents)<255 AND NOT EXISTS(SELECT 1 FROM health_incidents i WHERE i.component=o.component AND i.subject=o.subject) ORDER BY o.last_attempt LIMIT 1").bind(crypto.randomUUID()),
   db.prepare("UPDATE health_incidents SET resolved_at=?,last_seen=?,generation=generation+1 WHERE component='requests' AND subject='monitor.capacity' AND resolved_at IS NULL AND (SELECT COUNT(*) FROM health_incidents WHERE resolved_at IS NULL AND subject!='monitor.capacity')<255 AND NOT EXISTS(SELECT 1 FROM health_observations o WHERE o.ok=0 AND NOT EXISTS(SELECT 1 FROM health_incidents i WHERE i.component=o.component AND i.subject=o.subject))").bind(at,at),
   db.prepare("DELETE FROM health_observations WHERE ok=1 AND last_attempt<? AND subject!='' AND NOT EXISTS(SELECT 1 FROM health_incidents WHERE health_incidents.component=health_observations.component AND health_incidents.subject=health_observations.subject AND resolved_at IS NULL)").bind(at-OBSERVATION_RETENTION),
   db.prepare("UPDATE health_observations SET code='UNVERIFIED' WHERE component='requests' AND ok=0 AND last_attempt<? AND code!='UNVERIFIED'").bind(at-DAY),
   db.prepare("UPDATE health_incidents SET code='UNVERIFIED' WHERE component='requests' AND subject!='monitor.capacity' AND resolved_at IS NULL AND last_seen<? AND code!='UNVERIFIED'").bind(at-DAY),
   db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('cron','',1,'OK',?,NULL,0) ON CONFLICT(component,subject) DO UPDATE SET last_attempt=excluded.last_attempt WHERE last_attempt<=excluded.last_attempt").bind(at),
   db.prepare("SELECT h.started_at,h.protection_started_at,p.last_attempt AS protection_last_attempt FROM health_monitoring h LEFT JOIN health_observations p ON p.component='protection' AND p.subject='' WHERE h.singleton=1")
  ]);
  const monitoring=initial.at(-1).results[0];
  // Start and finish are distinct so an independent monitor can detect a hung run.
  if(reconcile){
   try{
    if(env.ALPACA_READ_MODE!=='live'||![env.ALPACA_READ_KEY,env.ALPACA_READ_SECRET,env.ALPACA_EXPECTED_ACCOUNT_ID].every(value=>typeof value==='string'&&value.length>0))throw Error('configuration');
    const result=await reconcile();if(!Array.isArray(result?.intents)||result.intents.length>1)throw Error('reconcile');
    const observations=observationStatements({component:'reconciliation',ok:true});
    for(const intent of result.intents){
     if(typeof intent?.id!=='string'||!/^[a-f0-9-]{36}$/.test(intent.id))throw Error('intent');
     if(intent.state==='UNKNOWN'||intent.state==='SUBMITTING')observations.push(...observationStatements({component:'order',subject:intent.id,ok:false,code:intent.state==='UNKNOWN'?'ORDER_UNCERTAIN':'ORDER_SUBMITTING_STUCK'}));
     else observations.push(...observationStatements({component:'order',subject:intent.id,ok:true}));
    }
    // Resolve only terminal rows in this exact account, in one bounded atomic
    // request rather than one D1 lookup for every old incident.
    const checked=await db.batch([...observations,
     db.prepare("UPDATE health_observations SET ok=1,code='OK',last_attempt=?,last_success=?,failures=0 WHERE component='order' AND last_attempt<=? AND subject IN(SELECT id FROM trade_intents WHERE account_id=? AND mode='live' AND state IN('FILLED','CANCELED','EXPIRED','REJECTED'))").bind(at,at,at,env.ALPACA_EXPECTED_ACCOUNT_ID),
     db.prepare("UPDATE health_incidents SET resolved_at=?,last_seen=?,generation=generation+1 WHERE component='order' AND resolved_at IS NULL AND last_seen<=? AND subject IN(SELECT id FROM trade_intents WHERE account_id=? AND mode='live' AND state IN('FILLED','CANCELED','EXPIRED','REJECTED'))").bind(at,at,at,env.ALPACA_EXPECTED_ACCOUNT_ID),
     db.prepare("SELECT a.id FROM trade_execution_audits a WHERE a.account_id=? AND a.discrepancy=1 AND NOT EXISTS(SELECT 1 FROM trade_operator_actions op WHERE op.id='audit:'||a.id AND op.account_id=a.account_id AND op.action='acknowledge_discrepancy') LIMIT 1").bind(env.ALPACA_EXPECTED_ACCOUNT_ID)
    ]);
    const discrepancy=checked.at(-1).results[0];
    await observe({component:'reconciliation',subject:'execution-audit',ok:!discrepancy,code:'RECONCILIATION_FAILED'});
   }catch{await observe({component:'reconciliation',ok:false,code:'RECONCILIATION_FAILED'});}
  }
  let client,session,accountEligible=null,configurationSafe=null,shortingActive=false;
  // The owner's "Enable shorting" tap moves the broker to 2x with shorting on
  // and records it here. The watchdog must judge the account by the same rule
  // the order path does, or that tap reads as a blocked account forever.
  try{const row=await db.prepare('SELECT activated_at FROM live_trading_activation WHERE account_id=? AND policy_version=?').bind(env.ALPACA_EXPECTED_ACCOUNT_ID??'',SHORTING_ACTIVATION_VERSION).first();
   const activated=Date.parse(row?.activated_at);shortingActive=Number.isFinite(activated)&&activated<=at;}catch{shortingActive=false;}
  try{
   if(env.ALPACA_READ_MODE!=='live'||!env.ALPACA_EXPECTED_ACCOUNT_ID)throw Error('config');
   client=clientFactory({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:'live',expectedAccountId:env.ALPACA_EXPECTED_ACCOUNT_ID,allowLiveSubmission:false});
   session=await calendar(client,eastern(at).date,at);await observe({component:'calendar',ok:true});
  }catch{await observe({component:'calendar',ok:false,code:'CALENDAR_UNAVAILABLE'});}
  if(client){
   try{
    const [account,market]=await Promise.all([client.getAccount(),client.getClock()]);
    if(account?.id!==env.ALPACA_EXPECTED_ACCOUNT_ID)throw Error('account');
    if(!fresh(market?.timestamp,clock(),10000)){await observe({component:'broker',ok:false,code:'STALE_CLOCK'});}
    else{
     accountEligible=eligibleLiveAccount(account,{shortingActive});await observe({component:'broker',ok:accountEligible,code:'ACCOUNT_BLOCKED'});
     const failedQuotes=await db.prepare("SELECT subject,code FROM health_observations WHERE component='quotes' AND ok=0 AND subject LIKE 'market-data.quote.%' ORDER BY last_attempt LIMIT 2").all();
     const retryQuotes=failedQuotes.results.map(row=>({...row,symbol:row.subject.slice('market-data.quote.'.length)})).filter(row=>/^[A-Z][A-Z0-9.-]{0,14}$/.test(row.symbol));
     if(market.is_open===true){
      try{const quotes=await client.getLatestQuotes([...new Set(['SPY',...retryQuotes.map(row=>row.symbol)])]);const q=quotes?.SPY;await observe({component:'quotes',ok:fresh(q?.t,clock(),30000)&&Number(q?.bp)>0&&Number(q?.ap)>=Number(q?.bp),code:'STALE_QUOTE'});
       for(const row of retryQuotes){const quote=quotes?.[row.symbol];await observe({component:'quotes',subject:row.subject,ok:fresh(quote?.t,clock(),30000)&&Number(quote?.bp)>0&&Number(quote?.ap)>=Number(quote?.bp),code:'STALE_QUOTE'});}
      }catch{await observe({component:'quotes',ok:false,code:'QUOTE_PROVIDER_UNAVAILABLE'});}
     }else{
      await observe({component:'quotes',ok:true,code:'MARKET_CLOSED'});
      await db.batch([
       db.prepare("UPDATE health_observations SET ok=1,code='MARKET_CLOSED',last_attempt=?,last_success=?,failures=0 WHERE component='quotes' AND subject LIKE 'market-data.quote.%' AND code='STALE_QUOTE' AND last_attempt<=?").bind(at,at,at),
       db.prepare("UPDATE health_incidents SET resolved_at=?,last_seen=?,generation=generation+1 WHERE component='quotes' AND subject LIKE 'market-data.quote.%' AND code='STALE_QUOTE' AND resolved_at IS NULL AND last_seen<=?").bind(at,at,at)
      ]);
      const unavailable=retryQuotes.filter(row=>row.code==='QUOTE_PROVIDER_UNAVAILABLE');
      if(unavailable.length){try{const quotes=await client.getLatestQuotes(unavailable.map(row=>row.symbol));for(const row of unavailable){const q=quotes?.[row.symbol],ok=typeof q?.t==='string'&&Number.isFinite(Date.parse(q.t))&&Date.parse(q.t)<=clock()+2000&&Number(q.bp)>0&&Number(q.ap)>=Number(q.bp);await observe({component:'quotes',subject:row.subject,ok,code:ok?'MARKET_CLOSED':'QUOTE_PROVIDER_UNAVAILABLE'});}}catch{/* Keep a real provider failure unresolved until a matching successful read. */}}
     }
    }
   }catch{await observe({component:'broker',ok:false,code:'BROKER_UNAVAILABLE'});}
  }
  if(client&&typeof client.getAccountConfiguration==='function'){
   try{configurationSafe=accountSetupAccepted(await client.getAccountConfiguration(),{shortingActive});}catch{configurationSafe=false;}
   await observe({component:'broker',subject:'configuration',ok:configurationSafe,code:'READINESS_BLOCKED'});
  }
  const [activationRows,accessRows]=await db.batch([
   db.prepare('SELECT activated_at FROM live_trading_activation WHERE account_id=? AND policy_version=?').bind(env.ALPACA_EXPECTED_ACCOUNT_ID??'',CASH_ONLY_ACTIVATION_VERSION),
   db.prepare("SELECT enabled FROM claude_trade_access WHERE owner='owner'")
  ]);
  const activated=Date.parse(activationRows.results[0]?.activated_at),ready={accountEligible,cashOnlyConfiguration:configurationSafe,ownerActivated:Number.isFinite(activated)&&activated<=at,claudeDraftsEnabled:accessRows.results[0]?.enabled===1,executionConfigured:env.LIVE_TRADING_ENABLED==='true'&&Number.isFinite(Date.parse(env.LEGACY_WRITER_STOPPED_AT))&&Date.parse(env.LEGACY_WRITER_STOPPED_AT)<=at,externalClaudePermissions:'unverified',externalClaudeSchedule:'unverified'};
  const saveReadiness=db.prepare('INSERT INTO operational_readiness(singleton,checked_at,payload) VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload WHERE checked_at<=excluded.checked_at').bind(at,JSON.stringify(ready));
  if(session!==undefined)await research(session,clock(),monitoring.started_at);
  let backupChecks=[];
  if(env.BACKUP_MONITOR_ENABLED==='true'&&clock()-monitoring.started_at>3*MINUTE){
   const backup=await db.prepare("SELECT last_success FROM health_observations WHERE component='backup' AND subject=''").first();
   if(!backup?.last_success||clock()-backup.last_success>3*MINUTE)await observe({component:'backup',ok:false,code:'BACKUP_MISSING'});
   backupChecks=observationStatements({component:'backup',subject:'readiness',ok:true,code:'BACKUP_NOT_READY'},[],false,true);
  }
  const protectionChecks=env.LIVE_TRADING_ENABLED==='true'&&Number.isSafeInteger(monitoring.protection_started_at)&&at-monitoring.protection_started_at>5*MINUTE
   ?observationStatements({component:'protection',subject:'scheduler',ok:Number.isSafeInteger(monitoring.protection_last_attempt)&&monitoring.protection_last_attempt<=at&&at-monitoring.protection_last_attempt<=5*MINUTE,code:'PROTECTION_UNAVAILABLE'}):[];
  await dispatchAlerts();await observe({component:'cron',ok:true},[saveReadiness,...protectionChecks,...backupChecks]);return report?status():undefined;
 }
 async function status(){
  const at=clock(),[observed,rows,lastRows,cronRows,monitoringRows,runsRows,readyRows,backupRows]=await db.batch([
   // 513, not 512: the extra row reports truncation without a COUNT(*), which
   // scanned the whole table on every read for a number nothing displays.
   db.prepare('SELECT * FROM health_observations ORDER BY ok,last_attempt DESC,component,subject LIMIT 513'),
   db.prepare("SELECT * FROM health_incidents ORDER BY code='MONITOR_CAPACITY' DESC,resolved_at IS NOT NULL,last_seen DESC LIMIT 256"),
   db.prepare('SELECT * FROM health_push_attempts ORDER BY attempted_at DESC,id DESC LIMIT 1'),
   db.prepare("SELECT * FROM health_observations WHERE component='cron' AND subject=''"),
   db.prepare('SELECT started_at FROM health_monitoring WHERE singleton=1'),
   db.prepare("SELECT * FROM research_runs WHERE owner='owner' AND started_at>=? ORDER BY started_at DESC LIMIT 100").bind(at-RESEARCH_WINDOW),
   db.prepare('SELECT checked_at,payload FROM operational_readiness WHERE singleton=1'),
   db.prepare('SELECT * FROM backup_readiness WHERE singleton=1')
  ]);
  const truncated=observed.results.length>512;
  // Inside the grace period a fault is shown as being checked, not as an alert.
  const settling=new Set(rows.results.filter(row=>row.resolved_at===null&&at<alertDueAt({component:row.component,subject:row.subject,firstSeen:row.first_seen},runsRows.results.find(run=>run.run_key===row.subject.replace(/\.start$/,'')),alertGraceMs)).map(row=>row.component+'\n'+row.subject));
  const pending=row=>settling.has(row.component+'\n'+row.subject);
  const observations=(truncated?observed.results.slice(0,512):observed.results).map(row=>({component:row.component,subject:row.subject,ok:row.ok===1,code:row.code,lastAttemptAt:iso(row.last_attempt),lastSuccessAt:iso(row.last_success),consecutiveFailures:row.failures,...(row.ok!==1&&pending(row)?{pending:true}:{})}));
  const incidents=rows.results.map(row=>({id:row.id,kind:row.component,subject:row.subject,code:row.code,firstSeenAt:iso(row.first_seen),lastSeenAt:iso(row.last_seen),resolvedAt:iso(row.resolved_at),notification:{accepted:row.accepted,failed:row.failed,deliveryConfirmed:false},...(row.resolved_at===null&&pending(row)?{pending:true}:{})}));
  const last=lastRows.results[0],cron=cronRows.results[0],monitoring=monitoringRows.results[0],failedObservation=observed.results.some(row=>row.ok!==1&&!pending(row)),ready=readyRows.results[0],backup=backupRows.results[0];
  const backupFresh=env.BACKUP_MONITOR_ENABLED!=='true'||(Number.isSafeInteger(monitoring?.started_at)&&at-monitoring.started_at<=3*MINUTE)||Boolean(backup&&backup.checked_at<=at&&backup.checked_at>=at-3*MINUTE&&backup.signing_ready===1&&backup.subscription_count>0);
  return {checkedAt:iso(at),monitoringStartedAt:iso(monitoring?.started_at),healthy:backupFresh&&!failedObservation&&incidents.every(row=>row.resolvedAt!==null||row.pending)&&Boolean(cron?.last_success)&&at>=cron.last_success&&at-cron.last_success<=3*MINUTE,lastCronAt:iso(cron?.last_success),observations,observationsTruncated:truncated,observationCount:observations.length,incidents,researchRuns:runsRows.results.map(row=>({runKey:row.run_key,status:row.status,outcome:row.outcome,reportId:row.report_id,startedAt:iso(row.started_at),finishedAt:iso(row.finished_at)})),readiness:ready?{...JSON.parse(ready.payload),checkedAt:iso(ready.checked_at)}:{checkedAt:null,externalClaudePermissions:'unverified',externalClaudeSchedule:'unverified'},backupReadiness:backup?{checkedAt:iso(backup.checked_at),signingReady:backup.signing_ready===1,subscriptionCount:backup.subscription_count,lastPush:backup.last_push?JSON.parse(backup.last_push):null}:null,lastPush:last?{accepted:last.accepted,failed:last.failed,removed:last.removed,code:last.code,failures:safePushFailures(JSON.parse(last.failures??'[]')),attemptedAt:iso(last.attempted_at),deliveryConfirmed:false}:null};
 }
 return {runChecks,status,observe,dispatchAlerts,recordPush,recordBackup};
}
