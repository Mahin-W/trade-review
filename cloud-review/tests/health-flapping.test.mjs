import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createWatchdog} from '../src/watchdog.mjs';

// On 2026-11-26, a market holiday with nothing trading, the owner was pushed
// three health alerts before lunch. Both protective stops were healthy at the
// broker the whole time; the protection check was simply flapping, and every
// re-open pushed. requests/research-protocol had reached generation 628 the
// same way. These tests pin the rule that stops it: a NEW problem still speaks
// up at once, a RE-OPENED one has to persist before it speaks again.
const NOW=Date.parse('2026-11-26T14:00:00.000Z');
function fixture(){
 const db=database(),pushes=[],state={now:NOW};
 db.prepare("INSERT INTO subscriptions(id,owner,endpoint,subscription,created_at) VALUES('d','owner','https://web.push.apple.com/d','{}',?)").bind(NOW).run();
 const env={DB:db,ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'a'};
 const push=async(_db,_owner,_env,message)=>{pushes.push(message);return {accepted:1,failed:0,removed:0};};
 const watchdog=()=>createWatchdog(env,{alertGraceMs:0,now:()=>state.now,push});
 const tick=async ok=>{state.now+=180000;await watchdog().observe({component:'requests',subject:'flapper',ok,...(ok?{}:{code:'REQUEST_FAILED'})});await watchdog().dispatchAlerts();};
 const events=()=>db.prepare("SELECT COUNT(*) n FROM notification_events WHERE kind='health'").get?.() ;
 return {db,state,pushes,watchdog,tick,close:()=>db.close()};
}
const alerts=h=>h.pushes.length;

test('a problem nobody has seen before still alerts on its first failed check',async()=>{
 const h=fixture();try{
  await h.tick(false);
  assert.equal(alerts(h),1,'the first failure is the alert worth having');
  assert.equal(h.pushes[0].healthState,'problem');
 }finally{h.close();}
});

test('a check that flaps is reported once and then left alone',async()=>{
 const h=fixture();try{
  await h.tick(false);
  assert.equal(alerts(h),1);
  // Six fail/recover cycles: exactly the shape that produced hundreds of
  // pushes before. None of them reaches three consecutive failures.
  for(let cycle=0;cycle<6;cycle++){await h.tick(true);await h.tick(false);}
  assert.equal(alerts(h),1,'a flapping check must not push again');
  // It is not hidden -- the component still reports itself as failing.
  const observation=await h.db.prepare("SELECT ok,code,failures FROM health_observations WHERE component='requests' AND subject='flapper'").first();
  assert.equal(observation.ok,0);
  assert.equal(observation.code,'REQUEST_FAILED');
  const incident=await h.db.prepare("SELECT resolved_at FROM health_incidents WHERE component='requests' AND subject='flapper'").first();
  assert.equal(incident.resolved_at,null,'and the incident is still open');
 }finally{h.close();}
});

test('a fault that genuinely comes back and stays raises exactly one more alert',async()=>{
 const h=fixture();try{
  await h.tick(false);assert.equal(alerts(h),1);
  await h.tick(true);assert.equal(alerts(h),1,'a recovery is never pushed');
  // Three consecutive failures is the bar. Two is not enough.
  await h.tick(false);await h.tick(false);
  assert.equal(alerts(h),1,'two in a row is still not news');
  await h.tick(false);
  assert.equal(alerts(h),2,'the third consecutive failure speaks up');
  assert.equal(h.pushes[1].healthState,'problem');
  // Staying broken does not keep pushing.
  for(let more=0;more<5;more++)await h.tick(false);
  assert.equal(alerts(h),2,'a sustained fault is announced once, not every cycle');
 }finally{h.close();}
});

test('recovery still clears an alert that was never delivered',async()=>{
 const h=fixture();try{
  // Observed without dispatching, so the alert is still queued. This is the
  // case the clearing exists for: the problem went away before the owner was
  // ever told, and telling them now would be telling them something untrue.
  const observe=async ok=>{h.state.now+=180000;await h.watchdog().observe({component:'requests',subject:'flapper',ok,...(ok?{}:{code:'REQUEST_FAILED'})});};
  await observe(false);
  const queued=await h.db.prepare("SELECT COUNT(*) n FROM notification_events WHERE kind='health' AND completed_at IS NULL").first();
  assert.equal(queued.n,1,'the alert is queued but undelivered');
  await observe(true);
  const cleared=await h.db.prepare("SELECT COUNT(*) n FROM notification_events WHERE kind='health' AND completed_at IS NULL").first();
  assert.equal(cleared.n,0,'an alert that stopped being true is withdrawn');
  await h.watchdog().dispatchAlerts();
  assert.equal(alerts(h),0,'and is never pushed');
  const incident=await h.db.prepare("SELECT resolved_at FROM health_incidents WHERE component='requests' AND subject='flapper'").first();
  assert.notEqual(incident.resolved_at,null,'the incident is recorded as resolved either way');
 }finally{h.close();}
});

test('each missed research slot is its own incident, so mornings still alert at once',async()=>{
 const h=fixture();try{
  // Research subjects carry the run key, so a missed slot is never a re-open
  // of yesterday's. The 75-minute Run now window is not spent waiting.
  for(const slot of ['research-20261127T14.start','research-20261130T14.start']){
   h.state.now=Date.parse(slot.replace(/^research-(\d{4})(\d\d)(\d\d)T(\d\d).*$/,'$1-$2-$3T$4:00:00Z'))+180000;
   await h.watchdog().observe({component:'research',subject:slot,ok:false,code:'RESEARCH_NOT_STARTED'});
   await h.watchdog().dispatchAlerts();
  }
  assert.equal(alerts(h),2,'every missed morning is announced on its first check');
  assert.deepEqual(h.pushes.map(p=>p.healthComponent),['research','research']);
 }finally{h.close();}
});

// The shape that actually produced generation 628 on requests/research-protocol:
// episodes separated by more than the watchdog's one-hour damping window, so
// each one bumps generation. Before the fix every bump pushed. A single failed
// check an hour later is still not evidence that anything is wrong.
test('an episode an hour later does not push on the re-open alone',async()=>{
 const h=fixture();try{
  await h.tick(false);
  assert.equal(alerts(h),1);
  const first=(await h.db.prepare("SELECT generation FROM health_incidents WHERE subject='flapper'").first()).generation;
  for(let episode=0;episode<5;episode++){
   await h.tick(true);
   h.state.now+=2*3600000;          // past the damping window, so generation moves
   await h.tick(false);
  }
  const later=(await h.db.prepare("SELECT generation FROM health_incidents WHERE subject='flapper'").first()).generation;
  assert.ok(later>first,'the incident really did re-open, repeatedly');
  assert.equal(alerts(h),1,'but a bare re-open is not an alert');
  // The same incident, once it persists, is heard from again.
  await h.tick(false);await h.tick(false);
  assert.equal(alerts(h),2,'three consecutive failures still speak up');
 }finally{h.close();}
});
