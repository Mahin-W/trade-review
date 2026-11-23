import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {releaseDigest,expectedMigrations,validateRelease,validateSchema} from './release-manifest.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8'));
if (!/^https:\/\/[^/]+$/.test(config.vars?.APP_ORIGIN || '') ||
    !/^[a-f0-9-]{36}$/.test(config.d1_databases?.[0]?.database_id || '') ||
    config.d1_databases[0].database_id==='00000000-0000-0000-0000-000000000000') {
  console.error('Deployment blocked: provision D1 and configure the HTTPS app origin first. See README.md.');
  process.exit(1);
}
try {
  validateRelease(JSON.parse(readFileSync('.local/verified-release.json','utf8')),releaseDigest());
  const raw=execFileSync(process.execPath,['node_modules/wrangler/bin/wrangler.js','d1','execute',config.d1_databases[0].database_name,'--remote','--command','SELECT name FROM d1_migrations ORDER BY id','--json'],{encoding:'utf8',env:{...process.env,WRANGLER_SEND_METRICS:'false'},maxBuffer:1024*1024});
  const result=JSON.parse(raw);
  if(!Array.isArray(result)||result.length!==1||result[0].success!==true)throw new Error('Remote schema verification did not succeed.');
  validateSchema(expectedMigrations(),result[0].results.map(row=>row.name));
} catch(error) {
  console.error(error.message?.startsWith('Deployment blocked:')?error.message:'Deployment blocked: verified release receipt or remote schema could not be checked. Run npm run verify:release, check Wrangler authentication, and apply the reviewed migrations.');
  process.exit(1);
}
console.log('Verified release and remote schema match. Database and HTTPS origin are configured.');
