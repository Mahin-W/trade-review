import { encryptNotification } from '@block65/webcrypto-web-push';
import { ReviewError } from './errors.mjs';
import { digest } from './store.mjs';
import { cachedVapidHeaders } from './push-auth.mjs';

const providerCodes = new Set(['BadTtl','BadUrgency','BadWebPushRequest','BadWebPushTopic','VapidPkHashMismatch','IdleTimeout','BadAuthorizationHeader','BadJwtToken','BadVapidPublicKey','BadPath','MethodNotAllowed','PayloadTooLarge','TooManyRequests','InternalServerError','ServiceUnavailable','Shutdown','Unregistered','BadWebPushToken']);
const runtimeCodes = new Set(['OperationError','DataError','TypeError','TimeoutError','AbortError','InvalidAccessError','NotSupportedError']);
export function safePushFailures(value){
 return Array.isArray(value)?value.slice(0,5).filter(row=>row&&['prepare','transport','push'].includes(row.stage)).map(row=>({stage:row.stage,status:Number.isInteger(row.status)&&row.status>=100&&row.status<=599?row.status:null,code:providerCodes.has(row.code)||runtimeCodes.has(row.code)?row.code:'Unspecified'})):[];
}
async function providerReason(response) {
  const reader=response.body?.getReader();
  if(!reader) return 'Unspecified';
  let size=0, text='';
  const decoder=new TextDecoder();
  try {
    for(;;) {
      const {value,done}=await reader.read();
      if(done) break;
      size+=value.length;
      if(size>4096) return 'Unspecified';
      text+=decoder.decode(value,{stream:true});
    }
    const reason=JSON.parse(text+decoder.decode()).reason;
    return providerCodes.has(reason)?reason:'Unspecified';
  } catch { return 'Unspecified'; }
  finally {try {await reader.cancel();} catch {} reader.releaseLock();}
}

function keyBytes(key, length) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]+$/.test(key)) throw new ReviewError(400, 'Invalid notification encryption key.');
  let bytes;
  try { bytes = Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0)); }
  catch { throw new ReviewError(400, 'Invalid notification encryption key.'); }
  if (bytes.length !== length) throw new ReviewError(400, 'Invalid notification encryption key.');
  return bytes;
}
export function validateSubscription(input) {
  let url;
  try { url = new URL(input?.endpoint); } catch { throw new ReviewError(400, 'Invalid notification endpoint.'); }
  const host = url.hostname;
  const allowed = host.endsWith('.push.apple.com') || host === 'fcm.googleapis.com' ||
    host === 'updates.push.services.mozilla.com' || host.endsWith('.updates.push.services.mozilla.com');
  if (!allowed || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.href.length > 2048) {
    throw new ReviewError(400, 'Unsupported notification service.');
  }
  if (keyBytes(input?.keys?.p256dh,65)[0] !== 4) throw new ReviewError(400, 'Invalid notification encryption key.');
  keyBytes(input?.keys?.auth,16);
  return {endpoint:url.href,expirationTime:null,keys:{p256dh:input.keys.p256dh,auth:input.keys.auth}};
}
export async function saveSubscription(db, owner, input, now = Date.now()) {
  const subscription = validateSubscription(input);
  try {
    await crypto.subtle.importKey('raw',keyBytes(subscription.keys.p256dh,65),{name:'ECDH',namedCurve:'P-256'},false,[]);
  } catch { throw new ReviewError(400,'Invalid notification encryption key.'); }
  const id = await digest(owner + '\n' + subscription.endpoint);
  const result=await db.prepare('INSERT INTO subscriptions(id,owner,endpoint,subscription,created_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM subscriptions WHERE owner=?)<5 OR EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND owner=?) ON CONFLICT(id) DO UPDATE SET subscription=excluded.subscription')
    .bind(id,owner,subscription.endpoint,JSON.stringify(subscription),now,owner,id,owner).run();
  if (!result.meta.changes) throw new ReviewError(409,'This inbox already has five enrolled devices.');
}
export async function sendNotification(db, owner, env, message, fetcher = fetch, authOptions = undefined, delivery = {}) {
  const result = {accepted:0,failed:0,removed:0};
  const failures=[];
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return {...result,unavailable:true};
  const now=authOptions?.now??Date.now,at=now(),expiresAt=delivery.expiresAt??at+21600000;
  if(!Number.isSafeInteger(at)||!Number.isSafeInteger(expiresAt)||expiresAt>at+86400000)throw new ReviewError(400,'Invalid notification relevance deadline.');
  if(expiresAt<=at)return result;
  const urgency=delivery.urgency==='high'?'high':'normal';
  const ids=delivery.subscriptionIds;
  if(ids!==undefined&&(!Array.isArray(ids)||ids.length<1||ids.length>5||ids.some(id=>typeof id!=='string'||!id||id.length>128)))throw new ReviewError(400,'Invalid notification recipients.');
  const records = await db.prepare(`SELECT id,subscription FROM subscriptions WHERE owner=?${ids?' AND id IN ('+ids.map(()=>'?').join(',')+')':''} LIMIT 5`).bind(owner,...(ids??[])).all();
  const vapid = {publicKey:env.VAPID_PUBLIC_KEY,privateKey:env.VAPID_PRIVATE_KEY,subject:env.VAPID_SUBJECT};
  await Promise.all(records.results.map(async row => {
    let stage='prepare';
    let response;
    try {
      const subscription = validateSubscription(JSON.parse(row.subscription));
      // Reuse the durable VAPID token for at least an hour (Apple's requirement),
      // while the pinned library encrypts every message with fresh salt/keys.
      const {headers} = await cachedVapidHeaders(db,subscription,vapid,authOptions);
      const plaintext = typeof message === 'string' || typeof message === 'number' ? String(message) : JSON.stringify(message);
      const body = await encryptNotification(subscription,new TextEncoder().encode(plaintext));
      const ttl=Math.floor((expiresAt-now())/1000);if(ttl<1)return;
      const payload = {method:'post',body,headers:{...headers,ttl:String(ttl),urgency,
        'content-encoding':'aes128gcm','content-length':String(body.byteLength),'content-type':'application/octet-stream'}};
      stage='transport';
      // Workers supports manual/follow only. Manual preserves the endpoint
      // boundary: 3xx is rejected below and credentials are never forwarded.
      response = await fetcher(subscription.endpoint,{...payload,redirect:'manual',signal:AbortSignal.timeout(5000)});
      if (response.status === 404 || response.status === 410) {
        await db.prepare('DELETE FROM subscriptions WHERE id=? AND owner=?').bind(row.id,owner).run();
        result.removed++;
      } else if (response.ok) result.accepted++;
      else {
        result.failed++;
        failures.push({stage:'push',status:response.status,code:await providerReason(response)});
      }
    } catch (error) {
      result.failed++;
      failures.push({stage,status:null,code:runtimeCodes.has(error?.name)?error.name:'Unspecified'});
    } finally {try {await response?.body?.cancel();} catch {}}
  }));
  return failures.length?{...result,failures}:result;
}
