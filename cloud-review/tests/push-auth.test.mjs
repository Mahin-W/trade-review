import test from 'node:test';
import assert from 'node:assert/strict';
import { vapidHeaders } from '@block65/webcrypto-web-push';
import { database } from './db.mjs';
import { cachedVapidHeaders } from '../src/push-auth.mjs';
const NOW = Date.parse('2026-11-16T20:00:00.000Z');
const HOUR = 3600000;
const MARGIN = 300000;
const subscription = { endpoint: 'https://web.push.apple.com/test-device' };
const b64 = value => Buffer.from(value).toString('base64url');
const encoded = value => b64(JSON.stringify(value));
const fails = error => error.status === 503 && !/vapid t=|privateKey|eyJ/.test(error.message);

async function keyFixture() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { pair, vapid: { publicKey: b64(await crypto.subtle.exportKey('raw', pair.publicKey)), privateKey: jwk.d,
    subject: 'https://review.example.com' } };
}
const fixture = await keyFixture();
const otherFixture = await keyFixture();
function harness(start = NOW, changes = {}) {
  let clock = start, calls = 0;
  return {
    now: () => clock,
    setNow(value) { clock = value; },
    get calls() { return calls; },
    async signer(sub, vapid) {
      calls++;
      const header = encoded({ typ: 'JWT', alg: 'ES256' });
      const claims = encoded({ iat: Math.floor(clock / 1000), aud: new URL(sub.endpoint).origin,
        sub: vapid.subject, exp: Math.floor(clock / 1000) + 12 * 3600, ...changes });
      const raw = Buffer.from(vapid.publicKey, 'base64url');
      const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256',
        x: b64(raw.subarray(1, 33)), y: b64(raw.subarray(33)), d: vapid.privateKey },
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      const signature = b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(`${header}.${claims}`)));
      return { headers: { authorization: `vapid t=${header}.${claims}.${signature}, k=${vapid.publicKey}` } };
    }
  };
}
const options = h => ({ now: h.now, signer: h.signer });
const readRows = async db => (await db.prepare('SELECT * FROM push_auth_cache').all()).results;

test('backup cache policy reuses the primary token until its five-minute expiry margin', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    for (const elapsed of [2 * HOUR, 12 * HOUR - MARGIN - 1]) {
      h.setNow(NOW + elapsed);
      assert.deepEqual(await cachedVapidHeaders(db, subscription, fixture.vapid,
        { ...options(h), reuseUntilNearExpiry: true }), first);
    }
    assert.equal(h.calls, 1);
    h.setNow(NOW + 12 * HOUR - MARGIN);
    const refreshed = await cachedVapidHeaders(db, subscription, fixture.vapid,
      { ...options(h), reuseUntilNearExpiry: true });
    assert.notDeepEqual(refreshed, first);
    assert.equal(h.calls, 2);
  } finally { db.close(); }
});

test('exports a durable VAPID authorization cache', () => {
  assert.equal(typeof cachedVapidHeaders, 'function');
});

test('same service origin reuses the exact transmitted authorization across calls and new helpers for an hour', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW + HOUR - 1);
    const second = await cachedVapidHeaders(db, { endpoint: 'https://web.push.apple.com/another-device' }, fixture.vapid,
      { now: h.now, signer: async () => assert.fail('A new process must read the durable token') });
    assert.deepEqual(second, first); assert.equal(h.calls, 1);
    const rows = await readRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].authorization, first.headers.authorization);
    assert.equal(rows[0].refresh_after, NOW + HOUR);
    assert.equal(rows[0].expires_at, NOW + 12 * HOUR);
    assert.match(rows[0].cache_key, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(rows).includes(fixture.vapid.privateKey));
  } finally { db.close(); }
});

test('simultaneous cold starts all return one durable winner rather than their separately signed candidates', async () => {
  const db = database(), h = harness();
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => cachedVapidHeaders(db, subscription, fixture.vapid, options(h))));
    assert.equal(new Set(results.map(result => result.headers.authorization)).size, 1);
    assert.equal((await readRows(db)).length, 1);
    assert.equal(results[0].headers.authorization, (await readRows(db))[0].authorization);
    assert.ok(h.calls > 1, 'Exercise competing signatures before the atomic insert');
  } finally { db.close(); }
});

test('hourly refresh uses an atomic winner and preserves that replacement for the next hour', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW + HOUR);
    const refreshed = await Promise.all(Array.from({ length: 6 }, () => cachedVapidHeaders(db, subscription, fixture.vapid, options(h))));
    const winner = refreshed[0].headers.authorization;
    assert.notEqual(winner, first.headers.authorization);
    assert.equal(new Set(refreshed.map(result => result.headers.authorization)).size, 1);
    h.setNow(NOW + 2 * HOUR - 1);
    assert.equal((await cachedVapidHeaders(db, subscription, fixture.vapid,
      { now: h.now, signer: async () => assert.fail('Hourly token rotated early') })).headers.authorization, winner);
  } finally { db.close(); }
});

test('a delayed refresher cannot replace a concurrent winner before that winner has been reused for an hour', async () => {
  const db = database(), h = harness();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let started;
  const signing = new Promise(resolve => { started = resolve; });
  try {
    await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW + HOUR);
    const delayed = cachedVapidHeaders(db, subscription, fixture.vapid, { now: h.now, signer: async (...args) => {
      const candidate = await h.signer(...args); started(); await wait; return candidate;
    } });
    await signing;
    const winner = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW + HOUR + 5000); release();
    assert.deepEqual(await delayed, winner);
    assert.equal((await readRows(db))[0].created_at, NOW + HOUR);
  } finally { release(); db.close(); }
});

test('cache identity separates service origins, signing keys and contact subjects', async () => {
  const db = database(), h = harness();
  try {
    const variants = [
      [subscription, fixture.vapid],
      [{ endpoint: 'https://fcm.googleapis.com/test-device' }, fixture.vapid],
      [subscription, otherFixture.vapid],
      [subscription, { ...fixture.vapid, subject: 'mailto:notifications@example.com' }]
    ];
    const results = [];
    for (const [sub, vapid] of variants) results.push(await cachedVapidHeaders(db, sub, vapid, options(h)));
    assert.equal(new Set(results.map(result => result.headers.authorization)).size, 4);
    assert.equal((await readRows(db)).length, 4);
    assert.equal(h.calls, 4);
  } finally { db.close(); }
});

test('private-key identity participates in the digest so changed private configuration cannot reuse old authorization', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    const changed = { ...fixture.vapid, privateKey: otherFixture.vapid.privateKey };
    let signed = false;
    // An injected trusted signer may intentionally externalize signing; the
    // cache must still distinguish the configured private-key identity.
    const second = await cachedVapidHeaders(db, subscription, changed, {
      now: h.now, signer: async () => { signed = true; return h.signer(subscription, fixture.vapid); }
    });
    assert.equal(signed, true);
    assert.notEqual(first.headers.authorization, second.headers.authorization);
    assert.equal((await readRows(db)).length, 2);
  } finally { db.close(); }
});

test('expired valid entries refresh without sending their expired authorization', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW + 12 * HOUR);
    const next = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    assert.notEqual(next.headers.authorization, first.headers.authorization);
    assert.equal(h.calls, 2); assert.equal((await readRows(db)).length, 1);
    assert.equal((await readRows(db))[0].expires_at, NOW + 24 * HOUR);
  } finally { db.close(); }
});

test('corrupt JWT signatures, mismatched audience/subject/key and metadata fail closed without replacing cache', async () => {
  for (const corrupt of ['signature', 'scope', 'subject', 'key', 'expiry', 'refresh']) {
    const db = database(), h = harness();
    try {
      const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
      let authorization = first.headers.authorization;
      if (corrupt === 'signature') authorization = authorization.replace(/\.([A-Za-z0-9_-]+),/, `.${b64(Buffer.alloc(64))},`);
      if (corrupt === 'scope') authorization = (await h.signer({ endpoint: 'https://fcm.googleapis.com/elsewhere' }, fixture.vapid)).headers.authorization;
      if (corrupt === 'subject') authorization = (await h.signer(subscription, { ...fixture.vapid, subject: 'https://other.example.com' })).headers.authorization;
      if (corrupt === 'key') authorization = (await h.signer(subscription, otherFixture.vapid)).headers.authorization;
      if (['signature', 'scope', 'subject', 'key'].includes(corrupt)) {
        await db.prepare('UPDATE push_auth_cache SET authorization=?').bind(authorization).run();
      } else if (corrupt === 'expiry') {
        await db.prepare('UPDATE push_auth_cache SET expires_at=expires_at+1000').run();
      } else {
        await db.prepare('UPDATE push_auth_cache SET refresh_after=refresh_after+1000').run();
      }
      const before = await readRows(db);
      await assert.rejects(cachedVapidHeaders(db, subscription, fixture.vapid,
        { now: h.now, signer: async () => assert.fail('Corruption must not rotate authorization') }), fails);
      assert.deepEqual(await readRows(db), before);
    } finally { db.close(); }
  }
});

test('future-dated cache and invalid clocks fail closed while small cross-process clock skew reuses the token', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW - 1000);
    assert.deepEqual(await cachedVapidHeaders(db, subscription, fixture.vapid, options(h)), first);
    for (const now of [NOW - 61000, NaN, Infinity, -1, 'today']) {
      await assert.rejects(cachedVapidHeaders(db, subscription, fixture.vapid, { now: () => now, signer: h.signer }), fails);
    }
    assert.equal(h.calls, 1);
  } finally { db.close(); }
});

test('new tokens require correct scope, bounded lifetime and at least an hour plus expiry safety margin', async () => {
  const variants = [
    { exp: Math.floor((NOW + HOUR + MARGIN - 1000) / 1000) },
    { exp: Math.floor((NOW + 25 * HOUR) / 1000) },
    { iat: Math.floor(NOW / 1000) + 61 },
    { aud: 'https://wrong.example.com' }, { sub: 'https://wrong.example.com' }
  ];
  for (const changes of variants) {
    const db = database(), h = harness(NOW, changes);
    try {
      await assert.rejects(cachedVapidHeaders(db, subscription, fixture.vapid, options(h)), fails);
      assert.equal((await readRows(db)).length, 0);
    } finally { db.close(); }
  }
});

test('clock moving backwards during signing never commits a newly minted token', async () => {
  const db = database(), h = harness();
  try {
    await assert.rejects(cachedVapidHeaders(db, subscription, fixture.vapid, {
      now: h.now, signer: async (...args) => { const result = await h.signer(...args); h.setNow(NOW - 1); return result; }
    }), fails);
    assert.equal((await readRows(db)).length, 0);
  } finally { db.close(); }
});

test('signer failures never expose secrets or mint an early replacement over a valid cached token', async () => {
  const db = database(), h = harness();
  try {
    const first = await cachedVapidHeaders(db, subscription, fixture.vapid, options(h));
    h.setNow(NOW + HOUR);
    await assert.rejects(cachedVapidHeaders(db, subscription, fixture.vapid, { now: h.now, signer: async () => {
      throw new Error(`${fixture.vapid.privateKey} ${first.headers.authorization}`);
    } }), error => fails(error) && !error.message.includes(fixture.vapid.privateKey));
    assert.equal((await readRows(db))[0].authorization, first.headers.authorization);
  } finally { db.close(); }
});

test('default pinned-library signer produces valid cached authorization with actual claims', async () => {
  const db = database();
  try {
    const actual = await cachedVapidHeaders(db, subscription, fixture.vapid);
    assert.match(actual.headers.authorization, /^vapid t=/);
    const again = await cachedVapidHeaders(db, subscription, fixture.vapid);
    assert.deepEqual(again, actual);
    const row = (await readRows(db))[0];
    assert.ok(row.expires_at - row.issued_at <= 12 * HOUR);
    assert.ok(row.expires_at - row.created_at > 11 * HOUR);
    assert.equal(typeof vapidHeaders, 'function');
  } finally { db.close(); }
});
