import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
export function releaseDigest(root=process.cwd()) {
  const files=['package.json','package-lock.json','wrangler.jsonc'];
  const walk=(relative)=>{for(const item of readdirSync(join(root,relative),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const path=join(relative,item.name);if(item.isDirectory())walk(path);else if(item.isFile())files.push(path);}};
  for(const dir of ['src','public','migrations','scripts','tests','ops','integrations'])walk(dir);
  const hash=createHash('sha256');for(const file of files.sort())hash.update(file).update('\0').update(readFileSync(join(root,file))).update('\0');
  return hash.digest('hex');
}
export function expectedMigrations(root=process.cwd()) {return readdirSync(join(root,'migrations')).filter(f=>f.endsWith('.sql')).sort();}
export function validateRelease(receipt,digest,now=Date.now()) {
  const at=Date.parse(receipt?.verifiedAt);
  if(!receipt||receipt.digest!==digest||receipt.unitPassed!==true||receipt.runtimePassed!==true||!Number.isFinite(at)||at>now+2000||now-at>86400000)throw new Error('Deployment blocked: run npm run verify:release against these exact files first.');
}
export function validateSchema(expected,applied) {
  if(!Array.isArray(applied)||applied.length!==expected.length||[...applied].sort().some((name,i)=>name!==[...expected].sort()[i]))throw new Error('Deployment blocked: remote migrations do not exactly match this release. Apply missing migrations or use a schema-compatible forward fix; do not restore a trading journal blindly.');
}
