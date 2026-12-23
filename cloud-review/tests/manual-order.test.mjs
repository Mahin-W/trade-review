import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeTradePayload} from '../src/trade-intents.mjs';
const api=await import('../src/manual-order.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const origin='https://review.example.com';
const sell={order:{symbol:'AAPL',side:'sell',qty:'0.125',limitPrice:'100.00',timeInForce:'day'}};
const buy={order:{...sell.order,side:'buy',qty:'2'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}};
test('minimal owner-entered order receives honest non-research audit metadata without changing exact terms',()=>{
 assert.equal(typeof api.normalizeManualOrder,'function');
 for(const input of [sell,buy]){
  const saved=api.normalizeManualOrder(input,{origin});
  assert.deepEqual(saved.order,input.order);assert.deepEqual(saved.protection,input.protection);
  assert.match(saved.rationale,/Owner-entered manual order/);assert.match(saved.rationale,/no research rationale was supplied/);
  assert.match(saved.risk,/loss|Loss/);assert.deepEqual(saved.sources,[{title:'Manual order ticket — owner input, not research',url:origin+'/#trade-ticket'}]);
  assert.deepEqual(normalizeTradePayload(saved),saved);assert.deepEqual(Object.keys(input).sort(),input===buy?['order','protection']:['order']);
 }
});
test('manual simplification keeps strict order/protection and rejects injected origin or model authority',()=>{
 assert.equal(typeof api.normalizeManualOrder,'function');
 for(const input of [{order:{...buy.order,side:'short'}},{...buy,protection:{...buy.protection,stopPrice:'101.00'}},{...buy,order:{...buy.order,qty:'0.5'}},{...sell,protection:buy.protection},{...sell,origin:'claude'},{...sell,contextReceiptId:crypto.randomUUID()},{...sell,sources:[]},{...sell,rationale:'',risk:'',sources:[]}])assert.throws(()=>api.normalizeManualOrder(input,{origin}),e=>e.status===400);
 for(const value of ['', 'http://review.example.com','https://review.example.com/path','https://review.example.com:8443'])assert.throws(()=>api.normalizeManualOrder(sell,{origin:value}));
 assert.throws(()=>normalizeTradePayload(sell),e=>e.status===400,'Claude/shared payload validation must remain strict');
});
test('complete legacy owner metadata stays exact and partial supplied metadata never silently defaults',()=>{
 assert.equal(typeof api.normalizeManualOrder,'function');
 const full={...sell,rationale:'My supplied reason',risk:'My supplied risk',sources:[{title:'SEC',url:'https://www.sec.gov/'}]};
 assert.deepEqual(api.normalizeManualOrder(full,{origin}),full);
 for(const field of ['rationale','risk','sources']){const partial={...full};delete partial[field];assert.throws(()=>api.normalizeManualOrder(partial,{origin}),e=>e.status===400);}
});
