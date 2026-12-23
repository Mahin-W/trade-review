import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/worker.mjs';
import {database} from './db.mjs';
const origin='https://review.example.com';
const minimal={order:{symbol:'AAPL',side:'sell',qty:'0.125',limitPrice:'100.00',timeInForce:'day'}};
function fixture(t,identity={id:'owner'}){
 const db=database();t.after(()=>db.close());const calls=[];
 const handler=createHandler({authorize:async()=>identity,tradingFactory:async()=>({create:async payload=>{calls.push(payload);return {created:true,intent:{payload},trading:{enabled:true}};}}),watchdogFactory:()=>({observe:async()=>{}})});
 return {calls,request:(body=minimal,requestOrigin=origin)=>handler(new Request(origin+'/api/trade-intents',{method:'POST',headers:{Origin:requestOrigin,'Content-Type':'application/json'},body:JSON.stringify(body)}),{DB:db,APP_ORIGIN:origin})};
}
test('only the owner route normalizes minimal orders and never performs an approval',async t=>{
 const f=fixture(t),response=await f.request();assert.equal(response.status,201);assert.equal(f.calls.length,1);
 assert.deepEqual(f.calls[0].order,minimal.order);assert.match(f.calls[0].rationale,/Owner-entered manual order/);
 assert.equal((await response.json()).intent.payload.sources[0].url,origin+'/#trade-ticket');
});
test('signed-out, non-owner, cross-origin, a short without its stop and injected authority are denied before creation',async t=>{
 for(const [identity,status]of [[null,401],[{id:'other'},403]]){const f=fixture(t,identity);assert.equal((await f.request()).status,status);assert.equal(f.calls.length,0);}
 const f=fixture(t);assert.equal((await f.request(minimal,'https://foreign.example.com')).status,403);
 for(const input of [{...minimal,order:{...minimal.order,side:'short',qty:'1'}},{...minimal,contextReceiptId:crypto.randomUUID()},{...minimal,origin:'claude'}])assert.equal((await f.request(input)).status,400);
 assert.equal(f.calls.length,0);
});
