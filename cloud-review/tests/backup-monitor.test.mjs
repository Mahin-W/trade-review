import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackupMonitor, openMonitorDatabase, MONITOR_ORIGIN } from '../ops/backup-monitor.mjs';
import { saveSubscription } from '../src/push.mjs';
import { cachedVapidHeaders } from '../src/push-auth.mjs';

const NOW = Date.now();
const MINUTE = 60000;
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url');
const subscription = { endpoint: 'https://web.push.apple.com/synthetic-monitor',
  keys: { p256dh: publicKey, auth: Buffer.alloc(16, 3).toString('base64url') } };
const seedDb = openMonitorDatabase(':memory:');
await saveSubscription(seedDb, 'owner@example.com', subscription, NOW);
const rows = (await seedDb.prepare('SELECT * FROM subscriptions').all()).results;
seedDb.close();
const config = { token: 'x'.repeat(40), VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: jwk.d,
  VAPID_SUBJECT: 'mailto:monitor@example.com', subscriptions: rows };

test('backup reports unusable signing readiness before an outage needs a push',async()=>{
 const other=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
 const wrong=(await crypto.subtle.exportKey('jwk',other.privateKey)).d;
 const h=harness({configuration:{...config,VAPID_PRIVATE_KEY:wrong}});try{
  const result=await h.monitor.tick();assert.equal(result.signingReady,false);assert.equal(result.healthy,false);
  const heartbeat=h.requests.find(row=>row.url.endsWith('/heartbeat'));assert.equal(JSON.parse(heartbeat.options.body).readiness.signingReady,false);assert.equal(h.sends,0);
 }finally{h.db.close();}
});

test('backup retries the failed device without repeating accepted device after restart',async()=>{
 const seed=openMonitorDatabase(':memory:');await saveSubscription(seed,'owner@example.com',subscription,NOW);await saveSubscription(seed,'owner@example.com',{...subscription,endpoint:'https://web.push.apple.com/synthetic-second'},NOW);
 const list=seed.prepare('SELECT * FROM subscriptions ORDER BY endpoint').all().results;seed.close();
 const db=openMonitorDatabase(':memory:');let at=NOW,failed=true;const calls=[];
 const options={alertGraceMs:0,db,now:()=>at,fetchImpl:async()=>{throw Error('offline');},sendPush:async(_db,_owner,_env,_message,_fetch,_auth,delivery)=>{
  const id=delivery?.subscriptionIds?.[0];calls.push(id);return id===list[1].id&&failed?{accepted:0,failed:1,removed:0}:{accepted:1,failed:0,removed:0};
 }};
 try{const cfg={...config,subscriptions:list};for(let i=0;i<3;i++){await createBackupMonitor(cfg,options).tick();at+=60000;}
  assert.deepEqual([...calls].sort(),list.map(row=>row.id).sort());failed=false;await createBackupMonitor(cfg,options).tick();
  assert.equal(calls.filter(id=>id===list[0].id).length,1);assert.equal(calls.filter(id=>id===list[1].id).length,2);
 }finally{db.close();}
});

function harness({ db = openMonitorDatabase(':memory:'), initial = NOW, configuration = config } = {}) {
  let at = initial, mode = 'healthy', sends = 0, response = { accepted: 1, failed: 0, removed: 0 };
  let synced = { subscriptions: rows, vapidCache: [] }, customStatus;
  const requests = [], alerts = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    assert.ok(url.startsWith(MONITOR_ORIGIN + '/api/monitor/'));
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.authorization, `Bearer ${configuration.token}`);
    assert.ok(options.signal instanceof AbortSignal);
    if (mode === 'offline') throw new Error('secret transport details');
    if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://evil.example' } });
    if (url.endsWith('/status')) return Response.json(customStatus ?? {
      checkedAt: new Date(at).toISOString(), monitoringStartedAt: new Date(NOW - MINUTE).toISOString(),
      healthy: mode === 'healthy', lastCronAt: new Date(mode === 'stale' ? at - 3 * MINUTE - 1 : at).toISOString()
    });
    if (url.endsWith('/subscriptions')) return Response.json(synced);
    assert.equal(url, MONITOR_ORIGIN + '/api/monitor/heartbeat');
    assert.equal(options.method, 'POST');const heartbeat=JSON.parse(options.body);assert.equal(typeof heartbeat.readiness.signingReady,'boolean');assert.ok(Number.isInteger(heartbeat.readiness.subscriptionCount));
    return Response.json({ ok: true });
  };
  const sendPush = async (database, owner, env, message, fetcher, authOptions) => {
    sends++; alerts.push(message);
    assert.equal(database, db); assert.equal(owner, 'owner@example.com');
    assert.equal(env.VAPID_PUBLIC_KEY, publicKey);
    assert.equal(authOptions.reuseUntilNearExpiry, true);
    return response;
  };
  const options = { alertGraceMs: 0, db, fetchImpl, now: () => at, sendPush };
  return { db, options, configuration, requests, alerts,
    monitor: createBackupMonitor(configuration, options),
    get sends() { return sends; }, setMode(value) { mode = value; },
    setNow(value) { at = value; }, advance(value = MINUTE) { at += value; },
    setPush(value) { response = value; }, setSync(value) { synced = value; }, setStatus(value) { customStatus = value; }
  };
}

test('three consecutive failures create one durable alert and recovery is sent exactly once', async () => {
  const h = harness();
  try {
    h.setMode('offline');
    for (let i = 0; i < 2; i++) { const result = await h.monitor.tick(); assert.equal(result.incidentActive, false); h.advance(); }
    assert.equal(h.sends, 0);
    const failed = await h.monitor.tick();
    assert.equal(failed.consecutiveFailures, 3); assert.equal(failed.firstFailureAt, new Date(NOW).toISOString());
    assert.equal(failed.incidentActive, true); assert.equal(h.sends, 1);
    assert.equal(failed.lastPush.deliveryConfirmed, false);
    h.advance(); await createBackupMonitor(config, h.options).tick(); assert.equal(h.sends, 1);
    h.setMode('healthy'); h.advance();
    const recovered = await h.monitor.tick(); assert.equal(recovered.incidentActive, false); assert.equal(h.sends, 2);
    assert.deepEqual(h.alerts.map(x => x.healthState), ['problem', 'recovered']);
    assert.deepEqual(h.alerts.map(x => x.healthComponent), ['service', 'service']);
    h.advance(); await h.monitor.tick(); assert.equal(h.sends, 2);
  } finally { h.db.close(); }
});

test('incident, original failure time, retry cooldown and acceptance persist across actual SQLite restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-monitor-')), file = join(dir, 'state.sqlite');
  let db = openMonitorDatabase(file);
  try {
    let h = harness({ db }); h.setMode('offline'); h.setPush({ accepted: 0, failed: 1, removed: 0 });
    await h.monitor.tick(); h.advance(); await h.monitor.tick(); h.advance(); await h.monitor.tick();
    assert.equal(h.sends, 1); db.close();
    db = openMonitorDatabase(file); h = harness({ db, initial: NOW + 2 * MINUTE + 1000 }); h.setMode('offline');
    let result = await h.monitor.tick(); assert.equal(h.sends, 0); assert.equal(result.firstFailureAt, new Date(NOW).toISOString());
    h.setNow(NOW + 3 * MINUTE); result = await h.monitor.tick(); assert.equal(h.sends, 1); assert.equal(result.lastPush.accepted, 1);
    db.close(); db = openMonitorDatabase(file); h = harness({ db, initial: NOW + 10 * MINUTE }); h.setMode('offline');
    await h.monitor.tick(); assert.equal(h.sends, 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('cron older than three minutes and malformed/future status are failures even when healthy is true', async () => {
  for (const change of [ { lastCronAt: new Date(NOW - 3 * MINUTE - 1).toISOString() },
    { checkedAt: new Date(NOW + 61000).toISOString() }, { healthy: 'true' }, { lastCronAt: 'invalid' } ]) {
    const h = harness();
    try {
      h.setStatus({ checkedAt: new Date(NOW).toISOString(), monitoringStartedAt: new Date(NOW).toISOString(),
        healthy: true, lastCronAt: new Date(NOW).toISOString(), ...change });
      const result = await h.monitor.tick(); assert.equal(result.healthy, false); assert.equal(result.consecutiveFailures, 1);
    } finally { h.db.close(); }
  }
});

test('healthy synchronization keeps only current valid subscriptions, preserves last good copy on corruption, and remains usable offline', async () => {
  const h = harness();
  try {
    await h.monitor.tick();
    h.setSync({ subscriptions: [{ ...rows[0], subscription: '{broken' }], vapidCache: [] }); h.advance();
    const invalid = await h.monitor.tick(); assert.equal(invalid.healthy, false);
    assert.equal((await h.db.prepare('SELECT * FROM subscriptions').all()).results.length, 1);
    h.setMode('offline'); h.advance(); await h.monitor.tick(); h.advance(); await h.monitor.tick(); assert.equal(h.sends, 1);
    h.setMode('healthy'); h.setSync({ subscriptions: [], vapidCache: [] }); h.advance(); await h.monitor.tick();
    assert.equal((await h.db.prepare('SELECT * FROM subscriptions').all()).results.length, 0);
    await createBackupMonitor(config, h.options).tick();
    assert.equal((await h.db.prepare('SELECT * FROM subscriptions').all()).results.length, 0, 'Restart must not restore removed config seeds');
  } finally { h.db.close(); }
});

test('same durable lease prevents concurrent monitor instances from duplicating requests or alerts', async () => {
  const h = harness();
  try {
    h.setMode('offline'); await h.monitor.tick(); h.advance(); await h.monitor.tick(); h.advance();
    const results = await Promise.all([h.monitor.tick(), createBackupMonitor(config, h.options).tick()]);
    assert.equal(h.sends, 1); assert.equal(results.filter(x => x.skipped).length, 1);
  } finally { h.db.close(); }
});

test('a reachable unhealthy primary still refreshes devices before sending its outage alert', async () => {
  const h = harness({ configuration: { ...config, subscriptions: [] } });
  try {
    h.setMode('stale');
    await h.monitor.tick(); h.advance(); await h.monitor.tick(); h.advance();
    await h.monitor.tick();
    assert.equal(h.sends, 1);
    assert.equal((await h.db.prepare('SELECT * FROM subscriptions').all()).results.length, 1);
    assert.equal(h.requests.filter(x => x.url.endsWith('/subscriptions')).length, 3);
  } finally { h.db.close(); }
});

test('an unsent recovery notification cannot be retried during a new unhealthy check', async () => {
  const h = harness();
  try {
    h.setMode('offline'); await h.monitor.tick(); h.advance(); await h.monitor.tick(); h.advance(); await h.monitor.tick();
    h.setPush({ accepted: 0, failed: 1, removed: 0 }); h.setMode('healthy'); h.advance(); await h.monitor.tick();
    assert.equal(h.sends, 2);
    h.setMode('offline'); h.advance(); await h.monitor.tick(); assert.equal(h.sends, 2);
  } finally { h.db.close(); }
});

test('redirects fail without forwarding the monitor token and outputs contain no tokens, endpoints or raw errors', async () => {
  const h = harness();
  try {
    h.setMode('redirect');
    const result = await h.monitor.tick();
    assert.equal(h.requests.length, 1); assert.equal(result.healthy, false);
    const rendered = JSON.stringify(result);
    for (const secret of [config.token, jwk.d, subscription.endpoint, 'secret transport details']) assert.ok(!rendered.includes(secret));
    assert.throws(() => createBackupMonitor({ ...config, ALPACA_SECRET_KEY: 'not allowed' }, h.options), /configuration is invalid/);
  } finally { h.db.close(); }
});

test('cryptographically validated primary VAPID cache is imported without minting a new token', async () => {
  const primary = openMonitorDatabase(':memory:'), h = harness();
  try {
    const vapid = { publicKey, privateKey: jwk.d, subject: config.VAPID_SUBJECT };
    const original = await cachedVapidHeaders(primary, subscription, vapid);
    const vapidCache = (await primary.prepare('SELECT * FROM push_auth_cache').all()).results;
    h.setSync({ subscriptions: rows, vapidCache }); await h.monitor.tick();
    const copied = await cachedVapidHeaders(h.db, subscription, vapid,
      { now: () => NOW + 2 * 3600000, reuseUntilNearExpiry: true, signer: () => assert.fail('Shared token should be reused') });
    assert.equal(copied.headers.authorization === original.headers.authorization, true);
    h.setSync({ subscriptions: rows, vapidCache: [{ ...vapidCache[0], authorization: 'corrupt' }] }); h.advance(); await h.monitor.tick();
    assert.equal((await h.db.prepare('SELECT authorization FROM push_auth_cache').first()).authorization === original.headers.authorization, true);
  } finally { primary.close(); h.db.close(); }
});

test('default sender encrypts a backup notification and reuses the imported primary authorization', async () => {
  const db = openMonitorDatabase(':memory:'), primary = openMonitorDatabase(':memory:');
  let at = NOW, accepted = 0;
  try {
    const original = await cachedVapidHeaders(primary, subscription, { publicKey, privateKey: jwk.d, subject: config.VAPID_SUBJECT });
    const vapidCache = (await primary.prepare('SELECT * FROM push_auth_cache').all()).results;
    const monitor = createBackupMonitor({ ...config, vapidCache }, { alertGraceMs: 0, db, now: () => at, fetchImpl: async (url, options) => {
      if (url.startsWith(MONITOR_ORIGIN)) throw new Error('Simulated primary outage');
      assert.equal(url, subscription.endpoint); assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.authorization === original.headers.authorization, true);
      assert.equal(options.headers['content-encoding'], 'aes128gcm');
      assert.ok(options.body.byteLength > 100); accepted++;
      return new Response(null, { status: 201 });
    } });
    await monitor.tick(); at += MINUTE; await monitor.tick(); at += MINUTE;
    const result = await monitor.tick(); assert.equal(accepted, 1); assert.equal(result.lastPush.accepted, 1);
    assert.equal(result.lastPush.deliveryConfirmed, false);
  } finally { db.close(); primary.close(); }
});

test('oversized JSON and a backwards process clock cannot replace existing monitor state', async () => {
  const h = harness();
  try {
    h.setMode('offline'); await h.monitor.tick();
    h.setNow(NOW - 1); await assert.rejects(h.monitor.tick(), /Monitor data is invalid/);
    const monitor = createBackupMonitor(config, { alertGraceMs: 0, ...h.options, now: () => NOW + MINUTE,
      fetchImpl: async () => new Response(' '.repeat(512 * 1024 + 1), { headers: { 'content-type': 'application/json' } }) });
    const result = await monitor.tick(); assert.equal(result.healthy, false);
    assert.equal(result.firstFailureAt, new Date(NOW).toISOString());
    assert.equal(result.consecutiveFailures, 2);
  } finally { h.db.close(); }
});

test('an unresponsive transport is aborted by the total request deadline', { timeout: 12000 }, async () => {
  const db = openMonitorDatabase(':memory:');
  let signal;
  try {
    const monitor = createBackupMonitor(config, { alertGraceMs: 0, db, now: () => NOW,
      fetchImpl: async (_url, options) => { signal = options.signal; return new Promise(() => {}); } });
    const result = await monitor.tick();
    assert.equal(signal.aborted, true);
    assert.equal(result.healthy, false); assert.equal(result.code, 'PRIMARY_UNREACHABLE');
    assert.equal(result.consecutiveFailures, 1);
  } finally { db.close(); }
});

test('an unreachable primary is not pushed until it has lasted the grace period', async () => {
  const db = openMonitorDatabase(':memory:'); let at = NOW, sends = 0;
  const monitor = createBackupMonitor(config, { db, now: () => at, fetchImpl: async () => { throw Error('offline'); },
    sendPush: async () => { sends++; return { accepted: 1, failed: 0, removed: 0 }; } });
  try {
    for (let minute = 0; minute < 25; minute++) { at = NOW + minute * 60000; await monitor.tick(); }
    assert.equal(sends, 0);
    at = NOW + 25 * 60000; await monitor.tick(); assert.ok(sends > 0);
  } finally { db.close(); }
});
