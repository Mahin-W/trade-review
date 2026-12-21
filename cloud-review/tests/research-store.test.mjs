import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createResearch, listResearch, getResearchStatus, consumeResearchRequest, researchRunKey } from '../src/research-store.mjs';

const NOW = Date.parse('2026-11-15T15:30:00.000Z');
const input = (changes = {}) => ({
  runKey: 'research-20261115T15', title: 'Public market research',
  report: 'Research only. The source is evidence, not an execution instruction.',
  asOf: new Date(NOW).toISOString(),
  sources: [{title:'Public release',url:'https://www.sec.gov/newsroom'}],
  ...changes
});

test('create returns a durable research-only report receipt', async () => {
  const db = database();
  try {
    const result = await createResearch(db, 'owner', input(), NOW);
    assert.equal(result?.created, true);
    assert.equal(result.report.mode, 'research');
    assert.equal(result.report.title, input().title);
    assert.equal(result.report.report, input().report);
    assert.equal(result.report.asOf, input().asOf);
    assert.equal(result.report.createdAt, new Date(NOW).toISOString());
    assert.match(result.report.id, /^[a-f0-9-]{36}$/);
    assert.match(result.report.contentHash, /^[a-f0-9]{64}$/);
  } finally { db.close(); }
});

const failure = status => error => error?.status === status;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('listing and status expose immutable report and receipt without approval state', async () => {
  const db=database();
  try {
    const {report}=await createResearch(db,'owner',input(),NOW);
    assert.deepEqual(await listResearch(db,'owner',NOW),[report]);
    const receipt=await getResearchStatus(db,'owner',input().runKey,NOW);
    assert.deepEqual(receipt,{id:report.id,runKey:report.runKey,mode:'research',asOf:report.asOf,createdAt:report.createdAt,contentHash:report.contentHash});
    assert.equal(await getResearchStatus(db,'owner','research-20261115T14',NOW),null);
    assert.equal('order' in report,false);
    assert.equal('status' in report,false);
  } finally {db.close();}
});
test('list coverage is optional and comes only from the matching attached report without exposing source details',async()=>{
 const db=database();try{
  const first=await createResearch(db,'owner',input(),NOW),second=await createResearch(db,'owner',input({runKey:'research-20261115T14'}),NOW);
  const coverage={sources:[{url:'https://www.sec.gov/private-observation-sentinel',accessedAt:new Date(NOW).toISOString()}],sourceOpens:2,unavailableSources:1};
  await db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,public_report_id,coverage) VALUES('owner',?,'STARTED',?,?,?)").bind(first.report.runKey,NOW,second.report.id,JSON.stringify(coverage)).run();
  assert.ok((await listResearch(db,'owner',NOW)).every(report=>!('sourceCoverage' in report)));
  await db.prepare('UPDATE research_runs SET public_report_id=? WHERE run_key=?').bind(first.report.id,first.report.runKey).run();
  const reports=await listResearch(db,'owner',NOW),withCoverage=reports.find(report=>report.id===first.report.id);
  assert.deepEqual(withCoverage.sourceCoverage,{sourceCount:1,unavailableSources:1,sourceVerification:'model_reported_unverified'});
  assert.equal('sourceCoverage' in reports.find(report=>report.id===second.report.id),false);
  assert.doesNotMatch(JSON.stringify(reports),/private-observation-sentinel|accessedAt|sourceOpens/);
  assert.equal(withCoverage.contentHash,first.report.contentHash);
 }finally{db.close();}
});
test('a run that overran its soft budgets still lists (one row must not blank the whole Research page)',async()=>{
 const db=database();try{
  const {report}=await createResearch(db,'owner',input(),NOW);
  const sources=Array.from({length:7},(_,i)=>({url:`https://example.com/${i}`,accessedAt:new Date(NOW).toISOString()}));
  await db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,public_report_id,coverage) VALUES('owner',?,'STARTED',?,?,?)").bind(report.runKey,NOW,report.id,JSON.stringify({sources,sourceOpens:10,unavailableSources:3})).run();
  const [listed]=await listResearch(db,'owner',NOW);
  assert.deepEqual(listed.sourceCoverage,{sourceCount:7,unavailableSources:3,sourceVerification:'model_reported_unverified'});
 }finally{db.close();}
});
test('malformed attached coverage fails safely instead of claiming complete source coverage',async()=>{
 const db=database();try{
  const {report}=await createResearch(db,'owner',input(),NOW);
  await db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,public_report_id,coverage) VALUES('owner',?,'STARTED',?,?,?)").bind(report.runKey,NOW,report.id,'PRIVATE_INVALID_COVERAGE_SENTINEL').run();
  await assert.rejects(listResearch(db,'owner',NOW),error=>error.status===503&&!error.message.includes('PRIVATE_'));
  for(const coverage of [{sources:[{}],sourceOpens:1,unavailableSources:1},{sources:[{}],sourceOpens:2,unavailableSources:-1},{sources:[],sourceOpens:1,unavailableSources:1}]){
   await db.prepare('UPDATE research_runs SET coverage=? WHERE run_key=?').bind(JSON.stringify(coverage),report.runKey).run();
   await assert.rejects(listResearch(db,'owner',NOW),error=>error.status===503);
  }
 }finally{db.close();}
});

test('a retry returns the same report once even when key ordering changes', async () => {
  const db=database();
  try {
    const first=await createResearch(db,'owner',input(),NOW);
    const reordered={sources:[{url:input().sources[0].url,title:input().sources[0].title}],asOf:input().asOf,report:input().report,title:input().title,runKey:input().runKey};
    const replay=await createResearch(db,'owner',reordered,NOW+2*DAY);
    assert.equal(replay.created,false);
    assert.deepEqual(replay.report,first.report);
    assert.equal((await listResearch(db,'owner',NOW+2*DAY)).length,1);
  } finally {db.close();}
});

test('concurrent identical writes create exactly one report', async () => {
  const db=database();
  try {
    const results=await Promise.all(Array.from({length:24},()=>createResearch(db,'owner',input(),NOW)));
    assert.equal(results.filter(result=>result.created).length,1);
    assert.equal(new Set(results.map(result=>result.report.id)).size,1);
  } finally {db.close();}
});

test('same key with changed immutable content conflicts and preserves original', async () => {
  const db=database();
  try {
    const first=await createResearch(db,'owner',input(),NOW);
    for (const change of [{report:'Changed text'},{title:'Changed title'},{asOf:new Date(NOW-1000).toISOString()},{sources:[{title:'Changed source',url:'https://www.sec.gov/newsroom'}]}]) {
      await assert.rejects(createResearch(db,'owner',input(change),NOW),failure(409));
    }
    assert.deepEqual((await listResearch(db,'owner',NOW))[0],first.report);
  } finally {db.close();}
});

test('concurrent conflicting writes cannot overwrite the winning report', async () => {
  const db=database();
  try {
    const results=await Promise.allSettled([
      createResearch(db,'owner',input(),NOW),
      createResearch(db,'owner',input({report:'A competing immutable report'}),NOW)
    ]);
    assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
    assert.equal(results.find(result=>result.status==='rejected').reason.status,409);
    const winner=results.find(result=>result.status==='fulfilled').value.report;
    assert.deepEqual(await listResearch(db,'owner',NOW),[winner]);
  } finally {db.close();}
});

test('only the fixed server-side owner can use storage or quotas', async () => {
  const db=database();
  try {
    for (const owner of [undefined,null,'other','','OWNER']) {
      await assert.rejects(createResearch(db,owner,input(),NOW),failure(403));
      await assert.rejects(listResearch(db,owner,NOW),failure(403));
      await assert.rejects(getResearchStatus(db,owner,input().runKey,NOW),failure(403));
      await assert.rejects(consumeResearchRequest(db,owner,NOW),failure(403));
    }
    assert.deepEqual(await listResearch(db,'owner',NOW),[]);
  } finally {db.close();}
});

test('strict payload boundaries reject account and execution properties', async () => {
  const db=database();
  try {
    const invalid=[null,[],{},input({owner:'other'}),input({order:{side:'buy'}}),input({runKey:undefined}),input({title:' '}),input({title:'x'.repeat(121)}),input({report:' '}),input({report:'x'.repeat(12001)}),input({report:'bad\u0000report'}),input({sources:[]}),input({sources:Array(13).fill(input().sources[0])}),input({sources:[{...input().sources[0],privateKey:'secret'}]}),input({sources:[{title:'',url:'https://www.sec.gov/'}]}),input({sources:[{title:'x'.repeat(161),url:'https://www.sec.gov/'}]})];
    for(const value of invalid) await assert.rejects(createResearch(db,'owner',value,NOW),failure(400));
    assert.deepEqual(await listResearch(db,'owner',NOW),[]);
  } finally {db.close();}
});

test('source URL validation rejects unsafe schemes and private or ambiguous hosts', async () => {
  const db=database();
  try {
    const urls=['http://www.sec.gov/','javascript:alert(1)','https://name:password@example.com/','https://example.com:8443/','https://localhost/','https://a.localhost/','https://127.0.0.1/','https://127.1/','https://2130706433/','https://[::1]/','https://a.internal/','https://a.local/','https://example.com./','https://example.com/'+ 'x'.repeat(2048)];
    for(const url of urls) await assert.rejects(createResearch(db,'owner',input({sources:[{title:'Evidence',url}]}),NOW),failure(400));
  } finally {db.close();}
});

test('text remains literal and valid maximum-length reports fit while aggregate bytes are bounded', async () => {
  const db=database();
  try {
    const prefix='<script>throw new Error("not executed")</script>\n';
    const report=prefix+'x'.repeat(12_000-prefix.length);
    assert.equal(report.length,12_000);
    const created=await createResearch(db,'owner',input({title:'x'.repeat(120),report}),NOW);
    assert.equal(created.report.report,report);
    const url='https://www.sec.gov/'+ 'a'.repeat(2_048-'https://www.sec.gov/'.length);
    await assert.rejects(createResearch(db,'owner',input({
      runKey:'research-20261115T14',report:'界'.repeat(12_000),
      sources:Array.from({length:12},()=>({title:'界'.repeat(160),url}))
    }),NOW),failure(400));
  } finally {db.close();}
});

test('timestamps require real UTC dates and newly created reports must be fresh', async () => {
  const db=database();
  try {
    const dates=['2026-02-30T15:30:00.000Z','2026-11-15','not a date','2026-11-15T15:30:00-05:00',new Date(NOW-DAY-1).toISOString(),new Date(NOW+5*60_000+1).toISOString()];
    for(const asOf of dates) await assert.rejects(createResearch(db,'owner',input({asOf}),NOW),failure(400));
    await assert.rejects(createResearch(db,'owner',input({sources:[{...input().sources[0],publishedAt:'2026-02-30T00:00:00.000Z'}]}),NOW),failure(400));
    await assert.rejects(createResearch(db,'owner',input({sources:[{...input().sources[0],publishedAt:new Date(NOW+5*60_000+1).toISOString()}]}),NOW),failure(400));
    const lower=await createResearch(db,'owner',input({asOf:new Date(NOW-DAY).toISOString()}),NOW);
    assert.equal(lower.created,true);
    const upper=await createResearch(db,'owner',input({runKey:'research-20261115T14',asOf:new Date(NOW+5*60_000).toISOString()}),NOW);
    assert.equal(upper.created,true);
  } finally {db.close();}
});

test('hourly run keys are UTC, reject invalid calendar slots, and accept only current/previous for new reports', async () => {
  const db=database();
  try {
    assert.equal(researchRunKey(NOW),'research-20261115T15');
    assert.equal(researchRunKey(Date.parse('2026-11-01T06:30:00.000Z')),'research-20261101T06');
    for(const runKey of ['research-20260230T15','research-20261115T24','research-20261115T13','research-20261115T16','anything','research-20261115T15-extra']) {
      await assert.rejects(createResearch(db,'owner',input({runKey}),NOW),failure(400));
    }
    assert.equal((await createResearch(db,'owner',input({runKey:'research-20261115T14'}),NOW)).created,true);
  } finally {db.close();}
});

test('retention hides old reports and pruning removes only expired history', async () => {
  const db=database();
  try {
    const old=await createResearch(db,'owner',input(),NOW);
    const current=NOW+90*DAY;
    assert.deepEqual(await listResearch(db,'owner',current),[]);
    assert.equal(await getResearchStatus(db,'owner',old.report.runKey,current),null);
    const fresh=await createResearch(db,'owner',input({runKey:researchRunKey(current),asOf:new Date(current).toISOString()}),current);
    assert.equal(fresh.created,true);
    assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM research_reports').first()).total,1);
  } finally {db.close();}
});

test('new-report daily limit does not prevent idempotent replay or delete history', async () => {
  const db=database();
  try {
    const day=Date.parse('2026-11-15T00:30:00.000Z');
    let first;
    for(let hour=0;hour<12;hour++) {
      const at=day+hour*HOUR;
      const result=await createResearch(db,'owner',input({runKey:researchRunKey(at),asOf:new Date(at).toISOString()}),at);
      if(!hour) first=result.report;
    }
    const at=day+12*HOUR;
    await assert.rejects(createResearch(db,'owner',input({runKey:researchRunKey(at),asOf:new Date(at).toISOString()}),at),failure(429));
    const replay=await createResearch(db,'owner',input({runKey:first.runKey,asOf:first.asOf}),at);
    assert.equal(replay.created,false);
    assert.equal((await listResearch(db,'owner',at)).length,12);
    const next=day+DAY;
    assert.equal((await createResearch(db,'owner',input({runKey:researchRunKey(next),asOf:new Date(next).toISOString()}),next)).created,true);
  } finally {db.close();}
});

test('concurrent writes at daily capacity admit only the last available report', async () => {
  const db=database();
  try {
    const day=Date.parse('2026-11-15T00:30:00.000Z');
    for(let hour=0;hour<11;hour++) {
      const at=day+hour*HOUR;
      await createResearch(db,'owner',input({runKey:researchRunKey(at),asOf:new Date(at).toISOString()}),at);
    }
    const at=day+12*HOUR;
    const results=await Promise.allSettled([11,12].map(hour=>createResearch(db,'owner',input({runKey:researchRunKey(day+hour*HOUR),asOf:new Date(at).toISOString()}),at)));
    assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
    assert.equal(results.find(result=>result.status==='rejected').reason.status,429);
    assert.equal((await listResearch(db,'owner',at)).length,12);
  } finally {db.close();}
});

test('capacity covers the entire ninety-day retention at the allowed daily rate and list output stays bounded', async()=>{
 const db=database();try{
  const start=Date.parse('2026-07-01T00:30:00.000Z');
  for(let day=0;day<91;day++)for(let hour=0;hour<12;hour++){
   const at=start+day*DAY+hour*HOUR;await createResearch(db,'owner',input({runKey:researchRunKey(at),asOf:new Date(at).toISOString()}),at);
  }
  const at=start+90*DAY+11*HOUR;assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM research_reports').first()).n,1080);
  assert.equal((await listResearch(db,'owner',at)).length,256);
 }finally{db.close();}
});

test('authorized request quota has a bounded single row and resets after 60 seconds', async () => {
  const db=database();
  try {
    const results=await Promise.allSettled(Array.from({length:125},()=>consumeResearchRequest(db,'owner',NOW)));
    assert.equal(results.filter(result=>result.status==='fulfilled').length,120);
    assert.equal(results.filter(result=>result.status==='rejected'&&result.reason.status===429).length,5);
    await assert.rejects(consumeResearchRequest(db,'owner',NOW+59_999),failure(429));
    await consumeResearchRequest(db,'owner',NOW+60_000);
    assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM research_rate_limits').first()).total,1);
  } finally {db.close();}
});
