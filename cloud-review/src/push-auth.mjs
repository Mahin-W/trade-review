import { vapidHeaders } from '@block65/webcrypto-web-push';
import { ReviewError } from './errors.mjs';

const HOUR = 3600000;
const LIFETIME = 12 * HOUR;
const SAFETY = 5 * 60000;
const CLOCK_SKEW = 60000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const requireThat = condition => { if (!condition) throw new Error('Invalid notification authorization.'); };

function clock(now) {
  const value = now();
  requireThat(Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000 - LIFETIME);
  return value;
}

function bytes(value, length) {
  requireThat(typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && value.length <= 4096);
  const result = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), letter => letter.charCodeAt(0));
  requireThat(length === undefined || result.length === length);
  const encoded = btoa(String.fromCharCode(...result)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  requireThat(encoded === value);
  return result;
}

async function digest(value) {
  const data = typeof value === 'string' ? encoder.encode(value) : value;
  const result = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(result, item => item.toString(16).padStart(2, '0')).join('');
}

async function scope(subscription, vapid) {
  requireThat(typeof subscription?.endpoint === 'string' && subscription.endpoint.length <= 2048);
  const endpoint = new URL(subscription.endpoint);
  requireThat(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.port && !endpoint.hash);
  requireThat(typeof vapid?.subject === 'string' && vapid.subject.length > 0 && vapid.subject.length <= 1024 &&
    !/[\u0000-\u0020\u007f]/.test(vapid.subject));
  const subject = new URL(vapid.subject);
  requireThat((subject.protocol === 'https:' && !subject.username && !subject.password) ||
    (subject.protocol === 'mailto:' && /^[^@]+@[^@]+$/.test(subject.pathname) && !subject.search && !subject.hash));
  const publicBytes = bytes(vapid.publicKey, 65);
  requireThat(publicBytes[0] === 4);
  const privateBytes = bytes(vapid.privateKey, 32);
  const verifyKey = await crypto.subtle.importKey('raw', publicBytes, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  // This digest binds rotations even if a public key or subject is accidentally
  // left unchanged. Neither the private key nor its digest is stored separately.
  const cacheKey = await digest(JSON.stringify({ version: 'push-auth-v1', origin: endpoint.origin,
    publicKey: vapid.publicKey, subject: vapid.subject, privateIdentity: await digest(privateBytes) }));
  return { cacheKey, origin: endpoint.origin, publicKey: vapid.publicKey, subject: vapid.subject, verifyKey };
}

async function inspectAuthorization(authorization, bound) {
  requireThat(typeof authorization === 'string' && authorization.length <= 4096);
  const match = authorization.match(/^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/);
  requireThat(match && match[4] === bound.publicKey);
  const header = JSON.parse(decoder.decode(bytes(match[1])));
  const claims = JSON.parse(decoder.decode(bytes(match[2])));
  requireThat(header && header.typ === 'JWT' && header.alg === 'ES256' && Object.keys(header).sort().join(',') === 'alg,typ');
  requireThat(claims && Object.keys(claims).sort().join(',') === 'aud,exp,iat,sub' &&
    claims.aud === bound.origin && claims.sub === bound.subject &&
    Number.isSafeInteger(claims.iat) && claims.iat >= 0 && Number.isSafeInteger(claims.exp) &&
    claims.exp > claims.iat && claims.exp - claims.iat <= LIFETIME / 1000);
  requireThat(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, bound.verifyKey,
    bytes(match[3], 64), encoder.encode(`${match[1]}.${match[2]}`)));
  return { issuedAt: claims.iat * 1000, expiresAt: claims.exp * 1000 };
}

async function validateRow(row, bound, now) {
  requireThat(row && row.cache_key === bound.cacheKey);
  for (const key of ['issued_at', 'created_at', 'expires_at', 'refresh_after']) {
    requireThat(Number.isSafeInteger(row[key]) && row[key] >= 0);
  }
  const token = await inspectAuthorization(row.authorization, bound);
  requireThat(row.issued_at === token.issuedAt && row.expires_at === token.expiresAt &&
    Math.abs(row.created_at - row.issued_at) <= CLOCK_SKEW &&
    row.created_at <= now + CLOCK_SKEW && row.issued_at <= now + CLOCK_SKEW &&
    row.refresh_after === row.created_at + HOUR && row.expires_at >= row.refresh_after + SAFETY);
  return row;
}

// Local readiness only: prove the configured public/private pair can sign and
// verify the same message without minting VAPID tokens or contacting a provider.
export async function validateVapidConfiguration(vapid){
 try{
  const bound=await scope({endpoint:'https://web.push.apple.com/readiness'},vapid);
  const raw=bytes(vapid.publicKey,65),encode=value=>btoa(String.fromCharCode(...value)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
  const key=await crypto.subtle.importKey('jwk',{kty:'EC',crv:'P-256',x:encode(raw.slice(1,33)),y:encode(raw.slice(33)),d:vapid.privateKey},{name:'ECDSA',namedCurve:'P-256'},false,['sign']);
  const message=encoder.encode('Trade Review notification readiness v1'),signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,message);
  requireThat(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},bound.verifyKey,signature,message));return true;
 }catch{throw new ReviewError(503,'Notification signing configuration is unavailable.');}
}

/**
 * Durable VAPID headers compatible with the pinned library's vapidHeaders.
 * Caller validates the subscription service before transport; this helper only
 * signs/validates authorization and never sends requests. now/signer injection
 * is for trusted tests; subscription/model input must not control either.
 *
 * Every instance reads the same hourly token. Signatures produced by losing
 * concurrent writers are discarded, and only the durable winner is returned.
 * Private key material never enters D1, returned metadata, or error messages.
 */
export async function cachedVapidHeaders(db, subscription, vapid,
  { now = Date.now, signer = vapidHeaders, reuseUntilNearExpiry = false } = {}) {
  try {
    requireThat(typeof now === 'function' && typeof signer === 'function' && typeof reuseUntilNearExpiry === 'boolean');
    const startedAt = clock(now);
    const bound = await scope(subscription, vapid);
    const read = () => db.prepare('SELECT * FROM push_auth_cache WHERE cache_key=?').bind(bound.cacheKey).first();
    const previous = await read();
    const checkedAt = clock(now);
    requireThat(checkedAt >= startedAt);
    if (previous) {
      await validateRow(previous, bound, checkedAt);
      // The independent backup can keep the primary's signed token during an
      // outage; primary callers retain their existing hourly rotation policy.
      if ((reuseUntilNearExpiry || checkedAt < previous.refresh_after) && previous.expires_at > checkedAt + SAFETY) {
        const returningAt = clock(now);
        requireThat(returningAt >= checkedAt && previous.expires_at > returningAt + SAFETY);
        return { headers: { authorization: previous.authorization } };
      }
      // Never recover malformed data or rotate early, even if a caller's clock
      // says an otherwise-invalid token is near expiry. Replacement requires a
      // validated row whose durable minimum reuse interval has actually elapsed.
      requireThat(checkedAt >= previous.refresh_after);
    }
    const candidate = await signer(subscription, vapid);
    const mintedAt = clock(now);
    requireThat(mintedAt >= checkedAt);
    const authorization = candidate?.headers?.authorization;
    const token = await inspectAuthorization(authorization, bound);
    requireThat(Math.abs(mintedAt - token.issuedAt) <= CLOCK_SKEW &&
      token.expiresAt >= mintedAt + HOUR + SAFETY);
    const refreshAfter = mintedAt + HOUR;
    // The write is a compare-and-swap against the exact row observed above.
    // Unseen or newly refreshed rows can never be overwritten by a stale writer.
    await db.prepare(`INSERT INTO push_auth_cache
      (cache_key,authorization,issued_at,created_at,expires_at,refresh_after) VALUES(?,?,?,?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET authorization=excluded.authorization,
        issued_at=excluded.issued_at,created_at=excluded.created_at,
        expires_at=excluded.expires_at,refresh_after=excluded.refresh_after
      WHERE push_auth_cache.authorization=? AND push_auth_cache.created_at=?
        AND push_auth_cache.expires_at=? AND push_auth_cache.refresh_after<=?`)
      .bind(bound.cacheKey, authorization, token.issuedAt, mintedAt, token.expiresAt, refreshAfter,
        previous?.authorization ?? null, previous?.created_at ?? null, previous?.expires_at ?? null, checkedAt).run();
    const winner = await read();
    const finalAt = clock(now);
    requireThat(finalAt >= mintedAt);
    await validateRow(winner, bound, finalAt);
    requireThat(winner.expires_at > finalAt + SAFETY);
    return { headers: { authorization: winner.authorization } };
  } catch {
    // Never propagate JWTs, signing input, SQL bind values or provider secrets.
    throw new ReviewError(503, 'Notification authorization is unavailable.');
  }
}
