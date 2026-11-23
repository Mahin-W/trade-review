import test from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../src/history-window.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return{};throw error;});
const instant=value=>Date.parse(value);
const read=(range,now,sessionOpen)=>{assert.equal(typeof api.historyWindow,'function','Shared trailing windows must exist');return api.historyWindow(range,instant(now),sessionOpen===undefined?undefined:instant(sessionOpen));};

test('a one-day window is the given regular session, not a rolling 24 hours',()=>{
 // The caller supplies the session open; the window runs open to cutoff.
 const out=read('1D','2026-11-17T20:27:30Z','2026-11-17T14:30:00Z');
 assert.equal(out.start,'2026-11-17T14:30:00.000Z');assert.equal(out.end,'2026-11-17T20:27:30.000Z');
 assert.equal(out.range,'1D');assert.equal(out.timeZone,'America/New_York');assert.equal(typeof out.label,'string');
 // A missing, future or implausibly distant open is rejected rather than
 // silently falling back to a rolling day.
 for(const open of [undefined,'2026-11-17T20:27:31Z','2026-11-16T13:00:00Z'])
  assert.throws(()=>read('1D','2026-11-17T20:27:30Z',open),RangeError);
 // At the opening instant the window is legitimately empty, not an error.
 const atOpen=read('1D','2026-11-17T14:30:00Z','2026-11-17T14:30:00Z');
 assert.equal(atOpen.start,atOpen.end);
});
test('hour and week remain exact trailing elapsed windows even off-session and across DST',()=>{
 for(const [range,duration] of [['1H',3600000],['1W',7*86400000]]){
  for(const at of ['2026-11-22T20:17:45.123Z','2026-11-01T06:30:45.123Z','2026-03-08T07:30:45.123Z']){
   const result=read(range,at);assert.equal(result.start,new Date(instant(at)-duration).toISOString());assert.equal(result.end,at);
   assert.equal(result.range,range);assert.equal(result.timeZone,'America/New_York');assert.equal(typeof result.label,'string');
  }
 }
});

test('calendar month and year windows clamp month ends and preserve Eastern wall time across offsets',()=>{
 for(const [range,at,start] of [
  ['1M','2026-03-31T15:17:45.123Z','2026-02-28T16:17:45.123Z'],
  ['3M','2026-05-31T15:17:45.123Z','2026-02-28T16:17:45.123Z'],
  ['1Y','2024-02-29T15:17:45.123Z','2023-02-28T15:17:45.123Z'],
  ['5Y','2024-02-29T15:17:45.123Z','2019-02-28T15:17:45.123Z'],
  ['1M','2026-12-01T17:17:45.123Z','2026-11-01T17:17:45.123Z']]){
   const result=read(range,at);assert.equal(result.start,start);assert.equal(result.end,at);
  }
});

test('calendar subtraction chooses earlier fall-back occurrence and shifts nonexistent spring time forward',()=>{
 assert.equal(read('1M','2026-12-01T06:30:45.123Z').start,'2026-11-01T05:30:45.123Z');
 assert.equal(read('1M','2026-04-08T06:30:45.123Z').start,'2026-03-08T07:30:45.123Z');
});

test('range and clock validation cannot create unbounded or invalid history requests',()=>{
 assert.equal(typeof api.historyWindow,'function');
 assert.deepEqual(api.HISTORY_RANGES,['1H','1D','1W','1M','3M','1Y','5Y']);assert.equal(Object.isFrozen(api.HISTORY_RANGES),true);
 for(const range of ['ALL','1d','2D','__proto__',null,{},'1D&url=PRIVATE'])assert.throws(()=>api.historyWindow(range,instant('2026-11-17T17:17:45Z')));
 for(const now of [NaN,Infinity,-1,0,'2026-11-17',1.5,Number.MAX_SAFE_INTEGER,Date.parse('9999-01-01T00:00:00Z')])assert.throws(()=>api.historyWindow('1M',now));
});
