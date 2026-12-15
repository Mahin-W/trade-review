import * as z from 'zod/v4';
import { ReviewError } from './errors.mjs';
import { readMarketData } from './market-data.mjs';
import {createResearchRunGuard,createResearchRuns,validResearchRunKey} from './research-runs.mjs';

const result=(value,isError=false)=>({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError});
const PROVIDER_FAILURES=new Set(['ACCESS_DENIED','RATE_LIMITED','PROVIDER_UNAVAILABLE','REDIRECT_BLOCKED','TIMEOUT','TRANSPORT_ERROR','INVALID_RESPONSE','PAGINATION_LIMIT']);
const INVALID_QUOTES=new Set(['INVALID_QUOTE','FUTURE_TIMESTAMP']);
const SYMBOL=/^[A-Z][A-Z0-9.-]{0,14}$/;

/** Call only from the owner-opted trade-tool registration. Access is rechecked
 * on every invocation; this module cannot activate, approve or execute orders. */
export async function registerMarketDataTool(server,{env,now=Date.now,requireAccess,onOperationalFailure,onOperationalSuccess,runGuard}={}){
 if(typeof requireAccess!=='function')throw new ReviewError(503,'Market-data access is not configured.');
 const guard=runGuard??createResearchRunGuard(env.DB,{now}),runs=createResearchRuns(env.DB,{now});
 const observe=async(ok,subject,component='requests',code='REQUEST_FAILED')=>{
  const callback=ok?onOperationalSuccess:onOperationalFailure;
  if(typeof callback==='function')try{await callback({component,subject,ok,...(!ok||code==='MARKET_CLOSED'?{code}:{})},env);}catch{/* Monitoring cannot replace a retrieved result. */}
 };
 async function marketSession(){
  // The one-minute watchdog's primary quote probe runs only after a fresh
  // broker clock. Reuse its recent market-state evidence instead of inferring
  // exchange sessions from weekdays or creating another broker request.
  try{
   const at=now();if(!Number.isSafeInteger(at))return 'unknown';
   const local=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at).filter(part=>part.type!=='literal').map(part=>[part.type,part.value]));
   const date=`${local.year}-${local.month}-${local.day}`,current=`${local.hour}:${local.minute}`;
   const cached=await env.DB.prepare('SELECT session,checked_at FROM health_calendar WHERE trading_date=?').bind(date).first();
   if(cached&&Number.isSafeInteger(cached.checked_at)&&cached.checked_at<=at){
    const session=JSON.parse(cached.session),time=value=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value??'');
    if(session===null||(session?.date===date&&time(session.open)&&time(session.close)&&session.open<session.close&&(current<session.open||current>=session.close)))return 'closed';
   }
   const row=await env.DB.prepare("SELECT code,last_attempt FROM health_observations WHERE component='quotes' AND subject=''").first();
   if(!Number.isSafeInteger(row?.last_attempt)||row.last_attempt>at||at-row.last_attempt>90000)return 'unknown';
   return row.code==='MARKET_CLOSED'?'closed':['OK','STALE_QUOTE'].includes(row.code)?'open':'unknown';
  }catch{return 'unknown';}
 }
 async function availability(output){
  if(!onOperationalFailure&&!onOperationalSuccess)return;
  const session=await marketSession();
  await observe(output.calendar.status==='available','market-data.calendar');
  const records=new Map([...output.symbols,output.benchmark].map(row=>[row.symbol,row]));
  for(const [symbol,row] of records){
   if(!SYMBOL.test(symbol))continue;
   // Leading gaps and absent history can describe a recent IPO or thin IEX
   // coverage. Keep those labels without inventing a provider outage.
   await observe(!PROVIDER_FAILURES.has(row.history.reason)&&row.history.reason!=='CALENDAR_UNAVAILABLE',`market-data.history.${symbol}`);
   const q=row.quote,subject=`market-data.quote.${symbol}`;
   if(PROVIDER_FAILURES.has(q.reason)||INVALID_QUOTES.has(q.reason))await observe(false,subject,'quotes','QUOTE_PROVIDER_UNAVAILABLE');
   else if(q.isFresh===true)await observe(true,subject,'quotes');
   else if(session==='open')await observe(false,subject,'quotes','STALE_QUOTE');
   else if(session==='closed')await observe(true,subject,'quotes','MARKET_CLOSED');
   // Without recent official market-state evidence, stale quotes are not
   // claimed healthy or declared an outage. Their tool labels remain intact.
  }
  if(output.news.requested===true)await observe(output.news.status==='available','market-data.news');
 }
 server.registerTool('get_market_data',{
  description:'Read fresh Alpaca IEX quotes, today\u2019s partial session (open/high/low/last/VWAP, range position, change vs SPY), latest completed OHLCV, defined returns/volatility and SPY comparisons for up to three symbols using an active runKey/runToken lease before private context. Scheduled calls are compact; includeBars:true adds daily history. IEX is single-exchange; missing/stale data is explicit. Optional news excludes the latest 15 minutes. Cannot rank, approve or execute trades.',
  inputSchema:z.strictObject({runKey:z.string().max(80).refine(validResearchRunKey),runToken:z.string().uuid(),symbols:z.array(z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/)).min(1).max(3).refine(values=>new Set(values).size===values.length),includeNews:z.boolean().optional(),includeBars:z.boolean().optional()}),
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true}
 },async input=>{
  try{
   await requireAccess();const tracked=await guard(input,{operation:'market'});
   const {runKey,runToken,...parameters}=input,output=await readMarketData(env,parameters,{now});
   // A trusted test-only guard override may omit tracking. Production always
   // returns the consumed run key and records real provider observations.
   if(tracked?.runKey)await runs.recordMarket(input,output);
   await observe(true,'market-data.tool');
   try{await availability(output);await observe(true,'market-data.monitoring');}catch{await observe(false,'market-data.monitoring');}
   return result(output);
  }
  catch(error){
   const status=error instanceof ReviewError&&Number.isInteger(error.status)&&error.status>=400&&error.status<500?error.status:503;
   if(status>=500)await observe(false,'market-data.tool');
   return result({canExecute:false,status,code:status===400?'INVALID_REQUEST':[401,403].includes(status)?'ACCESS_DENIED':'UNAVAILABLE',
    error:status===429?'The per-run tool budget is exhausted. Complete failed with TOOL_LIMIT.':status===409?'The research lease or public stage is unavailable. Stop this attempt.':'Market data could not be retrieved. No trading action was taken.'},true);
  }
 });
 return true;
}
