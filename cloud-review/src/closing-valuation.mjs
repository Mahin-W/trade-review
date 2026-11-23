// Owner display only. The account binding is verified by broker-status before
// this reader runs. These fixed-origin GETs never participate in live trading.
const MINUTE=60000,MAX_BODY=1_000_000,MAX_PAGES=4,MAX_BARS=2000;
const SYMBOL=/^[A-Z][A-Z0-9.-]{0,14}$/;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const iso=v=>new Date(v).toISOString();
const stamp=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v));
const dateFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const dateOf=at=>{const p=Object.fromEntries(dateFormatter.formatToParts(at).map(p=>[p.type,p.value]));return `${p.year}-${p.month}-${p.day}`;};
function decimal(raw){
 if(!['number','string'].includes(typeof raw)||!Number.isFinite(Number(raw))||Math.abs(Number(raw))>1e12)return null;
 const value=String(raw);if(value.length>64||! /^-?(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(value))return null;
 const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');
 return {n:(negative?-1n:1n)*BigInt(whole+fraction),scale:fraction.length};
}
function format({n,scale}){
 const negative=n<0n,amount=negative?-n:n,unit=10n**BigInt(scale),fraction=scale?(amount%unit).toString().padStart(scale,'0').replace(/0+$/,''):'';
 return `${negative?'-':''}${amount/unit}${fraction?'.'+fraction:''}`;
}
function subtract(a,b){const scale=Math.max(a.scale,b.scale);return {n:a.n*10n**BigInt(scale-a.scale)-b.n*10n**BigInt(scale-b.scale),scale};}
const check=value=>{if(!value)throw Error('Closing valuation unavailable.');};
async function json(response,signal){
 const length=response.headers.get('content-length');check((length===null||/^\d+$/.test(length)&&Number(length)<=MAX_BODY)&&response.body);
 const reader=response.body.getReader(),parts=[];let size=0;const cancel=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',cancel,{once:true});
 try{
  for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_BODY){cancel();check(false);}parts.push(part.value);}
  const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 }finally{signal.removeEventListener('abort',cancel);reader.releaseLock();}
}
function transport(env,fetchImpl,timeoutMs){
 const broker=env.ALPACA_READ_MODE==='paper'?'https://paper-api.alpaca.markets':'https://api.alpaca.markets';
 const origins=new Set([broker+'/v2/account/portfolio/history','https://data.alpaca.markets/v2/stocks/bars']),deadline=performance.now()+8000;
 return async(base,query)=>{
  check(origins.has(base));const remaining=Math.min(timeoutMs,Math.floor(deadline-performance.now()));check(remaining>0);
  const url=new URL(base);url.search=new URLSearchParams(query);const controller=new AbortController();let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{reject(Error('Closing valuation timed out.'));controller.abort();},remaining);});
  const work=(async()=>{const response=await fetchImpl(url.href,{method:'GET',redirect:'manual',signal:controller.signal,headers:{'APCA-API-KEY-ID':env.ALPACA_READ_KEY,'APCA-API-SECRET-KEY':env.ALPACA_READ_SECRET,Accept:'application/json'}});check(response.ok&&response.status<300);return json(response,controller.signal);})();
  try{return await Promise.race([work,timeout]);}finally{clearTimeout(timer);controller.abort();}
 };
}
async function closingEquity(request,env,closeMs){
 try{
  const base=env.ALPACA_READ_MODE==='paper'?'https://paper-api.alpaca.markets':'https://api.alpaca.markets';
  const raw=await request(base+'/v2/account/portfolio/history',{start:iso(closeMs-5*MINUTE),end:iso(closeMs),timeframe:'1Min',intraday_reporting:'market_hours',pnl_reset:'no_reset',cashflow_types:'ALL'});
  check(object(raw)&&raw.timeframe==='1Min'&&Array.isArray(raw.timestamp)&&raw.timestamp.length<=7&&Array.isArray(raw.equity)&&raw.timestamp.length===raw.equity.length);
  let prior=-Infinity,match=null;
  for(let i=0;i<raw.timestamp.length;i++){
   const second=raw.timestamp[i];check(Number.isSafeInteger(second)&&second>0);const at=second*1000;check(Number.isSafeInteger(at)&&at>prior&&at>=closeMs-5*MINUTE&&at<=closeMs);prior=at;
   const value=decimal(raw.equity[i]);check(raw.equity[i]===null||typeof raw.equity[i]==='number'&&value!==null&&value.scale<=2&&value.n>=0n);
   if(at+MINUTE===closeMs&&value!==null)match=format(value);
  }
  return match;
 }catch{return null;}
}
async function closingMarks(request,symbols,closeMs,nowMs){
 if(!symbols.length)return {};
 try{
  const marks={},seen=new Set(),tokens=new Set();let cursor;
  for(let page=0;page<MAX_PAGES;page++){
   const raw=await request('https://data.alpaca.markets/v2/stocks/bars',{symbols:symbols.join(','),start:iso(closeMs-30*MINUTE),end:iso(closeMs-1),timeframe:'1Min',feed:'iex',adjustment:'split,spin-off',asof:dateOf(nowMs),sort:'desc',limit:String(MAX_BARS),currency:'USD',...(cursor?{page_token:cursor}:{})});
   check(object(raw)&&Object.hasOwn(raw,'bars')&&(raw.bars===null||object(raw.bars))&&Object.hasOwn(raw,'next_page_token'));let count=0;
   for(const [symbol,rows]of Object.entries(raw.bars??{})){
    check(symbols.includes(symbol)&&Array.isArray(rows));count+=rows.length;check(count<=MAX_BARS);
    for(const row of rows){
     check(object(row)&&stamp(row.t));const at=Date.parse(row.t),price=decimal(row.c),key=symbol+':'+at;
     check(typeof row.c==='number'&&price!==null&&price.n>0n&&at>=closeMs-30*MINUTE&&at+MINUTE<=closeMs&&at%MINUTE===0&&!seen.has(key));seen.add(key);
     if(!marks[symbol]||at+MINUTE>Date.parse(marks[symbol].at))marks[symbol]={price:format(price),at:iso(at+MINUTE)};
    }
   }
   cursor=raw.next_page_token;if(cursor===null)return marks;
   check(typeof cursor==='string'&&cursor.length>0&&cursor.length<=4096&&!/[\u0000-\u001f\u007f]/.test(cursor)&&!tokens.has(cursor));tokens.add(cursor);
  }
  return {};
 }catch{return {};}
}

export async function readClosingValuation(env,{symbols,closeMs,nowMs},{fetchImpl=globalThis.fetch,timeoutMs=4000}={}){
 check(Array.isArray(symbols)&&symbols.length<=50&&symbols.every(s=>typeof s==='string'&&SYMBOL.test(s))&&new Set(symbols).size===symbols.length);
 check(Number.isSafeInteger(closeMs)&&closeMs>0&&Number.isSafeInteger(nowMs)&&closeMs<=nowMs&&typeof fetchImpl==='function'&&Number.isSafeInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=4000&&['live','paper'].includes(env?.ALPACA_READ_MODE));
 check(typeof env.ALPACA_READ_KEY==='string'&&env.ALPACA_READ_KEY.length>0&&typeof env.ALPACA_READ_SECRET==='string'&&env.ALPACA_READ_SECRET.length>0);
 const request=transport(env,fetchImpl,timeoutMs),[equity,marks]=await Promise.all([closingEquity(request,env,closeMs),closingMarks(request,symbols,closeMs,nowMs)]);
 const complete=equity!==null&&symbols.every(s=>marks[s]);return {equity,equityAsOf:equity===null?null:iso(closeMs),marks,status:complete?'complete':equity!==null||Object.keys(marks).length?'partial':'unavailable'};
}

/** Mark today's actual shares at an observed close; this is not a lot return. */
export function applyClosingMarks(held,marks){
 return held.map(position=>{
  const mark=marks?.[position.symbol],price=decimal(mark?.price),qty=decimal(position.qty),cost=decimal(position.costBasis);
  const verified=price!==null&&price.n>0n&&qty!==null&&qty.n>0n&&stamp(mark?.at);
  const rawMarket=verified?{n:price.n*qty.n,scale:price.scale+qty.scale}:null;
  const market=rawMarket&&Math.abs(Number(format(rawMarket)))<=1e12?rawMarket:null;
  const rawProfit=market&&cost!==null&&cost.n>=0n?subtract(market,cost):null;
  const profit=rawProfit&&Math.abs(Number(format(rawProfit)))<=1e12?rawProfit:null;
  const ratio=profit&&cost.n>0n?Number(format(profit))/Number(format(cost))*100:null;
  return {...position,currentPrice:verified?format(price):null,marketValue:market?format(market):null,unrealizedPl:profit?format(profit):null,unrealizedPlPercent:ratio!==null&&Number.isFinite(ratio)?Number(ratio.toFixed(8)):null,
   previousClosePrice:null,dayPriceChangePercent:null,dayUnrealizedPl:null,dayUnrealizedPlPercent:null,
   markSource:verified?'alpaca_regular_close_iex':'regular_close_unavailable',markTimestamp:verified?mark.at:null,markIsExecutable:false,markFreshness:verified?'regular_close':'unavailable'};
 });
}
