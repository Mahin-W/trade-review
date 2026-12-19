import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {computePairSignals} from '../src/pair-signals.mjs';
import {evaluatePair} from '../src/pairs.mjs';
import {PAIR_WATCHLIST,pairSymbols} from '../src/pair-watchlist.mjs';
import worker from '../src/worker.mjs';
import {runPairBarsRefresh,PAIR_BARS_CRON} from '../src/cron-jobs.mjs';

function mulberry32(seed){let a=seed|0;return()=>{a=(a+0x6d2b79f5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}
const gaussian=r=>Math.sqrt(-2*Math.log(1-r()))*Math.cos(2*Math.PI*r());
function cointegrated(seed,n,phi=0.8){const r=mulberry32(seed);let b=Math.log(100),e=0;const A=[],B=[];for(let i=0;i<n;i++){b+=0.01*gaussian(r);e=phi*e+0.005*gaussian(r);B.push(Math.exp(b));A.push(Math.exp(0.5+1.2*b+e));}return [A,B];}

const NOW=Date.parse('2026-12-18T15:00:00Z'); // Friday 10:00 NY
const TODAY_TRADE='2026-12-18T14:59:00Z',OLD_TRADE='2026-12-17T20:59:00Z';
const weekdays=n=>{const out=[];let d=Date.parse('2026-12-17T12:00:00Z');while(out.length<n){if(![0,6].includes(new Date(d).getUTCDay()))out.unshift(new Date(d).toISOString().slice(0,10));d-=86400000;}return out;};
const one=[{id:'KO-PEP',a:'KO',b:'PEP',sector:'staples'}];
const [FA,FB]=cointegrated(5,250);
const CA=FA.slice(0,249),CB=FB.slice(0,249),DATES=weekdays(249);
async function seed(db,rows){
 for(const [symbol,closes,dates,asOf] of rows)await db.prepare('INSERT OR REPLACE INTO pair_bars (symbol,as_of,closes,dates,refreshed_at) VALUES (?,?,?,?,?)').bind(symbol,asOf??dates.at(-1),JSON.stringify(closes),JSON.stringify(dates),'x').run();
}
const snapReq=(prices,{t=TODAY_TRADE,fail=false}={})=>{
 const fn=async(path,params)=>{fn.calls.push({path,params});if(fail)throw new Error('down');
  return Object.fromEntries(params.symbols.split(',').filter(s=>prices[s]!==undefined).map(s=>[s,{latestTrade:{t,p:prices[s]}}]));};
 fn.calls=[];return fn;
};
const counted=db=>{let n=0;const p=db.prepare.bind(db);return {prepare(sql){return {bind:(...a)=>({all:async()=>{n++;return p(sql).bind(...a).all();}})};},get count(){return n;}};};

test('mean-reverting pair with a rich A today: provisional close, short A whole shares, long B',async()=>{
 const db=database();await seed(db,[['KO',CA,DATES],['PEP',CB,DATES]]);
 const rich=FA[249]*Math.exp(0.025),req=snapReq({KO:rich,PEP:FB[249]});
 const out=await computePairSignals({db,request:req,now:NOW,grossBudget:10000,watchlist:one});
 const p=out.pairs[0];
 assert.equal(out.asOf,new Date(NOW).toISOString());
 assert.equal(p.status,'ok');assert.equal(p.provisional,true);assert.equal(p.stale,false);
 const direct=evaluatePair([...CA,rich],[...CB,FB[249]]);
 assert.equal(p.z,direct.z);assert.ok(p.z>2);
 assert.equal(p.signal,'ENTER_SHORT_A_LONG_B');
 assert.deepEqual(p.prices,{a:rich,b:FB[249]});
 assert.equal(p.legs.short.symbol,'KO');assert.equal(p.legs.long.symbol,'PEP');
 assert.ok(Number.isInteger(p.legs.short.qty)&&p.legs.short.qty>=1);
 assert.equal(p.legs.short.priceHint,rich);assert.ok(p.legs.long.qty>0);assert.equal(typeof p.legs.imbalancePercent,'number');
});
test('cheap A flips the sides: short B, long A',async()=>{
 const db=database();await seed(db,[['KO',CA,DATES],['PEP',CB,DATES]]);
 const out=await computePairSignals({db,request:snapReq({KO:FA[249]*Math.exp(-0.01),PEP:FB[249]}),now:NOW,grossBudget:10000,watchlist:one});
 const p=out.pairs[0];assert.equal(p.signal,'ENTER_LONG_A_SHORT_B');
 assert.equal(p.legs.short.symbol,'PEP');assert.equal(p.legs.long.symbol,'KO');assert.ok(Number.isInteger(p.legs.short.qty));
});
test('no legs without a positive grossBudget; previous-session trade is a price hint but not provisional',async()=>{
 const db=database();await seed(db,[['KO',CA,DATES],['PEP',CB,DATES]]);
 const rich=FA[249]*Math.exp(0.025);
 const noBudget=(await computePairSignals({db,request:snapReq({KO:rich,PEP:FB[249]}),now:NOW,watchlist:one})).pairs[0];
 assert.equal(noBudget.signal,'ENTER_SHORT_A_LONG_B');assert.equal(noBudget.legs,null);
 const old=(await computePairSignals({db,request:snapReq({KO:rich,PEP:FB[249]},{t:OLD_TRADE}),now:NOW,grossBudget:10000,watchlist:one})).pairs[0];
 assert.equal(old.provisional,false);assert.equal(old.status,'ok');assert.deepEqual(old.prices,{a:rich,b:FB[249]});
 assert.deepEqual(old.z,evaluatePair(CA,CB).z);
});
test('stale, missing, insufficient and no_price pairs are marked, never thrown',async()=>{
 const db=database();
 await seed(db,[['KO',CA,DATES,'2026-12-01'],['PEP',CB,DATES],['XOM',CA.slice(0,50),DATES.slice(-50)],['CVX',CB.slice(0,50),DATES.slice(-50)],['HD',CA,DATES],['LOW',CB,DATES]]);
 const wl=[...one,{id:'XOM-CVX',a:'XOM',b:'CVX',sector:'energy'},{id:'GS-MS',a:'GS',b:'MS',sector:'financials'},{id:'HD-LOW',a:'HD',b:'LOW',sector:'discretionary'}];
 const prices={KO:100,PEP:100,XOM:100,CVX:100,GS:100,MS:100};
 const out=await computePairSignals({db,request:snapReq(prices),now:NOW,grossBudget:10000,watchlist:wl});
 const by=Object.fromEntries(out.pairs.map(p=>[p.id,p]));
 assert.equal(by['KO-PEP'].status,'stale_data');assert.equal(by['KO-PEP'].stale,true);assert.equal(by['KO-PEP'].legs,null);
 assert.equal(by['XOM-CVX'].status,'insufficient_data');
 assert.equal(by['GS-MS'].status,'insufficient_data');assert.equal(by['GS-MS'].stale,true);assert.equal(by['GS-MS'].legs,null);
 assert.equal(by['HD-LOW'].status,'no_price');assert.equal(by['HD-LOW'].legs,null);
 const down=await computePairSignals({db,request:snapReq({},{fail:true}),now:NOW,watchlist:one});
 assert.equal(down.pairs.length,1);
});
test('entries sort first by |z| descending',async()=>{
 const db=database();const [GA,GB]=cointegrated(5,250);
 await seed(db,[['KO',CA,DATES],['PEP',CB,DATES],['HD',CA,DATES],['LOW',CB,DATES],['V',CA,DATES],['MA',CB,DATES]]);
 const wl=[{id:'V-MA',a:'V',b:'MA',sector:'x'},{id:'HD-LOW',a:'HD',b:'LOW',sector:'x'},{id:'KO-PEP',a:'KO',b:'PEP',sector:'x'}];
 const prices={V:GA[249]*Math.exp(0.015),MA:GB[249],HD:GA[249]*Math.exp(0.025),LOW:GB[249],KO:GA[249]*Math.exp(0.028),PEP:GB[249]};
 const out=await computePairSignals({db,request:snapReq(prices),now:NOW,grossBudget:10000,watchlist:wl});
 assert.deepEqual(out.pairs.map(p=>p.id),['KO-PEP','HD-LOW','V-MA']);
 assert.ok(out.pairs[0].signal.startsWith('ENTER')&&out.pairs[1].signal.startsWith('ENTER')&&!out.pairs[2].signal.startsWith('ENTER'));
});
test('grown watchlist (45 pairs, 90 symbols): snapshots chunked, subrequests <= 4',async()=>{
 const db=database();
 const big=Array.from({length:45},(_,i)=>({id:`S${i}A-S${i}B`,a:`S${i}A`,b:`S${i}B`,sector:'x'}));
 const many=[...new Set(big.flatMap(e=>[e.a,e.b]))].sort();assert.equal(many.length,90);
 const req=snapReq({}),d=counted(db);
 const out=await computePairSignals({db:d,request:req,now:NOW,watchlist:big});
 assert.equal(out.pairs.length,45);
 for(const c of req.calls){assert.equal(c.path,'/v2/stocks/snapshots');assert.equal(c.params.feed,'iex');assert.ok(c.params.symbols.split(',').length<=50);}
 assert.equal(req.calls.map(c=>c.params.symbols).join(',').split(',').sort().join(),many.join(','));
 assert.equal(req.calls.length,2);assert.equal(d.count,1);assert.ok(d.count+req.calls.length<=4);
 const real=snapReq({}),d2=counted(db);
 await computePairSignals({db:d2,request:real,now:NOW});
 assert.equal(real.calls.length,Math.ceil(pairSymbols().length/50));assert.equal(d2.count,1);
 assert.equal(PAIR_WATCHLIST.length,52);
});

const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
test('cron: the new string refreshes pair bars, existing strings do not',async t=>{
 assert.equal(PAIR_BARS_CRON,'0 13 * * 1-5');
 const urls=[],real=globalThis.fetch;
 globalThis.fetch=async u=>{urls.push(String(u));throw new Error('blocked');};
 t.after(()=>{globalThis.fetch=real;});
 const env={DB:database(),ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s'};
 await quiet(()=>worker.scheduled({cron:PAIR_BARS_CRON},env));
 assert.ok(urls.some(u=>u.includes('/v2/stocks/bars')),urls.join());
 urls.length=0;
 await quiet(()=>worker.scheduled({cron:'*/3 * * * *'},{...env,DB:database()}).catch(()=>{}));
 assert.ok(!urls.some(u=>u.includes('/v2/stocks/bars')),urls.join());
 // The protection cron self-heals an empty cache (see tests/pair-bars-health.test.mjs for the gating).
 await quiet(()=>worker.scheduled({cron:'*/5 * * * *'},{...env,DB:database()}).catch(()=>{}));
 assert.ok(urls.some(u=>u.includes('/v2/stocks/bars')),urls.join());
});
test('refresh runner logs a result event and never throws',async()=>{
 const lines=[],log=console.log;console.log=l=>lines.push(l);
 try{
  const ok=await runPairBarsRefresh({},{refresh:async()=>({ok:true,symbols:41,pages:1,missing:['X']}),transportFactory:()=>()=>{}});
  const bad=await runPairBarsRefresh({},{refresh:async()=>{throw new Error('x');},transportFactory:()=>()=>{}});
  const noKeys=await runPairBarsRefresh({});
  assert.equal(ok.ok,true);assert.equal(bad.ok,false);assert.equal(noKeys.ok,false);
 }finally{console.log=log;}
 assert.deepEqual(JSON.parse(lines[0]),{event:'pair_bars_refresh',ok:true,symbols:41,missing:['X']});
 assert.equal(JSON.parse(lines[1]).ok,false);
});
