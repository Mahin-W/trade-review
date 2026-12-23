import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createWatchdog} from '../src/watchdog.mjs';
import {sendNotification,saveSubscription} from '../src/push.mjs';
import {createTradeIntentStore} from '../src/trade-intents.mjs';
import {mintProof} from './context-fixture.mjs';
const NOW=Date.parse('2026-11-17T01:30:00Z');
const load=async()=>{const module=await import('../src/notification-outbox.mjs');assert.equal(typeof module.createNotificationOutbox,'function');return module.createNotificationOutbox;};
async function device(db,id){await db.prepare('INSERT INTO subscriptions(id,owner,endpoint,subscription,created_at) VALUES(?,?,?,?,?)').bind(id,'owner',`https://web.push.apple.com/${id}`,'{}',NOW).run();}
test('durable report trigger survives a process dying before a notification hook',async()=>{
 const db=database();try{
  await db.prepare('INSERT INTO research_reports VALUES(?,?,?,?,?,?)').bind('report-id','owner','research-20261117T01','{}','a'.repeat(64),NOW).run();
  const rows=await db.prepare('SELECT * FROM notification_events').all();assert.equal(rows.results.length,1);assert.deepEqual(JSON.parse(rows.results[0].payload),{researchId:'report-id'});
  await device(db,'one');let calls=0;const factory=await load();const outbox=factory({DB:db},{alertGraceMs:0,now:()=>NOW,send:async()=>{calls++;return {accepted:1,failed:0,removed:0};}});
  assert.equal((await outbox.dispatch()).accepted,1);await outbox.dispatch();assert.equal(calls,1);
 }finally{db.close();}
});

test('a saved one-hour card precedes older six-hour report and health notices without discarding their deliveries',async()=>{
 const db=database();try{
  await device(db,'one');
  await db.prepare('INSERT INTO research_reports VALUES(?,?,?,?,?,?)').bind('older-report','owner','research-20261117T01','{}','a'.repeat(64),NOW-180000).run();
  const watchdog=createWatchdog({DB:db},{alertGraceMs:0,now:()=>NOW-120000});
  await watchdog.observe({component:'broker',ok:false,code:'BROKER_UNAVAILABLE'});
  const scope={owner:'owner',accountId:'synthetic',mode:'live',policyVersion:'v1'},proof=await mintProof(db,scope,'DEMO',NOW);
  const intent=await createTradeIntentStore(db,scope).createPending({order:{symbol:'DEMO',side:'sell',qty:'1',limitPrice:'100',timeInForce:'day'},rationale:'Synthetic saved card.',risk:'Synthetic risk.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]},{now:NOW,contextReceiptId:proof.contextReceiptId});
  const factory=await load(),sent=[],outbox=factory({DB:db},{alertGraceMs:0,now:()=>NOW+1000,send:async(_db,_owner,_env,message)=>{sent.push(message);return {accepted:1,failed:0,removed:0};}});
  const first=await outbox.dispatch({maxDeliveries:1});
  assert.equal(first.accepted,1);
  // The alert names the reviewed trade, so the phone says what it is for.
  assert.deepEqual(sent,[{tradeIntentId:intent.id,tradeSymbol:'DEMO',tradeSide:'sell',tradeQty:'1'}]);
  assert.equal((await db.prepare('SELECT expires_at FROM notification_events WHERE id=?').bind('trade:'+intent.id).first()).expires_at,NOW+5400000);
  assert.equal((await outbox.summary()).pending,2);
  await outbox.dispatch({maxDeliveries:1});await outbox.dispatch({maxDeliveries:1});await outbox.dispatch({maxDeliveries:1});
  assert.equal(sent.length,3);assert.ok(sent.some(message=>message.researchId==='older-report'));assert.ok(sent.some(message=>message.healthComponent==='broker'&&message.healthState==='problem'));
  assert.equal((await outbox.summary()).pending,0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE state='accepted' AND attempts=1").first()).n,3);
 }finally{db.close();}
});

test('deadline priority skips future retries and active leases and never sends expired notifications',async()=>{
 const db=database();try{
  await device(db,'one');let now=NOW;const sent=[],factory=await load();
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,message)=>{sent.push(message);return {accepted:1,failed:0,removed:0};}});
  for(const [id,expiresAt] of [['expired',NOW],['retry',NOW+60000],['leased',NOW+120000]])await outbox.enqueue({id,owner:'owner',kind:'trade',payload:{tradeIntentId:id},createdAt:NOW-60000,expiresAt});
  await db.prepare("UPDATE notification_events SET next_attempt=? WHERE id='retry'").bind(NOW+30000).run();
  await db.prepare("UPDATE notification_events SET lease_token='another-dispatch',lease_until=? WHERE id='leased'").bind(NOW+45000).run();
  await outbox.enqueue({id:'ready-health',owner:'owner',kind:'health',payload:{healthAlertId:'health-fixture',healthComponent:'broker',healthState:'problem'},createdAt:NOW-1000,expiresAt:NOW+6*3600000});
  await outbox.dispatch({maxDeliveries:1});assert.deepEqual(sent.map(message=>message.tradeIntentId??message.healthAlertId),['health-fixture']);
  now=NOW+30000;await outbox.dispatch({maxDeliveries:1});assert.equal(sent.at(-1).tradeIntentId,'retry');
  now=NOW+45000;await outbox.dispatch({maxDeliveries:1});assert.equal(sent.at(-1).tradeIntentId,'leased');
  await outbox.dispatch({maxDeliveries:1});assert.equal(sent.length,3);assert.equal((await outbox.summary()).pending,0);
  assert.notEqual((await db.prepare("SELECT completed_at FROM notification_events WHERE id='expired'").first()).completed_at,null);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE event_id='expired'").first()).n,0);
 }finally{db.close();}
});
test('per-device retry never resends the already accepted device and uses exact relevance deadline',async()=>{
 const factory=await load(),db=database();try{
  await device(db,'one');await device(db,'two');let now=NOW,fail=true;const calls=[];
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,_payload,_fetch,_auth,delivery)=>{calls.push(delivery);return delivery.subscriptionIds[0]==='two'&&fail?{accepted:0,failed:1,removed:0,failures:[{stage:'push',status:503,code:'ServiceUnavailable'}]}:{accepted:1,failed:0,removed:0};}});
  await outbox.enqueue({id:'synthetic-card',owner:'owner',kind:'trade',payload:{tradeIntentId:'card'},createdAt:NOW,expiresAt:NOW+1800000});
  assert.equal((await outbox.dispatch()).accepted,1);assert.deepEqual(calls.map(x=>x.subscriptionIds[0]),['one','two']);
  await outbox.dispatch();assert.equal(calls.length,2);now+=60000;fail=false;await outbox.dispatch();assert.deepEqual(calls.map(x=>x.subscriptionIds[0]),['one','two','two']);
  assert.ok(calls.every(x=>x.expiresAt===NOW+1800000));assert.equal((await outbox.summary()).pending,0);
 }finally{db.close();}
});
test('zero devices stays queued until enrollment, while expired work never pushes',async()=>{
 const factory=await load(),db=database();try{let now=NOW,calls=0;
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async()=>{calls++;return {accepted:1,failed:0,removed:0};}});
  await outbox.enqueue({id:'waiting',owner:'owner',kind:'research',payload:{researchId:'report'},createdAt:now,expiresAt:now+3600000});
  assert.equal((await outbox.dispatch()).attempted,0);assert.equal((await outbox.summary()).pending,1);
  await device(db,'one');await outbox.dispatch();assert.equal(calls,1);
  await outbox.enqueue({id:'expired',owner:'owner',kind:'trade',payload:{tradeIntentId:'card'},createdAt:now,expiresAt:now+1000});now+=1000;await outbox.dispatch();assert.equal(calls,1);
 }finally{db.close();}
});

test('an unannounced continuing incident survives its notification TTL and late enrollment',async()=>{
 const factory=await load(),db=database();try{let now=NOW;const sent=[],w=createWatchdog({DB:db},{alertGraceMs:0,now:()=>now});
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,message)=>{sent.push(message);return {accepted:1,failed:0,removed:0};}});
  await w.observe({component:'research',subject:'synthetic-slot',ok:false,code:'RESEARCH_MISSING'});await outbox.dispatch();
  const original=await db.prepare("SELECT * FROM notification_events WHERE kind='health'").first();now+=6*3600000+1;await outbox.dispatch();
  await device(db,'late');await outbox.dispatch();assert.equal(sent.length,1);assert.equal(sent[0].healthAlertId,original.subject);
  const renewed=await db.prepare('SELECT * FROM notification_events WHERE id=?').bind(original.id).first();assert.equal(renewed.created_at,original.created_at);assert.equal(renewed.expires_at,now+6*3600000);
  assert.equal((await db.prepare('SELECT generation FROM health_incidents').first()).generation,1);await outbox.dispatch();assert.equal(sent.length,1);
 }finally{db.close();}
});

test('health TTL renewal preserves accepted devices, while recovered alerts and expired cards stay retired',async()=>{
 const factory=await load(),db=database();try{let now=NOW,failing=true;const sent=[],w=createWatchdog({DB:db},{alertGraceMs:0,now:()=>now});
  await device(db,'one');await device(db,'two');
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,message,_fetch,_auth,delivery)=>{sent.push({message,id:delivery.subscriptionIds[0]});return failing&&delivery.subscriptionIds[0]==='two'?{accepted:0,failed:1,removed:0}:{accepted:1,failed:0,removed:0};}});
  await w.observe({component:'broker',ok:false,code:'BROKER_UNAVAILABLE'});await outbox.dispatch();
  await outbox.enqueue({id:'expired-card',owner:'owner',kind:'trade',payload:{tradeIntentId:'synthetic-card'},createdAt:now,expiresAt:now+60000});
  now+=6*3600000+1;failing=false;await outbox.dispatch();assert.deepEqual(sent.map(row=>row.id),['one','two','two']);
  await w.observe({component:'broker',ok:true});now+=6*3600000+1;await outbox.dispatch();assert.equal(sent.length,3);
  assert.equal((await outbox.summary()).pending,0);assert.ok(sent.every(row=>row.message.healthAlertId));
 }finally{db.close();}
});

test('removing every obsolete device cannot retire an unannounced current health incident',async()=>{
 const factory=await load(),db=database();try{let now=NOW;const calls=[],w=createWatchdog({DB:db},{alertGraceMs:0,now:()=>now});await device(db,'obsolete');
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(db,_owner,_env,_message,_fetch,_auth,delivery)=>{
   const id=delivery.subscriptionIds[0];calls.push(id);if(id==='obsolete'){await db.prepare('DELETE FROM subscriptions WHERE id=?').bind(id).run();return {accepted:0,failed:0,removed:1};}return {accepted:1,failed:0,removed:0};
  }});
  await w.observe({component:'broker',ok:false,code:'BROKER_UNAVAILABLE'});await outbox.dispatch();now+=1000;await device(db,'replacement');await outbox.dispatch();
  assert.deepEqual(calls,['obsolete','replacement']);assert.equal((await db.prepare('SELECT notified_generation FROM health_incidents').first()).notified_generation,1);
 }finally{db.close();}
});

test('five historical delivery rows cannot crowd a newly enrolled recipient out of dispatch',async()=>{
 const factory=await load(),db=database();try{let now=NOW,first=true;const calls=[];
  for(const id of ['a1','a2','a3','a4','a5'])await device(db,id);
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,_message,_fetch,_auth,delivery)=>{const id=delivery.subscriptionIds[0];calls.push(id);return first?{accepted:0,failed:1,removed:0}:{accepted:1,failed:0,removed:0};}});
  await outbox.enqueue({id:'rotation',owner:'owner',kind:'research',payload:{researchId:'report'},createdAt:now,expiresAt:now+3600000});await outbox.dispatch({maxDeliveries:5});
  await db.prepare('DELETE FROM subscriptions').run();now+=1000;await device(db,'z-current');first=false;await outbox.dispatch();
  assert.deepEqual(calls,['a1','a2','a3','a4','a5','z-current']);await outbox.dispatch();assert.equal(calls.length,6);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE state='removed'").first()).n,5);
 }finally{db.close();}
});
test('successful delivery to another device cannot recover a still-failing notification channel',async()=>{
 const factory=await load(),db=database();try{let now=NOW,failed=true;await device(db,'one');await device(db,'two');
  const send=async(_db,_owner,_env,_message,_fetch,_auth,delivery)=>delivery.subscriptionIds[0]==='one'&&failed?{accepted:0,failed:1,removed:0}:{accepted:1,failed:0,removed:0};
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send}),watchdog=createWatchdog({DB:db},{alertGraceMs:0,now:()=>now,push:send});
  await outbox.enqueue({id:'two-device-failure',owner:'owner',kind:'research',payload:{researchId:'report'},createdAt:now,expiresAt:now+3600000});
  await watchdog.dispatchAlerts();now++;await watchdog.dispatchAlerts();
  assert.equal((await db.prepare("SELECT ok FROM health_observations WHERE component='push' AND subject=''").first()).ok,0);
  // An older success callback arriving after a durable failed-device update
  // must inspect the current queue within its observation transaction.
  await watchdog.recordPush({accepted:1,failed:0,removed:0});
  assert.equal((await db.prepare("SELECT ok FROM health_observations WHERE component='push' AND subject=''").first()).ok,0);
  now+=60000;failed=false;for(let i=0;i<6;i++)await watchdog.dispatchAlerts();
  assert.equal((await db.prepare("SELECT ok FROM health_observations WHERE component='push' AND subject=''").first()).ok,1);
 }finally{db.close();}
});
test('atomic observation cannot leave an older incident after a newer success',async()=>{
 const db=database();try{let now=NOW,release,entered;const gate=new Promise(resolve=>entered=resolve),original=db.prepare.bind(db);let block=true;
  db.prepare=sql=>{const statement=original(sql);if(block&&sql.includes('INSERT INTO health_incidents')){block=false;const run=statement.run.bind(statement);statement.run=async()=>{entered();await new Promise(resolve=>release=resolve);return run();};}return statement;};
  const w=createWatchdog({DB:db},{alertGraceMs:0,now:()=>now}),old=w.observe({component:'requests',subject:'race',ok:false,code:'REQUEST_FAILED'});await gate;now++;
  const success=w.observe({component:'requests',subject:'race',ok:true});await new Promise(resolve=>setImmediate(resolve));release();await Promise.all([old,success]);
  assert.equal((await db.prepare("SELECT ok FROM health_observations WHERE subject='race'").first()).ok,1);
  assert.notEqual((await db.prepare("SELECT resolved_at FROM health_incidents WHERE subject='race'").first())?.resolved_at,null);
 }finally{db.close();}
});
test('resolved history cannot prevent a fresh critical incident or hide its diagnostic',async()=>{
 const db=database();try{const w=createWatchdog({DB:db},{alertGraceMs:0,now:()=>NOW});
  for(let i=0;i<256;i++)await db.prepare('INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen,resolved_at,generation,notified_generation) VALUES(?,?,?,?,?,?,?,1,1)').bind(`old${i}`,'requests',String(i),'REQUEST_FAILED',NOW-1,NOW-1,NOW-1).run();
  for(let i=0;i<520;i++)await w.observe({component:'requests',subject:`a${i}`,ok:true});
  await w.observe({component:'requests',subject:'zzz-new',ok:false,code:'REQUEST_FAILED'});
  assert.equal((await db.prepare("SELECT resolved_at FROM health_incidents WHERE subject='zzz-new'").first()).resolved_at,null);
  const status=await w.status();assert.equal(status.healthy,false);assert.ok(status.observations.some(row=>row.subject==='zzz-new'));assert.equal(status.observationsTruncated,true);
 }finally{db.close();}
});

test('real push preparation plus worst-case monitoring and five devices stays below Free D1 query budget',async()=>{
 const db=database();try{
  let now=Date.now(),queries=0,inBatch=false,external=2;const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']),jwk=await crypto.subtle.exportKey('jwk',pair.privateKey),publicKey=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('base64url');
  const env={DB:db,ALPACA_READ_KEY:'synthetic',ALPACA_READ_SECRET:'synthetic',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'synthetic',BACKUP_MONITOR_ENABLED:'true',VAPID_PUBLIC_KEY:publicKey,VAPID_PRIVATE_KEY:jwk.d,VAPID_SUBJECT:'mailto:audit@example.invalid'};
  for(let i=0;i<5;i++)await saveSubscription(db,'owner',{endpoint:`https://web.push.apple.com/fixture${i}`,keys:{p256dh:publicKey,auth:Buffer.alloc(16,1).toString('base64url')}},now);
  let pushes=0;const push=(db,owner,env,message,_fetch,auth,delivery)=>sendNotification(db,owner,env,message,async()=>{pushes++;return new Response(null,{status:201});},auth,delivery);
  const clientFactory=()=>{const client={getCalendar:async date=>[{date,open:'09:30',close:'16:00'}],getAccount:async()=>({id:'synthetic',status:'ACTIVE',currency:'USD',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false,short_market_value:'0',cash:'1000'}),getClock:async()=>({timestamp:new Date(now).toISOString(),is_open:true}),getAccountConfiguration:async()=>({max_margin_multiplier:'1',no_shorting:true}),getLatestQuotes:async symbols=>Object.fromEntries(symbols.map(symbol=>[symbol,{bp:100,ap:100.01,t:new Date(now).toISOString()}]))};return Object.fromEntries(Object.entries(client).map(([name,fn])=>[name,async(...args)=>{external++;return fn(...args);}]))};
  const w=createWatchdog(env,{alertGraceMs:0,now:()=>now,clientFactory,push});for(const symbol of ['AAPL','MSFT','GOOG','AMZN'])await w.observe({component:'quotes',subject:`market-data.quote.${symbol}`,ok:false,code:'STALE_QUOTE'});await w.observe({component:'requests',subject:'api.settings',ok:false,code:'REQUEST_FAILED'});
  await db.prepare('INSERT INTO health_monitoring(singleton,started_at) VALUES(1,?)').bind(now-2*86400000).run();
  const prepare=db.prepare.bind(db),batch=db.batch.bind(db),count=()=>{queries++;assert.ok(queries<=50,`D1 invocation exceeded50 queries (${queries})`);};
  db.prepare=sql=>{const statement=prepare(sql);for(const method of ['first','all','run']){const original=statement[method].bind(statement);statement[method]=async()=>{if(!inBatch)count();return original();};}return statement;};
  db.batch=async statements=>{count();inBatch=true;try{return await batch(statements);}finally{inBatch=false;}};
  await w.runChecks({reconcile:async()=>{for(let i=0;i<12;i++)await db.prepare('SELECT 1').first();return {intents:[{id:'11111111-1111-4111-8111-111111111111',state:'UNKNOWN'}]};}});
  assert.ok(pushes>0);assert.ok(pushes<=2);assert.ok(queries+external+pushes<=50,`Total subrequest budget exceeded: ${queries+external+pushes}`);console.log(`Quota regression: ${queries}/50 D1 invocations, ${queries+external+pushes}/50 total including reserved broker lookups, five enrolled devices.`);
 }finally{db.close();}
});

test('trade lifecycle events are transactional, distinguish real fills, and retire decided card notifications',async()=>{
 const db=database();try{
  const at=NOW+999,stamp=delta=>new Date(at+delta).toISOString(),scope={owner:'owner',accountId:'synthetic',mode:'live',policyVersion:'v1'};
  const proof=await mintProof(db,scope,'DEMO',at),store=createTradeIntentStore(db,scope);
  const intent=await store.createPending({order:{symbol:'DEMO',side:'buy',qty:'1',limitPrice:'100',timeInForce:'day'},rationale:'Synthetic test.',risk:'Synthetic risk.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]},{now:at,contextReceiptId:proof.contextReceiptId}),id=intent.id,hash=intent.payloadHash;
  const card=await db.prepare("SELECT * FROM notification_events WHERE kind='trade'").first();assert.equal(card.created_at,at);assert.equal(card.expires_at,at+5400000);
  await store.decideExplicit(id,{payloadHash:hash,reviewerId:'owner',decision:'approve',now:at+1});
  assert.notEqual((await db.prepare('SELECT completed_at FROM notification_events WHERE id=?').bind(card.id).first()).completed_at,null);
  await db.prepare("UPDATE trade_intents SET state='SUBMITTING',client_order_id='synthetic-order',reserved_cash=1,remaining_qty=1,updated_at=? WHERE id=?").bind(stamp(2),id).run();
  await db.prepare("UPDATE trade_intents SET state='ACKNOWLEDGED',updated_at=? WHERE id=?").bind(stamp(3),id).run();
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM notification_events WHERE kind='order' AND json_extract(payload,'$.tradeState')='FILLED'").first()).n,0);
  for(const [delta,filled] of [[4,0.5],[5,0.5],[6,0.6]])await db.prepare("UPDATE trade_intents SET state='PARTIALLY_FILLED',filled_qty=?,remaining_qty=?,reserved_cash=?,updated_at=? WHERE id=?").bind(filled,1-filled,1-filled,stamp(delta),id).run();
  await db.prepare("UPDATE trade_intents SET state='FILLED',filled_qty=1,remaining_qty=0,reserved_cash=0,updated_at=? WHERE id=?").bind(stamp(7),id).run();
  const events=(await db.prepare("SELECT payload FROM notification_events WHERE kind='order' ORDER BY created_at").all()).results.map(row=>JSON.parse(row.payload));
  assert.deepEqual(events.map(row=>row.tradeState),['ACKNOWLEDGED','PARTIALLY_FILLED','PARTIALLY_FILLED','FILLED']);assert.ok(events.every(row=>Object.keys(row).sort().join(',')==='tradeIntentId,tradeState'));
 }finally{db.close();}
});

test('late-created card notification expires at the earlier immutable context deadline',async()=>{
 const db=database();try{const scope={owner:'owner',accountId:'synthetic',mode:'live',policyVersion:'v1'},proof=await mintProof(db,scope,'DEMO',NOW),store=createTradeIntentStore(db,scope);
  const item=await store.createPending({order:{symbol:'DEMO',side:'buy',qty:'1',limitPrice:'100',timeInForce:'day'},rationale:'Synthetic test.',risk:'Synthetic risk.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]},{now:NOW+119000,contextReceiptId:proof.contextReceiptId});
  const event=await db.prepare('SELECT expires_at FROM notification_events WHERE id=?').bind('trade:'+item.id).first();assert.equal(event.expires_at,Date.parse(item.evidence.validUntil));assert.ok(event.expires_at<Date.parse(item.expiresAt));
 }finally{db.close();}
});
test('an unsent partial fill cannot retry after the newer terminal result',async()=>{
 const db=database();try{const factory=await load(),scope={owner:'owner',accountId:'synthetic',mode:'live',policyVersion:'v1'},proof=await mintProof(db,scope,'DEMO',NOW),store=createTradeIntentStore(db,scope);let now=NOW;
  const item=await store.createPending({order:{symbol:'DEMO',side:'buy',qty:'1',limitPrice:'100',timeInForce:'day'},rationale:'Synthetic.',risk:'Synthetic risk.',sources:[{title:'SEC',url:'https://www.sec.gov/'}]},{now,contextReceiptId:proof.contextReceiptId});await store.decideExplicit(item.id,{decision:'approve',payloadHash:item.payloadHash,reviewerId:'owner',now:++now});
  await db.prepare("UPDATE trade_intents SET state='SUBMITTING',client_order_id='synthetic-order',reserved_cash=100,remaining_qty=1,updated_at=? WHERE id=?").bind(new Date(++now).toISOString(),item.id).run();
  await db.prepare("UPDATE trade_intents SET state='PARTIALLY_FILLED',filled_qty=0.5,reserved_cash=50,remaining_qty=0.5,updated_at=? WHERE id=?").bind(new Date(++now).toISOString(),item.id).run();await device(db,'one');
  const calls=[],outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,message)=>{calls.push(message.tradeState);return message.tradeState==='PARTIALLY_FILLED'?{accepted:0,failed:1,removed:0}:{accepted:1,failed:0,removed:0};}});await outbox.dispatch();
  await db.prepare("UPDATE trade_intents SET state='FILLED',filled_qty=1,reserved_cash=0,remaining_qty=0,updated_at=? WHERE id=?").bind(new Date(++now).toISOString(),item.id).run();await outbox.dispatch();now+=120000;await outbox.dispatch();assert.deepEqual(calls,['PARTIALLY_FILLED','FILLED']);
 }finally{db.close();}
});

test('protective coverage health is a finite generic notification and stays unhealthy until confirmed recovery',async()=>{
 const db=database();try{await device(db,'one');let now=NOW;const messages=[],w=createWatchdog({DB:db},{alertGraceMs:0,now:()=>now,push:async(_db,_owner,_env,message)=>{messages.push(message);return {accepted:1,failed:0,removed:0};}});
  await w.observe({component:'protection',ok:false,code:'PROTECTION_UNRESOLVED'});await w.dispatchAlerts();
  const failed=await w.status();assert.equal(failed.healthy,false);assert.ok(failed.observations.some(row=>row.component==='protection'&&row.code==='PROTECTION_UNRESOLVED'&&!row.ok));
  assert.deepEqual(Object.keys(messages[0]).sort(),['healthAlertId','healthComponent','healthState']);assert.equal(messages[0].healthComponent,'protection');
  // The recovery is recorded, but a self-recovery is never pushed.
  now++;await w.observe({component:'protection',ok:true});await w.dispatchAlerts();
  // Protection deliberately stays unhealthy until a confirmed recovery; either
  // way a self-recovery raises no second alert.
  assert.equal(messages.length,1);assert.equal(messages.at(-1).healthState,'problem');
 }finally{db.close();}
});

test('protective lifecycle payloads route the child separately and reject private or ambiguous fields',async()=>{
 const db=database();try{const factory=await load(),parent=crypto.randomUUID(),child=crypto.randomUUID(),messages=[];await device(db,'one');
  const outbox=factory({DB:db},{alertGraceMs:0,now:()=>NOW,send:async(_db,_owner,_env,message)=>{messages.push(message);return {accepted:1,failed:0,removed:0};}});
  for(const state of ['ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED']){
   const payload={tradeIntentId:parent,protectionId:child,protectionState:state};
   await outbox.enqueue({id:'synthetic-protection-'+state,owner:'owner',kind:'order',payload,createdAt:NOW,expiresAt:NOW+86400000});
   assert.equal((await outbox.dispatch()).accepted,1);assert.deepEqual(messages.at(-1),payload);assert.equal(Object.hasOwn(messages.at(-1),'tradeState'),false);
  }
  for(const change of [{protectionId:'not-a-uuid'},{tradeIntentId:'not-a-uuid'},{protectionState:'SUBMITTING'},{price:'95.00'},{qty:'2'},{symbol:'AAPL'},{tradeState:'FILLED'}]){
   await assert.rejects(outbox.enqueue({id:crypto.randomUUID(),owner:'owner',kind:'order',payload:{tradeIntentId:parent,protectionId:child,protectionState:'FILLED',...change},createdAt:NOW,expiresAt:NOW+86400000}),error=>error.status===503);
  }
  assert.equal(messages.length,6);
 }finally{db.close();}
});

test('protective SQL lifecycle queues the child fill transactionally and supersedes its older retry',async()=>{
 const db=database();try{const factory=await load(),parent=crypto.randomUUID(),child=crypto.randomUUID(),hash='a'.repeat(64);let now=NOW;const at=()=>new Date(now).toISOString();
  const payload={order:{symbol:'AAPL',side:'buy',qty:'3',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}};
  const approval={payloadHash:hash,reviewerId:'owner',approvedAt:at(),decision:'approve'};
  await db.prepare("INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,client_order_id,filled_qty,updated_at) VALUES(?,'owner','synthetic','live','v1',?,?,?,?,?,?,'FILLED','synthetic-parent',3,?)")
   .bind(parent,JSON.stringify(payload),hash,at(),new Date(now+1800000).toISOString(),JSON.stringify(approval),at(),at()).run();
  await db.prepare("INSERT INTO trade_protective_orders(id,parent_id,owner,account_id,from_qty,to_qty,qty,symbol,stop_price,client_order_id,state,reserved_qty,created_at,updated_at,last_checked_at) VALUES(?,?,'owner','synthetic',0,3,3,'AAPL','95.00','synthetic-child','CLAIMED',3,?,?,?)").bind(child,parent,at(),at(),at()).run();
  await device(db,'one');const messages=[],outbox=factory({DB:db},{alertGraceMs:0,now:()=>now,send:async(_db,_owner,_env,message)=>{messages.push(message);return message.protectionState==='FILLED'?{accepted:1,failed:0,removed:0}:{accepted:0,failed:1,removed:0};}});
  now++;await db.prepare("UPDATE trade_protective_orders SET state='ACKNOWLEDGED',updated_at=?,last_checked_at=? WHERE id=?").bind(at(),at(),child).run();await outbox.dispatch();
  for(const filled of [1,2]){now++;await db.prepare("UPDATE trade_protective_orders SET state='PARTIALLY_FILLED',filled_qty=?,reserved_qty=?,updated_at=?,last_checked_at=? WHERE id=?").bind(filled,3-filled,at(),at(),child).run();}
  const partial=await db.prepare("SELECT completed_at FROM notification_events WHERE id=?").bind('protection:'+child+':PARTIALLY_FILLED').first();assert.ok(partial);assert.equal(partial.completed_at,null,'A quantity update must retain the pending partial-fill alert');
  now++;await db.prepare("UPDATE trade_protective_orders SET state='FILLED',filled_qty=3,reserved_qty=0,updated_at=?,last_checked_at=? WHERE id=?").bind(at(),at(),child).run();await outbox.dispatch();now+=120000;await outbox.dispatch();
  assert.deepEqual(messages,[{tradeIntentId:parent,protectionId:child,protectionState:'ACKNOWLEDGED'},{tradeIntentId:parent,protectionId:child,protectionState:'FILLED'}]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM notification_events WHERE kind='order'").first()).n,3);
 }finally{db.close();}
});

test('a trade alert names the side, quantity and symbol, and rejects anything else',async()=>{
 const {createNotificationOutbox}=await import('../src/notification-outbox.mjs');
 const db=database();try{
  const outbox=createNotificationOutbox({DB:db},{alertGraceMs:0,now:()=>NOW,send:async()=>({accepted:1,failed:0,removed:0})});
  const id='3f1d0f2e-1c2b-4a5d-9e8f-0a1b2c3d4e5f';
  const good={tradeIntentId:id,tradeSymbol:'NVDA',tradeSide:'buy',tradeQty:'3'};
  await outbox.enqueue({id:'ok',owner:'owner',kind:'trade',payload:good,createdAt:NOW,expiresAt:NOW+3600000});
  // Only the three reviewed fields are accepted alongside the id; a price or
  // account figure must never ride along in a push payload.
  // Short and cover are real card sides since 2026-12-15; anything else is not.
  for(const side of ['short','cover'])await outbox.enqueue({id:'ok-'+side,owner:'owner',kind:'trade',payload:{...good,tradeSide:side},createdAt:NOW,expiresAt:NOW+3600000});
  for(const bad of [{...good,tradePrice:'148.80'},{...good,tradeSymbol:'nvda'},{...good,tradeSide:'sell_short'},{...good,tradeSide:'Short'},{...good,tradeQty:'0'},{...good,tradeQty:'-3'}]){
   await assert.rejects(outbox.enqueue({id:crypto.randomUUID(),owner:'owner',kind:'trade',payload:bad,createdAt:NOW,expiresAt:NOW+3600000}),error=>error.status===503);
  }
 }finally{db.close();}
});

test('health alerts are held on a confirmed non-trading day; the owner\'s own trades are not',async()=>{
 const {createNotificationOutbox}=await import('../src/notification-outbox.mjs');
 const db=database();try{
  const sent=[];
  const outbox=createNotificationOutbox({DB:db},{alertGraceMs:0,now:()=>NOW,send:async(_d,_o,_e,message)=>{sent.push(message);return {accepted:1,failed:0,removed:0};}});
  await device(db,'sub');
  // Saturday: the official calendar has a row for the date with no session.
  const date=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(NOW));
  await db.prepare('INSERT INTO health_calendar(trading_date,session,checked_at) VALUES(?,?,?)').bind(date,'null',NOW-60000).run();
  await outbox.enqueue({id:'h',owner:'owner',kind:'health',payload:{healthAlertId:'11111111-1111-4111-8111-111111111111',healthComponent:'requests',healthState:'problem'},createdAt:NOW,expiresAt:NOW+3600000});
  await outbox.enqueue({id:'t',owner:'owner',kind:'trade',payload:{tradeIntentId:'22222222-2222-4222-8222-222222222222',tradeSymbol:'NVDA',tradeSide:'buy',tradeQty:'3'},createdAt:NOW,expiresAt:NOW+3600000});
  await outbox.dispatch();await outbox.dispatch();
  assert.equal(sent.some(m=>m.healthAlertId),false,'a health alert must not be pushed on a non-trading day');
  assert.equal(sent.some(m=>m.tradeIntentId),true,'the owner\'s own trade notice is never held');
  // A trading day releases it again.
  await db.prepare('UPDATE health_calendar SET session=? WHERE trading_date=?').bind(JSON.stringify({date,open:'09:30',close:'16:00'}),date).run();
  await outbox.dispatch();
  assert.equal(sent.some(m=>m.healthAlertId),true);
 }finally{db.close();}
});

// 2026-12-15: the owner tapped "Enable shorting" and the watchdog, still
// demanding cash-only settings, reported the account READINESS_BLOCKED.
test('watchdog judges broker settings by the owner shorting activation, not cash-only alone',async()=>{
 const run=async({activated,config,shortValue='0'})=>{const db=database();try{
  const now=Date.now(),env={DB:db,ALPACA_READ_KEY:'synthetic',ALPACA_READ_SECRET:'synthetic',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'synthetic'};
  if(activated)await db.prepare('INSERT INTO live_trading_activation(account_id,policy_version,activated_at) VALUES(?,?,?)').bind('synthetic','live-shorting-v1-20261215',new Date(now-60000).toISOString()).run();
  const clientFactory=()=>({getCalendar:async date=>[{date,open:'09:30',close:'16:00'}],getAccount:async()=>({id:'synthetic',status:'ACTIVE',currency:'USD',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false,short_market_value:shortValue,cash:'1000'}),
   getClock:async()=>({timestamp:new Date(now).toISOString(),is_open:false}),getAccountConfiguration:async()=>config,getLatestQuotes:async()=>({})});
  await createWatchdog(env,{alertGraceMs:0,now:()=>now,clientFactory}).runChecks({reconcile:async()=>({intents:[]})});
  const row=async subject=>(await db.prepare("SELECT ok,code FROM health_observations WHERE component='broker' AND subject=?").bind(subject).first());
  return {configuration:await row('configuration'),account:await row('')};
 }finally{db.close();}};
 const shorting={max_margin_multiplier:'2',no_shorting:false},cash={max_margin_multiplier:'1',no_shorting:true};
 assert.equal((await run({activated:false,config:cash})).configuration.ok,1);
 assert.equal((await run({activated:true,config:cash})).configuration.ok,1,'shorting off again is still accepted');
 assert.equal((await run({activated:true,config:shorting})).configuration.ok,1,'the owner-enabled shorting setup is not a blocked account');
 assert.equal((await run({activated:false,config:shorting})).configuration.ok,0,'2x without the owner tap stays blocked');
 const held=await run({activated:true,config:shorting,shortValue:'-120.50'});assert.equal(held.account.ok,1,'an open short under activated shorting is not ACCOUNT_BLOCKED');
 assert.equal((await run({activated:false,config:cash,shortValue:'-120.50'})).account.ok,0,'a short without activation is still flagged');
});
