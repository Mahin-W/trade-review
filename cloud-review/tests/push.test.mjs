import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { validateSubscription, saveSubscription, sendNotification } from '../src/push.mjs';

const keyPair = await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
const publicKey = Buffer.from(await crypto.subtle.exportKey('raw',keyPair.publicKey)).toString('base64url');
const signing = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
const signingJwk = await crypto.subtle.exportKey('jwk',signing.privateKey);
const envKeys = {
  VAPID_PUBLIC_KEY:Buffer.from(await crypto.subtle.exportKey('raw',signing.publicKey)).toString('base64url'),
  VAPID_PRIVATE_KEY:signingJwk.d,
  VAPID_SUBJECT:'https://review.example.com'
};
const subscription = {endpoint:'https://web.push.apple.com/test-device',expirationTime:null,keys:{p256dh:publicKey,auth:Buffer.alloc(16,3).toString('base64url')}};

test('push subscriptions reject unsafe URLs and malformed encryption keys', () => {
  assert.equal(validateSubscription(subscription).endpoint,subscription.endpoint);
  for (const endpoint of ['http://web.push.apple.com/test','https://localhost/test','https://web.push.apple.com.attacker.example/x','https://example.com/x','https://user:pass@web.push.apple.com/x','https://web.push.apple.com:444/x']) {
    assert.throws(() => validateSubscription({...subscription,endpoint}));
  }
  assert.throws(() => validateSubscription({...subscription,keys:{...subscription.keys,auth:'bad'}}));
  assert.throws(() => validateSubscription({...subscription,keys:{...subscription.keys,p256dh:'bad'}}));
});
test('push is encrypted, bounded and distinguishes accepted from delivered', async () => {
  const db=database();
  await saveSubscription(db,'owner',subscription,Date.now());
  let calls=0;
  const result=await sendNotification(db,'owner',envKeys,{title:'Test',body:'Open review',url:'/?proposal=abc'},async (url,options) => {
    calls++;
    assert.equal(url,subscription.endpoint);
    assert.equal(options.redirect,'manual');
    assert.equal(options.headers['content-encoding'],'aes128gcm');
    assert.match(options.headers.authorization,/^vapid /);
    assert.ok(options.signal);
    assert.ok(options.body instanceof Uint8Array);
    assert.ok(!Buffer.from(options.body).toString().includes('Open review'));
    return new Response(null,{status:201});
  });
  assert.equal(calls,1);
  assert.deepEqual(result,{accepted:1,failed:0,removed:0});
  assert.equal(result.delivered,undefined);
  db.close();
});
test('expired subscriptions are removed, transient push failures retained', async () => {
  const db=database();
  await saveSubscription(db,'owner',subscription,Date.now());
  assert.equal((await sendNotification(db,'owner',envKeys,{},async()=>new Response(null,{status:429}))).failed,1);
  assert.equal((await sendNotification(db,'owner',envKeys,{},async()=>{throw new Error('timeout');})).failed,1);
  const result=await sendNotification(db,'owner',envKeys,{},async()=>new Response(null,{status:410}));
  assert.deepEqual(result,{accepted:0,failed:0,removed:1});
  assert.deepEqual(await sendNotification(db,'owner',envKeys,{},async()=>{assert.fail('removed subscription used');}),{accepted:0,failed:0,removed:0});
  db.close();
});

test('repeated notifications reuse durable authorization while encrypting each message independently', async () => {
  const db=database();
  await saveSubscription(db,'owner',subscription,Date.now());
  const requests=[];
  const fetcher=async(_url,options)=>{requests.push(options);return new Response(null,{status:201});};
  for(let i=0;i<2;i++) {
    assert.deepEqual(await sendNotification(db,'owner',envKeys,{title:'Test',body:'Repeated message'},fetcher),
      {accepted:1,failed:0,removed:0});
  }
  // Boolean comparison avoids exposing a signed credential in assertion output.
  assert.ok(requests[0].headers.authorization===requests[1].headers.authorization);
  assert.notDeepEqual(requests[0].body,requests[1].body);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM push_auth_cache').first()).count,1);
  db.close();
});
test('device subscriptions are owner scoped and duplicates do not fan out', async () => {
  const db=database();
  await saveSubscription(db,'owner',subscription,Date.now());
  await saveSubscription(db,'owner',subscription,Date.now());
  let calls=0;
  const fetcher=async()=>{calls++;return new Response(null,{status:201});};
  assert.equal((await sendNotification(db,'other',envKeys,{},fetcher)).accepted,0);
  assert.equal((await sendNotification(db,'owner',envKeys,{},fetcher)).accepted,1);
  assert.equal(calls,1);
  db.close();
});

test('concurrent enrollment cannot exceed five devices', async () => {
  const db=database();
  for(let i=0;i<4;i++) await saveSubscription(db,'owner',{...subscription,endpoint:subscription.endpoint+i},Date.now());
  let arrived=0,release;
  const barrier=new Promise(resolve=>{release=resolve;});
  const delayed={prepare(sql){
    const statement=db.prepare(sql);
    if(sql.includes('COUNT(*)')) {
      const first=statement.first.bind(statement);
      statement.first=async()=>{
        const value=await first();
        if(++arrived===2) release();
        await barrier;
        return value;
      };
    }
    return statement;
  }};
  const results=await Promise.allSettled([4,5].map(i=>saveSubscription(delayed,'owner',{...subscription,endpoint:subscription.endpoint+i},Date.now())));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM subscriptions WHERE owner=?').bind('owner').first()).count,5);
  db.close();
});

test('off-curve P-256 keys are rejected before durable enrollment', async () => {
  const db=database();
  const badKey=Buffer.alloc(65);badKey[0]=4;
  await assert.rejects(saveSubscription(db,'owner',{...subscription,keys:{...subscription.keys,p256dh:badKey.toString('base64url')}},Date.now()));
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM subscriptions').first()).count,0);
  db.close();
});

test('push failure identifies the stage and allowlisted provider code without leaking response data', async () => {
  const db=database();
  await saveSubscription(db,'owner',subscription,Date.now());
  const result=await sendNotification(db,'owner',envKeys,{},async()=>new Response(JSON.stringify({reason:'BadJwtToken',endpoint:'private-device-sentinel'}),{status:403}));
  assert.deepEqual(result.failures,[{stage:'push',status:403,code:'BadJwtToken'}]);
  assert.ok(!JSON.stringify(result).includes('private-device'));
  const unknown=await sendNotification(db,'owner',envKeys,{},async()=>new Response(JSON.stringify({reason:'private-secret-sentinel'}),{status:500}));
  assert.deepEqual(unknown.failures,[{stage:'push',status:500,code:'Unspecified'}]);
  assert.ok(!JSON.stringify(unknown).includes('private-secret'));
  db.close();
});

test('local preparation and network failures are not mislabeled as provider rejection', async () => {
  const db=database();
  await saveSubscription(db,'owner',subscription,Date.now());
  const prepare=await sendNotification(db,'owner',{...envKeys,VAPID_PRIVATE_KEY:'malformed'}, {},async()=>{assert.fail('must not send');});
  assert.equal(prepare.failures[0].stage,'prepare');
  const network=await sendNotification(db,'owner',envKeys,{},async()=>{throw Object.assign(new Error('private-network-sentinel'),{name:'TimeoutError'});});
  assert.deepEqual(network.failures,[{stage:'transport',status:null,code:'TimeoutError'}]);
  assert.ok(!JSON.stringify(network).includes('private-network'));
  db.close();
});
