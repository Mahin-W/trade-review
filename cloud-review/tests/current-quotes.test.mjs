import test from 'node:test';
import assert from 'node:assert/strict';
const {readCurrentQuotes}=await import('../src/current-quotes.mjs').catch(()=>({}));
const now=Date.parse('2026-11-18T17:00:00.000Z'),quote=age=>({bp:99.99,ap:100,t:new Date(now-age).toISOString()});
test('refreshes stale quote responses up to three total reads and returns the actual fresh response',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;const result=await readCurrentQuotes(async symbols=>{assert.deepEqual(symbols,['AAPL']);calls++;return {AAPL:quote(calls<3?900001:0)};},['AAPL'],()=>now);
 assert.equal(calls,3);assert.equal(result.AAPL.t,new Date(now).toISOString());
});
test('all three old quote responses still fail the quote freshness budget',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;await assert.rejects(readCurrentQuotes(async()=>{calls++;return {AAPL:quote(900001)};},['AAPL'],()=>now),e=>e.code==='STALE_DATA');assert.equal(calls,3);
});
test('an invalid price never triggers repeated reads or becomes valid data',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;await assert.rejects(readCurrentQuotes(async()=>{calls++;return {AAPL:{...quote(0),bp:0}};},['AAPL'],()=>now),e=>e.code==='INVALID_DATA');assert.equal(calls,1);
});
test('a current wide quote is returned unchanged for per-symbol spread checks',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0;const q={...quote(0),ap:110};const result=await readCurrentQuotes(async()=>{calls++;return {AAPL:q};},['AAPL'],()=>now);assert.equal(calls,1);assert.deepEqual(result.AAPL,q);
});
test('freshness is measured again on every response and cannot use the initial request time',async()=>{
 assert.equal(typeof readCurrentQuotes,'function');
 let calls=0,clock=now;await assert.rejects(readCurrentQuotes(async()=>{calls++;clock+=900001;return {AAPL:quote(0)};},['AAPL'],()=>clock),e=>e.code==='STALE_DATA');assert.equal(calls,3);
});
