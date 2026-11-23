import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/worker.mjs';
import {ReviewError} from '../src/errors.mjs';
import {database} from './db.mjs';
const origin='https://review.example.com';
function fixture(t,authorize=async()=>({id:'owner'}),failure=false,result={}){
 const db=database();t.after(()=>db.close());const calls=[],observations=[];
 const handler=createHandler({authorize,portfolioHistoryReader:async(_env,scope,options)=>{
  calls.push(scope);assert.equal(typeof options.now,'function');if(failure)throw new ReviewError(503,'Portfolio history unavailable.');return{range:scope.range,canExecute:false,...result};
 },tradingFactory:()=>{throw Error('Performance reads cannot invoke trading');},watchdogFactory:()=>({observe:async value=>observations.push(value)})});
 const request=(query='?range=1D',method='GET',host=origin)=>handler(new Request(host+'/api/portfolio/history'+query,{method,headers:{Origin:host,...(method==='POST'?{'Content-Type':'application/json'}:{})},...(method==='POST'?{body:'{}'}:{})}),{DB:db,APP_ORIGIN:origin});
 return {request,calls,observations};
}
test('owner portfolio history accepts all seven shared ranges with secured no-store responses',async t=>{
 const f=fixture(t);for(const range of ['1H','1D','1W','1M','3M','1Y','5Y']){
  const response=await f.request('?range='+range);assert.equal(response.status,200);assert.equal((await response.json()).range,range);
  assert.equal(response.headers.get('Cache-Control'),'no-store');assert.equal(response.headers.has('Access-Control-Allow-Origin'),false);
 }
 assert.deepEqual(f.calls.map(c=>c.owner),Array(7).fill('owner'));
 assert.ok(f.observations.every(v=>v.component==='requests'&&v.subject==='api.portfolio'&&v.ok));
});
test('portfolio history rejects extra query keys, duplicate ranges, unsupported ranges and mutations before reading providers',async t=>{
 const f=fixture(t);for(const query of ['','?range=ALL','?range=1d','?range=1D&range=1W','?range=1D&symbols=HPE','?range=1D&url=https://example.com'])assert.equal((await f.request(query)).status,400);
 assert.equal((await f.request('?range=1D','POST')).status,405);assert.equal(f.calls.length,0);
});
test('portfolio history denies signed-out, non-owner and cross-origin access without reading private data',async t=>{
 const off=fixture(t,async()=>null);assert.equal((await off.request()).status,401);assert.equal(off.calls.length,0);
 const other=fixture(t,async()=>({id:'another'}));assert.equal((await other.request()).status,403);assert.equal(other.calls.length,0);
 const owner=fixture(t);assert.equal((await owner.request('?range=1D','GET','https://foreign.example')).status,403);assert.equal(owner.calls.length,0);
});
test('portfolio failures and successful reads use the same watchdog subject',async t=>{
 const f=fixture(t,undefined,true);const response=await f.request();assert.equal(response.status,503);
 assert.deepEqual(f.observations,[{component:'requests',subject:'api.portfolio',ok:false,code:'REQUEST_FAILED'}]);
});
test('caught provider failures remain watchdog failures while valid limited history does not trigger outages',async t=>{
 for(const result of [
  {status:'unavailable',reason:'NO_BASELINE',coverage:{history:'unavailable'}},
  {status:'partial',reason:'TIMEOUT',coverage:{history:'complete'}},
  {status:'partial',reason:'RATE_LIMITED',coverage:{history:'complete'}}
 ]){
  const f=fixture(t,undefined,false,result);assert.equal((await f.request()).status,200);
  assert.deepEqual(f.observations,[{component:'requests',subject:'api.portfolio',ok:false,code:'REQUEST_FAILED'}]);
 }
 for(const reason of ['NO_BASELINE','PARTIAL_HISTORY','UNRECONCILED_EXTERNAL_FLOWS']){
  const f=fixture(t,undefined,false,{status:'partial',reason,coverage:{history:'complete'}});
  assert.equal((await f.request()).status,200);assert.equal(f.observations[0].ok,true);
 }
});
