import test from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../src/display-session.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return{};throw e;});
const at=s=>Date.parse(s);
const rows=[{date:'2026-11-25',open:'09:30',close:'16:00'},{date:'2026-11-27',open:'09:30',close:'13:00'},{date:'2026-11-30',open:'09:30',close:'16:00'}];
const resolve=s=>{assert.equal(typeof api.resolveDisplaySession,'function');return api.resolveDisplaySession(rows,at(s));};
test('closed display pins to the actual latest close through premarket, holidays and weekends',()=>{
 for(const time of ['2026-11-26T13:00:00Z','2026-11-27T09:00:00Z','2026-11-27T14:29:59.999Z']){
  const s=resolve(time);assert.equal(s.isOpen,false);assert.equal(s.cutoffMs,at('2026-11-25T21:00:00Z'));assert.equal(s.nextOpenMs,at('2026-11-27T14:30:00Z'));
 }
 for(const time of ['2026-11-27T18:00:00Z','2026-11-28T12:00:00Z','2026-11-30T14:29:59Z']){
  const s=resolve(time);assert.equal(s.isOpen,false);assert.equal(s.cutoffMs,at('2026-11-27T18:00:00Z'));assert.equal(s.previousCloseMs,at('2026-11-25T21:00:00Z'));
 }
});
test('regular-open and early-close boundaries change display mode exactly',()=>{
 const open=resolve('2026-11-27T14:30:00Z');assert.equal(open.isOpen,true);assert.equal(open.cutoffMs,at('2026-11-27T14:30:00Z'));assert.equal(open.lastCloseMs,at('2026-11-25T21:00:00Z'));
 const last=resolve('2026-11-27T17:59:59.999Z');assert.equal(last.isOpen,true);assert.equal(last.cutoffMs,at('2026-11-27T17:59:59.999Z'));
 assert.equal(resolve('2026-11-27T18:00:00Z').isOpen,false);
});
test('New York daylight saving determines official calendar instants',()=>{
 const spring=[{date:'2026-03-06',open:'09:30',close:'16:00'},{date:'2026-03-09',open:'09:30',close:'16:00'}];
 const s=api.resolveDisplaySession(spring,at('2026-03-09T13:29:59Z'));assert.equal(s.cutoffMs,at('2026-03-06T21:00:00Z'));assert.equal(s.nextOpenMs,at('2026-03-09T13:30:00Z'));
 assert.equal(api.resolveDisplaySession(spring,at('2026-03-09T13:30:00Z')).isOpen,true);
});
test('calendar requests and public metadata are bounded and exact',()=>{
 assert.deepEqual(api.displayCalendarQuery(at('2026-11-18T02:00:00Z')),{start:'2026-10-28',end:'2026-11-24'});
 assert.deepEqual(api.displaySessionMetadata(resolve('2026-11-30T13:00:00Z')),{isOpen:false,asOf:'2026-11-27T18:00:00.000Z',nextOpen:'2026-11-30T14:30:00.000Z',basis:'regular_close'});
});
test('missing, duplicate, out-of-range or malformed calendar observations never guess a close',()=>{
 for(const bad of [[],[rows[0],rows[0]],[{date:'2026-11-31',open:'09:30',close:'16:00'}],[{date:'2026-11-25',open:'16:00',close:'09:30'}],[{date:'2026-11-25',open:'99:30',close:'16:00'}],[{date:'2020-11-25',open:'09:30',close:'16:00'}]])assert.throws(()=>api.resolveDisplaySession(bad,at('2026-11-27T13:00:00Z')));
 assert.throws(()=>api.displayCalendarQuery(NaN));
});
