import {nativeProtectiveStop} from './live-risk.mjs';

// A stop at the broker that Trade Review never placed. ARCC carried one: a
// trailing stop set up outside the app, reserving both shares, so the holding
// could not be sold and -- because the journal had never seen it -- the app had
// no control that could cancel it. The owner had no other way in.
//
// "Not placed by Trade Review" is decided by the client order id, never by
// shape: every order the app sends is written to the journal under its client
// id BEFORE dispatch (both columns are UNIQUE), so an id absent from both
// tables is an order this app cannot have sent. Each probe reads at most one
// row per table, which matters on a 5M-rows/day free tier.
//
// Only a standalone order qualifies. One leg of a one-cancels-other pair --
// VZ's exit pair, say -- carries the broker's own leg id rather than ours, so
// it would otherwise look foreign; cancelling it would also cancel its sibling.
// Those keep their reviewed cancel path.
const STANDALONE=new Set([undefined,null,'','simple']);
const decimal=value=>typeof value==='string'&&value.length<=32&&/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(value)?value:null;

export function standaloneBrokerStops(orders,symbol){
 if(!Array.isArray(orders))return [];
 return orders.filter(order=>order?.symbol===symbol&&nativeProtectiveStop(order)&&STANDALONE.has(order.order_class)
  &&typeof order.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(order.id)&&typeof order.client_order_id==='string'&&order.client_order_id.length>0&&order.client_order_id.length<=128)
  .map(order=>({id:order.id,clientOrderId:order.client_order_id,type:order.type,qty:decimal(order.qty),
   stopPrice:decimal(order.stop_price),trailPercent:decimal(order.trail_percent),trailPrice:decimal(order.trail_price),
   highWaterMark:decimal(order.hwm),status:order.status,createdAt:typeof order.created_at==='string'?order.created_at:null}));
}

export async function journaledClientIds(db,ids){
 const found=new Set();
 for(const id of new Set(ids)){
  const row=await db.prepare('SELECT 1 AS hit FROM trade_protective_orders WHERE client_order_id=?1 UNION ALL SELECT 1 FROM trade_intents WHERE client_order_id=?1 LIMIT 1').bind(id).first();
  if(row)found.add(id);
 }
 return found;
}

export async function foreignBrokerStops(db,orders,symbol){
 const stops=standaloneBrokerStops(orders,symbol);if(!stops.length)return [];
 const known=await journaledClientIds(db,stops.map(stop=>stop.clientOrderId));
 // The client id is how the server recognises the order; the browser has no
 // use for it, so it is not sent.
 return stops.filter(stop=>!known.has(stop.clientOrderId)).map(({clientOrderId,...stop})=>stop);
}
