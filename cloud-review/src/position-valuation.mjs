import {ReviewError} from './errors.mjs';
import { LIVE_POLICY, nativeProtectiveStop, nativeCoverStop, WORKING_ORDER_STATES } from './live-risk.mjs';
import {observeLiveOrder} from './live-execution.mjs';

// Alpaca position cost/P&L describes the combined open holding, not the lot
// represented by a particular app order. The provider does not date that mark.
// https://docs.alpaca.markets/us/docs/position-average-entry-price-calculation
// https://docs.alpaca.markets/us/reference/getallordersforaccount
const symbol=/^[A-Z][A-Z0-9.-]{0,14}$/;
const stamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
const value=(raw,{positive=false,nonnegative=false}={})=>typeof raw==='string'&&raw.length<=64&&/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)&&Number.isFinite(Number(raw))&&Math.abs(Number(raw))<=1e12&&(!positive||Number(raw)>0)&&(!nonnegative||Number(raw)>=0)?raw:null;
const normalize=raw=>{const v=value(raw);return v===null?null:v.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');};
const percentage=n=>Number.isFinite(n)&&Math.abs(n)<=1e12?Number(n.toFixed(8)):null;

export function ownerPositions(positions,{orders=[],account,checkedAt}={}){
 if(!Array.isArray(positions)||positions.length>1000||!Array.isArray(orders)||!Number.isSafeInteger(checkedAt)||new Set(positions.map(p=>p?.symbol)).size!==positions.length)throw new ReviewError(503,'The holdings view could not be verified.');
 return positions.map(position=>{
  const qty=value(position?.qty);if(!symbol.test(position?.symbol??'')||qty===null)throw new ReviewError(503,'The holdings view could not be verified.');
  let qtyAvailable=value(position.qty_available,{nonnegative:true});if(qtyAvailable!==null&&Number(qtyAvailable)>Number(qty))qtyAvailable=null;
  const blockers=[];
  if(!(Number(qty)>0&&qtyAvailable!==null&&Number(qtyAvailable)>0))blockers.push('NO_AVAILABLE_SHARES');
  // A native protective stop reserves only its own shares, and the review gate
  // now admits a sell of the free remainder beside one, bounded by
  // qty_available. The view has to agree: refusing here would hide a Sell
  // button for an order the gate would accept, which is the same drift as
  // offering one it would refuse. A resting order or exit pair still blocks.
  if(orders.some(order=>order?.symbol===position.symbol&&!nativeProtectiveStop(order)))blockers.push('OPEN_ORDER');
  if(!Object.hasOwn(LIVE_POLICY.allowedAssets,position.symbol)||(position.asset_class!==undefined&&position.asset_class!=='us_equity'))blockers.push('UNSUPPORTED_ASSET');
  // The review gate refuses a venue this policy does not list, but this view
  // did not, so a holding whose issuer had moved its listing rendered an
  // enabled Sell button that could only ever come back ASSET_UNAVAILABLE. The
  // owner hit that on CFR after it moved to TXSE. Absence is not a refusal:
  // only an exchange that is present and unlisted blocks, so fixtures and
  // payloads without the field behave as before.
  if(position.exchange!==undefined&&position.exchange!==null&&!LIVE_POLICY.listedExchanges.includes(position.exchange))blockers.push('UNSUPPORTED_EXCHANGE');
  if(account?.status!=='ACTIVE'||account.trading_blocked!==false||account.account_blocked!==false)blockers.push('ACCOUNT_BLOCKED');
  // A short (negative quantity) is closed by a cover, never a sell. The cover
  // may use only the short shares a working buy order does not already
  // reserve -- its protective buy-stop included -- matching the review gate.
  const short=Number(qty)<0;
  const coverBlockers=blockers.filter(code=>code!=='NO_AVAILABLE_SHARES'&&code!=='OPEN_ORDER');
  let coverQty=null;
  if(short){
   if(!blockers.includes('SHORT_POSITION'))blockers.push('SHORT_POSITION');
   if(orders.some(order=>order?.symbol===position.symbol&&!nativeCoverStop(order)))coverBlockers.push('OPEN_ORDER');
   let reserved=0;for(const order of orders)if(order?.symbol===position.symbol&&order.side==='buy'&&WORKING_ORDER_STATES.includes(order.status))reserved+=Math.max(0,Number(order.qty)-Number(order.filled_qty??0));
   const free=Math.floor(Math.abs(Number(qty))-reserved);
   coverQty=Number.isSafeInteger(free)&&free>0?String(free):'0';
   if(coverQty==='0')coverBlockers.push('NO_AVAILABLE_SHARES');
  }else coverBlockers.push('NO_SHORT_POSITION');
  const ratio=value(position.unrealized_plpc),dailyRatio=value(position.unrealized_intraday_plpc),priceRatio=value(position.change_today);
  return {symbol:position.symbol,qty,qtyAvailable,avgEntryPrice:value(position.avg_entry_price,{positive:true}),currentPrice:value(position.current_price,{positive:true}),
   marketValue:value(position.market_value),costBasis:value(position.cost_basis,{nonnegative:true}),unrealizedPl:value(position.unrealized_pl),unrealizedPlPercent:ratio===null?null:percentage(Number(ratio)*100),
   previousClosePrice:value(position.lastday_price,{positive:true}),dayPriceChangePercent:priceRatio===null?null:percentage(Number(priceRatio)*100),
   dayUnrealizedPl:value(position.unrealized_intraday_pl),dayUnrealizedPlPercent:dailyRatio===null?null:percentage(Number(dailyRatio)*100),
   acquiredAt:null,markSource:'alpaca_position',markObservedAt:new Date(checkedAt).toISOString(),markTimestamp:null,markIsExecutable:false,markFreshness:'unknown',
   sellBlockers:blockers,canPrepareSell:blockers.length===0,
   side:short?'short':'long',coverAvailableQty:coverQty,coverBlockers,canPrepareCover:coverBlockers.length===0};
 });
}

function sumDecimals(values){
 const scale=values.reduce((n,v)=>Math.max(n,(v.split('.')[1]??'').length),0),unit=10n**BigInt(scale);
 let total=0n;for(const v of values){const minus=v.startsWith('-'),[whole,fraction='']=(minus?v.slice(1):v).split('.');total+=(minus?-1n:1n)*(BigInt(whole)*unit+BigInt(fraction.padEnd(scale,'0')||'0'));}
 const minus=total<0n;if(minus)total=-total;const fraction=scale?(total%unit).toString().padStart(scale,'0').replace(/0+$/,''):'';
 return `${minus?'-':''}${total/unit}${fraction?'.'+fraction:''}`;
}
/** Display-only account comparison. Cash availability is not an execution budget. */
export function ownerAccountSummary(account,{initialCapital}={}){
 const cash=value(account?.cash),capacity=value(account?.non_marginable_buying_power),equity=value(account?.equity);
 let availableCash=null;
 if(cash!==null&&capacity!==null){
  const difference=sumDecimals([cash,capacity.startsWith('-')?capacity.slice(1):'-'+capacity]);
  const lesser=sumDecimals([difference.startsWith('-')?cash:capacity]);
  availableCash=lesser.startsWith('-')?'0':lesser;
 }
 const configured=value(initialCapital,{positive:true}),baseline=configured===null?null:sumDecimals([configured]);
 const change=baseline!==null&&equity!==null?sumDecimals([equity,'-'+baseline]):null;
 return {currency:'USD',availableCash,availableCashBasis:'cash_capped_by_non_marginable_buying_power',
  initialCapital:baseline,initialCapitalSource:baseline===null?null:'owner_configured',equityChange:change,
  equityChangePercent:change===null?null:percentage(Number(change)/Number(baseline)*100),
  performanceBasis:'account_equity_vs_initial_capital',cashFlowAdjusted:false};
}
/** Current open holdings only. No cash flow, closed-lot or account-return inference. */
export function ownerPositionTotals(positions){
 if(!Array.isArray(positions)||positions.length>1000)throw new ReviewError(503,'Holding totals could not be verified.');
 const totals={},coverage={};
 for(const field of ['marketValue','costBasis','unrealizedPl','dayUnrealizedPl']){
  const values=positions.map(p=>value(p[field]));const complete=values.every(v=>v!==null);
  totals[field]=complete?sumDecimals(values):null;coverage[field]=complete?'complete':'partial';
 }
 const allLong=positions.length>0&&positions.every(p=>value(p.qty,{positive:true})!==null),totalBasis=totals.costBasis;
 const totalPercent=allLong&&totalBasis!==null&&Number(totalBasis)>0&&totals.unrealizedPl!==null&&positions.every(p=>Number(p.costBasis)>=0)
  ?percentage(Number(totals.unrealizedPl)/Number(totalBasis)*100):null;
 let dailyPercent=null;
 if(allLong&&totals.marketValue!==null&&totals.dayUnrealizedPl!==null){
  const bases=positions.map(p=>sumDecimals([p.marketValue,p.dayUnrealizedPl.startsWith('-')?p.dayUnrealizedPl.slice(1):'-'+p.dayUnrealizedPl]));
  if(bases.every(v=>Number(v)>0)&&positions.every(p=>Number(p.marketValue)>=0))dailyPercent=percentage(Number(totals.dayUnrealizedPl)/Number(sumDecimals(bases))*100);
 }
 return {scope:'open_positions',positionCount:positions.length,...totals,unrealizedPlPercent:totalPercent,dayUnrealizedPlPercent:dailyPercent,coverage,
  note:'Current open positions only; closed trades, cash and dividends are excluded. Dollar totals use current quantities. Overall percent uses their total cost basis; today percent uses total market value minus broker intraday P&L. These are not whole-account returns.'};
}

/** Display-only observations: never recompute a position's attributed P&L. */
export function tradeValuation(intent,{position,brokerOrder,checkedAt}={}){
 if(!Number.isSafeInteger(checkedAt)||!(intent?.filledQty>0))return null;
 const fillAveragePrice=value(intent.filledAveragePrice,{positive:true}),currentPrice=position?.symbol===intent.payload?.order?.symbol?value(position.current_price,{positive:true}):null;
 let filledAt=null;
 try{
  const actual=observeLiveOrder(brokerOrder,intent,intent.clientOrderId),at=Date.parse(brokerOrder.filled_at);
  if(actual.state===intent.state&&actual.state==='FILLED'&&actual.filledQty===intent.filledQty&&normalize(actual.filledAveragePrice)===normalize(fillAveragePrice)&&
   stamp(brokerOrder.filled_at)&&at>=Date.parse(intent.createdAt)&&at<=checkedAt+2000&&(!intent.dispatchStartedAt||at>=Date.parse(intent.dispatchStartedAt)))filledAt=new Date(at).toISOString();
 }catch{/* Missing or contradictory optional history never hides the journal. */}
 return {checkedAt:new Date(checkedAt).toISOString(),fillAveragePrice,filledAt,fillTimeStatus:filledAt?'verified':'unavailable',currentPrice,
  markSource:currentPrice===null?null:'alpaca_position',markObservedAt:currentPrice===null?null:new Date(checkedAt).toISOString(),markTimestamp:null,markIsExecutable:false,markFreshness:'unknown',
  priceChangeSinceFillPercent:currentPrice!==null&&fillAveragePrice!==null?percentage((Number(currentPrice)/Number(fillAveragePrice)-1)*100):null,
  attributableUnrealizedPl:null,timeHeldSeconds:null,elapsedSinceFillSeconds:filledAt===null?null:Math.max(0,Math.floor((checkedAt-Date.parse(filledAt))/1000))};
}
