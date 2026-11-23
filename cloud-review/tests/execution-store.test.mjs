import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createExecutionStore} from '../src/execution-store.mjs';
import {clientOrderIdFor} from '../src/execution.mjs';
const scope={owner:'owner',accountId:'paper-account',mode:'paper'};
const now=Date.parse('2026-11-16T15:00:00Z');
const payload={order:{symbol:'DEMO',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'},rationale:'Synthetic fixture'};
async function approved(store) {const i=await store.createIntent({payload,now});return store.decide(i.id,{payloadHash:i.payloadHash,reviewerId:'owner',decision:'approve',now:now+1});}
const claim=async(store,i)=>store.claimIntent(i.id,{expectedHash:i.payloadHash,clientOrderId:await clientOrderIdFor(i),reservedCash:100,remainingQty:1,claimedAt:new Date(now+2).toISOString()});
test('D1 paper decisions bind human, account, hash and 15-minute expiry atomically',async()=>{
  const db=database(),store=createExecutionStore(db,scope);const i=await store.createIntent({payload,now});
  assert.throws(()=>createExecutionStore(db,{...scope,mode:'live'}));
  assert.equal(await createExecutionStore(db,{...scope,accountId:'other'}).getIntent(i.id),null);
  await assert.rejects(store.decide(i.id,{payloadHash:i.payloadHash,reviewerId:'machine',decision:'approve',now}));
  const r=await Promise.allSettled(['approve','decline'].map(decision=>store.decide(i.id,{payloadHash:i.payloadHash,reviewerId:'owner',decision,now:now+1})));
  assert.equal(r.filter(x=>x.status==='fulfilled').length,1);
  const expired=await store.createIntent({payload,now});
  await assert.rejects(store.decide(expired.id,{payloadHash:expired.payloadHash,reviewerId:'owner',decision:'approve',now:now+900000}));db.close();
});
test('D1 account claim prevents concurrent intents, holds unknown cash, and retains acknowledged reservations',async()=>{
  const db=database(),store=createExecutionStore(db,scope),a=await approved(store),b=await approved(store);
  const results=await Promise.all([claim(store,a),claim(store,b)]);assert.equal(results.filter(Boolean).length,1);
  const won=results[0]?a:b,lost=results[0]?b:a;
  await store.finishIntent(won.id,{state:'UNKNOWN',reservedCash:100,remainingQty:1,updatedAt:new Date(now+3).toISOString()});
  assert.equal(await claim(store,lost),false);assert.equal((await store.listReservations(scope.accountId,'paper'))[0].reservedCash,100);
  await store.finishIntent(won.id,{state:'ACKNOWLEDGED',reservedCash:100,remainingQty:1,filledQty:0,updatedAt:new Date(now+4).toISOString()});
  assert.equal(await claim(store,lost),false);assert.equal((await store.listReservations(scope.accountId,'paper')).length,1);
  await store.finishIntent(won.id,{state:'FILLED',reservedCash:0,remainingQty:0,filledQty:1,updatedAt:new Date(now+5).toISOString()});
  assert.equal(await claim(store,lost),true);db.close();
});
test('D1 rejects replay and stale claims, terminal states cannot regress',async()=>{
  const db=database(),store=createExecutionStore(db,scope),a=await approved(store);assert.equal(await claim(store,a),true);assert.equal(await claim(store,a),false);
  await store.finishIntent(a.id,{state:'FILLED',reservedCash:0,remainingQty:0,filledQty:1,updatedAt:new Date(now+3).toISOString()});
  const result=await store.finishIntent(a.id,{state:'UNKNOWN',reservedCash:100,remainingQty:1,updatedAt:new Date(now+4).toISOString()});assert.equal(result.state,'FILLED');
  assert.deepEqual(await store.listReservations(scope.accountId,'paper'),[]);
  const b=await approved(store);assert.equal(await store.claimIntent(b.id,{expectedHash:b.payloadHash,clientOrderId:await clientOrderIdFor(b),reservedCash:100,remainingQty:1,claimedAt:new Date(now+60002).toISOString()}),false);db.close();
});
