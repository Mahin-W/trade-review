import { createPairStore, sleeveGross } from './pair-store.mjs';
import { LIVE_POLICY } from './live-risk.mjs';

// Pair view for the research MCP. Read-only: one D1 read (listOpen) and no broker calls.
const NY=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const ORPHAN_STATES=new Set(['ORPHAN_SHORT','DRIFT']);
const cents=value=>Math.round(value*100)/100;

/** Weekdays elapsed between two instants (New York dates). Holidays are ignored: approximate by design. */
export function tradingDaysBetween(fromMs,toMs){
  if(!Number.isFinite(fromMs)||!Number.isFinite(toMs)||toMs<=fromMs)return 0;
  const start=Date.parse(`${NY.format(fromMs)}T00:00:00Z`),end=Date.parse(`${NY.format(toMs)}T00:00:00Z`);
  let days=0;
  for(let at=start+86400000;at<=end;at+=86400000){const day=new Date(at).getUTCDay();if(day!==0&&day!==6)days++;}
  return days;
}

// Prices come from the account's own position (|marketValue|/|qty|), so no quote read is needed.
// A symbol the account does not hold has held size 0, which sleeveGross never prices.
function sleeveInputs(positions){
  const held={},prices={};
  for(const position of positions??[]){
    const qty=Math.abs(Number(position.qty)),value=Math.abs(Number(position.marketValue));
    if(!(qty>0)||!Number.isFinite(value))continue;
    held[position.symbol]=String(position.qty).replace(/^-/,'');
    prices[position.symbol]=(value/qty).toFixed(6);
  }
  return {held,prices};
}

/** Sleeve numbers in dollars: cap = equity x pairSleevePercent, used = filled pair gross, remaining = cap - used (floored at 0). */
export function computeSleeve({rows,positions,equity,sleevePercent=LIVE_POLICY.pairSleevePercent}){
  const eq=Number(equity);
  if(!Number.isFinite(eq)||eq<0)throw new TypeError('A finite account equity is required.');
  const {held,prices}=sleeveInputs(positions);
  const cap=cents(eq*sleevePercent/100),used=cents(Number(sleeveGross(rows,prices,held)));
  return {cap,used,remaining:cents(Math.max(0,cap-used))};
}

function orphanRemaining(row){
  const shortQty=Number(row.short_filled_qty),longQty=Number(row.long_filled_qty);
  // ORPHAN_SHORT: the short leg filled and its hedge did not. DRIFT: legs no longer match;
  // report whichever leg still carries a filled quantity. Minimal listing from rows; the
  // owner-facing orphan helper in pair-store/live-trading should replace this when it lands.
  if(row.state==='DRIFT'&&!(shortQty>0)&&longQty>0)return {symbol:row.long_symbol,side:'long',qty:row.long_filled_qty};
  return {symbol:row.short_symbol,side:'short',qty:row.short_filled_qty};
}

/** The `pairs` section of get_trade_context. `zByWatchlist` (watchlistId -> z) is optional; zNow is null without it. */
export async function buildPairContext({db,accountId,now=Date.now,positions=[],equity,zByWatchlist=null}){
  const at=typeof now==='function'?now():now;
  const rows=await createPairStore(db,{accountId,now:()=>at}).listOpen();
  const open=[],orphans=[];
  for(const row of rows){
    if(ORPHAN_STATES.has(row.state)){
      orphans.push({pairId:row.id,watchlistId:row.watchlist_id,state:row.state,remaining:orphanRemaining(row)});
      continue;
    }
    const z=zByWatchlist?.[row.watchlist_id];
    open.push({pairId:row.id,watchlistId:row.watchlist_id,state:row.state,
      short:{symbol:row.short_symbol,qty:row.short_qty,filledQty:row.short_filled_qty},
      long:{symbol:row.long_symbol,qty:row.long_qty,filledQty:row.long_filled_qty},
      openedAt:row.created_at,daysOpen:tradingDaysBetween(Date.parse(row.created_at),at),
      zNow:typeof z==='number'&&Number.isFinite(z)?Math.round(z*100)/100:null});
  }
  return {open,sleeve:computeSleeve({rows,positions,equity}),orphans};
}
