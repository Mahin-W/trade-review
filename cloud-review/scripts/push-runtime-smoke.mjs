// Exercise native workerd fetch and isolated D1 with generated keys/intercepted IO.
// This test never reads hosted secrets or contacts a push service.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';

const source = `
import {saveSubscription,sendNotification} from './src/push.mjs';
const base64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
export default {async fetch(request,workerEnv) {
  const path = new URL(request.url).pathname;
  const owner = 'isolated'+path;
  const signing = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const privateKey = await crypto.subtle.exportKey('jwk',signing.privateKey);
  const recipient = await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
  const subscription = {
    endpoint:'https://web.push.apple.com/isolated'+path,
    keys:{
      p256dh:base64url(await crypto.subtle.exportKey('raw',recipient.publicKey)),
      auth:base64url(crypto.getRandomValues(new Uint8Array(16)))
    }
  };
  await saveSubscription(workerEnv.DB,owner,subscription);
  const env = {
    VAPID_PUBLIC_KEY:base64url(await crypto.subtle.exportKey('raw',signing.publicKey)),
    VAPID_PRIVATE_KEY:privateKey.d,
    VAPID_SUBJECT:'https://example.com/contact'
  };
  // Omit the injectable fetcher: this must exercise workerd's native Request/fetch.
  const send = () => sendNotification(workerEnv.DB,owner,env,{test:true});
  const result = await send();
  return Response.json(path === '/reuse' ? [result,await send()] : result);
}};
`;

const bundle = await build({
  stdin:{contents:source,resolveDir:fileURLToPath(new URL('../',import.meta.url)),sourcefile:'push-runtime-fixture.mjs'},
  bundle:true,write:false,format:'esm',platform:'browser'
});
const outbound = [];
// Synthetic authorization values stay in memory and never appear in assertion output.
const authorizations = [];
const intercept = async request => {
  const url = new URL(request.url);
  authorizations.push(request.headers.get('authorization'));
  outbound.push({
    origin:url.origin,path:url.pathname,method:request.method,
    authorized:request.headers.has('authorization'),
    encoding:request.headers.get('content-encoding'),
    bytes:(await request.arrayBuffer()).byteLength
  });
  if (url.origin === 'https://web.push.apple.com' && url.pathname === '/isolated/redirect') {
    return new Response(null,{status:307,headers:{Location:'https://attacker.invalid/capture'}});
  }
  // Every destination is intercepted, including an incorrectly followed redirect.
  return new Response(null,{status:201});
};
const mf = new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,workers:[{
  name:'test-push-runtime',modules:true,script:bundle.outputFiles[0].text,
  compatibilityDate:'2026-11-15',d1Databases:['DB'],outboundService:intercept
}]}));
try {
  const db = await mf.getD1Database('DB');
  const migrations = new URL('../migrations/',import.meta.url);
  for (const path of readdirSync(migrations).filter(path => path.endsWith('.sql')).sort()) {
    // The pinned Wrangler parser preserves complete trigger statements.
    const sql = readFileSync(new URL(path,migrations),'utf8');
    for (const statement of unstable_splitSqlQuery(sql)) await db.prepare(statement).run();
  }
  const call = async path => {
    const response = await mf.dispatchFetch('https://isolated.invalid/'+path);
    assert.equal(response.status,200);
    return response.json();
  };
  assert.deepEqual(await call('delivery'),{accepted:1,failed:0,removed:0},'native fetch must send the encrypted push');
  assert.deepEqual(outbound,[{
    origin:'https://web.push.apple.com',path:'/isolated/delivery',method:'POST',
    authorized:true,encoding:'aes128gcm',bytes:4096
  }]);

  const redirected = await call('redirect');
  assert.equal(redirected.accepted,0,'a redirect is not push acceptance');
  assert.equal(redirected.failed,1);
  assert.equal(redirected.removed,0);
  assert.equal(redirected.failures?.[0]?.stage,'push','the redirect response must reach status handling');
  assert.equal(redirected.failures?.[0]?.status,307);
  assert.equal(outbound.length,2,'native fetch must not follow the redirect');

  const cacheRowsBefore = await db.prepare('SELECT COUNT(*) AS count FROM push_auth_cache').first();
  assert.deepEqual(await call('reuse'),[
    {accepted:1,failed:0,removed:0},
    {accepted:1,failed:0,removed:0}
  ]);
  assert.equal(outbound.length,4,'each repeated send must reach native fetch exactly once');
  assert.ok(authorizations[2] !== null && authorizations[2] === authorizations[3],'repeated sends must reuse identical VAPID authorization');
  const cacheRowsAfter = await db.prepare('SELECT COUNT(*) AS count FROM push_auth_cache').first();
  assert.equal(cacheRowsAfter.count-cacheRowsBefore.count,1,'repeated sends must persist only one cache row for their signing identity');
  assert.ok(outbound.every(request => request.origin === 'https://web.push.apple.com'),'no request or VAPID credential may reach the attacker origin');
  console.log('PASS: native workerd/D1 push delivery, persisted VAPID reuse, and redirect credential protection.');
} finally {await mf.dispose();}
