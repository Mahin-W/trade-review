import test from 'node:test';
import assert from 'node:assert/strict';
import {readBrokerStatus} from '../src/broker-status.mjs';
import {createHandler} from '../src/worker.mjs';
import {database} from './db.mjs';
const env={ALPACA_READ_KEY:'never-disclose-key',ALPACA_READ_SECRET:'never-disclose-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'expected-account'};
const account={id:'expected-account',account_number:'private-account-number',status:'ACTIVE',currency:'USD',cash:'123.45',equity:'456.78',trading_blocked:false,account_blocked:false,daytrade_count:0};
const position={symbol:'AAPL',qty:'1.25',qty_available:'0.25',avg_entry_price:'100.00',current_price:'80.00',market_value:'100.00',cost_basis:'125.00',unrealized_pl:'-25.00',unrealized_plpc:'-0.2',asset_class:'us_equity',asset_id:'private-asset-id',account_id:'expected-account',secret:'never-disclose-position-secret'};
const now=Date.parse('2026-11-17T15:00:00Z');
const calendar=[{date:'2026-11-16',open:'09:30',close:'16:00'},{date:'2026-11-17',open:'09:30',close:'16:00'},{date:'2026-11-18',open:'09:30',close:'16:00'}];
const clientFactory=()=>({getAccount:async()=>account,getClock:async()=>({is_open:true}),getCalendar:async()=>calendar,getPositions:async()=>[position],getOrders:async()=>[]});
test('broker status exposes sanitized owner holdings without credentials, account identifiers or execution authority',async()=>{
  const result=await readBrokerStatus(env,{clientFactory,now:()=>now});
  assert.equal(result.executionEnabled,false); assert.equal(result.mode,'live');
  assert.equal(result.account.cash,'123.45'); assert.equal(result.positionsCount,1);
  for(const value of ['never-disclose','expected-account','private-account-number','private-asset-id']) assert.equal(JSON.stringify(result).includes(value),false);
  assert.equal(result.positions[0].symbol,'AAPL');assert.equal(result.positions[0].avgEntryPrice,'100.00');assert.equal(result.positions[0].unrealizedPlPercent,-20);
  assert.equal(result.positions[0].acquiredAt,null);assert.equal(result.positions[0].markTimestamp,null);assert.equal(result.positions[0].markIsExecutable,false);
  assert.equal(result.positions[0].markObservedAt,'2026-11-17T15:00:00.000Z');
  assert.equal(result.portfolioTotals.scope,'open_positions');assert.equal(result.portfolioTotals.positionCount,1);assert.equal(result.portfolioTotals.marketValue,'100');assert.equal(result.portfolioTotals.costBasis,'125');assert.equal(result.portfolioTotals.unrealizedPl,'-25');assert.equal(result.portfolioTotals.unrealizedPlPercent,-20);
  assert.equal(result.portfolioTotals.dayUnrealizedPl,null);assert.equal(result.portfolioTotals.dayUnrealizedPlPercent,null);assert.equal(result.portfolioTotals.coverage.dayUnrealizedPl,'partial');
});
test('missing optional position fields stay unknown, and unavailable shares/open orders cannot prepare an exit',async()=>{
 for(const p of [{symbol:'AAPL',qty:'1',market_value:'100'},{...position,qty_available:'0'},{...position,current_price:'NaN',unrealized_plpc:'Infinity'}]){
  const result=await readBrokerStatus(env,{clientFactory:()=>({...clientFactory(),getPositions:async()=>[p]}),now:()=>now});
  if(!p.avg_entry_price)assert.equal(result.positions[0].avgEntryPrice,null);
  if(p.current_price==='NaN')assert.equal(result.positions[0].currentPrice,null);
  if(p.unrealized_plpc==='Infinity')assert.equal(result.positions[0].unrealizedPlPercent,null);
  if(!p.qty_available||p.qty_available==='0')assert.equal(result.positions[0].canPrepareSell,false);
 }
 const reserved=await readBrokerStatus(env,{clientFactory:()=>({...clientFactory(),getOrders:async()=>[{symbol:'AAPL'}]}),now:()=>now});
 assert.equal(reserved.positions[0].canPrepareSell,false);assert.ok(reserved.positions[0].sellBlockers.includes('OPEN_ORDER'));
});
test('broker summary uses the configured baseline, fresh cash capacity and verified session calendar',async()=>{
 const seen=[];const broker={...account,cash:'2200.00',non_marginable_buying_power:'2000.00',equity:'2900.00'};
 const methods={getAccount:broker,getClock:{is_open:true},getCalendar:calendar,getPositions:[position],getOrders:[]};
 const clientFactory=()=>Object.fromEntries(Object.entries(methods).map(([name,response])=>[name,async()=>{seen.push(name);return response;}]));
 const result=await readBrokerStatus({...env,PORTFOLIO_INITIAL_CAPITAL:'3000.00'},{clientFactory,now:()=>now});
 assert.equal(result.accountSummary.initialCapital,'3000');assert.equal(result.accountSummary.availableCash,'2000');assert.equal(result.accountSummary.equityChange,'-100');assert.equal(result.accountSummary.equityChangePercent,-3.33333333);assert.equal(result.accountSummary.cashFlowAdjusted,false);
 assert.equal(result.portfolioTotals.unrealizedPl,'-25');assert.notEqual(result.accountSummary.equityChange,result.portfolioTotals.unrealizedPl);
 assert.deepEqual(seen.sort(),Object.keys(methods).sort());assert.equal(result.executionEnabled,false);
 const unconfigured=await readBrokerStatus(env,{clientFactory,now:()=>now});assert.equal(unconfigured.accountSummary.initialCapital,null);assert.equal(unconfigured.accountSummary.equityChange,null);
 const unknown=await readBrokerStatus({...env,PORTFOLIO_INITIAL_CAPITAL:'invalid'},{clientFactory:()=>({...clientFactory(),getAccount:async()=>account}),now:()=>now});assert.equal(unknown.accountSummary.availableCash,null);assert.equal(unknown.accountSummary.initialCapital,null);assert.equal(unknown.positions.length,1);
});
test('holdings are bounded and malformed or duplicated identities cannot produce a misleading owner view',async()=>{
 for(const positions of [[{...position,qty:'NaN'}],[{...position,symbol:'AAPL/private'}],[position,position],Array.from({length:1001},(_,i)=>({...position,symbol:'T'+i}))]){
  await assert.rejects(readBrokerStatus(env,{clientFactory:()=>({...clientFactory(),getPositions:async()=>positions}),now:()=>now}),e=>e.status===503&&!e.message.includes('never-disclose'));
 }
});
test('incomplete, mismatched and malformed brokerage responses fail closed without raw errors',async()=>{
  assert.deepEqual(await readBrokerStatus({}),{configured:false,executionEnabled:false});
  await assert.rejects(readBrokerStatus({...env,ALPACA_READ_SECRET:''}),e=>e.status===503);
  for(const changed of [{id:'wrong'},{cash:'NaN'},{currency:'EUR'},{trading_blocked:undefined}]) {
    await assert.rejects(readBrokerStatus(env,{clientFactory:()=>({...clientFactory(),getAccount:async()=>({...account,...changed})})}),e=>e.status===503&&!e.message.includes('never-disclose'));
  }
  await assert.rejects(readBrokerStatus(env,{clientFactory:()=>{throw new Error('never-disclose-secret');}}),e=>!e.message.includes('never-disclose'));
});
test('only authenticated exact-origin GET may read brokerage status; no machine or write surface',async()=>{
  const db=database(); const origin='https://review.example.com';
  let calls=0;
  const handler=createHandler({authorize:async()=>({id:'owner'}),brokerStatus:async()=>{calls++;return {configured:false,executionEnabled:false};}});
  const runtime={DB:db,APP_ORIGIN:origin,...env};
  assert.equal((await handler(new Request(origin+'/api/broker'),runtime)).status,200);
  assert.equal(calls,1);
  assert.equal((await handler(new Request(origin+'/api/broker',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'}),runtime)).status,405);
  assert.equal(calls,1);
  const realAuth=createHandler({brokerStatus:async()=>{throw new Error('must not call');}});
  assert.equal((await realAuth(new Request(origin+'/api/broker',{headers:{Authorization:'Bearer machine-token'}}),runtime)).status,401);
  assert.equal((await handler(new Request('https://foreign.example/api/broker'),runtime)).status,403);
  db.close();
});
test('premarket valuations stay fixed while live equity, cash, available shares and orders remain fresh',async()=>{
 const close='2026-11-17T21:00:00.000Z',a=Date.parse('2026-11-18T12:00:00Z'),b=Date.parse('2026-11-18T14:00:00Z');
 let reads=0,livePrice='900',available='0.25',cash='120';
 const clientFactory=()=>({getAccount:async()=>({...account,equity:livePrice,cash,non_marginable_buying_power:cash}),getClock:async()=>({is_open:false}),getCalendar:async()=>calendar,getPositions:async()=>[{...position,current_price:livePrice,qty_available:available}],getOrders:async()=>[]});
 const closingValuationReader=async(_env,input)=>{reads++;assert.equal(input.closeMs,Date.parse(close));return {equity:'500',equityAsOf:close,marks:{AAPL:{price:'90',at:close}},status:'complete'};};
 const first=await readBrokerStatus({...env,PORTFOLIO_INITIAL_CAPITAL:'3000'},{clientFactory,now:()=>a,closingValuationReader});
 livePrice='1200';available='1';cash='150';
 const second=await readBrokerStatus({...env,PORTFOLIO_INITIAL_CAPITAL:'3000'},{clientFactory,now:()=>b,closingValuationReader});
 assert.equal(reads,2);assert.equal(first.positions[0].currentPrice,'90');assert.equal(second.positions[0].currentPrice,'90');assert.equal(second.positions[0].marketValue,'112.5');assert.equal(second.positions[0].unrealizedPl,'-12.5');
 assert.equal(first.accountSummary.equityChange,second.accountSummary.equityChange);assert.equal(second.accountSummary.equityChange,'-2500');assert.equal(second.account.equity,'1200');assert.equal(second.account.displayEquity,'500');
 assert.equal(second.accountSummary.availableCash,'150');assert.equal(second.positions[0].qtyAvailable,'1');assert.equal(second.positions[0].dayUnrealizedPl,null);
 assert.equal(second.displaySession.basis,'regular_close');assert.equal(second.displaySession.asOf,close);assert.equal(second.positions[0].markSource,'alpaca_regular_close_iex');
});
test('calendar/clock disagreement or missing close data clears valuations without hiding broker status or shares',async()=>{
 const premarket=Date.parse('2026-11-18T13:00:00Z');let called=0;
 const closingValuationReader=async()=>{called++;return {equity:null,equityAsOf:null,marks:{},status:'unavailable'};};
 const mismatch=await readBrokerStatus(env,{clientFactory,now:()=>premarket,closingValuationReader});
 assert.equal(called,0);assert.equal(mismatch.displaySession.basis,'unavailable');assert.equal(mismatch.account.displayEquity,null);assert.equal(mismatch.positions[0].currentPrice,null);assert.equal(mismatch.positions[0].qty,'1.25');assert.equal(mismatch.account.status,'ACTIVE');
 const missing=await readBrokerStatus(env,{clientFactory:()=>({...clientFactory(),getClock:async()=>({is_open:false})}),now:()=>premarket,closingValuationReader});
 assert.equal(called,1);assert.equal(missing.account.displayEquity,null);assert.equal(missing.portfolioTotals.marketValue,null);assert.equal(missing.accountSummary.equityChange,null);assert.equal(missing.positions[0].canPrepareSell,true);
 const failed=await readBrokerStatus(env,{clientFactory:()=>({...clientFactory(),getCalendar:async()=>{throw Error('private-secret');}}),now:()=>now,closingValuationReader});
 assert.equal(failed.displaySession.basis,'unavailable');assert.equal(failed.positions[0].unrealizedPl,null);assert.equal(JSON.stringify(failed).includes('private-secret'),false);
});
test('a pre-inception broker equity point cannot become closing account performance',async()=>{
 const close='2026-11-17T21:00:00.000Z';
 const result=await readBrokerStatus({...env,PORTFOLIO_INITIAL_CAPITAL:'3000'},{now:()=>Date.parse('2026-11-18T13:00:00Z'),
  clientFactory:()=>({...clientFactory(),getClock:async()=>({is_open:false}),getAccount:async()=>({...account,created_at:'2026-11-18T12:00:00Z'})}),
  closingValuationReader:async()=>({equity:'0',equityAsOf:close,marks:{AAPL:{price:'90',at:close}}})});
 assert.equal(result.account.displayEquity,null);assert.equal(result.accountSummary.equityChange,null);assert.equal(result.positions[0].qty,'1.25');
});
