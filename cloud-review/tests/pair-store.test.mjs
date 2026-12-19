import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { database } from './db.mjs';
import { createPairStore, pairOwnedQuantity, sleeveGross } from '../src/pair-store.mjs';

const NOW=Date.parse('2026-12-18T15:00:00.000Z');
const store=(db,accountId='acct')=>createPairStore(db,{accountId,now:()=>NOW});
let n=0;
const pair=(over={})=>{n++;return {id:`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,watchlistId:'XOM-CVX',parentIntentId:`parent-${n}`,leg1IntentId:`leg1-${n}`,leg2IntentId:`leg2-${n}`,shortSymbol:'XOM',longSymbol:'CVX',shortQty:'10',longQty:'12.5',...over};};
const insert=async(db,s,row)=>{await db.batch([s.insertStatement(row)]);return row;};
const rowOf=(over={})=>({short_symbol:'XOM',long_symbol:'CVX',short_qty:'10',long_qty:'12.5',short_filled_qty:'0',long_filled_qty:'0',state:'OPEN',...over});

test('insert round-trips and lookups find the row by id, parent and either leg',async()=>{
 const db=database();try{
  const s=store(db),row=await insert(db,s,pair());
  const got=await s.get(row.id);
  assert.equal(got.state,'OPENING');assert.equal(got.short_filled_qty,'0');assert.equal(got.long_filled_qty,'0');
  assert.equal(got.long_qty,'12.5');assert.equal(got.created_at,'2026-12-18T15:00:00.000Z');
  assert.equal((await s.byParent(row.parentIntentId)).id,row.id);
  assert.equal((await s.byLegIntent(row.leg1IntentId)).id,row.id);
  assert.equal((await s.byLegIntent(row.leg2IntentId)).id,row.id);
  assert.equal(await s.get('missing'),null);
  assert.equal(await store(db,'other').get(row.id),null);
  await assert.rejects(()=>db.batch([s.insertStatement({...pair(),parentIntentId:row.parentIntentId})]),'parent_intent_id is unique');
  assert.throws(()=>s.insertStatement(pair({longSymbol:'XOM'})));
 }finally{db.close();}
});

test('transitions are optimistic and a wrong source state is refused',async()=>{
 const db=database();try{
  const s=store(db),row=await insert(db,s,pair());
  assert.equal(await s.transition(row.id,{from:['OPEN'],to:'CLOSING'}),false);
  assert.equal((await s.get(row.id)).state,'OPENING');
  assert.equal(await s.transition(row.id,{from:['OPENING'],to:'OPEN',patch:{reason:'both legs filled'}}),true);
  assert.equal((await s.get(row.id)).reason,'both legs filled');
  assert.equal(await s.transition(row.id,{from:['OPENING'],to:'OPEN'}),false,'second racer loses');
  assert.equal(await store(db,'other').transition(row.id,{from:['OPEN'],to:'CLOSED'}),false);
  assert.equal(await s.transition(row.id,{from:['OPEN','DRIFT'],to:'CLOSED'}),true);
  assert.deepEqual(await s.listOpen(),[]);
  await assert.rejects(()=>s.transition(row.id,{from:['OPEN'],to:'BOGUS'}));
  await assert.rejects(()=>s.transition(row.id,{from:['OPEN'],to:'CLOSED',patch:{short_qty:'1'}}));
 }finally{db.close();}
});

test('recordFill is cumulative, monotone and bounded by the leg quantity',async()=>{
 const db=database();try{
  const s=store(db),row=await insert(db,s,pair());
  assert.equal(await s.recordFill(row.id,{leg:'short',filledQty:'4'}),true);
  assert.equal(await s.recordFill(row.id,{leg:'long',filledQty:'12.5'}),true);
  assert.equal(await s.recordFill(row.id,{leg:'short',filledQty:'3'}),false);
  await assert.rejects(()=>s.recordFill(row.id,{leg:'short',filledQty:'11'}));
  await assert.rejects(()=>s.recordFill(row.id,{leg:'x',filledQty:'1'}));
  const got=await s.get(row.id);assert.equal(got.short_filled_qty,'4');assert.equal(got.long_filled_qty,'12.5');
  assert.equal(await s.recordFill('missing',{leg:'short',filledQty:'1'}),false);
 }finally{db.close();}
});

test('pairOwnedQuantity is min(held, sum over non-CLOSED rows)',()=>{
 const rows=[rowOf(),rowOf({short_qty:'5',long_qty:'2.25'}),rowOf({state:'CLOSED',short_qty:'100'})];
 assert.equal(pairOwnedQuantity(rows,'XOM','50'),'15','held above pair qty');
 assert.equal(pairOwnedQuantity(rows,'XOM','15'),'15','held equal');
 assert.equal(pairOwnedQuantity(rows,'XOM','7'),'7','held below');
 assert.equal(pairOwnedQuantity(rows,'XOM','-20'),'15','short position is signed negative at the broker');
 assert.equal(pairOwnedQuantity(rows,'CVX','100'),'14.75');
 assert.equal(pairOwnedQuantity(rows,'AAPL','100'),'0');
 assert.equal(pairOwnedQuantity([],'XOM','0'),'0');
 assert.equal(pairOwnedQuantity(rows,'CVX','0.1'),'0.1');
});

test('pairOwnedQty on the store reads open rows only',async()=>{
 const db=database();try{
  const s=store(db),a=await insert(db,s,pair()),b=await insert(db,s,pair({shortQty:'5'}));
  assert.equal(await s.pairOwnedQty('XOM','100'),'15');
  await s.transition(b.id,{from:['OPENING'],to:'CLOSED'});
  assert.equal(await s.pairOwnedQty('XOM','100'),'10');assert.equal(a.shortQty,'10');
 }finally{db.close();}
});

test('sleeveGross sums filled notional of non-CLOSED rows exactly, optionally capped by held qty',()=>{
 const rows=[
  rowOf({short_filled_qty:'10',long_filled_qty:'12.5',state:'OPEN'}),
  rowOf({short_filled_qty:'5',long_filled_qty:'0',state:'ORPHAN_SHORT'}),
  rowOf({short_filled_qty:'10',long_filled_qty:'12.5',state:'CLOSED'}),
  rowOf({short_filled_qty:'0',long_filled_qty:'0',state:'OPENING'}),
 ];
 const prices={XOM:'100.10',CVX:'150.333'};
 // XOM 15 x 100.10 = 1501.50 ; CVX 12.5 x 150.333 = 1879.1625
 assert.equal(sleeveGross(rows,prices),'3380.66');
 // held caps: XOM held -8 (short), CVX held 10
 assert.equal(sleeveGross(rows,prices,{XOM:'-8',CVX:'10'}),'2304.13');
 assert.equal(sleeveGross(rows,prices,{XOM:'0',CVX:'0'}),'0.00');
 assert.equal(sleeveGross([],{}),'0.00');
 assert.equal(sleeveGross([rowOf({short_filled_qty:'0.0001',state:'OPEN'})],{XOM:'0.10'}),'0.00');
 assert.equal(sleeveGross([rowOf({short_filled_qty:'3',long_filled_qty:'3'})],{XOM:'0.1',CVX:'0.2'}),'0.90','no float drift');
 assert.throws(()=>sleeveGross(rows,{XOM:'1'}));
});

test('migration applies cleanly on a fresh database and enforces its checks',()=>{
 const sqlite=new DatabaseSync(':memory:');try{
  const dir=new URL('../migrations/',import.meta.url);
  for(const f of readdirSync(dir).filter(x=>x.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL(f,dir),'utf8'));
  const cols=sqlite.prepare('PRAGMA table_info(pair_positions)').all().map(c=>c.name);
  for(const c of ['id','account_id','watchlist_id','parent_intent_id','leg1_intent_id','leg2_intent_id','short_symbol','long_symbol','short_qty','long_qty','short_filled_qty','long_filled_qty','state','reason','created_at','updated_at'])assert.ok(cols.includes(c),c);
  const ins=(state,short,long,parent)=>sqlite.prepare("INSERT INTO pair_positions(id,account_id,watchlist_id,parent_intent_id,short_symbol,long_symbol,short_qty,long_qty,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(parent,'a','W',parent,short,long,'1','1',state,'t','t');
  ins('OPEN','A','B','p1');
  assert.throws(()=>ins('BOGUS','A','B','p2'));
  assert.throws(()=>ins('OPEN','A','A','p3'));
  assert.equal(sqlite.prepare("SELECT short_filled_qty f FROM pair_positions").get().f,'0');
  assert.ok(sqlite.prepare("PRAGMA index_list(pair_positions)").all().length>=2);
 }finally{sqlite.close();}
});
