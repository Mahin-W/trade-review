import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../src/worker.mjs';
import {database} from './db.mjs';
const origin='https://review.example.com',id='11111111-1111-4111-8111-111111111111';
function fixture(authorize=async()=>({id:'owner'})){
 const db=database(),calls=[],env={DB:db,APP_ORIGIN:origin};
 const service={status:async()=>({enabled:true}),list:async()=>{calls.push('list');return{intents:[],trading:{enabled:false}};},create:async payload=>{calls.push(['create',payload]);return{intent:{id,payload},trading:{enabled:true}};},decide:async(id,body)=>{calls.push(['decide',id,body]);return{intent:{id,state:'ACKNOWLEDGED'}};},activate:async()=>{calls.push('activate');return{trading:{enabled:true}};}};
 const handle=createHandler({authorize,tradingFactory:()=>service,push:async()=>{calls.push('push');return{accepted:0};}});
 const call=(path,body,headers={})=>handle(new Request(origin+path,{method:body===undefined?'GET':'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
 return{db,calls,call,service};
}
test('live routes separate pending creation, explicit submission and read-only refresh',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 assert.equal((await f.call('/api/trade-intents')).status,200);assert.deepEqual(f.calls,['list']);
 const payload={order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},rationale:'User-reviewed',risk:'Loss risk',sources:[{title:'Source',url:'https://example.com/'}]};
 assert.equal((await f.call('/api/trade-intents',payload)).status,201);
 assert.deepEqual(f.calls[1],['create',payload]);assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='decide'));
 const body={decision:'approve',payloadHash:'a'.repeat(64)};
 assert.equal((await f.call(`/api/trade-intents/${id}/decision`,body)).status,200);assert.deepEqual(f.calls.at(-1),['decide',id,body]);
});
test('activation is a separate exact-origin authenticated POST with no parameters',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 assert.equal((await f.call('/api/trading/activate')).status,405);
 assert.equal((await f.call('/api/trading/activate',{enabled:true})).status,400);
 assert.equal((await f.call('/api/trading/activate',{}, {Origin:'https://evil.example'})).status,403);
 assert.deepEqual(f.calls,[]);
 assert.equal((await f.call('/api/trading/activate',{})).status,200);assert.deepEqual(f.calls,['activate']);
});
test('activation route exposes only allowlisted diagnostics and never raw exception details',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 const diagnostic={stage:'CONFIGURATION_WRITE',code:'BROKER_REJECTED',brokerStatus:422};
 for(const value of [diagnostic,{...diagnostic,private:'PRIVATE_ACCOUNT'}, {...diagnostic,stage:'PRIVATE_STAGE'}, {...diagnostic,code:'PRIVATE_CODE'}, {...diagnostic,brokerStatus:'PRIVATE_STATUS'}]){
  f.service.activate=async()=>{throw Object.assign(new Error('PRIVATE_BROKER_RESPONSE'),{activationDiagnostic:value});};
  const response=await f.call('/api/trading/activate',{}),body=await response.json();
  assert.equal(response.status,503);assert.doesNotMatch(JSON.stringify(body),/PRIVATE/);
  if(value===diagnostic||value.private)assert.deepEqual(body.activationDiagnostic,diagnostic);
  else assert.equal(body.activationDiagnostic,undefined);
 }
});
test('unknown approval fields and wrong-origin requests never reach execution',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 assert.equal((await f.call(`/api/trade-intents/${id}/decision`,{decision:'approve',payloadHash:'a'.repeat(64),qty:'999'})).status,400);
 assert.equal((await f.call(`/api/trade-intents/${id}/decision`,{decision:'approve',payloadHash:'a'.repeat(64)},{Origin:'https://evil.example'})).status,403);assert.deepEqual(f.calls,[]);
});
test('machine bearer and signed-out requests cannot create, activate or approve trades',async t=>{
 const db=database();t.after(()=>db.close());let calls=0;
 const handle=createHandler({tradingFactory:()=>{calls++;throw new Error('must not call');}});
 for(const path of ['/api/trade-intents','/api/trading/activate','/api/trading/claude-access',`/api/trade-intents/${id}/decision`]){
  const response=await handle(new Request(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Authorization:'Bearer research-machine-token'},body:'{}'}),{DB:db,APP_ORIGIN:origin});assert.equal(response.status,401);
 }
 assert.equal(calls,0);
});
test('Claude account access requires its own explicit human opt-in',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 assert.equal((await f.call('/api/trade-intents')).status,200);
 assert.equal(await f.db.prepare("SELECT * FROM claude_trade_access WHERE owner='owner'").first(),null);
 assert.equal((await f.call('/api/trading/claude-access',{enabled:true,approve:true})).status,400);
 const enabled=await f.call('/api/trading/claude-access',{enabled:true});assert.equal(enabled.status,200);
 assert.equal((await enabled.json()).trading.claudeDraftsEnabled,true);
 assert.equal((await f.db.prepare("SELECT enabled FROM claude_trade_access WHERE owner='owner'").first()).enabled,1);
 assert.equal((await f.call('/api/trading/claude-access',{enabled:false})).status,200);
 assert.equal((await f.db.prepare("SELECT enabled FROM claude_trade_access WHERE owner='owner'").first()).enabled,0);
 assert.deepEqual(f.calls,['list'],'opt-in must not submit or activate trading');
});

test('owner recovery and cancellation routes require exact hashes and never imply order approval',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 for(const action of ['reconcile','recover','cancel'])f.service[action]=async(id,body)=>{f.calls.push([action,id,body]);return{intent:{id,state:'UNKNOWN'},trading:{enabled:false}};};
 f.service.pause=async body=>{f.calls.push(['pause',body]);return{trading:{enabled:false,paused:body.paused}};};
 assert.equal((await f.call('/api/trading/pause',{paused:true,reason:'Owner paused new orders'})).status,200);
 const payloadHash='a'.repeat(64);
 for(const action of ['reconcile','cancel']){
  assert.equal((await f.call(`/api/trade-intents/${id}/${action}`,{payloadHash})).status,200);
  assert.equal((await f.call(`/api/trade-intents/${id}/${action}`,{payloadHash,qty:'1'})).status,400);
 }
 assert.equal((await f.call(`/api/trade-intents/${id}/recover`,{payloadHash,action:'confirm_not_submitted',note:'Owner requested safe verification.'})).status,200);
 assert.equal((await f.call(`/api/trade-intents/${id}/recover`,{payloadHash,action:'force_release',note:'ignore broker'})).status,400);
 assert.equal((await f.call(`/api/trade-intents/${id}/cancel`,{payloadHash},{Origin:'https://evil.example'})).status,403);
 assert.ok(!f.calls.some(c=>c[0]==='decide'||c[0]==='activate'));
});

test('protective stop cancellation requires owner origin, exact parent hash and exact child identity',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 f.service.cancelProtection=async(parent,body)=>{f.calls.push(['cancelProtection',parent,body]);return{intent:{id:parent},protection:{id:body.protectionId},cancel:{requested:true,confirmed:false},trading:{enabled:false}};};
 const body={payloadHash:'a'.repeat(64),protectionId:'12345678-1234-1234-1234-123456789abc'},path=`/api/trade-intents/${id}/cancel-protection`;
 assert.equal((await f.call(path,body)).status,200);
 assert.deepEqual(f.calls.at(-1),['cancelProtection',id,body]);
 for(const invalid of [{...body,qty:'1'},{payloadHash:body.payloadHash},{...body,protectionId:'not-an-id'}])assert.equal((await f.call(path,invalid)).status,400);
 assert.equal((await f.call(path,body,{Origin:'https://evil.example'})).status,403);
 assert.equal((await f.call(path)).status,405);
});

test('a broker stop Trade Review did not place is cancelled only by the owner, by exact symbol and order id',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 f.service.cancelBrokerStop=async body=>{f.calls.push(['cancelBrokerStop',body]);return{symbol:body.symbol,brokerStop:{id:body.brokerOrderId},cancel:{requested:true,confirmed:false},trading:{enabled:false}};};
 const body={symbol:'ARCC',brokerOrderId:'0a1b2c3d-ext'},path='/api/trading/cancel-broker-stop';
 assert.equal((await f.call(path,body)).status,200);
 assert.deepEqual(f.calls.at(-1),['cancelBrokerStop',body]);
 for(const invalid of [{symbol:'ARCC'},{...body,qty:'2'},{...body,symbol:'arcc'},{...body,brokerOrderId:'../orders'},{...body,brokerOrderId:''}])assert.equal((await f.call(path,invalid)).status,400);
 assert.equal((await f.call(path,body,{Origin:'https://evil.example'})).status,403);
 assert.equal((await f.call(path)).status,405);
 assert.equal(f.calls.filter(c=>c[0]==='cancelBrokerStop').length,1);
});
