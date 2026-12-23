import { ReviewError } from './errors.mjs';
import { hashTradeIntent, tradeClientOrderIdFor, isProtectCard } from './trade-intents.mjs';

const ACTIVE=['CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'];
const TERMINAL=['FILLED','CANCELED','EXPIRED','REJECTED'];
const LIMIT=250, SHARE_SCALE=1000000000n;
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const fail=(status,message)=>{throw new ReviewError(status,message);};
const field=(value,max=128)=>typeof value==='string'&&value.length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value);
function instant(value){
  if(!Number.isSafeInteger(value)||value<0||value>Date.parse('9999-12-31T23:59:59.999Z'))fail(503,'The protection clock is unavailable.');
  return new Date(value).toISOString();
}
function identifier(value){if(typeof value!=='string'||!uuid.test(value))fail(400,'A protective order identifier is required.');return value;}
function decimal(value,places){
  if(typeof value!=='string'||! /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value))fail(400,'An exact nonnegative decimal is required.');
  const [whole,fraction='']=value.split('.');
  if(whole.length>12||fraction.length>places)fail(400,'Decimal precision exceeds supported bounds.');
  return BigInt(whole)*10n**BigInt(places)+BigInt((fraction+'0'.repeat(places)).slice(0,places));
}
function quantity(value){
  if(!Number.isFinite(value)||value<0||value>999999999)fail(400,'Invalid protective fill quantity.');
  const [coefficient,power='0']=String(value).split('e'),[whole,fraction='']=coefficient.split('.');
  const digits=whole+fraction,point=whole.length+Number(power);
  const text=point<=0?`0.${'0'.repeat(-point)}${digits}`:point>=digits.length?digits+'0'.repeat(point-digits.length):digits.slice(0,point)+'.'+digits.slice(point);
  return decimal(text,9);
}
function fillCents(filled,average){
  const q=quantity(filled),p=decimal(average,18);
  if(q>0n&&p===0n||q===0n&&p!==0n)fail(400,'A protective fill requires a valid average price.');
  // Stop-market fills can slip below the reviewed trigger; no limit-price cap.
  const divisor=10n**25n,cents=(q*p+divisor-1n)/divisor;
  if(cents>BigInt(Number.MAX_SAFE_INTEGER))fail(400,'Protective fill notional exceeds journal bounds.');
  return String(cents);
}
function child(row){
  if(!row)return null;
  return {id:row.id,parentId:row.parent_id,parentPayloadHash:row.parent_payload_hash,owner:row.owner,accountId:row.account_id,fromQty:row.from_qty,toQty:row.to_qty,qty:row.qty,
    symbol:row.symbol,stopPrice:row.stop_price,takeProfitPrice:row.take_profit_price??null,clientOrderId:row.client_order_id,state:row.state,dispatchStartedAt:row.dispatch_started_at,
    // A short's stop BUYS the shares back; every other stop sells. Derived from
    // the parent card, never stored, so the two cannot disagree.
    side:row.parent_side==='short'?'buy':'sell',
    brokerOrderId:row.broker_order_id,brokerStatus:row.broker_status,reason:row.reason,filledQty:row.filled_qty,reservedQty:row.reserved_qty,
    filledAveragePrice:row.filled_average_price,filledNotionalCents:row.filled_notional_cents,lastFillAt:row.last_fill_at,
    createdAt:row.created_at,updatedAt:row.updated_at,lastCheckedAt:row.last_checked_at};
}
function parent(row){
  if(!row)return null;
  try{return {id:row.id,owner:row.owner,accountId:row.account_id,mode:row.mode,policyVersion:row.policy_version,
    payload:JSON.parse(row.payload),evidence:row.evidence?JSON.parse(row.evidence):null,payloadHash:row.payload_hash,
    createdAt:row.created_at,expiresAt:row.expires_at,approval:row.approval?JSON.parse(row.approval):null,state:row.state,
    clientOrderId:row.client_order_id,reservedCash:row.reserved_cash,remainingQty:row.remaining_qty,filledQty:row.filled_qty,
    dispatchStartedAt:row.dispatch_started_at??null,filledAveragePrice:row.filled_average_price??null,filledNotionalCents:row.filled_notional_cents??null,
    brokerOrderId:row.broker_order_id,brokerStatus:row.broker_status,reason:row.reason,updatedAt:row.updated_at};}
  catch{fail(503,'The reviewed protection journal could not be verified.');}
}
function protectedBuy(item){
  const o=item?.payload?.order,p=item?.payload?.protection;
  if(item?.mode!=='live'||o?.side!=='buy'||!p)return false;
  // A resting buy is protected on the same terms; only its own life differs, so
  // a GTC entry that fills days later still demands its exact reviewed stop.
  // The optional fifth key is a take-profit, which adds an upper exit leg; the
  // stop below is required either way and is never the optional half.
  const keys=Object.keys(p);
  if(!/^[1-9]\d{0,8}$/.test(o.qty)||! /^[A-Z][A-Z0-9.-]{0,14}$/.test(o.symbol)||!['day','gtc'].includes(o.timeInForce)
    ||keys.length<4||keys.length>5||p.type!=='stop'||p.timeInForce!=='gtc'||p.extendedHours!==false
    ||(keys.length===5&&!Object.hasOwn(p,'takeProfitPrice')))return false;
  try{
    const stop=decimal(p.stopPrice,4),limit=decimal(o.limitPrice,4);
    if(!(stop>0n&&stop<limit&&(stop<10000n||(p.stopPrice.split('.')[1]?.length??0)<=2)))return false;
    if(!Object.hasOwn(p,'takeProfitPrice'))return true;
    const target=decimal(p.takeProfitPrice,4);
    return target>limit&&(target<10000n||(p.takeProfitPrice.split('.')[1]?.length??0)<=2);
  }catch{return false;}
}
/** A short and its mandatory buy-stop: whole shares, a same-session entry, and
 * the exact GTC stop ABOVE the entry limit. No take-profit in this version. */
function protectedShort(item){
  const o=item?.payload?.order,p=item?.payload?.protection;
  if(item?.mode!=='live'||o?.side!=='short'||!p)return false;
  if(!/^[1-9]\d{0,8}$/.test(o.qty)||!/^[A-Z][A-Z0-9.-]{0,14}$/.test(o.symbol)||!(o.timeInForce==='day'||(o.timeInForce==='ioc'&&item.payload.pairLeg?.leg===1))
    ||Object.keys(p).length!==4||p.type!=='stop'||p.timeInForce!=='gtc'||p.extendedHours!==false)return false;
  try{
    const stop=decimal(p.stopPrice,4),limit=decimal(o.limitPrice,4);
    return stop>limit&&(stop<10000n||(p.stopPrice.split('.')[1]?.length??0)<=2);
  }catch{return false;}
}
/** A protect-a-holding card: whole shares of one symbol and the exact stop,
 * with no order at all. The shares it protects are already owned, so there is
 * no entry to confirm and no cash to reserve; the preflight checks the broker's
 * position instead. Terms are validated here with the same strictness as a
 * protected buy, because a card this module trusts is a card that places a
 * live sell order. */
function protectHolding(item){
  const p=item?.payload?.protect;
  if(item?.mode!=='live'||!p||item.payload.order!==undefined||item.clientOrderId!==null)return false;
  const keys=Object.keys(p);
  if(keys.length<5||keys.length>6||p.timeInForce!=='gtc'||p.extendedHours!==false
    ||(keys.length===6&&!Object.hasOwn(p,'takeProfitPrice'))
    ||!/^[1-9]\d{0,8}$/.test(p.qty)||!/^[A-Z][A-Z0-9.-]{0,14}$/.test(p.symbol))return false;
  try{
    const stop=decimal(p.stopPrice,4);
    if(!(stop>0n&&(stop<10000n||(p.stopPrice.split('.')[1]?.length??0)<=2)))return false;
    if(!Object.hasOwn(p,'takeProfitPrice'))return true;
    const target=decimal(p.takeProfitPrice,4);
    return target>stop&&(target<10000n||(p.takeProfitPrice.split('.')[1]?.length??0)<=2);
  }catch{return false;}
}
/** Either kind of parent a reviewed protective child may hang from. */
const protectedParent=item=>protectedBuy(item)||protectedShort(item)||protectHolding(item);
const protectedEntry=item=>protectedBuy(item)||protectedShort(item);
/** What a parent's protection must account for, exactly. A buy owes its whole
 * confirmed fill INCLUDING any fractional remainder -- a fraction that cannot
 * be claimed as a whole-share range is a real coverage gap and must stay
 * visible as one. A protect card owes the holding its owner approved covering.
 *
 * Both are pure projections of the parent; whether it may be trusted at all is
 * established separately, by verifiedParent. */
export const protectionOwedQty=item=>item?.payload?.protect?Number(item.payload.protect.qty):item?.filledQty;
/** The whole shares still claimable as a new protective range. Fractions are
 * not claimable, which is why this floors a buy's fill and protectionOwedQty
 * does not. */
export const protectedParentQty=item=>item?.payload?.protect?Number(item.payload.protect.qty):Math.floor(item?.filledQty);
async function verifiedParent(item){
  const created=Date.parse(item?.createdAt),expires=Date.parse(item?.expiresAt),approved=Date.parse(item?.approval?.approvedAt);
  if(!item||typeof item.payloadHash!=='string'||item.payloadHash!==await hashTradeIntent(item)
    ||item.approval?.decision!=='approve'||item.approval.reviewerId!==item.owner||item.approval.payloadHash!==item.payloadHash
    ||![created,expires,approved].every(Number.isFinite)||approved<created||approved>=expires
    ||[item.createdAt,item.expiresAt,item.approval.approvedAt].some(value=>new Date(value).toISOString()!==value)
    // A protect card is never dispatched, so it never earns a client order id,
    // and demanding that absence is what keeps it from being read as an entry.
    ||(isProtectCard(item.payload)?item.clientOrderId!==null:item.clientOrderId!==await tradeClientOrderIdFor(item)))
    fail(409,'The exact reviewed protection approval could not be verified.');
  return item;
}

/** Storage only: never fetches, submits, cancels, or invents protection terms. */
export function createProtectionStore(db,{accountId,owner='owner',now=()=>Date.now()}={}){
  if(!field(accountId)||!field(owner,100)||typeof now!=='function')fail(400,'A valid protection account scope is required.');
  const scope=[owner,accountId];
  const read=async id=>child(await db.prepare("SELECT *, (SELECT payload_hash FROM trade_intents WHERE id=c.parent_id) AS parent_payload_hash, (SELECT json_extract(payload,'$.order.side') FROM trade_intents WHERE id=c.parent_id) AS parent_side FROM trade_protective_orders c WHERE owner=? AND account_id=? AND id=?").bind(...scope,identifier(id)).first());
  const readParent=async id=>parent(await db.prepare("SELECT * FROM trade_intents WHERE owner=? AND account_id=? AND mode='live' AND id=?").bind(...scope,identifier(id)).first());
  const bounded=rows=>{if(rows.length>LIMIT)fail(503,'The protective journal exceeds the bounded review capacity.');return rows;};
  const childrenQuery=parentId=>db.prepare(`SELECT *, (SELECT payload_hash FROM trade_intents WHERE id=c.parent_id) AS parent_payload_hash, (SELECT json_extract(payload,'$.order.side') FROM trade_intents WHERE id=c.parent_id) AS parent_side FROM trade_protective_orders c WHERE owner=? AND account_id=?${parentId===undefined?' AND NOT EXISTS(SELECT 1 FROM trade_protection_retirements r WHERE r.parent_id=c.parent_id)':' AND parent_id=?'} ORDER BY created_at,id LIMIT 251`)
    .bind(...scope,...(parentId===undefined?[]:[identifier(parentId)]));
  // A protect card is authorized by its approval record, not by a fill, and it
  // stays a parent after its review window expires: the stop it placed is still
  // at the broker, so dropping it here would report the holding as uncovered.
  const parentsQuery=()=>db.prepare(`SELECT * FROM trade_intents t WHERE owner=? AND account_id=? AND mode='live'
    AND json_extract(approval,'$.decision')='approve'
    AND ((filled_qty>0 AND json_extract(payload,'$.order.side') IN ('buy','short') AND json_extract(payload,'$.protection.type')='stop')
      OR (client_order_id IS NULL AND json_extract(payload,'$.protect.symbol') IS NOT NULL))
    AND NOT EXISTS(SELECT 1 FROM trade_protection_retirements r WHERE r.parent_id=t.id) ORDER BY created_at,id LIMIT 251`).bind(...scope);
  const verifiedParents=async result=>{const items=bounded(result.results).map(parent);
    for(const item of items){await verifiedParent(item);if(!protectedParent(item))fail(409,'The reviewed protection terms could not be verified.');}
    return items;
  };
  return {
    async claim(input){
      if(input?.owner!==owner||input?.accountId!==accountId||input?.mode!=='live')return null;
      if(protectHolding(input)){
        await verifiedParent(input);
        const item=await readParent(input.id);
        if(!item)return null;
        await verifiedParent(item);
        if(item.payloadHash!==input.payloadHash||!protectHolding(item))return null;
        // The whole approved holding, as one range from zero: there is no
        // partial fill to follow, because the shares were owned before the
        // card was written. A second claim is therefore never correct, and the
        // insert below refuses one rather than extending the range.
        const to=Number(item.payload.protect.qty);
        if(!Number.isSafeInteger(to)||to<1)return null;
        const at=instant(now());
        // APPROVED and still inside its review window. An approval whose window
        // has closed is stale reasoning, and a stop priced against a market an
        // hour or a week gone is not the protection the owner agreed to; it may
        // be at or through the current price, which makes it a market sell.
        const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`protect-holding-v1:${item.payloadHash}:${to}`)));
        const clientId='trp-'+Array.from(digest,v=>v.toString(16).padStart(2,'0')).join('').slice(0,40),id=crypto.randomUUID();
        const row=await db.prepare(`INSERT INTO trade_protective_orders(id,parent_id,owner,account_id,from_qty,to_qty,qty,symbol,stop_price,take_profit_price,client_order_id,state,reserved_qty,created_at,updated_at,last_checked_at)
          SELECT ?,t.id,t.owner,t.account_id,0,?,?,json_extract(t.payload,'$.protect.symbol'),json_extract(t.payload,'$.protect.stopPrice'),json_extract(t.payload,'$.protect.takeProfitPrice'),?,'CLAIMED',?,?,?,?
          FROM trade_intents t WHERE t.id=? AND t.owner=? AND t.account_id=? AND t.mode='live' AND t.payload_hash=?
          AND t.client_order_id IS NULL AND t.state='APPROVED' AND t.expires_at>?
          AND CAST(json_extract(t.payload,'$.protect.qty') AS INTEGER)=?
          AND NOT EXISTS(SELECT 1 FROM trade_protective_orders WHERE parent_id=t.id)
          AND NOT EXISTS(SELECT 1 FROM trade_protection_retirements WHERE parent_id=t.id) RETURNING *`)
          .bind(id,to,to,clientId,to,at,at,at,item.id,...scope,item.payloadHash,at,to).first();
        return row?child({...row,parent_payload_hash:item.payloadHash}):null;
      }
      if(!protectedEntry(input))return null;
      await verifiedParent(input);
      const item=await readParent(input.id);
      if(!item)return null;
      await verifiedParent(item);
      if(item.payloadHash!==input.payloadHash||!protectedEntry(item)||!item.clientOrderId||!['UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED',...TERMINAL].includes(item.state))return null;
      const to=Math.floor(item.filledQty);
      if(!Number.isSafeInteger(to)||to<1||to>Number(item.payload.order.qty))return null;
      const range=await db.prepare('SELECT COALESCE(MAX(to_qty),0) AS covered FROM trade_protective_orders WHERE parent_id=?').bind(item.id).first();
      const from=range.covered;
      if(to<=from)return null;
      const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`protective-stop-v1:${item.payloadHash}:${from}:${to}`)));
      const clientId='trp-'+Array.from(digest,v=>v.toString(16).padStart(2,'0')).join('').slice(0,40),id=crypto.randomUUID(),at=instant(now());
      const row=await db.prepare(`INSERT INTO trade_protective_orders(id,parent_id,owner,account_id,from_qty,to_qty,qty,symbol,stop_price,take_profit_price,client_order_id,state,reserved_qty,created_at,updated_at,last_checked_at)
        SELECT ?,t.id,t.owner,t.account_id,?,?,?,json_extract(t.payload,'$.order.symbol'),json_extract(t.payload,'$.protection.stopPrice'),json_extract(t.payload,'$.protection.takeProfitPrice'),?,'CLAIMED',?,?,?,?
        FROM trade_intents t WHERE t.id=? AND t.owner=? AND t.account_id=? AND t.mode='live' AND t.payload_hash=?
        AND CAST(t.filled_qty AS INTEGER)>=? AND t.client_order_id IS NOT NULL
        AND t.state IN ('UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED')
        AND COALESCE((SELECT MAX(to_qty) FROM trade_protective_orders WHERE parent_id=t.id),0)=?
        AND NOT EXISTS(SELECT 1 FROM trade_protection_retirements WHERE parent_id=t.id) RETURNING *`)
        .bind(id,from,to,to-from,clientId,to-from,at,at,at,item.id,...scope,item.payloadHash,to,from).first();
      return row?child({...row,parent_payload_hash:item.payloadHash,parent_side:item.payload.order.side}):null;
    },
    get:read,
    async next(){return child(await db.prepare(`SELECT *, (SELECT payload_hash FROM trade_intents WHERE id=c.parent_id) AS parent_payload_hash, (SELECT json_extract(payload,'$.order.side') FROM trade_intents WHERE id=c.parent_id) AS parent_side FROM trade_protective_orders c WHERE owner=? AND account_id=?
      AND state IN ('CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') ORDER BY last_checked_at,created_at,id LIMIT 1`).bind(...scope).first());},
    async list(parentId){
      const rows=await childrenQuery(parentId).all();
      return bounded(rows.results).map(child);
    },
    async listParents(){return verifiedParents(await parentsQuery().all());},
    async coverageSnapshot(){
      const [health,parents,children]=await db.batch([
        db.prepare("SELECT ok,code,last_attempt,last_success FROM health_observations WHERE component='protection' AND subject=''"),parentsQuery(),childrenQuery()
      ]);
      return {health:health.results[0]??null,parents:await verifiedParents(parents),children:bounded(children.results).map(child)};
    },
    async markDispatch(id){
      const at=instant(now());
      const row=await db.prepare(`UPDATE trade_protective_orders SET dispatch_started_at=?,updated_at=?,last_checked_at=? WHERE owner=? AND account_id=? AND id=?
        AND state='CLAIMED' AND dispatch_started_at IS NULL AND updated_at<=? AND last_checked_at<=? RETURNING id`).bind(at,at,at,...scope,identifier(id),at,at).first();
      return Boolean(row);
    },
    async finish(id,input){
      if(!input||![...ACTIVE,...TERMINAL].includes(input.state))fail(400,'Invalid protective observation state.');
      const at=instant(input.now??now()),item=await read(id);
      if(!item||TERMINAL.includes(item.state)||at<item.updatedAt||at<item.lastCheckedAt)return item;
      for(const key of ['brokerOrderId','brokerStatus','reason'])if(input[key]!==undefined&&!field(input[key],key==='reason'?1000:128))fail(400,'Invalid protective observation identity.');
      if(input.brokerOrderId&&item.brokerOrderId&&input.brokerOrderId!==item.brokerOrderId)return item;
      const filled=input.filledQty??item.filledQty,filledUnits=quantity(filled),qtyUnits=BigInt(item.qty)*SHARE_SCALE,reservedUnits=quantity(input.reservedQty);
      if(filledUnits>qtyUnits||reservedUnits>qtyUnits)fail(400,'Protective observation exceeds approved shares.');
      if(filled<item.filledQty)return item;
      const state=input.state;
      if(state==='CLAIMED'&&item.state!=='CLAIMED'||state==='ACKNOWLEDGED'&&(item.state==='PARTIALLY_FILLED'||filled>0))return item;
      if(TERMINAL.includes(state)&&reservedUnits!==0n)fail(400,'A terminal protective observation must release its reservation.');
      if(state==='FILLED'&&filledUnits!==qtyUnits||state==='PARTIALLY_FILLED'&&!(filledUnits>0n&&filledUnits<qtyUnits))fail(400,'Protective fill state does not match its shares.');
      if(state==='CLAIMED'&&(filledUnits!==0n||reservedUnits!==qtyUnits)||['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(state)&&reservedUnits!==qtyUnits-filledUnits)fail(400,'Active protection must reserve every unfilled share.');
      if(filled>item.filledQty&&input.filledAveragePrice===undefined)fail(400,'A new protective fill requires its observed average price.');
      const cents=input.filledAveragePrice===undefined?null:fillCents(filled,input.filledAveragePrice);
      if(cents!==null&&BigInt(cents)<BigInt(item.filledNotionalCents))return item;
      const row=await db.prepare(`UPDATE trade_protective_orders SET state=?,filled_qty=?,reserved_qty=CASE WHEN ?='UNKNOWN' THEN MAX(reserved_qty,?) ELSE ? END,
        broker_order_id=COALESCE(?,broker_order_id),broker_status=COALESCE(?,broker_status),reason=?,filled_average_price=COALESCE(?,filled_average_price),
        filled_notional_cents=COALESCE(?,filled_notional_cents),last_fill_at=CASE WHEN filled_qty<? THEN ? ELSE last_fill_at END,updated_at=?,last_checked_at=?
        WHERE owner=? AND account_id=? AND id=? AND state IN ('CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') AND updated_at<=? AND last_checked_at<=?
        AND filled_qty<=? AND (? IS NULL OR CAST(filled_notional_cents AS INTEGER)<=CAST(? AS INTEGER))
        AND (? IS NULL OR broker_order_id IS NULL OR broker_order_id=?)
        AND (?!='CLAIMED' OR state='CLAIMED') AND (?!='ACKNOWLEDGED' OR (state!='PARTIALLY_FILLED' AND filled_qty=0)) RETURNING *`)
        .bind(state,filled,state,input.reservedQty,input.reservedQty,input.brokerOrderId??null,input.brokerStatus??null,input.reason??null,input.filledAveragePrice??null,
          cents,filled,at,at,at,...scope,id,at,at,filled,cents,cents,input.brokerOrderId??null,input.brokerOrderId??null,state,state).first();
      return row?child({...row,parent_payload_hash:item.parentPayloadHash,parent_side:item.side==='buy'?'short':'buy'}):read(id);
    },
    async retire(input,{reason='REVIEWED_RANGE_SOLD'}={}){
      // OWNER_CANCELLED_PROTECTION closes a range the owner deliberately left
      // unprotected by cancelling its stop in this app. It is the only reason
      // that retires a range whose shares are STILL HELD, which is why it must
      // be established by a recorded operator action and never inferred.
      if(!['REVIEWED_RANGE_SOLD','VERIFIED_FLAT_POSITION','OWNER_CANCELLED_PROTECTION','OWNER_OVERRODE_BLOCK'].includes(reason))fail(400,'Invalid protection retirement reason.');
      if(input?.owner!==owner||input?.accountId!==accountId||input?.mode!=='live')return false;
      const item=await readParent(input.id);
      if(!item)return false;
      await verifiedParent(item);
      if(!protectedParent(item)||item.payloadHash!==input.payloadHash)return false;
      const row=await db.prepare(`INSERT INTO trade_protection_retirements(parent_id,account_id,owner,closed_at,reason)
        SELECT id,account_id,owner,?,? FROM trade_intents t WHERE id=? AND owner=? AND account_id=? AND mode='live'
        AND (state IN ('FILLED','CANCELED','EXPIRED','REJECTED')
          OR (client_order_id IS NULL AND state='APPROVED' AND json_extract(payload,'$.protect.symbol') IS NOT NULL))
        AND NOT EXISTS(SELECT 1 FROM trade_protection_retirements WHERE parent_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM trade_protective_orders WHERE parent_id=t.id AND state IN ('CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED')) RETURNING parent_id`)
        .bind(instant(now()),reason,item.id,...scope).first();
      return Boolean(row);
    }
  };
}
