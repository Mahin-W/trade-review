import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/worker.mjs';
import {database} from './db.mjs';

const origin='https://review.example.com';
const id='11111111-1111-4111-8111-111111111111';
const path=`/api/trading/portfolio-reviews/${id}`;
function fixture(t,authorize=async()=>({id:'owner'})){
 const db=database();t.after(()=>db.close());const calls=[];
 const env={DB:db,APP_ORIGIN:origin,ALPACA_EXPECTED_ACCOUNT_ID:'private-account'};
 const snapshot={id,asOf:'2026-11-17T18:00:00.000Z',canExecute:false,positions:[{symbol:'HPE'}]};
 const handle=createHandler({authorize,portfolioReviewReader:async(received,scope)=>{
  assert.equal(received,env);calls.push(scope);return snapshot;
 },tradingFactory:()=>{throw Error('A snapshot read must not touch order execution');},watchdogFactory:()=>({observe:async()=>{}})});
 const request=(p=path,method='GET',headers={})=>handle(new Request(origin+p,{method,headers:{Origin:origin,...(method==='POST'?{'Content-Type':'application/json'}:{}),...headers},...(method==='POST'?{body:'{}'}:{})}),env);
 return{request,calls,snapshot};
}
test('owner can read a private portfolio evidence snapshot without an order operation',async t=>{
 const f=fixture(t),response=await f.request();
 assert.equal(response.status,200);assert.deepEqual(await response.json(),f.snapshot);
 assert.deepEqual(f.calls,[{id,owner:'owner'}]);
 assert.equal(response.headers.get('Cache-Control'),'no-store');
 assert.equal(response.headers.get('X-Content-Type-Options'),'nosniff');
 assert.equal(response.headers.has('Access-Control-Allow-Origin'),false);
});
test('portfolio snapshots require owner session, exact identifier and read-only method',async t=>{
 const f=fixture(t);assert.equal((await f.request(path,'POST')).status,405);
 assert.equal((await f.request('/api/trading/portfolio-reviews/not-an-id')).status,404);
 assert.equal((await f.request('/api/trading/portfolio-reviews/'+id+'/extra')).status,404);
 assert.deepEqual(f.calls,[]);
 const signedOut=fixture(t,async()=>null);assert.equal((await signedOut.request()).status,401);assert.deepEqual(signedOut.calls,[]);
 const other=fixture(t,async()=>({id:'other'}));assert.equal((await other.request()).status,403);assert.deepEqual(other.calls,[]);
});
test('research bearer alone cannot read private snapshot evidence via the owner route',async t=>{
 const db=database();t.after(()=>db.close());let reads=0;
 const handle=createHandler({portfolioReviewReader:async()=>{reads++;return{};},watchdogFactory:()=>({observe:async()=>{}})});
 const response=await handle(new Request(origin+path,{headers:{Authorization:'Bearer research-machine-token'}}),{DB:db,APP_ORIGIN:origin});
 assert.equal(response.status,401);assert.equal(reads,0);
});
