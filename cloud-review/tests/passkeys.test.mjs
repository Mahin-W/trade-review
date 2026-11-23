import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { authStatus, authenticate, handleAuth } from '../src/passkeys.mjs';
import { authenticator, fixture, origin, setupToken, hash } from './passkey-fixture.mjs';

const route = path => `/api/auth/${path}`;
async function call(f, path, body = {}, headers = {}) { return handleAuth(f.request(route(path), headers), f.env, route(path), body); }
async function options(f, kind, headers = {}) { return (await call(f, `${kind}/options`, kind === 'register' ? { setupToken } : {}, headers)).json(); }
async function enroll(f, device = null, overrides = {}) {
  device ??= await authenticator();
  const ceremony = await options(f, 'register');
  const response = await device.register(ceremony.options, overrides);
  const result = await call(f, 'register/verify', { ...ceremony, response, setupToken });
  return { device, result, cookie: result.headers.get('set-cookie').split(';')[0], ceremony, response };
}
async function rejectStatus(fn, status) { return assert.rejects(fn, e => e.status === status); }

test('first enrollment requires a valid setup secret and requests resident UV passkeys', async t => {
  const f = await fixture(t);
  assert.deepEqual(await authStatus(f.request('/api/auth/status'), f.env), { enrolled: false, authenticated: false });
  await rejectStatus(() => call(f, 'register/options'), 403);
  await rejectStatus(() => call(f, 'register/options', { setupToken: 'wrong' }), 403);
  const generated = await options(f, 'register');
  assert.equal(generated.options.rp.id, new URL(origin).hostname);
  assert.equal(generated.options.authenticatorSelection.userVerification, 'required');
  assert.equal(generated.options.authenticatorSelection.residentKey, 'required');
  assert.equal(typeof generated.challengeId, 'string');
});

test('real ES256 passkey registration creates only a hashed secure 24-hour session', async t => {
  const f = await fixture(t);
  const { result, cookie } = await enroll(f);
  assert.equal(result.status, 200);
  const header = result.headers.get('set-cookie');
  for (const flag of ['__Host-trade_session=', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=86400']) assert.ok(header.includes(flag), flag);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await authenticate(f.request('/api/proposals', { cookie }), f.env), { id: 'owner', name: 'Owner' });
  assert.deepEqual(await authStatus(f.request('/api/auth/status', { cookie }), f.env), { enrolled: true, authenticated: true });
  const row = f.sqlite.prepare('SELECT * FROM auth_sessions').get();
  const token = cookie.split('=')[1];
  assert.notEqual(row.token_hash, token);
  assert.equal(row.token_hash, Buffer.from(await hash(token)).toString('hex'));
  assert.equal(row.expires_at - row.created_at, 86400000);
  await rejectStatus(() => options(f, 'register'), 409);
});

test('bootstrap authority is required again at completion and challenges cannot replay', async t => {
  const f = await fixture(t);
  const device = await authenticator();
  const ceremony = await options(f, 'register');
  const response = await device.register(ceremony.options);
  await rejectStatus(() => call(f, 'register/verify', { ...ceremony, response }), 403);
  await call(f, 'register/verify', { ...ceremony, response, setupToken });
  await rejectStatus(() => call(f, 'register/verify', { ...ceremony, response, setupToken }), 409);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passkey_credentials').get().n, 1);
});

test('two outstanding registrations cannot create two owners', async t => {
  const f = await fixture(t);
  const a = await authenticator(); const b = await authenticator();
  const first = await options(f, 'register'); const second = await options(f, 'register');
  const results = await Promise.allSettled([
    a.register(first.options).then(response => call(f, 'register/verify', { ...first, response, setupToken })),
    b.register(second.options).then(response => call(f, 'register/verify', { ...second, response, setupToken }))
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passkey_credentials').get().n, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 1);
});

for (const [name, overrides] of [
  ['different origin', { clientData: { origin: 'https://attacker.example' } }],
  ['different RP', { rpID: 'attacker.example' }],
  ['missing user verification', { flags: 0x41 }],
  ['different challenge', { clientData: { challenge: 'wrong' } }],
  ['cross-origin iframe', { clientData: { crossOrigin: true } }],
  ['unexpected top-level origin', { clientData: { topOrigin: 'https://attacker.example' } }]
]) test(`registration rejects ${name}`, async t => {
  const f = await fixture(t);
  await rejectStatus(() => enroll(f, null, overrides), 400);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passkey_credentials').get().n, 0);
});

test('challenge expires and setup rotation invalidates outstanding enrollment', async t => {
  const f = await fixture(t); const device = await authenticator();
  const first = await options(f, 'register');
  f.sqlite.prepare('UPDATE auth_challenges SET expires_at=0').run();
  await rejectStatus(async () => call(f, 'register/verify', { ...first, response: await device.register(first.options), setupToken }), 400);
  const second = await options(f, 'register');
  const newToken = setupToken + '-rotated';
  f.env.SETUP_TOKEN_HASH = Buffer.from(await hash(newToken)).toString('hex');
  await rejectStatus(async () => call(f, 'register/verify', { ...second, response: await device.register(second.options), setupToken: newToken }), 400);
});

test('real signed assertion authenticates, accepts synced zero counters and prevents replay', async t => {
  const f = await fixture(t); const { device } = await enroll(f);
  const ceremony = await options(f, 'login');
  assert.equal(ceremony.options.userVerification, 'required');
  const response = await device.login(ceremony.options);
  const result = await call(f, 'login/verify', { ...ceremony, response });
  const cookie = result.headers.get('set-cookie').split(';')[0];
  assert.equal((await authenticate(f.request('/private', { cookie }), f.env)).id, 'owner');
  await rejectStatus(() => call(f, 'login/verify', { ...ceremony, response }), 400);
});

for (const [name, overrides] of [
  ['different origin', { clientData: { origin: 'https://attacker.example' } }],
  ['different RP', { rpID: 'attacker.example' }],
  ['missing user verification', { flags: 0x01 }],
  ['different challenge', { clientData: { challenge: 'wrong' } }],
  ['different user handle', { userHandle: 'd3Jvbmc' }],
  ['cross-origin iframe without topOrigin', { clientData: { crossOrigin: true } }]
]) test(`login rejects ${name} and consumes that challenge`, async t => {
  const f = await fixture(t); const { device } = await enroll(f);
  const ceremony = await options(f, 'login');
  await rejectStatus(async () => call(f, 'login/verify', { ...ceremony, response: await device.login(ceremony.options, overrides) }), 400);
  await rejectStatus(async () => call(f, 'login/verify', { ...ceremony, response: await device.login(ceremony.options) }), 400);
});

test('forged signature and unknown credentials are rejected', async t => {
  const f = await fixture(t); const { device } = await enroll(f);
  const other = await authenticator(); const ceremony = await options(f, 'login');
  const response = await other.login(ceremony.options);
  await rejectStatus(() => call(f, 'login/verify', { ...ceremony, response }), 400);
  const next = await options(f, 'login');
  const forged = await other.login(next.options); forged.id = device.id; forged.rawId = device.id;
  await rejectStatus(() => call(f, 'login/verify', { ...next, response: forged }), 400);
});

test('positive authenticator counters must advance', async t => {
  const f = await fixture(t); const { device } = await enroll(f, null, { counter: 4 });
  const old = await options(f, 'login');
  await rejectStatus(async () => call(f, 'login/verify', { ...old, response: await device.login(old.options, { counter: 4 }) }), 400);
  const next = await options(f, 'login');
  await call(f, 'login/verify', { ...next, response: await device.login(next.options, { counter: 5 }) });
  assert.equal(f.sqlite.prepare('SELECT counter FROM passkey_credentials').get().counter, 5);
});

test('HTTP, mismatched Origin and malformed deployment origin fail closed', async t => {
  const f = await fixture(t);
  await rejectStatus(() => call(f, 'register/options', { setupToken }, { requestOrigin: 'https://attacker.example' }), 403);
  await rejectStatus(() => call(f, 'register/options', { setupToken }, { requestOrigin: 'null' }), 403);
  for (const bad of ['http://trade-review.example.com', origin + '/path', origin + '/', 'https://user:pass@trade-review.example.com']) {
    f.env.APP_ORIGIN = bad;
    await rejectStatus(() => call(f, 'register/options', { setupToken }), 503);
  }
  f.env.APP_ORIGIN = origin;
  const request = new Request('https://attacker.example/api/auth/register/options', { method: 'POST', headers: { Origin: origin } });
  await rejectStatus(() => handleAuth(request, f.env, route('register/options'), { setupToken }), 403);
});

test('expired, unknown and duplicate session cookies never authenticate; logout revokes', async t => {
  const f = await fixture(t); const { cookie } = await enroll(f);
  await rejectStatus(() => authenticate(f.request('/private'), f.env), 401);
  await rejectStatus(() => authenticate(f.request('/private', { cookie: '__Host-trade_session=' + 'a'.repeat(43) }), f.env), 401);
  await rejectStatus(() => authenticate(f.request('/private', { cookie: cookie + '; ' + cookie }), f.env), 401);
  const logout = await call(f, 'logout', {}, { cookie });
  assert.ok(logout.headers.get('set-cookie').includes('Max-Age=0'));
  await rejectStatus(() => authenticate(f.request('/private', { cookie }), f.env), 401);
  assert.equal((await call(f, 'logout')).status, 200);
});

test('sessions expire at 24 hours even if a browser retains the cookie', async t => {
  const f = await fixture(t); const { cookie } = await enroll(f);
  f.sqlite.prepare('UPDATE auth_sessions SET expires_at=0').run();
  await rejectStatus(() => authenticate(f.request('/private', { cookie }), f.env), 401);
  assert.deepEqual(await authStatus(f.request('/api/auth/status', { cookie }), f.env), { enrolled: true, authenticated: false });
});

test('a source flooding pending challenges is blocked while another source can sign in', async t => {
  const f = await fixture(t); await enroll(f);
  const attacker = { clientIP: '203.0.113.1' };
  for (let i = 0; i < 8; i++) await options(f, 'login', attacker);
  for (let i = 0; i < 40; i++) await rejectStatus(() => options(f, 'login', attacker), 429);
  const legitimate = await options(f, 'login', { clientIP: '203.0.113.2' });
  assert.ok(legitimate.challengeId);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_challenges').get().n, 9);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_rate_limits').get().n, 1);
});

test('missing setup configuration cannot bootstrap ownership', async t => {
  const f = await fixture(t); delete f.env.SETUP_TOKEN_HASH;
  await rejectStatus(() => call(f, 'register/options', { setupToken }), 503);
});

test('concurrent assertions cannot overwrite a newer positive counter', async t => {
  const f = await fixture(t); const { device } = await enroll(f, null, { counter: 1 });
  const a = await options(f, 'login'); const b = await options(f, 'login');
  const responseA = await device.login(a.options, { counter: 2 });
  const responseB = await device.login(b.options, { counter: 3 });
  const originalPrepare = f.env.DB.prepare;
  let waiting = 0; let release;
  const barrier = new Promise(resolve => { release = resolve; });
  f.env.DB.prepare = sql => {
    const statement = originalPrepare(sql);
    if (sql.includes('FROM passkey_credentials') && sql.includes("AS storage")) {
      const first = statement.first;
      statement.first = async () => {
        const row = await first();
        if (++waiting === 2) release();
        await barrier;
        return row;
      };
    }
    return statement;
  };
  const results = await Promise.allSettled([
    call(f, 'login/verify', { ...a, response: responseA }),
    call(f, 'login/verify', { ...b, response: responseB })
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && result.reason.status === 400).length, 1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 2);
});

test('sessions stay bounded and oldest cookies are revoked', async t => {
  const f = await fixture(t); const { device, cookie } = await enroll(f);
  let latest;
  for (let i = 0; i < 11; i++) {
    const ceremony = await options(f, 'login', { clientIP: `203.0.113.${i + 1}` });
    latest = await call(f, 'login/verify', { ...ceremony, response: await device.login(ceremony.options) });
  }
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 10);
  await rejectStatus(() => authenticate(f.request('/private', { cookie }), f.env), 401);
  const lastCookie = latest.headers.get('set-cookie').split(';')[0];
  assert.equal((await authenticate(f.request('/private', { cookie: lastCookie }), f.env)).id, 'owner');
});

test('per-source pending challenge cap survives rate resets and expired rows are reclaimed', async t => {
  const f = await fixture(t); await enroll(f);
  for (let i = 0; i < 8; i++) await options(f, 'login');
  f.sqlite.prepare('UPDATE auth_rate_limits SET window_start=0').run();
  await rejectStatus(() => options(f, 'login'), 429);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_challenges').get().n, 8);
  f.sqlite.prepare('UPDATE auth_challenges SET expires_at=0').run();
  f.sqlite.prepare('UPDATE auth_source_limits SET window_start=0').run();
  await options(f, 'login');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_challenges').get().n, 1);
});

test('one source cannot spend the global rate allowance by consuming its challenges', async t => {
  const f = await fixture(t); const { device } = await enroll(f);
  const attacker = { clientIP: '203.0.113.5' };
  for (let i = 0; i < 10; i++) {
    const ceremony = await options(f, 'login', attacker);
    const bad = await device.login(ceremony.options, { clientData: { challenge: 'wrong' } });
    await rejectStatus(() => call(f, 'login/verify', { ...ceremony, response: bad }, attacker), 400);
  }
  await rejectStatus(() => options(f, 'login', attacker), 429);
  assert.ok((await options(f, 'login', { clientIP: '203.0.113.6' })).challengeId);
});

test('missing Cloudflare IP shares a fallback bucket and ignores spoofable forwarding headers', async t => {
  const f = await fixture(t); await enroll(f);
  for (let i = 0; i < 8; i++) await options(f, 'login', { clientIP: null, forwardedFor: `203.0.113.${i}` });
  await rejectStatus(() => options(f, 'login', { clientIP: null, forwardedFor: '203.0.113.99' }), 429);
  assert.ok((await options(f, 'login', { clientIP: '203.0.113.9' })).challengeId);
});

test('global challenge storage remains bounded across many independently admitted sources', async t => {
  const f = await fixture(t); await enroll(f);
  for (let source = 0; source < 32; source++) {
    f.sqlite.prepare('UPDATE auth_rate_limits SET window_start=0').run();
    for (let attempt = 0; attempt < 8; attempt++) await options(f, 'login', { clientIP: `203.0.113.${source + 1}` });
  }
  await rejectStatus(() => options(f, 'login', { clientIP: '203.0.113.100' }), 429);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_challenges').get().n, 256);
});

test('source-rate storage stays bounded and expired source buckets are reclaimed', async t => {
  const f = await fixture(t); await enroll(f);
  for (let source = 0; source < 255; source++) {
    if (source % 100 === 0) f.sqlite.prepare('UPDATE auth_rate_limits SET window_start=0').run();
    await options(f, 'login', { clientIP: `203.0.113.${source}` });
  }
  await rejectStatus(() => options(f, 'login', { clientIP: '198.51.100.200' }), 429);
  const rows = f.sqlite.prepare('SELECT source_hash FROM auth_source_limits').all();
  assert.equal(rows.length, 256);
  assert.ok(rows.every(row => /^[a-f0-9]{64}$/.test(row.source_hash)));
  f.sqlite.prepare('UPDATE auth_source_limits SET window_start=0').run();
  await options(f, 'login', { clientIP: '198.51.100.200' });
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_source_limits').get().n, 1);
});

test('a global request ceiling still bounds distributed admission', async t => {
  const f = await fixture(t); await enroll(f);
  for (let source = 0; source < 119; source++) await options(f, 'login', { clientIP: `203.0.113.${source}` });
  await rejectStatus(() => options(f, 'login', { clientIP: '198.51.100.250' }), 429);
  assert.equal(f.sqlite.prepare('SELECT attempts FROM auth_rate_limits').get().attempts, 120);
});

test('authentication challenge expiry and ceremony type are enforced', async t => {
  const f = await fixture(t); const { device } = await enroll(f);
  const ceremony = await options(f, 'login');
  f.sqlite.prepare('UPDATE auth_challenges SET expires_at=0').run();
  await rejectStatus(async () => call(f, 'login/verify', { ...ceremony, response: await device.login(ceremony.options) }), 400);
  const wrongKind = await options(f, 'login');
  f.sqlite.prepare("UPDATE auth_challenges SET kind='register'").run();
  await rejectStatus(async () => call(f, 'login/verify', { ...wrongKind, response: await device.login(wrongKind.options) }), 400);
});

test('owner can enroll a backup passkey and revoke the original without retaining old sessions',async t=>{
 const f=await fixture(t),first=await enroll(f),backup=await authenticator();
 await rejectStatus(()=>call(f,'passkeys/add/options'),401);
 const c=await(await call(f,'passkeys/add/options',{}, {cookie:first.cookie})).json();
 const response=await backup.register(c.options);
 await call(f,'passkeys/add/verify',{challengeId:c.challengeId,response},{cookie:first.cookie});
 const list=await(await call(f,'passkeys/list',{}, {cookie:first.cookie})).json();
 assert.equal(list.credentials.length,2);
 const login=await options(f,'login');
 assert.equal(login.options.allowCredentials.length,2);
 const signed=await call(f,'login/verify',{challengeId:login.challengeId,response:await backup.login(login.options)});
 const cookie=signed.headers.get('set-cookie').split(';')[0];
 await call(f,'passkeys/revoke',{credentialId:first.device.id},{cookie});
 await rejectStatus(()=>authenticate(f.request('/api/session',{cookie}),f.env),401);
 const after=await options(f,'login');assert.deepEqual(after.options.allowCredentials.map(c=>c.id),[backup.id]);
 await rejectStatus(()=>call(f,'login/verify',{challengeId:after.challengeId,response:first.response}),400);
});

test('passkey management requires recent authentication and cannot remove the final credential',async t=>{
 const f=await fixture(t),first=await enroll(f);
 await rejectStatus(()=>call(f,'passkeys/revoke',{credentialId:first.device.id},{cookie:first.cookie}),409);
 f.sqlite.prepare('UPDATE auth_sessions SET created_at=?').run(Date.now()-6*60000);
 await rejectStatus(()=>call(f,'passkeys/add/options',{}, {cookie:first.cookie}),403);
 await rejectStatus(()=>call(f,'recovery/create',{}, {cookie:first.cookie}),403);
});

test('recovery code is hashed, single use, rotates passkeys and revokes every session',async t=>{
 const f=await fixture(t),first=await enroll(f),replacement=await authenticator();
 const {recoveryCode}=await(await call(f,'recovery/create',{}, {cookie:first.cookie})).json();
 assert.match(recoveryCode,/^[A-Za-z0-9_-]{43}$/);
 const record=f.sqlite.prepare('SELECT * FROM auth_recovery').get();
 assert.equal(record.token_hash,Buffer.from(await hash(recoveryCode)).toString('hex'));
 assert.ok(!JSON.stringify(record).includes(recoveryCode));
 await rejectStatus(()=>call(f,'recovery/options',{recoveryCode:'x'.repeat(43)}),403);
 const c=await(await call(f,'recovery/options',{recoveryCode})).json();
 const response=await replacement.register(c.options);
 const restored=await call(f,'recovery/verify',{recoveryCode,challengeId:c.challengeId,response});
 assert.equal((await restored.json()).ok,true);
 await rejectStatus(()=>authenticate(f.request('/api/session',{cookie:first.cookie}),f.env),401);
 await rejectStatus(()=>call(f,'recovery/options',{recoveryCode}),403);
 const login=await options(f,'login');assert.deepEqual(login.options.allowCredentials.map(x=>x.id),[replacement.id]);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM auth_recovery').get().n,0);
});

test('logout all revokes every active owner session',async t=>{
 const f=await fixture(t),first=await enroll(f);
 await call(f,'logout-all',{}, {cookie:first.cookie});
 await rejectStatus(()=>authenticate(f.request('/api/session',{cookie:first.cookie}),f.env),401);
});

async function backupKey(f,cookie,{counter=0}={}){
 const device=await authenticator(),ceremony=await(await call(f,'passkeys/add/options',{}, {cookie})).json();
 await call(f,'passkeys/add/verify',{challengeId:ceremony.challengeId,response:await device.register(ceremony.options,{counter})},{cookie});return device;
}
function pauseSql(f,match){
 const original=f.env.DB.prepare;let entered,release,used=false;
 const at=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 f.env.DB.prepare=sql=>{const statement=original(sql);if(match(sql))for(const method of ['first','run']){const execute=statement[method];statement[method]=async()=>{if(!used){used=true;entered();await gate;}return execute();};}return statement;};
 return {at,release,restore(){f.env.DB.prepare=original;}};
}
function pauseBatch(f){
 const original=f.env.DB.batch;let entered,release,used=false;
 const at=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 f.env.DB.batch=async statements=>{if(!used){used=true;entered();await gate;}return original(statements);};
 return {at,release,restore(){f.env.DB.batch=original;}};
}

test('a login paused before session insertion cannot recreate authority after logout-all or key revocation',async t=>{
 for(const action of ['logout-all','revoke','recovery']){
  const f=await fixture(t),first=await enroll(f);if(action==='revoke')await backupKey(f,first.cookie);
  let recoveryInput;if(action==='recovery'){const {recoveryCode}=await(await call(f,'recovery/create',{}, {cookie:first.cookie})).json();const restore=await(await call(f,'recovery/options',{recoveryCode})).json(),replacement=await authenticator();recoveryInput={recoveryCode,challengeId:restore.challengeId,response:await replacement.register(restore.options)};}
  const c=await options(f,'login'),response=await first.device.login(c.options),barrier=pauseSql(f,sql=>sql.includes('INSERT INTO auth_sessions'));
  const pending=call(f,'login/verify',{challengeId:c.challengeId,response}).then(value=>({value}),error=>({error}));
  await barrier.at;
  if(action==='revoke')await call(f,'passkeys/revoke',{credentialId:first.device.id},{cookie:first.cookie});else if(action==='recovery')await call(f,'recovery/verify',recoveryInput);else await call(f,'logout-all',{}, {cookie:first.cookie});
  barrier.release();const result=await pending;barrier.restore();
  assert.ok(result.error,'An assertion verified before invalidation must not issue a later session');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n,action==='recovery'?1:0);
 }
});
test('backup enrollment cannot commit after its recent authorizing session is revoked',async t=>{
 const f=await fixture(t),first=await enroll(f),backup=await authenticator(),c=await(await call(f,'passkeys/add/options',{}, {cookie:first.cookie})).json();
 const response=await backup.register(c.options),barrier=pauseSql(f,sql=>sql.includes('INSERT INTO passkey_backups'));
 const pending=call(f,'passkeys/add/verify',{challengeId:c.challengeId,response},{cookie:first.cookie}).then(value=>({value}),error=>({error}));
 await barrier.at;await call(f,'logout-all',{}, {cookie:first.cookie});barrier.release();const result=await pending;barrier.restore();
 assert.ok(result.error);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passkey_backups').get().n,0);
});
test('recovery-code rotation cannot commit after its authorizing session is revoked',async t=>{
 const f=await fixture(t),first=await enroll(f),barrier=pauseSql(f,sql=>sql.includes('INSERT INTO auth_recovery'));
 const pending=call(f,'recovery/create',{}, {cookie:first.cookie}).then(value=>({value}),error=>({error}));
 await barrier.at;await call(f,'logout-all',{}, {cookie:first.cookie});barrier.release();const result=await pending;barrier.restore();
 assert.ok(result.error);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_recovery').get().n,0);
});
test('stale-session revocation cannot mutate keys after a concurrent logout-all commits',async t=>{
 const f=await fixture(t),first=await enroll(f);await backupKey(f,first.cookie);const barrier=pauseBatch(f);
 const pending=call(f,'passkeys/revoke',{credentialId:first.device.id},{cookie:first.cookie}).then(value=>({value}),error=>({error}));
 await barrier.at;await call(f,'logout-all',{}, {cookie:first.cookie});barrier.release();const result=await pending;barrier.restore();
 assert.ok(result.error);assert.equal(f.sqlite.prepare('SELECT credential_id FROM passkey_credentials').get().credential_id,first.device.id);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passkey_backups').get().n,1);
});
test('primary promotion copies the live backup counter after a concurrent valid assertion',async t=>{
 const f=await fixture(t),first=await enroll(f),backup=await backupKey(f,first.cookie,{counter:4}),c=await options(f,'login'),signed=await backup.login(c.options,{counter:5});
 const barrier=pauseBatch(f),pending=call(f,'passkeys/revoke',{credentialId:first.device.id},{cookie:first.cookie});
 await barrier.at;await call(f,'login/verify',{challengeId:c.challengeId,response:signed});barrier.release();await pending;barrier.restore();
 const promoted=f.sqlite.prepare('SELECT credential_id,counter FROM passkey_credentials').get();assert.equal(promoted.credential_id,backup.id);assert.equal(promoted.counter,5);
});
test('simultaneous recovery attempts consume one code once and issue only the winning generation session',async t=>{
 const f=await fixture(t),first=await enroll(f),{recoveryCode}=await(await call(f,'recovery/create',{}, {cookie:first.cookie})).json();
 const a=await(await call(f,'recovery/options',{recoveryCode})).json(),b=await(await call(f,'recovery/options',{recoveryCode})).json(),one=await authenticator(),two=await authenticator();
 const responses=await Promise.all([one.register(a.options),two.register(b.options)]),original=f.env.DB.batch;
 let arrived=0,release;const gate=new Promise(resolve=>{release=resolve;});
 f.env.DB.batch=async statements=>{if(++arrived===2)release();await gate;return original(statements);};
 const results=await Promise.allSettled([call(f,'recovery/verify',{recoveryCode,challengeId:a.challengeId,response:responses[0]}),call(f,'recovery/verify',{recoveryCode,challengeId:b.challengeId,response:responses[1]})]);f.env.DB.batch=original;
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.status===403).length,1);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_recovery').get().n,0);assert.equal(f.sqlite.prepare('SELECT generation FROM auth_security').get().generation,1);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE generation=1').get().n,1);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n,1);
 await rejectStatus(()=>authenticate(f.request('/api/session',{cookie:first.cookie}),f.env),401);
});
test('recovery transaction failure rolls back its generation, consumed code and key/session replacements',async t=>{
 const f=await fixture(t),first=await enroll(f),{recoveryCode}=await(await call(f,'recovery/create',{}, {cookie:first.cookie})).json();
 const c=await(await call(f,'recovery/options',{recoveryCode})).json(),replacement=await authenticator(),response=await replacement.register(c.options),original=f.env.DB.prepare;
 f.env.DB.prepare=sql=>{const statement=original(sql);if(sql.startsWith('UPDATE passkey_credentials SET credential_id'))statement.run=async()=>{throw Error('synthetic storage failure');};return statement;};
 await assert.rejects(call(f,'recovery/verify',{recoveryCode,challengeId:c.challengeId,response}),/synthetic storage failure/);f.env.DB.prepare=original;
 assert.equal(f.sqlite.prepare('SELECT generation FROM auth_security').get().generation,0);assert.equal(f.sqlite.prepare('SELECT claim_id FROM auth_recovery').get().claim_id,null);
 assert.equal(f.sqlite.prepare('SELECT credential_id FROM passkey_credentials').get().credential_id,first.device.id);
 assert.deepEqual(await authenticate(f.request('/api/session',{cookie:first.cookie}),f.env),{id:'owner',name:'Owner'});
 assert.equal((await call(f,'recovery/options',{recoveryCode})).status,200);
});
test('generation migration preserves an existing enrolled owner and unexpired session byte-for-byte',async t=>{
 const f=await fixture(t,{beforeMigration:'0016'}),at=Date.now(),raw='a'.repeat(43),tokenHash=Buffer.from(await hash(raw)).toString('hex');
 f.sqlite.prepare("INSERT INTO passkey_credentials(owner,credential_id,public_key,user_handle,counter,transports,created_at) VALUES('owner','existing-credential','fixture-public-key','fixture-user-handle',7,'[]',?)").run(at);
 f.sqlite.prepare("INSERT INTO auth_sessions(token_hash,owner,created_at,expires_at) VALUES(?,'owner',?,?)").run(tokenHash,at,at+86400000);
 const before=f.sqlite.prepare('SELECT * FROM passkey_credentials').get();
 f.sqlite.exec(readFileSync(new URL('../migrations/0016_owner_recovery.sql',import.meta.url),'utf8'));
 assert.deepEqual(f.sqlite.prepare('SELECT * FROM passkey_credentials').get(),before);assert.equal(f.sqlite.prepare('SELECT generation FROM auth_sessions').get().generation,0);
 const cookie='__Host-trade_session='+raw;assert.deepEqual(await authenticate(f.request('/api/session',{cookie}),f.env),{id:'owner',name:'Owner'});
 await call(f,'logout-all',{}, {cookie});await rejectStatus(()=>authenticate(f.request('/api/session',{cookie}),f.env),401);
 assert.equal(f.sqlite.prepare('SELECT generation FROM auth_security').get().generation,1);
 assert.throws(()=>f.sqlite.prepare('UPDATE auth_security SET generation=0').run(),/cannot regress/);
});
