import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {refreshPairBars,readPairBars} from '../src/pair-bars.mjs';
import {pairSymbols} from '../src/pair-watchlist.mjs';

const NOW=Date.parse('2026-12-18T15:00:00Z'); // Friday, 10:00 NY
const SYMS=pairSymbols();
const day=i=>new Date(Date.parse('2026-12-17T05:00:00Z')-i*86400000).toISOString(); // 00:00 NY winter, i days before the 17th
const bars=(n,extra=[])=>[...Array.from({length:n},(_,k)=>({t:day(n-1-k),c:100+k})),...extra];
const rows=async db=>(await db.prepare('SELECT * FROM pair_bars ORDER BY symbol').all()).results;

function mockRequest(pages){
 const calls=[];
 const fn=async(path,params)=>{calls.push({path,params});const p=pages[calls.length-1];if(p instanceof Error)throw p;return p;};
 fn.calls=calls;return fn;
}
const page=(symbols,n,token,extra)=>({bars:Object.fromEntries(symbols.map(s=>[s,bars(n,extra)])),next_page_token:token});

test('refresh paginates in at most 6 requests and stores every symbol',async()=>{
 const db=database();const half=Math.ceil(SYMS.length/2);
 const req=mockRequest([page(SYMS.slice(0,half),300,'t1'),page(SYMS.slice(half),300,null)]);
 const r=await refreshPairBars({db,request:req,now:NOW});
 assert.deepEqual(r,{ok:true,symbols:SYMS.length,pages:2,missing:[]});
 assert.equal(req.calls.length,2);
 const p=req.calls[0].params;
 assert.equal(req.calls[0].path,'/v2/stocks/bars');
 assert.equal(p.symbols,SYMS.join(','));assert.equal(p.timeframe,'1Day');assert.equal(p.adjustment,'all');assert.equal(p.feed,'iex');assert.equal(p.limit,'10000');
 assert.equal(p.start,new Date(NOW-380*86400000).toISOString());
 assert.equal(req.calls[1].params.page_token,'t1');
 assert.equal((await rows(db)).length,SYMS.length);
});
test('more than 6 pages fails closed and leaves old rows',async()=>{
 const db=database();
 await refreshPairBars({db,request:mockRequest([page(SYMS,10,null)]),now:NOW});
 const before=await rows(db);
 const seven=Array.from({length:7},(_,i)=>page(SYMS,300,`t${i}`));
 const req=mockRequest(seven);
 const r=await refreshPairBars({db,request:req,now:NOW});
 assert.deepEqual(r,{ok:false,code:'PAGINATION_LIMIT'});
 assert.equal(req.calls.length,6);
 assert.deepEqual(await rows(db),before);
});
test("today's partial bar is excluded",async()=>{
 const db=database();
 const today={t:'2026-12-18T05:00:00Z',c:999};
 await refreshPairBars({db,request:mockRequest([page(SYMS,5,null,[today])]),now:NOW});
 const out=await readPairBars({db,symbols:['KO'],now:NOW});
 assert.equal(out.KO.asOf,'2026-12-17');
 assert.ok(!out.KO.dates.includes('2026-12-18'));assert.ok(!out.KO.closes.includes(999));
});
test('keeps the last 252 closes, oldest first',async()=>{
 const db=database();
 await refreshPairBars({db,request:mockRequest([page(SYMS,300,null)]),now:NOW});
 const {KO}=await readPairBars({db,symbols:['KO'],now:NOW});
 assert.equal(KO.closes.length,252);assert.equal(KO.dates.length,252);
 assert.equal(KO.closes.at(-1),399);assert.equal(KO.closes[0],148);
 assert.deepEqual([...KO.dates].sort(),KO.dates);
});
test('rows are replaced whole, not appended',async()=>{
 const db=database();
 await refreshPairBars({db,request:mockRequest([page(SYMS,300,null)]),now:NOW});
 await refreshPairBars({db,request:mockRequest([page(SYMS,5,null)]),now:NOW});
 const {KO}=await readPairBars({db,symbols:['KO'],now:NOW});
 assert.equal(KO.closes.length,5);
});
test('a failed page leaves old rows intact',async()=>{
 const db=database();
 await refreshPairBars({db,request:mockRequest([page(SYMS,10,null)]),now:NOW});
 const before=await rows(db);
 const r=await refreshPairBars({db,request:mockRequest([page(SYMS,300,'t1'),Object.assign(new Error('x'),{code:'RATE_LIMITED'})]),now:NOW+1000});
 assert.deepEqual(r,{ok:false,code:'RATE_LIMITED'});
 assert.deepEqual(await rows(db),before);
});
test('a symbol with no bars is skipped, the rest are written, old row kept and stale',async()=>{
 const db=database();
 await refreshPairBars({db,request:mockRequest([page(SYMS,10,null)]),now:NOW});
 const oldKO=(await readPairBars({db,symbols:['KO'],now:NOW})).KO;
 const later=NOW+7*86400000;
 const r=await refreshPairBars({db,request:mockRequest([page(SYMS.filter(s=>s!=='KO'),20,null)]),now:later});
 assert.deepEqual(r,{ok:true,symbols:SYMS.length-1,pages:1,missing:['KO']});
 const out=await readPairBars({db,symbols:['KO','PEP'],now:later});
 assert.deepEqual(out.KO.closes,oldKO.closes);assert.equal(out.KO.stale,true);
 assert.equal(out.PEP.closes.length,20);
});
test('missing symbols on a fresh database are simply absent and read stale',async()=>{
 const db=database();
 const r=await refreshPairBars({db,request:mockRequest([page(SYMS.slice(1),10,null)]),now:NOW});
 assert.equal(r.ok,true);assert.deepEqual(r.missing,[SYMS[0]]);
 assert.equal((await rows(db)).length,SYMS.length-1);
 assert.equal((await readPairBars({db,symbols:[SYMS[0]],now:NOW}))[SYMS[0]].stale,true);
});
test('no bars for any symbol fails closed',async()=>{
 const db=database();
 const r=await refreshPairBars({db,request:mockRequest([{bars:{},next_page_token:null}]),now:NOW});
 assert.deepEqual(r,{ok:false,code:'MISSING_SYMBOL'});assert.equal((await rows(db)).length,0);
});
test('stale detection: fresh, old, and missing',async()=>{
 const db=database();
 await refreshPairBars({db,request:mockRequest([page(SYMS,10,null)]),now:NOW});
 assert.equal((await readPairBars({db,symbols:['KO'],now:NOW})).KO.stale,false);
 // Last session before Fri 2026-12-25 is Thu 12-24; as_of 12-17 is exactly 7 days older -> stale
 assert.equal((await readPairBars({db,symbols:['KO'],now:Date.parse('2026-12-25T15:00:00Z')})).KO.stale,true);
 // Monday 12-21: last session Fri 12-18, as_of 12-17 is 1 day old -> fresh
 assert.equal((await readPairBars({db,symbols:['KO'],now:Date.parse('2026-12-21T15:00:00Z')})).KO.stale,false);
 const out=await readPairBars({db,symbols:['KO','ZZZ'],now:NOW});
 assert.deepEqual(out.ZZZ,{closes:[],dates:[],asOf:null,stale:true});
});
