import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createExecutionStore} from '../src/execution-store.mjs';
import {createExecutionEngine} from '../src/execution.mjs';
import {createAlpacaClient} from '../src/alpaca.mjs';

const now=Date.parse('2026-11-16T15:00:00Z');
const scope={owner:'owner',accountId:'paper-account',mode:'paper'};
const order={symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'};
const policy={allowedAssets:{AAPL:{kind:'equity',leveraged:false,sector:'technology'}}};
const iso=value=>new Date(value).toISOString();

function fixture() {
  const db=database();
  const state={requests:[],posts:[],orders:new Map(),lookupMissing:false,loseResponse:false,
    account:{id:scope.accountId,status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',
      trading_blocked:false,account_blocked:false,trade_suspended_by_user:false},positions:[],
    // These equivalent numeric offsets are returned unchanged by the adapter.
    clock:'2026-11-16T10:00:00-05:00',quote:'2026-11-16T16:00:00+01:00',
    controls:{accountId:scope.accountId,mode:'paper',checkedAt:iso(now),singleWriterVerified:true,
      coherentSnapshotVerified:true,settlementVerified:true,pdtVerified:true,pacingVerified:true,turnoverRemaining:1000}};
  const fetchImpl=async(url,options)=>{
    const u=new URL(url);state.requests.push({path:u.pathname,method:options.method});
    let body;
    if(options.method==='POST') {
      assert.equal(u.origin,'https://paper-api.alpaca.markets');
      body=JSON.parse(options.body);state.posts.push(body);
      const accepted={...body,id:`broker-${state.posts.length}`,status:'new',filled_qty:'0',filled_avg_price:null};
      state.orders.set(body.client_order_id,accepted);
      if(state.loseResponse)throw new Error('Lost response after acceptance');
      return Response.json(accepted);
    }
    switch(u.pathname) {
      case '/v2/account':body=state.account;break;
      case '/v2/clock':body={is_open:true,timestamp:state.clock,next_open:'2026-11-17T09:30:00-05:00',next_close:'2026-11-16T16:00:00-05:00'};break;
      case '/v2/positions':body=state.positions;break;
      case '/v2/orders':body=[...state.orders.values()].filter(o=>!['filled','canceled','rejected','expired'].includes(o.status));break;
      case '/v2/assets/AAPL':body={symbol:'AAPL',class:'us_equity',tradable:true,status:'active'};break;
      case '/v2/stocks/quotes/latest':body={quotes:{AAPL:{bp:99.99,ap:100,t:state.quote}}};break;
      case '/v2/orders:by_client_order_id':{
        body=state.lookupMissing?undefined:state.orders.get(u.searchParams.get('client_order_id'));
        if(!body)return Response.json({message:'not found'},{status:404});
        break;
      }
      default:throw new Error('Unexpected mocked endpoint');
    }
    return Response.json(body);
  };
  const adapter=createAlpacaClient({keyId:'synthetic-test-key',secretKey:'synthetic-test-secret',
    mode:'paper',expectedAccountId:scope.accountId,fetchImpl,now:()=>now});
  // Controls here are explicit synthetic fixture evidence. The deployed app has
  // no equivalent trusted producer and cannot enable execution with this test.
  const broker={...adapter,snapshot:async symbol=>({...await adapter.snapshot(symbol),controls:structuredClone(state.controls)})};
  const store=createExecutionStore(db,scope);
  const engine=createExecutionEngine({store,broker,scope,policy,now:()=>now});
  return {db,state,broker,store,engine};
}
async function approved(store) {
  const i=await store.createIntent({payload:{order,rationale:'Synthetic integration fixture'},now:now-10000});
  return store.decide(i.id,{payloadHash:i.payloadHash,decision:'approve',reviewerId:scope.owner,now:now-1000});
}

test('actual D1 store and Alpaca adapter accept equivalent offset clocks and post once',async t=>{
  const f=fixture();t.after(()=>f.db.close());const i=await approved(f.store);
  const result=await f.engine.execute(i.id);
  assert.equal(result.state,'ACKNOWLEDGED');assert.equal(result.reservedCash,200);
  assert.equal(f.state.posts.length,1);assert.equal(f.state.posts[0].qty,'2');assert.equal(f.state.posts[0].limit_price,'100.00');
  await f.engine.execute(i.id);assert.equal(f.state.posts.length,1);
});

test('D1 serializes every active reservation until a confirmed terminal broker result',async t=>{
  const f=fixture();t.after(()=>f.db.close());const a=await approved(f.store),b=await approved(f.store);
  const first=await f.engine.execute(a.id);assert.equal(first.state,'ACKNOWLEDGED');
  const requests=f.state.requests.length;
  assert.equal((await f.engine.execute(b.id)).state,'APPROVED');
  assert.equal(f.state.requests.length,requests,'blocked claim must not collect a potentially stale snapshot');
  Object.assign(f.state.orders.get(first.clientOrderId),{status:'partially_filled',filled_qty:'1',filled_avg_price:'99.99'});
  assert.equal((await f.engine.reconcile(a.id)).state,'PARTIALLY_FILLED');
  assert.equal((await f.engine.execute(b.id)).state,'APPROVED');assert.equal(f.state.posts.length,1);
  Object.assign(f.state.orders.get(first.clientOrderId),{status:'filled',filled_qty:'2',filled_avg_price:'99.99'});
  f.state.account.cash='9800.02';f.state.positions=[{symbol:'AAPL',qty:'2',market_value:'200'}];
  assert.equal((await f.engine.reconcile(a.id)).state,'FILLED');
  assert.equal((await f.engine.execute(b.id)).state,'ACKNOWLEDGED');assert.equal(f.state.posts.length,2);
  assert.notEqual(f.state.posts[0].client_order_id,f.state.posts[1].client_order_id);
});

test('new engine/store instances recover unknown acceptance without another POST',async t=>{
  const f=fixture();t.after(()=>f.db.close());const i=await approved(f.store);f.state.loseResponse=true;
  const unknown=await f.engine.execute(i.id);assert.equal(unknown.state,'UNKNOWN');assert.equal(unknown.reservedCash,200);
  const reopened=createExecutionStore(f.db,scope);
  const restarted=createExecutionEngine({store:reopened,broker:f.broker,scope,policy,now:()=>now});
  f.state.lookupMissing=true;
  assert.equal((await restarted.reconcile(i.id)).state,'UNKNOWN');
  await restarted.execute(i.id);assert.equal(f.state.posts.length,1);
  f.state.lookupMissing=false;
  assert.equal((await restarted.reconcile(i.id)).state,'ACKNOWLEDGED');
  assert.equal((await reopened.listReservations(scope.accountId,'paper'))[0].reservedCash,200);
  assert.equal(f.state.posts.length,1);
});

test('a delayed reconciliation result cannot regress a terminal D1 state',async t=>{
  const f=fixture();t.after(()=>f.db.close());const i=await approved(f.store),ack=await f.engine.execute(i.id);
  const old=structuredClone(f.state.orders.get(ack.clientOrderId));
  let resolveOld,entered;
  const ready=new Promise(resolve=>{entered=resolve;});
  f.broker.getOrderByClientId=async()=>{entered();return new Promise(resolve=>{resolveOld=resolve;});};
  const delayed=f.engine.reconcile(i.id);await ready;
  f.broker.getOrderByClientId=async()=>({...old,status:'filled',filled_qty:'2',filled_avg_price:'99.99'});
  assert.equal((await f.engine.reconcile(i.id)).state,'FILLED');
  resolveOld(old);
  assert.equal((await delayed).state,'FILLED');
  assert.deepEqual(await f.store.listReservations(scope.accountId,'paper'),[]);
});

test('fresh independent endpoint reads do not substitute for verified coherent snapshot evidence',async t=>{
  const f=fixture();t.after(()=>f.db.close());const i=await approved(f.store);
  delete f.state.controls.coherentSnapshotVerified;
  const result=await f.engine.execute(i.id);
  assert.equal(result.state,'REJECTED');assert.equal(result.reason,'RISK_EVIDENCE_MISSING');assert.equal(f.state.posts.length,0);
});

test('offset quote age and future clock are evaluated as instants, not text prefixes',async t=>{
  for(const [field,value] of [['quote','2026-11-16T09:59:49-05:00'],['clock','2026-11-16T10:00:01-05:00']]) {
    const f=fixture();t.after(()=>f.db.close());f.state[field]=value;const i=await approved(f.store);
    const result=await f.engine.execute(i.id);assert.equal(result.reason,'STALE_DATA');assert.equal(f.state.posts.length,0);
  }
});
