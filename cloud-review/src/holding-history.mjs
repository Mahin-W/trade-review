import {ReviewError} from './errors.mjs';
import {historyWindow} from './history-window.mjs';
import {HOLDING_FRAMES,INTRADAY_RANGES} from '../public/review-contract.js';
import {displayCalendarQuery,resolveDisplaySession,displaySessionMetadata} from './display-session.mjs';

// https://docs.alpaca.markets/us/reference/stockbars
// Pages are symbol-first and their limit is total bars, not bars per symbol.
// Price charts exclude cash-dividend adjustment; they do not measure P&L.
const DAY=86400000,MINUTE=60000,MAX_BYTES=1_000_000,MAX_PAGES=8,PAGE_SIZE=2000,MAX_POINTS=250;
// Bar timeframes come from the shared contract the browser validates against;
// only the sampling detail each range needs is declared here.
const RANGES=Object.freeze(Object.fromEntries(Object.entries({'1H':{minutes:1},'1D':{minutes:5},'1W':{minutes:30},
 '1M':{months:1},'3M':{months:3},'1Y':{months:12},'5Y':{months:60}}).map(([range,spec])=>[range,{timeframe:HOLDING_FRAMES[range],...spec}])));
// Benchmark overlays. Alpaca serves tradeable ETFs, not raw index values, so
// these are proxies: they track their index closely but not exactly, and that
// is stated in the payload rather than implied away.
const BENCHMARKS=Object.freeze([{symbol:'SPY',name:'S&P 500'},{symbol:'QQQ',name:'Nasdaq 100'},{symbol:'DIA',name:'Dow 30'},{symbol:'IWM',name:'Russell 2000'}]);
const SYMBOL=/^[A-Z][A-Z0-9.-]{0,14}$/,ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v),own=(v,k)=>Object.hasOwn(v,k);
const text=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n&&!/[\u0000-\u001f\u007f]/.test(v);
const stamp=v=>typeof v==='string'&&ISO.test(v)&&Number.isFinite(Date.parse(v));
const iso=at=>new Date(at).toISOString(),validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&iso(Date.parse(v+'T00:00:00Z')).slice(0,10)===v;
const safeNumber=v=>Number.isFinite(v)&&Math.abs(v)<=1e12?Number(v.toFixed(8)):null;
const fail=(status,message)=>{throw new ReviewError(status,message);};
class HistoryError extends Error{constructor(code){super('Price history could not be verified.');this.code=code;}}
const invalid=()=>{throw new HistoryError('INVALID_RESPONSE');};
const check=condition=>{if(!condition)invalid();};
const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const eastern=at=>Object.fromEntries(formatter.formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
export const dateOf=at=>{const p=eastern(at);return`${p.year}-${p.month}-${p.day}`;};
export const addDays=(date,days)=>iso(Date.parse(date+'T12:00:00Z')+days*DAY).slice(0,10);
function addMonths(date,months){
 const [year,month,day]=date.split('-').map(Number),target=new Date(Date.UTC(year,month-1+months,1));
 const last=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate();
 return `${target.getUTCFullYear()}-${String(target.getUTCMonth()+1).padStart(2,'0')}-${String(Math.min(day,last)).padStart(2,'0')}`;
}
export function localTime(date,time='00:00'){
 const target=Date.parse(`${date}T${time}:00Z`);let at=target+5*3600000;
 for(let i=0;i<2;i++){const p=eastern(at);at+=target-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);}return at;
}
async function boundedJSON(response,signal){
 check(Number(response.headers.get('content-length'))<=MAX_BYTES&&response.body);
 const reader=response.body.getReader(),chunks=[];let size=0;
 const cancel=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',cancel,{once:true});
 try{
  for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_BYTES){cancel();invalid();}chunks.push(part.value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{invalid();}
 }finally{signal.removeEventListener('abort',cancel);reader.releaseLock();}
}
export function transport(env,fetchImpl,timeoutMs,deadline){
 const routes=new Set(['https://api.alpaca.markets/v2/account','https://api.alpaca.markets/v2/positions','https://api.alpaca.markets/v2/calendar','https://data.alpaca.markets/v2/stocks/bars','https://api.alpaca.markets/v2/account/activities/FILL']);
 return async(base,params={})=>{
  check(routes.has(base));const remaining=Math.min(timeoutMs,Math.floor(deadline-performance.now()));if(remaining<1)throw new HistoryError('TIMEOUT');
  const url=new URL(base);url.search=new URLSearchParams(params).toString();const controller=new AbortController();let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{reject(new HistoryError('TIMEOUT'));controller.abort();},remaining);});
  const operation=(async()=>{
   let response;try{response=await fetchImpl(url.href,{method:'GET',redirect:'manual',signal:controller.signal,headers:{'APCA-API-KEY-ID':env.ALPACA_READ_KEY,'APCA-API-SECRET-KEY':env.ALPACA_READ_SECRET,Accept:'application/json'}});}catch{throw new HistoryError('TRANSPORT_ERROR');}
   if(response.status>=300&&response.status<400)throw new HistoryError('REDIRECT_BLOCKED');
   if(!response.ok)throw new HistoryError([401,403].includes(response.status)?'ACCESS_DENIED':response.status===429?'RATE_LIMITED':'PROVIDER_UNAVAILABLE');
   return boundedJSON(response,controller.signal);
  })();
  try{return await Promise.race([operation,timeout]);}finally{clearTimeout(timer);controller.abort();}
 };
}
function heldSymbols(account,positions,expected){
 check(object(account)&&account.id===expected&&Array.isArray(positions)&&positions.length<=50);
 const symbols=[];
 for(const p of positions){check(object(p)&&typeof p.symbol==='string'&&SYMBOL.test(p.symbol)&&typeof p.qty==='string'&&/^-?(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(p.qty)&&Number.isFinite(Number(p.qty))&&Math.abs(Number(p.qty))<=1e12);if(Number(p.qty)!==0)symbols.push(p.symbol);}
 check(new Set(positions.map(p=>p.symbol)).size===positions.length);return symbols;
}
function calendarRows(value,start,end,limit=31){
 check(Array.isArray(value)&&value.length<=limit);const seen=new Set(),rows=[];
 for(const row of value){check(object(row)&&validDate(row.date)&&row.date>=start&&row.date<=end&&!seen.has(row.date)&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row.open??'')&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row.close??'')&&row.open<row.close);seen.add(row.date);rows.push({date:row.date,open:localTime(row.date,row.open),close:localTime(row.date,row.close)});}
 return rows.sort((a,b)=>a.open-b.open);
}
function emptyWindow(spec){return {start:null,end:null,timeframe:spec.timeframe,regularSessionOnly:Boolean(spec.minutes),sessionDate:null,baseline:'first_observed_bar_close',timestampMeaning:'bar_start',incompleteBars:'excluded'};}
async function windowFor(request,range,spec,at){
 const query=displayCalendarQuery(at),raw=await request('https://api.alpaca.markets/v2/calendar',query);
 const session=resolveDisplaySession(raw,at),trailing=historyWindow(range,session.cutoffMs,session.sessionOpenMs);
 const window={...emptyWindow(spec),start:trailing.start,end:trailing.end},displaySession=displaySessionMetadata(session);
 if(!spec.minutes)return {window,sessions:[],displaySession};
 const begin=Date.parse(window.start),end=Date.parse(window.end);
 const rows=calendarRows(raw,query.start,query.end).filter(row=>row.open<end&&row.close>begin);
 return {window:{...window,sessionDate:rows.at(-1)?.date??null},sessions:rows,displaySession};
}
function ohlcFor(raw){
 // A close-only record remains a real line observation. Never fabricate candle
 // bodies/ranges or silently replace missing volume with zero.
 const prices=[raw.o,raw.h,raw.l,raw.c];
 if(!prices.every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=1e12)||raw.l>raw.h||raw.o<raw.l||raw.o>raw.h||raw.c<raw.l||raw.c>raw.h)return null;
 const volume=raw.v===undefined||raw.v===null?null:raw.v;
 if(volume!==null&&(typeof volume!=='number'||!Number.isFinite(volume)||volume<0||volume>1e12))return null;
 return {open:raw.o,high:raw.h,low:raw.l,close:raw.c,volume};
}
function pointFor(raw,spec,window,sessions){
 check(object(raw)&&stamp(raw.t)&&typeof raw.c==='number'&&Number.isFinite(raw.c)&&raw.c>0&&raw.c<=1e12);
 const at=Date.parse(raw.t),start=Date.parse(window.start),end=Date.parse(window.end);check(at>=start&&at<end);
 if(spec.minutes){
  const session=sessions.get(dateOf(at));if(!session||at<session.open||at>=session.close)return null;
  const step=spec.minutes*MINUTE;check((at-session.open)%step===0);
  if(at+step>session.close||at+step>end)return null;
 }else{
  const p=eastern(at),date=dateOf(at);check(p.hour==='00'&&p.minute==='00'&&p.second==='00'&&new Date(at).getUTCMilliseconds()===0);
  let periodEnd;
  if(spec.timeframe==='1Day')periodEnd=localTime(addDays(date,1));
  else if(spec.timeframe==='1Week'){check(new Date(date+'T12:00:00Z').getUTCDay()===1);periodEnd=localTime(addDays(date,7));}
  else{check(p.day==='01');periodEnd=localTime(addMonths(date,1));}
  if(periodEnd>end)return null;
 }
 return {timestamp:iso(at),price:raw.c,ohlc:ohlcFor(raw)};
}
async function series(request,symbols,spec,window,calendar,at){
 let rows=new Map(symbols.map(symbol=>[symbol,new Map()])),cursor=null,count=0,paginationComplete=false,reason=null;
 const tokens=new Set(),seen=new Map(symbols.map(symbol=>[symbol,new Set()])),truncated=new Set(),sessions=new Map(calendar.map(row=>[row.date,row]));
 try{
  for(let page=0;page<MAX_PAGES;page++){
   const data=await request('https://data.alpaca.markets/v2/stocks/bars',{symbols:symbols.join(','),timeframe:spec.timeframe,start:window.start,end:iso(Date.parse(window.end)-1),
    feed:'iex',adjustment:'split,spin-off',asof:dateOf(at),sort:'asc',limit:String(PAGE_SIZE),currency:'USD',...(cursor?{page_token:cursor}:{})});
   check(object(data)&&own(data,'bars')&&(data.bars===null||object(data.bars))&&own(data,'next_page_token'));
   let pageCount=0;
   for(const [symbol,bars] of Object.entries(data.bars??{})){
    check(rows.has(symbol)&&Array.isArray(bars));pageCount+=bars.length;count+=bars.length;check(pageCount<=PAGE_SIZE&&count<=PAGE_SIZE*MAX_PAGES);
    for(const raw of bars){
     check(object(raw)&&stamp(raw.t));const timestamp=Date.parse(raw.t);check(!seen.get(symbol).has(timestamp));seen.get(symbol).add(timestamp);
     const point=pointFor(raw,spec,window,sessions);if(!point)continue;
     if(rows.get(symbol).size>=MAX_POINTS){truncated.add(symbol);continue;}rows.get(symbol).set(timestamp,point);
    }
   }
   cursor=data.next_page_token;check(cursor===null||(text(cursor,4096)&&cursor.trim()===cursor));
   if(cursor===null){paginationComplete=true;break;}
   if(tokens.has(cursor)||page===MAX_PAGES-1)throw new HistoryError('PAGINATION_LIMIT');tokens.add(cursor);
  }
 }catch(error){reason=error instanceof HistoryError?error.code:'PROVIDER_UNAVAILABLE';if(reason==='INVALID_RESPONSE')rows=new Map(symbols.map(symbol=>[symbol,new Map()]));}
 return {rows,reason,paginationComplete,truncated};
}
function rowFor(symbol,data){
 const points=[...(data.rows.get(symbol)?.values()??[])].sort((a,b)=>a.timestamp.localeCompare(b.timestamp)),limited=data.truncated.has(symbol),enough=points.length>=2;
 const reason=data.reason||(limited?'POINT_LIMIT':!points.length?'NO_BARS':!enough?'INSUFFICIENT_POINTS':null);
 const first=points[0],last=points.at(-1);
 return {symbol,status:!enough?'unavailable':reason?'partial':'available',reason,points,firstObservedAt:first?.timestamp??null,asOf:last?.timestamp??null,
  priceChange:enough?safeNumber(last.price-first.price):null,priceChangePercent:enough?safeNumber((last.price/first.price-1)*100):null,
  paginationComplete:data.paginationComplete,truncated:limited||data.reason==='PAGINATION_LIMIT'};
}

// A failed benchmark never degrades the holdings payload: the overlay is simply
// reported unavailable and the holding lines still draw.
function benchmarkRows(data){return BENCHMARKS.map(b=>({...rowFor(b.symbol,data),name:b.name,proxy:true}));}

/** Owner-only observed price history. No client symbols, strategy or order path. */
export async function readHoldingHistory(env,input,{now=Date.now,fetchImpl=globalThis.fetch,timeoutMs=4000}={}){
 if(!object(input)||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(key=>!['owner','range'].includes(key)))fail(400,'Request one supported history range.');
 if(input.owner!=='owner')fail(404,'Holding history not found.');
 if(!own(RANGES,input.range))fail(400,'Request one supported history range.');
 if(typeof now!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>4000||env?.ALPACA_READ_MODE!=='live'||
  !text(env.ALPACA_READ_KEY,512)||!text(env.ALPACA_READ_SECRET,512)||!text(env.ALPACA_EXPECTED_ACCOUNT_ID,128))fail(503,'Holding history is unavailable.');
 const at=now();if(!Number.isSafeInteger(at)||at<6*366*DAY||at>Date.parse('9998-12-31T00:00:00Z'))fail(503,'Holding history clock is unavailable.');
 const request=transport(env,fetchImpl,timeoutMs,performance.now()+Math.min(8000,timeoutMs*2)),spec=RANGES[input.range];let symbols;
 try{const [account,positions]=await Promise.all([request('https://api.alpaca.markets/v2/account'),request('https://api.alpaca.markets/v2/positions')]);symbols=heldSymbols(account,positions,env.ALPACA_EXPECTED_ACCOUNT_ID);}
 catch{fail(503,'Current holdings could not be verified. Refresh to try again.');}
 const base={schemaVersion:1,range:input.range,checkedAt:iso(at),canExecute:false,provider:{name:'Alpaca',feed:'iex',currency:'USD',adjustment:'split,spin-off'},window:emptyWindow(spec),status:'empty',symbols:[],benchmarks:[]};
 if(!symbols.length)return base;
 // Benchmarks ride along in the same batched bars request; a benchmark that is
 // also held is requested once and reported in both places.
 const requested=[...new Set([...symbols,...BENCHMARKS.map(b=>b.symbol)])];
 let window,sessions,displaySession;
 try{({window,sessions,displaySession}=await windowFor(request,input.range,spec,at));}
 catch(error){const reason=error?.code==='NO_COMPLETED_SESSION'?'NO_COMPLETED_SESSION':'CALENDAR_UNAVAILABLE';const empty={rows:new Map(),reason,paginationComplete:false,truncated:new Set()};return {...base,status:'unavailable',symbols:symbols.map(symbol=>rowFor(symbol,empty)),benchmarks:benchmarkRows(empty)};}
 const data=Date.parse(window.start)>=Date.parse(window.end)||(spec.minutes&&!sessions.length)?{rows:new Map(),reason:'NO_BARS',paginationComplete:true,truncated:new Set()}:await series(request,requested,spec,window,sessions,at);
 const output=symbols.map(symbol=>rowFor(symbol,data)),available=output.filter(row=>row.status==='available').length;
 return {...base,window,displaySession,status:available===symbols.length?'available':output.some(row=>row.points.length>=2)?'partial':'unavailable',symbols:output,benchmarks:benchmarkRows(data)};
}

// Older bars for one symbol, for a chart being panned left, with SPY over the
// same span for its comparison. Market-data GETs only; no account reads.
const HISTORY_START='2016-01-01T00:00:00.000Z';
export async function readOlderBars(env,input,{now=Date.now,fetchImpl=globalThis.fetch,timeoutMs=4000}={}){
 if(input?.owner!=='owner'||!SYMBOL.test(input.symbol??''))fail(404,'Holding history not found.');
 if(!own(RANGES,input.range)||!stamp(input.before)||Date.parse(input.before)>now()+DAY||Date.parse(input.before)<=Date.parse(HISTORY_START))fail(400,'Request one supported history page.');
 if(env?.ALPACA_READ_MODE!=='live'||!text(env.ALPACA_READ_KEY,512)||!text(env.ALPACA_READ_SECRET,512))fail(503,'Holding history is unavailable.');
 const {symbol,range}=input,spec=RANGES[range],at=now(),request=transport(env,fetchImpl,timeoutMs,performance.now()+12000);
 const before=iso(Date.parse(input.before)),window={start:HISTORY_START,end:before},end=iso(Date.parse(before)-1);
 const page=async(name,params)=>{
  const data=await request('https://data.alpaca.markets/v2/stocks/bars',{symbols:name,timeframe:spec.timeframe,feed:'iex',adjustment:'split,spin-off',asof:dateOf(at),currency:'USD',end,...params});
  check(object(data)&&(data.bars===null||object(data.bars))&&own(data,'next_page_token'));
  const bars=data.bars?.[name]??[];check(Array.isArray(bars)&&bars.length<=Number(params.limit));
  return {bars,token:data.next_page_token};
 };
 try{
  const own_=await page(symbol,{start:HISTORY_START,sort:'desc',limit:spec.minutes?'1000':'300'});
  const oldest=own_.bars.length?iso(Date.parse(own_.bars.at(-1).t)):null;
  let proxy=[];
  if(oldest&&symbol!=='SPY'){
   let token=null;
   for(let i=0;i<3;i++){const next=await page('SPY',{start:oldest,sort:'asc',limit:'5000',...(token?{page_token:token}:{})});proxy.push(...next.bars);token=next.token;if(!token)break;}
  }
  let sessions=new Map();
  if(spec.minutes&&oldest){
   const start=dateOf(Date.parse(oldest)),last=dateOf(Date.parse(before));
   const calendar=await request('https://api.alpaca.markets/v2/calendar',{start,end:last});
   sessions=new Map(calendarRows(calendar,start,last,400).map(row=>[row.date,row]));
  }
  const points=rows=>rows.map(raw=>pointFor(raw,spec,window,sessions)).filter(Boolean).sort((a,b)=>a.timestamp.localeCompare(b.timestamp));
  const found=points(own_.bars);
  return {schemaVersion:1,symbol,range,checkedAt:iso(at),canExecute:false,points:found,benchmark:symbol==='SPY'?found:points(proxy),before:oldest,done:!own_.token||!oldest};
 }catch{fail(503,'Older price history could not be verified.');}
}
