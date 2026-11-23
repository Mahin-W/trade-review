import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/worker.mjs';
import {database} from './db.mjs';
const origin='https://review.example.com';
function fixture(t,authorize=async()=>({id:'owner'})){
 const db=database();t.after(()=>db.close());const calls=[];
 const handle=createHandler({authorize,holdingHistoryReader:async(env,scope,options)=>{calls.push(scope);assert.equal(typeof options.now,'function');return{canExecute:false,...scope};},
  tradingFactory:()=>{throw Error('Price history must not invoke execution');},watchdogFactory:()=>({observe:async()=>{}})});
 const request=(query='?range=1D',method='GET')=>handle(new Request(origin+'/api/holdings/history'+query,{method,headers:{Origin:origin,...(method==='POST'?{'Content-Type':'application/json'}:{})},...(method==='POST'?{body:'{}'}:{})}),{DB:db,APP_ORIGIN:origin});
 return {request,calls};
}
test('owner can request each supported range without choosing private portfolio symbols',async t=>{
 const f=fixture(t);
 for(const range of ['1H','1D','1W','1M','3M','1Y','5Y']){const r=await f.request('?range='+range);assert.equal(r.status,200);assert.equal((await r.json()).range,range);assert.equal(r.headers.get('Cache-Control'),'no-store');assert.equal(r.headers.has('Access-Control-Allow-Origin'),false);}
 assert.deepEqual(f.calls.map(c=>c.owner),Array(7).fill('owner'));
});
test('history query rejects unknown ranges, duplicate keys, symbols and mutation methods',async t=>{
 const f=fixture(t);for(const query of ['','?range=ALL','?range=1d','?range=1D&range=1W','?range=1D&symbols=HPE','?range=1D&url=https://example.com'])assert.equal((await f.request(query)).status,400);
 assert.equal((await f.request('?range=1D','POST')).status,405);assert.equal(f.calls.length,0);
});
test('history never calls providers for signed-out or non-owner sessions',async t=>{
 const off=fixture(t,async()=>null);assert.equal((await off.request()).status,401);assert.equal(off.calls.length,0);
 const other=fixture(t,async()=>({id:'another'}));assert.equal((await other.request()).status,403);assert.equal(other.calls.length,0);
});
