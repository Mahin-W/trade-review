import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler,runScheduledChecks,runScheduledProtection} from '../src/worker.mjs';
import {database} from './db.mjs';
const origin='https://review.example.com',token='m'.repeat(48);
const hash=async text=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))).toString('hex');
async function fixture(t){
 const db=database();t.after(()=>db.close());const seen=[];
 const env={DB:db,APP_ORIGIN:origin,MONITOR_TOKEN_HASH:await hash(token)};
 const health={status:async()=>({healthy:true,lastCronAt:new Date().toISOString()}),observe:async value=>seen.push(value),recordPush:async()=>{},dispatchAlerts:async()=>{}};
 const handle=createHandler({authorize:async()=>null,watchdogFactory:()=>health,tradingFactory:()=>{throw Error('broker must never be accessed');}});
 const call=(path,{body,authorization=token,requestOrigin,verb}={})=>handle(new Request(origin+path,{method:verb??(body===undefined?'GET':'POST'),headers:{Authorization:'Bearer '+authorization,...(requestOrigin?{Origin:requestOrigin}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);
 return{db,env,seen,call,health};
}
test('backup credential has only health, push subscription read and empty heartbeat capabilities',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('/api/monitor/status')).status,200);
 assert.deepEqual(await(await f.call('/api/monitor/subscriptions')).json(),{subscriptions:[],vapidCache:[]});
 assert.equal((await f.call('/api/monitor/heartbeat',{body:{}})).status,200);
 assert.deepEqual(f.seen,[{component:'backup',ok:true}]);
 for(const path of ['/api/session','/api/broker','/api/health','/api/trade-intents'])assert.equal((await f.call(path)).status,401);
 assert.equal((await f.call('/api/monitor/heartbeat',{body:{symbol:'AAPL'}})).status,400);
 assert.equal((await f.call('/api/monitor/status',{body:{}})).status,405);
 assert.equal((await f.call('/api/monitor/order',{body:{}})).status,404);
});
test('monitor rejects wrong tokens, browser Origin and redirects; owner auth cannot replace scope',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('/api/monitor/status',{authorization:'bad'})).status,401);
 assert.equal((await f.call('/api/monitor/status',{authorization:'x'.repeat(48)})).status,401);
 assert.equal((await f.call('/api/monitor/status',{requestOrigin:origin})).status,403);
 delete f.env.MONITOR_TOKEN_HASH;assert.equal((await f.call('/api/monitor/status')).status,503);
});
test('scheduled orchestration always uses watchdog around lookup-only reconciliation',async()=>{
 const calls=[];
 await runScheduledChecks({}, {tradingFactory:async()=>({reconcileAll:async()=>{calls.push('reconcile');return{intents:[]};}}),watchdogFactory:()=>({runChecks:async({reconcile})=>{calls.push('watchdog');assert.deepEqual(await reconcile(),{intents:[]});}})});
 assert.deepEqual(calls,['watchdog','reconcile']);
});
test('protective maintenance is a separate bounded invocation and cannot run discretionary approval',async()=>{
 const calls=[];
 const result=await runScheduledProtection({}, {tradingFactory:async()=>({maintainProtection:async()=>{calls.push('preauthorized-protection');return{processed:false,healthy:true};},decide:()=>assert.fail('No discretionary approval')})});
 assert.deepEqual(calls,['preauthorized-protection']);assert.deepEqual(result,{processed:false,healthy:true});
});

test('backup can report finite readiness without gaining owner authority',async t=>{
 const f=await fixture(t),readiness={signingReady:true,subscriptionCount:1,lastPush:null};
 f.health.recordBackup=async value=>{assert.deepEqual(value,readiness);f.seen.push('readiness');};
 assert.equal((await f.call('/api/monitor/heartbeat',{body:{readiness}})).status,200);
 assert.deepEqual(f.seen,['readiness',{component:'backup',ok:true}]);
 assert.equal((await f.call('/api/monitor/heartbeat',{body:{readiness,approve:true}})).status,400);
});
