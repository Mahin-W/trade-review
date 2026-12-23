import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createWatchdog} from '../src/watchdog.mjs';
import {createResearchRuns} from '../src/research-runs.mjs';
const NOW=Date.parse('2026-11-16T14:26:00.000Z');
async function completed(h,key){const m=key.match(/^research-(\d{4})(\d{2})(\d{2})T(\d{2})$/),slot=Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:00:00Z`);await h.db.prepare("INSERT INTO research_runs(owner,run_key,status,outcome,report_id,started_at,finished_at,kind,slot_at,coverage,public_report_id) VALUES('owner',?,'COMPLETED','report_created','fixture-receipt',?,?,'scheduled',?,'{\"sources\":[]}','fixture-receipt')").bind(key,slot,h.state.now,slot).run();}
function fixture(changes={}){
 const db=database(),calls=[],pushes=[],state={now:NOW,closed:false,calendar:[],quoteAge:0,fail:false,...changes};
 db.prepare("INSERT INTO subscriptions(id,owner,endpoint,subscription,created_at) VALUES('fixture-device','owner','https://web.push.apple.com/fixture','{}',?)").bind(NOW).run();
 const env={DB:db,ALPACA_READ_KEY:'private-key',ALPACA_READ_SECRET:'private-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'private-account'};
 const clientFactory=()=>({
  async getCalendar(start,end){calls.push('calendar');assert.equal(start,end);if(state.fail)throw Error('private-secret');return state.closed?[]:[{date:start,open:'09:30',close:state.closeAt??'16:00'}];},
  async getAccount(){calls.push('account');if(state.fail)throw Error('private-secret');return {id:env.ALPACA_EXPECTED_ACCOUNT_ID,status:state.accountStatus??'ACTIVE',currency:'USD',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false,short_market_value:'0',cash:'1000'};},
  async getClock(){calls.push('clock');return {timestamp:new Date(state.now-(state.clockAge??0)).toISOString(),is_open:state.marketOpen??false};},
  async getLatestQuotes(){calls.push('quotes');return {SPY:{bp:500,ap:500.01,t:new Date(state.now-state.quoteAge).toISOString()}};}
 });
 const push=async(_db,_owner,_env,message)=>{pushes.push(message);return state.pushResult??{accepted:1,failed:0,removed:0};};
 const watchdog=()=>createWatchdog(env,{alertGraceMs:0,now:()=>state.now,clientFactory,push});
 return {db,state,env,calls,pushes,watchdog,close:()=>db.close()};
}
test('missed scheduled research creates one durable incident and one alert, then recovery',async()=>{
 const h=fixture();try{
  const target=h.state.now;h.state.now-=30*60000;await h.watchdog().runChecks();h.state.now=target;
  await h.watchdog().runChecks();let status=await h.watchdog().status();assert.equal(status.incidents.filter(x=>x.kind==='research'&&!x.resolvedAt).length,1);assert.equal(h.pushes.length,1);
  assert.deepEqual(Object.keys(h.pushes[0]).sort(),['healthAlertId','healthComponent','healthState']);assert.equal(h.pushes[0].healthComponent,'research');
  h.state.now+=60000;await h.watchdog().runChecks();assert.equal(h.pushes.length,1);assert.equal(h.calls.filter(x=>x==='calendar').length,1);
  await completed(h,'research-20261116T14');
  await h.watchdog().runChecks();status=await h.watchdog().status();assert.equal(status.incidents.filter(x=>x.kind==='research'&&!x.resolvedAt).length,0);
  assert.equal(h.pushes.length,1,'a self-recovery adds no second alert');assert.equal(h.pushes[0].healthState,'problem');
  assert.doesNotMatch(JSON.stringify(status),/private-key|private-secret|private-account/);
 }finally{h.close();}
});
test('a research slot already recovered is never rewritten, so old receipts can age out',async()=>{
 // This statement is why the account burned its whole daily D1 write budget by
 // 16:07 two days running. The recovery sweep rewrote EVERY older research row
 // on every cron cycle -- 190 of them by December 8 -- and each rewrite reset
 // last_attempt, the exact column the 30-day prune tests. The rows could
 // therefore never expire, so the table grew without bound and the per-cycle
 // write cost grew with it: a November 17 receipt was still being written 21
 // days later. Quadratic writes out of a linear amount of history.
 const h=fixture();try{
  // Older than the slot that recovers, so the sweep covers it, but well inside
  // the 30-day retention, so the prune is not what moves it.
  const ancient=Date.parse('2026-11-15T14:00:00.000Z');
  const settledKey='research-20261115T14',failedKey='research-20261115T15';
  const read=key=>h.db.prepare("SELECT ok,code,failures,last_attempt,last_success FROM health_observations WHERE component='research' AND subject=?").bind(key).first();
  // Monitoring has to predate the slot, or the hour is never evaluated at all
  // and no recovery is reached -- the same setup the test above uses.
  const target=h.state.now;h.state.now-=30*60000;await h.watchdog().runChecks();h.state.now=target;
  h.db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('research',?,1,'OK',?,?,0)").bind(settledKey,ancient,ancient).run();
  h.db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('research',?,0,'RESEARCH_MISSING',?,NULL,2)").bind(failedKey,ancient).run();
  await completed(h,'research-20261116T14');
  await h.watchdog().runChecks();
  const settled=await read(settledKey);
  assert.equal(settled.last_attempt,ancient,'a row already marked OK keeps its original timestamp');
  assert.equal(settled.last_success,ancient);
  // The sweep must still do its real job: an older slot that genuinely failed
  // is recovered once a later run succeeds.
  const repaired=await read(failedKey);
  assert.equal(repaired.ok,1,'a failed older slot is still recovered');
  assert.equal(repaired.code,'OK');
  assert.equal(repaired.failures,0);
  assert.notEqual(repaired.last_attempt,ancient,'and that recovery does stamp the row');
  // Recovering twice must not keep writing it either.
  const stamped=repaired.last_attempt;
  h.state.now+=180000;
  await h.watchdog().runChecks();
  assert.equal((await read(failedKey)).last_attempt,stamped,'the second cycle rewrites nothing');
  assert.equal((await read(settledKey)).last_attempt,ancient,'and the already-OK row is still untouched');
 }finally{h.close();}
});

test('the skip applies only to rows that already equal what the sweep would write',async()=>{
 // The guard exists to avoid a no-op write, so it must key on the whole target
 // state. A row that is OK but still carries a failure count, or one that is
 // failed but has not been counted yet, is NOT already recovered and must
 // still be normalised -- otherwise a stale failure count or a stuck code
 // survives a recovery and keeps showing on the health screen.
 const h=fixture();try{
  const target=h.state.now;h.state.now-=30*60000;await h.watchdog().runChecks();h.state.now=target;
  const ancient=Date.parse('2026-11-15T14:00:00.000Z');
  const seed=(subject,ok,code,failures)=>h.db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('research',?,?,?,?,NULL,?)")
   .bind(subject,ok,code,ancient,failures).run();
  seed('research-20261115T11',1,'OK',3);             // healthy but miscounted
  seed('research-20261115T12',0,'RESEARCH_MISSING',0); // failed, never counted
  seed('research-20261115T13',1,'RESEARCH_MISSING',0); // ok flag and code disagree
  seed('research-20261115T10',0,'OK',0);               // and disagree the other way
  await completed(h,'research-20261116T14');
  await h.watchdog().runChecks();
  for(const subject of ['research-20261115T10','research-20261115T11','research-20261115T12','research-20261115T13']){
   const row=await h.db.prepare("SELECT ok,code,failures,last_attempt FROM health_observations WHERE component='research' AND subject=?").bind(subject).first();
   assert.equal(row.ok,1,subject);
   assert.equal(row.code,'OK',subject);
   assert.equal(row.failures,0,subject+' has its stale failure count cleared');
   assert.notEqual(row.last_attempt,ancient,subject+' was genuinely rewritten');
  }
 }finally{h.close();}
});

test('an aged-out research receipt is actually pruned once nothing refreshes it',async()=>{
 // The prune existed all along; the sweep just kept resetting the clock it
 // reads. With the sweep quiet, a 31-day-old OK receipt finally disappears.
 const h=fixture();try{
  const target=h.state.now;h.state.now-=30*60000;await h.watchdog().runChecks();h.state.now=target;
  const old=h.state.now-31*24*60*60*1000;
  h.db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('research','research-20261010T14',1,'OK',?,?,0)").bind(old,old).run();
  await completed(h,'research-20261116T14');
  await h.watchdog().runChecks();
  assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM health_observations WHERE subject='research-20261010T14'").first()).n,0,
   'a month-old healthy receipt is removed rather than rewritten forever');
 }finally{h.close();}
});

test('official closed calendar suppresses research expectations; DST dates use Eastern schedule',async()=>{
 const h=fixture({closed:true});try{await h.watchdog().runChecks();assert.equal(h.pushes.length,0);assert.equal((await h.watchdog().status()).healthy,true);}finally{h.close();}
 for(const [date,key] of [['2026-03-09T13:26:00.000Z','research-20260309T13'],['2026-11-02T14:26:00.000Z','research-20261102T14']]){
  const h=fixture({now:Date.parse(date)});try{const target=h.state.now;h.state.now-=30*60000;await h.watchdog().runChecks();h.state.now=target;await h.watchdog().runChecks();assert.ok((await h.watchdog().status()).incidents.some(x=>x.subject===key+'.start'));}finally{h.close();}
 }
});
test('returned UNKNOWN ages from first observation despite changing journal updatedAt and cron exceptions persist',async()=>{
 const h=fixture({closed:true});try{
  const id=crypto.randomUUID();await h.watchdog().runChecks({reconcile:async()=>({intents:[{id,state:'UNKNOWN',updatedAt:new Date(h.state.now).toISOString()}]})});
  const first=(await h.watchdog().status()).incidents.find(x=>x.kind==='order');assert.ok(first);
  h.state.now+=60000;await h.watchdog().runChecks({reconcile:async()=>({intents:[{id,state:'UNKNOWN',updatedAt:new Date(h.state.now).toISOString()}]})});
  assert.equal((await h.watchdog().status()).incidents.find(x=>x.kind==='order').firstSeenAt,first.firstSeenAt);
  await h.watchdog().runChecks({reconcile:async()=>{throw Error('broker-private-data');}});
  assert.ok((await h.watchdog().status()).incidents.some(x=>x.kind==='reconciliation'&&!x.resolvedAt));
 }finally{h.close();}
});
test('stale in-session quotes fail health without order writes and recover on fresh data',async()=>{
 const h=fixture({now:Date.parse('2026-11-16T14:35:00.000Z'),marketOpen:true,quoteAge:120000});try{
  await completed(h,'research-20261116T14');
  await h.watchdog().runChecks();assert.ok((await h.watchdog().status()).incidents.some(x=>x.code==='STALE_QUOTE'&&!x.resolvedAt));
  h.state.now+=60000;h.state.quoteAge=0;await h.watchdog().runChecks();assert.equal((await h.watchdog().status()).healthy,true);
 }finally{h.close();}
});
test('zero-subscriber attempts persist, back off and do not claim delivery',async()=>{
 const h=fixture({closed:true,pushResult:{accepted:0,failed:0,removed:0}});try{
  await h.db.prepare('DELETE FROM subscriptions').run();
  await h.watchdog().observe({component:'requests',ok:false,code:'REQUEST_FAILED'});await h.watchdog().dispatchAlerts();
  assert.equal(h.pushes.length,0);const status=await h.watchdog().status();assert.equal(status.lastPush.code,'NO_SUBSCRIPTIONS');assert.equal(status.lastPush.deliveryConfirmed,false);
  assert.ok(status.incidents.some(x=>x.kind==='push'&&!x.resolvedAt));
  await h.watchdog().dispatchAlerts();const attempts=h.pushes.length;await h.watchdog().dispatchAlerts();assert.equal(h.pushes.length,attempts);
  h.state.now+=60000;h.state.pushResult={accepted:1,failed:0,removed:0};await h.db.prepare("INSERT INTO subscriptions VALUES('enrolled','owner','https://web.push.apple.com/enrolled','{}',?)").bind(h.state.now).run();await h.watchdog().dispatchAlerts();assert.ok(h.pushes.length>attempts);assert.equal((await h.watchdog().status()).lastPush.deliveryConfirmed,false);
 }finally{h.close();}
});

test('a crash after provider acceptance leaves a durable lease and only bounded same-ID retry after expiry',async()=>{
 const h=fixture({closed:true});try{
  await h.watchdog().observe({component:'requests',ok:false,code:'REQUEST_FAILED'});
  const original=h.db.prepare.bind(h.db);let crash=true;
  h.db.prepare=sql=>{const statement=original(sql);if(sql.startsWith('UPDATE notification_deliveries SET state=?')&&crash){statement.run=async()=>{crash=false;throw Error('simulated process failure');};}return statement;};
  await assert.rejects(h.watchdog().dispatchAlerts(),/simulated process failure/);assert.equal(h.pushes.length,1);
  h.state.now+=60000;await h.watchdog().dispatchAlerts();assert.equal(h.pushes.length,1);
  h.state.now+=60000;await h.watchdog().dispatchAlerts();assert.equal(h.pushes.length,2);assert.equal(h.pushes[0].healthAlertId,h.pushes[1].healthAlertId);
  await h.watchdog().dispatchAlerts();assert.equal(h.pushes.length,2);
 }finally{h.close();}
});
test('an obsolete in-flight failure alert cannot mark its later recovery generation notified',async()=>{
 const h=fixture({closed:true});try{
  let release;const sent=[];
  const watchdog=createWatchdog(h.env,{alertGraceMs:0,now:()=>h.state.now,push:async(_db,_owner,_env,message)=>{sent.push(message);await new Promise(resolve=>release=resolve);return {accepted:1,failed:0,removed:0};}});
  await watchdog.observe({component:'requests',ok:false,code:'REQUEST_FAILED'});const dispatch=watchdog.dispatchAlerts();
  while(!release)await new Promise(resolve=>setImmediate(resolve));
  // Recovery is no longer pushed, so the in-flight alert must not be able to
  // mark the NEXT failure episode's generation as already notified.
  h.state.now+=1000;await watchdog.observe({component:'requests',ok:true});release();await dispatch;
  // A later, separate episode raises its own alert once it has persisted. A
  // re-opened incident no longer pushes on the transition alone, so the
  // episode has to reach three consecutive failures to be heard from again.
  h.state.now+=2*3600000;
  for(let attempt=0;attempt<3;attempt++){h.state.now+=1000;await watchdog.observe({component:'requests',ok:false,code:'REQUEST_FAILED'});}
  const next=watchdog.dispatchAlerts();release=null;while(sent.length<2||!release)await new Promise(resolve=>setImmediate(resolve));release();await next;
  assert.equal(sent[0].healthState,'problem');assert.equal(sent[1].healthState,'problem');
  assert.equal(sent.some(message=>message.healthState==='recovered'),false,'a self-recovery is never pushed');
 }finally{h.close();}
});
test('calendar failure and stale clock become safe failures; no weekday or stale-cache fallback is used',async()=>{
 const h=fixture({closed:true,fail:true});try{
  await h.watchdog().runChecks();const status=await h.watchdog().status();assert.equal(status.healthy,false);assert.ok(status.incidents.some(x=>x.code==='CALENDAR_UNAVAILABLE'));assert.ok(status.incidents.some(x=>x.code==='BROKER_UNAVAILABLE'));
  assert.doesNotMatch(JSON.stringify(status),/private-secret|private-account/);assert.equal(status.incidents.some(x=>x.kind==='research'),false);
  h.state.fail=false;h.state.now+=60000;await h.watchdog().runChecks();assert.equal((await h.watchdog().status()).healthy,true);
 }finally{h.close();}
});
test('hourly deadlines follow the official early close; a newer successful scheduled run recovers earlier misses',async()=>{
 const h=fixture({now:Date.parse('2026-11-27T13:59:00Z'),closeAt:'13:00'});try{
  await h.watchdog().runChecks();h.state.now=Date.parse('2026-11-27T14:25:00Z');await h.watchdog().runChecks();assert.equal(h.pushes.length,1);
  h.state.now=Date.parse('2026-11-27T15:09:00Z');await h.watchdog().runChecks();assert.equal(h.pushes.length,1);
  h.state.now+=60000;await h.watchdog().runChecks();assert.equal(h.pushes.length,2);
  const runs=createResearchRuns(h.db,{now:()=>h.state.now});await completed(h,'research-20261127T15');await h.watchdog().runChecks();
  assert.equal((await h.watchdog().status()).incidents.some(x=>x.kind==='research'&&!x.resolvedAt),false);
  // The missed 09:00 run stays absent: recovery must not fabricate its receipt.
  assert.equal((await runs.list()).some(x=>x.runKey==='research-20261127T14'),false);
  h.state.now=Date.parse('2026-11-27T17:14:00Z');await completed(h,'research-20261127T17');
  h.state.now=Date.parse('2026-11-27T18:20:00Z');await h.watchdog().runChecks();assert.equal((await h.watchdog().status()).incidents.some(x=>x.kind==='research'&&!x.resolvedAt),false);
 }finally{h.close();}
});
test('a fresh HTTP clock response with stale broker timestamp does not count as healthy market data',async()=>{
 const h=fixture({closed:true,clockAge:60000});try{await h.watchdog().runChecks();assert.ok((await h.watchdog().status()).incidents.some(x=>x.code==='STALE_CLOCK'));assert.equal(h.calls.includes('quotes'),false);}finally{h.close();}
});
test('concurrent dispatchers claim one alert and restart preserves the accepted generation',async()=>{
 const h=fixture({closed:true});try{
  await h.watchdog().observe({component:'requests',ok:false,code:'REQUEST_FAILED'});
  await Promise.all([h.watchdog().dispatchAlerts(),h.watchdog().dispatchAlerts()]);assert.equal(h.pushes.length,1);
  await h.watchdog().dispatchAlerts();assert.equal(h.pushes.length,1);
 }finally{h.close();}
});

test('initial monitoring after market close never retroactively alerts unscheduled runs and survives restart',async()=>{
 const h=fixture({now:Date.parse('2026-11-17T00:45:00.000Z')});try{
  await h.watchdog().runChecks();const started=(await h.watchdog().status()).monitoringStartedAt;
  assert.equal(started,new Date(h.state.now).toISOString());assert.equal(h.pushes.length,0);
  h.state.now=Date.parse('2026-11-17T14:09:00.000Z');await h.watchdog().runChecks();assert.equal(h.pushes.length,0);
  h.state.now+=60000;await h.watchdog().runChecks();assert.equal(h.pushes.length,1);
  assert.equal((await h.watchdog().status()).monitoringStartedAt,started);
 }finally{h.close();}
});
test('backup heartbeat gets initial grace, detects loss, and records a recovery without exposing tokens',async()=>{
 const h=fixture();h.env.BACKUP_MONITOR_ENABLED='true';try{
  await h.watchdog().runChecks();assert.equal(h.pushes.length,0);
  h.state.now+=4*60000;await h.watchdog().runChecks();assert.ok((await h.watchdog().status()).incidents.some(x=>x.kind==='backup'&&!x.resolvedAt));
  await h.watchdog().recordBackup({signingReady:true,subscriptionCount:1,lastPush:null});await h.watchdog().runChecks();
  const recovered=await h.watchdog().status();assert.equal(recovered.healthy,true);
  assert.equal(recovered.incidents.some(x=>x.kind==='backup'&&!x.resolvedAt),false,'the recovery is recorded');
  assert.equal(h.pushes.some(p=>p.healthState==='recovered'),false,'but it is not pushed');
 }finally{h.close();}
});
test('active incident saturation retains a visible overflow alarm without deleting active incidents',async()=>{
 const h=fixture({closed:true});try{
  for(let i=0;i<256;i++)await h.db.prepare('INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),'order',String(i),'ORDER_UNCERTAIN',h.state.now,h.state.now).run();
  await h.watchdog().observe({component:'broker',ok:false,code:'BROKER_UNAVAILABLE'});assert.ok((await h.watchdog().status()).incidents.some(row=>row.code==='MONITOR_CAPACITY'));
 }finally{h.close();}
});
test('a failed atomic observation cannot commit a false recovery',async()=>{
 const h=fixture({closed:true});try{
  await h.watchdog().runChecks();await h.watchdog().observe({component:'broker',ok:false,code:'BROKER_UNAVAILABLE'});
  const original=h.db.prepare.bind(h.db);h.db.prepare=sql=>{if(sql.includes('UPDATE health_incidents SET resolved_at='))throw Error('incident storage failure');return original(sql);};
  await assert.rejects(h.watchdog().observe({component:'broker',ok:true}));h.db.prepare=original;
  assert.equal((await h.watchdog().status()).healthy,false);
 }finally{h.close();}
});
test('inactive accounts fail readiness and closed markets do not claim freshly verified quotes',async()=>{
 const h=fixture({closed:true,accountStatus:'INACTIVE'});try{await h.watchdog().runChecks();const status=await h.watchdog().status();assert.equal(status.healthy,false);assert.ok(status.incidents.some(x=>x.code==='ACCOUNT_BLOCKED'));assert.equal(status.observations.find(x=>x.component==='quotes').code,'MARKET_CLOSED');assert.equal(h.calls.includes('quotes'),false);}finally{h.close();}
});
test('an empty reconciliation after lost configuration cannot invent recovery for a previous unknown order',async()=>{
 const h=fixture({closed:true});try{
  const id=crypto.randomUUID();await h.watchdog().runChecks({reconcile:async()=>({intents:[{id,state:'UNKNOWN'}]})});
  delete h.env.ALPACA_READ_KEY;h.state.now+=60000;await h.watchdog().runChecks({reconcile:async()=>({intents:[]})});
  assert.ok((await h.watchdog().status()).incidents.some(x=>x.subject===id&&!x.resolvedAt));
 }finally{h.close();}
});

test('verified close clears only session staleness; provider faults require matching recovery',async()=>{
 const h=fixture({closed:true});try{
  const w=h.watchdog();await w.observe({component:'quotes',subject:'market-data.quote.AAPL',ok:false,code:'STALE_QUOTE'});await w.observe({component:'quotes',subject:'market-data.quote.MSFT',ok:false,code:'QUOTE_PROVIDER_UNAVAILABLE'});
  await w.runChecks();const observations=(await w.status()).observations;
  assert.equal(observations.find(row=>row.subject==='market-data.quote.AAPL').code,'MARKET_CLOSED');
  assert.equal(observations.find(row=>row.subject==='market-data.quote.AAPL').ok,true);assert.equal(observations.find(row=>row.subject==='market-data.quote.MSFT').ok,false);
 }finally{h.close();}
});
test('official calendar is refreshed after one hour and ready state distinguishes unknown external permissions',async()=>{
 const h=fixture({closed:true});try{await h.watchdog().runChecks();h.state.now+=3600000;await h.watchdog().runChecks();assert.equal(h.calls.filter(row=>row==='calendar').length,2);
  const readiness=(await h.watchdog().status()).readiness;assert.equal(readiness.externalClaudePermissions,'unverified');assert.equal(readiness.externalClaudeSchedule,'unverified');assert.equal(readiness.ownerActivated,false);assert.equal(readiness.cashOnlyConfiguration,null);
 }finally{h.close();}
});
test('backup signing readiness is distinct from its successful liveness heartbeat',async()=>{
 const h=fixture({closed:true});try{const w=h.watchdog();await w.recordBackup({signingReady:false,subscriptionCount:1,lastPush:null});const status=await w.status();
  assert.equal(status.backupReadiness.signingReady,false);assert.equal(status.observations.find(row=>row.component==='backup'&&row.subject==='').ok,true);assert.equal(status.observations.find(row=>row.component==='backup'&&row.subject==='readiness').ok,false);
  await assert.rejects(w.recordBackup({signingReady:true,subscriptionCount:1,lastPush:{accepted:1,failed:0,removed:0,attemptedAt:new Date(h.state.now).toISOString(),deliveryConfirmed:true}}),e=>e.status===400);
 }finally{h.close();}
});

test('separate protection scheduler must run within its own grace and cannot be kept alive by watchdog checks',async()=>{
 const h=fixture({closed:true});try{h.env.LIVE_TRADING_ENABLED='true';
  await h.watchdog().runChecks();assert.ok(!(await h.watchdog().status()).incidents.some(row=>row.kind==='protection'));
  h.state.now+=5*60000+1;await h.watchdog().runChecks();
  let state=await h.watchdog().status();assert.equal(state.healthy,false);assert.ok(state.incidents.some(row=>row.kind==='protection'&&row.subject==='scheduler'&&!row.resolvedAt));
  h.state.now+=60000;await h.watchdog().runChecks();assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM health_observations WHERE component='protection' AND subject=''").first()).n,0);
  await h.watchdog().observe({component:'protection',ok:false,code:'PROTECTION_UNRESOLVED'});await h.watchdog().runChecks();
  state=await h.watchdog().status();assert.equal(state.healthy,false);assert.ok(state.incidents.some(row=>row.kind==='protection'&&row.subject===''&&!row.resolvedAt));assert.ok(state.incidents.find(row=>row.kind==='protection'&&row.subject==='scheduler').resolvedAt);
  h.state.now++;await h.watchdog().observe({component:'protection',ok:true});await h.watchdog().runChecks();assert.equal((await h.watchdog().status()).healthy,true);
  h.state.now+=5*60000+1;await h.watchdog().runChecks();assert.equal((await h.watchdog().status()).healthy,false);
 }finally{h.close();}
});

test('a missing scheduled start alerts at ten minutes, independently of the completion deadline',async()=>{
 const slot=Date.parse('2026-11-17T14:00:00Z'),key='research-20261117T14',h=fixture({now:slot-60000});try{
  await h.watchdog().runChecks();h.state.now=slot+9*60000;await h.watchdog().runChecks();
  assert.ok(!(await h.watchdog().status()).incidents.some(row=>row.kind==='research'));
  h.state.now=slot+10*60000;await h.watchdog().runChecks();
  let state=await h.watchdog().status();assert.ok(state.incidents.some(row=>row.subject===key+'.start'&&row.code==='RESEARCH_NOT_STARTED'&&!row.resolvedAt));
  assert.ok(!state.incidents.some(row=>row.subject===key));
  const runs=createResearchRuns(h.db,{now:()=>h.state.now,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]});
  await runs.start({runKey:key,scheduledHour:9,attemptKey:'watchdog-fixture'});
  await h.watchdog().runChecks();state=await h.watchdog().status();assert.ok(state.incidents.find(row=>row.subject===key+'.start').resolvedAt);
  h.state.now=slot+25*60000;await h.watchdog().runChecks();state=await h.watchdog().status();assert.ok(state.incidents.some(row=>row.subject===key&&row.code==='RESEARCH_MISSING'&&!row.resolvedAt));
  await h.db.prepare("UPDATE research_runs SET status='COMPLETED',outcome='report_created',report_id='receipt',public_report_id='receipt',coverage='{}',finished_at=? WHERE run_key=?").bind(h.state.now,key).run();
  await h.watchdog().runChecks();state=await h.watchdog().status();assert.ok(!state.incidents.some(row=>row.kind==='research'&&!row.resolvedAt));
  assert.equal(state.readiness.externalClaudePermissions,'unverified');
 }finally{h.close();}
});

test('an explicitly failed scheduled run is visible before either deadline',async()=>{
 const slot=Date.parse('2026-11-17T14:00:00Z'),h=fixture({now:slot-60000});try{
  await h.watchdog().runChecks();h.state.now=slot+2*60000;
  await h.db.prepare("INSERT INTO research_runs(owner,run_key,status,outcome,started_at,finished_at,kind,slot_at) VALUES('owner','research-20261117T14','FAILED','failed',?,?,'scheduled',?)").bind(slot,h.state.now,slot).run();
  await h.watchdog().runChecks();assert.ok((await h.watchdog().status()).incidents.some(row=>row.subject==='research-20261117T14'&&row.code==='RESEARCH_FAILED'&&!row.resolvedAt));
  h.state.now++;
  await h.db.prepare("UPDATE research_runs SET status='COMPLETED',outcome='report_created',report_id='receipt',public_report_id='receipt',coverage='{}',finished_at=? WHERE run_key='research-20261117T14'").bind(h.state.now).run();
  await h.watchdog().runChecks();assert.ok(!(await h.watchdog().status()).incidents.some(row=>row.kind==='research'&&!row.resolvedAt));
 }finally{h.close();}
});

test('an orphan STARTED row or expired attempt cannot satisfy the start check',async()=>{
 for(const orphan of [true,false]){
  const slot=Date.parse('2026-11-17T14:00:00Z'),h=fixture({now:slot-60000});try{
   await h.watchdog().runChecks();h.state.now=slot;
   const runs=createResearchRuns(h.db,{now:()=>h.state.now,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]});
   await runs.start({runKey:'research-20261117T14',scheduledHour:9,attemptKey:'lease-fixture'});
   if(orphan)await h.db.prepare('DELETE FROM research_run_attempts').run();
   h.state.now=slot+(orphan?10:31)*60000;await h.watchdog().runChecks();
   assert.ok((await h.watchdog().status()).incidents.some(row=>row.subject==='research-20261117T14.start'&&!row.resolvedAt));
  }finally{h.close();}
 }
});

test('start deadlines honor Eastern DST, official closure, early close and installation time',async()=>{
 for(const [date,key] of [['2026-03-09T13:10:00Z','research-20260309T13'],['2026-11-02T14:10:00Z','research-20261102T14']]){
  const target=Date.parse(date),h=fixture({now:target-11*60000});try{await h.watchdog().runChecks();h.state.now=target;await h.watchdog().runChecks();assert.ok((await h.watchdog().status()).incidents.some(row=>row.subject===key+'.start'&&row.code==='RESEARCH_NOT_STARTED'));}finally{h.close();}
 }
 for(const changes of [{closed:true},{closeAt:'13:00',now:Date.parse('2026-11-17T18:10:00Z')},{now:Date.parse('2026-11-17T14:05:00Z')}]){
  const h=fixture(changes);try{await h.watchdog().runChecks();h.state.now+=10*60000;await h.watchdog().runChecks();assert.ok(!(await h.watchdog().status()).incidents.some(row=>row.code==='RESEARCH_NOT_STARTED'));}finally{h.close();}
 }
});

test('fresh backup liveness cannot hide absent or stale signing and device readiness',async()=>{
 for(const initiallyReady of [false,true]){
  const h=fixture({closed:true});h.env.BACKUP_MONITOR_ENABLED='true';try{
   await h.watchdog().runChecks();if(initiallyReady)await h.watchdog().recordBackup({signingReady:true,subscriptionCount:1,lastPush:null});
   h.state.now+=4*60000;await h.watchdog().observe({component:'backup',ok:true});await h.watchdog().runChecks();
   let state=await h.watchdog().status();assert.equal(state.healthy,false);assert.equal(state.observations.find(row=>row.component==='backup'&&row.subject==='').ok,true);
   assert.ok(state.incidents.some(row=>row.kind==='backup'&&row.subject==='readiness'&&row.code==='BACKUP_NOT_READY'&&!row.resolvedAt));
   await h.watchdog().recordBackup({signingReady:true,subscriptionCount:1,lastPush:null});await h.watchdog().runChecks();state=await h.watchdog().status();assert.equal(state.healthy,true);
  }finally{h.close();}
 }
});

// D1's free tier allows 5 million rows read a day and the desk was spending
// 5.4M, so reads failed account-wide every afternoon. The health tables are
// tiny -- a few hundred rows -- but the status page reads every row of them,
// and it was being built on every three-minute tick and thrown away, plus a
// COUNT(*) over the same table for a number nothing renders. These two guards
// are about rows read, not correctness, and nothing else will catch a
// regression: the page would still be right, just unaffordable.
const recordSql=db=>{
 const sql=[],prepare=db.prepare.bind(db),batch=db.batch.bind(db);
 db.prepare=text=>{sql.push(String(text).replace(/\s+/g,' ').trim());return prepare(text);};
 db.batch=statements=>batch(statements);
 return sql;
};

test('the scheduled tick does not build the health page it throws away',async()=>{
 const h=fixture();try{
  const sql=recordSql(h.db);
  await h.watchdog().runChecks();
  const page=sql.filter(text=>/SELECT \* FROM health_observations ORDER BY/.test(text));
  assert.equal(page.length,0,`the tick read the observation page: ${JSON.stringify(page)}`);
  assert.equal(sql.filter(text=>/FROM research_runs WHERE owner=/.test(text)).length,0,'nor 30 days of research runs');
  // And asking for it still works, for the one caller that renders it.
  const reported=await h.watchdog().runChecks({report:true});
  assert.ok(Array.isArray(reported.observations),'report:true still returns the page');
  assert.equal(await h.watchdog().runChecks(),undefined,'while the default returns nothing to build');
 }finally{h.close();}
});

test('the health page reports truncation without counting the whole table',async()=>{
 const h=fixture();try{
  const sql=recordSql(h.db);
  const status=await h.watchdog().status();
  assert.equal(sql.filter(text=>/COUNT\(\*\).*FROM health_observations/i.test(text)).length,0,
   'a COUNT(*) scans every row for a number the page does not show');
  assert.equal(status.observationsTruncated,false,'and a short table is not called truncated');
  assert.equal(status.observationCount,status.observations.length);
 }finally{h.close();}
});

test('stale successful checks are pruned, because retention is what reads cost',async()=>{
 // 470 observation rows, 97% of them passing history nothing displays, were
 // scanned ~1,200 times a day: 1.5M D1 rows read, a third of the free tier.
 // The page shows the newest row per component, so week-old successes are
 // pure read cost. Failures and anything with an open incident must survive.
 const h=fixture();try{
  const old=h.state.now-9*86400000,recent=h.state.now-6*3600000;
  const add=async(component,subject,ok,at)=>h.db.prepare('INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES(?,?,?,?,?,?,0)')
   .bind(component,subject,ok,ok?'OK':'REQUEST_FAILED',at,ok?at:null).run();
  await add('research','stale-pass',1,old);
  await add('research','recent-pass',1,recent);
  // Sits between the old 7-day window and the current 2-day one, so it is what
  // pins the boundary: a 9-day-old row is pruned by either and proves nothing.
  await add('research','quiet-4d-pass',1,h.state.now-4*86400000);
  // A failure whose incident was already resolved. Note the honest limit of
  // this case: the tick reopens that incident, so the row ends up protected by
  // the open-incident clause rather than by `ok=1`. Removing `ok=1` therefore
  // survives mutation -- no constructible case distinguishes them. The clause
  // is kept as intent (failures are never aged out) and is NOT covered here.
  await add('requests','stale-fail',0,old);
  await h.db.prepare("INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen,resolved_at) VALUES('closed-1','requests','stale-fail','REQUEST_FAILED',?,?,?)").bind(old,old,old).run();
  await add('requests','stale-pass-with-incident',1,old);
  await h.db.prepare("INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen) VALUES('open-1','requests','stale-pass-with-incident','REQUEST_FAILED',?,?)").bind(old,old).run();
  await h.watchdog().runChecks();
  const left=new Set((await h.db.prepare('SELECT subject FROM health_observations').all()).results.map(row=>row.subject));
  assert.equal(left.has('stale-pass'),false,'a week-old passing check is dropped');
  assert.equal(left.has('quiet-4d-pass'),false,'and so is one that went quiet four days ago');
  assert.equal(left.has('recent-pass'),true,'a still-refreshed one is kept');
  assert.equal(left.has('stale-fail'),true,'a failure is never pruned by age, even once its incident closed');
  assert.equal(left.has('stale-pass-with-incident'),true,'nor one an open incident still refers to');
 }finally{h.close();}
});

test('the health page reads a bounded window of research runs, not the whole table',async()=>{
 const h=fixture();try{
  const row=async(key,at)=>h.db.prepare("INSERT INTO research_runs(owner,run_key,status,outcome,report_id,started_at,finished_at,kind,slot_at,coverage,public_report_id) VALUES('owner',?,'COMPLETED','report_created','r',?,?,'scheduled',?,'{\"sources\":[]}','r')").bind(key,at,at,at).run();
  await row('research-recent',h.state.now-3*86400000);
  await row('research-ancient',h.state.now-25*86400000);
  const keys=(await h.watchdog().status()).researchRuns.map(entry=>entry.runKey);
  assert.ok(keys.includes('research-recent'));
  assert.equal(keys.includes('research-ancient'),false,'a month-old run is outside the window the grid shows');
 }finally{h.close();}
});
