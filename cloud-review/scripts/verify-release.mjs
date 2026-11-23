import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {releaseDigest,expectedMigrations} from './release-manifest.mjs';
const startedDigest=releaseDigest();
for(const command of [['test'],['run','test:runtime']]) {
  const result=spawnSync('npm',command,{stdio:'inherit',env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  if(result.status!==0)process.exit(result.status??1);
}
if(releaseDigest()!==startedDigest){console.error('Release verification rejected: files changed while checks were running. Rerun against the final files.');process.exit(1);}
mkdirSync('.local',{recursive:true,mode:0o700});
const receipt={verifiedAt:new Date().toISOString(),digest:startedDigest,migrations:expectedMigrations(),unitPassed:true,runtimePassed:true,realOrdersSubmitted:0};
writeFileSync('.local/verified-release.json',JSON.stringify(receipt,null,2)+'\n',{mode:0o600});
console.log('Exact release verified: unit and isolated runtime checks passed; no live orders sent.');
