import test from 'node:test';
import assert from 'node:assert/strict';
import {historyWindow} from '../src/history-window.mjs';
import {displayCalendarQuery,resolveDisplaySession} from '../src/display-session.mjs';
const api=await import('../src/portfolio-history.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return{};throw e;});
const NOW=Date.parse('2026-11-17T20:27:30Z'),MINUTE=60000,DAY=86400000;
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'private-test-key',ALPACA_READ_SECRET:'private-test-secret',ALPACA_EXPECTED_ACCOUNT_ID:'private-test-account'};
const json=(v,status=200,headers={})=>new Response(JSON.stringify(v),{status,headers:{'Content-Type':'application/json',...headers}});
const seconds=ms=>Math.floor(ms/1000),iso=ms=>new Date(ms).toISOString();
function history(points,timeframe='5Min',cashflow={}){return {timeframe,timestamp:points.map(p=>seconds(p[0])),equity:points.map(p=>p[1]),profit_loss:points.map(()=>99999),profit_loss_pct:points.map(()=>9),cashflow};}
function fixture({range='1D',now=NOW}={}){
 const query=displayCalendarQuery(now),calendar=[];for(let day=Date.parse(query.start+'T12:00:00Z');day<=Date.parse(query.end+'T12:00:00Z');day+=DAY)if(![0,6].includes(new Date(day).getUTCDay()))calendar.push({date:iso(day).slice(0,10),open:'09:30',close:'16:00'});
 const session=resolveDisplaySession(calendar,now),cutoff=session.cutoffMs;
 const window=historyWindow(range,cutoff,range==='1D'?((session.isOpen?session.lastCloseMs:session.previousCloseMs)??session.sessionOpenMs):session.sessionOpenMs),start=Date.parse(window.start),tf={'1H':'1Min','1D':'5Min','1W':'1H','1M':'1D','3M':'1D','1Y':'1D','5Y':'1D'}[range];
 const state={account:{id:'private-test-account',currency:'USD',equity:'990.15',created_at:'2020-01-01T00:00:00Z'},
  baseline:history([[Math.floor(start/MINUTE)*MINUTE-MINUTE,1000.25]],'1Min'),
  main:history([[Math.ceil(start/MINUTE)*MINUTE,1001],[Math.floor((cutoff-2*3600000)/MINUTE)*MINUTE,995]],tf),calendar,close:history([[cutoff-MINUTE,990.15]],'1Min'),activities:[],override:null},calls=[];
 const fetchImpl=async(input,init)=>{
  const u=new URL(input);calls.push({u,init});assert.equal(u.origin,'https://api.alpaca.markets');assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');assert.equal(init.body,undefined);
  assert.ok(['/v2/account','/v2/account/portfolio/history','/v2/account/activities','/v2/calendar'].includes(u.pathname));
  if(state.override){const r=await state.override(u,init);if(r)return r;}
  if(u.pathname==='/v2/account')return json(state.account);
  if(u.pathname==='/v2/account/activities')return json(state.activities);
  if(u.pathname==='/v2/calendar')return json(state.calendar);
  if(!session.isOpen&&u.searchParams.get('timeframe')==='1Min'&&Date.parse(u.searchParams.get('start'))===cutoff-5*MINUTE)return json(state.close);
  const baseline=Date.parse(u.searchParams.get('end'))<=start;
  return json(baseline?state.baseline:state.main);
 };
 return {state,calls,start,window,now,cutoff,tf,fetchImpl,read:(options={})=>{assert.equal(typeof api.readPortfolioHistory,'function');return api.readPortfolioHistory(env,{owner:'owner',range},{now:()=>now,fetchImpl,...options});}};
}
test('period performance uses real whole-account equity and ignores provider P&L formula ambiguity',async()=>{
 const f=fixture(),out=await f.read();assert.equal(out.status,'available');assert.equal(out.range,'1D');assert.equal(out.canExecute,false);
 assert.deepEqual(out.window,{start:f.window.start,end:f.window.end,timeZone:'America/New_York',label:'Since the previous close'});
 // A one-day view runs from the PREVIOUS regular close, which is the basis
 // every holding figure beside it already uses: Alpaca measures change_today
 // and unrealized_intraday_pl from lastday_price. 2026-11-17 is a Tuesday with
 // the market open, so the close to measure from is MONDAY the 16th: while a
 // session is open the baseline is the last completed close, and only once it
 // has ended does the cutoff become that close and the baseline the one before.
 // The overnight gap is part of the day's result, not something to skip.
 assert.equal(out.window.start,iso(Date.parse('2026-11-16T21:00:00Z')));
 assert.equal(out.performance.startEquity,'1000.25');assert.equal(out.performance.endEquity,'990.15');assert.equal(out.performance.pnl,'-10.1');assert.equal(out.performance.equityChange,'-10.1');assert.equal(out.performance.netExternalFlow,'0');
 assert.equal(out.performance.returnPercent,Number((-10.1/1000.25*100).toFixed(8)));assert.equal(out.performance.flowsVerified,true);assert.equal(out.performance.returnMethod,'simple_no_external_flows');
 // The baseline is now the exact minute observation at that close, found by
 // the same boundary read every other range uses, instead of a session-open
 // special case.
 assert.equal(out.observed.baselineSource,'minute_history');assert.equal(out.coverage.baseline,'minute');
 assert.deepEqual(out.points.at(-1),{timestamp:iso(NOW),equity:990.15,source:'account_snapshot'});
 assert.doesNotMatch(JSON.stringify(out),/private-test|99999|profit_loss|account_id|key|secret/);
 for(const {u} of f.calls.filter(c=>c.u.pathname.endsWith('/history'))){assert.equal(u.searchParams.get('period'),null);assert.equal(u.searchParams.get('pnl_reset'),'no_reset');assert.equal(u.searchParams.get('intraday_reporting'),'market_hours');assert.equal(u.searchParams.get('cashflow_types'),'ALL');}
});
test('a trailing range still takes the exact minute baseline recorded before its start',async()=>{
 const f=fixture({range:'1W'}),out=await f.read();
 assert.equal(out.observed.baselineSource,'minute_history');assert.equal(out.coverage.baseline,'minute');
 assert.equal(out.performance.startEquity,'1000.25');assert.equal(out.points[0].equity,1000.25);
});
test('all seven ranges use shared calendar windows and bounded resolutions, including an all-cash account',async()=>{
 for(const range of ['1H','1D','1W','1M','3M','1Y','5Y']){
  const f=fixture({range});f.state.main=history(f.tf==='1D'?[[f.start-DAY,1000.25],[NOW-DAY,1000.25]]:range==='1D'?[[f.start,1000.25],[f.cutoff-2*3600000,1000.25]]:[],f.tf);f.state.account.equity='1000.25';const out=await f.read();
  assert.equal(out.window.start,f.window.start);assert.equal(out.window.end,f.window.end);assert.equal(out.observed.timeframe,f.tf);assert.equal(out.performance.pnl,'0');assert.equal(out.performance.returnPercent,0);
  assert.ok(out.points.length>=2);assert.equal(f.calls.some(c=>c.u.pathname.includes('positions')),false);
 }
});
test('long ranges use a consistent same-series daily baseline and never query disputed older minute history',async()=>{
 const f=fixture({range:'3M'});f.state.baseline=history([[Math.floor(f.start/MINUTE)*MINUTE-MINUTE,200]],'1Min');
 f.state.main=history([[f.start-2*DAY,3100],[f.start-DAY,3090],[f.start+DAY,3080],[NOW-DAY,3000]],'1D');f.state.account.equity='2990';const out=await f.read();
 assert.equal(out.performance.startEquity,'3090');assert.equal(out.performance.pnl,'-100');assert.equal(out.observed.start,iso(f.start-DAY));assert.equal(out.observed.baselineSource,'available_history');assert.equal(out.status,'partial');
 assert.equal(f.calls.filter(c=>c.u.pathname.endsWith('/history')).length,1);assert.equal(f.calls.some(c=>c.u.searchParams.get('timeframe')==='1Min'),false);
});
test('exact signed external money is removed from dollar performance and a flow-affected percent is unavailable',async()=>{
 const f=fixture({range:'1W'});f.state.account.equity='1390.15';f.state.activities=[{id:'d',activity_type:'CSD',date:'2026-11-14',net_amount:'500.10',status:'executed'},{id:'w',activity_type:'CSW',date:'2026-11-15',net_amount:'-100.10'}];
 const out=await f.read();assert.equal(out.performance.netExternalFlow,'400');assert.equal(out.performance.equityChange,'389.9');assert.equal(out.performance.pnl,'-10.1');assert.equal(out.performance.externalFlowCount,2);assert.equal(out.performance.returnPercent,null);assert.equal(out.reason,'EXTERNAL_FLOWS');assert.equal(out.performance.flowsVerified,true);
});
test('precise transfer timestamps respect open-left and closed-right period boundaries',async()=>{
 // The observed baseline is the previous close itself: a completed minute bar
 // is labelled at its interval end, so the 15:59 observation reads as 16:00.
 // The period is open at that left edge, so a flow AT it is outside.
 const f=fixture();const baseline=f.start;
 f.state.activities=[{id:'old',activity_type:'CSD',transaction_time:iso(baseline),net_amount:'100'},{id:'in',activity_type:'CSD',transaction_time:iso(baseline+1),net_amount:'20'},{id:'future',activity_type:'CSW',transaction_time:iso(NOW+1),net_amount:'-40'}];
 const out=await f.read();assert.equal(out.performance.netExternalFlow,'20');assert.equal(out.performance.pnl,'-30.1');assert.equal(out.performance.externalFlowCount,1);
});
test('date-only boundary flows, noncash transfers and uncertain journals leave performance unverified',async()=>{
 for(const activity of [{activity_type:'CSD',date:'2026-11-17',net_amount:'25'},
  {activity_type:'JNLC',transaction_time:'2026-11-17T16:00:00Z',net_amount:'25'},{activity_type:'JNLS',date:'2026-11-17',qty:'2'},{activity_type:'ACATS',date:'2026-11-17',qty:'2'}]){
  const f=fixture();f.state.activities=[{id:'x',...activity}];const out=await f.read();assert.equal(out.performance.pnl,null);assert.equal(out.performance.returnPercent,null);assert.equal(out.performance.flowsVerified,false);assert.ok(out.points.length>=2);
 }
 // A date-only flow dated before the period cannot be inside it, so the view
 // stays verified instead of being poisoned by an earlier day. The period now
 // starts at the previous close, so that date has to precede it.
 const prior=fixture();prior.state.activities=[{id:'x',activity_type:'CSD',date:'2026-11-12',net_amount:'25'}];
 const out=await prior.read();assert.equal(out.performance.flowsVerified,true);assert.equal(out.performance.pnl,'-10.1');
});
test('dividends, interest, fees and merger cash remain investment outcomes, but unknown cashflow codes are not silently ignored',async()=>{
 const f=fixture();f.state.main.cashflow={DIV:[0,2],FEE:[0,-0.05],INT:[0,0.01],MA:[0,4]};let out=await f.read();assert.equal(out.performance.pnl,'-10.1');
 f.state.main.cashflow.UNKNOWN_TRANSFER=[0,10];out=await f.read();assert.equal(out.performance.pnl,null);assert.equal(out.reason,'UNCLASSIFIED_CASHFLOW');
});
test('null unknown cashflow observations cannot establish verified zero external funding',async()=>{
 const f=fixture();f.state.main.cashflow.UNKNOWN_TRANSFER=[null,null];const out=await f.read();
 assert.equal(out.performance.flowsVerified,false);assert.equal(out.performance.netExternalFlow,null);assert.equal(out.performance.pnl,null);assert.equal(out.performance.returnPercent,null);assert.equal(out.reason,'UNCLASSIFIED_CASHFLOW');
});
test('cashflow amounts must reconcile with the ledger instead of matching only the activity type',async()=>{
 const f=fixture();f.state.main.cashflow.CSD=[0,500];f.state.activities=[{id:'deposit',activity_type:'CSD',transaction_time:iso(NOW-3600000),net_amount:'1'}];
 let out=await f.read();assert.equal(out.performance.flowsVerified,false);assert.equal(out.performance.pnl,null);assert.equal(out.reason,'UNRECONCILED_EXTERNAL_FLOWS');
 f.state.activities[0].net_amount='500';out=await f.read();assert.equal(out.performance.flowsVerified,true);assert.equal(out.performance.netExternalFlow,'500');assert.equal(out.performance.pnl,'-510.1');
});
test('unfinished equity buckets cannot hide unknown or external funding from the current snapshot',async()=>{
 for(const kind of ['UNKNOWN_TRANSFER','CSD'])for(const amount of [null,100]){
  const f=fixture();f.state.main=history([[f.start+MINUTE,1001],[Math.floor(NOW/(5*MINUTE))*5*MINUTE,1100]],'5Min',{[kind]:[0,amount]});
  f.state.account.equity='1100';const out=await f.read();assert.equal(out.performance.flowsVerified,false);assert.equal(out.performance.pnl,null);assert.equal(out.performance.returnPercent,null);
  assert.equal(out.points.some(p=>p.source==='history'&&p.equity===1100),false);assert.equal(out.points.at(-1).source,'account_snapshot');
 }
});
test('unfunded zero baseline has exact dollar movement without a divide-by-zero return',async()=>{
 const f=fixture({range:'1W'});f.state.baseline=history([[Math.floor(f.start/MINUTE)*MINUTE-MINUTE,0]],'1Min');f.state.account.equity='0';f.state.main=history([],'1H');const out=await f.read();
 assert.equal(out.performance.pnl,'0');assert.equal(out.performance.returnPercent,null);assert.equal(out.reason,'ZERO_BASELINE');assert.doesNotMatch(JSON.stringify(out),/NaN|Infinity/);
});
test('limited pre-inception history uses actual available data and may advance past an ambiguous first funding day',async()=>{
 const f=fixture({range:'5Y'});f.state.account.created_at='2026-11-10T14:00:00Z';f.state.baseline=history([],'1Min');
 f.state.main=history([[Date.parse('2026-11-11T01:00:00Z'),1000],[Date.parse('2026-11-12T01:00:00Z'),1001],[Date.parse('2026-11-13T01:00:00Z'),999]],'1D');
 f.state.activities=[{id:'initial',activity_type:'CSD',date:'2026-11-10',net_amount:'1000'}];const out=await f.read();
 assert.equal(out.status,'partial');assert.equal(out.observed.baselineSource,'available_history');assert.equal(out.observed.start,'2026-11-12T01:00:00.000Z');assert.equal(out.performance.startEquity,'1001');assert.equal(out.performance.pnl,'-10.85');assert.equal(out.coverage.baseline,'partial');
});
test('provider zero padding before account creation is never a verified multi-year baseline',async()=>{
 const f=fixture({range:'5Y'});f.state.account.created_at='2026-11-10T14:00:00Z';
 f.state.baseline=history([[Math.floor(f.start/MINUTE)*MINUTE-MINUTE,0]],'1Min');
 f.state.main=history([[Date.parse('2025-01-01T00:00:00Z'),0],[Date.parse('2026-11-11T01:00:00Z'),1000],[Date.parse('2026-11-12T01:00:00Z'),1001]],'1D');
 const out=await f.read();assert.equal(out.coverage.baseline,'partial');assert.equal(out.observed.baselineSource,'available_history');assert.equal(out.performance.startEquity,'1000');assert.ok(out.points.every(p=>Date.parse(p.timestamp)>=Date.parse(f.state.account.created_at)));
});
test('an unfunded new account does not chart provider zeros from before account creation',async()=>{
 const f=fixture({range:'5Y'});f.state.account.created_at='2026-11-17T20:00:00Z';f.state.account.equity='0';
 f.state.main=history([[Date.parse('2022-01-03T00:00:00Z'),0],[Date.parse('2026-11-17T00:00:00Z'),0]],'1D');
 const out=await f.read();assert.equal(out.reason,'NO_BASELINE');assert.equal(out.points.length,1);assert.equal(out.points[0].source,'account_snapshot');
});
test('missing baseline does not manufacture period P&L from a current account snapshot',async()=>{
 const f=fixture();f.state.baseline=history([],'1Min');f.state.main=history([],'5Min');const out=await f.read();assert.equal(out.status,'unavailable');assert.equal(out.performance.pnl,null);assert.equal(out.observed.start,null);assert.equal(out.points.length,1);
});
test('pagination is bounded and duplicate or exhausted transfer pages cannot claim complete cash-flow coverage',async()=>{
 for(const kind of ['repeat','exhaust']){
  const f=fixture();let page=0;f.state.override=u=>{if(u.pathname!=='/v2/account/activities')return;const batch=page++;return json(Array.from({length:100},(_,i)=>({id:`${kind==='repeat'?0:batch}-${i}`,activity_type:'CSD',date:'2020-02-01',net_amount:'1'})));};
  const out=await f.read();assert.equal(out.performance.flowsVerified,false);assert.equal(out.performance.pnl,null);assert.ok(page<=4);assert.equal(out.coverage.transfers,'partial');
 }
});
test('malformed parallel history arrays, duplicates and null observations cannot become invented chart values',async()=>{
 for(const change of [v=>({...v,equity:[100]}),v=>({...v,timestamp:[v.timestamp[0],v.timestamp[0]]}),v=>({...v,equity:[100,'Infinity']}),v=>({...v,timestamp:[v.timestamp[1],v.timestamp[0]]})]){
  const f=fixture({range:'1W'});f.state.main=change(f.state.main);const out=await f.read();assert.equal(out.coverage.history,'unavailable');assert.equal(out.points.length,2);assert.ok(out.points.every(p=>Number.isFinite(p.equity)));assert.equal(out.performance.pnl,null);assert.equal(out.performance.returnPercent,null);assert.equal(out.performance.flowsVerified,false);assert.equal(out.performance.netExternalFlow,null);
 }
 const f=fixture();f.state.main.equity[1]=null;const out=await f.read();assert.equal(out.coverage.history,'partial');assert.equal(out.points.some(p=>p.equity===0),false);
});
test('raw history is bounded and chart downsampling preserves actual first/last observations',async()=>{
 const f=fixture({range:'1Y'}),start=Date.parse(f.window.start);f.state.main=history(Array.from({length:365},(_,i)=>[start+(i+1)*DAY,1000+i]),'1D');const out=await f.read();
 assert.ok(out.points.length<=300);assert.equal(out.points[0].equity,1000);assert.equal(out.points.at(-1).equity,990.15);assert.ok(out.points.every(p=>p.equity===990.15||Number.isInteger(p.equity)));
 const g=fixture();g.state.main=history(Array.from({length:4001},(_,i)=>[g.start+i*1000,1000]),'5Min');assert.equal((await g.read()).coverage.history,'unavailable');
});
test('daily queries accept provider normalization within the start calendar date but never an earlier date',async()=>{
 const f=fixture({range:'3M'}),buffered=f.start-7*DAY;
 f.state.main=history([[buffered-3600000,1000],[f.start+DAY,1001],[NOW-DAY,995]],'1D');
 let out=await f.read();assert.equal(out.coverage.history,'complete');assert.ok(out.points.every(p=>Date.parse(p.timestamp)>=Date.parse(out.observed.start)));
 f.state.main.timestamp[0]=seconds(buffered-2*DAY);out=await f.read();assert.equal(out.coverage.history,'unavailable');assert.equal(out.performance.pnl,null);
});
test('owner and configuration checks run before any network; mismatched accounts expose no history',async()=>{
 assert.equal(typeof api.readPortfolioHistory,'function');let calls=0;const options={now:()=>NOW,fetchImpl:async()=>{calls++;return json({id:'wrong',currency:'USD',equity:'100'});}};
 for(const input of [{owner:'owner',range:'ALL'},{owner:'owner',range:'1D',url:'https://example.com'}])await assert.rejects(api.readPortfolioHistory(env,input,options),e=>e.status===400);
 await assert.rejects(api.readPortfolioHistory(env,{owner:'other',range:'1D'},options),e=>e.status===404);assert.equal(calls,0);
 await assert.rejects(api.readPortfolioHistory(env,{owner:'owner',range:'1D'},options),e=>e.status===503&&!/wrong|private-test/.test(e.message));assert.equal(calls,1);
});
test('redirect, rate limit, timeout and oversized optional responses are bounded and sanitized',async()=>{
 for(const kind of ['redirect','rate','oversize','timeout']){
  const f=fixture();f.state.override=(u,init)=>{if(['/v2/account','/v2/calendar'].includes(u.pathname))return;if(kind==='redirect')return new Response(null,{status:302,headers:{Location:'https://evil.example/private'}});if(kind==='rate')return json({private:'secret'},429);if(kind==='oversize')return json({},200,{'Content-Length':'2000001'});return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('private timeout')),{once:true}));};
  const out=await f.read({timeoutMs:20});assert.equal(out.performance.pnl,null);assert.doesNotMatch(JSON.stringify(out),/private|evil|secret/);assert.equal(f.calls.some(c=>c.u.origin!=='https://api.alpaca.markets'),false);
 }
});

test('repeated premarket reads pin every period to actual close despite changed live equity and later funding',async()=>{
 for(const range of ['1H','1D','1W','1M','3M','1Y','5Y']){
  const results=[];
  for(const [now,equity]of [['2026-11-18T10:00:00Z','1100'],['2026-11-18T14:29:59Z','1200']]){
   const f=fixture({range,now:Date.parse(now)});f.state.account.equity=equity;
   f.state.main=history(f.tf==='1D'?[[f.start-DAY,1000.25],[f.cutoff-DAY,995]]:[[f.start+MINUTE,1000.25],[f.cutoff-(range==='1H'?30:60)*MINUTE,995]],f.tf);
   f.state.activities=[{id:'overnight',activity_type:'CSD',transaction_time:'2026-11-18T09:00:00Z',net_amount:'100'}];
   const out=await f.read();assert.equal(out.performance.endEquity,'990.15');assert.equal(out.observed.end,'2026-11-17T21:00:00.000Z');assert.equal(out.observed.endSource,'regular_close');assert.equal(out.displaySession.basis,'regular_close');assert.equal(out.checkedAt,iso(f.now));assert.equal(out.points.at(-1).source,'history');assert.equal(out.performance.netExternalFlow,'0');
   results.push({window:out.window,observed:out.observed,performance:out.performance,points:out.points});
  }
  assert.deepEqual(results[0],results[1]);
 }
});
test('missing or malformed close history never falls back to extended-hours live account equity',async()=>{
 for(const close of [history([],'1Min'),history([[Date.parse('2026-11-17T20:58:00Z'),990.15]],'1Min'),history([[Date.parse('2026-11-17T20:59:00Z'),null]],'1Min')]){
  const f=fixture({now:Date.parse('2026-11-18T13:00:00Z')});f.state.close=close;const out=await f.read();
  assert.equal(out.reason,'CLOSE_UNAVAILABLE');assert.equal(out.status,'unavailable');assert.equal(out.performance.endEquity,null);assert.equal(out.performance.pnl,null);assert.equal(out.performance.returnPercent,null);assert.equal(out.points.some(p=>p.source==='account_snapshot'),false);
 }
});
test('calendar failure cannot silently use wall-clock or extended-hours values',async()=>{
 const f=fixture();f.state.override=u=>u.pathname==='/v2/calendar'?json({error:'privatecalendar'},503):null;
 await assert.rejects(f.read(),e=>e.status===503&&!/privatecalendar/.test(e.message));assert.equal(f.calls.some(c=>c.u.pathname.endsWith('/history')),false);
});
test('an account created after the displayed close cannot be assigned pre-creation closing equity',async()=>{
 const f=fixture({now:Date.parse('2026-11-18T13:00:00Z')});f.state.account.created_at='2026-11-18T12:00:00Z';const out=await f.read();
 assert.equal(out.performance.endEquity,null);assert.equal(out.reason,'CLOSE_UNAVAILABLE');assert.equal(out.points.length,0);
});
test('closed views exclude funding signals in unfinished post-close buckets while retaining completed closing flows',async()=>{
 const f=fixture({now:Date.parse('2026-11-18T13:00:00Z')});
 f.state.main=history([[f.start,1000.25],[f.cutoff,1200]],'5Min',{UNKNOWN_TRANSFER:[0,100]});
 const out=await f.read();assert.equal(out.performance.pnl,'-10.1');assert.equal(out.performance.flowsVerified,true);assert.equal(out.points.some(p=>p.equity===1200),false);
});
test('market-hours normalization may include the opening of the start date without shifting the requested baseline',async()=>{
 for(const range of ['1W']){
  const f=fixture({range,now:Date.parse('2026-11-18T13:00:00Z')});
  const startOpen=f.start-6.5*3600000;
  f.state.main=history([[startOpen,999],[f.start,1000],[f.cutoff-3600000,995]],f.tf);
  const out=await f.read();assert.equal(out.coverage.history,'complete');assert.equal(out.performance.startEquity,'1000.25');assert.equal(out.performance.pnl,'-10.1');assert.ok(out.points.every(p=>Date.parse(p.timestamp)>=f.start));
  f.state.main.timestamp[0]=seconds(startOpen-DAY);const invalid=await f.read();assert.equal(invalid.coverage.history,'unavailable');assert.equal(invalid.performance.pnl,null);
 }
});
test('daily normalized endpoint beyond regular close is validated but never charted or used as ending equity',async()=>{
 const f=fixture({range:'1M',now:Date.parse('2026-11-18T13:00:00Z')});
 f.state.main=history([[f.start-DAY,1000.25],[f.cutoff-DAY+4*3600000,995],[f.cutoff+4*3600000,1200]],'1D');
 let out=await f.read();assert.equal(out.coverage.history,'complete');assert.equal(out.performance.pnl,'-10.1');assert.equal(out.performance.endEquity,'990.15');assert.ok(out.points.every(p=>Date.parse(p.timestamp)<=f.cutoff));assert.equal(out.points.some(p=>p.equity===1200),false);
 f.state.main.cashflow.UNKNOWN_TRANSFER=[0,0,100];out=await f.read();assert.equal(out.performance.pnl,null);assert.equal(out.performance.flowsVerified,false);
 f.state.main.timestamp[2]=seconds(f.cutoff+DAY);out=await f.read();assert.equal(out.coverage.history,'unavailable');
});
test('intraday chart points respect official sessions, drop terminal buckets and clip early-close final intervals',async()=>{
 const f=fixture({range:'1W',now:Date.parse('2026-11-30T20:00:00Z')});
 f.state.calendar=f.state.calendar.filter(r=>r.date!=='2026-11-26').map(r=>({...r,close:r.date==='2026-11-27'?'13:00':r.close}));
 f.state.main=history([
  [Date.parse('2026-11-24T13:00:00Z'),9999],
  [Date.parse('2026-11-24T14:30:00Z'),1000],
  [Date.parse('2026-11-24T21:00:00Z'),9999],
  [Date.parse('2026-11-26T15:00:00Z'),9999],
  [Date.parse('2026-11-27T17:30:00Z'),1002],
  [Date.parse('2026-11-27T18:00:00Z'),9999],
  [Date.parse('2026-11-30T18:30:00Z'),1003]
 ],'1H');
 const out=await f.read();assert.equal(out.status,'available');assert.equal(out.points.some(p=>p.equity===9999),false);
 assert.equal(out.points.find(p=>p.equity===1000).timestamp,'2026-11-24T15:30:00.000Z');
 assert.equal(out.points.find(p=>p.equity===1002).timestamp,'2026-11-27T18:00:00.000Z');
 assert.equal(out.points.find(p=>p.equity===1003).timestamp,'2026-11-30T19:30:00.000Z');
});

test('the day period is the previous close to now, so the overnight gap counts as the day',async()=>{
 // Alpaca measures change_today and unrealized_intraday_pl from lastday_price.
 // The account curve used to start at this session's open, so the desk showed
 // two different day changes and agreed with neither convention: a gap down
 // overnight simply vanished from the account figure.
 const f=fixture();
 const out=await f.read();
 assert.equal(out.window.start,iso(Date.parse('2026-11-16T21:00:00Z')),'an open Tuesday reads back to the Monday close');
 assert.match(out.window.label,/previous close/);
 assert.equal(out.observed.baselineSource,'minute_history','the exact close observation, not a session-open special case');
 assert.equal(out.performance.startEquity,'1000.25');
 // The overnight move is inside the period: the session-open observation was
 // 1001, so an open-based window would have reported 0.75 less movement.
 assert.equal(out.performance.equityChange,'-10.1');
 assert.notEqual(out.performance.equityChange,'-10.85');
 // The chart still breaks across the closure rather than drawing through it.
 assert.ok(out.points.length>=2);
 assert.equal(out.points[0].timestamp,iso(Date.parse('2026-11-16T21:00:00Z')));
});

