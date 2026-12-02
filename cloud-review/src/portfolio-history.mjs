import {ReviewError} from './errors.mjs';
import {HISTORY_RANGES,historyWindow} from './history-window.mjs';
import {PORTFOLIO_FRAMES,BASELINE_MINUTE_TOLERANCE_MS,BASELINE_DAILY_LOOKBACK_MS} from '../public/review-contract.js';
import {displayCalendarQuery,resolveDisplaySession,displaySessionMetadata,displayCalendarSessions} from './display-session.mjs';

// Account history is independent of currently held symbols. Provider P&L arrays
// are validated but not used: their documented examples disagree on resets.
// https://docs.alpaca.markets/us/reference/getaccountportfoliohistory-1
// https://docs.alpaca.markets/us/docs/account-activities
const MINUTE=60000,DAY=86400000,MAX_BODY=2_000_000,MAX_INPUT=4000,MAX_OUTPUT=300;
const ORIGIN='https://api.alpaca.markets',PATHS=new Set(['/v2/account','/v2/account/portfolio/history','/v2/account/activities','/v2/calendar']);
const FRAMES=PORTFOLIO_FRAMES;
const STEPS=Object.freeze({'1Min':MINUTE,'5Min':5*MINUTE,'1H':60*MINUTE,'1D':0});
const EXTERNAL=new Set(['CSD','CSW','ACATC']),UNCERTAIN=new Set(['ACATS','JNLC','JNLS','FOPT']);
const ACTIVITY_TYPES=[...EXTERNAL,...UNCERTAIN].join(',');
const INTERNAL=new Set(['FILL','CFEE','CGD','DIV','DIVFEE','DIVNRA','FEE','INT','INTNRA','INTTW','MA','NC','OPASN','OPEXP','OPXRC','PTC','PTR','REORG','SC','SSO','SSP']);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const text=(v,n=128)=>typeof v==='string'&&v.length>0&&v.length<=n&&!/[\u0000-\u001f\u007f]/.test(v);
const stamp=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v));
const iso=at=>new Date(at).toISOString();
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&iso(Date.parse(v+'T00:00:00Z')).slice(0,10)===v;
const dateFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const dateOf=at=>{const p=Object.fromEntries(dateFormatter.formatToParts(at).map(p=>[p.type,p.value]));return `${p.year}-${p.month}-${p.day}`;};
class HistoryError extends Error{constructor(code){super('Portfolio history could not be verified.');this.code=code;}}
const check=ok=>{if(!ok)throw new HistoryError('INVALID_RESPONSE');};
const fail=(status,message)=>{throw new ReviewError(status,message);};
function cents(value){
 if(!['string','number'].includes(typeof value)||!Number.isFinite(Number(value))||Math.abs(Number(value))>1e12)return null;
 const raw=String(value);if(raw.length>32||! /^-?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(raw))return null;
 const negative=raw.startsWith('-'),[whole,fraction='']=(negative?raw.slice(1):raw).split('.');
 return (negative?-1n:1n)*(BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0')));
}
const dollars=n=>{if(n===null)return null;const minus=n<0n,v=minus?-n:n,fraction=(v%100n).toString().padStart(2,'0').replace(/0+$/,'');return `${minus?'-':''}${v/100n}${fraction?'.'+fraction:''}`;};
const number=n=>Number(n)/100;

async function boundedJSON(response,signal){
 const length=response.headers.get('content-length');check(length===null||/^\d+$/.test(length)&&Number(length)<=MAX_BODY);check(response.body);
 const reader=response.body.getReader(),chunks=[];let size=0;
 const cancel=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',cancel,{once:true});
 try{
  for(;;){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength;if(size>MAX_BODY){cancel();throw new HistoryError('BODY_LIMIT');}chunks.push(chunk.value);}
  const body=new Uint8Array(size);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.byteLength;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));}catch{throw new HistoryError('INVALID_RESPONSE');}
 }finally{signal.removeEventListener('abort',cancel);reader.releaseLock();}
}
function transport(env,fetchImpl,timeoutMs,deadline){
 return async(path,params={})=>{
  check(PATHS.has(path));const remaining=Math.min(timeoutMs,Math.floor(deadline-performance.now()));if(remaining<1)throw new HistoryError('TIMEOUT');
  const url=new URL(ORIGIN+path);url.search=new URLSearchParams(params);const controller=new AbortController();let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{reject(new HistoryError('TIMEOUT'));controller.abort();},remaining);});
  const work=(async()=>{
   let response;try{response=await fetchImpl(url.href,{method:'GET',redirect:'manual',signal:controller.signal,headers:{'APCA-API-KEY-ID':env.ALPACA_READ_KEY,'APCA-API-SECRET-KEY':env.ALPACA_READ_SECRET,Accept:'application/json'}});}catch{throw new HistoryError(controller.signal.aborted?'TIMEOUT':'TRANSPORT_ERROR');}
   if(response.status>=300&&response.status<400)throw new HistoryError('REDIRECT_BLOCKED');
   if(!response.ok)throw new HistoryError([401,403].includes(response.status)?'ACCESS_DENIED':response.status===429?'RATE_LIMITED':'PROVIDER_UNAVAILABLE');
   return boundedJSON(response,controller.signal);
  })();
  try{return await Promise.race([work,timeout]);}finally{clearTimeout(timer);controller.abort();}
 };
}
function parseHistory(raw,{start,end,timeframe},sessions){
 check(object(raw)&&raw.timeframe===timeframe);
 for(const key of ['timestamp','equity','profit_loss','profit_loss_pct'])check(Array.isArray(raw[key])&&raw[key].length<=MAX_INPUT&&raw[key].length===raw.timestamp.length);
 const step=STEPS[timeframe],begin=Date.parse(start),finish=Date.parse(end),firstDate=dateOf(begin),lastDate=dateOf(finish);
 check(raw.cashflow===undefined||object(raw.cashflow));const cashflow=raw.cashflow??{};
 for(const [kind,amounts]of Object.entries(cashflow))check(/^[A-Z][A-Z0-9_]{0,31}$/.test(kind)&&Array.isArray(amounts)&&amounts.length===raw.timestamp.length&&amounts.every(v=>v===null||cents(v)!==null));
 const rows=[],flowSignals=[];let prior=-Infinity,missing=false;
 for(let i=0;i<raw.timestamp.length;i++){
  const second=raw.timestamp[i];check(Number.isSafeInteger(second)&&second>0);const labelled=second*1000;
  // market_hours can normalize intraday starts to that date's session open;
  // daily observations can also carry an end-date evening label after the
  // requested close. Validate those calendar bounds, then retain only actual
  // completed observations within the period; never relabel an evening point.
  check(Number.isSafeInteger(labelled)&&labelled>prior&&dateOf(labelled)>=firstDate&&(step?labelled<=finish:dateOf(labelled)<=lastDate));prior=labelled;
  for(const key of ['profit_loss','profit_loss_pct'])check(raw[key][i]===null||typeof raw[key][i]==='number'&&Number.isFinite(raw[key][i])&&Math.abs(raw[key][i])<=1e15);
  const regular=step?sessions.get(dateOf(labelled)):null;
  const inSession=!step||regular&&labelled>=regular.open&&labelled<regular.close;
  const at=step&&inSession?Math.min(labelled+step,regular.close):labelled+step,incomplete=at>finish;
  // An unfinished equity bucket is not a historical observation, but any
  // funding signal in it may already affect the current account snapshot.
  const signalAt=Math.min(at,finish);
  for(const [kind,amounts]of Object.entries(cashflow)){
   const amount=cents(amounts[i]);if(amount!==null&&amount!==0n)flowSignals.push({at:signalAt,kind,amount,incomplete});
   else if(amounts[i]===null){missing=true;if(!INTERNAL.has(kind))flowSignals.push({at:signalAt,kind,unknown:true,incomplete});}
  }
  if(incomplete||!inSession)continue; // No premarket, holiday or terminal closing bucket is charted.
  if(raw.equity[i]===null){missing=true;continue;}
  const equity=cents(raw.equity[i]);check(typeof raw.equity[i]==='number'&&equity!==null&&equity>=0n);
  rows.push({at,equity});
 }
 return {rows,flowSignals,missing};
}
async function history(request,query,sessions){
 try{return {...parseHistory(await request('/v2/account/portfolio/history',{...query,intraday_reporting:'market_hours',pnl_reset:'no_reset',cashflow_types:'ALL'}),query,sessions),error:null};}
 catch(error){return {rows:[],flowSignals:[],missing:false,error:error instanceof HistoryError?error.code:'PROVIDER_UNAVAILABLE'};}
}
async function transfers(request){
 const rows=[],seen=new Set();let pageToken;
 try{
  for(let page=0;page<4;page++){
   const batch=await request('/v2/account/activities',{activity_types:ACTIVITY_TYPES,page_size:'100',direction:'asc',...(pageToken?{page_token:pageToken}:{})});check(Array.isArray(batch)&&batch.length<=100);
   for(const row of batch){
    check(object(row)&&text(row.id,256)&&/^[A-Za-z0-9:_.-]+$/.test(row.id)&&!seen.has(row.id)&&[...EXTERNAL,...UNCERTAIN].includes(row.activity_type));seen.add(row.id);
    const precise=stamp(row.transaction_time)?Date.parse(row.transaction_time):stamp(row.date)?Date.parse(row.date):null;
    check(precise!==null||validDate(row.date));check(row.transaction_time===undefined||stamp(row.transaction_time));
    check(row.status===undefined||text(row.status,32));
    rows.push({kind:row.activity_type,at:precise,date:precise===null?row.date:dateOf(precise),amount:cents(row.net_amount),status:row.status?.toLowerCase()??'executed'});
   }
   if(batch.length<100)return {rows,complete:true,error:null};
   pageToken=batch.at(-1).id;
  }
  return {rows,complete:false,error:'TRANSFER_PAGE_LIMIT'};
 }catch(error){return {rows,complete:false,error:error instanceof HistoryError?error.code:'PROVIDER_UNAVAILABLE'};}
}
function location(row,start,end){
 if(row.at!==null)return row.at>start&&row.at<=end?'inside':'outside';
 const first=dateOf(start),last=dateOf(end);
 return row.date<first||row.date>last?'outside':row.date===first||row.date===last?'ambiguous':'inside';
}
function observedBaseline(boundary,main,start,end,ledger,createdAt,daily,sessionWindow){
 const precise=boundary.rows.filter(row=>row.at>=createdAt&&row.at<=start&&start-row.at<=BASELINE_MINUTE_TOLERANCE_MS).at(-1);
 if(precise)return {...precise,source:'minute_history'};
 // Daily and older minute series can disagree, so long windows use a baseline
 // from their own daily series and disclose its actual observation date.
 let row=daily?main.rows.filter(row=>row.at>=createdAt&&row.at<=start&&start-row.at<=BASELINE_DAILY_LOOKBACK_MS&&row.equity>0n).at(-1):null;
 row??=main.rows.find(row=>row.at>=Math.max(start,createdAt)&&row.at<end&&row.equity>0n);if(!row)return null;
 // An undated initial funding event cannot be ordered within its first day.
 // Show a shorter, explicitly partial period starting after that whole day.
 for(let i=0;i<=ledger.rows.length;i++){
  const sameDay=ledger.rows.some(flow=>flow.at===null&&flow.date===dateOf(row.at)&&!['pending','canceled','cancelled'].includes(flow.status));
  if(!sameDay)return {...row,source:sessionWindow?'session_open':'available_history'};
  const next=main.rows.find(point=>point.at>row.at&&point.at<end&&dateOf(point.at)>dateOf(row.at)&&point.equity>0n);if(!next)return {...row,source:sessionWindow?'session_open':'available_history'};row=next;
 }
 return {...row,source:sessionWindow?'session_open':'available_history'};
}
function funding(ledger,signals,start,end){
 if(!ledger.complete)return {verified:false,amount:null,count:0,error:ledger.error};
 let amount=0n,count=0;const ledgerAmounts=new Map(),historyAmounts=new Map();
 for(const row of ledger.rows){
  if(['pending','canceled','cancelled'].includes(row.status))continue;
  const where=location(row,start,end);if(where==='outside')continue;
  if(row.status!=='executed'||UNCERTAIN.has(row.kind)||row.amount===null)return {verified:false,amount:null,count,error:'UNVERIFIED_EXTERNAL_FLOW'};
  if(row.kind==='CSD'&&row.amount<0n||row.kind==='CSW'&&row.amount>0n)return {verified:false,amount:null,count,error:'UNVERIFIED_EXTERNAL_FLOW'};
  if(row.amount===0n)continue;
  if(where==='ambiguous')return {verified:false,amount:null,count,error:'AMBIGUOUS_TRANSFER_DATE'};
  amount+=row.amount;count++;ledgerAmounts.set(row.kind,(ledgerAmounts.get(row.kind)??0n)+row.amount);
 }
 for(const signal of signals){
  if(signal.at<=start||signal.at>end||INTERNAL.has(signal.kind))continue;
  if(signal.unknown||!EXTERNAL.has(signal.kind))return {verified:false,amount:null,count,error:'UNCLASSIFIED_CASHFLOW'};
  if(signal.incomplete)return {verified:false,amount:null,count,error:'UNVERIFIED_EXTERNAL_FLOW'};
  historyAmounts.set(signal.kind,(historyAmounts.get(signal.kind)??0n)+signal.amount);
 }
 // The ledger is authoritative for subtraction. A history cashflow mismatch
 // makes coverage ambiguous; never guess whether provider arrays were reset.
 for(const [kind,total]of historyAmounts)if(total!==(ledgerAmounts.get(kind)??0n))return {verified:false,amount:null,count,error:'UNRECONCILED_EXTERNAL_FLOWS'};
 return {verified:true,amount,count,error:null};
}
function downsample(points){
 if(points.length<=MAX_OUTPUT)return points;
 return Array.from({length:MAX_OUTPUT},(_,i)=>points[Math.round(i*(points.length-1)/(MAX_OUTPUT-1))]);
}

/** Authenticated owner display only. No strategy, submitted order or account mutation. */
export async function readPortfolioHistory(env,input,{now=Date.now,fetchImpl=globalThis.fetch,timeoutMs=4000}={}){
 if(!object(input)||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(k=>!['owner','range'].includes(k))||!HISTORY_RANGES.includes(input.range))fail(400,'Request one supported portfolio history range.');
 if(input.owner!=='owner')fail(404,'Portfolio history not found.');
 if(env?.ALPACA_READ_MODE!=='live'||!text(env.ALPACA_READ_KEY,512)||!text(env.ALPACA_READ_SECRET,512)||!text(env.ALPACA_EXPECTED_ACCOUNT_ID)||typeof now!=='function'||typeof fetchImpl!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>4000)fail(503,'Portfolio history is unavailable.');
 const request=transport(env,fetchImpl,timeoutMs,performance.now()+12000);let account,endEquity;
 try{account=await request('/v2/account');endEquity=cents(account?.equity);check(object(account)&&account.id===env.ALPACA_EXPECTED_ACCOUNT_ID&&account.currency==='USD'&&endEquity!==null&&endEquity>=0n);}catch{fail(503,'The brokerage account could not be verified.');}
 const checkedAt=now();let session,requested,sessions,sessionStart,priorClose;try{const calendar=await request('/v2/calendar',displayCalendarQuery(checkedAt));session=resolveDisplaySession(calendar,checkedAt);sessions=new Map(displayCalendarSessions(calendar,checkedAt).map(row=>[row.date,row]));priorClose=session.isOpen?session.lastCloseMs:session.previousCloseMs;sessionStart=input.range==='1D'?(priorClose??session.sessionOpenMs):session.sessionOpenMs;requested=historyWindow(input.range,session.cutoffMs,sessionStart);}catch{fail(503,'The regular-session calendar could not be verified.');}
 const cutoff=session.cutoffMs;
 const {range,...window}=requested,start=Date.parse(window.start),timeframe=FRAMES[range];
 const noPriorClose=range==='1D'&&priorClose===null;
 if(noPriorClose)window.label='This session';
 const mainQuery={start:iso(timeframe==='1D'?start-BASELINE_DAILY_LOOKBACK_MS:start),end:window.end,timeframe};
 const baselineQuery={start:iso(Math.floor(start/MINUTE)*MINUTE-BASELINE_MINUTE_TOLERANCE_MS),end:window.start,timeframe:'1Min'};
 const [main,boundary,ledger,closing]=await Promise.all([history(request,mainQuery,sessions),timeframe==='1D'?Promise.resolve({rows:[],flowSignals:[],missing:false,error:null}):history(request,baselineQuery,sessions),transfers(request),session.isOpen?Promise.resolve(null):history(request,{start:iso(cutoff-5*MINUTE),end:iso(cutoff),timeframe:'1Min'},sessions)]);
 const createdAt=stamp(account.created_at)?Date.parse(account.created_at):0;
 if(!session.isOpen)endEquity=cutoff<createdAt?null:closing.rows.find(row=>row.at===cutoff)?.equity??null;
 const endError=endEquity===null?'CLOSE_UNAVAILABLE':null;
 const baseline=observedBaseline(boundary,main,start,cutoff,ledger,createdAt,timeframe==='1D',range==='1D');
 const funds=!baseline||main.error||endError?{verified:false,amount:null,count:0,error:endError??main.error??'NO_BASELINE'}:funding(ledger,session.isOpen?main.flowSignals:main.flowSignals.filter(signal=>!signal.incomplete||timeframe==='1D'),baseline.at,cutoff);
 const change=baseline&&endEquity!==null?endEquity-baseline.equity:null,pnl=change!==null&&funds.verified&&!main.error?change-funds.amount:null;
 const noFlows=funds.verified&&funds.count===0,rawReturn=pnl!==null&&noFlows&&baseline.equity>0n?Number(pnl)/Number(baseline.equity)*100:null;
 const returnPercent=rawReturn!==null&&Number.isFinite(rawReturn)?Number(rawReturn.toFixed(8)):null;
 const historyCoverage=main.error||endError?'unavailable':main.missing?'partial':main.rows.length?'complete':'partial';
 let reason=endError??(!baseline?'NO_BASELINE':!funds.verified?funds.error:funds.count?'EXTERNAL_FLOWS':baseline.equity===0n?'ZERO_BASELINE':baseline.source==='available_history'?'PARTIAL_HISTORY':main.error??(main.missing?'PARTIAL_HISTORY':null));
 const points=main.rows.filter(row=>row.at>=createdAt&&row.at>(baseline?.at??start)&&row.at<cutoff).map(row=>({timestamp:iso(row.at),equity:number(row.equity),source:'history'}));
 if(baseline&&!points.some(p=>p.timestamp===iso(baseline.at)))points.push({timestamp:iso(baseline.at),equity:number(baseline.equity),source:'history'});
 points.sort((a,b)=>a.timestamp.localeCompare(b.timestamp));if(endEquity!==null&&cutoff>=createdAt)points.push({timestamp:iso(cutoff),equity:number(endEquity),source:session.isOpen?'account_snapshot':'history'});
 const notes=['Account value includes cash and sold positions. Dollar P&L is ending equity minus observed starting equity minus verified external funding; dividends, interest and fees remain investment outcomes.',
  'Historical minute/hour labels are moved to completed interval ends, capped at the official session close; premarket and terminal close buckets are excluded. Daily points retain Alpaca’s reported timestamp.',
  session.isOpen?'The last point is actual account equity observed during the regular session.':'The displayed period is pinned to the last official regular-session close. Its ending equity is that exact completed minute observation, never the changing premarket or after-hours account value.'];
 if(noPriorClose)notes.push('No earlier regular close is available yet, so this period starts at this session\u2019s first observation instead of the previous close.');
 if(endError)notes.push('The exact regular-session closing equity is unavailable; no current account value was substituted.');
 if(baseline?.source==='available_history')notes.push('Coverage is partial. Performance starts at the displayed daily or available observation, which may precede the requested start by up to seven days or follow initial funding; no equity is invented.');
 else if(baseline?.source==='session_open')notes.push('Performance runs from the first completed observation of this regular session to its latest observation, or to the regular close once the session has ended.');
 else if(baseline)notes.push('The baseline is the latest completed minute observation at or before the requested start; its exact observed time is shown.');
 if(!funds.verified)notes.push('External funding could not be fully verified, so P&L and return are unavailable.');
 else if(funds.count)notes.push('Dollar P&L excludes verified external funding. Percentage return is unavailable when nonzero external transfers occurred; no time-weighted or money-weighted return is inferred.');
 else if(returnPercent===null)notes.push('A positive observed starting equity is required for percentage return.');
 else notes.push('Percentage is a simple no-external-flow return from the observed starting equity.');
 return {schemaVersion:1,range,checkedAt:iso(checkedAt),canExecute:false,provider:{name:'Alpaca',currency:'USD'},window,displaySession:displaySessionMetadata(session),
  observed:{start:baseline?iso(baseline.at):null,end:iso(cutoff),timeframe,baselineSource:baseline?.source??null,endSource:session.isOpen?'account_snapshot':'regular_close'},
  status:!baseline||endError?'unavailable':reason||historyCoverage!=='complete'?'partial':'available',reason,
  points:downsample(points),performance:{startEquity:baseline?dollars(baseline.equity):null,endEquity:dollars(endEquity),equityChange:dollars(change),netExternalFlow:dollars(funds.amount),pnl:dollars(pnl),returnPercent,
   method:'equity_change_less_verified_external_flows',returnMethod:returnPercent===null?'unavailable':'simple_no_external_flows',flowsVerified:funds.verified,externalFlowCount:funds.count},
  coverage:{history:historyCoverage,transfers:ledger.complete?(funds.verified?'complete':'partial'):ledger.rows.length?'partial':'unavailable',baseline:baseline?.source==='minute_history'?'minute':baseline?.source==='session_open'?'session_open':baseline?'partial':'missing'},note:notes.join(' ')};
}
