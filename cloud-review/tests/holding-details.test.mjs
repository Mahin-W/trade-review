import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {seedLegacyPending} from './context-fixture.mjs';
const api=await import('../src/holding-details.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const AT=Date.parse('2026-11-18T01:00:00Z'),DAY=86400000,iso=n=>new Date(n).toISOString();
const hash=async value=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))).toString('hex');
const div=(id='first',change={})=>({id,activity_type:'DIV',date:'2026-11-01',symbol:'AAPL',net_amount:'0.10',qty:'1',per_share_amount:'0.1',...change});
function fixture(t){
 const db=database();t.after(()=>db.close());const calls=[];
 const env={DB:db,APP_ORIGIN:'https://review.example.com',ALPACA_READ_KEY:'private-key',ALPACA_READ_SECRET:'private-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'private-account'};
 const state={account:{id:'private-account'},positions:[{symbol:'AAPL',qty:'0.4'}],pages:[[div(),div('second',{net_amount:'0.20'}),div('other',{symbol:'MSFT',net_amount:'999'})]],news:{requested:true,status:'available',reason:'NO_NEWS',retrievedAt:iso(AT),queryThrough:iso(AT-900000),possibleDelayMinutes:15,coverage:'Provider headlines; not exhaustive.',moreAvailable:false,articles:[]}};
 const clientFactory=options=>{assert.equal(options.allowLiveSubmission,undefined);return{getAccount:async()=>{calls.push('account');return state.account;},getPositions:async()=>{calls.push('positions');return state.positions;},getDividendActivities:async input=>{calls.push({div:input});const page=state.pages[calls.filter(v=>v.div).length-1];if(page instanceof Error)throw page;return page;}};};
 const readNews=async(_env,{symbol})=>{calls.push({news:symbol});if(state.news instanceof Error)throw state.news;return state.news;};
 return {db,env,state,calls,read:(symbol='AAPL',owner='owner',options={})=>api.readHoldingDetails(env,{symbol,owner},{now:()=>AT,clientFactory,readNews,...options})};
}
async function proposal(f,{account='private-account',symbol='AAPL',claude=true,at=AT-60000}={}){
 const binding={owner:'owner',accountId:account,mode:'live',policyVersion:'fixture'},payload={order:{symbol,side:'sell',qty:'0.1',limitPrice:'100.00',timeInForce:'day'},rationale:claude?'Dated saved Claude rationale.':'Private manual rationale.',risk:'Saved uncertainty.',sources:[{title:'Source',url:'https://www.sec.gov/'}]};
 const intent=await seedLegacyPending(f.db,binding,payload,at);
 if(claude)await f.db.prepare('INSERT INTO claude_trade_receipts(owner,account_id,mode,request_key,payload_hash,intent_id) VALUES(?,?,?,?,?,?)').bind('owner',account,'live',crypto.randomUUID(),'a'.repeat(64),intent.id).run();return intent;
}
async function snapshot(f,{account='private-account',symbol='AAPL',at=AT-DAY,corrupt=false}={}){
 const id=crypto.randomUUID(),ret={valuePercent:1,startDate:'2026-11-13',endDate:'2026-11-16',reason:null},rel={excessPercentagePoints:0.5,startDate:'2026-11-13',endDate:'2026-11-16',reason:null};
 const position={symbol,qty:'0.4',qtyAvailable:'0.4',marketValue:'40',protection:{coverage:'none',protectedQty:'0',unprotectedQty:'0.4'},quote:{status:'available',reason:null,bid:99,ask:100,timestamp:iso(at),isFresh:true,ageSeconds:0},history:{status:'complete',reason:null,asOfDate:'2026-11-16',expectedThroughDate:'2026-11-16'},returns:Object.fromEntries(['1d','5d','20d'].map(k=>[k,ret])),relativeToSPY:Object.fromEntries(['1d','5d','20d'].map(k=>[k,rel])),usableForExitReview:true};
 const body={schemaVersion:1,id,asOf:iso(at),contextAsOf:iso(at),validUntil:iso(at+1800000),scope:'private_portfolio_research',canExecute:false,status:'complete',source:{title:'Dated private observations',url:`${f.env.APP_ORIGIN}/api/trading/portfolio-reviews/${id}`},coverage:{holdingsCount:1,returnedCount:1,usableCount:1,unavailableSymbols:[],quoteIssueSymbols:[]},positions:[position],interpretation:'Dated Alpaca IEX observations; completed adjusted sessions, not today’s intraday returns, original entry thesis, forecasts, or execution authority. Source access is private; selected-symbol context and owner approval remain required.'};
 const payload=JSON.stringify(body);await f.db.prepare("INSERT INTO portfolio_reviews VALUES(?,'owner',?,'live',?,?,?,?,?,?)").bind(id,account,crypto.randomUUID(),'private-run-token',at,at+1800000,payload,corrupt?'0'.repeat(64):await hash(payload)).run();return body;
}

test('current held symbol details are read-only, scoped and exact-decimal DIV totals exclude other holdings',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t),out=await f.read();
 assert.equal(out.symbol,'AAPL');assert.equal(out.canExecute,false);assert.equal(out.dividends.totalNetAmount,'0.3');assert.equal(out.dividends.records.length,2);assert.equal(out.dividends.coverageComplete,true);assert.equal(out.dividends.windowBasis,'activity_created_at');assert.equal(out.dividends.windowStart,iso(AT-365*DAY));assert.equal(out.dividends.pagesRead,1);assert.equal(out.news.reason,'NO_NEWS');assert.equal(out.evaluations.snapshot,null);assert.deepEqual(out.evaluations.proposals,[]);
 assert.deepEqual(f.calls.slice(0,2),['account','positions']);assert.doesNotMatch(JSON.stringify(out),/private-account|private-key|private-secret|MSFT|runToken/);
});

test('authorization, account mismatch and absent holdings stop before optional history/news reads',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t);
 await assert.rejects(f.read('AAPL','other'),e=>e.status===404);assert.equal(f.calls.length,0);
 await assert.rejects(f.read('AAPL?secret=1'),e=>e.status===400);assert.equal(f.calls.length,0);
 await assert.rejects(f.read('MSFT'),e=>e.status===404);assert.equal(f.calls.filter(v=>v.div||v.news).length,0);
 f.state.account.id='wrong-account';await assert.rejects(f.read(),e=>e.status===503);assert.equal(f.calls.filter(v=>v.div||v.news).length,0);
});

test('two-page DIV cap and a failed later page preserve dated partial observations without claiming complete income',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t);
 f.state.pages=[Array.from({length:100},(_,n)=>div('row'+n)),Array.from({length:100},(_,n)=>div('second'+n))];
 let out=await f.read();assert.equal(out.dividends.status,'partial');assert.equal(out.dividends.records.length,200);assert.equal(out.dividends.totalNetAmount,'20');assert.equal(out.dividends.pagesRead,2);assert.equal(out.dividends.coverageComplete,false);assert.equal(f.calls.filter(v=>v.div).length,2);
 f.calls.length=0;f.state.pages[1]=new Error('private-secret');out=await f.read();assert.equal(out.dividends.status,'partial');assert.equal(out.dividends.totalNetAmount,'10');assert.equal(out.dividends.pagesRead,1);assert.doesNotMatch(JSON.stringify(out),/private-secret/);
});

test('duplicate page overlap and pending cash activity are not double-counted or called settled dividends',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t);
 f.state.pages=[Array.from({length:100},(_,n)=>div('row'+n)),[div('row0'),div('pending',{net_amount:'900',status:'pending'}),div('negative',{net_amount:'-0.03',status:'executed'})]];
 const out=await f.read();assert.equal(out.dividends.status,'partial');assert.equal(out.dividends.totalNetAmount,'9.97');assert.equal(out.dividends.records.length,101);assert.doesNotMatch(JSON.stringify(out.dividends.records),/900/);
});

test('optional provider/database failures return unavailable sections without leaking raw text',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t);f.state.pages=[new Error('private-secret')];f.state.news=new Error('private-key');f.env.DB={batch:async()=>{throw Error('private-account');}};
 const out=await f.read();assert.equal(out.dividends.status,'unavailable');assert.equal(out.dividends.totalNetAmount,null);assert.equal(out.news.status,'unavailable');assert.equal(out.evaluations.status,'unavailable');assert.doesNotMatch(JSON.stringify(out),/private-secret|private-key|private-account/);
});

test('evaluations are dated same-account symbol observations and durable Claude proposals, not invented hold reasoning',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t),saved=await snapshot(f),card=await proposal(f);
 await snapshot(f,{account:'other',at:AT-1000});await snapshot(f,{symbol:'MSFT',at:AT-1000});await proposal(f,{claude:false,at:AT-500});await proposal(f,{account:'other',at:AT-400});await proposal(f,{symbol:'MSFT',at:AT-300});
 const out=await f.read();assert.equal(out.evaluations.snapshot.id,saved.id);assert.equal(out.evaluations.snapshot.asOf,saved.asOf);assert.equal(out.evaluations.snapshot.validUntil,saved.validUntil);assert.equal(out.evaluations.snapshot.position.symbol,'AAPL');assert.deepEqual(out.evaluations.proposals.map(p=>p.id),[card.id]);assert.equal(out.evaluations.proposals[0].rationale,'Dated saved Claude rationale.');assert.match(out.evaluations.note,/hold.*not.*stored/i);assert.doesNotMatch(JSON.stringify(out),/private-account|private-run-token|MSFT/);
});

test('corrupt saved evaluation is unavailable and cannot appear as verified recent analysis',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t);await snapshot(f,{corrupt:true});const out=await f.read();assert.equal(out.evaluations.status,'unavailable');assert.equal(out.evaluations.snapshot,null);
});

test('partial empty payment coverage never becomes a zero-income assertion and optional fields remain null',async t=>{
 assert.equal(typeof api.readHoldingDetails,'function');const f=fixture(t);f.state.pages=[[div('pending',{status:'pending'})]];
 let out=await f.read();assert.equal(out.dividends.status,'partial');assert.equal(out.dividends.totalNetAmount,null);
 f.calls.length=0;f.state.pages=[[div('private-activity-id',{qty:undefined,per_share_amount:undefined,cusip:'private-cusip',account_id:'private-account',description:'private-description'})]];
 out=await f.read();assert.deepEqual(out.dividends.records,[{date:'2026-11-01',netAmount:'0.10',qty:null,perShareAmount:null}]);assert.doesNotMatch(JSON.stringify(out),/private-activity-id|private-cusip|private-description|private-account/);
});

test('a holding shows the protect card that gave it a stop, not only the trades that bought it',async t=>{
 const f=fixture(t);
 // Protection arrives as its own card now, so a holding whose stop was added
 // afterwards had nothing in its history explaining where that stop came from.
 const binding={owner:'owner',accountId:'private-account',mode:'live',policyVersion:'fixture'};
 const payload={protect:{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false},
  rationale:'The holding carried no stop.',risk:'A stop is not a guaranteed fill.',sources:[{title:'Source',url:'https://www.sec.gov/'}]};
 const intent=await seedLegacyPending(f.db,binding,payload,AT-60000);
 await f.db.prepare('INSERT INTO claude_trade_receipts(owner,account_id,mode,request_key,payload_hash,intent_id) VALUES(?,?,?,?,?,?)')
  .bind('owner','private-account','live',crypto.randomUUID(),'a'.repeat(64),intent.id).run();
 const out=await f.read();
 assert.deepEqual(out.evaluations.proposals.map(p=>[p.id,p.side,p.qty,p.stopPrice,p.limitPrice]),
  [[intent.id,'protect','6','90.00',null]]);
});

// The detail page is where the owner meets a stop Trade Review never placed
// (ARCC's trailing stop), so it must list one -- and only one the journal has
// never seen, and never an exit-pair leg.
test('holding details list a standalone broker stop the journal does not know, and nothing else',async t=>{
 const f=fixture(t);
 const order=(id,change={})=>({id,client_order_id:'cid-'+id,symbol:'AAPL',side:'sell',type:'trailing_stop',qty:'0.4',filled_qty:'0',status:'new',time_in_force:'gtc',order_class:'simple',trail_percent:'5',hwm:'110',...change});
 const orders=[order('foreign'),order('leg',{order_class:'oco',type:'stop',stop_price:'90'}),order('mine',{type:'stop',stop_price:'95'}),order('elsewhere',{symbol:'MSFT'}),order('buy',{side:'buy'})];
 const base=f.read.bind(null,'AAPL','owner');
 const factory=options=>({getAccount:async()=>f.state.account,getPositions:async()=>f.state.positions,getDividendActivities:async()=>[],getOrders:async()=>orders});
 const result=await base({clientFactory:factory});
 const ids=result.brokerStops.map(s=>s.id);
 assert.ok(ids.includes('foreign'));
 for(const id of ['leg','elsewhere','buy'])assert.ok(!ids.includes(id),id);
 assert.ok(ids.includes('mine'),'with an empty journal every standalone stop is foreign');
 const foreign=result.brokerStops.find(s=>s.id==='foreign');
 assert.deepEqual({...foreign},{id:'foreign',type:'trailing_stop',qty:'0.4',stopPrice:null,trailPercent:'5',trailPrice:null,highWaterMark:'110',status:'new',createdAt:null});
 // A failed read is "could not check", never "none".
 const failed=await base({clientFactory:options=>({...factory(options),getOrders:async()=>{throw new Error('down');}})});
 assert.equal(failed.brokerStops,null);
});

test('a stop whose client id the journal holds is never listed as foreign',async()=>{
 const {foreignBrokerStops}=await import('../src/broker-stops.mjs');
 const probes=[];
 const db={prepare:sql=>({bind:id=>({first:async()=>{probes.push({sql,id});return id==='cid-mine'?{hit:1}:null;}})})};
 const order=(id,change={})=>({id,client_order_id:'cid-'+id,symbol:'AAPL',side:'sell',type:'stop',qty:'1',filled_qty:'0',status:'new',order_class:'simple',stop_price:'90',...change});
 const stops=await foreignBrokerStops(db,[order('mine'),order('theirs')],'AAPL');
 assert.deepEqual(stops.map(s=>s.id),['theirs']);
 // Both journals are probed: a protective child and a card's own order.
 assert.match(probes[0].sql,/trade_protective_orders WHERE client_order_id=\?1/);assert.match(probes[0].sql,/trade_intents WHERE client_order_id=\?1/);
});
