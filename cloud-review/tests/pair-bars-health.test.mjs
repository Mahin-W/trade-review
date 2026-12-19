import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {database} from './db.mjs';
import {pairBarsNeedsRefresh} from '../src/pair-bars.mjs';
import {runPairBarsRefresh,runPairBarsSelfHeal,runProtectionCron,PAIR_BARS_CRON,PAIR_ADVANCE_CRON} from '../src/cron-jobs.mjs';

const NOW=Date.parse('2026-12-18T15:00:00Z'); // Friday 10:00 NY
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
const obs=db=>db.prepare("SELECT * FROM health_observations WHERE component='pair_bars' AND subject=''").first();
const seedBars=(db,asOf)=>db.prepare("INSERT INTO pair_bars (symbol,as_of,closes,dates,refreshed_at) VALUES ('KO',?,'[1]','[\"x\"]','x')").bind(asOf).run();
const seedObs=(db,{attempt,success=null,ok=1})=>db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES('pair_bars','',?,'OK',?,?,0)").bind(ok,attempt,success).run();
const run=(db,result)=>quiet(()=>runPairBarsRefresh({DB:db},{refresh:async()=>result,transportFactory:()=>()=>{},now:()=>NOW}));

test('observation: ok refresh is recorded healthy',async()=>{
 const db=database();await run(db,{ok:true,symbols:90,pages:1,missing:[]});
 const o=await obs(db);assert.equal(o.ok,1);assert.equal(o.last_attempt,NOW);assert.equal(o.last_success,NOW);
});
test('observation: partial refresh is a warning, recorded ok so it never pages',async()=>{
 const db=database();await run(db,{ok:true,symbols:89,pages:1,missing:['X']});
 assert.equal((await obs(db)).ok,1);
 assert.equal((await db.prepare('SELECT COUNT(*) n FROM health_incidents').first()).n,0);
});
test('observation: failure is recorded with the refresh code and opens an incident',async()=>{
 const db=database();await run(db,{ok:false,code:'PAGINATION_LIMIT'});
 const o=await obs(db);assert.equal(o.ok,0);assert.equal(o.code,'PAGINATION_LIMIT');assert.equal(o.failures,1);
 assert.equal((await db.prepare("SELECT COUNT(*) n FROM health_incidents WHERE component='pair_bars'").first()).n,1);
});
test('observation: a throwing refresh is recorded as PROVIDER_UNAVAILABLE and a broken db never throws',async()=>{
 const db=database();
 await quiet(()=>runPairBarsRefresh({DB:db},{refresh:async()=>{throw new Error('x');},transportFactory:()=>()=>{},now:()=>NOW}));
 assert.equal((await obs(db)).code,'PROVIDER_UNAVAILABLE');
 const r=await run({prepare(){throw new Error('db down');},batch(){throw new Error('db down');}},{ok:true,symbols:1,pages:1,missing:[]});
 assert.equal(r.ok,true);
});
test('missing observation is not an outage: health reports no pair_bars row',async()=>{
 const db=database();assert.equal(await obs(db),null);
 assert.equal((await db.prepare('SELECT COUNT(*) n FROM health_observations WHERE ok=0').first()).n,0);
});

test('needs refresh: empty table, even with no prior attempt',async()=>{
 assert.equal(await pairBarsNeedsRefresh({db:database(),now:NOW}),true);
});
test('needs refresh: skips when the cache is fresh',async()=>{
 const db=database();await seedBars(db,'2026-12-17');
 assert.equal(await pairBarsNeedsRefresh({db,now:NOW}),false);
});
test('needs refresh: stale newest as_of after 09:05 ET on a weekday',async()=>{
 const db=database();await seedBars(db,'2026-12-16');
 assert.equal(await pairBarsNeedsRefresh({db,now:NOW}),true);
 assert.equal(await pairBarsNeedsRefresh({db,now:Date.parse('2026-12-18T14:04:00Z')}),false,'09:04 ET is too early');
 assert.equal(await pairBarsNeedsRefresh({db,now:Date.parse('2026-12-19T15:00:00Z')}),false,'Saturday');
});
test('needs refresh: skips when the last attempt was under 60 minutes ago',async()=>{
 const db=database();await seedObs(db,{attempt:NOW-59*60000,ok:0});
 assert.equal(await pairBarsNeedsRefresh({db,now:NOW}),false);
 const old=database();await seedObs(old,{attempt:NOW-61*60000,ok:0});
 assert.equal(await pairBarsNeedsRefresh({db:old,now:NOW}),true);
});
test('needs refresh: a refresh that succeeded today is final',async()=>{
 const db=database();await seedBars(db,'2026-12-16');await seedObs(db,{attempt:NOW-120*60000,success:NOW-120*60000});
 assert.equal(await pairBarsNeedsRefresh({db,now:NOW}),false);
});

test('self-heal runs the refresh when needed, skips otherwise, and swallows errors',async()=>{
 const seen=[];
 const refresh=async()=>{seen.push('r');return {ok:true};};
 assert.deepEqual(await runPairBarsSelfHeal({DB:{}},{needsRefresh:async()=>true,refresh,now:()=>NOW}),{ok:true});
 assert.equal(await runPairBarsSelfHeal({DB:{}},{needsRefresh:async()=>false,refresh,now:()=>NOW}),null);
 assert.equal(seen.length,1);
 assert.equal(await runPairBarsSelfHeal({DB:{}},{needsRefresh:async()=>{throw new Error('x');},refresh}),null);
 assert.equal(await runPairBarsSelfHeal({DB:{}},{needsRefresh:async()=>true,refresh:async()=>{throw new Error('x');}}),null);
});
test('self-heal against a real empty table writes the observation',async()=>{
 const db=database();
 await quiet(()=>runPairBarsSelfHeal({DB:db},{refresh:(env,o)=>runPairBarsRefresh(env,{...o,refresh:async()=>({ok:true,symbols:1,pages:1,missing:[]}),transportFactory:()=>()=>{}}),now:()=>NOW}));
 assert.equal((await obs(db)).last_attempt,NOW);
 assert.equal(await pairBarsNeedsRefresh({db,now:NOW+60000}),false);
});

test('a throwing self-heal never changes the protection outcome',async()=>{
 const result={processed:3};
 assert.equal(await runProtectionCron({},{protection:async()=>result,selfHeal:async()=>{throw new Error('boom');}}),result);
 const failure=new Error('protection down');
 await assert.rejects(runProtectionCron({},{protection:async()=>{throw failure;},selfHeal:async()=>{throw new Error('boom');}}),e=>e===failure);
 let healed=0;
 await runProtectionCron({},{protection:async()=>result,selfHeal:async()=>{healed++;}});assert.equal(healed,1);
});

test('cron strings: exact match',()=>{
 assert.equal(PAIR_BARS_CRON,'0 13 * * 1-5');
 for(const file of ['wrangler.jsonc','wrangler.example.jsonc']){
  const crons=JSON.parse(readFileSync(new URL('../'+file,import.meta.url),'utf8').replace(/^\s*\/\/.*$/gm,'')).triggers.crons;
  assert.deepEqual(crons,['*/3 * * * *','*/5 * * * *',PAIR_BARS_CRON,PAIR_ADVANCE_CRON],file);
 }
});
