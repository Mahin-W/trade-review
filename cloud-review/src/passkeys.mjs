import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} from '@simplewebauthn/server';
import { ReviewError } from './errors.mjs';

const COOKIE = '__Host-trade_session';
const CHALLENGE_MS = 5 * 60 * 1000;
const SESSION_MS = 24 * 60 * 60 * 1000;
const MAX_CHALLENGES = 256;
const MAX_SOURCE_CHALLENGES = 8;
const MAX_SOURCE_BUCKETS = 256;
const SOURCE_OPTIONS_PER_MINUTE = 10;
const GLOBAL_OPTIONS_PER_MINUTE = 120;
const MAX_SESSIONS = 10;
const encoder = new TextEncoder();
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const unb64 = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - text.length % 4) % 4)), c => c.charCodeAt(0));
const randomToken = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const digest = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))].map(v => v.toString(16).padStart(2, '0')).join('');

function config(request, env, mutation = false) {
  let url;
  try { url = new URL(env.APP_ORIGIN); } catch { throw new ReviewError(503, 'Passkey sign-in is not configured.'); }
  if (url.protocol !== 'https:' || url.origin !== env.APP_ORIGIN || !env.DB) throw new ReviewError(503, 'Passkey sign-in is not configured.');
  if (new URL(request.url).origin !== url.origin || (mutation && request.headers.get('Origin') !== url.origin)) {
    throw new ReviewError(403, 'Request origin is not allowed.');
  }
  return { origin: url.origin, rpID: url.hostname };
}

function json(value, cookie) {
  return new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) }
  });
}

function sessionCookie(token, seconds) {
  return `${COOKIE}=${token}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`;
}

function readSession(request) {
  const matching = (request.headers.get('Cookie') ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${COOKIE}=`));
  if (matching.length !== 1) return null;
  const value = matching[0].slice(COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

async function credential(env, id) {
  const primary = await env.DB.prepare("SELECT *, 'primary' AS storage, (SELECT generation FROM auth_security WHERE owner='owner') AS generation FROM passkey_credentials WHERE owner='owner'").first();
  if (!id || primary?.credential_id === id) return primary;
  return env.DB.prepare("SELECT *, 'backup' AS storage, (SELECT generation FROM auth_security WHERE owner='owner') AS generation FROM passkey_backups WHERE owner='owner' AND credential_id=?").bind(id).first();
}
async function credentials(env) {
  const primary=await credential(env);
  if (!primary) return [];
  const backups=await env.DB.prepare("SELECT *, 'backup' AS storage, (SELECT generation FROM auth_security WHERE owner='owner') AS generation FROM passkey_backups WHERE owner='owner' ORDER BY created_at LIMIT 4").all();
  return [primary,...backups.results];
}
// The same authority is checked again in each write, after crypto and other
// awaited work. Deleting sessions alone cannot fence an already-running request.
const sessionFence=`EXISTS(SELECT 1 FROM auth_sessions s JOIN auth_security g ON g.owner=s.owner AND g.generation=s.generation
 WHERE s.owner='owner' AND s.token_hash=? AND s.generation=? AND s.created_at>=? AND s.created_at<=? AND s.expires_at>?)`;
const sessionArgs=(authority,now,maxAge=CHALLENGE_MS)=>[authority.sessionHash,authority.generation,now-maxAge,now,now];
const mutationFence="EXISTS(SELECT 1 FROM auth_security WHERE owner='owner' AND mutation_id=?)";
async function sessionAuthority(request,env,recent=false) {
  await authenticate(request,env);
  const sessionHash=await digest(readSession(request)),now=Date.now();
  const session=await env.DB.prepare(`SELECT s.created_at,s.generation FROM auth_sessions s JOIN auth_security g ON g.owner=s.owner AND g.generation=s.generation
   WHERE s.token_hash=? AND s.owner='owner' AND s.expires_at>?`).bind(sessionHash,now).first();
  if (!session || session.created_at>now || (recent&&now-session.created_at>CHALLENGE_MS)) throw new ReviewError(recent?403:401,'Sign in again with your passkey before changing account security.');
  return {sessionHash,generation:session.generation};
}
const recentSession=(request,env)=>sessionAuthority(request,env,true);
async function registeredCredential(response,stored,origin,rpID) {
  requireTopLevelCeremony(response);
  let result;
  try { result=await verifyRegistrationResponse({response,expectedChallenge:stored.challenge,expectedOrigin:origin,expectedRPID:rpID,requireUserVerification:true,supportedAlgorithmIDs:[-7]}); }
  catch { throw new ReviewError(400,'Passkey registration could not be verified.'); }
  if (!result.verified || !result.registrationInfo) throw new ReviewError(400,'Passkey registration could not be verified.');
  return result.registrationInfo.credential;
}
async function recoveryAuthority(env,body) {
  if(typeof body.recoveryCode!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(body.recoveryCode))throw new ReviewError(403,'Recovery code is invalid or already used.');
  const tokenHash=await digest(body.recoveryCode);
  const saved=await env.DB.prepare("SELECT token_hash FROM auth_recovery WHERE owner='owner' AND token_hash=? AND claim_id IS NULL").bind(tokenHash).first();
  if(!saved)throw new ReviewError(403,'Recovery code is invalid or already used.');
  return tokenHash;
}

async function noOwner(env) {
  if (await credential(env)) throw new ReviewError(409, 'A passkey is already enrolled. Sign in with it.');
}

async function setupAuthority(env, body) {
  if (typeof env.SETUP_TOKEN_HASH !== 'string' || !/^[a-f0-9]{64}$/i.test(env.SETUP_TOKEN_HASH)) {
    throw new ReviewError(503, 'Passkey setup is not configured.');
  }
  if (typeof body.setupToken !== 'string' || body.setupToken.length < 32 || body.setupToken.length > 256) {
    throw new ReviewError(403, 'Setup code is invalid.');
  }
  const actual = await digest(body.setupToken);
  const expected = env.SETUP_TOKEN_HASH.toLowerCase();
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  if (difference) throw new ReviewError(403, 'Setup code is invalid.');
  return expected;
}

async function requestSource(request) {
  // Cloudflare overwrites this header at the deployed edge. Never use caller-
  // controlled Forwarded/X-Forwarded-For headers. Local/missing-IP requests
  // deliberately share one fallback bucket instead of obtaining a bypass.
  const ip = request.headers.get('CF-Connecting-IP')?.trim().toLowerCase();
  return digest(ip && ip.length <= 64 ? `cloudflare:${ip}` : 'missing-cloudflare-ip');
}

async function rateLimit(env, sourceHash, now) {
  const cutoff = now - 60_000;
  await env.DB.prepare('DELETE FROM auth_source_limits WHERE window_start<=?').bind(cutoff).run();
  // Bound source buckets as well as challenges so rotating sources cannot grow
  // persistent storage without limit. Denied source attempts do not consume
  // the global allowance, leaving room for the owner's different connection.
  const sourceAllowed = await env.DB.prepare(`
    INSERT INTO auth_source_limits (source_hash, window_start, attempts)
    SELECT ?, ?, 1 WHERE (SELECT COUNT(*) FROM auth_source_limits) < ?
      OR EXISTS (SELECT 1 FROM auth_source_limits WHERE source_hash=?)
    ON CONFLICT(source_hash) DO UPDATE SET attempts=attempts+1
    WHERE attempts<? RETURNING attempts
  `).bind(sourceHash, now, MAX_SOURCE_BUCKETS, sourceHash, SOURCE_OPTIONS_PER_MINUTE).first();
  if (!sourceAllowed) throw new ReviewError(429, 'Too many sign-in attempts from this connection. Try again in a minute.');
  const allowed = await env.DB.prepare(`
    INSERT INTO auth_rate_limits (id, window_start, attempts) VALUES ('options', ?, 1)
    ON CONFLICT(id) DO UPDATE SET
      attempts=CASE WHEN window_start<=? THEN 1 ELSE attempts+1 END,
      window_start=CASE WHEN window_start<=? THEN excluded.window_start ELSE window_start END
    WHERE window_start<=? OR attempts<? RETURNING attempts
  `).bind(now, cutoff, cutoff, cutoff, GLOBAL_OPTIONS_PER_MINUTE).first();
  if (!allowed) throw new ReviewError(429, 'Too many sign-in attempts. Try again in a minute.');
}

async function challenge(env, kind, options, sourceHash, setupHash = null) {
  const now = Date.now();
  await env.DB.prepare('DELETE FROM auth_challenges WHERE expires_at<=?').bind(now).run();
  const id = randomToken();
  const stored = await env.DB.prepare(`
    INSERT INTO auth_challenges (id, kind, challenge, user_handle, setup_hash, created_at, expires_at, source_hash, generation)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, generation FROM auth_security WHERE owner='owner' AND (SELECT COUNT(*) FROM auth_challenges) < ?
      AND (SELECT COUNT(*) FROM auth_challenges WHERE source_hash=?) < ? RETURNING id
  `).bind(id, kind, options.challenge, options.user?.id ?? null, setupHash, now, now + CHALLENGE_MS, sourceHash,
    MAX_CHALLENGES, sourceHash, MAX_SOURCE_CHALLENGES).first();
  if (!stored) throw new ReviewError(429, 'Too many pending sign-ins. Try again in five minutes.');
  return json({ challengeId: id, options });
}

async function consumeChallenge(env, body, kind) {
  if (typeof body.challengeId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.challengeId)) throw new ReviewError(400, 'Sign-in challenge is invalid or expired.');
  // DELETE RETURNING makes consuming a challenge atomic across Worker instances.
  const stored = await env.DB.prepare('DELETE FROM auth_challenges WHERE id=? AND kind=? AND expires_at>? RETURNING *')
    .bind(body.challengeId, kind, Date.now()).first();
  if (!stored) throw new ReviewError(400, 'Sign-in challenge is invalid or expired.');
  if (!body.response || typeof body.response !== 'object' || Array.isArray(body.response)) throw new ReviewError(400, 'Passkey response is invalid.');
  return stored;
}

function requireTopLevelCeremony(response) {
  // Some browsers omit topOrigin on cross-origin assertions. This app never
  // supports iframe ceremonies, so reject them explicitly for both ceremonies.
  try {
    const clientData = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(unb64(response.response.clientDataJSON)));
    if (!clientData || (clientData.crossOrigin !== undefined && clientData.crossOrigin !== false) || clientData.topOrigin !== undefined) throw new Error('Unexpected frame');
  } catch { throw new ReviewError(400, 'Passkey response must come from this app.'); }
}

async function createSession(env,{generation,credentialId}) {
  const token=randomToken(),tokenHash=await digest(token),now=Date.now();
  if(!Number.isSafeInteger(generation)||generation<0||typeof credentialId!=='string')throw new ReviewError(400,'Passkey state changed. Sign in again.');
  await env.DB.prepare('DELETE FROM auth_sessions WHERE expires_at<=?').bind(now).run();
  const inserted=await env.DB.prepare(`INSERT INTO auth_sessions(token_hash,owner,created_at,expires_at,generation)
    SELECT ?,'owner',?,?,generation FROM auth_security WHERE owner='owner' AND generation=?
    AND (EXISTS(SELECT 1 FROM passkey_credentials WHERE owner='owner' AND credential_id=?)
      OR EXISTS(SELECT 1 FROM passkey_backups WHERE owner='owner' AND credential_id=?)) RETURNING token_hash`)
    .bind(tokenHash,now,now+SESSION_MS,generation,credentialId,credentialId).first();
  if(!inserted)throw new ReviewError(400,'Passkey state changed. Sign in again.');
  await env.DB.prepare(`DELETE FROM auth_sessions WHERE token_hash IN (
    SELECT token_hash FROM auth_sessions ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).bind(MAX_SESSIONS).run();
  return json({ok:true},sessionCookie(token,SESSION_MS/1000));
}

export async function authenticate(request, env) {
  config(request, env);
  const token = readSession(request);
  if (!token) throw new ReviewError(401, 'Sign in with your passkey.');
  const session = await env.DB.prepare(`
    SELECT s.owner FROM auth_sessions s JOIN passkey_credentials p ON p.owner=s.owner
    JOIN auth_security g ON g.owner=s.owner AND g.generation=s.generation
    WHERE s.token_hash=? AND s.expires_at>?
  `).bind(await digest(token), Date.now()).first();
  if (!session || session.owner !== 'owner') throw new ReviewError(401, 'Sign in with your passkey.');
  return { id: 'owner', name: 'Owner' };
}

export async function authStatus(request, env) {
  config(request, env);
  const enrolled = Boolean(await credential(env));
  let authenticated = false;
  try { await authenticate(request, env); authenticated = true; }
  catch (error) { if (!(error instanceof ReviewError) || error.status !== 401) throw error; }
  return { enrolled, authenticated };
}

export async function handleAuth(request, env, path, body = {}) {
  const { origin, rpID } = config(request, env, true);
  if (request.method !== 'POST') throw new ReviewError(405, 'Use POST for sign-in actions.');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ReviewError(400, 'Request body must be an object.');

  if (path === '/api/auth/register/options') {
    await noOwner(env);
    const setupHash = await setupAuthority(env, body);
    const sourceHash = await requestSource(request);
    await rateLimit(env, sourceHash, Date.now());
    const options = await generateRegistrationOptions({
      rpName: 'Trade Review', rpID, userName: 'Owner', userDisplayName: 'Owner',
      userID: crypto.getRandomValues(new Uint8Array(32)), timeout: CHALLENGE_MS,
      attestationType: 'none', supportedAlgorithmIDs: [-7],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
    });
    return challenge(env, 'register', options, sourceHash, setupHash);
  }

  if (path === '/api/auth/register/verify') {
    await noOwner(env);
    const setupHash = await setupAuthority(env, body);
    const stored = await consumeChallenge(env, body, 'register');
    if (stored.setup_hash !== setupHash) throw new ReviewError(400, 'Setup changed. Start setup again.');
    requireTopLevelCeremony(body.response);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: body.response, expectedChallenge: stored.challenge,
        expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        supportedAlgorithmIDs: [-7]
      });
    } catch { throw new ReviewError(400, 'Passkey registration could not be verified.'); }
    if (!verification.verified || !verification.registrationInfo) throw new ReviewError(400, 'Passkey registration could not be verified.');
    const passkey = verification.registrationInfo.credential;
    const result = await env.DB.prepare(`
      INSERT INTO passkey_credentials (owner, credential_id, public_key, user_handle, counter, transports, created_at)
      SELECT 'owner', ?, ?, ?, ?, ?, ? FROM auth_security WHERE owner='owner' AND generation=? ON CONFLICT(owner) DO NOTHING RETURNING owner
    `).bind(passkey.id, b64(passkey.publicKey), stored.user_handle, passkey.counter, JSON.stringify(passkey.transports ?? []), Date.now(),stored.generation).first();
    if (!result) throw new ReviewError(409, 'A passkey is already enrolled. Sign in with it.');
    await env.DB.prepare("DELETE FROM auth_challenges WHERE kind='register'").run();
    return createSession(env,{generation:stored.generation,credentialId:passkey.id});
  }

  if (path === '/api/auth/login/options') {
    const keys = await credentials(env);
    if (!keys.length) throw new ReviewError(409, 'Set up your passkey first.');
    const sourceHash = await requestSource(request);
    await rateLimit(env, sourceHash, Date.now());
    const options = await generateAuthenticationOptions({
      rpID, timeout: CHALLENGE_MS, userVerification: 'required',
      allowCredentials: keys.map(passkey=>({id:passkey.credential_id,transports:JSON.parse(passkey.transports)}))
    });
    return challenge(env, 'login', options, sourceHash);
  }

  if (path === '/api/auth/login/verify') {
    const stored = await consumeChallenge(env, body, 'login');
    const passkey = await credential(env,body.response?.id);
    if (!passkey || passkey.generation!==stored.generation || body.response.id !== passkey.credential_id || (body.response.response?.userHandle != null && body.response.response.userHandle !== passkey.user_handle)) {
      throw new ReviewError(400, 'Passkey sign-in could not be verified.');
    }
    requireTopLevelCeremony(body.response);
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: body.response, expectedChallenge: stored.challenge,
        expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: passkey.credential_id, publicKey: unb64(passkey.public_key), counter: passkey.counter, transports: JSON.parse(passkey.transports) }
      });
    } catch { throw new ReviewError(400, 'Passkey sign-in could not be verified.'); }
    if (!verification.verified) throw new ReviewError(400, 'Passkey sign-in could not be verified.');
    // A concurrent assertion cannot move a nonzero signature counter backwards.
    const table=passkey.storage==='backup'?'passkey_backups':'passkey_credentials';
    const updated = await env.DB.prepare(`UPDATE ${table} SET counter=? WHERE owner='owner' AND credential_id=? AND counter=? AND EXISTS(SELECT 1 FROM auth_security WHERE owner='owner' AND generation=?) RETURNING owner`)
      .bind(verification.authenticationInfo.newCounter,passkey.credential_id,passkey.counter,stored.generation).first();
    if (!updated) throw new ReviewError(400, 'Passkey state changed. Sign in again.');
    return createSession(env,{generation:stored.generation,credentialId:passkey.credential_id});
  }

  if(path==='/api/auth/passkeys/list') {
    await authenticate(request,env);
    const keys=await credentials(env);
    const recovery=await env.DB.prepare("SELECT created_at FROM auth_recovery WHERE owner='owner' AND claim_id IS NULL").first();
    return json({credentials:keys.map(k=>({id:k.credential_id,createdAt:new Date(k.created_at).toISOString(),primary:k.storage==='primary'})),recoveryConfigured:Boolean(recovery)});
  }
  if(path==='/api/auth/passkeys/add/options') {
    const authority=await recentSession(request,env),keys=await credentials(env);
    if(keys.length>=5)throw new ReviewError(409,'Five passkeys are already enrolled. Revoke an unused passkey first.');
    const source=await requestSource(request);await rateLimit(env,source,Date.now());
    const options=await generateRegistrationOptions({rpName:'Trade Review',rpID,userName:'Owner',userDisplayName:'Owner',userID:unb64(keys[0].user_handle),timeout:CHALLENGE_MS,attestationType:'none',supportedAlgorithmIDs:[-7],authenticatorSelection:{residentKey:'required',userVerification:'required'},excludeCredentials:keys.map(k=>({id:k.credential_id,transports:JSON.parse(k.transports)}))});
    return challenge(env,'register',options,source,'session:'+authority.sessionHash);
  }
  if(path==='/api/auth/passkeys/add/verify') {
    const authority=await recentSession(request,env),stored=await consumeChallenge(env,body,'register');
    if(stored.setup_hash!=='session:'+authority.sessionHash||stored.generation!==authority.generation)throw new ReviewError(403,'Sign in again and restart backup passkey enrollment.');
    const key=await registeredCredential(body.response,stored,origin,rpID);
    const added=await env.DB.prepare(`INSERT INTO passkey_backups(credential_id,owner,public_key,user_handle,counter,transports,created_at)
      SELECT ?,'owner',?,?,?,?,? WHERE (SELECT COUNT(*) FROM passkey_backups)<4
      AND NOT EXISTS(SELECT 1 FROM passkey_credentials WHERE credential_id=?) AND ${sessionFence}
      ON CONFLICT(credential_id) DO NOTHING RETURNING credential_id`).bind(key.id,b64(key.publicKey),stored.user_handle,key.counter,JSON.stringify(key.transports??[]),Date.now(),key.id,...sessionArgs(authority,Date.now())).first();
    if(!added)throw new ReviewError(409,'This passkey is already enrolled or the passkey limit was reached.');
    return json({ok:true});
  }
  if(path==='/api/auth/passkeys/revoke') {
    const authority=await recentSession(request,env);
    if(typeof body.credentialId!=='string'||body.credentialId.length>1024)throw new ReviewError(400,'Choose an enrolled passkey.');
    const keys=await credentials(env),key=keys.find(k=>k.credential_id===body.credentialId);
    if(!key)throw new ReviewError(404,'Passkey is not enrolled.');
    if(keys.length===1)throw new ReviewError(409,'Add a backup passkey before removing the last passkey.');
    const mutationId=randomToken(),next=keys.find(k=>k.storage==='backup'),primary=key.storage==='primary';
    const target=primary?"EXISTS(SELECT 1 FROM passkey_credentials WHERE owner='owner' AND credential_id=?) AND EXISTS(SELECT 1 FROM passkey_backups WHERE owner='owner' AND credential_id=?)":"EXISTS(SELECT 1 FROM passkey_backups WHERE owner='owner' AND credential_id=?) AND EXISTS(SELECT 1 FROM passkey_credentials WHERE owner='owner')";
    const statements=[env.DB.prepare(`UPDATE auth_security SET generation=generation+1,mutation_id=? WHERE owner='owner' AND generation=? AND ${sessionFence} AND ${target}`)
      .bind(mutationId,authority.generation,...sessionArgs(authority,Date.now()),key.credential_id,...(primary?[next.credential_id]:[]))];
    if(primary) {
      // Copy the live database row inside the transaction. A concurrent valid
      // assertion must never lose its advanced counter during promotion.
      statements.push(env.DB.prepare(`UPDATE passkey_credentials SET (credential_id,public_key,user_handle,counter,transports,created_at)=
        (SELECT credential_id,public_key,user_handle,counter,transports,created_at FROM passkey_backups WHERE owner='owner' AND credential_id=?)
        WHERE owner='owner' AND credential_id=? AND ${mutationFence}`).bind(next.credential_id,key.credential_id,mutationId));
      statements.push(env.DB.prepare(`DELETE FROM passkey_backups WHERE owner='owner' AND credential_id=? AND ${mutationFence}`).bind(next.credential_id,mutationId));
    } else statements.push(env.DB.prepare(`DELETE FROM passkey_backups WHERE owner='owner' AND credential_id=? AND ${mutationFence}`).bind(key.credential_id,mutationId));
    statements.push(env.DB.prepare(`DELETE FROM auth_sessions WHERE owner='owner' AND ${mutationFence}`).bind(mutationId));
    statements.push(env.DB.prepare(`DELETE FROM auth_challenges WHERE ${mutationFence}`).bind(mutationId));
    const results=await env.DB.batch(statements);
    if(results[0].meta.changes!==1||results[1].meta.changes!==1)throw new ReviewError(409,'Passkey state changed. Sign in again to check it.');
    return json({ok:true},sessionCookie('',0));
  }
  if(path==='/api/auth/recovery/create') {
    const authority=await recentSession(request,env),recoveryCode=randomToken(),tokenHash=await digest(recoveryCode),at=Date.now();
    const saved=await env.DB.prepare(`INSERT INTO auth_recovery(owner,token_hash,created_at,claim_id)
      SELECT 'owner',?,?,NULL WHERE ${sessionFence}
      ON CONFLICT(owner) DO UPDATE SET token_hash=excluded.token_hash,created_at=excluded.created_at,claim_id=NULL RETURNING token_hash`)
      .bind(tokenHash,at,...sessionArgs(authority,at)).first();
    if(!saved)throw new ReviewError(403,'Sign in again before changing account recovery.');
    return json({ok:true,recoveryCode});
  }
  if(path==='/api/auth/recovery/options') {
    const source=await requestSource(request);await rateLimit(env,source,Date.now());
    const tokenHash=await recoveryAuthority(env,body),primary=await credential(env);
    if(!primary)throw new ReviewError(409,'Set up your passkey first.');
    const options=await generateRegistrationOptions({rpName:'Trade Review',rpID,userName:'Owner',userDisplayName:'Owner',userID:unb64(primary.user_handle),timeout:CHALLENGE_MS,attestationType:'none',supportedAlgorithmIDs:[-7],authenticatorSelection:{residentKey:'required',userVerification:'required'}});
    return challenge(env,'register',options,source,'recovery:'+tokenHash);
  }
  if(path==='/api/auth/recovery/verify') {
    const source=await requestSource(request);await rateLimit(env,source,Date.now());
    const tokenHash=await recoveryAuthority(env,body),stored=await consumeChallenge(env,body,'register');
    if(stored.setup_hash!=='recovery:'+tokenHash)throw new ReviewError(403,'Recovery changed. Start again with the current recovery code.');
    const key=await registeredCredential(body.response,stored,origin,rpID),claimId=randomToken();
    const exists="EXISTS(SELECT 1 FROM auth_recovery WHERE owner='owner' AND token_hash=? AND claim_id=?)";
    const claimed=`${exists} AND ${mutationFence}`,claimArgs=[tokenHash,claimId,claimId];
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE auth_recovery SET claim_id=? WHERE owner='owner' AND token_hash=? AND claim_id IS NULL AND EXISTS(SELECT 1 FROM passkey_credentials WHERE owner='owner')").bind(claimId,tokenHash),
      env.DB.prepare(`UPDATE auth_security SET generation=generation+1,mutation_id=? WHERE owner='owner' AND ${exists}`).bind(claimId,tokenHash,claimId),
      env.DB.prepare(`UPDATE passkey_credentials SET credential_id=?,public_key=?,user_handle=?,counter=?,transports=?,created_at=? WHERE owner='owner' AND ${claimed}`).bind(key.id,b64(key.publicKey),stored.user_handle,key.counter,JSON.stringify(key.transports??[]),Date.now(),...claimArgs),
      env.DB.prepare(`DELETE FROM passkey_backups WHERE owner='owner' AND ${claimed}`).bind(...claimArgs),
      env.DB.prepare(`DELETE FROM auth_sessions WHERE owner='owner' AND ${claimed}`).bind(...claimArgs),
      env.DB.prepare(`DELETE FROM auth_challenges WHERE ${claimed}`).bind(...claimArgs),
      env.DB.prepare(`DELETE FROM auth_recovery WHERE owner='owner' AND token_hash=? AND claim_id=? AND ${mutationFence}`).bind(tokenHash,claimId,claimId)
    ]);
    if(result[0].meta.changes!==1||result[1].meta.changes!==1||result[2].meta.changes!==1)throw new ReviewError(403,'Recovery code was already used. Sign in with your current passkey.');
    const security=await env.DB.prepare("SELECT generation FROM auth_security WHERE owner='owner' AND mutation_id=?").bind(claimId).first();
    if(!security)throw new ReviewError(409,'Account security changed again. Sign in with your current passkey.');
    return createSession(env,{generation:security.generation,credentialId:key.id});
  }
  if(path==='/api/auth/logout-all') {
    const authority=await sessionAuthority(request,env),mutationId=randomToken();
    const results=await env.DB.batch([
      env.DB.prepare(`UPDATE auth_security SET generation=generation+1,mutation_id=? WHERE owner='owner' AND generation=? AND ${sessionFence}`).bind(mutationId,authority.generation,...sessionArgs(authority,Date.now(),SESSION_MS)),
      env.DB.prepare(`DELETE FROM auth_sessions WHERE owner='owner' AND ${mutationFence}`).bind(mutationId),
      env.DB.prepare(`DELETE FROM auth_challenges WHERE ${mutationFence}`).bind(mutationId)
    ]);
    if(results[0].meta.changes!==1)throw new ReviewError(401,'Sign in with your passkey.');
    return json({ok:true},sessionCookie('',0));
  }

  if (path === '/api/auth/logout') {
    const token = readSession(request);
    if (token) await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash=?').bind(await digest(token)).run();
    return json({ ok: true }, sessionCookie('', 0));
  }

  throw new ReviewError(404, 'Sign-in endpoint not found.');
}
