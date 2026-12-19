import { pairSymbols } from './pair-watchlist.mjs';

// Daily closes for the pair watchlist, cached in D1. `request(path,params)` is the
// caller's authenticated Alpaca data client (same shape as market-data's transport),
// so no credentials are handled here.
const DAY=86400000,LOOKBACK_DAYS=380,KEEP=252,MAX_PAGES=6,PAGE_LIMIT='10000',STALE_DAYS=3,READ_CHUNK=90;
const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const nyDate=ms=>fmt.format(ms);
const dayMs=date=>Date.parse(date+'T12:00:00Z');

class PairError extends Error{constructor(code){super(code);this.code=code;}}
const fail=code=>{throw new PairError(code);};

// Latest weekday strictly before today in New York. Holidays are absorbed by the 3-day slack.
export function lastCompletedSession(now){
 let d=dayMs(nyDate(now))-DAY;
 while([0,6].includes(new Date(d).getUTCDay()))d-=DAY;
 return new Date(d).toISOString().slice(0,10);
}

export async function refreshPairBars({db,request,now=Date.now()}){
 try{
  const at=new Date(now).getTime();if(!Number.isFinite(at))fail('INVALID_TIME');
  const today=nyDate(at),symbols=pairSymbols(),wanted=new Set(symbols);
  const bySymbol=new Map(symbols.map(s=>[s,new Map()]));
  let cursor=null,pages=0;
  for(;;){
   if(pages>=MAX_PAGES)fail('PAGINATION_LIMIT');
   const params={symbols:symbols.join(','),timeframe:'1Day',start:new Date(at-LOOKBACK_DAYS*DAY).toISOString(),adjustment:'all',feed:'iex',limit:PAGE_LIMIT,sort:'asc',...(cursor?{page_token:cursor}:{})};
   const data=await request('/v2/stocks/bars',params);pages++;
   if(!data||typeof data!=='object'||(data.bars!==null&&data.bars!==undefined&&(typeof data.bars!=='object'||Array.isArray(data.bars))))fail('INVALID_RESPONSE');
   for(const [symbol,bars] of Object.entries(data.bars??{})){
    if(!wanted.has(symbol)||!Array.isArray(bars))fail('INVALID_RESPONSE');
    for(const bar of bars){
     const ms=Date.parse(bar?.t);
     if(!Number.isFinite(ms)||typeof bar.c!=='number'||!Number.isFinite(bar.c)||bar.c<=0)fail('INVALID_RESPONSE');
     const date=nyDate(ms);if(date>=today)continue;
     bySymbol.get(symbol).set(date,bar.c);
    }
   }
   cursor=data.next_page_token??null;
   if(cursor===null)break;
   if(typeof cursor!=='string'||!cursor)fail('INVALID_RESPONSE');
  }
  // A symbol with no bars is skipped (its old row stays and reads as stale); the rest are still written.
  const rows=[],missing=[],refreshedAt=new Date(at).toISOString();
  for(const symbol of symbols){
   const entries=[...bySymbol.get(symbol)].sort((x,y)=>x[0].localeCompare(y[0])).slice(-KEEP);
   if(!entries.length){missing.push(symbol);continue;}
   rows.push([symbol,entries.at(-1)[0],JSON.stringify(entries.map(e=>e[1])),JSON.stringify(entries.map(e=>e[0])),refreshedAt]);
  }
  if(!rows.length)fail('MISSING_SYMBOL');
  try{
   await db.batch(rows.map(r=>db.prepare('INSERT OR REPLACE INTO pair_bars (symbol,as_of,closes,dates,refreshed_at) VALUES (?,?,?,?,?)').bind(...r)));
  }catch{fail('DB_ERROR');}
  return {ok:true,symbols:rows.length,pages,missing};
 }catch(error){
  return {ok:false,code:error instanceof PairError?error.code:typeof error?.code==='string'?error.code:'PROVIDER_UNAVAILABLE'};
 }
}

export async function readPairBars({db,symbols,now=Date.now()}){
 const list=[...new Set(symbols)];if(!list.length)return {};
 const found=new Map();
 // D1 allows 100 bound parameters per statement; one query covers the whole watchlist today.
 for(let i=0;i<list.length;i+=READ_CHUNK){
  const part=list.slice(i,i+READ_CHUNK);
  const {results}=await db.prepare(`SELECT symbol,as_of,closes,dates FROM pair_bars WHERE symbol IN (${part.map(()=>'?').join(',')})`).bind(...part).all();
  for(const r of results)found.set(r.symbol,r);
 }
 const floor=dayMs(lastCompletedSession(new Date(now).getTime()))-STALE_DAYS*DAY;
 const out={};
 for(const symbol of list){
  const r=found.get(symbol);
  if(!r){out[symbol]={closes:[],dates:[],asOf:null,stale:true};continue;}
  out[symbol]={closes:JSON.parse(r.closes),dates:JSON.parse(r.dates),asOf:r.as_of,stale:!r.as_of||dayMs(r.as_of)<floor};
 }
 return out;
}

// Cheap self-heal probe for the five-minute cron. Time gate first (no reads), then one
// primary-key read of the pair_bars health row, then -- only if an attempt is due -- one
// scan of the ~90-row table. Returns true when a refresh should run now.
const etParts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export async function pairBarsNeedsRefresh({db,now=Date.now(),minGapMs=3600000}){
 const at=new Date(now).getTime();if(!Number.isFinite(at))return false;
 const obs=await db.prepare("SELECT last_attempt,last_success FROM health_observations WHERE component='pair_bars' AND subject=''").first();
 if(obs&&at-obs.last_attempt<minGapMs)return false;
 // A refresh that already succeeded today is final, so holidays (no new session) never retry hourly.
 if(obs?.last_success&&nyDate(obs.last_success)===nyDate(at))return false;
 const row=await db.prepare('SELECT COUNT(*) AS n,MAX(as_of) AS newest FROM pair_bars').first();
 if(!row||!row.n)return true;
 const p=Object.fromEntries(etParts.formatToParts(at).map(v=>[v.type,v.value]));
 const weekday=!['Sat','Sun'].includes(p.weekday),minutes=Number(p.hour)*60+Number(p.minute);
 return weekday&&minutes>=9*60+5&&(!row.newest||row.newest<lastCompletedSession(at));
}
