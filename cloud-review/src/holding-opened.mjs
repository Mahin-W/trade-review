import {ReviewError} from './errors.mjs';
import {transport,localTime,dateOf,addDays} from './holding-history.mjs';

// The buy lots still in the current holding (short sales for a short), one per
// trading day, and the price extremes since the first of them. Read-only Alpaca
// GETs, no database. Fill history is walked backwards from the quantity held now
// until it reaches the fill that took the position off flat; sells are then
// applied first in, first out.
// https://docs.alpaca.markets/us/reference/getaccountactivitiesbyactivitytype
const ACCOUNT='https://api.alpaca.markets/v2/account',POSITIONS=ACCOUNT.replace('account','positions');
const FILLS=ACCOUNT+'/activities/FILL',BARS='https://data.alpaca.markets/v2/stocks/bars';
const MAX_PAGES=10,PAGE=100;
const fail=(status,message)=>{throw new ReviewError(status,message);};
const check=condition=>{if(!condition)throw new Error('unverified');};
// Fractional share quantities compared exactly, in billionths.
function units(value){
 const match=typeof value==='string'&&value.length<=40&&/^(-?)(\d+)(?:\.(\d{1,18}))?$/.exec(value);check(match);
 const amount=BigInt(match[2])*1000000000n+BigInt((match[3]??'').padEnd(9,'0').slice(0,9));
 return match[1]?-amount:amount;
}
const sign=value=>value>0n?1:value<0n?-1:0;
// Oldest first. A day's opening fills share one lot at their weighted price; a
// closing fill consumes the oldest lots before any newer one.
function lotsFrom(fills){
 const lots=[];
 for(const fill of fills){
  if(fill.opening){
   let lot=lots.find(row=>row.day===fill.day);
   if(!lot)lots.push(lot={day:fill.day,date:fill.at,units:0n,cost:0});
   lot.cost=(lot.cost*Number(lot.units)+fill.price*Number(fill.amount))/Number(lot.units+fill.amount);lot.units+=fill.amount;
  }else{
   let left=fill.amount;
   while(left>0n&&lots.length){const take=left<lots[0].units?left:lots[0].units;lots[0].units-=take;left-=take;if(!lots[0].units)lots.shift();}
  }
 }
 return lots.map(lot=>({date:lot.date,qty:Number(lot.units)/1e9,price:Number(lot.cost.toFixed(6))}));
}
// Null when the fills cannot account for the shares held.
async function currentLots(request,symbol,qty){
 let running=qty,token=null;const fills=[];
 for(let page=0;page<MAX_PAGES;page++){
  const rows=await request(FILLS,{direction:'desc',page_size:String(PAGE),...(token?{page_token:token}:{})});
  check(Array.isArray(rows)&&rows.length<=PAGE);
  for(const row of rows){
   if(row?.symbol!==symbol)continue;
   check(['buy','sell','sell_short'].includes(row.side)&&Number.isFinite(Date.parse(row.transaction_time)));
   const amount=units(row.qty),signed=row.side==='buy'?amount:-amount,before=running-signed,opening=sign(signed)===sign(qty);
   const price=Number(row.price);check(amount>0n&&(!opening||Number.isFinite(price)&&price>0));
   const first=sign(before)!==sign(qty),held=running<0n?-running:running;
   // The fill that left flat may have crossed it; only what is beyond zero opened this holding.
   fills.push({opening,amount:first?held:amount,price,at:new Date(row.transaction_time).toISOString(),day:dateOf(Date.parse(row.transaction_time))});
   if(first)return lotsFrom(fills.reverse());
   running=before;
  }
  if(rows.length<PAGE)return null;
  const next=rows.at(-1)?.id;check(typeof next==='string'&&next.length<=200&&next!==token);token=next;
 }
 return null;
}
async function bars(request,symbol,params){
 const found=[];let token=null;
 for(let page=0;page<3;page++){
  const data=await request(BARS,{symbols:symbol,feed:'iex',adjustment:'split,spin-off',sort:'asc',limit:'2000',currency:'USD',...params,...(token?{page_token:token}:{})});
  const rows=data?.bars?.[symbol]??[];check(Array.isArray(rows));found.push(...rows);
  token=data.next_page_token;if(!token)return found;
 }
 // A partial history cannot name the highest or lowest price.
 throw new Error('unverified');
}
async function extremes(request,symbol,opened,at){
 const day=dateOf(Date.parse(opened)),next=addDays(day,1),open=localTime(day,'09:30'),close=localTime(day,'16:00');
 // The purchase day is read in short bars from the fill onward, so prices from
 // before the purchase are not counted against it.
 const first=Date.parse(opened)<Math.min(close,at)?await bars(request,symbol,{timeframe:'5Min',start:opened,end:new Date(Math.min(close,at)).toISOString(),asof:dateOf(at)}):[];
 const later=localTime(next)<at?await bars(request,symbol,{timeframe:'1Day',start:new Date(localTime(next)).toISOString(),end:new Date(at).toISOString(),asof:dateOf(at)}):[];
 const since={high:null,low:null,highClose:null,lowClose:null};
 const offer=(key,value,timestamp,daily,direction)=>{
  if(typeof value==='number'&&Number.isFinite(value)&&value>0&&(!since[key]||(value-since[key].price)*direction>0))since[key]={price:value,timestamp,daily};
 };
 for(const [rows,daily] of [[first,false],[later,true]])for(const bar of rows){
  const time=Date.parse(bar?.t);check(Number.isFinite(time));
  if(!daily&&(time<open||time>=close))continue;
  const stamp=new Date(time).toISOString();
  offer('high',bar.h,stamp,daily,1);offer('low',bar.l,stamp,daily,-1);offer('highClose',bar.c,stamp,daily,1);offer('lowClose',bar.c,stamp,daily,-1);
 }
 return since.high?since:null;
}
export async function readHoldingOpened(env,input,{now=Date.now,fetchImpl=globalThis.fetch,timeoutMs=4000}={}){
 if(input?.owner!=='owner'||!/^[A-Z][A-Z0-9.-]{0,14}$/.test(input.symbol??''))fail(404,'Holding not found.');
 if(env?.ALPACA_READ_MODE!=='live'||!env.ALPACA_READ_KEY||!env.ALPACA_READ_SECRET||!env.ALPACA_EXPECTED_ACCOUNT_ID)fail(503,'Purchase history is unavailable.');
 const at=now(),request=transport(env,fetchImpl,timeoutMs,performance.now()+12000),symbol=input.symbol;
 let qty;
 try{
  const [account,positions]=await Promise.all([request(ACCOUNT),request(POSITIONS)]);
  check(account?.id===env.ALPACA_EXPECTED_ACCOUNT_ID&&Array.isArray(positions));
  const position=positions.find(row=>row?.symbol===symbol);qty=position?units(position.qty):0n;
 }catch{fail(503,'Current holdings could not be verified. Refresh to try again.');}
 if(qty===0n)fail(404,'Holding not found.');
 let lots=null,since=null;
 try{lots=await currentLots(request,symbol,qty);}catch{fail(503,'Purchase history could not be verified.');}
 const opened=lots?.[0]?.date??null;
 if(opened){try{since=await extremes(request,symbol,opened,at);}catch{since=null;}}
 return {schemaVersion:1,symbol,checkedAt:new Date(at).toISOString(),canExecute:false,openedAt:opened,lots:lots??[],since};
}
