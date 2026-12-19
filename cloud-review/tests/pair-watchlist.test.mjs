import test from 'node:test';
import assert from 'node:assert/strict';
import {PAIR_WATCHLIST,pairSymbols,watchlistEntry,validateWatchlist} from '../src/pair-watchlist.mjs';
import {LIVE_POLICY} from '../src/live-risk.mjs';

test('watchlist has 52 frozen, unique, well-formed entries',()=>{
 assert.equal(PAIR_WATCHLIST.length,52);
 assert.ok(Object.isFrozen(PAIR_WATCHLIST));
 assert.equal(new Set(PAIR_WATCHLIST.map(e=>e.id)).size,52);
 for(const e of PAIR_WATCHLIST){
  assert.ok(Object.isFrozen(e));
  assert.equal(e.id,`${e.a}-${e.b}`);assert.notEqual(e.a,e.b);
  assert.ok(e.sector);
  assert.ok(LIVE_POLICY.allowedAssets[e.a]&&LIVE_POLICY.allowedAssets[e.b]);
 }
});
test('pairSymbols is unique and sorted; watchlistEntry looks up by id',()=>{
 const s=pairSymbols();
 assert.deepEqual(s,[...new Set(s)].sort());
 assert.ok(s.includes('XLU')&&s.includes('FDX')&&s.includes('EOG'));
 assert.equal(watchlistEntry('XOM-CVX').b,'CVX');
 assert.equal(watchlistEntry('NOPE-X'),null);
});
test('new symbols are allowed with the right sector and kind',()=>{
 const a=LIVE_POLICY.allowedAssets;
 for(const [s,sector,kind] of [['XLU','utilities','unleveraged_etf'],['VPU','utilities','unleveraged_etf'],['HAL','energy','equity'],['FDX','industrials','equity'],['EOG','energy','equity'],['XLE','energy','unleveraged_etf'],['XOP','energy','unleveraged_etf']]){
  assert.equal(a[s].sector,sector);assert.equal(a[s].kind,kind);assert.equal(a[s].leveraged,false);
 }
});
test('validator rejects unknown symbols, duplicate ids and identical legs',()=>{
 const ok={id:'XOM-CVX',a:'XOM',b:'CVX',sector:'energy'};
 assert.doesNotThrow(()=>validateWatchlist([ok]));
 assert.throws(()=>validateWatchlist([{id:'XOM-ZZZZ',a:'XOM',b:'ZZZZ',sector:'energy'}]),/ZZZZ/);
 assert.throws(()=>validateWatchlist([ok,ok]),/Duplicate/);
 assert.throws(()=>validateWatchlist([{id:'XOM-XOM',a:'XOM',b:'XOM',sector:'energy'}]),/identical/);
});
