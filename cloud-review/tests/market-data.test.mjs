import test from 'node:test';
import assert from 'node:assert/strict';
import { readMarketData } from '../src/market-data.mjs';

const NOW=Date.parse('2026-11-17T15:00:00.000Z');
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret',ALPACA_EXPECTED_ACCOUNT_ID:'private-account'};
const days=[];
for(let at=Date.parse('2026-11-16T12:00:00Z');days.length<75;at-=86400000){
 const date=new Date(at).toISOString().slice(0,10),weekday=new Date(at).getUTCDay();
 if(weekday!==0&&weekday!==6&&date!=='2026-09-07')days.unshift(date);
}
const midnight=date=>date+(date>='2026-11-01'?'T05:00:00Z':'T04:00:00Z');
const bar=(date,index,base=100)=>{const close=base*1.01**index;return{t:midnight(date),o:close*.995,h:close*1.005,l:close*.99,c:close,v:1000+index};};
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function fixture(change={}){
 const calls=[],state={calendar:days.map(date=>({date,open:'09:30',close:'16:00'})),
  quotes:{AAPL:{t:new Date(NOW-1000).toISOString(),bp:100,ap:100.02},SPY:{t:new Date(NOW-1000).toISOString(),bp:200,ap:200.02}},
  bars:{AAPL:days.map((date,index)=>bar(date,index)),SPY:days.map((date,index)=>bar(date,index,200))},...change};
 const fetchImpl=async(url,init)=>{
  const parsed=new URL(url);calls.push({url:parsed,init});
  assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');
  assert.equal(init.headers['APCA-API-KEY-ID'],'fixture-key');assert.equal(init.headers['APCA-API-SECRET-KEY'],'fixture-secret');
  if(state.override){const value=await state.override(parsed,init);if(value)return value;}
  if(parsed.origin==='https://api.alpaca.markets'&&parsed.pathname==='/v2/calendar')return json(state.calendar.filter(row=>row.date>=parsed.searchParams.get('start')&&row.date<=parsed.searchParams.get('end')));
  assert.equal(parsed.origin,'https://data.alpaca.markets');
  if(parsed.pathname==='/v2/stocks/quotes/latest')return json({quotes:state.quotes});
  if(parsed.pathname==='/v2/stocks/bars')return json({bars:state.bars,next_page_token:null});
  if(parsed.pathname==='/v1beta1/news')return json({news:[],next_page_token:null});
  assert.fail('Unexpected outbound route');
 };
 return {state,calls,read:(input={symbols:['AAPL']},options={})=>readMarketData(env,input,{now:()=>NOW,fetchImpl,...options})};
}

test('fresh IEX quotes, completed adjusted daily bars and exact-period SPY metrics are returned without private data',async()=>{
 assert.equal(typeof readMarketData,'function','market-data read API must be implemented');
 const f=fixture();f.state.bars.AAPL.push(bar('2026-11-17',99));
 const data=await f.read(),item=data.symbols[0];
 assert.equal(data.canExecute,false);assert.equal(data.provider.feed,'iex');assert.match(data.provider.coverage,/single.exchange/i);
 assert.match(data.provider.volumeCoverage,/IEX.*not.*market/i);
 assert.equal(item.quote.isFresh,true);assert.equal(item.quote.midpoint,100.01);assert.equal(item.quote.ageSeconds,1);
 assert.equal(item.history.barCount,60);assert.equal(item.history.status,'complete');
 assert.equal(item.history.expectedThroughDate,'2026-11-16');assert.equal(item.history.lastBar.sessionDate,'2026-11-16');
 assert.equal(item.history.adjustment,'all');assert.equal(item.metrics.returns['1d'].valuePercent,1);
 assert.equal(item.metrics.returns['5d'].valuePercent,Number(((1.01**5-1)*100).toFixed(8)));
 assert.equal(item.metrics.returns['20d'].valuePercent,Number(((1.01**20-1)*100).toFixed(8)));
 assert.equal(item.metrics.volatility20d.valuePercent,0);
 assert.equal(item.benchmarkComparison.returns['20d'].excessPercentagePoints,0);
 assert.equal(item.benchmarkComparison.returns['20d'].startDate,item.metrics.returns['20d'].startDate);
 assert.match(data.definitions.volatility20d,/sample.*20.*log.*252/i);
 assert.equal(data.news.status,'not_requested');
 assert.doesNotMatch(JSON.stringify(data),/fixture-key|fixture-secret|private-account|accountId/);
 const bars=f.calls.find(call=>call.url.pathname==='/v2/stocks/bars').url;
 assert.equal(bars.searchParams.get('feed'),'iex');assert.equal(bars.searchParams.get('adjustment'),'all');assert.equal(bars.searchParams.get('timeframe'),'1Day');
 assert.equal(f.calls.some(call=>call.init.method!=='GET'),false);
});

test('symbol-first short pages follow the cursor without changing feed, range or adjustment',async()=>{
 const f=fixture();
 f.state.override=url=>url.pathname==='/v2/stocks/bars'?json(url.searchParams.has('page_token')?
  {bars:{SPY:f.state.bars.SPY},next_page_token:null}:{bars:{AAPL:f.state.bars.AAPL},next_page_token:'cursor-2'}):null;
 const data=await f.read();assert.equal(data.symbols[0].history.status,'complete');assert.equal(data.benchmark.history.status,'complete');
 const requests=f.calls.filter(call=>call.url.pathname==='/v2/stocks/bars');assert.equal(requests.length,2);
 assert.equal(requests[1].url.searchParams.get('page_token'),'cursor-2');
 const second=new URL(requests[1].url);second.searchParams.delete('page_token');assert.equal(second.href,requests[0].url.href);
});

test('missing sessions never shift return periods or create a mismatched SPY comparison',async()=>{
 const f=fixture(),gap=days.at(-11);f.state.bars.AAPL=f.state.bars.AAPL.filter(row=>!row.t.startsWith(gap));
 let data=await f.read(),item=data.symbols[0];
 assert.deepEqual(item.history.missingDates,[gap]);assert.equal(item.history.status,'partial');
 assert.equal(item.metrics.returns['1d'].valuePercent,1);assert.notEqual(item.metrics.returns['5d'].valuePercent,null);
 assert.equal(item.metrics.returns['20d'].valuePercent,null);assert.equal(item.metrics.volatility20d.valuePercent,null);
 assert.equal(item.benchmarkComparison.returns['20d'].excessPercentagePoints,null);
 f.state.bars.AAPL=f.state.bars.AAPL.filter(row=>!row.t.startsWith(days.at(-1)));
 data=await f.read();item=data.symbols[0];
 assert.equal(item.history.expectedThroughDate,'2026-11-16');assert.equal(item.history.asOfDate,'2026-11-13');
 assert.equal(item.metrics.returns['1d'].valuePercent,null);assert.equal(item.quote.isFresh,true);
 const benchmark=fixture();benchmark.state.bars.SPY=benchmark.state.bars.SPY.slice(0,-1);
 const comparison=(await benchmark.read()).symbols[0].benchmarkComparison.returns['1d'];
 assert.equal(comparison.symbolReturnPercent,1);assert.equal(comparison.benchmarkReturnPercent,null);assert.equal(comparison.excessPercentagePoints,null);
});

test('20-session volatility uses sample standard deviation of log returns and 252-session annualization',async()=>{
 const f=fixture();let close=100;
 for(let i=f.state.bars.AAPL.length-21;i<f.state.bars.AAPL.length;i++){
  if(i>f.state.bars.AAPL.length-21)close*=Math.exp(i%2?0.01:-0.01);
  Object.assign(f.state.bars.AAPL[i],{o:close,h:close,l:close,c:close});
 }
 const value=(await f.read()).symbols[0].metrics.volatility20d;
 assert.equal(value.valuePercent,Number((Math.sqrt(20*0.01**2/19)*Math.sqrt(252)*100).toFixed(8)));
 assert.equal(value.startDate,days.at(-21));assert.equal(value.endDate,days.at(-1));
});

test('New York dates and DST determine the excluded daily interval, not the UTC date or regular close',async()=>{
 const evening=fixture(),data=await evening.read(undefined,{now:()=>Date.parse('2026-11-17T02:00:00Z')});
 assert.equal(data.window.currentDateExcluded,'2026-11-16');assert.equal(data.window.expectedThroughDate,'2026-11-13');
 assert.equal(data.symbols[0].history.lastBar.sessionDate,'2026-11-13');
 assert.equal(evening.calls.find(call=>call.url.pathname==='/v2/stocks/bars').url.searchParams.get('end'),'2026-11-16T04:59:59.999Z');
 const spring=fixture();await spring.read(undefined,{now:()=>Date.parse('2026-03-09T14:00:00Z')});
 assert.equal(spring.calls.find(call=>call.url.pathname==='/v2/stocks/bars').url.searchParams.get('end'),'2026-03-09T03:59:59.999Z');
});

test('stale, missing, crossed, zero and future quotes stay explicit and are not replaced by historical closes',async()=>{
 for(const [quote,reason] of [
  [{t:new Date(NOW-1800001).toISOString(),bp:99,ap:100},'STALE_QUOTE'],[undefined,'NO_QUOTE'],
  [{t:new Date(NOW).toISOString(),bp:101,ap:100},'INVALID_QUOTE'],[{t:new Date(NOW).toISOString(),bp:0,ap:100},'INVALID_QUOTE'],
  [{t:new Date(NOW+5000).toISOString(),bp:99,ap:100},'FUTURE_TIMESTAMP']]){
  const f=fixture();f.state.quotes.AAPL=quote;const result=(await f.read()).symbols[0];
  assert.equal(result.quote.reason,reason);assert.equal(result.quote.isFresh,false);
  if(reason!=='STALE_QUOTE')assert.equal(result.quote.midpoint,null);else assert.equal(result.quote.midpoint,99.5);
  assert.equal(result.history.status,'complete');
 }
});

test('incomplete pagination and malformed bars never yield partial-series calculations or cached fallback',async()=>{
 for(const kind of ['repeat','limit','later-error','duplicate','foreign','invalid-price','invalid-time']){
  const f=fixture();let pages=0;
  f.state.override=url=>{
   if(url.pathname!=='/v2/stocks/bars')return null;pages++;
   if(kind==='later-error'&&pages===2)return json({error:'PRIVATE_PROVIDER_BODY'},503);
   if(kind==='duplicate')return json({bars:{AAPL:[f.state.bars.AAPL[0],f.state.bars.AAPL[0]]},next_page_token:null});
   if(kind==='foreign')return json({bars:{SECRET_SYMBOL:f.state.bars.AAPL},next_page_token:null});
   if(kind==='invalid-price')return json({bars:{AAPL:[{...f.state.bars.AAPL[0],c:'PRIVATE_PRICE'}]},next_page_token:null});
   if(kind==='invalid-time')return json({bars:{AAPL:[{...f.state.bars.AAPL[0],t:days[0]+'T12:00:00Z'}]},next_page_token:null});
   return json({bars:pages===1?{AAPL:f.state.bars.AAPL}:{},next_page_token:kind==='repeat'?'same-cursor':'page-'+pages});
  };
  const data=await f.read(),item=data.symbols[0];
  assert.equal(item.history.status,'unavailable');assert.equal(item.history.barCount,0);
  assert.equal(item.metrics.returns['1d'].valuePercent,null);assert.equal(item.metrics.volatility20d.valuePercent,null);
  assert.ok(pages<=3);assert.doesNotMatch(JSON.stringify(data),/PRIVATE_PROVIDER_BODY|SECRET_SYMBOL|PRIVATE_PRICE/);
 }
 const f=fixture();assert.equal((await f.read()).symbols[0].history.status,'complete');
 f.state.override=url=>url.pathname==='/v2/stocks/bars'?json({error:'PRIVATE_BODY'},403):null;
 const next=await f.read();assert.equal(next.symbols[0].history.barCount,0);assert.equal(next.symbols[0].history.reason,'ACCESS_DENIED');
 assert.equal(f.calls.filter(call=>call.url.pathname==='/v2/stocks/bars').length,2);
});

test('calendar failure leaves observed bars visible but makes session-based calculations unavailable',async()=>{
 const f=fixture();f.state.override=url=>url.pathname==='/v2/calendar'?json({error:'PRIVATE_CALENDAR'},503):null;
 const data=await f.read();assert.equal(data.calendar.status,'unavailable');assert.equal(data.window.expectedThroughDate,null);
 assert.equal(data.symbols[0].history.barCount,60);assert.equal(data.symbols[0].history.reason,'CALENDAR_UNAVAILABLE');
 assert.equal(data.symbols[0].metrics.returns['1d'].valuePercent,null);assert.doesNotMatch(JSON.stringify(data),/PRIVATE_CALENDAR/);
});

test('fixed GET routes reject redirects, bound timeout and body size, and never expose provider errors',async()=>{
 for(const response of [new Response(null,{status:307,headers:{Location:'https://attacker.invalid/private'}}),json({error:'PRIVATE_REJECTION'},429),new Response('x'.repeat(1_000_001))]){
  const f=fixture();f.state.override=url=>url.pathname==='/v2/stocks/quotes/latest'?response:null;
  const data=await f.read();assert.equal(data.symbols[0].quote.status,'unavailable');
  assert.ok(f.calls.every(call=>['https://api.alpaca.markets','https://data.alpaca.markets'].includes(call.url.origin)));
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_REJECTION|attacker|fixture-secret/);
 }
 const f=fixture();f.state.override=url=>url.pathname==='/v2/stocks/quotes/latest'?new Promise(()=>{}):null;
 const data=await f.read(undefined,{timeoutMs:10});assert.equal(data.symbols[0].quote.reason,'TIMEOUT');
 assert.equal(f.calls.filter(call=>call.url.pathname==='/v2/stocks/quotes/latest').length,1);
});

test('invalid symbols, extra override parameters and missing credentials are rejected before requests',async()=>{
 for(const input of [{symbols:[]},{symbols:['AAPL','AAPL']},{symbols:['aapl']},{symbols:['AAPL/MSFT']},{symbols:['A','B','C','D','E','F']},
  {symbols:['AAPL'],origin:'https://attacker.invalid'},{symbols:['AAPL'],feed:'sip'},{symbols:['AAPL'],includeNews:'yes'},{symbols:['AAPL'],includeBars:'true'}]){
  const f=fixture();await assert.rejects(f.read(input),error=>error.status===400);assert.equal(f.calls.length,0);
 }
 let calls=0;
 await assert.rejects(readMarketData({...env,ALPACA_READ_SECRET:''},{symbols:['AAPL']},{now:()=>NOW,fetchImpl:()=>{calls++;}}),error=>error.status===503);
 assert.equal(calls,0);
});

test('optional news is bounded, timestamped, delayed, sanitized, and does not compromise price data when unavailable',async()=>{
 const f=fixture();f.state.override=url=>url.pathname==='/v1beta1/news'?json({news:[{headline:'A sourced headline',source:'publisher',url:'https://example.com/article',
  created_at:'2026-11-17T13:00:00Z',updated_at:'2026-11-17T13:30:00Z',symbols:['AAPL'],content:'PRIVATE_ARTICLE_BODY',accountId:'PRIVATE_ACCOUNT'}],next_page_token:'more-news'}):null;
 const data=await f.read({symbols:['AAPL'],includeNews:true});
 assert.equal(data.news.status,'available');assert.equal(data.news.possibleDelayMinutes,15);assert.equal(data.news.moreAvailable,true);
 assert.equal(data.news.articles[0].publishedAt,'2026-11-17T13:00:00Z');assert.equal(data.news.articles[0].retrievedAt,new Date(NOW).toISOString());
 assert.doesNotMatch(JSON.stringify(data),/PRIVATE_ARTICLE_BODY|PRIVATE_ACCOUNT/);
 const request=f.calls.find(call=>call.url.pathname==='/v1beta1/news').url;
 assert.equal(request.searchParams.get('end'),'2026-11-17T14:45:00.000Z');assert.equal(request.searchParams.get('limit'),'10');assert.equal(request.searchParams.get('include_content'),'false');
 f.state.override=url=>url.pathname==='/v1beta1/news'?json({error:'PRIVATE_NEWS_BODY'},403):null;
 const denied=await f.read({symbols:['AAPL'],includeNews:true});assert.equal(denied.news.reason,'ACCESS_DENIED');assert.equal(denied.symbols[0].history.status,'complete');
});

test('compact default retains identical metrics and quality while raw history requires explicit includeBars',async()=>{
 const f=fixture(),compact=await f.read(),full=await f.read({symbols:['AAPL'],includeBars:true});
 assert.equal(Object.hasOwn(compact.window,'expectedSessionDates'),false);
 assert.equal(compact.window.sessionCount,60);assert.equal(full.window.expectedSessionDates.length,60);
 for(const [small,raw] of [[compact.symbols[0],full.symbols[0]],[compact.benchmark,full.benchmark]]){
  assert.equal(Object.hasOwn(small.history,'bars'),false);assert.equal(small.history.barCount,60);
  assert.deepEqual(small.history.lastBar,raw.history.bars.at(-1));
  const {bars,...fullSummary}=raw.history;assert.deepEqual(small.history,fullSummary);
  assert.deepEqual(small.metrics,raw.metrics);assert.deepEqual(small.quote,raw.quote);
 }
 assert.deepEqual(compact.symbols[0].benchmarkComparison,full.symbols[0].benchmarkComparison);
 assert.deepEqual(compact.definitions,full.definitions);assert.deepEqual(compact.provider,full.provider);
 assert.ok(JSON.stringify(compact).length<JSON.stringify(full).length/2,'compact fixture should omit the large series, not just relabel it');
 assert.deepEqual(await f.read({symbols:['AAPL'],includeBars:false}),compact);
});

test('compact missing history reports zero count and null lastBar without inventing observations',async()=>{
 const f=fixture();f.state.override=url=>url.pathname==='/v2/stocks/bars'?json({error:'PRIVATE_BODY'},403):null;
 const data=await f.read();
 for(const item of [data.symbols[0],data.benchmark]){
  assert.equal(item.history.barCount,0);assert.equal(item.history.lastBar,null);assert.equal(Object.hasOwn(item.history,'bars'),false);
  assert.equal(item.history.reason,'ACCESS_DENIED');assert.equal(item.metrics.returns['1d'].valuePercent,null);
 }
});
