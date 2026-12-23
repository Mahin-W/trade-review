import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {buildGrid,gridDays,incidentLevel,intentCell,readStatusGrid,runCells,runVerdict,worst} from '../src/status-grid.mjs';

// Wednesday 2026-12-23, 15:00 Eastern.
const NOW=Date.parse('2026-12-23T20:00:00Z'),MINUTE=60000;
const at=text=>Date.parse(text);
const run=(hour,extra={})=>{const slot=at(`2026-12-22T${hour+5}:00:00Z`);return {run_key:`research-20261222T${hour+5}`,status:'COMPLETED',outcome:'report_created',
  slot_at:slot,slot,started_at:slot+MINUTE,finished_at:slot+5*MINUTE,attempt_count:1,sources:4,unavailable:0,...extra};};

test('a slot is green only for a full run, yellow for a minor issue and red for a miss',()=>{
  assert.equal(runVerdict(run(10),NOW).level,'ok');
  for(const minor of [{sources:3},{unavailable:1},{attempt_count:2},{finished_at:at('2026-12-22T15:20:00Z')},{run_key:'manual-20261222T15-x'}])
    assert.equal(runVerdict(run(10,minor),NOW).level,'warn',JSON.stringify(minor));
  assert.match(runVerdict(run(10,{status:'FAILED',outcome:'failed',failure_reason:'TOOL_LIMIT'}),NOW).note,/tool limit/);
  assert.equal(runVerdict(run(10,{status:'STARTED',outcome:null,lease_expires_at:NOW-1}),NOW).level,'bad');
  assert.equal(runVerdict(run(10,{status:'STARTED',outcome:null,lease_expires_at:NOW+1}),NOW).level,'none');
  const levels=(extra)=>runCells({date:'2026-12-22',runs:[],at:NOW,session:{close:'16:00'},monitoringStart:0,...extra}).map(c=>c.level);
  assert.deepEqual(levels(),Array(7).fill('bad'));
  assert.deepEqual(levels({session:null}),Array(7).fill('none'));
  assert.deepEqual(levels({session:{close:'13:00'}}),['bad','bad','bad','bad','none','none','none']);
  assert.deepEqual(levels({date:'2026-12-23'}).slice(-1),['none'],'15:00 is not due at 15:00');
  const retried=levels({runs:[run(9,{status:'FAILED',outcome:'failed'}),run(9)]});
  assert.equal(retried[0],'warn');
});

test('rollups take the worst level and separate blocks from failures and blips from outages',()=>{
  assert.equal(worst([]),'none');
  assert.equal(worst([{level:'ok'},{level:'none'}]),'ok');
  assert.equal(worst([{level:'ok'},{level:'bad'},{level:'warn'}]),'bad');
  const incident={code:'BROKER_UNAVAILABLE',first_seen:NOW};
  assert.equal(incidentLevel({...incident,resolved_at:NOW+5*MINUTE}),'warn');
  assert.equal(incidentLevel({...incident,resolved_at:NOW+45*MINUTE}),'bad');
  assert.equal(incidentLevel({...incident,resolved_at:null}),'bad');
  assert.equal(incidentLevel({...incident,code:'UNVERIFIED',resolved_at:null}),'warn');
  assert.equal(intentCell({state:'FILLED'}).level,'ok');
  assert.equal(intentCell({state:'REJECTED',reason:'PRICE_MOVED'}).level,'warn');
  assert.equal(intentCell({state:'REJECTED',reason:'BROKER_REJECTED',dispatch_started_at:'x'}).level,'bad');
  assert.equal(intentCell({state:'UNKNOWN'}).level,'bad');
});

test('service rows stay grey without evidence and show the reason when something broke',()=>{
  assert.equal(gridDays(NOW).length,10);
  const grid=buildGrid({at:NOW,monitoringStart:0,components:['cron','pair_bars'],sessions:new Map([['2026-12-22',{close:'16:00'}]]),
    incidents:[{component:'requests',subject:'pair-signals',code:'REQUEST_FAILED',first_seen:at('2026-12-22T15:00:00Z'),resolved_at:at('2026-12-22T15:03:00Z')}]});
  const row=key=>grid.services.find(r=>r.key===key).cells;
  assert.equal(row('cron')[0].level,'ok');
  const restamped=buildGrid({at:NOW,monitoringStart:0,incidents:[{component:'protection',subject:'',code:'OK',first_seen:at('2026-11-18T16:00:00Z'),resolved_at:NOW}]});
  assert.deepEqual(restamped.services.find(r=>r.key==='stops').cells.slice(0,2).map(c=>c.level),['ok','none'],'a healthy heartbeat row is not a month-long outage');
  assert.equal(row('push')[0].level,'none');
  assert.equal(row('pairs')[1].level,'warn');
  assert.match(row('pairs')[1].note,/request failed/);
  assert.equal(row('cron')[9].level,'none','before the incident history floor');
});

test('the grid reads real tables with bounded queries',async()=>{
  const db=database();
  try{
    await db.prepare("INSERT INTO research_runs(owner,run_key,status,outcome,report_id,started_at,finished_at,kind,slot_at,coverage,public_report_id) VALUES('owner','research-20261222T15','COMPLETED','report_created','r',?,?,'scheduled',?,?,'r')")
      .bind(at('2026-12-22T15:01:00Z'),at('2026-12-22T15:05:00Z'),at('2026-12-22T15:00:00Z'),JSON.stringify({sources:[1,2,3,4],unavailableSources:0})).run();
    const grid=await readStatusGrid(db,{at:NOW,accountId:'account'});
    assert.equal(grid.runs[1].cells[1].level,'ok',grid.runs[1].cells[1].note);
  }finally{db.close();}
});
