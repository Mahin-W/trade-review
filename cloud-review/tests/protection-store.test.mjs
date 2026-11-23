import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { hashTradeIntent, tradeClientOrderIdFor } from '../src/trade-intents.mjs';

const protection = await import('../src/protection-store.mjs').catch(() => ({}));

test('protective orders have an independent durable journal', () => {
  assert.equal(typeof protection.createProtectionStore, 'function');
});

test('coverage snapshot batches health and the same verified scoped parent and child histories',async()=>{
 const db=database();try{
  const p=await parent(db),s=store(db);await s.claim(p);
  await db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('protection','',1,'OK',?,?,0)").bind(NOW,NOW).run();
  const expectedParents=await s.listParents(),expectedChildren=await s.list();let batches=0;
  const batch=db.batch.bind(db);db.batch=async statements=>{batches++;return batch(statements);};
  const snapshot=await s.coverageSnapshot();assert.equal(batches,1);assert.deepEqual(snapshot.parents,expectedParents);assert.deepEqual(snapshot.children,expectedChildren);
  assert.deepEqual({...snapshot.health},{ok:1,last_attempt:NOW,last_success:NOW});
  assert.deepEqual((await store(db,{accountId:'other-account'}).coverageSnapshot()).parents,[]);
  await parent(db,{state:'FILLED',filledQty:10,clientOrderId:'forged-unreviewed-client-id'});
  await assert.rejects(s.coverageSnapshot(),fail(409));
 }finally{db.close();}
});

const NOW=Date.parse('2026-11-17T15:00:00.000Z');
const at=delta=>new Date(NOW+delta).toISOString();
const binding={owner:'owner',accountId:'synthetic-account',now:()=>NOW};
const fail=status=>error=>error.status===status;
async function parent(db,{filledQty=3.75,state='PARTIALLY_FILLED',protectionTerms=true,qty=10,clientOrderId}={}) {
  const item={id:crypto.randomUUID(),owner:binding.owner,accountId:binding.accountId,mode:'live',policyVersion:'protected-test-v1',
    payload:{order:{symbol:'DEMO',side:'buy',qty:String(qty),limitPrice:'100.00',timeInForce:'day'},rationale:'Synthetic only.',risk:'Synthetic only.',sources:[{title:'Fixture',url:'https://www.sec.gov/'}],
      ...(protectionTerms?{protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}:{})},
    evidence:null,createdAt:at(-60000),expiresAt:at(1800000),state,filledQty,
    clientOrderId:'entry-'+crypto.randomUUID(),updatedAt:at(-1)};
  item.payloadHash=await hashTradeIntent(item);
  item.clientOrderId=clientOrderId??await tradeClientOrderIdFor(item);
  item.approval={payloadHash:item.payloadHash,reviewerId:item.owner,approvedAt:at(-1000),decision:'approve'};
  const active=['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'].includes(state);
  await db.prepare(`INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,client_order_id,reserved_cash,remaining_qty,filled_qty,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(item.id,item.owner,item.accountId,item.mode,item.policyVersion,JSON.stringify(item.payload),item.payloadHash,item.createdAt,item.expiresAt,JSON.stringify(item.approval),item.approval.approvedAt,state,item.clientOrderId,active?(qty-filledQty)*100:0,active?qty-filledQty:0,filledQty,item.updatedAt).run();
  return item;
}
const store=(db,change={})=>protection.createProtectionStore(db,{...binding,...change});

test('concurrent claims cover each confirmed whole-share range once and inherit exact terms',async()=>{
  const db=database();try{
    const p=await parent(db),s=store(db);
    const result=await Promise.all(Array.from({length:8},()=>s.claim({...p,filledQty:10})));
    const claims=result.filter(Boolean);assert.equal(claims.length,1);
    const c=claims[0];assert.deepEqual([c.fromQty,c.toQty,c.qty,c.reservedQty,c.stopPrice,c.symbol],[0,3,3,3,'90.00','DEMO']);
    assert.equal(c.state,'CLAIMED');assert.equal(c.dispatchStartedAt,null);
    const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`protective-stop-v1:${p.payloadHash}:0:3`))).toString('hex');
    assert.equal(c.clientOrderId,`trp-${digest.slice(0,40)}`);
    assert.equal((await store(db).get(c.id)).clientOrderId,c.clientOrderId);
    assert.equal(await s.claim(p),null);
    await db.prepare("UPDATE trade_intents SET filled_qty=5.1,remaining_qty=4.9,reserved_cash=490,updated_at=? WHERE id=?").bind(at(1),p.id).run();
    const second=await store(db,{now:()=>NOW+2}).claim(p);
    assert.deepEqual([second.fromQty,second.toQty,second.qty],[3,5,2]);
    assert.notEqual(second.clientOrderId,c.clientOrderId);
    assert.equal((await s.list(p.id)).length,2);
  }finally{db.close();}
});

test('claim fails closed on unreviewed terms, account mismatch, or a forged reviewed payload',async()=>{
  const db=database();try{
    const p=await parent(db),s=store(db);
    await assert.rejects(s.claim({...p,payload:{...p.payload,protection:{...p.payload.protection,stopPrice:'80.00'}}}),fail(409));
    assert.equal(await store(db,{accountId:'another-account'}).claim(p),null);
    assert.equal((await s.list()).length,0);
  }finally{db.close();}
  const db2=database();try{assert.equal(await store(db2).claim(await parent(db2,{protectionTerms:false})),null);}finally{db2.close();}
});

test('the dispatch marker survives restart and only one concurrent caller wins',async()=>{
  const db=database();try{
    const s=store(db),c=await s.claim(await parent(db));
    const marks=await Promise.all(Array.from({length:8},()=>s.markDispatch(c.id)));
    assert.equal(marks.filter(Boolean).length,1);
    assert.equal(await store(db).markDispatch(c.id),false);
    assert.equal((await s.get(c.id)).dispatchStartedAt,at(0));
    assert.equal((await s.next()).id,c.id);
  }finally{db.close();}
});

test('unknown retains shares, stale observations cannot regress fills, and terminal results are final',async()=>{
  const db=database();try{
    const s=store(db),p=await parent(db),c=await s.claim(p);await s.markDispatch(c.id);
    const partial=await s.finish(c.id,{state:'PARTIALLY_FILLED',filledQty:1.25,reservedQty:1.75,brokerOrderId:'broker-child',brokerStatus:'partially_filled',filledAveragePrice:'89.123456789',now:NOW+1});
    assert.equal(partial.filledNotionalCents,'11141');assert.equal(partial.lastFillAt,at(1));
    const unknown=await s.finish(c.id,{state:'UNKNOWN',reservedQty:0,reason:'TRANSPORT_ERROR',now:NOW+2});
    assert.equal(unknown.reservedQty,1.75);assert.equal(unknown.filledQty,1.25);
    const stale=await s.finish(c.id,{state:'ACKNOWLEDGED',filledQty:0,reservedQty:3,now:NOW});
    assert.equal(stale.state,'UNKNOWN');assert.equal(stale.filledQty,1.25);
    assert.equal((await s.finish(c.id,{state:'PARTIALLY_FILLED',filledQty:2,reservedQty:1,brokerOrderId:'changed',now:NOW+3})).brokerOrderId,'broker-child');
    const done=await s.finish(c.id,{state:'FILLED',filledQty:3,reservedQty:0,brokerOrderId:'broker-child',filledAveragePrice:'88.000000000000000001',now:NOW+4});
    assert.equal(done.filledNotionalCents,'26401');assert.equal(done.reservedQty,0);assert.equal(done.lastFillAt,at(4));
    assert.equal((await s.finish(c.id,{state:'UNKNOWN',reservedQty:3,now:NOW+5})).state,'FILLED');
    assert.equal(await s.next(),null);assert.equal(await s.claim(p),null);
  }finally{db.close();}
});

test('invalid observations cannot release live reservations or exceed the approved quantity',async()=>{
  const db=database();try{
    const s=store(db),c=await s.claim(await parent(db));
    for(const input of [
      {state:'ACKNOWLEDGED',reservedQty:0},
      {state:'PARTIALLY_FILLED',filledQty:1,reservedQty:1},
      {state:'FILLED',filledQty:2,reservedQty:0},
      {state:'PARTIALLY_FILLED',filledQty:4,reservedQty:0},
      {state:'CANCELED',filledQty:0,reservedQty:1},
      {state:'FILLED',filledQty:3,reservedQty:0,filledAveragePrice:'0'}
    ])await assert.rejects(s.finish(c.id,input),fail(400));
    assert.equal((await s.get(c.id)).reservedQty,3);
  }finally{db.close();}
});

test('retirement requires a terminal parent with no uncertain or active child and prevents future claims',async()=>{
  const db=database();try{
    const s=store(db),p=await parent(db),c=await s.claim(p);
    assert.equal(await s.retire(p),false);
    await db.prepare("UPDATE trade_intents SET state='CANCELED',remaining_qty=0,reserved_cash=0,updated_at=? WHERE id=?").bind(at(1),p.id).run();
    assert.equal(await s.retire(p),false);
    await s.finish(c.id,{state:'UNKNOWN',reservedQty:3,now:NOW+2});assert.equal(await s.retire(p),false);
    await s.finish(c.id,{state:'CANCELED',filledQty:0,reservedQty:0,now:NOW+3});
    assert.equal((await s.listParents()).length,1);
    assert.equal(await store(db,{now:()=>NOW+4}).retire(p,{reason:'VERIFIED_FLAT_POSITION'}),true);
    assert.equal((await db.prepare('SELECT reason FROM trade_protection_retirements WHERE parent_id=?').bind(p.id).first()).reason,'VERIFIED_FLAT_POSITION');
    assert.equal(await s.retire(p),false);assert.equal(await s.claim(p),null);
    assert.deepEqual(await s.listParents(),[]);
    assert.equal((await s.list()).length,0);assert.equal((await s.list(p.id)).length,1);
  }finally{db.close();}
});

test('concurrent observations cannot replace a final fill with an older partial or uncertain result',async()=>{
  const db=database();try{
    const s=store(db),c=await s.claim(await parent(db));await s.markDispatch(c.id);
    await Promise.all([
      s.finish(c.id,{state:'FILLED',filledQty:3,reservedQty:0,brokerOrderId:'same-order',filledAveragePrice:'85.00',now:NOW+3}),
      s.finish(c.id,{state:'PARTIALLY_FILLED',filledQty:1,reservedQty:2,brokerOrderId:'same-order',filledAveragePrice:'85.00',now:NOW+2}),
      s.finish(c.id,{state:'UNKNOWN',reservedQty:3,now:NOW+1})
    ]);
    const saved=await s.get(c.id);assert.deepEqual([saved.state,saved.filledQty,saved.reservedQty,saved.filledNotionalCents],['FILLED',3,0,'25500']);
    assert.equal(saved.lastFillAt,at(3));
    assert.equal(await store(db,{accountId:'wrong-account'}).get(c.id),null);
    assert.equal(await store(db,{accountId:'wrong-account'}).markDispatch(c.id),false);
  }finally{db.close();}
});

test('unknown children are revisited fairly and list overflow fails closed without silently hiding coverage',async()=>{
  const db=database();try{
    const s=store(db),p=await parent(db,{filledQty:1,qty:251}),first=await s.claim(p);
    await db.prepare("UPDATE trade_intents SET filled_qty=2,remaining_qty=249,reserved_cash=24900,updated_at=? WHERE id=?").bind(at(1),p.id).run();
    const second=await store(db,{now:()=>NOW+2}).claim(p);
    assert.equal((await s.next()).id,first.id);
    await s.finish(first.id,{state:'UNKNOWN',reservedQty:1,now:NOW+3});
    assert.equal((await s.next()).id,second.id);
    for(let to=3;to<=251;to++){
      await db.prepare("UPDATE trade_intents SET filled_qty=?,remaining_qty=?,reserved_cash=?,updated_at=? WHERE id=?").bind(to,251-to,(251-to)*100,at(to+10),p.id).run();
      assert.ok(await store(db,{now:()=>NOW+to+10}).claim(p));
    }
    await assert.rejects(s.list(),fail(503));await assert.rejects(s.list(p.id),fail(503));
    assert.equal((await s.get(first.id)).state,'UNKNOWN');
  }finally{db.close();}
});

test('automated claims verify the original approval deadline and deterministic entry identity',async()=>{
  const db=database();try{
    const p=await parent(db),s=store(db);
    await assert.rejects(s.claim({...p,approval:{...p.approval,approvedAt:p.expiresAt}}),fail(409));
    await assert.rejects(s.claim({...p,approval:{...p.approval,approvedAt:at(-60001)}}),fail(409));
    assert.equal((await s.list()).length,0);
  }finally{db.close();}
  const db2=database();try{
    const p=await parent(db2,{clientOrderId:'not-the-reviewed-entry-id'});
    await assert.rejects(store(db2).claim(p),fail(409));assert.equal((await store(db2).list()).length,0);
  }finally{db2.close();}
});

test('retired immutable history does not consume the active coverage list capacity',async()=>{
  const db=database();try{
    const p=await parent(db,{filledQty:251,qty:251,state:'FILLED'}),s=store(db);
    for(let to=1;to<=251;to++)await db.prepare(`INSERT INTO trade_protective_orders(id,parent_id,owner,account_id,from_qty,to_qty,qty,symbol,stop_price,client_order_id,state,reserved_qty,filled_qty,filled_average_price,filled_notional_cents,created_at,updated_at,last_checked_at)
      VALUES(?,?,?,?,?,?,1,'DEMO','90.00',?,'FILLED',0,1,'90.00','9000',?,?,?)`).bind(crypto.randomUUID(),p.id,p.owner,p.accountId,to-1,to,'child-'+to,at(0),at(1),at(1)).run();
    assert.equal(await s.retire(p),true);
    assert.equal((await db.prepare('SELECT reason FROM trade_protection_retirements WHERE parent_id=?').bind(p.id).first()).reason,'REVIEWED_RANGE_SOLD');
    assert.deepEqual(await s.list(),[]);assert.deepEqual(await s.listParents(),[]);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_protective_orders').first()).n,251);
    await assert.rejects(s.list(p.id),fail(503));
  }finally{db.close();}
});

test('retirement audit accepts only finite reasons and never records a caller message',async()=>{
  const db=database();try{
    const p=await parent(db,{filledQty:1,qty:1,state:'FILLED'}),s=store(db);
    await assert.rejects(s.retire(p,{reason:'arbitrary broker or account message'}),fail(400));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM trade_protection_retirements').first()).n,0);
  }finally{db.close();}
});

test('every presented child carries its immutable parent hash without depending on inbox pagination',async()=>{
  const db=database();try{
    const p=await parent(db),s=store(db),c=await s.claim(p);
    for(const value of [c,await s.get(c.id),await s.next(),(await s.list())[0],(await s.list(p.id))[0],
      await s.finish(c.id,{state:'UNKNOWN',reservedQty:c.qty,now:NOW+1})])assert.equal(value.parentPayloadHash,p.payloadHash);
  }finally{db.close();}
});
