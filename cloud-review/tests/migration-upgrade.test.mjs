import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {validateSchema} from '../scripts/release-manifest.mjs';

const directory=new URL('../migrations/',import.meta.url);
const migrations=readdirSync(directory).filter(name=>name.endsWith('.sql')).sort();
const baseline=migrations.filter(name=>name<'0012_');
const at=Date.parse('2026-11-16T15:00:00.999Z');
const stamp=offset=>new Date(at+offset).toISOString();
const selected=`id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,
 approval,approved_at,state,client_order_id,reserved_cash,remaining_qty,filled_qty,
 broker_order_id,broker_status,reason,updated_at,evidence`;
function apply(db,names){for(const name of names){db.exec('BEGIN');try{db.exec(readFileSync(new URL(name,directory),'utf8'));db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}}}
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');apply(db,baseline);
 // Deliberate whitespace/ordering: migrations must preserve reviewed bytes,
 // not merely reconstruct semantically equivalent JSON.
 const payload='{"rationale":"Legacy approved request", "order":{"symbol":"DEMO","qty":"1.25","side":"buy","limitPrice":"80.00","timeInForce":"day"}}';
 const hash=createHash('sha256').update(payload).digest('hex');
 const evidence=JSON.stringify({contextReceiptId:'old-proof',issuedAt:stamp(0),createBefore:stamp(120000),validUntil:stamp(900000)});
 const context='{ "cash": "1000.00", "symbol": "DEMO" }';
 db.prepare('INSERT INTO trade_context_proofs VALUES(?,?,?,?,?,?,?,?,?,?)').run('old-proof','owner','synthetic-account','live','old-policy',context,evidence,at,at+120000,at+900000);
 const approval=JSON.stringify({payloadHash:hash,reviewerId:'owner',approvedAt:stamp(1000),decision:'approve'});
 const insert=db.prepare(`INSERT INTO trade_intents(${selected}) VALUES(${Array(21).fill('?').join(',')})`);
 insert.run('legacy-unknown','owner','synthetic-account','live','old-policy',payload,hash,stamp(0),stamp(900000),approval,stamp(1000),'UNKNOWN','legacy-fixed-client-id',100,1.25,0,null,null,'outcome unknown',stamp(2000),evidence);
 insert.run('legacy-pending','owner','synthetic-account','live','old-policy',payload,hash,stamp(0),stamp(900000),null,null,'PENDING',null,0,0,0,null,null,null,stamp(0),evidence);
 insert.run('legacy-filled','owner','synthetic-account','live','old-policy',payload,hash,stamp(0),stamp(900000),approval,stamp(1000),'FILLED','legacy-filled-client-id',0,0,1.25,'synthetic-filled-order','filled',null,stamp(3000),evidence);
 db.prepare('INSERT INTO claude_trade_receipts VALUES(?,?,?,?,?,?)').run('owner','synthetic-account','live','saved-request-key',hash,'legacy-unknown');
 db.prepare('INSERT INTO research_runs VALUES(?,?,?,?,?,?,?)').run('owner','research-20261116T14','COMPLETED','no_material_change',null,at-3600000,at-3500000);
 return db;
}
function snapshot(db){return {intents:db.prepare(`SELECT ${selected} FROM trade_intents ORDER BY id`).all(),proofs:db.prepare('SELECT * FROM trade_context_proofs ORDER BY id').all(),receipts:db.prepare('SELECT * FROM claude_trade_receipts ORDER BY request_key').all()};}

test('all pending migrations preserve legacy review bytes, deadlines, unknown reservations and retry identity',()=>{
 const db=fixture();try{
  const before=snapshot(db);apply(db,migrations.filter(name=>!baseline.includes(name)));assert.deepEqual(snapshot(db),before);
  assert.equal(db.prepare("SELECT dispatch_started_at FROM trade_intents WHERE id='legacy-unknown'").get().dispatch_started_at,stamp(2000));
  assert.equal(db.prepare("SELECT dispatch_started_at FROM trade_intents WHERE id='legacy-filled'").get().dispatch_started_at,null);
  assert.equal(db.prepare('SELECT valid_until-issued_at AS lifetime FROM trade_context_proofs').get().lifetime,900000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_events').get().n,0,'Upgrade must not send old cards or invent old fill events');
  const run=db.prepare('SELECT kind,status,outcome FROM research_runs').get();assert.equal(run.kind,'legacy');assert.equal(run.status,'COMPLETED');
 }finally{db.close();}
});

test('upgraded database refuses approval rewrites, resubmission identity changes, and uncertain reservation release',()=>{
 const db=fixture();try{
  apply(db,migrations.filter(name=>!baseline.includes(name)));
  for(const change of ["payload='{}'","payload_hash='"+'b'.repeat(64)+"'","approval='{}'","expires_at='2026-11-17T15:00:00.999Z'","client_order_id=NULL","dispatch_started_at=NULL","reserved_cash=0,remaining_qty=0","state='APPROVED',reserved_cash=0,remaining_qty=0"]){
   assert.throws(()=>db.exec(`UPDATE trade_intents SET ${change} WHERE id='legacy-unknown'`),undefined,change);
  }
  assert.throws(()=>db.exec("UPDATE trade_intents SET state='UNKNOWN',reserved_cash=100,remaining_qty=1 WHERE id='legacy-filled'"));
  assert.throws(()=>db.exec("UPDATE trade_context_proofs SET valid_until=issued_at+1800000 WHERE id='old-proof'"));
  assert.throws(()=>db.exec("DELETE FROM claude_trade_receipts WHERE request_key='saved-request-key'"));
  const unknown=db.prepare("SELECT state,client_order_id,reserved_cash,remaining_qty FROM trade_intents WHERE id='legacy-unknown'").get();
  assert.deepEqual({...unknown},{state:'UNKNOWN',client_order_id:'legacy-fixed-client-id',reserved_cash:100,remaining_qty:1.25});
 }finally{db.close();}
});

test('legacy uncertain outcome reconciles forward once and atomically queues its genuine fill',()=>{
 const db=fixture();try{
  apply(db,migrations.filter(name=>!baseline.includes(name)));
  const reviewed=db.prepare(`SELECT payload,payload_hash,approval,client_order_id,evidence FROM trade_intents WHERE id='legacy-unknown'`).get();
  const finish="UPDATE trade_intents SET state='FILLED',filled_qty=1.25,reserved_cash=0,remaining_qty=0,broker_order_id='synthetic-confirmed-order',broker_status='filled',updated_at=? WHERE id='legacy-unknown'";
  // A rollback discards the lifecycle event together with the broker result.
  db.exec('BEGIN');db.prepare(finish).run(stamp(4000));db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_events').get().n,0);
  assert.equal(db.prepare("SELECT state FROM trade_intents WHERE id='legacy-unknown'").get().state,'UNKNOWN');
  db.prepare(finish).run(stamp(4000));
  const events=db.prepare('SELECT payload FROM notification_events').all();assert.equal(events.length,1);assert.deepEqual(JSON.parse(events[0].payload),{tradeIntentId:'legacy-unknown',tradeState:'FILLED'});
  assert.deepEqual(db.prepare(`SELECT payload,payload_hash,approval,client_order_id,evidence FROM trade_intents WHERE id='legacy-unknown'`).get(),reviewed);
  assert.throws(()=>db.prepare(finish).run(stamp(5000)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notification_events').get().n,1);
 }finally{db.close();}
});

test('release schema gate rejects both pre-upgrade code and a database restored before this release',()=>{
 assert.ok(migrations.includes('0013_notification_reliability.sql'));
 assert.ok(migrations.includes('0014_execution_recovery.sql'));
 assert.doesNotThrow(()=>validateSchema(migrations,migrations));
 assert.throws(()=>validateSchema(baseline,migrations),/schema-compatible forward fix/);
 assert.throws(()=>validateSchema(migrations,baseline),/do not restore a trading journal blindly/);
 // Exact schema equality is compatibility evidence, not proof that a
 // same-schema point-in-time restore contains the latest external broker writes.
});

test('notification migration retains unannounced or partially failed active health alerts without replaying completed alerts',()=>{
 const db=fixture();try{
  const insert=db.prepare('INSERT INTO health_incidents(id,component,subject,code,first_seen,last_seen,generation,notified_generation,accepted,failed,resolved_at) VALUES(?,?,?,?,?,?,1,?,?,?,?)');
  insert.run('11111111-1111-4111-8111-111111111111','broker','','BROKER_UNAVAILABLE',at,at,0,0,0,null);
  insert.run('22222222-2222-4222-8222-222222222222','quotes','','STALE_QUOTE',at,at,1,1,1,null);
  insert.run('33333333-3333-4333-8333-333333333333','requests','done','REQUEST_FAILED',at,at,1,1,0,at+1);
  insert.run('44444444-4444-4444-8444-444444444444','requests','accepted','REQUEST_FAILED',at,at,1,1,0,null);
  apply(db,migrations.filter(name=>!baseline.includes(name)));
  const rows=db.prepare("SELECT subject,payload,created_at,expires_at FROM notification_events WHERE kind='health' ORDER BY subject").all();
  assert.deepEqual(rows.map(row=>row.subject),['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222']);
  assert.ok(rows.every(row=>row.expires_at-row.created_at===21600000));
  assert.ok(rows.every(row=>JSON.parse(row.payload).healthState==='problem'));
 }finally{db.close();}
});

test('0034 raises the live pending-card ceiling to 20 by replacing the one trigger, and nothing else',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  assert.ok(migrations.includes('0034_pending_limit_twenty.sql'));
  for(const name of migrations.filter(name=>name<'0034'))db.exec(readFileSync(new URL(name,directory),'utf8'));
  const trigger=()=>db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='live_pending_limit'").all();
  assert.match(trigger()[0].sql,/\)>=10\b/);
  const others=()=>db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name<>'live_pending_limit' ORDER BY name").all();
  const before=others();
  db.exec(readFileSync(new URL('0034_pending_limit_twenty.sql',directory),'utf8'));
  assert.equal(trigger().length,1,'exactly one live_pending_limit trigger remains');
  assert.match(trigger()[0].sql,/\)>=20\b/);assert.doesNotMatch(trigger()[0].sql,/>=10\b/);
  assert.match(trigger()[0].sql,/BEFORE INSERT ON trade_intents/);
  assert.deepEqual(others(),before,'no other trigger was touched');
 }finally{db.close();}
});
test('0033 is the migration that admits 90-minute proofs and the full chain still applies in order',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  for(const name of migrations)db.exec(readFileSync(new URL(name,directory),'utf8'));
  const table=db.prepare("SELECT sql FROM sqlite_master WHERE name='trade_context_proofs'").get().sql;
  assert.match(table,/5400000/);assert.match(table,/3600000/);
  assert.ok(migrations.indexOf('0033_ninety_minute_review.sql')<migrations.indexOf('0034_pending_limit_twenty.sql'));
 }finally{db.close();}
});
