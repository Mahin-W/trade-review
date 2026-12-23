import * as z from 'zod/v4';
import {ReviewError} from './errors.mjs';
import {readPortfolioMarketData} from './market-data.mjs';
import { QUOTE_MAX_AGE_MS } from './freshness.mjs';

const DAY=86400000,MAX_AGE=30*60000,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail=(status,message)=>{throw new ReviewError(status,message);};
const timestamp=z.string().max(40).refine(v=>Number.isFinite(Date.parse(v)));
const symbol=z.string().regex(/^[A-Z][A-Z0-9.-]{0,14}$/),date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable();
const decimal=z.string().max(40).regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/).refine(v=>Number.isFinite(Number(v))&&Number(v)<=1e12);
// Holdings only: a short is reported with negative shares and value.
const signed=z.string().max(40).regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/).refine(v=>Number.isFinite(Number(v))&&Math.abs(Number(v))<=1e12);
const numeric=z.number().finite().min(-1e12).max(1e12).nullable();
const reasons=z.enum(['ACCESS_DENIED','RATE_LIMITED','PROVIDER_UNAVAILABLE','REDIRECT_BLOCKED','TIMEOUT','TRANSPORT_ERROR','INVALID_RESPONSE','PAGINATION_LIMIT','NO_QUOTE','INVALID_QUOTE','FUTURE_TIMESTAMP','STALE_QUOTE','CALENDAR_UNAVAILABLE','NO_BARS','MISSING_SESSIONS','INSUFFICIENT_SESSIONS','INSUFFICIENT_HISTORY','INVALID_CALCULATION','UNALIGNED_PERIOD']).nullable();
const windows=shape=>z.object(Object.fromEntries(['1d','5d','20d'].map(key=>[key,z.object(shape)])));
const returnSchema=windows({valuePercent:numeric,startDate:date,endDate:date,reason:reasons});
const relativeSchema=windows({excessPercentagePoints:numeric,startDate:date,endDate:date,reason:reasons});
const quoteSchema=z.object({status:z.enum(['available','unavailable']),reason:reasons,bid:numeric,ask:numeric,timestamp:timestamp.nullable(),isFresh:z.boolean(),ageSeconds:z.number().finite().nonnegative().nullable()});
// Today's partial IEX session (see market-data.mjs). Optional so a snapshot
// saved before it existed still verifies; an unreadable block is reported as
// unavailable rather than failing the whole holdings review.
const pct=z.number().finite().min(-1e6).max(1e6).nullable(),price=z.number().finite().positive().max(1e9).nullable();
const todaySchema=z.object({status:z.enum(['available','unavailable']),reason:z.string().max(40).regex(/^[A-Z_]+$/).nullable(),sessionDate:date,asOf:timestamp.nullable(),
 open:price,high:price,low:price,last:price,vwap:price,iexVolume:z.number().finite().nonnegative().max(1e13).nullable(),previousClose:price,
 changePercent:pct,fromOpenPercent:pct,rangePositionPercent:z.number().finite().min(0).max(100).nullable(),excessVsSPYPercentagePoints:pct});
const UNAVAILABLE_TODAY={status:'unavailable',reason:'INVALID_RESPONSE',sessionDate:null,asOf:null,open:null,high:null,low:null,last:null,vwap:null,iexVolume:null,previousClose:null,changePercent:null,fromOpenPercent:null,rangePositionPercent:null,excessVsSPYPercentagePoints:null};
// Soft stop: a long down at least max(2%, 2 daily moves) from its average entry
// should be proposed for sale by the research run. Optional so snapshots saved
// before these fields existed still verify; null means unknown, never "fine".
const entryFields={avgEntryPrice:z.string().max(40).optional(),unrealizedPercent:z.number().finite().optional()};
export function softStopFields({qty,unrealizedPercent},volatility20dPercent){
 const threshold=Number.isFinite(volatility20dPercent)&&volatility20dPercent>=0?Math.round(Math.max(2,2*volatility20dPercent/15.87)*100)/100:null;
 if(!(Number(qty)>0))return {};
 return {softStopPercent:threshold,softStop:threshold===null||!Number.isFinite(unrealizedPercent)?null:unrealizedPercent<=-threshold};
}
const positionSchema=z.object({symbol,qty:signed,qtyAvailable:signed,marketValue:signed,...entryFields,softStopPercent:z.number().finite().positive().nullable().optional(),softStop:z.boolean().nullable().optional(),
 protection:z.object({coverage:z.enum(['none','partial','full','unknown']),protectedQty:decimal.nullable(),unprotectedQty:decimal.nullable()}),
 quote:quoteSchema,history:z.object({status:z.enum(['complete','partial','unavailable']),reason:reasons,asOfDate:date,expectedThroughDate:date}),
 returns:returnSchema,relativeToSPY:relativeSchema,usableForExitReview:z.boolean(),today:todaySchema.optional()});
export const portfolioReviewSchema=z.object({schemaVersion:z.literal(1),id:z.string().uuid(),asOf:timestamp,contextAsOf:timestamp,validUntil:timestamp,
 scope:z.literal('private_portfolio_research'),canExecute:z.literal(false),status:z.enum(['complete','partial','empty']),
 source:z.object({title:z.string().min(1).max(160),url:z.string().url().max(2048)}),
 coverage:z.object({holdingsCount:z.number().int().min(0).max(50),returnedCount:z.number().int().min(0).max(50),usableCount:z.number().int().min(0).max(50),unavailableSymbols:z.array(symbol).max(50),quoteIssueSymbols:z.array(symbol).max(50)}),
 positions:z.array(positionSchema).max(50),
 interpretation:z.enum(['Dated Alpaca IEX observations; completed adjusted sessions, not today’s intraday returns, original entry thesis, forecasts, or execution authority. Source access is private; selected-symbol context and owner approval remain required.','Dated Alpaca IEX observations: completed adjusted sessions plus today’s partial IEX session where available; not original entry thesis, forecasts, or execution authority. Source access is private; selected-symbol context and owner approval remain required.'])});
function clock(now){const at=now();if(!Number.isSafeInteger(at)||at<0)fail(503,'Private portfolio review clock is unavailable.');return at;}
function binding(env){
 if(env?.ALPACA_READ_MODE!=='live'||typeof env.ALPACA_EXPECTED_ACCOUNT_ID!=='string'||!env.ALPACA_EXPECTED_ACCOUNT_ID||env.ALPACA_EXPECTED_ACCOUNT_ID.length>128)fail(503,'Private portfolio review account binding is unavailable.');
 let url;try{url=new URL(env.APP_ORIGIN);}catch{fail(503,'Private portfolio review origin is unavailable.');}
 if(url.protocol!=='https:'||url.origin!==env.APP_ORIGIN||url.username||url.password||url.port)fail(503,'Private portfolio review origin is unavailable.');
 return env.ALPACA_EXPECTED_ACCOUNT_ID;
}
const hash=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),b=>b.toString(16).padStart(2,'0')).join('');
const scope=(db,account)=>db.prepare("SELECT * FROM portfolio_reviews WHERE owner='owner' AND account_id=? AND mode='live' AND run_key=?");
const leaseQuery=db=>db.prepare("SELECT r.*,a.enabled FROM research_runs r JOIN claude_trade_access a ON a.owner=r.owner WHERE r.owner='owner' AND r.run_key=?");
function active(row,input,at){
 if(!row||row.enabled!==1||row.status!=='STARTED'||row.lease_token!==input.runToken||row.lease_expires_at<=at||row.private_started!==1||!row.public_report_id||!row.coverage)fail(409,'Private portfolio review requires the current research lease after saved public research and private context.');
}
async function present(row){
 if(!row||await hash(row.payload)!==row.content_hash)fail(503,'The private portfolio snapshot could not be verified.');
 let output;try{output=portfolioReviewSchema.parse(JSON.parse(row.payload));}catch{fail(503,'The private portfolio snapshot could not be verified.');}
 if(output.id!==row.id||Date.parse(output.asOf)!==row.created_at||Date.parse(output.validUntil)!==row.valid_until)fail(503,'The private portfolio snapshot binding is invalid.');
 return output;
}
function reusable(row,at){if(row.valid_until<=at)fail(409,'This run already has an expired portfolio snapshot; it cannot be refreshed.');}
function holdings(context){
 if(!Array.isArray(context?.positions)||context.positions.length>50)fail(409,'Private portfolio review supports at most 50 holdings; no holdings were silently omitted.');
 try{
  const values=z.array(z.object({symbol,qty:signed,qtyAvailable:signed,marketValue:signed,...entryFields})).parse(context.positions);
  // A short is a NEGATIVE quantity, with its available shares negative too.
  // Rejecting every non-positive quantity made one open short fail the whole
  // research review; zero and a sign mismatch are still refused.
  if(new Set(values.map(p=>p.symbol)).size!==values.length||values.some(p=>Number(p.qty)===0||Number(p.qtyAvailable)*Number(p.qty)<0||Math.abs(Number(p.qtyAvailable))>Math.abs(Number(p.qty))))throw Error();
  timestamp.parse(context.asOf);return values;
 }catch{fail(503,'The held portfolio could not be verified.');}
}
function compactPosition(position,raw,context,asOf){
 try{
  if(raw?.symbol!==position.symbol)throw Error();
  const quote=quoteSchema.parse(raw.quote),history=positionSchema.shape.history.parse(raw.history),returns=returnSchema.parse(raw.metrics?.returns),relativeToSPY=relativeSchema.parse(raw.benchmarkComparison?.returns);
  if(raw.benchmarkComparison?.symbol!=='SPY')throw Error();
  if(quote.status==='available'&&(!(quote.bid>0)||!(quote.ask>=quote.bid)||quote.timestamp===null||Date.parse(quote.timestamp)>asOf+2000))throw Error();
  // Research quote freshness never becomes execution authority. The second
  // selected-symbol context must supply its own fresh quotes and proof.
  const age=quote.timestamp===null?null:Math.max(0,Math.floor((asOf-Date.parse(quote.timestamp))/1000));
  quote.ageSeconds=age;quote.isFresh=quote.status==='available'&&age!==null&&asOf-Date.parse(quote.timestamp)<=QUOTE_MAX_AGE_MS;
  if(quote.status==='available'&&!quote.isFresh)quote.reason='STALE_QUOTE';
  const usable=history.status!=='unavailable'&&history.asOfDate!==null&&history.asOfDate===history.expectedThroughDate&&['1d','5d','20d'].some(key=>{
   const a=returns[key],b=relativeToSPY[key];return a.reason===null&&b.reason===null&&a.valuePercent!==null&&b.excessPercentagePoints!==null&&a.startDate!==null&&a.endDate===history.expectedThroughDate&&a.startDate===b.startDate&&a.endDate===b.endDate;
  });
  const protection=context.protection?.positions?.find(p=>p.symbol===position.symbol)??{coverage:'unknown',protectedQty:null,unprotectedQty:null};
  const parsedToday=todaySchema.safeParse(raw.today),today=parsedToday.success?parsedToday.data:UNAVAILABLE_TODAY;
  return positionSchema.parse({...position,...softStopFields(position,raw.metrics?.volatility20d?.valuePercent),protection,quote,history,returns,relativeToSPY,usableForExitReview:usable,today});
 }catch{fail(503,'A private portfolio observation could not be verified.');}
}

export async function createPortfolioReview(env,{runKey,runToken,context},{now=Date.now,readMarket=readPortfolioMarketData}={}){
 const account=binding(env),started=clock(now),input={runKey,runToken},positions=holdings(context);
 const results=await env.DB.batch([leaseQuery(env.DB).bind(runKey),scope(env.DB,account).bind(account,runKey)]);
 const lease=results[0].results[0],prior=results[1].results[0];active(lease,input,started);
 if(prior){reusable(prior,started);return present(prior);}
 const market=positions.length?await readMarket(env,{symbols:positions.map(p=>p.symbol)},{now}):{retrievedAt:new Date(started).toISOString(),symbols:[]};
 const at=clock(now);if(at-started>10000||at<started)fail(503,'Private portfolio data collection exceeded its bounded research window.');
 if(at>=lease.lease_expires_at)fail(409,'The research lease expired during private portfolio collection.');
 const observed=Date.parse(market?.retrievedAt);
 if(!Number.isSafeInteger(observed)||observed<started-2000||observed>at+2000||!Array.isArray(market.symbols)||market.symbols.length!==positions.length||new Set(market.symbols.map(p=>p.symbol)).size!==positions.length)fail(503,'Private portfolio market coverage could not be verified.');
 const rows=positions.map(p=>compactPosition(p,market.symbols.find(row=>row.symbol===p.symbol),context,observed));
 const id=crypto.randomUUID(),validUntil=Math.min(observed+MAX_AGE,lease.lease_expires_at),unavailableSymbols=rows.filter(p=>!p.usableForExitReview).map(p=>p.symbol),quoteIssueSymbols=rows.filter(p=>!p.quote.isFresh).map(p=>p.symbol);
 if(validUntil<=observed)fail(409,'The research lease expired during private portfolio collection.');
 const output=portfolioReviewSchema.parse({schemaVersion:1,id,asOf:new Date(observed).toISOString(),contextAsOf:context.asOf,validUntil:new Date(validUntil).toISOString(),scope:'private_portfolio_research',canExecute:false,
  status:!rows.length?'empty':rows.some(p=>!p.quote.isFresh||p.history.status!=='complete'||Object.values(p.returns).some(r=>r.reason!==null||r.valuePercent===null)||Object.values(p.relativeToSPY).some(r=>r.reason!==null||r.excessPercentagePoints===null))?'partial':'complete',source:{title:`Private Alpaca portfolio review — ${new Date(observed).toISOString()}`,url:`${env.APP_ORIGIN}/api/trading/portfolio-reviews/${id}`},
  coverage:{holdingsCount:rows.length,returnedCount:rows.length,usableCount:rows.length-unavailableSymbols.length,unavailableSymbols,quoteIssueSymbols},positions:rows,
  interpretation:'Dated Alpaca IEX observations: completed adjusted sessions plus today’s partial IEX session where available; not original entry thesis, forecasts, or execution authority. Source access is private; selected-symbol context and owner approval remain required.'});
 const payload=JSON.stringify(output);if(new TextEncoder().encode(payload).length>150000)fail(503,'Private portfolio evidence exceeds its storage bound.');
 await env.DB.batch([
  env.DB.prepare('DELETE FROM portfolio_reviews WHERE id IN (SELECT id FROM portfolio_reviews WHERE created_at<? ORDER BY created_at LIMIT 32)').bind(at-90*DAY),
  env.DB.prepare(`INSERT INTO portfolio_reviews(id,owner,account_id,mode,run_key,run_token,created_at,valid_until,payload,content_hash)
   SELECT ?,'owner',?,'live',?,?,?,?,?,? FROM research_runs r JOIN claude_trade_access a ON a.owner=r.owner
   WHERE r.owner='owner' AND r.run_key=? AND r.lease_token=? AND r.status='STARTED' AND r.private_started=1 AND r.lease_expires_at>? AND a.enabled=1
   AND (SELECT COUNT(*) FROM portfolio_reviews)<1200 ON CONFLICT(owner,account_id,run_key) DO NOTHING`).bind(id,account,runKey,runToken,observed,validUntil,payload,await hash(payload),runKey,runToken,at)
 ]);
 const saved=await scope(env.DB,account).bind(account,runKey).first();if(!saved)fail(409,'The private portfolio snapshot was not stored; check the current lease and availability.');
 reusable(saved,at);return present(saved);
}

export async function getPortfolioReview(env,{id,owner}={}){
 const account=binding(env);if(owner!=='owner'||typeof id!=='string'||!UUID.test(id))fail(404,'Private portfolio snapshot not found.');
 const row=await env.DB.prepare("SELECT * FROM portfolio_reviews WHERE id=? AND owner=? AND account_id=? AND mode='live'").bind(id,owner,account).first();
 if(!row)fail(404,'Private portfolio snapshot not found.');return present(row);
}

export async function assertPortfolioReviewSource(env,{runKey,runToken,url,symbol,side},{now=Date.now}={}){
 const account=binding(env),at=clock(now),prefix=`${env.APP_ORIGIN}/api/trading/portfolio-reviews/`,id=typeof url==='string'&&url.startsWith(prefix)?url.slice(prefix.length):'';
 // Protecting a held position is the same kind of claim as exiting one: both
 // are about shares the account already owns, which is what this evidence is.
 // A cover closes a held short: the same kind of claim about a position the
 // account already has.
 if(!['sell','protect','cover'].includes(side)||!UUID.test(id)||url!==prefix+id)fail(409,'Private portfolio evidence is limited to same-run held-symbol sell, trim, cover or protect proposals.');
 const row=await env.DB.prepare("SELECT p.* FROM portfolio_reviews p JOIN research_runs r ON r.owner=p.owner AND r.run_key=p.run_key WHERE p.id=? AND p.owner='owner' AND p.account_id=? AND p.mode='live' AND p.run_key=? AND p.valid_until>? AND r.status='STARTED' AND r.lease_token=? AND r.lease_expires_at>? AND r.private_started=1").bind(id,account,runKey,at,runToken,at).first();
 if(!row)fail(409,'The private portfolio source is missing, expired or belongs to another research run.');
 const value=await present(row),position=value.positions.find(p=>p.symbol===symbol);
 if(value.source.url!==url||!position?.usableForExitReview||(side==='cover'?!(Number(position.qty)<0):!(Number(position.qty)>0&&Number(position.qtyAvailable)>0)))fail(409,'The private snapshot has no usable held-symbol exit evidence.');
 return true;
}
