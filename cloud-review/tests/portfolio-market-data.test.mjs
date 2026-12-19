import test from 'node:test';
import assert from 'node:assert/strict';
import * as market from '../src/market-data.mjs';

const NOW=Date.parse('2026-11-17T15:00:00Z');
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret'};
const days=[];
for(let at=Date.parse('2026-11-16T12:00:00Z');days.length<75;at-=86400000){
 const date=new Date(at).toISOString().slice(0,10),weekday=new Date(at).getUTCDay();
 if(weekday!==0&&weekday!==6&&date!=='2026-09-07')days.unshift(date);
}
const symbols=count=>Array.from({length:count},(_,i)=>`H${String(i).padStart(2,'0')}`);
const bar=(date,index)=>{const close=100*1.01**index;return {t:date+(date>'2026-11-01'?'T05:00:00Z':'T04:00:00Z'),o:close,h:close,l:close,c:close,v:1000+index};};
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function fixture(held=symbols(29),pageSize=1000){
 const all=[...new Set([...held,'SPY'])],calls=[];
 const state={quotes:Object.fromEntries(all.map(symbol=>[symbol,{t:new Date(NOW-1000).toISOString(),bp:100,ap:100.02}])),
  bars:Object.fromEntries(all.map(symbol=>[symbol,days.map(bar)]))};
 const fetchImpl=async(url,init)=>{
  const u=new URL(url);calls.push({url:u,init});
  assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');
  assert.equal(init.headers['APCA-API-KEY-ID'],'fixture-key');assert.equal(init.headers['APCA-API-SECRET-KEY'],'fixture-secret');
  assert.ok(['https://api.alpaca.markets','https://data.alpaca.markets'].includes(u.origin));
  assert.ok(['/v2/calendar','/v2/stocks/quotes/latest','/v2/stocks/bars'].includes(u.pathname),'portfolio analytics cannot request news, accounts or orders');
  if(state.override){const response=await state.override(u,init);if(response)return response;}
  if(u.pathname==='/v2/calendar')return json(days.map(date=>({date,open:'09:30',close:'16:00'})));
  if(u.pathname==='/v2/stocks/quotes/latest')return json({quotes:state.quotes});
  const flat=Object.entries(state.bars).sort(([a],[b])=>a.localeCompare(b)).flatMap(([symbol,rows])=>rows.map(row=>({symbol,row})));
  const offset=Number(u.searchParams.get('page_token')??0),batch=flat.slice(offset,offset+pageSize),bars={};
  for(const {symbol,row} of batch)(bars[symbol]??=[]).push(row);
  return json({bars,next_page_token:offset+pageSize<flat.length?String(offset+pageSize):null});
 };
 return {state,calls,fetchImpl,read:(input={symbols:held},options={})=>{
  assert.equal(typeof market.readPortfolioMarketData,'function','bounded portfolio reader must exist');
  return market.readPortfolioMarketData(env,input,{now:()=>NOW,fetchImpl,...options});
 }};
}

test('all 29 and 50 holdings survive symbol-first pagination with one shared calendar, quotes and SPY series',async()=>{
 for(const count of [29,50]){
  const held=symbols(count),f=fixture(held),data=await f.read();
  assert.deepEqual(data.symbols.map(row=>row.symbol),held);assert.equal(data.benchmark.symbol,'SPY');
  assert.equal(data.symbols.length,count);assert.equal(data.canExecute,false);
  for(const row of [...data.symbols,data.benchmark]){
   assert.equal(row.quote.isFresh,true);assert.equal(row.history.status,'complete');assert.equal(row.history.barCount,60);
   assert.equal(row.history.lastBar.sessionDate,'2026-11-16');assert.equal(Object.hasOwn(row.history,'bars'),false);
   assert.equal(row.metrics.returns['1d'].valuePercent,1);assert.equal(row.metrics.volatility20d.valuePercent,0);
  }
  for(const row of data.symbols)assert.equal(row.benchmarkComparison.returns['20d'].excessPercentagePoints,0);
  assert.equal(f.calls.filter(c=>c.url.pathname==='/v2/calendar').length,1);
  assert.equal(f.calls.filter(c=>c.url.pathname==='/v2/stocks/quotes/latest').length,1);
  const pages=f.calls.filter(c=>c.url.pathname==='/v2/stocks/bars');assert.equal(pages.length,Math.ceil((count+1)*75/1000));
  for(const {url} of pages){assert.equal(url.searchParams.get('limit'),'5000');assert.equal(url.searchParams.get('feed'),'iex');assert.equal(url.searchParams.get('adjustment'),'all');
   assert.deepEqual(new Set(url.searchParams.get('symbols').split(',')),new Set([...held,'SPY']));}
  assert.equal(data.news.status,'not_requested');assert.equal(Object.hasOwn(data.window,'expectedSessionDates'),false);
  assert.doesNotMatch(JSON.stringify(data),/fixture-secret|fixture-key/);
 }
});

test('portfolio and public readers use identical compact measurements without widening public input caps',async()=>{
 const f=fixture(['H00','SPY']),portfolio=await f.read(),publicData=await market.readMarketData(env,{symbols:['H00','SPY']},{now:()=>NOW,fetchImpl:f.fetchImpl});
 assert.deepEqual(portfolio,publicData);
 const before=f.calls.length;
 await assert.rejects(market.readMarketData(env,{symbols:symbols(6)},{now:()=>NOW,fetchImpl:f.fetchImpl}),e=>e.status===400);
 assert.equal(f.calls.length,before);
});

test('empty holdings are explicitly empty with no network; malformed or oversized server symbol lists fail before requests',async()=>{
 const f=fixture([]),empty=await f.read();
 assert.equal(empty.status,'empty');assert.deepEqual(empty.symbols,[]);assert.equal(empty.benchmark,null);
 assert.deepEqual(empty.calendar,{status:'not_requested',reason:null});assert.equal(f.calls.length,0);
 for(const input of [{symbols:symbols(51)},{symbols:['H00','H00']},{symbols:['h00']},{symbols:['H00/SECRET']},{symbols:'H00'},
  {symbols:['H00'],includeNews:true},{symbols:['H00'],includeBars:true},{symbols:['H00'],origin:'https://attacker.invalid'}]){
  await assert.rejects(f.read(input),e=>e.status===400);assert.equal(f.calls.length,0);
 }
});

test('stale or missing quotes and missing sessions stay per-symbol gaps without shifting comparison dates',async()=>{
 const f=fixture(),gap=days.at(-11);
 f.state.quotes.H00.t=new Date(NOW-1800001).toISOString();delete f.state.quotes.H01;
 f.state.bars.H02=f.state.bars.H02.filter(row=>!row.t.startsWith(gap));delete f.state.bars.H03;
 f.state.bars.H04.push(bar('2026-11-17',99));
 const data=await f.read(),by=new Map(data.symbols.map(row=>[row.symbol,row]));
 assert.equal(by.get('H00').quote.reason,'STALE_QUOTE');assert.equal(by.get('H00').quote.isFresh,false);
 assert.equal(by.get('H01').quote.reason,'NO_QUOTE');assert.equal(by.get('H01').quote.midpoint,null);
 assert.deepEqual(by.get('H02').history.missingDates,[gap]);assert.equal(by.get('H02').metrics.returns['20d'].valuePercent,null);
 assert.equal(by.get('H02').benchmarkComparison.returns['20d'].excessPercentagePoints,null);
 assert.equal(by.get('H03').history.reason,'NO_BARS');assert.equal(by.get('H03').history.lastBar,null);
 assert.equal(by.get('H04').history.lastBar.sessionDate,'2026-11-16');
 assert.equal(by.get('H28').history.status,'complete');assert.equal(data.benchmark.history.status,'complete');
});

test('portfolio history rejects foreign scope, malformed bars, duplicate sessions and incomplete pagination',async()=>{
 for(const kind of ['foreign','malformed','duplicate','repeated-token','page-cap','late-failure']){
  const f=fixture();let pages=0;
  f.state.override=url=>{
   if(url.pathname!=='/v2/stocks/bars')return;pages++;
   if(kind==='foreign')return json({bars:{PRIVATE_UNREQUESTED:[bar(days[0],0)]},next_page_token:null});
   if(kind==='malformed')return json({bars:{H00:[{...bar(days[0],0),c:'PRIVATE_VALUE'}]},next_page_token:null});
   if(kind==='duplicate')return json({bars:{H00:[bar(days[0],0),bar(days[0],0)]},next_page_token:null});
   if(kind==='late-failure'&&pages===2)return json({message:'PRIVATE_PROVIDER'},503);
   return json({bars:pages===1?{H00:f.state.bars.H00}:{},next_page_token:kind==='repeated-token'?'same':String(pages)});
  };
  const data=await f.read();assert.ok(pages<=6);
  for(const row of [...data.symbols,data.benchmark]){assert.equal(row.history.status,'unavailable');assert.equal(row.history.barCount,0);assert.equal(row.metrics.returns['1d'].valuePercent,null);}
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_UNREQUESTED|PRIVATE_VALUE|PRIVATE_PROVIDER/);
  if(kind==='page-cap')assert.equal(pages,6);
 }
});

test('portfolio bar budget is cumulative across symbols and pages, capped at 5000',async()=>{
 const f=fixture(symbols(50),1000),dates=Array.from({length:100},(_,i)=>new Date(Date.parse('2026-08-09T12:00:00Z')+i*86400000).toISOString().slice(0,10));
 f.state.bars=Object.fromEntries([...symbols(50),'SPY'].map(symbol=>[symbol,dates.map(bar)]));
 const data=await f.read();assert.equal(f.calls.filter(c=>c.url.pathname==='/v2/stocks/bars').length,6);
 for(const row of [...data.symbols,data.benchmark]){assert.equal(row.history.reason,'INVALID_RESPONSE');assert.equal(row.history.barCount,0);}
});

test('portfolio transport bounds response bytes and deadlines, rejects redirects and never forwards credentials',async()=>{
 for(const [response,reason] of [[new Response(null,{status:307,headers:{Location:'https://attacker.invalid/secret'}}),'REDIRECT_BLOCKED'],
  [new Response('x'.repeat(1_000_001)),'INVALID_RESPONSE'],[json({message:'PRIVATE_RATE_LIMIT'},429),'RATE_LIMITED']]){
  const f=fixture();f.state.override=url=>url.pathname==='/v2/stocks/quotes/latest'?response:null;
  const data=await f.read();assert.equal(data.symbols[0].quote.reason,reason);
  assert.ok(f.calls.every(call=>['https://api.alpaca.markets','https://data.alpaca.markets'].includes(call.url.origin)));
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_RATE_LIMIT|attacker|fixture-secret/);
 }
 const hung=fixture();hung.state.override=url=>url.pathname==='/v2/stocks/quotes/latest'?new Promise(()=>{}):null;
 assert.equal((await hung.read(undefined,{timeoutMs:10})).symbols[0].quote.reason,'TIMEOUT');
 const delayed=fixture();let pages=0;
 delayed.state.override=async url=>{if(url.pathname!=='/v2/stocks/bars')return;pages++;await new Promise(resolve=>setTimeout(resolve,30));return json({bars:{},next_page_token:String(pages)});};
 const started=performance.now(),data=await delayed.read(undefined,{timeoutMs:40});
 assert.equal(data.symbols[0].history.reason,'TIMEOUT');assert.ok(pages<=3,'an 80ms total deadline must stop further pagination');
 assert.ok(performance.now()-started<400);
});

test('portfolio calendar responses also obey the one-megabyte ceiling',async()=>{
 const f=fixture();f.state.override=url=>url.pathname==='/v2/calendar'?json(days.map((date,index)=>({date,open:'09:30',close:'16:00',...(index===0?{providerPadding:'x'.repeat(1_000_001)}:{})}))):null;
 const data=await f.read();assert.equal(data.calendar.status,'unavailable');
 assert.equal(data.symbols[0].metrics.returns['1d'].valuePercent,null);
 assert.doesNotMatch(JSON.stringify(data),/providerPadding/);
});
