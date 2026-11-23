import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/worker.mjs';
import {database} from './db.mjs';

const origin='https://review.example.com',path='/api/holdings/HPE/details';
function fixture(t,authorize=async()=>({id:'owner'})){
 const db=database();t.after(()=>db.close());const calls=[];
 const env={DB:db,APP_ORIGIN:origin,ALPACA_EXPECTED_ACCOUNT_ID:'private-account'};
 const details={symbol:'HPE',asOf:'2026-11-18T00:50:00.000Z',canExecute:false};
 const handle=createHandler({authorize,holdingDetailsReader:async(received,scope,options)=>{
  assert.equal(received,env);assert.equal(typeof options.now,'function');calls.push(scope);return details;
 },tradingFactory:()=>{throw Error('Holding details must not invoke execution');},watchdogFactory:()=>({observe:async()=>{}})});
 const request=(p=path,method='GET')=>handle(new Request(origin+p,{method,headers:{Origin:origin,...(method==='POST'?{'Content-Type':'application/json'}:{})},...(method==='POST'?{body:'{}'}:{})}),env);
 return {request,calls,details};
}
test('owner holding details are scoped, read only, private and never invoke order service',async t=>{
 const f=fixture(t),response=await f.request();assert.equal(response.status,200);
 assert.deepEqual(await response.json(),f.details);assert.deepEqual(f.calls,[{symbol:'HPE',owner:'owner'}]);
 assert.equal(response.headers.get('Cache-Control'),'no-store');assert.equal(response.headers.get('X-Content-Type-Options'),'nosniff');
 assert.equal(response.headers.has('Access-Control-Allow-Origin'),false);
});
test('holding details enforce owner, method and bounded symbol route before provider calls',async t=>{
 const f=fixture(t);assert.equal((await f.request(path,'POST')).status,405);
 for(const bad of ['/api/holdings/hpe/details','/api/holdings/HPE/details/extra','/api/holdings/ABCDEFGHIJKLMNOP/details','/api/holdings/HPE%2FT/details'])assert.equal((await f.request(bad)).status,404);
 assert.deepEqual(f.calls,[]);
 const other=fixture(t,async()=>({id:'other'}));assert.equal((await other.request()).status,403);assert.deepEqual(other.calls,[]);
 const signedOut=fixture(t,async()=>null);assert.equal((await signedOut.request()).status,401);assert.deepEqual(signedOut.calls,[]);
});
test('research token alone cannot read private holding details',async t=>{
 const db=database();t.after(()=>db.close());let reads=0;
 const handle=createHandler({holdingDetailsReader:async()=>{reads++;return{};},watchdogFactory:()=>({observe:async()=>{}})});
 const response=await handle(new Request(origin+path,{headers:{Authorization:'Bearer research-machine-token'}}),{DB:db,APP_ORIGIN:origin});
 assert.equal(response.status,401);assert.equal(reads,0);
});
