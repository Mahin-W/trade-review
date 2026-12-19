import { ReviewError } from './errors.mjs';

export const PAIR_STATES=['OPENING','OPEN','ORPHAN_SHORT','DRIFT','CLOSING','CLOSED'];
const fail=(status,message)=>{throw new ReviewError(status,message);};
const QTY_SCALE=4,PRICE_SCALE=6;
const COLUMNS=`id,account_id,watchlist_id,parent_intent_id,leg1_intent_id,leg2_intent_id,short_symbol,long_symbol,
 short_qty,long_qty,short_filled_qty,long_filled_qty,state,reason,created_at,updated_at`;

function scaled(value,places,what='quantity'){
  const text=typeof value==='number'?String(value):value;
  if(typeof text!=='string'||!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text))fail(400,`An exact nonnegative decimal ${what} is required.`);
  const [whole,fraction='']=text.split('.');
  if(whole.length>12||fraction.length>places)fail(400,`Decimal ${what} precision exceeds supported bounds.`);
  return BigInt(whole)*10n**BigInt(places)+BigInt((fraction+'0'.repeat(places)).slice(0,places));
}
function plain(units,places){
  const text=units.toString().padStart(places+1,'0'),whole=text.slice(0,text.length-places),fraction=text.slice(text.length-places).replace(/0+$/,'');
  return fraction?`${whole}.${fraction}`:whole;
}
// Held quantity may be signed (a short is negative at the broker); only size matters here.
const held=value=>{const text=String(value??'0').replace(/^-/,'');return scaled(text,QTY_SCALE,'held quantity');};
const live=rows=>rows.filter(row=>row.state!=='CLOSED');

// Sum of a symbol's qty over non-CLOSED rows, capped at what is held.
function ownedUnits(rows,symbol,heldUnits,qtyField={short:'short_qty',long:'long_qty'}){
  let total=0n;
  for(const row of live(rows)){
    if(row.short_symbol===symbol)total+=scaled(row[qtyField.short],QTY_SCALE);
    if(row.long_symbol===symbol)total+=scaled(row[qtyField.long],QTY_SCALE);
  }
  return total<heldUnits?total:heldUnits;
}

/** Pair-owned quantity of `symbol` as a decimal string: min(held, sum of non-CLOSED pair qty). */
export function pairOwnedQuantity(rows,symbol,heldQty){
  return plain(ownedUnits(rows,symbol,held(heldQty)),QTY_SCALE);
}

/**
 * Gross notional of the pair sleeve as a decimal string with two places.
 * Uses filled quantities of non-CLOSED rows at `prices[symbol]` (decimal strings).
 * With `positions` ({symbol: heldQty}), each symbol is capped at the held size.
 * Math is BigInt; the total rounds half up to a cent once, at the end.
 */
export function sleeveGross(rows,prices,positions){
  const symbols=new Map();
  for(const row of live(rows)){
    for(const [symbol,qty] of [[row.short_symbol,row.short_filled_qty],[row.long_symbol,row.long_filled_qty]]){
      symbols.set(symbol,(symbols.get(symbol)??0n)+scaled(qty??'0',QTY_SCALE));
    }
  }
  let micro=0n;
  for(const [symbol,filled] of symbols){
    if(filled===0n)continue;
    let units=filled;
    if(positions){const h=held(positions[symbol]);if(h<units)units=h;}
    if(units===0n)continue;
    if(prices?.[symbol]===undefined||prices[symbol]===null)fail(400,`A price for ${symbol} is required.`);
    micro+=units*scaled(prices[symbol],PRICE_SCALE,'price');
  }
  const unit=10n**BigInt(QTY_SCALE+PRICE_SCALE-2),cents=(micro+unit/2n)/unit;
  const text=cents.toString().padStart(3,'0');
  return `${text.slice(0,-2)}.${text.slice(-2)}`;
}

// ---- Unwinding an orphaned or drifted pair -------------------------------------------------------------------
// positions: {symbol: signed broker qty string}. A leg's REMAINING size is what the broker still holds on the
// correct side, capped at what the pair actually filled, so a stop that fired or a manual sale shrinks it.
export const UNWIND_STATES=Object.freeze(['ORPHAN_SHORT','DRIFT']);
const signedUnits=value=>{const text=String(value??'0'),negative=text.startsWith('-');return {negative,units:scaled(negative?text.slice(1):text,QTY_SCALE,'held quantity')};};
const cap=(a,b)=>a<b?a:b;
/** Remaining size of each leg of one pair row as decimal strings: {short, long}. Never exceeds the filled size. */
export function remainingLegs(row,positions={}){
  const shortHeld=signedUnits(positions?.[row.short_symbol]),longHeld=signedUnits(positions?.[row.long_symbol]);
  const shortUnits=shortHeld.negative?cap(shortHeld.units,scaled(row.short_filled_qty??'0',QTY_SCALE)):0n;
  const longUnits=!longHeld.negative?cap(longHeld.units,scaled(row.long_filled_qty??'0',QTY_SCALE)):0n;
  return {short:plain(shortUnits,QTY_SCALE),long:plain(longUnits,QTY_SCALE)};
}
/** Pure: the unwind work for the MCP context. One item per remaining leg of every ORPHAN_SHORT or DRIFT pair. */
export function pairUnwindList(rows,positions={}){
  const out=[];
  for(const row of rows??[]){
    if(!UNWIND_STATES.includes(row.state))continue;
    const left=remainingLegs(row,positions);
    if(left.short!=='0')out.push({pairId:row.id,watchlistId:row.watchlist_id,state:row.state,remaining:{symbol:row.short_symbol,side:'short',qty:left.short}});
    if(left.long!=='0')out.push({pairId:row.id,watchlistId:row.watchlist_id,state:row.state,remaining:{symbol:row.long_symbol,side:'long',qty:left.long}});
  }
  return out;
}
/** Pure: true only when a plain order strictly reduces the remaining leg of the ONE unwindable pair that owns its
 *  symbol: a cover no bigger than the remaining short, or a sell no bigger than the remaining long. */
export function reducesRemainingLeg(rows,order,positions={}){
  if(!order||!['cover','sell'].includes(order.side))return false;
  const owners=live(rows??[]).filter(row=>row.short_symbol===order.symbol||row.long_symbol===order.symbol);
  if(owners.length!==1||!UNWIND_STATES.includes(owners[0].state))return false;
  let units;try{units=scaled(String(order.qty),QTY_SCALE,'order quantity');}catch{return false;}
  const left=remainingLegs(owners[0],positions),leg=order.side==='cover'?(owners[0].short_symbol===order.symbol?left.short:null):(owners[0].long_symbol===order.symbol?left.long:null);
  if(leg===null)return false;
  return units>0n&&units<=scaled(leg,QTY_SCALE);
}

export function createPairStore(db,{accountId,now=()=>Date.now()}={}){
  if(typeof accountId!=='string'||!accountId)throw new TypeError('createPairStore requires an accountId');
  const stamp=()=>{const t=now();if(!Number.isSafeInteger(t)||t<0)fail(503,'The pair clock is unavailable.');return new Date(t).toISOString();};
  const one=async(where,value)=>(await db.prepare(`SELECT ${COLUMNS} FROM pair_positions WHERE account_id=? AND ${where}`).bind(accountId,value).first())??null;
  const store={
    insertStatement(row){
      const at=stamp(),state=row.state??'OPENING';
      if(!PAIR_STATES.includes(state))fail(400,'Unknown pair state.');
      if(row.shortSymbol===row.longSymbol)fail(400,'A pair needs two different symbols.');
      if(!/^[1-9]\d*$/.test(String(row.shortQty)))fail(400,'Short quantity must be whole shares.');
      scaled(String(row.longQty),QTY_SCALE,'long quantity');
      return db.prepare(`INSERT INTO pair_positions(${COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
        row.id,accountId,row.watchlistId,row.parentIntentId,row.leg1IntentId??null,row.leg2IntentId??null,row.shortSymbol,row.longSymbol,
        String(row.shortQty),String(row.longQty),'0','0',state,row.reason??null,at,at);
    },
    /** Atomic-approval builders (pair orchestration). They only PREPARE a statement; the caller runs it in
     *  one D1 batch. `guard` is {sql,args}: the write takes effect only while the guard still holds. */
    openingStatement(row,{guard}){
      const at=stamp();
      if(!guard||typeof guard.sql!=='string'||!Array.isArray(guard.args))fail(400,'A pair opening needs a guard.');
      if(row.shortSymbol===row.longSymbol)fail(400,'A pair needs two different symbols.');
      if(!/^[1-9]\d*$/.test(String(row.shortQty)))fail(400,'Short quantity must be whole shares.');
      scaled(String(row.longQty),QTY_SCALE,'long quantity');
      return db.prepare(`INSERT INTO pair_positions(${COLUMNS}) SELECT ?,?,?,?,?,?,?,?,?,?,'0','0','OPENING',NULL,?,? WHERE ${guard.sql}`).bind(
        row.id,accountId,row.watchlistId,row.parentIntentId,row.leg1IntentId,row.leg2IntentId,row.shortSymbol,row.longSymbol,
        String(row.shortQty),String(row.longQty),at,at,...guard.args);
    },
    closingStatement(id,{leg1IntentId,leg2IntentId,guard}){
      if(!guard||typeof guard.sql!=='string'||!Array.isArray(guard.args))fail(400,'A pair closing needs a guard.');
      return db.prepare(`UPDATE pair_positions SET state='CLOSING',leg1_intent_id=?,leg2_intent_id=?,reason=NULL,updated_at=? WHERE id=? AND account_id=? AND state='OPEN' AND ${guard.sql}`)
        .bind(leg1IntentId,leg2IntentId,stamp(),id,accountId,...guard.args);
    },
    /** Statement form of listOpen, so a caller can fold it into a batch it already runs. */
    listOpenStatement(){return db.prepare(`SELECT ${COLUMNS} FROM pair_positions WHERE account_id=? AND state<>'CLOSED' ORDER BY created_at,id`).bind(accountId);},
    async listInFlight(){
      return (await db.prepare(`SELECT ${COLUMNS} FROM pair_positions WHERE account_id=? AND state IN ('OPENING','CLOSING') ORDER BY created_at,id LIMIT 10`).bind(accountId).all()).results;
    },
    get:id=>one('id=?',id),
    byParent:intentId=>one('parent_intent_id=?',intentId),
    async byLegIntent(intentId){
      return (await db.prepare(`SELECT ${COLUMNS} FROM pair_positions WHERE account_id=? AND (leg1_intent_id=? OR leg2_intent_id=?) ORDER BY created_at LIMIT 1`).bind(accountId,intentId,intentId).first())??null;
    },
    async listOpen(){
      return (await db.prepare(`SELECT ${COLUMNS} FROM pair_positions WHERE account_id=? AND state<>'CLOSED' ORDER BY created_at,id`).bind(accountId).all()).results;
    },
    /** Optimistic: moves only when the current state is in `from`. Returns whether a row moved. */
    async transition(id,{from,to,patch={}}){
      if(!Array.isArray(from)||!from.length||!from.every(s=>PAIR_STATES.includes(s))||!PAIR_STATES.includes(to))fail(400,'Invalid pair transition.');
      const allowed={reason:'reason',leg1IntentId:'leg1_intent_id',leg2IntentId:'leg2_intent_id'},sets=['state=?','updated_at=?'],args=[to,stamp()];
      for(const [key,value] of Object.entries(patch)){
        if(!allowed[key])fail(400,`Pair patch field ${key} is not allowed.`);
        sets.push(`${allowed[key]}=?`);args.push(value??null);
      }
      const result=await db.prepare(`UPDATE pair_positions SET ${sets.join(',')} WHERE id=? AND account_id=? AND state IN (${from.map(()=>'?').join(',')})`).bind(...args,id,accountId,...from).run();
      return (result.meta?.changes??0)>0;
    },
    /** Sets the cumulative filled quantity of one leg ('short' or 'long'); never moves backwards or past the target. */
    async recordFill(id,{leg,filledQty}){
      if(leg!=='short'&&leg!=='long')fail(400,'Pair leg must be short or long.');
      const row=await store.get(id);if(!row)return false;
      const column=`${leg}_filled_qty`,next=scaled(String(filledQty),QTY_SCALE,'filled quantity'),current=scaled(row[column],QTY_SCALE);
      if(next>scaled(row[`${leg}_qty`],QTY_SCALE))fail(400,'A fill cannot exceed the pair leg quantity.');
      if(next<current)return false;
      const result=await db.prepare(`UPDATE pair_positions SET ${column}=?,updated_at=? WHERE id=? AND account_id=? AND ${column}=?`).bind(plain(next,QTY_SCALE),stamp(),id,accountId,row[column]).run();
      return (result.meta?.changes??0)>0;
    },
    async pairOwnedQty(symbol,heldQty){return pairOwnedQuantity(await store.listOpen(),symbol,heldQty);},
    sleeveGross,
  };
  return store;
}
