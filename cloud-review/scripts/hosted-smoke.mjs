// Public and negative checks only; never enrolls a passkey or submits a trade.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const config=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const origin=config.vars.APP_ORIGIN;
const call=(path,options={})=>fetch(origin+path,{redirect:'error',signal:AbortSignal.timeout(15000),...options});
const status=await call('/api/auth/status');
assert.equal(status.status,200);
assert.equal(status.headers.get('cache-control'),'no-store');
const auth=await status.json();
assert.equal(auth.authenticated,false);
for(const path of ['/api/session','/api/proposals','/api/research','/api/broker','/api/trade-intents','/api/holdings/HPE/details','/api/holdings/history?range=1D','/api/portfolio/history?range=1D','/api/trading/portfolio-reviews/11111111-1111-4111-8111-111111111111']) assert.equal((await call(path)).status,401);
for(const path of ['/api/demo','/api/subscriptions','/api/notifications/test','/api/proposals/00000000-0000-0000-0000-000000000000/decision','/api/trading/activate','/api/trading/claude-access','/api/trading/pause',
  ...['decision','reconcile','recover','cancel','cancel-protection'].map(action=>'/api/trade-intents/00000000-0000-0000-0000-000000000000/'+action),
  ...['passkeys/list','passkeys/add/options','passkeys/add/verify','passkeys/revoke','recovery/create','logout-all'].map(action=>'/api/auth/'+action)]) {
  assert.equal((await call(path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})).status,401,path);
}
const forged=await call('/api/auth/register/options',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({setupToken:'invalid-bootstrap-code-for-negative-test'})});
assert.equal(forged.status,auth.enrolled?409:403);
assert.equal((await call('/api/auth/login/options',{method:'POST',headers:{Origin:'https://example.net','Content-Type':'application/json'},body:'{}'})).status,403);
for(const path of ['/.local/provisioning.json','/.local/hosted-secrets.json','/.local/hosted-alpaca-secrets.json','/.local/paper.env','/.local/START-HERE.html','/.local/iphone-setup.html','/.local/connector-setup.html','/.local/preview-four-tabs.mjs','/src/passkeys.mjs','/.env']) assert.equal((await call(path)).status,404,path);
// Cloudflare Assets canonicalizes this HTML file to a same-origin pretty URL.
// Verify the exact redirect instead of allowing arbitrary redirects in any check.
const chartAttributionRedirect=await call('/chart-attribution.html',{redirect:'manual'});
assert.equal(chartAttributionRedirect.status,307,'chart attribution canonical redirect');
assert.equal(chartAttributionRedirect.headers.get('location'),'/chart-attribution');
assert.equal(new URL(chartAttributionRedirect.headers.get('location'),origin).origin,origin);
for(const path of ['/','/app.js','/expanded-chart.js','/chart-attribution','/style.css','/sw.js','/vendor/passkeys.js','/vendor/charts.js','/vendor/lightweight-charts-LICENSE.txt','/vendor/lightweight-charts-NOTICE.txt','/vendor/fancy-canvas-LICENSE.txt','/manifest.webmanifest']) {
  const response=await call(path);
  assert.equal(response.status,200,path);
  assert.ok(response.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  const served=Buffer.from(await response.arrayBuffer());
  const local=readFileSync('public'+(path==='/'?'/index.html':path==='/chart-attribution'?'/chart-attribution.html':path));
  assert.equal(createHash('sha256').update(served).digest('hex'),createHash('sha256').update(local).digest('hex'),path);
}
console.log(JSON.stringify({result:'PASS',origin,ownerEnrolled:auth.enrolled,checks:'private API denial, bootstrap rejection, cross-origin denial, private files absent, exact deployed asset hashes'}));
