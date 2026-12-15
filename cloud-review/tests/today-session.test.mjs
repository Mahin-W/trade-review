import test from 'node:test';
import assert from 'node:assert/strict';
import {readMarketData} from '../src/market-data.mjs';

// Hourly runs could only see completed sessions, so a "day trade" was judged
// on yesterday's close. Today's partial IEX session now rides along.
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s'};
const NOW=Date.parse('2026-12-15T17:00:00Z');
function fetcher(snapshots,calls=[]){
 return async url=>{const u=new URL(url);calls.push(u.pathname);
  if(u.pathname==='/v2/calendar')return Response.json([{date:'2026-12-14',open:'09:30',close:'16:00'}]);
  if(u.pathname==='/v2/stocks/quotes/latest')return Response.json({quotes:{}});
  if(u.pathname==='/v2/stocks/bars')return Response.json({bars:{},next_page_token:null});
  if(u.pathname==='/v2/stocks/snapshots'){assert.equal(u.searchParams.get('feed'),'iex');return typeof snapshots==='function'?snapshots(u):Response.json(snapshots);}
  throw Error('unexpected '+u.pathname);};
}
const bar=(date,o,h,l,c,extra={})=>({t:`${date}T05:00:00Z`,o,h,l,c,v:1000,vw:(h+l)/2,...extra});
const read=(snapshots,calls)=>readMarketData(env,{symbols:['ABC']},{now:()=>NOW,fetchImpl:fetcher(snapshots,calls)});

test('today reports the live session, its range position and the gap to SPY',async()=>{
 const calls=[],out=await read({ABC:{dailyBar:bar('2026-12-15',10,11,9.5,10.8),prevDailyBar:bar('2026-12-14',9,10,9,10),minuteBar:{t:'2026-12-15T16:59:00Z',o:10.8,h:10.8,l:10.8,c:10.8,v:5}},
  SPY:{dailyBar:bar('2026-12-15',600,603,598,601),prevDailyBar:bar('2026-12-14',600,600,600,600)}},calls);
 const t=out.symbols[0].today;
 assert.equal(t.status,'available');assert.equal(t.sessionDate,'2026-12-15');assert.equal(t.changePercent,8);assert.equal(t.fromOpenPercent,8);
 assert.equal(t.rangePositionPercent,86.6667);assert.equal(t.vwap,10.25);assert.equal(t.asOf,'2026-12-15T16:59:00.000Z');
 assert.equal(out.benchmark.today.changePercent,0.1667);assert.equal(t.excessVsSPYPercentagePoints,7.8333);
 assert.equal(calls.filter(p=>p==='/v2/stocks/snapshots').length,1,'one request covers every symbol');
 assert.match(out.definitions.today,/IEX only/);
});

test('before the open yesterday’s bar is never passed off as today',async()=>{
 const out=await read({ABC:{dailyBar:bar('2026-12-14',10,11,9,10.5),prevDailyBar:bar('2026-12-13',9,10,9,10)}});
 assert.equal(out.symbols[0].today.status,'unavailable');assert.equal(out.symbols[0].today.reason,'SESSION_NOT_STARTED');assert.equal(out.symbols[0].today.last,null);
});

test('an impossible bar, a missing symbol or a provider failure leaves today unavailable without failing the read',async()=>{
 const broken=await read({ABC:{dailyBar:bar('2026-12-15',10,9,11,10)}});
 assert.equal(broken.symbols[0].today.reason,'INVALID_RESPONSE');
 const outside=await read({ABC:{dailyBar:bar('2026-12-15',10,11,9,12)}});
 assert.equal(outside.symbols[0].today.reason,'INVALID_RESPONSE','a last price outside the day’s range is refused');
 const missing=await read({});assert.equal(missing.symbols[0].today.reason,'NO_SESSION_DATA');
 const down=await read(()=>new Response('{}',{status:503}));assert.equal(down.symbols[0].today.reason,'PROVIDER_UNAVAILABLE');assert.equal(down.symbols[0].symbol,'ABC');
 const stranger=await read({ZZZ:{dailyBar:bar('2026-12-15',1,1,1,1)}});assert.equal(stranger.symbols[0].today.reason,'INVALID_RESPONSE','unrequested symbols reject the payload');
 const noPrev=await read({ABC:{dailyBar:bar('2026-12-15',10,11,9,10.5)}});
 assert.equal(noPrev.symbols[0].today.changePercent,null);assert.equal(noPrev.symbols[0].today.fromOpenPercent,5);assert.equal(noPrev.symbols[0].today.excessVsSPYPercentagePoints,null);
});
