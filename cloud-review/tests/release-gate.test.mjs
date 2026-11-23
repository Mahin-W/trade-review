import test from 'node:test';
import assert from 'node:assert/strict';
const gate=await import('../scripts/release-manifest.mjs').catch(()=>null);
test('release gate rejects unverified changed code and stale or future receipts',()=>{
 assert.ok(gate,'Release verification gate must exist');
 const now=Date.now(),digest='a'.repeat(64),good={digest,verifiedAt:new Date(now).toISOString(),unitPassed:true,runtimePassed:true};
 assert.doesNotThrow(()=>gate.validateRelease(good,digest,now));
 for(const bad of [null,{...good,digest:'b'.repeat(64)},{...good,unitPassed:false},{...good,runtimePassed:false},{...good,verifiedAt:new Date(now-86400001).toISOString()},{...good,verifiedAt:new Date(now+60000).toISOString()}])assert.throws(()=>gate.validateRelease(bad,digest,now));
});
test('release gate requires exact migration compatibility including refusing unknown newer schema',()=>{
 assert.ok(gate,'Release verification gate must exist');
 const expected=['0001_a.sql','0002_b.sql'];
 assert.doesNotThrow(()=>gate.validateSchema(expected,['0002_b.sql','0001_a.sql']));
 assert.throws(()=>gate.validateSchema(expected,['0001_a.sql']));
 assert.throws(()=>gate.validateSchema(expected,[...expected,'0003_future.sql']));
});
