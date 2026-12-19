import {CASH_ONLY_ACTIVATION_VERSION} from '../src/live-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {database} from './db.mjs';
import {createHandler} from '../src/worker.mjs';
import {LIVE_POLICY} from '../src/live-risk.mjs';

const NOW=Date.parse('2026-11-17T17:20:00.000Z'),ORIGIN='https://review.example.com';
const stamp=offset=>new Date(NOW+offset).toISOString();
const hash=value=>createHash('sha256').update(value).digest('hex');

async function decoded(response){
 const text=await response.text();
 if(response.headers.get('content-type')?.includes('text/event-stream'))return JSON.parse(text.split('\n').find(line=>line.startsWith('data: ')).slice(6));
 return JSON.parse(text);
}

for(const scenario of ['buy-accepted','sell-accepted','buy-unknown','sell-unknown','buy-refused','sell-refused','buy-risk-rejected'])test(`full Worker MCP and owner approval satisfy separate limits and conservative combined budget: ${scenario}`,async t=>{
 t.mock.method(Date,'now',()=>NOW);
 const db=database(),metrics=[];let queries=0,brokerReads=0,brokerWrites=0,postAt=null,approvedRequest=false;
 const token='synthetic-research-'+ 'r'.repeat(40),session='s'.repeat(43),accountId='synthetic-mcp-budget-account';
 const env={DB:db,APP_ORIGIN:ORIGIN,RESEARCH_TOKEN_HASH:hash(token),ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'synthetic-key',
  ALPACA_READ_SECRET:'synthetic-secret',ALPACA_EXPECTED_ACCOUNT_ID:accountId,LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:stamp(-86400000)};
 const account={id:accountId,status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',non_marginable_buying_power:'10000',short_market_value:'0',multiplier:'1',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false};
 const side=scenario.startsWith('sell')?'sell':'buy',positions=side==='sell'?[{symbol:'AAPL',qty:'1',qty_available:'1',market_value:'100'}]:[];
 const config={max_margin_multiplier:'1',no_shorting:true,fractional_trading:true,suspend_trade:false,closing_transactions_only:false};
 const orders=new Map(),unexpected=[];
 t.mock.method(globalThis,'fetch',async(input,options={})=>{
  const url=new URL(input),method=options.method??'GET';
  // The real fixed-origin adapter is exercised. No request can fall through
  // this interceptor, and only the measured explicit owner approval may POST.
  if(!['https://api.alpaca.markets','https://data.alpaca.markets'].includes(url.origin)){unexpected.push(url.origin);throw Error('Unexpected network destination');}
  assert.equal(options.redirect,'manual');assert.equal(options.headers['APCA-API-KEY-ID'],env.ALPACA_READ_KEY);
  if(method==='POST'){
   brokerWrites++;postAt=queries+brokerReads+brokerWrites;assert.equal(approvedRequest,true);assert.equal(url.pathname,'/v2/orders');
   const input=JSON.parse(options.body);assert.equal(input.type,'limit');assert.equal(input.side,side);assert.equal(input.qty,'1');
   if(scenario.endsWith('refused'))return Response.json({code:40010001,message:'Synthetic broker refusal'}, {status:422});
   const order={...input,id:'synthetic-reviewed-order',status:'new',filled_qty:'0',filled_avg_price:null,asset_class:'us_equity',order_class:'simple'};
   orders.set(input.client_order_id,order);if(scenario.endsWith('unknown'))throw Error('Synthetic lost response');return Response.json(order);
  }
  assert.equal(method,'GET');brokerReads++;
  if(url.pathname==='/v2/account')return Response.json(account);
  if(url.pathname==='/v2/account/configurations')return Response.json(config);
  if(url.pathname==='/v2/positions')return Response.json(positions);
  if(url.pathname==='/v2/orders')return Response.json([...orders.values()]);
  if(url.pathname==='/v2/orders:by_client_order_id')return orders.has(url.searchParams.get('client_order_id'))?Response.json(orders.get(url.searchParams.get('client_order_id'))):Response.json({}, {status:404});
  if(url.pathname==='/v2/clock')return Response.json({timestamp:stamp(0),is_open:true,next_open:'2026-11-18T14:30:00.000Z',next_close:'2026-11-17T21:00:00.000Z'});
  if(url.pathname==='/v2/calendar')return Response.json([{date:url.searchParams.get('start'),open:'09:30',close:'16:00'}]);
  if(url.pathname.startsWith('/v2/assets/'))return Response.json({symbol:url.pathname.split('/').at(-1),class:'us_equity',exchange:'NASDAQ',status:'active',tradable:true,fractionable:true});
  if(url.pathname==='/v2/stocks/quotes/latest')return Response.json({quotes:Object.fromEntries(url.searchParams.get('symbols').split(',').map(symbol=>[symbol,{bp:99.99,ap:100,t:stamp(approvedRequest&&scenario.endsWith('risk-rejected')?-1800001:0)}]))});
  if(url.pathname==='/v2/stocks/snapshots')return Response.json(Object.fromEntries(url.searchParams.get('symbols').split(',').map(symbol=>[symbol,{dailyBar:{t:stamp(0),o:100,h:101,l:99,c:100,v:1000,vw:100}}])));
  if(url.pathname==='/v2/stocks/bars')return Response.json({bars:Object.fromEntries(url.searchParams.get('symbols').split(',').map(symbol=>[symbol,[]])),next_page_token:null});
  unexpected.push(url.pathname);throw Error('Unexpected broker route');
 });
 try{
  // Existing authorization is a fixture, not a call to activation or a broker write.
  await db.prepare('INSERT INTO live_trading_activation(account_id,policy_version,activated_at) VALUES(?,?,?)').bind(accountId,CASH_ONLY_ACTIVATION_VERSION,stamp(-86400000)).run();
  await db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(NOW).run();
  for(const component of ['reconciliation','protection'])await db.prepare("INSERT INTO health_observations(component,subject,ok,code,last_attempt,last_success,failures) VALUES(?,'',1,'OK',?,?,0)").bind(component,NOW,NOW).run();
  await db.prepare("INSERT INTO passkey_credentials(owner,credential_id,public_key,user_handle,counter,transports,created_at) VALUES('owner','synthetic-credential','synthetic-public-key','synthetic-user',0,'[]',?)").bind(NOW).run();
  await db.prepare("INSERT INTO auth_sessions(token_hash,owner,created_at,expires_at,generation) VALUES(?,'owner',?,?,0)").bind(hash(session),NOW-1000,NOW+3600000).run();
  const prepare=db.prepare.bind(db),batch=db.batch.bind(db),batched=new WeakSet();
  db.prepare=sql=>{const statement=prepare(sql);for(const method of ['first','all','run']){const original=statement[method].bind(statement);statement[method]=async()=>{if(!batched.has(statement))queries++;return original();};}return statement;};
  db.batch=async statements=>{queries++;for(const statement of statements)batched.add(statement);try{return await batch(statements);}finally{for(const statement of statements)batched.delete(statement);}};
  const handle=createHandler({now:()=>NOW});
  async function measured(name,request){
   queries=0;brokerReads=0;brokerWrites=0;postAt=null;
   const response=await handle(request,env),body=await decoded(response),counts={name,d1:queries,brokerReads,brokerWrites,postAt,total:queries+brokerReads+brokerWrites};
   metrics.push(counts);t.diagnostic(JSON.stringify(counts));assert.deepEqual(unexpected,[]);assert.equal(response.status,200,JSON.stringify(body));return body;
  }
  async function tool(name,args){const response=await measured(name,new Request(ORIGIN+'/mcp/research',{method:'POST',headers:{Authorization:'Bearer '+token,Accept:'application/json, text/event-stream','Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}));assert.equal(response.result?.isError,false,JSON.stringify(response));return response.result.structuredContent;}
  const policy=await tool('get_research_policy',{scheduledHour:12});
  const started=await tool('start_research_run',{runKey:policy.runKey,scheduledHour:12,attemptKey:'budget-fixture'});
  const lease={runKey:policy.runKey,runToken:started.receipt.runToken},source={title:'Synthetic source',url:'https://www.sec.gov/'};
  const report=await tool('create_research_draft',{...lease,title:'Synthetic public research',report:'Synthetic public fixture. No account data or real transaction.',asOf:stamp(0),sources:[source],coverage:{windowStart:started.receipt.coverageWindowStart,windowEnd:stamp(0),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:source.url,accessedAt:stamp(0)}]}});
  const portfolio=await tool('get_trade_context',{...lease,symbols:[]});
  assert.ok(portfolio.portfolioReview?.id);assert.equal(portfolio.portfolioReview.canExecute,false);
  // get_pair_signals is charged as a context call, so a run that uses it has one left for a compact (1-3 symbol)
  // refresh, not a five-symbol one. Both shapes are measured; the pair run adds its subrequests to the same budget.
  const withPairs=scenario.endsWith('accepted'),symbols=withPairs?['AAPL','MSFT','NVDA']:['AAPL','MSFT','NVDA','AMD','SPY'];
  if(withPairs){
   assert.ok(portfolio.pairs&&portfolio.pairs.open.length===0&&portfolio.pairs.sleeve.cap===3000);
   const signals=await tool('get_pair_signals',{...lease,onlySignals:true});
   assert.equal(signals.sleeve.cap,3000);assert.ok(Array.isArray(signals.pairs));
  }
  const context=await tool('get_trade_context',{...lease,symbols});
  assert.equal(context.canExecute,false);assert.equal(context.trading.enabled,true);assert.equal(context.quotes.length,symbols.length);
  const proposal=await tool('create_trade_proposal',{...lease,requestKey:'budget-proposal',contextReceiptId:context.contextReceipt.contextReceiptId,
   payload:{order:{symbol:'AAPL',side,qty:'1',limitPrice:side==='buy'?'100.00':'99.99',timeInForce:'day'},...(side==='buy'?{protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}:{}),rationale:'Synthetic fixture proposal.',risk:'No real trading in this test.',sources:[source]}});
  assert.equal(proposal.created,true);assert.equal(orders.size,0);
  await tool('complete_research_run',{...lease,outcome:'report_created',reportId:report.receipt.id});
  approvedRequest=true;
  const approved=await measured('owner approval',new Request(`${ORIGIN}/api/trade-intents/${proposal.receipt.id}/decision`,{method:'POST',headers:{Origin:ORIGIN,Cookie:'__Host-trade_session='+session,'Content-Type':'application/json'},body:JSON.stringify({decision:'approve',payloadHash:proposal.receipt.payloadHash})}));
  const expected=scenario.endsWith('accepted')?'ACKNOWLEDGED':scenario.endsWith('unknown')?'UNKNOWN':'REJECTED';
  assert.equal(approved.intent.state,expected);assert.equal(orders.size,['ACKNOWLEDGED','UNKNOWN'].includes(expected)?1:0);assert.equal(brokerWrites,scenario.endsWith('risk-rejected')?0:1);
  if(expected==='UNKNOWN'){assert.ok(approved.intent.clientOrderId);assert.equal(approved.intent.remainingQty,1);if(side==='buy')assert.ok(approved.intent.reservedCash>0);}
  // D1 has its own Free-plan 50-query ceiling (one batch is one invocation).
  // External fetch has a separate limit. Combining them is an intentionally
  // stricter project guard, not evidence of an actual platform rejection.
  for(const count of metrics){assert.ok(count.d1<=50,JSON.stringify(count));assert.ok(count.brokerReads+count.brokerWrites<=50,JSON.stringify(count));assert.ok(count.total<=50,JSON.stringify(count));}
 }finally{db.close();}
});
