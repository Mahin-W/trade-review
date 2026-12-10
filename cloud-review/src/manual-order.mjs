import {ReviewError} from './errors.mjs';
import {normalizeTradePayload,validateProtectivePlan} from './trade-intents.mjs';

// Human owner route only. This identifies the order's provenance; it is not
// research, an investment rationale, or permission to execute an order.
export function normalizeManualOrder(input,{origin,protectionRequired=true}={}){
 if(!input||Object.getPrototypeOf(input)!==Object.prototype||Reflect.ownKeys(input).some(key=>typeof key!=='string'||!['order','protection','rationale','risk','sources'].includes(key)||!Object.hasOwn(Object.getOwnPropertyDescriptor(input,key),'value')))throw new ReviewError(400,'Manual order fields do not match the accepted schema.');
 const supplied=['rationale','risk','sources'].filter(key=>Object.hasOwn(input,key));
 let payload;
 if(supplied.length){
  // Older complete tickets retain their exact text. Partial/blank metadata
  // must fail instead of silently replacing the owner's supplied content.
  payload=normalizeTradePayload(input);
 }else{
  let url;try{url=new URL(origin);}catch{throw new ReviewError(503,'The manual order origin is unavailable.');}
  if(url.protocol!=='https:'||url.origin!==origin||url.username||url.password||url.port)throw new ReviewError(503,'The manual order origin is unavailable.');
  payload=normalizeTradePayload({...input,
   rationale:'Owner-entered manual order. The owner chose the exact order terms; no research rationale was supplied.',
   risk:'Loss is possible. A limit order may not fill. A buy stop is submitted separately after confirmed fills, leaving a protection gap; it triggers only during regular hours and may sell below its trigger. Fresh broker checks and exact owner approval remain required.',
   sources:[{title:'Manual order ticket — owner input, not research',url:origin+'/#trade-ticket'}]});
 }
 validateProtectivePlan(payload,{required:protectionRequired});
 return payload;
}
