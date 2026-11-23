import test from 'node:test';
import assert from 'node:assert/strict';
import {createAlpacaClient} from '../src/alpaca.mjs';
import * as market from '../src/market-data.mjs';
const AT=Date.parse('2026-11-18T01:00:00Z'),iso=n=>new Date(n).toISOString();
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'private-fixture-key',ALPACA_READ_SECRET:'private-fixture-secret'};
const json=(body,status=200)=>new Response(JSON.stringify(body),{status});
const row={activity_type:'DIV',id:'20261101000000000::abc-123',date:'2026-11-01',net_amount:'1.023456789',symbol:'AAPL',qty:'0.1',per_share_amount:'0.51'};
const client=fetchImpl=>createAlpacaClient({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:'live',fetchImpl});

test('DIV reader binds one fixed GET, explicit range and bounded cursor without allowing arbitrary activity types',async()=>{
 const calls=[],broker=client(async(url,init)=>{calls.push({url:new URL(url),init});return json([row]);});
 assert.equal(typeof broker.getDividendActivities,'function');
 const range={after:iso(AT-365*86400000),until:iso(AT),pageToken:row.id};
 assert.deepEqual(await broker.getDividendActivities(range),[row]);
 const {url,init}=calls[0];assert.equal(url.origin,'https://api.alpaca.markets');assert.equal(url.pathname,'/v2/account/activities/DIV');assert.equal(url.searchParams.get('page_size'),'100');assert.equal(url.searchParams.get('direction'),'desc');assert.equal(url.searchParams.get('after'),range.after);assert.equal(url.searchParams.get('until'),range.until);assert.equal(url.searchParams.get('page_token'),row.id);assert.equal(init.method,'GET');assert.equal(init.body,undefined);assert.equal(init.redirect,'manual');
 for(const change of [{after:'bad'},{until:range.after},{after:iso(AT-367*86400000)},{pageToken:'https://evil.example/'},{activityType:'FILL'}])await assert.rejects(broker.getDividendActivities({...range,...change}));
 assert.equal(calls.length,1);
});

test('DIV reader rejects wrong types, malformed amounts, duplicated records and redirects',async()=>{
 const range={after:iso(AT-365*86400000),until:iso(AT)};
 for(const rows of [[{...row,activity_type:'FILL'}],[{...row,net_amount:1.02}],[{...row,date:'2026-02-30'}],[row,row],Array(101).fill(row)]){
  const broker=client(async()=>json(rows));assert.equal(typeof broker.getDividendActivities,'function');await assert.rejects(broker.getDividendActivities(range),e=>e.code==='INVALID_RESPONSE');
 }
 let calls=0;await assert.rejects(client(async()=>{calls++;return new Response(null,{status:302,headers:{location:'https://evil.example'}});}).getDividendActivities(range),e=>e.code==='REDIRECT_BLOCKED');assert.equal(calls,1);
});

test('news-only reader makes one bounded delayed GET and returns only relevant sanitized headlines',async()=>{
 assert.equal(typeof market.readMarketNews,'function');const calls=[];
 const article={headline:'Public headline',source:'Provider',url:'https://news.example.com/article',created_at:iso(AT-3600000),updated_at:iso(AT-3600000),symbols:['AAPL','MSFT'],content:'must not return'};
 const result=await market.readMarketNews(env,{symbol:'AAPL'},{now:()=>AT,fetchImpl:async(url,init)=>{calls.push({url:new URL(url),init});return json({news:[article,{...article,symbols:['OTHER']}],next_page_token:null});}});
 assert.equal(calls.length,1);assert.equal(calls[0].url.pathname,'/v1beta1/news');assert.equal(calls[0].url.origin,'https://data.alpaca.markets');assert.equal(calls[0].url.searchParams.get('symbols'),'AAPL');assert.equal(calls[0].url.searchParams.get('end'),iso(AT-900000));assert.equal(calls[0].init.method,'GET');assert.equal(calls[0].init.redirect,'manual');assert.equal(result.articles.length,1);assert.deepEqual(result.articles[0].symbols,['AAPL']);assert.equal(result.possibleDelayMinutes,15);assert.doesNotMatch(JSON.stringify(result),/private-fixture|must not return|MSFT/);
});

test('news-only reader reports denied, malformed and delayed-out-of-window data without raw errors',async()=>{
 assert.equal(typeof market.readMarketNews,'function');
 for(const [response,reason] of [[json({message:'private-fixture-secret'},403),'ACCESS_DENIED'],[json({news:[],next_page_token:null}),'NO_NEWS'],[json({news:[{headline:'Too new',source:'Provider',url:'https://news.example.com',created_at:iso(AT),updated_at:iso(AT),symbols:['AAPL']}],next_page_token:null}),'INVALID_RESPONSE']]){
  const result=await market.readMarketNews(env,{symbol:'AAPL'},{now:()=>AT,fetchImpl:async()=>response});assert.equal(result.reason,reason);assert.doesNotMatch(JSON.stringify(result),/private-fixture/);
 }
 await assert.rejects(market.readMarketNews(env,{symbol:'AAPL&secret=1'},{now:()=>AT,fetchImpl:async()=>assert.fail('invalid symbol performed IO')}),e=>e.status===400);
});
