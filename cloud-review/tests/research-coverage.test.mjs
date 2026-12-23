import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {database} from './db.mjs';
import {createResearch,listResearch,RESEARCH_LIMITS} from '../src/research-store.mjs';
import {createResearchRuns,scheduledResearchSlot} from '../src/research-runs.mjs';

const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const fn=name=>{const start=app.indexOf(`function ${name}(`);assert.ok(start>=0,name);return app.slice(start,app.indexOf('\n}\n',start)+2);};
const gap=new Function(`${fn('researchSourceGap')};return researchSourceGap;`)();
const valid=new Function('uuid',`${fn('validResearchReport')};return validResearchReport;`)(/^[a-f0-9-]{36}$/i);
const AT=Date.parse('2026-11-16T15:05:00.000Z'),iso=new Date(AT).toISOString();
const calendarForDate=async date=>[{date,open:'09:30',close:'16:00'}];

// One report through the real writer (lease, coverage check, store) and reader.
async function roundTrip(loaded,failed){
 const db=database();
 try{
  const runs=createResearchRuns(db,{now:()=>AT,calendarForDate}),slot=scheduledResearchSlot(AT,10);
  const started=await runs.start({runKey:slot.runKey,scheduledHour:10,attemptKey:'coverage'});
  const lease={runKey:slot.runKey,runToken:started.runToken},sources=Array.from({length:loaded},(_,i)=>({title:`Source ${i}`,url:`https://www.sec.gov/${i}`}));
  const coverage={windowStart:started.coverageWindowStart,windowEnd:iso,searches:1,sourceOpens:loaded+failed,unavailableSources:failed,sources:sources.map(s=>({url:s.url,accessedAt:iso}))};
  const payload={runKey:slot.runKey,title:'Public research',report:'Synthetic evidence.',asOf:iso,sources};
  const checked=await runs.prepareReport({...lease,...payload,coverage});
  const saved=await createResearch(db,'owner',payload,AT,{lease,beforeCreate:async()=>{}});
  await runs.recordReport({...lease,...payload,coverage},saved.report);
  return {limits:started.limits,checked,listed:(await listResearch(db,'owner',AT))[0]};
 }finally{db.close();}
}

test('fewer than four loaded sources shows limited coverage, with or without failures',async()=>{
 for(const [loaded,failed] of [[1,0],[3,0],[3,2]]){
  const {listed}=await roundTrip(loaded,failed);
  assert.ok(valid(listed));assert.match(gap(listed),/limited source coverage/,`${loaded} loaded, ${failed} failed`);
 }
});
test('four or more loaded sources show no warning even when other retrievals failed',async()=>{
 for(const [loaded,failed] of [[4,0],[4,3],[7,6]]){
  const {listed}=await roundTrip(loaded,failed);
  assert.ok(valid(listed));assert.equal(gap(listed),'',`${loaded} loaded, ${failed} failed`);
 }
});
test('a report at the run source and open limits is within budget for the writer and accepted by the reader',async()=>{
 const {runSources,runSourceOpens}=RESEARCH_LIMITS;
 const {limits,checked,listed}=await roundTrip(runSources,runSourceOpens-runSources);
 assert.equal(limits.sources,runSources);assert.equal(limits.sourceOpens,runSourceOpens);
 assert.equal(checked.overBudget,undefined);
 assert.equal(listed.sourceCoverage.sourceCount,runSources);assert.ok(valid(listed));
 assert.ok(runSources>RESEARCH_LIMITS.minSources&&runSources<=RESEARCH_LIMITS.sources);
});
test('the browser mirrors the shared research limits',()=>{
 assert.match(app,new RegExp(`count<${RESEARCH_LIMITS.minSources}\\b`));
 assert.match(app,new RegExp(`sourceCount<=${RESEARCH_LIMITS.sources}\\b`));
 assert.match(app,new RegExp(`unavailableSources<=${RESEARCH_LIMITS.displayedUnavailable}\\b`));
});
