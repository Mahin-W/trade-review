// Isolated real passkey -> D1 -> live adapter flow. Every outbound request is
// intercepted; keys, account and order are synthetic. Never run against hosting.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {authenticator,origin,setupToken,hash} from '../tests/passkey-fixture.mjs';
const now=Date.parse('2026-11-16T17:00:00Z'),iso=new Date(now).toISOString();
const researchToken='synthetic-live-research-token-no-production-access';
const source=`import {createHandler} from './src/worker.mjs'; import {createLiveTradingService} from './src/live-trading.mjs'; const handler=createHandler({now:()=>${now}}); export default {fetch(request,env){if(new URL(request.url).pathname==='/__isolated/protection')return createLiveTradingService(env,{now:()=>${now}}).maintainProtection().then(value=>Response.json(value));return handler(request,env);}};`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),sourcefile:'isolated-live-clock-fixture.mjs'},bundle:true,write:false,format:'esm',platform:'browser'});
// Match the observed live configuration shape, including the absent options
// field. Account restriction flags remain broker-owned across activation.
let configuration={max_margin_multiplier:'4',no_shorting:false,fractional_trading:true,suspend_trade:false,closing_transactions_only:false},patches=0,posts=0,missing=true,order=null,rejectConfiguration=true,patchAttempts=0;
const protectiveOrders=[];
const account={id:'synthetic-live-account',created_at:'2026-01-01T15:00:00Z',status:'ACTIVE',currency:'USD',cash:'1000',equity:'10000',non_marginable_buying_power:'1000',short_market_value:'0',multiplier:'4',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false};
const outbound=async request=>{
 const u=new URL(request.url);
 assert.ok(['https://api.alpaca.markets','https://data.alpaca.markets'].includes(u.origin),'unknown destination must stay intercepted');
 if(request.method==='PATCH'){
  assert.equal(u.pathname,'/v2/account/configurations');const body=await request.json();
  assert.deepEqual(body,{max_margin_multiplier:'1',no_shorting:true},'options-disabled accounts reject an options-level field');
  patchAttempts++;if(rejectConfiguration)return Response.json({message:'PRIVATE_BROKER_BODY'},{status:422});
  configuration={...configuration,max_margin_multiplier:body.max_margin_multiplier,no_shorting:body.no_shorting};account.multiplier='1';patches++;return Response.json(configuration);
 }
 if(request.method==='POST'){
  assert.equal(u.pathname,'/v2/orders');const body=await request.json();
  if(body.type==='stop'){
    assert.equal(body.side,'sell');assert.equal(body.qty,'1');assert.equal(body.stop_price,'95.00');assert.equal(body.time_in_force,'gtc');assert.equal(body.extended_hours,false);
    const stop={...body,id:'synthetic-protective-'+(protectiveOrders.length+1),status:'new',asset_class:'us_equity',order_class:'simple',filled_qty:'0',filled_avg_price:null,limit_price:null};protectiveOrders.push(stop);return Response.json(stop);
  }
  posts++;
  assert.equal(body.qty,'2');assert.equal(body.limit_price,'100.00');assert.equal(body.extended_hours,false);assert.equal(body.time_in_force,'day');
  order={...body,id:'synthetic-broker-order',status:'new',asset_class:'us_equity',order_class:'simple',filled_qty:'0',filled_avg_price:null};
  // Simulate a broker accepting the order but its response being lost.
  return new Response(null,{status:503});
 }
 assert.equal(request.method,'GET');
 switch(u.pathname){
  case '/v2/calendar':{
   const rows=[],end=Date.parse(u.searchParams.get('end')+'T12:00:00Z');
   for(let at=Date.parse(u.searchParams.get('start')+'T12:00:00Z');at<=end;at+=86400000){const day=new Date(at);if(day.getUTCDay()!==0&&day.getUTCDay()!==6)rows.push({date:day.toISOString().slice(0,10),open:'09:30',close:'16:00'});}
   return Response.json(rows);
  }
  case '/v2/account':return Response.json(account);
  case '/v2/account/activities':{
   assert.equal(u.searchParams.get('activity_types'),'CSD,CSW,ACATC,ACATS,JNLC,JNLS,FOPT');return Response.json([]);
  }
  case '/v2/account/portfolio/history':{
   assert.equal(u.searchParams.get('intraday_reporting'),'market_hours');assert.equal(u.searchParams.get('pnl_reset'),'no_reset');assert.equal(u.searchParams.get('cashflow_types'),'ALL');
   const timeframe=u.searchParams.get('timeframe'),start=Date.parse(u.searchParams.get('start')),end=Date.parse(u.searchParams.get('end'));
   assert.ok(['1Min','5Min'].includes(timeframe));
   // This fixture runs on Monday at noon with the market open, so the day
   // period starts at FRIDAY's close -- the last completed one. The minute
   // series carries that closing observation; Monday's own 5-minute buckets
   // supply the rest of the period.
   const samples=(timeframe==='5Min'?[['2026-11-16T14:30:00Z',9500],['2026-11-16T14:35:00Z',9600],['2026-11-16T16:55:00Z',9800]]
    :timeframe==='1Min'?[['2026-11-13T20:59:00Z',9500]]:[])
    .filter(([at])=>Date.parse(at)>=start&&Date.parse(at)<=end);
   const timestamp=samples.map(([at])=>Date.parse(at)/1000),equity=samples.map(([,value])=>value);
   return Response.json({timestamp,equity,profit_loss:equity.map(v=>v-9500),profit_loss_pct:equity.map(v=>(v-9500)/9500),base_value:9500,base_value_asof:'2026-11-13',cashflow:{},timeframe});
  }
  case '/v2/account/activities/DIV':return Response.json([{activity_type:'DIV',id:'synthetic-dividend',date:'2026-11-10',net_amount:'0.25',symbol:'AAPL',per_share_amount:'0.25',status:'executed',cusip:'PRIVATE_CUSIP_SENTINEL'}]);
  case '/v2/account/configurations':return Response.json(configuration);
  case '/v2/positions':{const filled=Number(order?.filled_qty??'0');return Response.json(filled?[{symbol:'AAPL',qty:String(filled),qty_available:String(filled-protectiveOrders.reduce((sum,p)=>sum+Number(p.qty),0)),market_value:String(filled*100),asset_class:'us_equity'}]:[]);}
  case '/v2/orders':return Response.json([...(order&&!['filled','canceled','expired','rejected'].includes(order.status)?[order]:[]),...protectiveOrders]);
  case '/v2/clock':return Response.json({is_open:true,timestamp:iso,next_open:'2026-11-17T14:30:00Z',next_close:'2026-11-16T21:00:00Z'});
  case '/v2/assets/AAPL':return Response.json({symbol:'AAPL',class:'us_equity',status:'active',tradable:true,fractionable:true,exchange:'NASDAQ'});
  case '/v2/stocks/quotes/latest':return Response.json({quotes:Object.fromEntries(u.searchParams.get('symbols').split(',').map(symbol=>[symbol,{bp:99.99,ap:100,t:iso}]))});
  case '/v2/stocks/bars':return Response.json({bars:Object.fromEntries(u.searchParams.get('symbols').split(',').map(symbol=>[symbol,[]])),next_page_token:null});
  case '/v1beta1/news':return Response.json({news:[{headline:'Synthetic source headline',source:'Test provider',created_at:'2026-11-16T15:00:00Z',updated_at:'2026-11-16T15:00:00Z',url:'https://example.com/news',symbols:['AAPL'],content:'UNRETURNED_ARTICLE_BODY_SENTINEL'}],next_page_token:null});
  case '/v2/orders:by_client_order_id':{const child=protectiveOrders.find(p=>p.client_order_id===u.searchParams.get('client_order_id'));return child?Response.json(child):missing?Response.json({message:'not found'},{status:404}):Response.json(order);}
  default:throw new Error('Unexpected intercepted endpoint: '+u.pathname);
 }
};
const mf=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,workers:[{name:'isolated-live',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-11-15',d1Databases:['DB'],outboundService:outbound,
 bindings:{APP_ORIGIN:origin,SETUP_TOKEN_HASH:Buffer.from(await hash(setupToken)).toString('hex'),RESEARCH_TOKEN_HASH:Buffer.from(await hash(researchToken)).toString('hex'),ALPACA_READ_KEY:'synthetic-key',ALPACA_READ_SECRET:'synthetic-secret',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:account.id,PORTFOLIO_INITIAL_CAPITAL:'3000.00',LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:'2026-11-16T16:00:00.000Z'}}]}));
try{
 const db=await mf.getD1Database('DB');
 for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort())for(const sql of unstable_splitSqlQuery(readFileSync('migrations/'+file,'utf8')))await db.prepare(sql).run();
 let cookie='';
 const call=async(path,body)=>{
  const response=await mf.dispatchFetch(origin+path,{method:body===undefined?'GET':'POST',headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:response.status,body:await response.json(),cookie:response.headers.get('set-cookie')};
 };
 assert.equal((await call('/api/trading/activate',{})).status,401);assert.equal(patches,0);assert.equal(posts,0);
 const key=await authenticator(),options=await call('/api/auth/register/options',{setupToken});
 const registered=await call('/api/auth/register/verify',{setupToken,challengeId:options.body.challengeId,response:await key.register(options.body.options)});
 assert.equal(registered.status,200);cookie=registered.cookie.split(';')[0];
 assert.equal((await call('/api/trade-intents')).body.trading.enabled,false);
 const rejectedActivation=await call('/api/trading/activate',{});
 assert.equal(rejectedActivation.status,503);assert.deepEqual(rejectedActivation.body.activationDiagnostic,{stage:'CONFIGURATION_WRITE',code:'BROKER_REJECTED',brokerStatus:422});
 assert.ok(!JSON.stringify(rejectedActivation.body).includes('PRIVATE_BROKER_BODY'));assert.equal(patchAttempts,1);assert.equal(posts,0);
 rejectConfiguration=false;
 const activated=await call('/api/trading/activate',{});assert.equal(activated.status,200,JSON.stringify(activated.body));assert.equal(activated.body.trading.enabled,true);assert.equal(patches,1);assert.equal(posts,0);
 assert.equal((await call('/__isolated/protection')).body.healthy,true);assert.equal(protectiveOrders.length,0);
 const payload={order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},rationale:'Isolated test, not a recommendation.',risk:'Synthetic fixture.',sources:[{title:'Test source',url:'https://example.com/'}]};
 const saved=await call('/api/trade-intents',payload);assert.equal(saved.status,201,JSON.stringify(saved.body));assert.equal(posts,0);
 const intent=saved.body.intent,path=`/api/trade-intents/${intent.id}/decision`,approval={decision:'approve',payloadHash:intent.payloadHash};
 const decisions=await Promise.all([call(path,approval),call(path,approval)]);assert.ok(decisions.every(v=>v.status===200),JSON.stringify(decisions));assert.equal(posts,1);
 let list=await call('/api/trade-intents');assert.equal(list.body.intents[0].state,'UNKNOWN');assert.equal(list.body.intents[0].reservedCash,200);assert.equal(posts,1);
 await call(path,approval);assert.equal(posts,1,'uncertain replay must never submit again');
 missing=false;list=await call('/api/trade-intents');assert.equal(list.body.intents[0].state,'ACKNOWLEDGED');
 order={...order,status:'partially_filled',filled_qty:'1',filled_avg_price:'100.00'};
 list=await call('/api/trade-intents');assert.equal(list.body.intents[0].state,'PARTIALLY_FILLED');assert.equal(list.body.intents[0].remainingQty,1);assert.equal(list.body.intents[0].reservedCash,100);
 const protectedPartial=await call('/__isolated/protection');assert.equal(protectedPartial.body.healthy,true,JSON.stringify(protectedPartial.body));assert.equal(protectiveOrders.length,1);
 order={...order,status:'filled',filled_qty:'2'};list=await call('/api/trade-intents');assert.equal(list.body.intents[0].state,'FILLED');assert.equal(list.body.intents[0].reservedCash,0);assert.equal(posts,1);
 let protectedFinal;
 // One bounded unit may reconcile the existing stop before protecting the next
 // confirmed fill range. The durable work cursor prevents lookup starvation.
 for(let unit=0;unit<2;unit++){
  protectedFinal=await call('/__isolated/protection');assert.equal(protectedFinal.status,200);assert.equal(posts,1);assert.ok(protectiveOrders.length<=2);
  if(protectedFinal.body.healthy&&protectiveOrders.length===2)break;
 }
 assert.equal(protectedFinal.body.healthy,true,JSON.stringify(protectedFinal.body));assert.equal(protectiveOrders.length,2);
 assert.deepEqual(protectiveOrders.map(child=>child.qty),['1','1']);assert.equal(new Set(protectiveOrders.map(child=>child.client_order_id)).size,2);
 await call('/__isolated/protection');assert.equal(protectiveOrders.length,2,'maintenance never duplicates a preauthorized stop');
 let machineContextReceiptId,runLease;
 for(const mode of ['legacy','auto']){
  const client=new Client({name:'isolated-live-research-check',version:'1.0.0'},{versionNegotiation:{mode}});
  const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp/research'),{requestInit:{headers:{Authorization:'Bearer '+researchToken}},fetch:(url,options)=>mf.dispatchFetch(url,options)});
  try{
   await client.connect(transport);
   if(mode==='legacy'){
    assert.equal((await client.listTools()).tools.length,5,'research token alone cannot access trades');
    const opted=await call('/api/trading/claude-access',{enabled:true});assert.equal(opted.status,200);assert.equal(opted.body.trading.claudeDraftsEnabled,true);
   }
   assert.equal((await client.listTools()).tools.length,9);
   if(!runLease){
    const policy=(await client.callTool({name:'get_research_policy',arguments:{}})).structuredContent;
    const started=await client.callTool({name:'start_research_run',arguments:{runKey:policy.runKey,attemptKey:'native-trade-fixture'}});assert.equal(started.isError,false,JSON.stringify(started));
    runLease={runKey:policy.runKey,runToken:started.structuredContent.receipt.runToken};
    const report=await client.callTool({name:'create_research_draft',arguments:{...runLease,title:'Synthetic public research',report:'Local fixture only; no market claim.',asOf:iso,sources:payload.sources,
      coverage:{windowStart:started.structuredContent.receipt.coverageWindowStart,windowEnd:iso,searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:payload.sources[0].url,accessedAt:iso}]}}});assert.equal(report.isError,false,JSON.stringify(report));
    const portfolio=await client.callTool({name:'get_trade_context',arguments:{...runLease,symbols:[]}});
    assert.equal(portfolio.isError,false,JSON.stringify(portfolio));
    const snapshot=portfolio.structuredContent.portfolioReview;
    assert.ok(snapshot?.id,'Empty-symbol private context must deliver a durable portfolio snapshot.');
    assert.equal(snapshot.canExecute,false);assert.ok(!JSON.stringify(snapshot).includes(account.id));
    const sourceUrl=new URL(snapshot.source.url);assert.equal(sourceUrl.origin,origin);
    const viewed=await call(sourceUrl.pathname);assert.equal(viewed.status,200,JSON.stringify(viewed.body));assert.equal(viewed.body.id,snapshot.id);
    const noSession=await mf.dispatchFetch(sourceUrl.href);assert.equal(noSession.status,401);
    assert.equal(posts,1,'Portfolio evidence must not submit an order');assert.equal(protectiveOrders.length,2);
   }
   const context=await client.callTool({name:'get_trade_context',arguments:{...runLease,symbols:['AAPL']}});assert.equal(context.isError,false,JSON.stringify(context));assert.equal(context.structuredContent.canExecute,false);assert.ok(!JSON.stringify(context).includes(account.id));
   machineContextReceiptId??=context.structuredContent.contextReceipt.contextReceiptId;
   const draft={...runLease,requestKey:'runtime-proposal-1',contextReceiptId:machineContextReceiptId,payload:{...payload,rationale:'Synthetic machine draft; human approval required.'}};
   const created=await client.callTool({name:'create_trade_proposal',arguments:draft});assert.equal(created.isError,false,JSON.stringify(created));assert.equal(created.structuredContent.created,mode==='legacy');
   const receipt=await client.callTool({name:'get_trade_proposal_receipt',arguments:{requestKey:draft.requestKey}});assert.equal(receipt.structuredContent.receipt.id,created.structuredContent.receipt.id);
   assert.equal(posts,1,'machine draft tools cannot approve or send orders');
  }finally{await client.close();}
 }
 const holdings=await call('/api/broker');assert.equal(holdings.status,200,JSON.stringify(holdings.body));
 assert.equal(holdings.body.positions.length,1);assert.equal(holdings.body.portfolioTotals.scope,'open_positions');
 assert.equal(holdings.body.portfolioTotals.marketValue,'200');assert.equal(holdings.body.portfolioTotals.dayUnrealizedPl,null);
 assert.equal(holdings.body.portfolioTotals.dayUnrealizedPlPercent,null,'Missing provider daily data must not appear as zero return');
 assert.equal(holdings.body.accountSummary.initialCapital,'3000');assert.equal(holdings.body.accountSummary.availableCash,'1000');
 assert.equal(holdings.body.accountSummary.equityChange,'7000');assert.equal(holdings.body.accountSummary.equityChangePercent,233.33333333);
 assert.equal(holdings.body.accountSummary.cashFlowAdjusted,false);
 const performance=await call('/api/portfolio/history?range=1D');assert.equal(performance.status,200,JSON.stringify(performance.body));
 assert.equal(performance.body.canExecute,false);assert.equal(performance.body.range,'1D');assert.equal(performance.body.performance.startEquity,'9500');assert.equal(performance.body.performance.endEquity,'10000');
 // A one-day view runs from the last completed regular close, which is the
 // basis Alpaca's own change_today and unrealized_intraday_pl use. Monday at
 // noon reads back to Friday's close, so the overnight and weekend gap is
 // inside the day's result rather than skipped by starting at today's open.
 assert.equal(performance.body.status,'available');assert.equal(performance.body.reason,null);
 assert.equal(performance.body.window.start,'2026-11-13T21:00:00.000Z');
 assert.equal(performance.body.observed.start,'2026-11-13T21:00:00.000Z');assert.equal(performance.body.observed.baselineSource,'minute_history');
 assert.equal(performance.body.coverage.baseline,'minute');
 assert.equal(performance.body.displaySession.basis,'regular_session');assert.equal(performance.body.displaySession.isOpen,true);
 assert.equal(Number(performance.body.performance.pnl),500);assert.ok(Math.abs(performance.body.performance.returnPercent-500/9500*100)<0.00001);
 assert.equal(performance.body.performance.flowsVerified,true);assert.equal(performance.body.points.at(-1).source,'account_snapshot');
 assert.equal((await mf.dispatchFetch(origin+'/api/portfolio/history?range=1D')).status,401);assert.equal(posts,1,'Portfolio history must not send an order');
 const details=await call('/api/holdings/AAPL/details');assert.equal(details.status,200,JSON.stringify(details.body));
 assert.equal(details.body.symbol,'AAPL');assert.equal(details.body.canExecute,false);
 assert.equal(details.body.dividends.status,'available');assert.equal(details.body.dividends.totalNetAmount,'0.25');
 assert.equal(details.body.news.articles.length,1);assert.equal(details.body.evaluations.status,'available');
 assert.ok(details.body.evaluations.snapshot?.id);assert.equal(details.body.evaluations.proposals.length,1);
 for(const privateText of [account.id,'PRIVATE_CUSIP_SENTINEL','UNRETURNED_ARTICLE_BODY_SENTINEL','synthetic-dividend',researchToken])assert.ok(!JSON.stringify(details.body).includes(privateText));
 assert.equal((await call('/api/holdings/MSFT/details')).status,404);assert.equal(posts,1);assert.equal(protectiveOrders.length,2);
 const priceHistory=await call('/api/holdings/history?range=1D');assert.equal(priceHistory.status,200,JSON.stringify(priceHistory.body));
 assert.equal(priceHistory.body.canExecute,false);assert.equal(priceHistory.body.range,'1D');assert.deepEqual(priceHistory.body.symbols.map(row=>row.symbol),['AAPL']);
 assert.equal(priceHistory.body.symbols[0].points.length,0,'An empty provider response must not invent chart points');assert.equal(priceHistory.body.symbols[0].priceChangePercent,null);
 assert.equal(posts,1);assert.equal(protectiveOrders.length,2);
 await call('/api/auth/logout',{});assert.equal((await call('/api/holdings/AAPL/details')).status,401);assert.equal((await call('/api/holdings/history?range=1D')).status,401);assert.equal((await call(path,approval)).status,401);assert.equal(posts,1);
 console.log('PASS: real passkey + isolated workerd/D1 + intercepted live adapter; activation, exact protected whole-share approval, double tap, lost response/404, partial/final fills and two exact GTC protective children, private portfolio snapshot and owner-only source, owner holding dividends/news/saved evaluations, MCP opt-in/draft/retry identity and logout. No real order sent.');
}finally{await mf.dispose();}
