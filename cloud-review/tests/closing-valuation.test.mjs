import test from 'node:test';
import assert from 'node:assert/strict';
import {readClosingValuation,applyClosingMarks} from '../src/closing-valuation.mjs';
const close=Date.parse('2026-11-17T21:00:00Z'),now=Date.parse('2026-11-18T13:00:00Z');
const env={ALPACA_READ_KEY:'private-key',ALPACA_READ_SECRET:'private-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'expected'};
const history={timeframe:'1Min',timestamp:[close/1000-60,close/1000],equity:[1000,9999]};
const stock={bars:{AAPL:[{t:'2026-11-17T20:59:00Z',c:90},{t:'2026-11-17T20:50:00Z',c:89}]},next_page_token:null};
function provider({equity=history,bars=stock,status=200}={}){
 const calls=[];return {calls,fetchImpl:async(input,options)=>{const url=new URL(input);calls.push({url,options});assert.equal(options.method,'GET');assert.equal(options.redirect,'manual');assert.equal(options.body,undefined);return Response.json(url.pathname.endsWith('/history')?equity:bars,{status});}};
}
test('closing values use the completed exact close and regular-session IEX marks, not an incomplete equity bucket',async()=>{
 const f=provider();const data=await readClosingValuation(env,{symbols:['AAPL'],closeMs:close,nowMs:now},{fetchImpl:f.fetchImpl});
 assert.equal(data.equity,'1000');assert.equal(data.equityAsOf,'2026-11-17T21:00:00.000Z');
 assert.deepEqual(data.marks.AAPL,{price:'90',at:'2026-11-17T21:00:00.000Z'});assert.equal(data.status,'complete');
 assert.equal(f.calls.length,2);const bars=f.calls.find(c=>c.url.pathname.endsWith('/bars')).url;
 assert.equal(bars.searchParams.get('adjustment'),'split,spin-off');assert.equal(bars.searchParams.get('asof'),'2026-11-18');
 const account=f.calls.find(c=>c.url.pathname.endsWith('/history')).url;
 assert.equal(account.searchParams.get('intraday_reporting'),'market_hours');assert.equal(account.searchParams.get('end'),'2026-11-17T21:00:00.000Z');
 assert.equal(JSON.stringify(data).includes('private'),false);
});
test('missing exact equity close remains unknown without substituting earlier equity or live marks',async()=>{
 const f=provider({equity:{...history,timestamp:[close/1000-120],equity:[999]}});
 const result=await readClosingValuation(env,{symbols:['AAPL'],closeMs:close,nowMs:now},{fetchImpl:f.fetchImpl});
 assert.equal(result.equity,null);assert.equal(result.equityAsOf,null);assert.equal(result.status,'partial');assert.equal(result.marks.AAPL.price,'90');
});
test('pagination and missing symbols cannot fabricate closing marks',async()=>{
 const f=provider({bars:{bars:{AAPL:stock.bars.AAPL},next_page_token:'repeat'}});
 const result=await readClosingValuation(env,{symbols:['AAPL','MSFT'],closeMs:close,nowMs:now},{fetchImpl:f.fetchImpl});
 assert.equal(result.status,'partial');assert.equal(result.marks.MSFT,undefined);assert.equal(result.marks.AAPL,undefined);
 assert.ok(f.calls.length<=5);
});
test('out of session marks, unknown symbols and malformed equity are rejected without leaking raw provider content',async()=>{
 for(const bars of [{bars:{AAPL:[{t:'2026-11-17T21:01:00Z',c:900}]},next_page_token:null},{bars:{EVIL:stock.bars.AAPL},next_page_token:null}]){
  const f=provider({bars});const result=await readClosingValuation(env,{symbols:['AAPL'],closeMs:close,nowMs:now},{fetchImpl:f.fetchImpl});assert.equal(result.marks.AAPL,undefined);assert.equal(result.status,'partial');
 }
 const f=provider({equity:{...history,equity:[-1,999]}});const result=await readClosingValuation(env,{symbols:['AAPL'],closeMs:close,nowMs:now},{fetchImpl:f.fetchImpl});assert.equal(result.equity,null);
});
test('timeout, body limit and redirects fail the affected display section without following credentials',async()=>{
 for(const fetchImpl of [async()=>new Response('',{status:302,headers:{Location:'https://example.net'}}),async()=>new Response('x',{headers:{'Content-Length':'1000001'}}),async()=>{throw Error('private-key');}]){
  const result=await readClosingValuation(env,{symbols:['AAPL'],closeMs:close,nowMs:now},{fetchImpl});assert.equal(result.equity,null);assert.deepEqual(result.marks,{});assert.equal(result.status,'unavailable');assert.equal(JSON.stringify(result).includes('private'),false);
 }
 const result=await readClosingValuation(env,{symbols:['AAPL'],closeMs:close,nowMs:now},{fetchImpl:()=>new Promise(()=>{}),timeoutMs:5});assert.equal(result.status,'unavailable');
});
test('current-share closing valuation uses exact decimals and leaves attributed daily profit unknown',()=>{
 const held=[{symbol:'AAPL',qty:'1.000000001',qtyAvailable:'0.000000001',costBasis:'100',currentPrice:'1000',marketValue:'1000.000001',unrealizedPl:'900',canPrepareSell:false,sellBlockers:['OPEN_ORDER']}];
 const result=applyClosingMarks(held,{AAPL:{price:'90.01',at:'2026-11-17T21:00:00.000Z'}});
 assert.equal(result[0].marketValue,'90.01000009001');assert.equal(result[0].unrealizedPl,'-9.98999990999');assert.equal(result[0].dayUnrealizedPl,null);
 assert.equal(result[0].qtyAvailable,'0.000000001');assert.deepEqual(result[0].sellBlockers,['OPEN_ORDER']);assert.equal(result[0].markIsExecutable,false);
 assert.equal(held[0].currentPrice,'1000');
});
test('missing or incompatible mark data cannot reuse live price, and adjusted split prices use actual current shares',()=>{
 const p={symbol:'AAPL',qty:'10',costBasis:'900',currentPrice:'1000',marketValue:'10000',unrealizedPl:'9100'};
 const unavailable=applyClosingMarks([p],{});assert.equal(unavailable[0].currentPrice,null);assert.equal(unavailable[0].marketValue,null);assert.equal(unavailable[0].unrealizedPl,null);
 const split=applyClosingMarks([p],{AAPL:{price:'100',at:'2026-11-17T21:00:00.000Z'}});assert.equal(split[0].marketValue,'1000');assert.equal(split[0].unrealizedPl,'100');
 const invalid=applyClosingMarks([{...p,qty:'-1'}],{AAPL:{price:'100',at:'2026-11-17T21:00:00.000Z'}});assert.equal(invalid[0].marketValue,null);
 const enormous=applyClosingMarks([{...p,qty:'1000000000000'}],{AAPL:{price:'100',at:'2026-11-17T21:00:00.000Z'}});assert.equal(enormous[0].marketValue,null);assert.equal(enormous[0].unrealizedPl,null);
});
