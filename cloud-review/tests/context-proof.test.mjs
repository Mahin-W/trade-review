import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createContextProofStore,validateContextEvidence} from '../src/context-proof.mjs';
import {mintLegacyProof,seedLegacyPending} from './context-fixture.mjs';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
const now=Date.parse('2026-11-16T17:00:00Z'),iso=n=>new Date(n).toISOString();
const scope={owner:'owner',accountId:'fixture',mode:'live',policyVersion:'v1'};
const context=()=>({asOf:iso(now),clock:{timestamp:iso(now),isOpen:true},quotes:[{symbol:'AAPL',timestamp:iso(now),bid:99,ask:100,feed:'iex'}]});
test('proofs retain exact identity and privately bind owner account policy and symbols',async t=>{
 const db=database();t.after(()=>db.close());const store=createContextProofStore(db,scope),proof=await store.mint(context(),{now,startedAt:now});
 assert.equal(proof.sourceVerification,'unverified');assert.equal(Date.parse(proof.createBefore)-now,600000);
 assert.deepEqual(await store.get(proof.contextReceiptId,{symbol:'AAPL',now:now+1000}),proof);
 assert.doesNotMatch(JSON.stringify(proof),/fixture|accountId/);
 for(const change of [{owner:'other'},{accountId:'other'},{policyVersion:'v2'}])await assert.rejects(createContextProofStore(db,{...scope,...change}).get(proof.contextReceiptId,{symbol:'AAPL',now}));
 await assert.rejects(store.get(proof.contextReceiptId,{symbol:'MSFT',now}));
 await assert.rejects(store.get(proof.contextReceiptId,{symbol:'AAPL',now:now+600000}));
 assert.doesNotThrow(()=>validateContextEvidence(proof,{symbol:'AAPL',now:now+120000}));
 assert.equal(Date.parse(proof.validUntil)-now,5400000);
 assert.doesNotThrow(()=>validateContextEvidence(proof,{symbol:'AAPL',now:now+45*60000}));
 assert.doesNotThrow(()=>validateContextEvidence(proof,{symbol:'AAPL',now:now+89*60000}));
 assert.doesNotThrow(()=>validateContextEvidence(proof,{symbol:'AAPL',now:now+5399999}));
 assert.throws(()=>validateContextEvidence(proof,{symbol:'AAPL',now:now+5400000}));
 await assert.rejects(db.prepare('UPDATE trade_context_proofs SET context=?').bind('{}').run());
});

test('persisted fifteen- and thirty-minute evidence keeps its original deadline and arbitrary lifetimes remain invalid',async t=>{
 const db=database();t.after(()=>db.close());const store=createContextProofStore(db,scope);
 for(const duration of [900000,1800000]){
  const proof=await mintLegacyProof(db,scope,'AAPL',now,duration);
  assert.deepEqual(await store.get(proof.contextReceiptId,{symbol:'AAPL',now:now+duration-1,forCreation:false}),proof);
  await assert.rejects(store.get(proof.contextReceiptId,{symbol:'AAPL',now:now+duration,forCreation:false}));
  for(const invalid of [899999,900001,1200000,1799999,1800001,3599999,3600001])assert.throws(()=>validateContextEvidence({...proof,validUntil:iso(now+invalid)},{symbol:'AAPL',now}));
 }
});

test('thirty-minute migration copies legacy proofs and reviewed intents byte-for-byte while retaining SQL safeguards',async()=>{
 const sqlite=new DatabaseSync(':memory:'),dir=new URL('../migrations/',import.meta.url);
 const db={prepare(sql){let values=[];return {bind(...args){values=args;return this;},run(){return sqlite.prepare(sql).run(...values);}};}};
 try{
  for(const name of readdirSync(dir).filter(name=>name.endsWith('.sql')&&name<'0012').sort())sqlite.exec(readFileSync(new URL(name,dir),'utf8'));
  const payload={order:{symbol:'AAPL',side:'buy',qty:'0.1',limitPrice:'100.00',timeInForce:'day'},rationale:'Legacy fixture',risk:'Synthetic',sources:[{title:'Fixture',url:'https://example.com'}]};
  await seedLegacyPending(db,scope,payload,now);
  const beforeProof=sqlite.prepare('SELECT * FROM trade_context_proofs').get(),beforeIntent=sqlite.prepare('SELECT * FROM trade_intents').get();
  sqlite.exec(readFileSync(new URL('0012_thirty_minute_review.sql',dir),'utf8'));
  assert.deepEqual(sqlite.prepare('SELECT * FROM trade_context_proofs').get(),beforeProof);
  assert.deepEqual(sqlite.prepare('SELECT * FROM trade_intents').get(),beforeIntent);
  assert.throws(()=>sqlite.prepare('UPDATE trade_context_proofs SET valid_until=valid_until+900000').run());
  assert.throws(()=>sqlite.prepare('UPDATE trade_intents SET expires_at=?').run(iso(now+1800000)));
  assert.throws(()=>sqlite.prepare("UPDATE trade_intents SET evidence='{}'").run());
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('trade_context_scope','trade_context_immutable','trade_intent_evidence_immutable','trade_intent_proof_required')").get().n,4);
  const insert=sqlite.prepare('INSERT INTO trade_context_proofs(id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const values=['owner','fixture','live','v1','{}','{}',now,now+120000];
  assert.doesNotThrow(()=>insert.run(crypto.randomUUID(),...values,now+1800000));
  assert.throws(()=>insert.run(crypto.randomUUID(),...values,now+1200000));
 }finally{sqlite.close();}
});
test('stale quotes clocks and slow reads cannot mint proof; portfolio-only cannot authorize a symbol',async t=>{
 const db=database();t.after(()=>db.close());const store=createContextProofStore(db,scope);
 for(const change of [c=>c.quotes[0].timestamp=iso(now-1800001),c=>c.clock.timestamp=iso(now+2001),c=>c.quotes[0].ask=0]){const c=context();change(c);await assert.rejects(store.mint(c,{now,startedAt:now}));}
 await assert.rejects(store.mint(context(),{now,startedAt:now-10001}));
 const empty=context();empty.quotes=[];empty.clock.isOpen=false;const proof=await store.mint(empty,{now,startedAt:now});
 await assert.rejects(store.get(proof.contextReceiptId,{symbol:'AAPL',now}));
 await assert.rejects(store.get(proof.contextReceiptId,{symbol:'AAPL',now:now-1}));
});

test('one-hour migration preserves legacy proof, card, hash and notification deadlines byte-for-byte',async()=>{
 const sqlite=new DatabaseSync(':memory:'),dir=new URL('../migrations/',import.meta.url);
 const db={prepare(sql){let values=[];return {bind(...args){values=args;return this;},run(){return sqlite.prepare(sql).run(...values);}};}};
 try{
  for(const name of readdirSync(dir).filter(name=>name.endsWith('.sql')&&name<'0018').sort())sqlite.exec(readFileSync(new URL(name,dir),'utf8'));
  for(const duration of [900000,1800000])await seedLegacyPending(db,scope,{order:{symbol:'AAPL',side:'sell',qty:'1',limitPrice:'100.00',timeInForce:'day'},rationale:`Legacy ${duration}`,risk:'Synthetic',sources:[{title:'Fixture',url:'https://example.com'}]},now,duration);
  const tables=['trade_context_proofs','trade_intents','notification_events'];
  const before=Object.fromEntries(tables.map(table=>[table,sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]));
  sqlite.exec(readFileSync(new URL('0018_one_hour_review.sql',dir),'utf8'));
  for(const table of tables)assert.deepEqual(sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),before[table]);
  assert.throws(()=>sqlite.prepare('UPDATE trade_context_proofs SET valid_until=issued_at+3600000').run());
  assert.throws(()=>sqlite.prepare('UPDATE trade_intents SET expires_at=?').run(iso(now+3600000)));
  assert.throws(()=>sqlite.prepare("UPDATE trade_intents SET evidence='{}'").run());
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('trade_context_scope','trade_context_immutable','trade_intent_evidence_immutable','trade_intent_proof_required','notification_trade_created')").get().n,5);
  const insert=sqlite.prepare('INSERT INTO trade_context_proofs(id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const values=['owner','fixture','live','v1','{}','{}',now,now+120000];
  for(const duration of [900000,1800000,3600000])assert.doesNotThrow(()=>insert.run(crypto.randomUUID(),...values,now+duration));
  for(const duration of [1200000,1800001,3599999,3600001])assert.throws(()=>insert.run(crypto.randomUUID(),...values,now+duration));
 }finally{sqlite.close();}
});

test('minting reserves the full ninety-minute window inside canonical four-digit-year timestamps',async t=>{
 const db=database();t.after(()=>db.close());const store=createContextProofStore(db,scope);
 const last=Date.parse('9999-12-31T23:59:59.999Z')-5400000;
 const at=value=>({asOf:iso(value),clock:{timestamp:iso(value),isOpen:true},quotes:[{symbol:'AAPL',timestamp:iso(value),bid:99,ask:100,feed:'iex'}]});
 const proof=await store.mint(at(last),{now:last});assert.equal(proof.validUntil,'9999-12-31T23:59:59.999Z');
 await assert.rejects(store.mint(at(last+1),{now:last+1}));
 assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_context_proofs').first()).n,1);
});

test('0033 lets proofs live 90 minutes, keeps every saved proof, its index and its immutability trigger',()=>{
 const sqlite=new DatabaseSync(':memory:'),dir=new URL('../migrations/',import.meta.url),names=readdirSync(dir).filter(name=>name.endsWith('.sql')).sort();
 try{
  assert.ok(names.includes('0033_ninety_minute_review.sql'));
  for(const name of names.filter(name=>name<'0033'))sqlite.exec(readFileSync(new URL(name,dir),'utf8'));
  const insert=sqlite.prepare('INSERT INTO trade_context_proofs(id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const values=['owner','fixture','live','v1','{}','{}',now,now+600000];
  assert.throws(()=>insert.run('too-long-before',...values,now+5400000),'the old table refuses 90 minutes');
  for(const duration of [900000,1800000,3600000])insert.run('proof-'+duration,...values,now+duration);
  const before=sqlite.prepare('SELECT * FROM trade_context_proofs ORDER BY id').all();
  sqlite.exec(readFileSync(new URL('0033_ninety_minute_review.sql',dir),'utf8'));
  assert.deepEqual(sqlite.prepare('SELECT * FROM trade_context_proofs ORDER BY id').all(),before);
  assert.doesNotThrow(()=>insert.run('proof-5400000',...values,now+5400000));
  for(const duration of [1200000,4500000,5400001,7200000])assert.throws(()=>insert.run('bad-'+duration,...values,now+duration),String(duration));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('trade_context_scope','trade_context_immutable')").get().n,2);
  assert.throws(()=>sqlite.prepare("UPDATE trade_context_proofs SET context='{}'").run(),/immutable/);
 }finally{sqlite.close();}
});
