import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createHandler } from '../src/worker.mjs';
import { createDemo, listProposals, decide } from '../src/store.mjs';

const now = Date.parse('2026-11-15T21:00:00Z');
const owner = { id: 'owner-1', name: 'Owner' };
const other = { id: 'owner-2', name: 'Other' };
const origin = 'https://review.example.com';
const envFor = db => ({ DB: db, APP_ORIGIN: origin });

test('synthetic proposals have a 15-minute deadline and immutable hash', async () => {
  const db = database();
  const p = await createDemo(db, owner.id, now);
  assert.equal(p.mode, 'test');
  assert.equal(Date.parse(p.expiresAt) - now, 900000);
  assert.match(p.hash, /^[a-f0-9]{64}$/);
  assert.equal(p.order.symbol, 'DEMO');
  assert.equal((await createDemo(db, owner.id, now + 1000)).id, p.id);
  db.close();
});

test('owner scope, payload hash, replay and expiry are enforced by the store', async () => {
  const db = database();
  const p = await createDemo(db, owner.id, now);
  assert.deepEqual(await listProposals(db, other.id, now), []);
  await assert.rejects(decide(db, other.id, p.id, p.hash, 'approve', now + 1));
  await assert.rejects(decide(db, owner.id, p.id, '0'.repeat(64), 'approve', now + 1));
  const approved = await decide(db, owner.id, p.id, p.hash, 'approve', now + 1);
  assert.equal(approved.status, 'approved');
  await assert.rejects(decide(db, owner.id, p.id, p.hash, 'approve', now + 2));
  const second = await createDemo(db, owner.id, now + 3);
  await assert.rejects(decide(db, owner.id, second.id, second.hash, 'approve', now + 900003));
  assert.equal((await listProposals(db, owner.id, now + 900003))[0].status, 'expired');
  db.close();
});

test('simultaneous approve and decline have exactly one winner', async () => {
  const db = database();
  const p = await createDemo(db, owner.id, now);
  const results = await Promise.allSettled(['approve', 'decline'].map(d => decide(db, owner.id, p.id, p.hash, d, now + 1)));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.filter(x => x.status === 'rejected').length, 1);
  db.close();
});

test('declined proposals cannot subsequently be approved', async () => {
  const db = database();
  const p = await createDemo(db, owner.id, now);
  assert.equal((await decide(db, owner.id, p.id, p.hash, 'decline', now + 1)).status, 'declined');
  await assert.rejects(decide(db, owner.id, p.id, p.hash, 'approve', now + 2));
  db.close();
});

test('HTTP requires identity and exact-origin JSON writes, and GET never approves', async () => {
  const db = database();
  const env = envFor(db);
  const handler = createHandler({ authorize: async () => owner, now: () => now });
  const unauth = createHandler({ authorize: async () => { throw Object.assign(new Error('Sign in required'), { status: 401 }); } });
  assert.equal((await unauth(new Request(origin + '/api/proposals'), env)).status, 401);
  for (const headers of [ {}, {'Origin': 'https://evil.example', 'Content-Type': 'application/json'}, {'Origin': origin, 'Content-Type': 'text/plain'}]) {
    assert.ok((await handler(new Request(origin + '/api/demo', { method:'POST', headers, body:'{}' }), env)).status >= 400);
  }
  const headers = { Origin: origin, 'Content-Type':'application/json' };
  const made = await handler(new Request(origin + '/api/demo', {method:'POST', headers, body:'{}'}), env);
  assert.equal(made.status, 201);
  const {proposal:p} = await made.json();
  assert.equal((await handler(new Request(origin + `/api/proposals/${p.id}/decision`), env)).status, 405);
  assert.equal((await listProposals(db, owner.id, now))[0].status, 'pending');
  const reviewed = await handler(new Request(origin + `/api/proposals/${p.id}/decision`, {method:'POST', headers, body:JSON.stringify({decision:'approve', hash:p.hash})}), env);
  assert.equal(reviewed.status, 200);
  assert.equal((await reviewed.json()).proposal.status, 'approved');
  assert.equal((await handler(new Request(origin + '/api/orders', {method:'POST', headers, body:'{}'}), env)).status, 404);
  db.close();
});

test('malformed, oversized, foreign-host and unknown input fail closed', async () => {
  const db = database();
  const handler = createHandler({authorize:async () => owner, now:() => now});
  const env = envFor(db);
  const headers = {Origin:origin, 'Content-Type':'application/json'};
  assert.equal((await handler(new Request(origin + '/api/demo', {method:'POST',headers,body:'{'}),env)).status,400);
  assert.equal((await handler(new Request(origin + '/api/demo', {method:'POST',headers,body:'x'.repeat(17000)}),env)).status,413);
  assert.equal((await handler(new Request(origin + '/api/demo', {method:'POST',headers,body:'{"mode":"live"}'}),env)).status,400);
  assert.equal((await handler(new Request('https://evil.example/api/demo',{method:'POST',headers,body:'{}'}),env)).status,403);
  assert.equal((await handler(new Request(origin+'/api/demo',{method:'POST',headers,body:'{}'}),{DB:db})).status,503);
  db.close();
});
