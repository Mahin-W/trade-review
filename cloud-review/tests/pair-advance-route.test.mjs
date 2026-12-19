import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import worker,{createHandler} from '../src/worker.mjs';
import {runPairAdvance,PAIR_ADVANCE_CRON,PAIR_BARS_CRON} from '../src/cron-jobs.mjs';
import {database} from './db.mjs';

const origin='https://review.example.com',pairId='22222222-2222-4222-8222-222222222222';
function fixture(authorize=async()=>({id:'owner'})){
 const db=database(),calls=[],env={DB:db,APP_ORIGIN:origin};
 const service={advancePair:async(id,options)=>{calls.push(['advance',id,options]);return{pair:{id,state:'OPENING'},action:'WAIT'};},status:async()=>({enabled:true})};
 const handle=createHandler({authorize,tradingFactory:()=>service,push:async()=>({accepted:0})});
 const call=(path,body,headers={},method='POST')=>handle(new Request(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json',...headers},...(method==='GET'?{}:{body:JSON.stringify(body??{})})}),env);
 return{db,calls,call};
}

test('pair advance: owner session, exact origin, POST only, empty body, runs advancePair with dispatch',async t=>{
 const f=fixture();t.after(()=>f.db.close());
 const ok=await f.call(`/api/pairs/${pairId}/advance`,{});
 assert.equal(ok.status,200);assert.deepEqual(f.calls,[['advance',pairId,{dispatch:true}]]);
 assert.equal((await ok.json()).pair.id,pairId);
 f.calls.length=0;
 assert.equal((await f.call(`/api/pairs/${pairId}/advance`,undefined,{},'GET')).status,405);
 assert.equal((await f.call(`/api/pairs/${pairId}/advance`,{legs:2})).status,400);
 assert.equal((await f.call(`/api/pairs/${pairId}/advance`,{},{Origin:'https://evil.example'})).status,403);
 assert.equal((await f.call('/api/pairs/not-a-uuid/advance',{})).status,404);
 assert.deepEqual(f.calls,[],'every refusal happens before the service is reached');
});

test('pair advance: a non-owner session and a machine bearer are refused before the service',async t=>{
 const guest=fixture(async()=>({id:'guest'}));t.after(()=>guest.db.close());
 assert.equal((await guest.call(`/api/pairs/${pairId}/advance`,{})).status,403);assert.deepEqual(guest.calls,[]);
 const db=database();t.after(()=>db.close());let reached=0;
 const handle=createHandler({tradingFactory:()=>{reached++;throw new Error('must not be reached');}});
 const response=await handle(new Request(origin+`/api/pairs/${pairId}/advance`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Authorization:'Bearer research-machine-token'},body:'{}'}),{DB:db,APP_ORIGIN:origin});
 assert.ok([401,403].includes(response.status),String(response.status));assert.equal(reached,0);
});

test('minute cron: exact-string branch that only runs advanceOpenPairs({limit:1}); the other crons keep their branches',async()=>{
 assert.equal(PAIR_ADVANCE_CRON,'* * * * *');
 const seen=[];
 await runPairAdvance({}, {tradingFactory:async()=>new Proxy({},{get:(_,name)=>name==='then'?undefined:(...args)=>{seen.push([name,...args]);return Promise.resolve([]);}})});
 assert.deepEqual(seen,[['advanceOpenPairs',{limit:1}]]);
 const source=readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8');
 assert.match(source,/if\(event\.cron==='\*\/5 \* \* \* \*'\)await runProtectionCron\(env\);\n\s+else if\(event\.cron===PAIR_BARS_CRON\)await runPairBarsRefresh\(env\);\n\s+else if\(event\.cron===PAIR_ADVANCE_CRON\)await runPairAdvance\(env\);\n\s+else await runScheduledChecks\(env\);/);
 assert.notEqual(PAIR_ADVANCE_CRON,PAIR_BARS_CRON);
});

test('minute cron with nothing in flight costs one D1 read and no broker call',async t=>{
 const db=database(),statements=[],real=db.prepare.bind(db),urls=[],fetched=globalThis.fetch;
 db.prepare=sql=>{statements.push(sql);return real(sql);};
 globalThis.fetch=async u=>{urls.push(String(u));throw new Error('no network expected');};
 t.after(()=>{globalThis.fetch=fetched;db.close();});
 const env={DB:db,ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s',ALPACA_EXPECTED_ACCOUNT_ID:'a',LIVE_TRADING_ENABLED:'true'};
 await worker.scheduled({cron:PAIR_ADVANCE_CRON},env).catch(()=>{});
 assert.deepEqual(urls,[]);
 const pairReads=statements.filter(sql=>/pair_positions/.test(sql));
 assert.equal(pairReads.length,1,pairReads.join('\n'));
 assert.ok(!statements.some(sql=>/health_observations/.test(sql)&&/INSERT|UPDATE/i.test(sql)),'no health or reconcile work runs on the minute tick');
});

test('pair advance: the response carries the leg-1 actions through, and the phone status texts cover every stage',async()=>{
 const db=database(),env={DB:db,APP_ORIGIN:origin};
 const service={advancePair:async id=>({pair:{id,state:'OPENING'},action:'LEG1_PENDING'}),status:async()=>({enabled:true})};
 const handle=createHandler({authorize:async()=>({id:'owner'}),tradingFactory:()=>service,push:async()=>({accepted:0})});
 const response=await handle(new Request(origin+`/api/pairs/${pairId}/advance`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'}),env);
 assert.equal((await response.json()).action,'LEG1_PENDING');db.close();
 const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 for(const text of ['Sending short','Waiting for short fill','Short filled, buy sent','Pair needs attention'])assert.ok(app.includes(text),text);
 assert.match(app,/\/api\/pairs\/\$\{encodeURIComponent\(pair\.id\)\}\/advance/);
});
