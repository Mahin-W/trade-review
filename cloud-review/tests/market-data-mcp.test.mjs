import test from 'node:test';
import assert from 'node:assert/strict';
import { ReviewError } from '../src/errors.mjs';
import { registerMarketDataTool } from '../src/market-data-mcp.mjs';
import { database } from './db.mjs';
import {createResearchRuns,manualResearchRunKey} from '../src/research-runs.mjs';
import { createWatchdog } from '../src/watchdog.mjs';

async function monitoredFixture(t){
 const original=globalThis.fetch,db=database(),now=Date.parse('2026-11-17T15:00:00Z');t.after(()=>{globalThis.fetch=original;db.close();});
 const env={DB:db,ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'private-fixture-key',ALPACA_READ_SECRET:'private-fixture-secret'};
 const state={barsStatus:200,quoteStatus:200,newsStatus:200,stale:false,noQuote:false,noBars:false},observations=[];
 const watchdog=createWatchdog(env,{now:()=>now,push:async()=>assert.fail('No actual alert dispatch in data test')});
 await watchdog.observe({component:'quotes',ok:true});
 globalThis.fetch=async(url,init)=>{
  assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');const u=new URL(url);
  if(u.pathname==='/v2/calendar')return Response.json([{date:'2026-11-13',open:'09:30',close:'16:00'},{date:'2026-11-16',open:'09:30',close:'16:00'}]);
  const symbols=u.searchParams.get('symbols')?.split(',')??[];
  if(u.pathname==='/v2/stocks/quotes/latest')return state.quoteStatus!==200?Response.json({secret:'PRIVATE_PROVIDER_ERROR'},{status:state.quoteStatus}):Response.json({quotes:Object.fromEntries(symbols.filter(symbol=>!(state.noQuote&&symbol!=='SPY')).map(symbol=>[symbol,{t:new Date(now-(state.stale?3600000:1000)).toISOString(),bp:99,ap:100}]))});
  if(u.pathname==='/v2/stocks/bars')return state.barsStatus!==200?Response.json({secret:'PRIVATE_PROVIDER_ERROR'},{status:state.barsStatus}):Response.json({bars:Object.fromEntries(symbols.map(symbol=>[symbol,state.noBars&&symbol!=='SPY'?[]:[{t:'2026-11-16T05:00:00Z',o:100,h:101,l:99,c:100,v:1000}]])),next_page_token:null});
  if(u.pathname==='/v1beta1/news')return state.newsStatus!==200?Response.json({secret:'PRIVATE_PROVIDER_ERROR'},{status:state.newsStatus}):Response.json({news:[],next_page_token:null});
  assert.fail('Unexpected intercepted endpoint');
 };
 const observe=async(value,calledEnv)=>{assert.equal(calledEnv,env);observations.push(value);await watchdog.observe(value);};let call;
 await registerMarketDataTool({registerTool:(_name,_definition,callback)=>call=callback},{env,now:()=>now,runGuard:async()=>{},requireAccess:async()=>{},onOperationalFailure:observe,onOperationalSuccess:observe});
 return {db,state,observations,call,watchdog,now};
}

test('partial provider failures create scoped incidents despite healthy SPY quotes and recover on matching reads',async t=>{
 const h=await monitoredFixture(t);h.state.barsStatus=503;
 const partial=await h.call({symbols:['AAPL']});assert.equal(partial.isError,false);assert.equal(partial.structuredContent.symbols[0].history.reason,'PROVIDER_UNAVAILABLE');
 let status=await h.watchdog.status();assert.ok(status.incidents.some(x=>x.subject==='market-data.history.AAPL'&&!x.resolvedAt));
 assert.equal(status.observations.find(x=>x.component==='quotes'&&x.subject==='').ok,true);
 h.state.barsStatus=200;await h.call({symbols:['MSFT']});status=await h.watchdog.status();assert.ok(status.incidents.some(x=>x.subject==='market-data.history.AAPL'&&!x.resolvedAt));
 await h.call({symbols:['AAPL']});assert.equal((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.history.AAPL'&&!x.resolvedAt),false);
 assert.doesNotMatch(JSON.stringify(h.observations),/private|PRIVATE_PROVIDER_ERROR/);
});

test('missing in-session symbol quotes alert independently; unrelated symbols cannot recover them',async t=>{
 const h=await monitoredFixture(t);h.state.noQuote=true;await h.call({symbols:['AAPL']});
 assert.ok((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.quote.AAPL'&&!x.resolvedAt));
 h.state.noQuote=false;await h.call({symbols:['MSFT']});assert.ok((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.quote.AAPL'&&!x.resolvedAt));
 await h.call({symbols:['AAPL']});assert.equal((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.quote.AAPL'&&!x.resolvedAt),false);
});

test('after-hours stale quotes, empty news and short IPO history are labels rather than outage alerts',async t=>{
 const h=await monitoredFixture(t);h.state.stale=true;h.state.noBars=true;
 await h.watchdog.observe({component:'quotes',ok:true,code:'MARKET_CLOSED'});
 const output=await h.call({symbols:['NEW'],includeNews:true});assert.equal(output.isError,false);assert.equal(output.structuredContent.symbols[0].quote.freshness,'stale');
 assert.equal(output.structuredContent.symbols[0].history.reason,'NO_BARS');assert.equal(output.structuredContent.news.reason,'NO_NEWS');
 assert.equal(h.observations.some(x=>x.ok===false),false);assert.equal((await h.watchdog.status()).incidents.length,0);
});

test('not requesting news cannot clear a previous provider news outage, while a successful empty response can',async t=>{
 const h=await monitoredFixture(t);h.state.newsStatus=429;await h.call({symbols:['AAPL'],includeNews:true});
 assert.ok((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.news'&&!x.resolvedAt));
 h.state.newsStatus=200;await h.call({symbols:['AAPL']});assert.ok((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.news'&&!x.resolvedAt));
 await h.call({symbols:['AAPL'],includeNews:true});assert.equal((await h.watchdog.status()).incidents.some(x=>x.subject==='market-data.news'&&!x.resolvedAt),false);
});

test('unknown or stale session evidence cannot turn normal old quotes into an outage, but transport failures still alert',async t=>{
 const h=await monitoredFixture(t);h.state.stale=true;
 await h.db.prepare("UPDATE health_observations SET last_attempt=?,last_success=? WHERE component='quotes' AND subject=''").bind(h.now-120000,h.now-120000).run();
 await h.call({symbols:['AAPL']});assert.equal(h.observations.some(x=>x.ok===false),false);
 h.state.quoteStatus=429;await h.call({symbols:['AAPL']});assert.ok(h.observations.some(x=>x.subject==='market-data.quote.AAPL'&&x.ok===false&&x.code==='QUOTE_PROVIDER_UNAVAILABLE'));
});
test('an officially closed session overrides a just-before-close open probe when quote age grows',async t=>{
 const h=await monitoredFixture(t);h.state.stale=true;
 await h.db.prepare('INSERT INTO health_calendar(trading_date,session,checked_at) VALUES(?,?,?)').bind('2026-11-17',JSON.stringify({date:'2026-11-17',open:'09:30',close:'10:00'}),h.now-60000).run();
 await h.call({symbols:['AAPL']});assert.equal(h.observations.some(x=>x.component==='quotes'&&x.ok===false),false);
 assert.ok(h.observations.some(x=>x.subject==='market-data.quote.AAPL'&&x.code==='MARKET_CLOSED'));
});

test('a broken monitoring callback cannot change a successful or partially degraded market-data response',async t=>{
 const h=await monitoredFixture(t);let callback;
 await registerMarketDataTool({registerTool:(_name,_definition,fn)=>callback=fn},{env:{DB:h.db,ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture',ALPACA_READ_SECRET:'fixture'},now:()=>h.now,runGuard:async()=>{},requireAccess:async()=>{},
  onOperationalSuccess:async()=>{throw Error('private monitor exception');},onOperationalFailure:async()=>{throw Error('private monitor exception');}});
 h.state.barsStatus=503;const response=await callback({symbols:['AAPL']});assert.equal(response.isError,false);assert.equal(response.structuredContent.symbols[0].history.reason,'PROVIDER_UNAVAILABLE');
 assert.doesNotMatch(JSON.stringify(response),/private monitor/);
});

test('market-data MCP registration is read-only and rechecks owner access for every invocation',async()=>{
 assert.equal(typeof registerMarketDataTool,'function','market-data MCP registration must be implemented');
 const tools=new Map(),server={registerTool:(name,definition,callback)=>tools.set(name,{definition,callback})};
 let checks=0;
 await registerMarketDataTool(server,{env:{},now:()=>Date.parse('2026-11-17T15:00:00Z'),requireAccess:async()=>{checks++;throw new ReviewError(403,'PRIVATE_ACCESS_ERROR');}});
 assert.deepEqual([...tools.keys()],['get_market_data']);
 const tool=tools.get('get_market_data');
 assert.equal(tool.definition.annotations.readOnlyHint,true);assert.equal(tool.definition.annotations.destructiveHint,false);
 for(let i=0;i<2;i++){
  const response=await tool.callback({symbols:['AAPL']});
  assert.equal(response.isError,true);assert.equal(response.structuredContent.status,403);
  assert.doesNotMatch(JSON.stringify(response),/PRIVATE_ACCESS_ERROR/);
 }
 assert.equal(checks,2);
});

test('registration requires an access guard and input schema admits only bounded read parameters',async()=>{
 const tools=new Map(),server={registerTool:(name,definition,callback)=>tools.set(name,{definition,callback})};
 await assert.rejects(registerMarketDataTool(server,{env:{}}),error=>error.status===503);assert.equal(tools.size,0);
 await registerMarketDataTool(server,{env:{},runGuard:async()=>{},requireAccess:async()=>{}});
 const schema=tools.get('get_market_data').definition.inputSchema;
 for(const input of [{symbols:[]},{symbols:['AAPL','AAPL']},{symbols:['A','B','C','D','E','F']},{symbols:['AAPL'],endpoint:'https://attacker.invalid'},
  {symbols:['AAPL'],feed:'sip'},{symbols:['AAPL'],includeNews:'true'},{symbols:['../account']}])assert.equal(schema.safeParse({runKey:'research-20261117T15',runToken:'11111111-1111-4111-8111-111111111111',...input}).success,false);
 assert.equal(schema.safeParse({runKey:'research-20261117T15',runToken:'11111111-1111-4111-8111-111111111111',symbols:['AAPL'],includeNews:true}).success,true);
});

test('a newly fetched result contains no account data and revocation blocks the next call before any fetch',async t=>{
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
 let reads=0,allowed=true;
 globalThis.fetch=async(url,init)=>{
  reads++;assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');
  const path=new URL(url).pathname;
  if(path==='/v2/calendar')return Response.json([{date:'2026-11-16',open:'09:30',close:'16:00'}]);
  if(path==='/v2/stocks/quotes/latest')return Response.json({quotes:{AAPL:{t:'2026-11-17T14:59:59Z',bp:99,ap:100},SPY:{t:'2026-11-17T14:59:59Z',bp:200,ap:201}}});
  if(path==='/v2/stocks/bars')return Response.json({bars:{AAPL:[{t:'2026-11-16T05:00:00Z',o:100,h:101,l:99,c:100,v:1000}]},next_page_token:null});
  if(path==='/v2/stocks/snapshots')return Response.json({AAPL:{dailyBar:{t:'2026-11-17T05:00:00Z',o:100,h:102,l:99,c:101,v:500,vw:100.5},prevDailyBar:{t:'2026-11-16T05:00:00Z',o:100,h:101,l:99,c:100,v:1000},minuteBar:{t:'2026-11-17T14:59:00Z',o:101,h:101,l:101,c:101,v:10}}});
  assert.fail('Unexpected intercepted route');
 };
 let callback;
 await registerMarketDataTool({registerTool:(_name,_definition,fn)=>{callback=fn;}},{
  env:{ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret',ALPACA_EXPECTED_ACCOUNT_ID:'PRIVATE_ACCOUNT'},
  runGuard:async()=>{},now:()=>Date.parse('2026-11-17T15:00:00Z'),requireAccess:async()=>{if(!allowed)throw new ReviewError(403,'PRIVATE_ACCESS_ERROR');}
 });
 const result=await callback({symbols:['AAPL']});assert.equal(result.isError,false);assert.equal(reads,4);
 assert.equal(result.structuredContent.symbols[0].quote.isFresh,true);assert.equal(result.structuredContent.symbols[0].today.changePercent,1);assert.equal(result.structuredContent.symbols[0].today.rangePositionPercent,66.6667);assert.equal(result.structuredContent.benchmark.today.reason,'NO_SESSION_DATA');assert.equal(result.structuredContent.symbols[0].metrics.returns['1d'].valuePercent,null);
 assert.doesNotMatch(JSON.stringify(result),/fixture-key|fixture-secret|PRIVATE_ACCOUNT/);
 allowed=false;const denied=await callback({symbols:['AAPL']});assert.equal(denied.isError,true);assert.equal(reads,4);
 assert.doesNotMatch(JSON.stringify(denied),/PRIVATE_ACCESS_ERROR/);
});

test('includeBars is an optional explicit boolean in the strict MCP schema',async()=>{
 let schema;
 await registerMarketDataTool({registerTool:(_name,definition)=>{schema=definition.inputSchema;}},{env:{},runGuard:async()=>{},requireAccess:async()=>{}});
 for(const input of [{symbols:['AAPL']},{symbols:['AAPL'],includeBars:false},{symbols:['AAPL'],includeBars:true,includeNews:false}])assert.equal(schema.safeParse({runKey:'research-20261117T15',runToken:'11111111-1111-4111-8111-111111111111',...input}).success,true);
 for(const includeBars of ['true',1,null,{},[]])assert.equal(schema.safeParse({runKey:'research-20261117T15',runToken:'11111111-1111-4111-8111-111111111111',symbols:['AAPL'],includeBars}).success,false);
 assert.equal(schema.safeParse({runKey:'research-20261117T15',runToken:'11111111-1111-4111-8111-111111111111',symbols:['AAPL'],includeBars:true,barLimit:500}).success,false);
});

test('market data requires a lease before fetching and persists actual observations while enforcing the shared budget',async t=>{
 const h=await monitoredFixture(t),runs=createResearchRuns(h.db,{now:()=>h.now,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]});
 let callback;await registerMarketDataTool({registerTool:(_n,_d,fn)=>callback=fn},{env:{DB:h.db,ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture',ALPACA_READ_SECRET:'fixture'},now:()=>h.now,requireAccess:async()=>{}});
 const omitted=await callback({symbols:['AAPL']});assert.equal(omitted.isError,true);assert.equal(omitted.structuredContent.status,400);
 const runKey=manualResearchRunKey(h.now),lease=await runs.start({runKey,attemptKey:'market'}),input={runKey,runToken:lease.runToken,symbols:['AAPL']};
 for(let i=0;i<3;i++)assert.equal((await callback(input)).isError,false);
 const limited=await callback(input);assert.equal(limited.isError,true);assert.equal(limited.structuredContent.status,429);
 const row=await h.db.prepare('SELECT market_evidence,used_market FROM research_runs WHERE run_key=?').bind(runKey).first();assert.equal(row.used_market,3);
 const evidence=JSON.parse(row.market_evidence);assert.deepEqual(evidence.symbols,['AAPL']);assert.equal(evidence.provider,'Alpaca IEX');assert.equal(evidence.retrievedAt,new Date(h.now).toISOString());
});
