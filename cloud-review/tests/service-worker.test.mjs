import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function harness(cacheEntries = new Map(), cacheUnavailable = false) {
  const handlers={}, notifications=[], opened=[];
  const self={
    location:{origin:'https://review.example.com'},
    addEventListener:(name,fn)=>{handlers[name]=fn;},
    registration:{showNotification:async(title,options)=>notifications.push({title,options})},
    clients:{matchAll:async()=>[],openWindow:async url=>opened.push(url),claim:async()=>{}},
    skipWaiting:async()=>{}
  };
  const caches={open:async()=>{if(cacheUnavailable)throw Error('Storage unavailable');return {
    match:async key=>cacheEntries.get(String(key))?.clone(),
    put:async(key,value)=>cacheEntries.set(String(key),value.clone()),
    keys:async()=>[...cacheEntries.keys()],delete:async key=>cacheEntries.delete(String(key))
  };}};
  vm.runInNewContext(readFileSync(new URL('../public/sw.js',import.meta.url),'utf8'),{self,URL,encodeURIComponent,caches,Response,Date});
  async function fire(name,event) {let pending;handlers[name]({...event,waitUntil:p=>{pending=p;}});await pending;}
  return {handlers,notifications,opened,fire,self};
}
test('notification content is generic and opens only the matching inbox item',async()=>{
  const h=harness();
  const id='12345678-1234-1234-1234-123456789abc';
  await h.fire('push',{data:{json:()=>({proposalId:id,title:'secret account',body:'secret balance'})}});
  assert.equal(h.notifications.length,1);
  assert.ok(!JSON.stringify(h.notifications).includes('secret'));
  assert.equal(h.notifications[0].options.data.url,'/?proposal='+id);
  await h.fire('notificationclick',{notification:{close(){},data:h.notifications[0].options.data}});
  assert.equal(h.opened[0],'https://review.example.com/?proposal='+id);
  assert.equal(h.handlers.fetch,undefined);
});

test('late lifecycle alerts cannot replace a terminal status after service worker restart',async()=>{
 const entries=new Map(),id='12345678-1234-1234-1234-123456789abc',first=harness(entries);
 await first.fire('push',{data:{json:()=>({tradeIntentId:id,tradeState:'FILLED'})}});
 const restarted=harness(entries);
 for(const tradeState of ['ACKNOWLEDGED','PARTIALLY_FILLED',undefined]){
  await restarted.fire('push',{data:{json:()=>({tradeIntentId:id,tradeState})}});
  assert.match(restarted.notifications.at(-1).options.body,/Your order is filled/);
  assert.equal(restarted.notifications.at(-1).options.tag,'trade-'+id);
 }
 assert.equal(entries.size,1);
 assert.doesNotMatch([...entries.keys()].join(),/account|api/);
});
test('concurrent lifecycle pushes retain the highest stage and storage failure uses generic wording',async()=>{
 const id='12345678-1234-1234-1234-123456789abc',h=harness();
 await Promise.all(['FILLED','ACKNOWLEDGED','PARTIALLY_FILLED'].map(tradeState=>h.fire('push',{data:{json:()=>({tradeIntentId:id,tradeState})}})));
 assert.ok(h.notifications.every(n=>/Your order is filled/.test(n.options.body)));
 const unavailable=harness(new Map(),true);
 await unavailable.fire('push',{data:{json:()=>({tradeIntentId:id,tradeState:'ACKNOWLEDGED'})}});
 assert.match(unavailable.notifications[0].options.body,/Order status updated/);
 assert.doesNotMatch(unavailable.notifications[0].options.body,/accepted|filled|ready for review/);
});
test('malformed pushes and external/action URLs fall back to the inbox without approving',async()=>{
  const h=harness();
  await h.fire('push',{data:{json:()=>{throw new Error('invalid');}}});
  assert.equal(h.notifications[0].options.data.url,'/');
  for(const url of ['https://attacker.example/','/api/proposals/123/decision','/?proposal=not-a-uuid','javascript:alert(1)']) {
    await h.fire('notificationclick',{notification:{close(){},data:{url}}});
  }
  assert.ok(h.opened.every(url=>url==='https://review.example.com/'));
});

test('research push reveals no report text and opens only its read-only report',async()=>{
  const h=harness();
  const id='12345678-1234-1234-1234-123456789abc';
  await h.fire('push',{data:{json:()=>({researchId:id,title:'secret thesis',body:'secret position',url:'https://attacker.example/'})}});
  assert.ok(!JSON.stringify(h.notifications).includes('secret'));
  assert.equal(h.notifications[0].options.data.url,'/?research='+id);
  await h.fire('notificationclick',{notification:{close(){},data:h.notifications[0].options.data}});
  assert.equal(h.opened[0],'https://review.example.com/?research='+id);
  assert.equal(h.handlers.fetch,undefined);
  assert.equal(h.notifications[0].options.actions,undefined);
});

test('malformed or foreign research links only open the inbox',async()=>{
  const h=harness();
  const id='12345678-1234-1234-1234-123456789abc';
  for(const url of ['/?research=not-a-uuid','https://attacker.example/?research='+id,'/api/research?research='+id]) {
    await h.fire('notificationclick',{notification:{close(){},data:{url}}});
  }
  assert.ok(h.opened.every(url=>url==='https://review.example.com/'));
});
test('real trade notification opens review only and never exposes order details',async()=>{
 const h=harness(),id='12345678-1234-1234-1234-123456789abc';
 await h.fire('push',{data:{json:()=>({tradeIntentId:id,body:'secret order',url:'/api/trading/activate'})}});
 assert.equal(h.notifications[0].options.data.url,'/?trade='+id);
 assert.ok(!JSON.stringify(h.notifications).includes('secret order'));
 assert.match(h.notifications[0].options.body,/approval/i);
 await h.fire('notificationclick',{notification:{close(){},data:h.notifications[0].options.data}});
 assert.equal(h.opened[0],'https://review.example.com/?trade='+id);
 assert.equal(h.notifications[0].options.actions,undefined);
});

test('health notifications use only generic finite states and sanitized read-only destinations',async()=>{
 const id='12345678-1234-1234-1234-123456789abc';
 for(const healthState of ['problem','recovered']){
  const h=harness();
  await h.fire('push',{data:{json:()=>({healthAlertId:id,healthState,body:'private-account-sentinel',code:'private-error-sentinel',url:'/api/trading/activate'})}});
  const n=h.notifications[0];assert.equal(n.options.data.url,'/?health='+id);assert.doesNotMatch(JSON.stringify(n),/private-|activate/);
  assert.equal(n.options.actions,undefined);assert.match(n.options.body,healthState==='problem'?/needs attention/:/recovered/);
  await h.fire('notificationclick',{notification:{close(){},data:{url:n.options.data.url+'&decision=approve'}}});
  assert.equal(h.opened[0],'https://review.example.com/?health='+id);
  assert.equal(h.handlers.fetch,undefined);
 }
});

test('invalid or ambiguous health payloads and notification URLs fall back to inbox',async()=>{
 const id='12345678-1234-1234-1234-123456789abc',h=harness();
 for(const payload of [{healthAlertId:id,healthState:'send-order'},{healthAlertId:'bad',healthState:'problem'},{healthAlertId:id,healthState:'problem',tradeIntentId:id}]){
  await h.fire('push',{data:{json:()=>payload}});assert.equal(h.notifications.at(-1).options.data.url,'/');
 }
 for(const url of ['https://attacker.example/?health='+id,'/api/trading/activate?health='+id,'/?health='+id+'&trade='+id,'/?health='+id+'&health='+id]){
  await h.fire('notificationclick',{notification:{close(){},data:{url}}});assert.equal(h.opened.at(-1),'https://review.example.com/');
 }
});

test('health alerts name only allowlisted components and never expose supplied diagnostics',async()=>{
 const id='12345678-1234-1234-1234-123456789abc';
 for(const [healthComponent,label] of [['broker','Broker connection'],['research','Research checks'],['quotes','Market data'],['backup','Backup monitor'],['service','Trade Review service']]){
  for(const healthState of ['problem','recovered']){
   const h=harness();await h.fire('push',{data:{json:()=>({healthAlertId:id,healthState,healthComponent,body:'SECRET_ACCOUNT',error:'SECRET_ERROR'})}});
   const n=h.notifications[0];assert.ok(n.options.body.startsWith(label));assert.doesNotMatch(JSON.stringify(n),/SECRET_/);assert.equal(n.options.actions,undefined);
   assert.equal(n.options.data.url,'/?health='+id);
  }
 }
 for(const healthComponent of ['SECRET_COMPONENT','__proto__','constructor',{},null]){
  const h=harness();await h.fire('push',{data:{json:()=>({healthAlertId:id,healthState:'problem',healthComponent})}});
  assert.match(h.notifications[0].options.body,/An operational check needs attention/);
  assert.doesNotMatch(JSON.stringify(h.notifications[0]),/SECRET_|__proto__|constructor/);
 }
});

test('order lifecycle alerts describe only the broker stage and refresh same-origin open apps',async()=>{
 const id='12345678-1234-1234-1234-123456789abc';
 for(const [tradeState,words] of [['ACKNOWLEDGED',/accepted.*not.*fill/i],['PARTIALLY_FILLED',/partially filled/i],['FILLED',/filled/i],['CANCELED',/canceled/i],['EXPIRED',/expired/i],['REJECTED',/rejected/i]]){
  const h=harness(),messages=[];
  h.self.clients.matchAll=async()=>[{url:'https://review.example.com/',postMessage:m=>messages.push(m)},{url:'https://other.example/',postMessage:()=>assert.fail('foreign client')}];
  await h.fire('push',{data:{json:()=>({tradeIntentId:id,tradeState,body:'SECRET_ORDER',symbol:'SECRET_SYMBOL'})}});
  assert.match(h.notifications[0].options.body,words);
  assert.doesNotMatch(JSON.stringify(h.notifications),/SECRET_|ready for review/);
  assert.equal(h.notifications[0].options.actions,undefined);
  assert.equal(messages.length,1);assert.equal(messages[0].type,'trade-review-refresh');
 }
});

test('protective stop lifecycle alerts use distinct generic bodies and link only the parent review',async()=>{
 const parent='12345678-1234-1234-1234-123456789abc',child='87654321-4321-4321-4321-cba987654321';
 for(const [protectionState,words] of [['ACKNOWLEDGED',/accepted.*protective stop.*not.*filled/i],['PARTIALLY_FILLED',/protective stop.*partially filled/i],['FILLED',/protective stop filled/i],['CANCELED',/protective stop was canceled/i],['EXPIRED',/protective stop expired/i],['REJECTED',/protective stop was rejected/i]]){
  const h=harness(),messages=[];h.self.clients.matchAll=async()=>[{url:'https://review.example.com/',postMessage:m=>messages.push(m)}];
  await h.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:child,protectionState,body:'SECRET_ORDER',symbol:'SECRET_SYMBOL',stopPrice:'SECRET_PRICE',url:'/api/trade-intents/approve'})}});
  const n=h.notifications[0];assert.match(n.options.body,words);assert.equal(n.options.tag,'protection-'+child);
  assert.equal(n.options.data.url,'/?trade='+parent);assert.equal(n.options.actions,undefined);assert.equal(h.handlers.fetch,undefined);
  assert.doesNotMatch(JSON.stringify(n),/SECRET_|ready for review|approve/);assert.equal(messages[0].type,'trade-review-refresh');
  h.self.clients.matchAll=async()=>[];
  await h.fire('notificationclick',{notification:{close(){},data:n.options.data}});
  assert.equal(h.opened[0],'https://review.example.com/?trade='+parent);
 }
});

test('parent and each protective child keep independent monotonic status across service worker restart',async()=>{
 const entries=new Map(),parent='12345678-1234-1234-1234-123456789abc',child=parent,other='87654321-4321-4321-4321-cba987654321',h=harness(entries);
 await h.fire('push',{data:{json:()=>({tradeIntentId:parent,tradeState:'FILLED'})}});
 await h.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:child,protectionState:'ACKNOWLEDGED'})}});
 assert.match(h.notifications.at(-1).options.body,/accepted.*protective stop.*not.*filled/i);
 await h.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:child,protectionState:'FILLED'})}});
 const restarted=harness(entries);
 for(const protectionState of ['ACKNOWLEDGED','PARTIALLY_FILLED']){
  await restarted.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:child,protectionState})}});
  assert.match(restarted.notifications.at(-1).options.body,/protective stop filled/i);
  assert.equal(restarted.notifications.at(-1).options.tag,'protection-'+child);
 }
 await restarted.fire('push',{data:{json:()=>({tradeIntentId:parent,tradeState:'ACKNOWLEDGED'})}});
 assert.match(restarted.notifications.at(-1).options.body,/Your order is filled/);assert.equal(restarted.notifications.at(-1).options.tag,'trade-'+parent);
 await restarted.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:other,protectionState:'ACKNOWLEDGED'})}});
 assert.match(restarted.notifications.at(-1).options.body,/accepted.*protective stop.*not.*filled/i);
 assert.equal(restarted.notifications.at(-1).options.tag,'protection-'+other);assert.equal(entries.size,3);
});

test('concurrent child messages cannot replace a fill with late acceptance and unavailable storage stays generic',async()=>{
 const parent='12345678-1234-1234-1234-123456789abc',child='87654321-4321-4321-4321-cba987654321',h=harness();
 await Promise.all(['FILLED','ACKNOWLEDGED','PARTIALLY_FILLED'].map(protectionState=>h.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:child,protectionState})}})));
 assert.ok(h.notifications.every(n=>/protective stop filled/i.test(n.options.body)));
 const unavailable=harness(new Map(),true);
 await unavailable.fire('push',{data:{json:()=>({tradeIntentId:parent,protectionId:child,protectionState:'ACKNOWLEDGED'})}});
 assert.match(unavailable.notifications[0].options.body,/Protective stop status updated/);
 assert.doesNotMatch(unavailable.notifications[0].options.body,/accepted|filled|ready for review/);
 assert.equal(unavailable.notifications[0].options.data.url,'/?trade='+parent);
});

test('invalid or ambiguous protective payloads cannot claim a parent order stage',async()=>{
 const parent='12345678-1234-1234-1234-123456789abc',child='87654321-4321-4321-4321-cba987654321',h=harness();
 const valid={tradeIntentId:parent,protectionId:child,protectionState:'FILLED'};
 for(const payload of [{...valid,protectionId:'not-a-uuid'},{...valid,tradeIntentId:'not-a-uuid'},{...valid,protectionState:'SECRET_STATE'},
  {tradeIntentId:parent,protectionId:child},{tradeIntentId:parent,protectionState:'FILLED'},{...valid,tradeState:'FILLED'},
  {...valid,healthAlertId:child,healthState:'problem'},{...valid,researchId:child}]){
  await h.fire('push',{data:{json:()=>payload}});const n=h.notifications.at(-1);
  assert.equal(n.options.data.url,'/');assert.equal(n.options.tag,'trade-review-inbox');
  assert.doesNotMatch(n.options.body,/filled|accepted|SECRET_|ready for review/);
 }
});

test('a protection alert says buying has stopped, because that is what it means',async()=>{
 // "Protective stops: attention required" was true and useless. The owner had
 // no way to know the account had stopped buying until they noticed a whole
 // session produce no cards, and this is the one check that halts trading.
 const h=await harness();
 const id='11111111-1111-4111-8111-111111111111';
 await h.fire('push',{data:{json:()=>({healthAlertId:id,healthComponent:'protection',healthState:'problem'})}});
 const blocked=h.notifications.at(-1);
 assert.match(blocked.options.body,/BUYS STOPPED/);
 assert.match(blocked.options.body,/no new order can be proposed/);
 assert.match(blocked.options.body,/override the block/,'and it points at the control that fixes it');
 await h.fire('push',{data:{json:()=>({healthAlertId:id,healthComponent:'protection',healthState:'recovered'})}});
 assert.match(h.notifications.at(-1).options.body,/Buys resumed/);
 // Every other component keeps its ordinary wording.
 await h.fire('push',{data:{json:()=>({healthAlertId:id,healthComponent:'quotes',healthState:'problem'})}});
 assert.match(h.notifications.at(-1).options.body,/attention required/);
 assert.doesNotMatch(h.notifications.at(-1).options.body,/BUYS STOPPED/);
});
