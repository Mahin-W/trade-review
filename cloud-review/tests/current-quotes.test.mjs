import test from 'node:test';
import assert from 'node:assert/strict';
const {readCurrentQuotes}=await import('../src/current-quotes.mjs').catch(()=>({}));
const now=Date.parse('2026-11-18T17:00:00.000Z'),quote=age=>({bp:99.99,ap:100,t:new Date(now-age).toISOString()});
// The retry pause is real in production; tests inject a no-op so they do not sleep.
const nowait={wait:async()=>{}};
// A wide-but-ordered book no longer refuses anywhere: an order's approved limit
// bounds its fill. What is left to reread is the crossed book (ask < bid), which
// is data corruption rather than a market, and is the likelier IEX pathology.
const crossed=()=>({...quote(0),bp:101,ap:100});
test('refreshes stale quote responses up to three total reads and returns the actual fresh response',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;const result=await readCurrentQuotes(async symbols=>{assert.deepEqual(symbols,['AAPL']);calls++;return {AAPL:quote(calls<3?1800001:0)};},['AAPL'],()=>now,nowait);
 assert.equal(calls,3);assert.equal(result.AAPL.t,new Date(now).toISOString());
});
test('all three old quote responses still fail the quote freshness budget',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;await assert.rejects(readCurrentQuotes(async()=>{calls++;return {AAPL:quote(1800001)};},['AAPL'],()=>now,nowait),e=>e.code==='STALE_DATA');assert.equal(calls,3);
});
test('an invalid price never triggers repeated reads or becomes valid data',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;await assert.rejects(readCurrentQuotes(async()=>{calls++;return {AAPL:{...quote(0),bp:0}};},['AAPL'],()=>now),e=>e.code==='INVALID_DATA');assert.equal(calls,1);
});
test('a crossed quote still returns unchanged for per-symbol checks, but only after rereads',async()=>{
 // The verdict still belongs to the caller: a book that stays wide is handed
 // back, not thrown, so the caller refuses it exactly as it always has. What
 // changed is that it is no longer decided on a single read.
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;const q=crossed();const result=await readCurrentQuotes(async()=>{calls++;return {AAPL:q};},['AAPL'],()=>now,nowait);
 assert.equal(calls,3,'a crossed book earns the same reread a stale one gets');
 assert.deepEqual(result.AAPL,q,'and is returned unchanged for the caller to judge');
});

test('a momentary crossed quote clears on reread, which is the whole point',async()=>{
 // Card 9a3d91de: BUY 1 PG approved 2026-12-14T15:27:59.308Z, refused 0.5s
 // later on a $1.73-plus spread PG does not trade at. One bad tick killed an
 // approved card terminally. A book that recovers must now survive.
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;
 const result=await readCurrentQuotes(async()=>{calls++;return {AAPL:calls<2?crossed():quote(0)};},['AAPL'],()=>now,nowait);
 assert.equal(calls,2,'it stops as soon as the book is sane');
 assert.equal(result.AAPL.ap,100,'and returns the good quote, not the wide one');
});

test('a merely wide book is read once and passed straight through',async()=>{
 // It is not a refusal any more, so there is nothing to reread: one read, and
 // the caller gets it. A reread here would be pure latency on the approve path.
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;const q={...quote(0),ap:110};
 const result=await readCurrentQuotes(async()=>{calls++;return {AAPL:q};},['AAPL'],()=>now,nowait);
 assert.equal(calls,1,'a wide book is not a refusal, so it is not reread');assert.deepEqual(result.AAPL,q);
});

test('the reread actually pauses, or refetching just returns the same tick',async()=>{
 // Without a wait the reread is worthless: the feed hands back the identical
 // quote. This pins that the default really delays, without pinning the value.
 assert.equal(typeof readCurrentQuotes,'function');
 const waited=[];let calls=0;
 await readCurrentQuotes(async()=>{calls++;return {AAPL:crossed()};},['AAPL'],()=>now,{wait:async ms=>{waited.push(ms);}});
 assert.equal(calls,3);
 assert.equal(waited.length,2,'one pause between each of the three reads');
 for(const ms of waited)assert.ok(ms>0&&ms<=1000,`pause ${ms}ms must be real but small against the 10s system budget`);
});
test('freshness is measured again on every response and cannot use the initial request time',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0,clock=now;await assert.rejects(readCurrentQuotes(async()=>{calls++;clock+=1800001;return {AAPL:quote(0)};},['AAPL'],()=>clock,nowait),e=>e.code==='STALE_DATA');assert.equal(calls,3);
});
