import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createWatchdog} from '../src/watchdog.mjs';
import {alertDueAt,HEALTH_ALERT_GRACE_MINUTES} from '../src/health-grace.mjs';
const MINUTE=60000,SLOT=Date.parse('2026-11-16T15:00:00Z'),KEY='research-20261116T15';
function fixture(start){
 const db=database(),state={now:start},pushes=[];
 db.prepare("INSERT INTO subscriptions(id,owner,endpoint,subscription,created_at) VALUES('device','owner','https://web.push.apple.com/fixture','{}',?)").bind(start).run();
 const env={DB:db,ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'a'};
 const clientFactory=()=>({
  async getCalendar(date){return [{date,open:'09:30',close:'16:00'}];},
  async getAccount(){return {id:'a',status:'ACTIVE',currency:'USD',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false,short_market_value:'0',cash:'1000'};},
  async getClock(){return {timestamp:new Date(state.now).toISOString(),is_open:false};},
  async getLatestQuotes(){return {};},
 });
 const watchdog=()=>createWatchdog(env,{now:()=>state.now,clientFactory,push:async(_d,_o,_e,message)=>{pushes.push(message);return {accepted:1,failed:0,removed:0};}});
 const tick=async minute=>{state.now=SLOT+minute*MINUTE;await watchdog().runChecks();};
 return {db,state,pushes,watchdog,tick,close:()=>db.close()};
}
const run=(h,minute,status)=>h.db.prepare("INSERT INTO research_runs(owner,run_key,status,outcome,report_id,started_at,finished_at,kind,slot_at,coverage,public_report_id) VALUES('owner',?,?,?,?,?,?,'scheduled',?,?,?)")
 .bind(KEY,status,status==='COMPLETED'?'report_created':null,status==='COMPLETED'?'r':null,SLOT+minute*MINUTE,status==='COMPLETED'?SLOT+minute*MINUTE:null,SLOT,status==='COMPLETED'?'{"sources":[]}':null,status==='COMPLETED'?'r':null).run();
// Monitoring must predate the slot for the slot to be expected at all.
async function slot(body){const h=fixture(SLOT-30*MINUTE);try{await h.watchdog().runChecks();await body(h);}finally{h.close();}}

test('the grace period is 25 minutes, judged from the slot or a later start',()=>{
 assert.equal(HEALTH_ALERT_GRACE_MINUTES,25);
 const incident={component:'research',subject:KEY+'.start',firstSeen:SLOT+10*MINUTE};
 assert.equal(alertDueAt(incident),SLOT+25*MINUTE);
 assert.equal(alertDueAt({...incident,subject:KEY},{status:'STARTED',started_at:SLOT+20*MINUTE}),SLOT+45*MINUTE);
 assert.equal(alertDueAt({component:'broker',subject:'',firstSeen:SLOT}),SLOT+25*MINUTE);
});

test('a report at slot+12 sends no push',()=>slot(async h=>{
 await h.tick(11);
 let status=await h.watchdog().status();
 assert.equal(status.incidents.find(row=>row.kind==='research').pending,true);
 assert.equal(status.healthy,true,'the backup monitor must not see a settling slot as unhealthy');
 await run(h,12,'COMPLETED');
 for(const minute of [12,15,24,27,40])await h.tick(minute);
 assert.equal(h.pushes.length,0);
}));

test('a missing report sends one push at slot+26 and not before',()=>slot(async h=>{
 for(const minute of [11,15,21,24])await h.tick(minute);
 assert.equal(h.pushes.length,0);
 await h.tick(26);
 assert.equal(h.pushes.length,1);assert.equal(h.pushes[0].healthComponent,'research');
 const status=await h.watchdog().status();
 assert.equal(status.incidents.find(row=>row.kind==='research').pending,undefined);assert.equal(status.healthy,false);
 await h.tick(30);assert.equal(h.pushes.length,1);
}));

test('a run that started late is given 25 minutes from its start',()=>slot(async h=>{
 await h.tick(11);await run(h,20,'STARTED');
 await h.db.prepare("UPDATE research_runs SET lease_token='t',lease_expires_at=? WHERE run_key=?").bind(SLOT+75*MINUTE,KEY).run();
 await h.tick(27);await h.tick(44);assert.equal(h.pushes.length,0);
}));

test('a pair price history fault can be sent instead of breaking dispatch',async()=>{
 const h=fixture(SLOT);try{
  await h.watchdog().observe({component:'pair_bars',ok:false,code:'DB_ERROR'});
  h.state.now+=26*MINUTE;await h.watchdog().dispatchAlerts();
  assert.equal(h.pushes[0].healthComponent,'pair_bars');
 }finally{h.close();}
});

test('a component failing for 10 minutes then recovering sends no push',async()=>{
 const h=fixture(SLOT-6*60*MINUTE);try{
  const step=async(minute,ok)=>{h.state.now=SLOT-6*60*MINUTE+minute*MINUTE;await h.watchdog().observe({component:'broker',subject:'probe',ok,code:'BROKER_UNAVAILABLE'});await h.watchdog().dispatchAlerts();};
  for(const minute of [0,3,6,9])await step(minute,false);
  await step(10,true);await step(30,true);
  assert.equal(h.pushes.length,0);
  for(const minute of [40,43,46,64])await step(minute,false);
  assert.equal(h.pushes.length,0);
  await step(66,false);assert.equal(h.pushes.length,1);
 }finally{h.close();}
});
