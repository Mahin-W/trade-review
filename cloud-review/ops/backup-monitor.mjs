import { DatabaseSync } from 'node:sqlite';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cachedVapidHeaders,validateVapidConfiguration } from '../src/push-auth.mjs';
import { sendNotification, validateSubscription } from '../src/push.mjs';
import { digest } from '../src/store.mjs';
import { HEALTH_ALERT_GRACE_MS } from '../src/health-grace.mjs';

// Set MONITOR_ORIGIN to your deployed Worker, e.g.
// https://trade-review.<your-subdomain>.workers.dev
export const MONITOR_ORIGIN = process.env.MONITOR_ORIGIN || 'https://trade-review.example.workers.dev';
const MINUTE = 60000;
const REQUEST_TIMEOUT = 8000;
const MAX_BODY = 512 * 1024;
const CACHE_COLUMNS = ['cache_key', 'authorization', 'issued_at', 'created_at', 'expires_at', 'refresh_after'];
const valid = condition => { if (!condition) throw new Error('Monitor data is invalid.'); };
const iso = value => value === null ? null : new Date(value).toISOString();
const initialState = () => ({ initialized: false, lastTickAt: null, healthy: false, code: 'NOT_CHECKED',
  consecutiveFailures: 0, firstFailureAt: null, lastCronAt: null, incidentActive: false,
  incidentId: null, generation: 0, notifiedGeneration: 0, nextAttemptAt: 0, attempts: 0, lastPush: null,signingReady:false,subscriptionCount:0,deliveries:{},deliveryGeneration:0 });

/** A small D1-compatible wrapper around real SQLite, not a SQL emulator. */
export function openMonitorDatabase(path) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY,owner TEXT NOT NULL,
      endpoint TEXT NOT NULL,subscription TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(owner,endpoint));
    CREATE INDEX IF NOT EXISTS subscriptions_owner ON subscriptions(owner);
    CREATE TABLE IF NOT EXISTS push_auth_cache(cache_key TEXT PRIMARY KEY,authorization TEXT NOT NULL,
      issued_at INTEGER NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,refresh_after INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS backup_monitor_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      payload TEXT NOT NULL,lease_token TEXT,lease_until INTEGER NOT NULL DEFAULT 0);`);
  sqlite.prepare('INSERT OR IGNORE INTO backup_monitor_state(singleton,payload) VALUES(1,?)').run(JSON.stringify(initialState()));
  return {
    prepare(sql) {
      let args = [];
      const execute = () => { const result = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; };
      return { bind(...values) { args = values; return this; },
        first() { return sqlite.prepare(sql).get(...args) ?? null; },
        all() { return { results: sqlite.prepare(sql).all(...args) }; }, run: execute };
    },
    batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try { const results = statements.map(statement => statement.run()); sqlite.exec('COMMIT'); return results; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
    close() { sqlite.close(); }
  };
}

function configuration(input) {
  try {
    valid(input && typeof input === 'object' && !Array.isArray(input));
    valid(Object.keys(input).every(key => ['token', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT', 'subscriptions', 'vapidCache'].includes(key)));
    valid(typeof input.token === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(input.token));
    valid(typeof input.VAPID_PUBLIC_KEY === 'string' && /^[A-Za-z0-9_-]{87}$/.test(input.VAPID_PUBLIC_KEY));
    valid(typeof input.VAPID_PRIVATE_KEY === 'string' && /^[A-Za-z0-9_-]{43}$/.test(input.VAPID_PRIVATE_KEY));
    valid(typeof input.VAPID_SUBJECT === 'string' && input.VAPID_SUBJECT.length <= 1024 && !/[\s\u0000-\u001f]/.test(input.VAPID_SUBJECT));
    const subject = new URL(input.VAPID_SUBJECT);
    valid(['https:', 'mailto:'].includes(subject.protocol));
    valid(Array.isArray(input.subscriptions) && input.subscriptions.length <= 100);
    valid(input.vapidCache === undefined || (Array.isArray(input.vapidCache) && input.vapidCache.length <= 32));
    return structuredClone(input);
  } catch { throw new Error('Monitor configuration is invalid.'); }
}

async function validatedSubscriptions(rows, at) {
  valid(Array.isArray(rows) && rows.length <= 100);
  const ids = new Set(), counts = new Map(), result = [];
  for (const row of rows) {
    valid(row && Object.keys(row).sort().join(',') === 'created_at,endpoint,id,owner,subscription');
    valid(typeof row.owner === 'string' && row.owner.length > 0 && row.owner.length <= 254 && !/[\u0000-\u0020\u007f]/.test(row.owner));
    valid(typeof row.id === 'string' && /^[a-f0-9]{64}$/.test(row.id) && !ids.has(row.id));
    valid(Number.isSafeInteger(row.created_at) && row.created_at >= 0 && row.created_at <= at + MINUTE);
    valid(typeof row.subscription === 'string' && row.subscription.length <= 4096);
    const subscription = validateSubscription(JSON.parse(row.subscription));
    valid(row.endpoint === subscription.endpoint && row.id === await digest(row.owner + '\n' + row.endpoint));
    await crypto.subtle.importKey('raw', Buffer.from(subscription.keys.p256dh, 'base64url'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    ids.add(row.id); counts.set(row.owner, (counts.get(row.owner) ?? 0) + 1);
    valid(counts.get(row.owner) <= 5);
    result.push({ ...row, subscription: JSON.stringify(subscription) });
  }
  return result;
}

const insertCache = (db, row) => db.prepare(`INSERT INTO push_auth_cache(${CACHE_COLUMNS.join(',')}) VALUES(?,?,?,?,?,?)
  ON CONFLICT(cache_key) DO UPDATE SET authorization=excluded.authorization,issued_at=excluded.issued_at,
  created_at=excluded.created_at,expires_at=excluded.expires_at,refresh_after=excluded.refresh_after
  WHERE excluded.created_at>=push_auth_cache.created_at`).bind(...CACHE_COLUMNS.map(key => row[key]));

async function validatedCache(rows, subscriptions, config, at) {
  valid(Array.isArray(rows) && rows.length <= 32);
  const stage = openMonitorDatabase(':memory:');
  const accepted = new Map();
  try {
    for (const row of rows) {
      valid(row && Object.keys(row).sort().join(',') === [...CACHE_COLUMNS].sort().join(','));
      valid(typeof row.cache_key === 'string' && /^[a-f0-9]{64}$/.test(row.cache_key));
      valid(typeof row.authorization === 'string' && row.authorization.length <= 4096);
      for (const key of CACHE_COLUMNS.slice(2)) valid(Number.isSafeInteger(row[key]) && row[key] >= 0);
      await insertCache(stage, row).run();
    }
    const vapid = { publicKey: config.VAPID_PUBLIC_KEY, privateKey: config.VAPID_PRIVATE_KEY, subject: config.VAPID_SUBJECT };
    for (const row of subscriptions) {
      try {
        // Verify signature, scope, configured-key identity and real JWT expiry.
        // Never mint while importing: an expired/foreign/corrupt row is ignored,
        // leaving the previous validated local authorization available offline.
        const result = await cachedVapidHeaders(stage, JSON.parse(row.subscription), vapid,
          { now: () => at, reuseUntilNearExpiry: true, signer: async () => { throw new Error('No token to import.'); } });
        const cached = await stage.prepare('SELECT * FROM push_auth_cache WHERE authorization=?').bind(result.headers.authorization).first();
        accepted.set(cached.cache_key, cached);
      } catch { /* A rejected remote token must never replace a valid local one. */ }
    }
    return [...accepted.values()];
  } finally { stage.close(); }
}

async function syncSnapshot(db, snapshot, config, at) {
  valid(snapshot && Object.keys(snapshot).sort().join(',') === 'subscriptions,vapidCache');
  const subscriptions = await validatedSubscriptions(snapshot.subscriptions, at);
  const cache = await validatedCache(snapshot.vapidCache, subscriptions, config, at);
  // Validate the complete snapshot before replacing anything. An empty valid
  // list is authoritative and removes devices that were unenrolled remotely.
  await db.batch([db.prepare('DELETE FROM subscriptions'), ...subscriptions.map(row =>
    db.prepare('INSERT INTO subscriptions(id,owner,endpoint,subscription,created_at) VALUES(?,?,?,?,?)')
      .bind(row.id, row.owner, row.endpoint, row.subscription, row.created_at)), ...cache.map(row => insertCache(db, row))]);
}

async function request(fetchImpl, config, path, method = 'GET',body={}) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(`${MONITOR_ORIGIN}/api/monitor/${path}`, {
          method, redirect: 'manual', signal: controller.signal,
          headers: { authorization: `Bearer ${config.token}`, accept: 'application/json', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
          ...(method === 'POST' ? { body: JSON.stringify(body) } : {})
        });
        try {
          valid(response.ok && !response.redirected && response.headers.get('content-type')?.split(';')[0].trim() === 'application/json');
          const reader = response.body?.getReader(); valid(reader);
          const chunks = []; let length = 0;
          try {
            for (;;) { const { value, done } = await reader.read(); if (done) break;
              length += value.length; valid(length <= MAX_BODY); chunks.push(value); }
          } finally { try { await reader.cancel(); } catch {} reader.releaseLock(); }
          return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } finally { try { await response.body?.cancel(); } catch {} }
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Monitor request timed out.')); }, REQUEST_TIMEOUT); })
    ]);
  } finally { clearTimeout(timer); controller.abort(); }
}

function inspectStatus(status, at) {
  const timestamp = value => {
    valid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value));
    const time = Date.parse(value); valid(Number.isSafeInteger(time) && time >= 0 && new Date(time).toISOString() === value); return time;
  };
  valid(status && typeof status.healthy === 'boolean');
  const checkedAt = timestamp(status.checkedAt);
  valid(checkedAt <= at + MINUTE && checkedAt >= at - 2 * MINUTE);
  const lastCronAt = status.lastCronAt === null ? null : timestamp(status.lastCronAt);
  valid(lastCronAt === null || lastCronAt <= at + MINUTE);
  if (lastCronAt === null || at - lastCronAt > 3 * MINUTE) return { healthy: false, code: 'CRON_STALE', lastCronAt };
  return { healthy: status.healthy, code: status.healthy ? 'OK' : 'PRIMARY_UNHEALTHY', lastCronAt };
}

function safeState(state, skipped = false) {
  return { healthy: state.healthy, code: state.code, consecutiveFailures: state.consecutiveFailures,
    firstFailureAt: iso(state.firstFailureAt), incidentActive: state.incidentActive,
    lastCronAt: iso(state.lastCronAt), lastPush: state.lastPush, signingReady:state.signingReady===true,subscriptionCount:state.subscriptionCount??0,skipped };
}

/** No broker capabilities exist here. Dependencies are injectable only by trusted code. */
export function createBackupMonitor(input, { db, fetchImpl = fetch, now = Date.now, sendPush = sendNotification, alertGraceMs = HEALTH_ALERT_GRACE_MS } = {}) {
  const config = configuration(input);
  valid(db && typeof fetchImpl === 'function' && typeof now === 'function' && typeof sendPush === 'function');
  async function tick() {
    const at = now(); valid(Number.isSafeInteger(at) && at >= 0);
    const token = crypto.randomUUID();
    const claimed = await db.prepare(`UPDATE backup_monitor_state SET lease_token=?,lease_until=?
      WHERE singleton=1 AND lease_until<=?`).bind(token, at + 2 * MINUTE, at).run();
    const row = await db.prepare('SELECT payload FROM backup_monitor_state WHERE singleton=1').first();
    const state = JSON.parse(row.payload);
    if (!claimed.meta.changes) return safeState(state, true);
    const save = async () => {
      const result = await db.prepare('UPDATE backup_monitor_state SET payload=? WHERE singleton=1 AND lease_token=?')
        .bind(JSON.stringify(state), token).run(); valid(result.meta.changes === 1);
    };
    try {
      // A backwards host clock cannot erase an existing incident or rotate its
      // notification token. The fixed-clock error contains no database contents.
      valid(state.lastTickAt === null || at >= state.lastTickAt);
      if (!state.initialized) {
        await syncSnapshot(db, { subscriptions: config.subscriptions, vapidCache: config.vapidCache ?? [] }, config, at);
        state.initialized = true; await save();
      }
      try{await validateVapidConfiguration({publicKey:config.VAPID_PUBLIC_KEY,privateKey:config.VAPID_PRIVATE_KEY,subject:config.VAPID_SUBJECT});state.signingReady=true;}catch{state.signingReady=false;}
      state.subscriptionCount=Math.min(5,(await db.prepare('SELECT COUNT(*) AS n FROM subscriptions').first()).n);
      let observed = { healthy: false, code: 'PRIMARY_UNREACHABLE', lastCronAt: state.lastCronAt };
      try {
        const status = await request(fetchImpl, config, 'status');
        observed = { healthy: false, code: 'INVALID_STATUS', lastCronAt: state.lastCronAt };
        observed = inspectStatus(status, at);
        // Heartbeat proves only that this independent monitor is running. It
        // does not claim primary health or push delivery.
        await request(fetchImpl, config, 'heartbeat', 'POST',{readiness:{signingReady:state.signingReady,subscriptionCount:state.subscriptionCount,lastPush:state.lastPush}});
        // A reachable primary may report a broker/research incident while a
        // phone is being re-enrolled. Refresh its devices even then, so the
        // backup does not keep sending the incident to an obsolete endpoint.
        const snapshot = await request(fetchImpl, config, 'subscriptions');
        try { await syncSnapshot(db, snapshot, config, at); }
        catch { observed = { ...observed, healthy: false, code: 'SUBSCRIPTION_SYNC_FAILED' }; }
      } catch { if (observed.healthy) observed = { ...observed, healthy: false, code: 'MONITOR_API_FAILED' }; }
      state.subscriptionCount=Math.min(5,(await db.prepare('SELECT COUNT(*) AS n FROM subscriptions').first()).n);
      if(!state.signingReady)observed={...observed,healthy:false,code:'SIGNING_UNAVAILABLE'};
      else if(!state.subscriptionCount)observed={...observed,healthy:false,code:'NO_SUBSCRIPTIONS'};
      state.lastTickAt = at; state.healthy = observed.healthy; state.code = observed.code; state.lastCronAt = observed.lastCronAt;
      if (observed.healthy) {
        state.consecutiveFailures = 0; state.firstFailureAt = null;
        if (state.incidentActive) {
          state.incidentActive = false; state.generation++; state.attempts = 0; state.nextAttemptAt = 0;
        }
      } else {
        if (!state.consecutiveFailures) state.firstFailureAt = at;
        state.consecutiveFailures++;
        // The primary already held its own faults for the grace period.
        if (state.consecutiveFailures >= 3 && !state.incidentActive
          && (state.code === 'PRIMARY_UNHEALTHY' || at - state.firstFailureAt >= alertGraceMs)) {
          state.incidentActive = true; state.incidentId = crypto.randomUUID();
          state.generation++; state.attempts = 0; state.nextAttemptAt = 0;
        }
      }
      await save();
      if (state.generation > state.notifiedGeneration && at >= state.nextAttemptAt && (state.incidentActive || observed.healthy)) {
        // Persist retry timing BEFORE transport. A process crash after sending
        // cannot create an immediate retry storm; provider acceptance still is
        // not device-delivery confirmation. Delivery is necessarily at-least-once.
        state.attempts++; state.nextAttemptAt = at + Math.min(60 * MINUTE, MINUTE * 2 ** Math.min(state.attempts - 1, 6));
        await save();
        const devices = (await db.prepare('SELECT id,owner FROM subscriptions ORDER BY id LIMIT 5').all()).results;
        if(state.deliveryGeneration!==state.generation){state.deliveryGeneration=state.generation;state.deliveries={};}
        state.deliveries??={};
        const current=new Set(devices.map(row=>row.id));for(const id of Object.keys(state.deliveries))if(!current.has(id))delete state.deliveries[id];
        const totals = { accepted: 0, failed: 0, removed: 0 };
        await Promise.all(devices.filter(row=>!['accepted','removed'].includes(state.deliveries[row.id])).map(async ({ owner,id }) => {
          try {
            const result = await sendPush(db, owner, config,
              { healthAlertId: state.incidentId, healthState: state.incidentActive ? 'problem' : 'recovered', healthComponent: 'service' },
              fetchImpl, { now, reuseUntilNearExpiry: true },{subscriptionIds:[id],expiresAt:at+6*60*MINUTE});
            for (const field of ['accepted', 'failed', 'removed']) {
              valid(Number.isSafeInteger(result[field]) && result[field] >= 0 && result[field] <= 1); totals[field] += result[field];
            }
            valid(result.accepted+result.failed+result.removed<=1);
            state.deliveries[id]=result.accepted?'accepted':result.removed?'removed':'pending';
          } catch { totals.failed++; }
        }));
        state.lastPush = { ...totals, attemptedAt: iso(at), deliveryConfirmed: false };
        if(devices.length>0&&devices.every(row=>['accepted','removed'].includes(state.deliveries[row.id])))state.notifiedGeneration = state.generation;
        await save();
      }
      return safeState(state);
    } finally {
      await db.prepare('UPDATE backup_monitor_state SET lease_token=NULL,lease_until=0 WHERE singleton=1 AND lease_token=?').bind(token).run();
    }
  }
  return { tick };
}

async function main() {
  let db;
  try {
    const args = process.argv.slice(2);
    valid(args.length === 4 && args[0] === '--config' && args[2] === '--state');
    const info = statSync(args[1]);
    valid(info.isFile() && (info.mode & 0o077) === 0 && info.size > 0 && info.size <= MAX_BODY);
    const config = JSON.parse(readFileSync(args[1], 'utf8'));
    process.umask(0o077);
    db = openMonitorDatabase(args[3]);
    const result = await createBackupMonitor(config, { db }).tick();
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stderr.write('Backup monitor could not complete its check. No private details were logged.\n');
    process.exitCode = 1;
  } finally { db?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
