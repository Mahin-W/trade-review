import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {refreshPairBars} from '../src/pair-bars.mjs';
import {createReadTransport} from '../src/market-data.mjs';
import {runPairBarsRefresh} from '../src/cron-jobs.mjs';
import {pairSymbols} from '../src/pair-watchlist.mjs';

const NOW=Date.parse('2026-12-18T15:00:00Z');
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret'};
const SYMS=pairSymbols();
const day=i=>new Date(Date.parse('2026-12-17T05:00:00Z')-i*86400000).toISOString();
// Real-shape page: a 10000-bar Alpaca daily page is ~1.03 MB of JSON, just over the transport's default 1 MB cap.
const body=()=>{
 const bars=Object.fromEntries(SYMS.map(s=>[s,Array.from({length:300},(_,k)=>({c:100+k,h:101+k,l:99+k,n:1000,o:100+k,t:day(299-k),v:123456,vw:100.5}))]));
 return JSON.stringify({bars,next_page_token:null});
};
const fetchImpl=async()=>new Response(body(),{status:200,headers:{'Content-Type':'application/json'}});

test('fixture page is larger than the default transport cap',()=>{assert.ok(body().length>1_000_000);});

test('refresh succeeds on a real-size (>1 MB) page when the transport cap is raised, and fails closed by default',async()=>{
 const raised=await refreshPairBars({db:database(),request:createReadTransport(env,{fetchImpl,maxBytes:3_000_000}),now:NOW});
 assert.equal(raised.ok,true);assert.equal(raised.symbols,SYMS.length);
 const def=await refreshPairBars({db:database(),request:createReadTransport(env,{fetchImpl}),now:NOW});
 assert.deepEqual(def,{ok:false,code:'INVALID_RESPONSE'});
});

test('transport rejects bodies over a raised cap and out-of-range caps',async()=>{
 const r=await refreshPairBars({db:database(),request:createReadTransport(env,{fetchImpl,maxBytes:500_000}),now:NOW});
 assert.deepEqual(r,{ok:false,code:'INVALID_RESPONSE'});
 assert.throws(()=>createReadTransport(env,{fetchImpl,maxBytes:4_000_001}));
});

test('the cron refresh builds its transport with the raised byte cap',async()=>{
 let opts;
 await runPairBarsRefresh({DB:database()},{refresh:async()=>({ok:true,symbols:1,missing:[]}),transportFactory:(_e,o)=>{opts=o;return async()=>({});},watchdogFactory:()=>({observe:async()=>{}}),now:()=>NOW});
 assert.equal(opts.maxBytes,3_000_000);assert.equal(opts.timeoutMs,10000);
});
