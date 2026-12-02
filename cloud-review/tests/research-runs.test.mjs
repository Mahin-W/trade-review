import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createResearchRuns,createResearchRunGuard,scheduledResearchSlot} from '../src/research-runs.mjs';
import {createPortfolioReview} from '../src/portfolio-review.mjs';
import {createResearch} from '../src/research-store.mjs';
const NOW=Date.parse('2026-11-16T15:05:00.000Z'),key='research-20261116T15';
const calendarForDate=async date=>[{date,open:'09:30',close:'16:00'}];
const start={runKey:key,scheduledHour:10,attemptKey:'fixture'};
function draft(lease,at=NOW){return {runKey:key,runToken:lease.runToken,title:'Public research',report:'Synthetic research evidence.',asOf:new Date(at).toISOString(),sources:[{title:'SEC',url:'https://www.sec.gov/'}],coverage:{windowStart:lease.coverageWindowStart,windowEnd:new Date(at).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:'https://www.sec.gov/',accessedAt:new Date(at).toISOString()}]}};}
test('server-observed market data and declared current coverage support immutable no-change completion',async()=>{
 const db=database();let at=NOW;const runs=createResearchRuns(db,{now:()=>at,calendarForDate});try{
  // A pre-upgrade in-flight slot retains its original public-only contract.
  await db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,kind,scheduled_hour,slot_at) VALUES('owner',?,'STARTED',?,'scheduled',10,?)").bind(key,NOW,Date.parse(scheduledResearchSlot(NOW,10).slotAt)).run();
  const first=await runs.start(start);assert.equal(first.status,'STARTED');at+=60000;assert.deepEqual(await runs.start(start),first);
  const input=draft(first,at),benchmark={symbol:'SPY',quote:{isFresh:true},history:{status:'complete'}};await runs.recordMarket(input,{retrievedAt:new Date(at).toISOString(),calendar:{status:'available'},symbols:[benchmark],benchmark});
  const completion={runKey:key,runToken:first.runToken,outcome:'no_material_change',coverage:input.coverage};
  const completed=await runs.complete(completion);assert.equal(completed.status,'COMPLETED');assert.equal(completed.finishedAt,new Date(at).toISOString());assert.equal(completed.coverage.sourceVerification,'model_reported_unverified');
  at+=86400000;assert.deepEqual(await runs.complete(completion),completed);assert.equal((await runs.start(start)).alreadyComplete,true);
  await assert.rejects(runs.complete({...completion,outcome:'failed',failureReason:'OTHER'}),e=>e.status===409);
 }finally{db.close();}
});
test('report completion requires a real attached report and prior coverage contains no private report contents',async()=>{
 const db=database(),runs=createResearchRuns(db,{now:()=>NOW,calendarForDate,portfolioEnv:{ALPACA_EXPECTED_ACCOUNT_ID:'fixture'}});try{
  const lease=await runs.start(start),input=draft(lease),completion={runKey:key,runToken:lease.runToken,outcome:'report_created'};
  await assert.rejects(runs.complete({...completion,reportId:crypto.randomUUID()}),e=>e.status===409);
  const {runToken,coverage,...payload}=input,saved=await createResearch(db,'owner',payload,NOW,{beforeCreate:()=>runs.prepareReport(input)});await runs.recordReport(input,saved.report);
  await db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(NOW).run();
  await createResearchRunGuard(db,{now:()=>NOW})({...input,symbols:[]},{operation:'context'});
  await createPortfolioReview({DB:db,APP_ORIGIN:'https://review.example.com',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'fixture'},
   {...input,context:{asOf:new Date(NOW).toISOString(),positions:[]}},{now:()=>NOW,readMarket:async()=>assert.fail('Empty holdings must not fetch')});
  const receipt=await runs.complete({...completion,reportId:saved.report.id});assert.equal(receipt.reportId,saved.report.id);assert.equal((await runs.list()).length,1);
  const baseline=await runs.baseline();assert.equal(baseline.runKey,key);assert.equal(baseline.coverage.sourceCount,1);assert.doesNotMatch(JSON.stringify(baseline),/Synthetic research|www.sec.gov/);
 }finally{db.close();}
});
test('run identities, outcomes and timestamp injection reject before creating rows; slots follow Eastern DST',async()=>{
 const db=database(),runs=createResearchRuns(db,{now:()=>NOW,calendarForDate});try{
  for(const input of [{...start,runKey:'research-20260230T15'},{...start,runKey:'research-20261115T15'},{...start,owner:'other'},{...start,startedAt:new Date(NOW).toISOString()}])await assert.rejects(runs.start(input));
  const lease=await runs.start(start);
  for(const input of [{outcome:'approved'},{outcome:'no_material_change',reportId:crypto.randomUUID()},{outcome:'failed',error:'private exception'}])await assert.rejects(runs.complete({runKey:key,runToken:lease.runToken,...input}));
  assert.equal((await runs.list())[0].status,'STARTED');
  assert.equal(scheduledResearchSlot(Date.parse('2026-07-01T14:00:00Z'),9).slotAt,'2026-07-01T13:00:00.000Z');
  assert.equal(scheduledResearchSlot(NOW,9).slotAt,'2026-11-16T14:00:00.000Z');
 }finally{db.close();}
});

// On 2026-12-01 the 13:00 slot ran 6 web searches against a budget of 5,
// declared the true count, and the server refused the report with HTTP 400. The
// run ended TOOL_LIMIT: no report, no holdings review, no cards -- while the
// searches had already been spent, so refusing saved nothing. A smaller number
// would have been accepted, which paid better for under-reporting than for the
// truth. Web search is a built-in tool this server cannot gate; the budget is
// an instruction, and an overrun is evidence to record, not a reason to bin an
// hour of research.
async function completedWithSearches(searches){
 const db=database();let at=NOW;const runs=createResearchRuns(db,{now:()=>at,calendarForDate});
 try{
  // Same pre-upgrade public-only row the first test uses, so the completion
  // under test is the coverage rule and not the private-portfolio stage.
  await db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,kind,scheduled_hour,slot_at) VALUES('owner',?,'STARTED',?,'scheduled',10,?)").bind(key,NOW,Date.parse(scheduledResearchSlot(NOW,10).slotAt)).run();
  const lease=await runs.start(start);at+=60000;
  const input=draft(lease,at),benchmark={symbol:'SPY',quote:{isFresh:true},history:{status:'complete'}};
  await runs.recordMarket(input,{retrievedAt:new Date(at).toISOString(),calendar:{status:'available'},symbols:[benchmark],benchmark});
  return await runs.complete({runKey:key,runToken:lease.runToken,outcome:'no_material_change',coverage:{...input.coverage,searches}});
 } finally { db.close(); }
}

test('an honest search overrun is recorded, not punished with the whole slot',async()=>{
 const completed=await completedWithSearches(6);
 assert.equal(completed.status,'COMPLETED','one search over budget must not destroy an hour of research');
 assert.equal(completed.coverage.searches,6,'the honest count is stored, never clamped to look compliant');
 assert.deepEqual(completed.coverage.overBudget,{searches:1},'the overrun is recorded so it stays visible');
});

test('a within-budget report records no overrun, and an implausible count is still refused',async()=>{
 const completed=await completedWithSearches(5);
 assert.equal(completed.coverage.searches,5);
 assert.equal(completed.coverage.overBudget,null,'nothing to record when the run stayed inside its budget');
 // Shape and plausibility are still enforced; only the budget stopped being fatal.
 await assert.rejects(completedWithSearches(5000),error=>error.status===400);
 await assert.rejects(completedWithSearches(-1),error=>error.status===400);
 await assert.rejects(completedWithSearches(2.5),error=>error.status===400);
});

test('a two-search overrun survives too, and sources over budget are recorded not refused',async()=>{
 // Raising only the server rule left the MCP input schema rejecting 7 searches,
 // so an overrun of two still cost the slot. The boundary now sits at the edge
 // of plausibility, not one past the budget.
 const completed=await completedWithSearches(7);
 assert.equal(completed.status,'COMPLETED');
 assert.deepEqual(completed.coverage.overBudget,{searches:2});
});
