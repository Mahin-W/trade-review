import { createAlpacaClient } from './alpaca.mjs';
import { ReviewError } from './errors.mjs';
import { QUOTE_MAX_AGE_MS } from './freshness.mjs';

// Official contracts checked 2026-11-17:
// https://docs.alpaca.markets/us/reference/stockbars
// https://docs.alpaca.markets/us/reference/stocklatestquotes-1
// https://docs.alpaca.markets/us/docs/market-data-faq
// https://docs.alpaca.markets/us/reference/news-3
// Daily bars aggregate New York calendar days, including extended-hours volume.
// Excluding today's entire date avoids presenting a still-updating bar as final.
const ORIGIN='https://data.alpaca.markets';
const DAY=86400000,MAX_BYTES=1_000_000,MAX_PAGES=3,MAX_BARS=1000;
const SYMBOL=/^[A-Z][A-Z0-9.-]{0,14}$/;
const ERROR_CODES=new Set(['ACCESS_DENIED','RATE_LIMITED','PROVIDER_UNAVAILABLE','REDIRECT_BLOCKED','TIMEOUT','TRANSPORT_ERROR','INVALID_RESPONSE','PAGINATION_LIMIT']);
const own=(value,key)=>Object.hasOwn(value,key);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value);
const price=value=>typeof value==='number'&&Number.isFinite(value)&&value>0&&value<=1e12;
const instant=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
const round=value=>Number.isFinite(value)?Number(value.toFixed(8)):null;
const dateFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function eastern(at){return Object.fromEntries(dateFormatter.formatToParts(at).filter(part=>part.type!=='literal').map(part=>[part.type,part.value]));}
function dateInNewYork(at){const p=eastern(at);return `${p.year}-${p.month}-${p.day}`;}
function dateAdd(date,days){return new Date(Date.parse(date+'T12:00:00Z')+days*DAY).toISOString().slice(0,10);}
function midnightInNewYork(date){
 const target=Date.parse(date+'T00:00:00Z');let value=target+5*3600000;
 for(let i=0;i<2;i++){const p=eastern(value);value+=target-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);}
 return value;
}
function clock(now){const value=now();if(!Number.isSafeInteger(value)||value<120*DAY||value>Date.parse('9998-12-31T00:00:00Z'))throw new ReviewError(503,'The market-data clock is unavailable.');return value;}
class DataError extends Error{constructor(code){super('Market data could not be verified.');this.code=code;}}
const fail=code=>{throw new DataError(code);};
const check=condition=>{if(!condition)fail('INVALID_RESPONSE');};
function validateInput(input){
 if(!object(input)||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(key=>!['symbols','includeNews','includeBars'].includes(key))||
  !Array.isArray(input.symbols)||input.symbols.length<1||input.symbols.length>5||new Set(input.symbols).size!==input.symbols.length||
  input.symbols.some(symbol=>typeof symbol!=='string'||!SYMBOL.test(symbol))||
  ['includeNews','includeBars'].some(key=>own(input,key)&&typeof input[key]!=='boolean'))throw new ReviewError(400,'Request one to five unique uppercase stock symbols and optional includeNews/includeBars booleans.');
 return {symbols:[...input.symbols],includeNews:input.includeNews===true,includeBars:input.includeBars===true};
}
function validatePortfolioInput(input){
 if(!object(input)||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(key=>key!=='symbols')||
  !Array.isArray(input.symbols)||input.symbols.length>50||new Set(input.symbols).size!==input.symbols.length||
  input.symbols.some(symbol=>typeof symbol!=='string'||!SYMBOL.test(symbol)))throw new ReviewError(400,'Supply at most fifty unique uppercase portfolio symbols.');
 return {symbols:[...input.symbols],includeNews:false,includeBars:false};
}
async function boundedJSON(response,signal,maxBytes=MAX_BYTES){
 const advertised=Number(response.headers.get('content-length'));
 check(!(Number.isFinite(advertised)&&advertised>maxBytes)&&response.body);
 const reader=response.body.getReader(),chunks=[];let size=0;
 const cancel=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',cancel,{once:true});
 try{
  for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>maxBytes){cancel();fail('INVALID_RESPONSE');}chunks.push(part.value);}
  const all=new Uint8Array(size);let offset=0;for(const chunk of chunks){all.set(chunk,offset);offset+=chunk.byteLength;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(all));}catch{fail('INVALID_RESPONSE');}
 }finally{signal.removeEventListener('abort',cancel);reader.releaseLock();}
}
function requestTimeout(timeoutMs,deadlineAt){
 const remaining=deadlineAt===Infinity?timeoutMs:Math.floor(deadlineAt-performance.now());
 if(remaining<1)fail('TIMEOUT');return Math.min(timeoutMs,remaining);
}
function transport(env,fetchImpl,timeoutMs,deadlineAt=Infinity,maxBytes=MAX_BYTES){
 return async(path,params)=>{
  const remaining=requestTimeout(timeoutMs,deadlineAt);
  const url=new URL(path,ORIGIN);url.search=new URLSearchParams(params).toString();
  const controller=new AbortController();let timer;
  const deadline=new Promise((_resolve,reject)=>{timer=setTimeout(()=>{reject(new DataError('TIMEOUT'));controller.abort();},remaining);});
  const operation=(async()=>{
   let response;
   try{response=await fetchImpl(url.href,{method:'GET',redirect:'manual',signal:controller.signal,
    headers:{'APCA-API-KEY-ID':env.ALPACA_READ_KEY,'APCA-API-SECRET-KEY':env.ALPACA_READ_SECRET,Accept:'application/json'}});}
   catch{fail('TRANSPORT_ERROR');}
   if(response.status>=300&&response.status<400)fail('REDIRECT_BLOCKED');
   if(!response.ok)fail([401,403].includes(response.status)?'ACCESS_DENIED':response.status===429?'RATE_LIMITED':'PROVIDER_UNAVAILABLE');
   return boundedJSON(response,controller.signal,maxBytes);
  })();
  try{return await Promise.race([operation,deadline]);}finally{clearTimeout(timer);controller.abort();}
 };
}
/** Read-only Alpaca data transport for server jobs (no behaviour change to existing readers). */
// A 10000-bar daily page for the pair watchlist is ~1.03 MB, over the default 1 MB cap, so bulk callers may raise the
// per-response cap (never above 4 MB; a worker holds one page at a time).
export function createReadTransport(env,{fetchImpl=globalThis.fetch,timeoutMs=4000,maxBytes=MAX_BYTES}={}){
 if(env?.ALPACA_READ_MODE!=='live'||!text(env.ALPACA_READ_KEY,512)||!text(env.ALPACA_READ_SECRET,512))throw new ReviewError(503,'Market data is not configured.');
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>4_000_000)throw new ReviewError(503,'Market data is not configured.');
 return transport(env,fetchImpl,timeoutMs,Infinity,maxBytes);
}
async function capture(operation){try{return{value:await operation(),reason:null};}catch(error){return{value:null,reason:error instanceof DataError&&ERROR_CODES.has(error.code)?error.code:'PROVIDER_UNAVAILABLE'};}}
function token(value){check(value===null||(text(value,4096)&&value.trim()===value));return value;}
function normalizeBar(raw,startDate,today){
 check(object(raw)&&instant(raw.t));const at=Date.parse(raw.t),p=eastern(at),date=dateInNewYork(at);
 check(p.hour==='00'&&p.minute==='00'&&p.second==='00'&&new Date(at).getUTCMilliseconds()===0);
 if(date>=today)return null;
 check(date>=startDate&&[raw.o,raw.h,raw.l,raw.c].every(price)&&raw.h>=Math.max(raw.o,raw.c,raw.l)&&raw.l<=Math.min(raw.o,raw.c)&&
  typeof raw.v==='number'&&Number.isFinite(raw.v)&&raw.v>=0&&raw.v<=Number.MAX_SAFE_INTEGER);
 return {sessionDate:date,timestamp:raw.t,open:raw.o,high:raw.h,low:raw.l,close:raw.c,volume:raw.v};
}
async function historical(request,symbols,startDate,today,{maxPages=MAX_PAGES,maxBars=MAX_BARS,pageLimit=1000}={}){
 const rows=new Map(symbols.map(symbol=>[symbol,new Map()])),seenTokens=new Set();let cursor=null,count=0;
 for(let page=0;page<maxPages;page++){
  const params={symbols:symbols.join(','),timeframe:'1Day',start:new Date(midnightInNewYork(startDate)).toISOString(),
   end:new Date(midnightInNewYork(today)-1).toISOString(),feed:'iex',adjustment:'all',asof:today,sort:'asc',limit:String(pageLimit),currency:'USD',...(cursor?{page_token:cursor}:{})};
  const data=await request('/v2/stocks/bars',params);
  check(object(data)&&own(data,'bars')&&(data.bars===null||object(data.bars))&&own(data,'next_page_token'));
  for(const [symbol,bars] of Object.entries(data.bars??{})){
   check(rows.has(symbol)&&Array.isArray(bars)&&bars.length<=maxBars);count+=bars.length;check(count<=maxBars);
   for(const raw of bars){const bar=normalizeBar(raw,startDate,today);if(!bar)continue;check(!rows.get(symbol).has(bar.sessionDate));rows.get(symbol).set(bar.sessionDate,bar);}
  }
  cursor=token(data.next_page_token);if(cursor===null)return rows;
  if(seenTokens.has(cursor)||page===maxPages-1)fail('PAGINATION_LIMIT');seenTokens.add(cursor);
 }
 fail('PAGINATION_LIMIT');
}
function quoteFor(raw,reason,retrievedAt){
 const missing=code=>({status:'unavailable',reason:code,bid:null,ask:null,midpoint:null,timestamp:null,retrievedAt,ageSeconds:null,isFresh:false,freshness:'unavailable',maxAgeSeconds:QUOTE_MAX_AGE_MS/1000});
 if(reason)return missing(reason);if(raw===undefined||raw===null)return missing('NO_QUOTE');
 if(!object(raw)||!instant(raw.t)||!price(raw.bp)||!price(raw.ap)||raw.ap<raw.bp)return missing('INVALID_QUOTE');
 const age=Date.parse(retrievedAt)-Date.parse(raw.t);if(age< -2000)return missing('FUTURE_TIMESTAMP');
 const isFresh=age<=QUOTE_MAX_AGE_MS;
 return {status:'available',reason:isFresh?null:'STALE_QUOTE',bid:raw.bp,ask:raw.ap,midpoint:round((raw.bp+raw.ap)/2),timestamp:raw.t,
  retrievedAt,ageSeconds:Math.max(0,Math.floor(age/1000)),isFresh,freshness:isFresh?'fresh':'stale',maxAgeSeconds:QUOTE_MAX_AGE_MS/1000};
}
function historyFor(symbol,bars,calendar,dates){
 let values=bars.value?[...bars.value.get(symbol).values()].sort((a,b)=>a.sessionDate.localeCompare(b.sessionDate)):[];
 if(dates.length){const expected=new Set(dates);values=values.filter(bar=>expected.has(bar.sessionDate));}else values=values.slice(-60);
 const available=new Set(values.map(bar=>bar.sessionDate)),missingDates=dates.filter(date=>!available.has(date));
 const reason=bars.reason||(!calendar.value?'CALENDAR_UNAVAILABLE':!values.length?'NO_BARS':missingDates.length?'MISSING_SESSIONS':dates.length<60?'INSUFFICIENT_SESSIONS':null);
 return {status:!values.length?'unavailable':reason?'partial':'complete',reason,feed:'iex',adjustment:'all',currentDayExcluded:true,
  asOfDate:values.at(-1)?.sessionDate??null,expectedThroughDate:dates.at(-1)??null,missingDates,bars:values};
}
function metricsFor(history,dates,sourceReason){
 const rows=new Map(history.bars.map(bar=>[bar.sessionDate,bar]));
 function window(sessions){
  const selected=dates.slice(-(sessions+1));
  const reason=sourceReason||(selected.length!==sessions+1?'INSUFFICIENT_HISTORY':selected.some(date=>!rows.has(date))?'MISSING_SESSIONS':null);
  return {dates:selected,reason,startDate:selected[0]??null,endDate:selected.at(-1)??null};
 }
 const returns={};
 for(const sessions of [1,5,20]){
  const range=window(sessions);let valuePercent=null,reason=range.reason;
  if(!reason){valuePercent=round((rows.get(range.endDate).close/rows.get(range.startDate).close-1)*100);if(valuePercent===null)reason='INVALID_CALCULATION';}
  returns[`${sessions}d`]={sessions,valuePercent,startDate:range.startDate,endDate:range.endDate,reason};
 }
 const range=window(20);let valuePercent=null,reason=range.reason;
 if(!reason){
  const logs=range.dates.slice(1).map((date,i)=>Math.log(rows.get(date).close/rows.get(range.dates[i]).close));
  const mean=logs.reduce((sum,value)=>sum+value,0)/20;
  valuePercent=round(Math.sqrt(logs.reduce((sum,value)=>sum+(value-mean)**2,0)/19)*Math.sqrt(252)*100);
  if(valuePercent===null)reason='INVALID_CALCULATION';
 }
 return {returns,volatility20d:{sessions:20,valuePercent,startDate:range.startDate,endDate:range.endDate,reason}};
}
function compare(metrics,benchmark){
 const returns={};
 for(const key of ['1d','5d','20d']){
  const a=metrics.returns[key],b=benchmark.returns[key];
  const reason=a.reason||b.reason||(a.startDate!==b.startDate||a.endDate!==b.endDate?'UNALIGNED_PERIOD':null);
  returns[key]={startDate:a.startDate,endDate:a.endDate,symbolReturnPercent:a.valuePercent,benchmarkReturnPercent:b.valuePercent,
   excessPercentagePoints:reason?null:round(a.valuePercent-b.valuePercent),reason};
 }
 return {symbol:'SPY',returns};
}
function publicURL(value){
 if(!text(value,2048))return null;
 try{const url=new URL(value),host=url.hostname.toLowerCase();return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&host.includes('.')&&!host.endsWith('.')&&
  !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)&&!host.includes(':')&&!/(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(host)?url.href:null;}catch{return null;}
}
function newsFor(result,requested,symbols,retrievedAt,asOf){
 const base={requested,status:requested?'unavailable':'not_requested',reason:requested?result.reason:null,retrievedAt,queryThrough:asOf,
  possibleDelayMinutes:15,coverage:'Up to 10 provider news headlines. The latest 15 minutes are excluded; publication or provider delays may be longer. Not exhaustive or real-time.',moreAvailable:false,articles:[]};
 if(!requested||result.reason)return base;
 const value=result.value;
 try{
  check(object(value)&&Array.isArray(value.news)&&value.news.length<=10&&own(value,'next_page_token'));
  const moreAvailable=token(value.next_page_token)!==null,articles=[];
  for(const item of value.news){
   check(object(item)&&text(item.headline,1000)&&text(item.source,100)&&instant(item.created_at)&&instant(item.updated_at)&&
    Date.parse(item.created_at)<=Date.parse(asOf)&&Date.parse(item.created_at)<=Date.parse(item.updated_at)&&Date.parse(item.updated_at)<=Date.parse(retrievedAt)+2000&&
    publicURL(item.url)&&Array.isArray(item.symbols)&&item.symbols.length<=100&&item.symbols.every(symbol=>typeof symbol==='string'&&SYMBOL.test(symbol)));
   const relevant=item.symbols.filter(symbol=>symbols.includes(symbol));if(!relevant.length)continue;
   articles.push({headline:item.headline,url:publicURL(item.url),source:item.source,publishedAt:item.created_at,updatedAt:item.updated_at,retrievedAt,symbols:[...new Set(relevant)]});
  }
  return {...base,status:'available',reason:articles.length?null:'NO_NEWS',moreAvailable,articles};
 }catch{return {...base,reason:'INVALID_RESPONSE'};}
}

// Today's partial session, so an hourly run can see what the stock is doing
// NOW rather than only how yesterday closed. One snapshots request covers every
// symbol. Before the open the provider's daily bar is still yesterday's, which
// is reported as SESSION_NOT_STARTED, never passed off as today.
const four=value=>Number.isFinite(value)?Number(value.toFixed(4)):null;
const positive=value=>typeof value==='number'&&Number.isFinite(value)&&value>0;
function emptyToday(reason){return {status:'unavailable',reason,sessionDate:null,asOf:null,open:null,high:null,low:null,last:null,vwap:null,iexVolume:null,previousClose:null,changePercent:null,fromOpenPercent:null,rangePositionPercent:null,excessVsSPYPercentagePoints:null};}
function todayFor(raw,reason,today,retrievedAt){
 if(reason)return emptyToday(reason);
 if(!object(raw))return emptyToday('NO_SESSION_DATA');
 const d=raw.dailyBar,p=raw.prevDailyBar,m=raw.minuteBar;
 if(!object(d)||!instant(d.t))return emptyToday('NO_SESSION_DATA');
 if(dateInNewYork(Date.parse(d.t))!==today)return emptyToday('SESSION_NOT_STARTED');
 if(![d.o,d.h,d.l,d.c].every(positive)||d.h<d.l||d.o<d.l||d.o>d.h||d.c<d.l||d.c>d.h||typeof d.v!=='number'||!Number.isFinite(d.v)||d.v<0)return emptyToday('INVALID_RESPONSE');
 const previousClose=object(p)&&instant(p.t)&&dateInNewYork(Date.parse(p.t))<today&&positive(p.c)?p.c:null;
 const asOf=object(m)&&instant(m.t)&&dateInNewYork(Date.parse(m.t))===today&&Date.parse(m.t)<=Date.parse(retrievedAt)+2000?new Date(Date.parse(m.t)).toISOString():null;
 return {status:'available',reason:null,sessionDate:today,asOf,open:d.o,high:d.h,low:d.l,last:d.c,vwap:positive(d.vw)&&d.vw>=d.l&&d.vw<=d.h?d.vw:null,iexVolume:d.v,previousClose,
  changePercent:previousClose?four((d.c/previousClose-1)*100):null,fromOpenPercent:four((d.c/d.o-1)*100),rangePositionPercent:d.h>d.l?four((d.c-d.l)/(d.h-d.l)*100):null,excessVsSPYPercentagePoints:null};
}

/** Read-only bounded observations. No cache, strategy, account read or order path. */
export async function readMarketData(env,input,options={}){
 return readDataset(env,validateInput(input),options);
}
/** Owner on-demand headlines only: one fixed-origin GET, no account or bars. */
export async function readMarketNews(env,input,{now=Date.now,fetchImpl=globalThis.fetch,timeoutMs=4000}={}){
 if(!object(input)||Object.keys(input).some(key=>key!=='symbol')||typeof input.symbol!=='string'||!SYMBOL.test(input.symbol))throw new ReviewError(400,'Request one uppercase stock symbol.');
 if(typeof now!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>4000||
  env?.ALPACA_READ_MODE!=='live'||!text(env.ALPACA_READ_KEY,512)||!text(env.ALPACA_READ_SECRET,512))throw new ReviewError(503,'Market news is unavailable.');
 const started=clock(now),through=new Date(started-15*60000).toISOString(),request=transport(env,fetchImpl,timeoutMs);
 const result=await capture(()=>request('/v1beta1/news',{symbols:input.symbol,start:new Date(started-7*DAY).toISOString(),end:through,sort:'desc',limit:'10',include_content:'false'}));
 return newsFor(result,true,[input.symbol],new Date(clock(now)).toISOString(),through);
}
/** Private research observations for server-derived holdings, never order evidence.
 * One shared quote/calendar request and at most six bar pages; no news or raw rows. */
export async function readPortfolioMarketData(env,input,options={}){
 return readDataset(env,validatePortfolioInput(input),options,{maxPages:6,maxBars:5000,pageLimit:5000});
}
async function readDataset(env,{symbols,includeNews,includeBars},{now=Date.now,fetchImpl=globalThis.fetch,timeoutMs=4000}={},portfolioLimits){
 if(typeof now!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>4000)throw new ReviewError(503,'Market data is unavailable.');
 if(env?.ALPACA_READ_MODE!=='live'||!text(env.ALPACA_READ_KEY,512)||!text(env.ALPACA_READ_SECRET,512))throw new ReviewError(503,'Market data is not configured.');
 const deadlineAt=portfolioLimits?performance.now()+Math.min(8000,timeoutMs*2):Infinity;
 const started=clock(now),today=dateInNewYork(started),startDate=dateAdd(today,-120),allSymbols=symbols.length?[...new Set([...symbols,'SPY'])]:[];
 const request=transport(env,fetchImpl,timeoutMs,deadlineAt),newsEnd=new Date(started-15*60000).toISOString();
 // The shared broker adapter allows larger bodies for other routes. Keep this
 // private research read at the same one-megabyte ceiling as quotes and bars.
 const calendarFetch=portfolioLimits?async(url,init)=>{
  const response=await fetchImpl(url,init),value=await boundedJSON(response,init.signal);
  return new Response(JSON.stringify(value),{status:response.status,headers:{'Content-Type':'application/json'}});
 }:fetchImpl;
 const [quotes,bars,calendar,news,snapshots]=symbols.length?await Promise.all([
  capture(async()=>{const value=await request('/v2/stocks/quotes/latest',{symbols:allSymbols.join(','),feed:'iex',currency:'USD'});
   check(object(value)&&own(value,'quotes')&&(value.quotes===null||object(value.quotes))&&Object.keys(value.quotes??{}).every(symbol=>allSymbols.includes(symbol)));return value.quotes??{};}),
  capture(()=>historical(request,allSymbols,startDate,today,portfolioLimits)),
  capture(async()=>{const client=createAlpacaClient({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:'live',fetchImpl:calendarFetch,timeoutMs:requestTimeout(timeoutMs,deadlineAt),now});
   const value=await client.getCalendar(startDate,dateAdd(today,-1));check(Array.isArray(value)&&value.length>0);return value;}),
  includeNews?capture(()=>request('/v1beta1/news',{symbols:symbols.join(','),start:new Date(started-7*DAY).toISOString(),end:newsEnd,sort:'desc',limit:'10',include_content:'false'})):Promise.resolve({value:null,reason:null}),
  capture(async()=>{const value=await request('/v2/stocks/snapshots',{symbols:allSymbols.join(','),feed:'iex',currency:'USD'});
   check(object(value)&&Object.keys(value).every(symbol=>allSymbols.includes(symbol)));return value;})
 ]):Array.from({length:5},()=>({value:null,reason:null}));
 const retrievedAt=new Date(clock(now)).toISOString(),dates=(calendar.value??[]).map(session=>session.date).sort().slice(-60);
 const records=new Map(allSymbols.map(symbol=>{
  const history=historyFor(symbol,bars,calendar,dates),metrics=metricsFor(history,dates,bars.reason||(!calendar.value?'CALENDAR_UNAVAILABLE':null));
  // Calculate on the full validated series, then omit raw rows unless requested.
  const {bars:rows,...quality}=history;
  const summary={...quality,barCount:rows.length,lastBar:rows.at(-1)??null,...(includeBars?{bars:rows}:{})};
  return [symbol,{symbol,quote:quoteFor(quotes.value?.[symbol],quotes.reason,retrievedAt),today:todayFor(snapshots.value?.[symbol],snapshots.reason,today,retrievedAt),history:summary,metrics}];
 }));
 const benchmark=records.get('SPY')??null;
 for(const [symbol,record] of records)if(symbol!=='SPY'&&record.today.changePercent!==null&&benchmark?.today.changePercent!==null&&benchmark)record.today.excessVsSPYPercentagePoints=four(record.today.changePercent-benchmark.today.changePercent);
 return {schemaVersion:1,canExecute:false,...(!symbols.length?{status:'empty'}:{}),requestedAt:new Date(started).toISOString(),retrievedAt,
  provider:{name:'Alpaca',feed:'iex',currency:'USD',coverage:'IEX single-exchange observations; prices can differ from consolidated US-market data.',
   volumeCoverage:'IEX-only adjusted share volume, not total US-market volume.',sessionDateTimeZone:'America/New_York'},
  definitions:{quote:'Latest observed IEX bid/ask. Midpoint is (bid + ask) / 2, not a last trade or an executable consolidated price. Fresh means at most 60 seconds old.',
   bars:'Daily OHLCV with split, dividend and spin-off adjustment=all. The current New York date is excluded, including after the regular close; later provider corrections remain possible.',
   returns:'Percent change of adjusted closes over exactly 1, 5 or 20 calendar-confirmed trading sessions. Every intervening daily bar is required; missing sessions are never filled or skipped.',
   volatility20d:'Annualized sample standard deviation of 20 daily log close-to-close returns, using 21 consecutive session closes and sqrt(252), expressed as percent. Historical, not a forecast.',
   today:'Today\u2019s partial regular session from IEX only: open, high, low, last, VWAP and volume of IEX trades so far, change versus the previous close, from the open, position within today\u2019s range (0 = low, 100 = high) and change minus SPY\u2019s. asOf is the start of the latest minute bar. SESSION_NOT_STARTED before the first trade. Not a quote, not consolidated volume, not a forecast.',
   benchmark:'SPY uses the same IEX feed, adjustment and exact start/end sessions; excess is the difference in percentage points, not a trading signal.'},
  window:{startDate,currentDateExcluded:today,expectedThroughDate:dates.at(-1)??null,sessionCount:dates.length,...(includeBars?{expectedSessionDates:dates}:{}),targetSessions:60},
  calendar:{status:!symbols.length?'not_requested':calendar.value?'available':'unavailable',reason:!symbols.length||calendar.value?null:'CALENDAR_UNAVAILABLE'},
  symbols:symbols.map(symbol=>({...records.get(symbol),benchmarkComparison:compare(records.get(symbol).metrics,benchmark.metrics)})),benchmark,
  news:newsFor(news,includeNews,symbols,retrievedAt,newsEnd)};
}
