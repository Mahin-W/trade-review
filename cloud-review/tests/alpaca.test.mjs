import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlpacaClient, AlpacaError } from '../src/alpaca.mjs';

const NOW = '2026-11-16T15:00:00.000Z';
const account = { id: 'account-one', status: 'ACTIVE', cash: '10000', equity: '20000', buying_power: '40000', trading_blocked: false, account_blocked: false, trade_suspended_by_user: false };
const order = { id: 'broker-order-one', client_order_id: 'review-stable-one', symbol: 'AAPL', side: 'buy', qty: '2', filled_qty: '0', limit_price: '100.00', type: 'limit', time_in_force: 'day', extended_hours: false, status: 'new' };
const body = { client_order_id: order.client_order_id, symbol: 'AAPL', side: 'buy', qty: '2', limit_price: '100.00', type: 'limit', time_in_force: 'day', extended_hours: false };
const configuration = { no_shorting: false, max_margin_multiplier: '4', max_options_trading_level: 2, fractional_trading: true, suspend_trade: false };
const cashOnlyConfiguration = { ...configuration, no_shorting: true, max_margin_multiplier: '1', max_options_trading_level: 0 };
const json = (value, status=200) => new Response(JSON.stringify(value), {status, headers:{'content-type':'application/json'}});
const make = (fetchImpl, options={}) => createAlpacaClient({ keyId:'TEST-KEY-PRIVATE', secretKey:'TEST-SECRET-PRIVATE', mode:'paper', expectedAccountId:account.id, fetchImpl, ...options });
const failure = (code, outcome) => error => error instanceof AlpacaError && error.code === code && (!outcome || error.outcome === outcome);

test('calendar is a bounded fixed-origin GET that preserves market holidays and early closes', async()=>{
  const calls=[];
  const rows=[{date:'2026-11-27',open:'09:30',close:'13:00',session_open:'04:00',session_close:'20:00'}];
  const broker=make(async(url,init)=>{calls.push({url,init});return json(rows);},{mode:'live'});
  assert.deepEqual(await broker.getCalendar('2026-08-01','2026-11-28'),rows);
  assert.equal(calls[0].url,'https://api.alpaca.markets/v2/calendar?start=2026-08-01&end=2026-11-28');
  assert.equal(calls[0].init.method,'GET');assert.equal(calls[0].init.redirect,'manual');assert.equal(calls[0].init.body,undefined);
  assert.deepEqual(await make(async()=>json([])).getCalendar('2026-12-25','2026-12-25'),[]);
  for(const [start,end] of [['2026-02-30','2026-03-01'],['2026-01-01','2025-12-31'],['2026-01-01','2027-01-02'],['2026-1-01','2026-01-02'],['2026-01-01?x=1','2026-01-02']])await assert.rejects(broker.getCalendar(start,end),failure('INVALID_REQUEST'));
  assert.equal(calls.length,1);
  for(const value of [[{date:'2026-11-26',open:'09:30',close:'16:00'}],[{...rows[0],open:'24:30'}],[{...rows[0],close:'09:29'}],[rows[0],rows[0]],[{...rows[0],close:'13:60'}]])await assert.rejects(make(async()=>json(value)).getCalendar('2026-11-27','2026-11-27'),failure('INVALID_RESPONSE'));
});

test('mode and credentials are explicit; endpoints cannot be overridden', () => {
  for (const mode of [undefined, '', 'sandbox', true]) assert.throws(()=>make(()=>{}, {mode}), failure('INVALID_CONFIG','NOT_SUBMITTED'));
  for (const secretKey of ['', 'bad\r\nvalue']) assert.throws(()=>make(()=>{}, {secretKey}), failure('INVALID_CONFIG'));
  assert.throws(()=>make(()=>{}, {timeoutMs:0}), failure('INVALID_CONFIG'));
});

test('read operations bind credentials only to fixed origins and prohibit redirects', async () => {
  const calls=[];
  const broker=make(async(url, init)=>{calls.push({url,init});return json(account);},{mode:'live'});
  assert.deepEqual(await broker.getAccount(), account);
  assert.equal(calls[0].url, 'https://api.alpaca.markets/v2/account');
  assert.equal(calls[0].init.redirect,'manual');
  assert.equal(calls[0].init.method,'GET');
  assert.equal(calls[0].init.headers['APCA-API-KEY-ID'],'TEST-KEY-PRIVATE');
  assert.equal(JSON.stringify(broker).includes('TEST-SECRET'),false);
});

test('paper limit submit keeps approved quantity/price/id and has no market fallback', async () => {
  let call;
  const broker=make(async(url,init)=>{call={url,init};return json(order);});
  assert.deepEqual(await broker.submitLimitOrder(body),order);
  assert.equal(call.url,'https://paper-api.alpaca.markets/v2/orders');
  assert.deepEqual(JSON.parse(call.init.body),body);
  assert.equal(call.init.method,'POST');
});

test('camel-case paper wrapper delegates to the same restricted body', async () => {
  let sent;
  const broker=make(async(_url,init)=>{sent=JSON.parse(init.body);return json(order);});
  await broker.submitPaperOrder({clientOrderId:body.client_order_id,symbol:body.symbol,side:body.side,qty:body.qty,limitPrice:body.limit_price});
  assert.deepEqual(sent,body);
});

// A resting order is the same restricted limit body with a longer life. The
// transport must carry the caller's exact time in force and must refuse a
// response that came back with a different one, or a reviewed same-session
// order could silently become an order that outlives its session.
test('a resting submit carries gtc through unchanged and refuses a mismatched echo', async () => {
  const resting={...body,time_in_force:'gtc'},echoed={...order,time_in_force:'gtc'};
  let call;
  const broker=make(async(url,init)=>{call={url,init};return json(echoed);});
  assert.deepEqual(await broker.submitLimitOrder(resting),echoed);
  assert.deepEqual(JSON.parse(call.init.body),resting);
  await assert.rejects(make(async()=>json(order)).submitLimitOrder(resting),failure('INVALID_RESPONSE'));
  await assert.rejects(make(async()=>json(echoed)).submitLimitOrder(body),failure('INVALID_RESPONSE'));
});

test('live submit is blocked before any request', async () => {
  let calls=0;
  const broker=make(async()=>{calls++;return json(order);},{mode:'live'});
  await assert.rejects(broker.submitLimitOrder(body),failure('LIVE_EXECUTION_DISABLED','NOT_SUBMITTED'));
  await assert.rejects(broker.submitPaperOrder({clientOrderId:'one',symbol:'AAPL',side:'buy',qty:1,limitPrice:'100'}),failure('LIVE_EXECUTION_DISABLED'));
  assert.equal(calls,0);
});

test('rejects excess-precision/negative/unsafe quantity, invalid prices, side, extra fields and execution modes', async () => {
  let calls=0;
  const broker=make(async()=>{calls++;return json(order);});
  for (const change of [{qty:'1.1234567891'},{qty:'0.0000000001'},{qty:'1000000.000000001'},{qty:0},{qty:'02'},{qty:'-1'},{qty:'1e3'},{qty:Number.MAX_SAFE_INTEGER},{limit_price:'NaN'},{limit_price:'0'},{limit_price:'100.001'},{limit_price:'0.00001'},{side:'short'},{symbol:'BTC/USD'},{symbol:'../AAPL'},{type:'market'},{time_in_force:'opg'},{time_in_force:'fok'},{time_in_force:'cls'},{time_in_force:''},{time_in_force:'DAY'},{time_in_force:null},{extended_hours:true},{notional:'100'},{client_order_id:''},{client_order_id:null},{client_order_id:undefined},{client_order_id:123},{client_order_id:'x'.repeat(49)}]) {
    await assert.rejects(broker.submitLimitOrder({...body,...change}),failure('INVALID_ORDER','NOT_SUBMITTED'));
  }
  assert.equal(calls,0);
});

test('live submission requires a literal trusted opt-in and an expected account; paper wrapper stays blocked', async () => {
  let calls=0;
  for(const allowLiveSubmission of ['true',1,null,{},[]]) {
    assert.throws(()=>make(async()=>{calls++;return json(order);},{mode:'live',allowLiveSubmission}),failure('INVALID_CONFIG','NOT_SUBMITTED'));
  }
  assert.throws(()=>make(async()=>{calls++;return json(order);},{mode:'live',allowLiveSubmission:true,expectedAccountId:undefined}),failure('INVALID_CONFIG','NOT_SUBMITTED'));
  const broker=make(async(url,init)=>{
    calls++;
    assert.equal(url,'https://api.alpaca.markets/v2/orders');
    assert.equal(init.method,'POST');
    assert.equal(init.redirect,'manual');
    assert.deepEqual(JSON.parse(init.body),body);
    return json({...order,qty:'2.000000000',limit_price:'100.0000'});
  },{mode:'live',allowLiveSubmission:true});
  await broker.submitLimitOrder(body);
  await assert.rejects(broker.submitPaperOrder({clientOrderId:body.client_order_id,symbol:'AAPL',side:'buy',qty:2,limitPrice:'100'}),failure('LIVE_EXECUTION_DISABLED','NOT_SUBMITTED'));
  assert.equal(calls,1);
});

test('fractional DAY limits preserve exactly the approved decimal quantity without truncation or float equality', async () => {
  const calls=[];
  for(const qty of ['0.000000001','0.123456789','1.500000000','1000000']) {
    const input={...body,qty};
    const response={...order,qty:qty.replace(/0+$/,'')||qty};
    // Broker responses may use different trailing zero precision.
    response.qty=qty==='1.500000000'?'1.5':qty;
    const broker=make(async(_url,init)=>{calls.push(JSON.parse(init.body));return json(response);});
    assert.equal((await broker.submitLimitOrder(input)).qty,response.qty);
    assert.equal(calls.at(-1).qty,qty);
  }
  await assert.rejects(make(async()=>json({...order,qty:'0.123456788'})).submitLimitOrder({...body,qty:'0.123456789'}),failure('INVALID_RESPONSE','UNKNOWN'));
  await assert.rejects(make(async()=>json({...order,qty:'2.0000000000000001'})).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
  await assert.rejects(make(async()=>json({...order,limit_price:'100.0000000000000001'})).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
});

test('account configuration GET validates documented fields and stays on the fixed trading origin', async () => {
  let call;
  const broker=make(async(url,init)=>{call={url,init};return json(configuration);},{mode:'live'});
  assert.deepEqual(await broker.getAccountConfiguration(),configuration);
  assert.equal(call.url,'https://api.alpaca.markets/v2/account/configurations');
  assert.equal(call.init.method,'GET');
  for(const change of [{no_shorting:'true'},{max_margin_multiplier:'100'},{max_margin_multiplier:1},{max_options_trading_level:null},{max_options_trading_level:4},{max_options_trading_level:'0'},{max_options_trading_level:false},{max_options_trading_level:-1},{max_options_trading_level:0.5},{fractional_trading:null},{fractional_trading:'true'},{fractional_trading:1}]) {
    await assert.rejects(make(async()=>json({...configuration,...change})).getAccountConfiguration(),failure('INVALID_RESPONSE','READ_FAILED'));
  }
});

test('observed configuration without options field is accepted unchanged and never defaults absent evidence to zero', async () => {
  const observed={max_margin_multiplier:'4',no_shorting:false,fractional_trading:true,suspend_trade:false};
  let calls=0;
  const value=await make(async(_url,init)=>{calls++;assert.equal(init.method,'GET');return json(observed);},{mode:'live'}).getAccountConfiguration();
  assert.deepEqual(value,observed);assert.equal(Object.hasOwn(value,'max_options_trading_level'),false);assert.equal(calls,1);
});

test('present suspension and closing-only flags must be booleans and are never cleared by activation', async () => {
  for(const field of ['suspend_trade','closing_transactions_only']){
    for(const value of [null,'false','true',0,1,{},[]]){
      const calls=[];
      const broker=make(async(_url,init)=>{calls.push(init.method);return json({...configuration,[field]:value});},{mode:'live',allowLiveSubmission:true});
      await assert.rejects(broker.setCashOnlyConfiguration(),failure('INVALID_RESPONSE','READ_FAILED'));
      assert.deepEqual(calls,['GET']);
    }
    for(const value of [true,false]){
      const calls=[];
      const broker=make(async(_url,init)=>{
        calls.push(init.method);
        if(init.method==='GET')return json({...configuration,[field]:value});
        assert.deepEqual(JSON.parse(init.body),{max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0});
        return json({...cashOnlyConfiguration,[field]:value});
      },{mode:'live',allowLiveSubmission:true});
      assert.equal((await broker.setCashOnlyConfiguration())[field],value);
      assert.deepEqual(calls,['GET','PATCH']);
    }
  }
});

test('human activation adapter permits only one fixed cash-only configuration PATCH', async () => {
  const calls=[];
  const transport=async(url,init)=>{calls.push({url,init});return json(init.method==='GET'?configuration:cashOnlyConfiguration);};
  await assert.rejects(make(transport,{mode:'live'}).setCashOnlyConfiguration(),failure('LIVE_EXECUTION_DISABLED','NOT_SUBMITTED'));
  const broker=make(transport,{mode:'live',allowLiveSubmission:true});
  for(const input of [{max_margin_multiplier:'4'}, {}, null, undefined]) {
    await assert.rejects(broker.setCashOnlyConfiguration(input),failure('INVALID_REQUEST','NOT_SUBMITTED'));
  }
  assert.equal(calls.length,0);
  assert.deepEqual(await broker.setCashOnlyConfiguration(),cashOnlyConfiguration);
  assert.equal(calls.length,2);
  assert.ok(calls.every(call=>call.url==='https://api.alpaca.markets/v2/account/configurations'&&call.init.redirect==='manual'));
  assert.deepEqual(calls.map(call=>call.init.method),['GET','PATCH']);
  assert.deepEqual(JSON.parse(calls[1].init.body),{max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0});
  await assert.rejects(make(async()=>json(configuration),{mode:'live',allowLiveSubmission:true}).setCashOnlyConfiguration(),failure('INVALID_RESPONSE','UNKNOWN'));
});

test('fixed cash-only PATCH can acknowledge margin and no-short settings without returning options evidence', async () => {
  const observed={max_margin_multiplier:'1',no_shorting:true,fractional_trading:true,suspend_trade:false};
  let calls=0;
  const response=await make(async(_url,init)=>{
    calls++;if(init.method==='GET')return json(configuration);
    assert.equal(init.method,'PATCH');
    assert.deepEqual(JSON.parse(init.body),{max_margin_multiplier:'1',no_shorting:true,max_options_trading_level:0});
    return json(observed);
  },{mode:'live',allowLiveSubmission:true}).setCashOnlyConfiguration();
  assert.deepEqual(response,observed);assert.equal(Object.hasOwn(response,'max_options_trading_level'),false);assert.equal(calls,2);
  for(const change of [{max_margin_multiplier:'4'},{no_shorting:false},{max_options_trading_level:1},{max_options_trading_level:2},{max_options_trading_level:3},{max_options_trading_level:null},{max_options_trading_level:'0'},{max_options_trading_level:false},{max_options_trading_level:-1},{max_options_trading_level:0.5}]){
    await assert.rejects(make(async(_url,init)=>json(init.method==='GET'?configuration:{...observed,...change}),{mode:'live',allowLiveSubmission:true}).setCashOnlyConfiguration(),failure('INVALID_RESPONSE','UNKNOWN'));
  }
});

test('disabled options accounts avoid the observed 422 without retrying or allowing caller-supplied settings', async () => {
  for(const optional of [{},{max_options_trading_level:0}]){
    const observed={max_margin_multiplier:'4',no_shorting:false,fractional_trading:false,...optional},calls=[];
    const response=await make(async(_url,init)=>{
      calls.push(init.method);
      if(init.method==='GET')return json(observed);
      const sent=JSON.parse(init.body);
      // Faithfully reproduce the account-specific rejection observed live.
      if(Object.hasOwn(sent,'max_options_trading_level'))return json({code:40010001,message:'max_options_trading_level cannot be set for accounts with option trading disabled'},422);
      assert.deepEqual(sent,{max_margin_multiplier:'1',no_shorting:true});
      return json({...observed,...sent});
    },{mode:'live',allowLiveSubmission:true}).setCashOnlyConfiguration();
    assert.equal(response.max_margin_multiplier,'1');assert.equal(response.no_shorting,true);
    assert.equal(response.fractional_trading,false);
    assert.deepEqual(calls,['GET','PATCH']);
    assert.equal(Object.hasOwn(response,'max_options_trading_level'),Object.hasOwn(optional,'max_options_trading_level'));
  }
});

test('malformed fresh settings stop activation before any PATCH', async () => {
  for(const change of [{no_shorting:undefined},{max_margin_multiplier:1},{max_options_trading_level:null},{max_options_trading_level:'0'},{max_options_trading_level:4},{fractional_trading:'false'}]){
    const calls=[];
    await assert.rejects(make(async(_url,init)=>{calls.push(init.method);return json({...configuration,...change});},{mode:'live',allowLiveSubmission:true}).setCashOnlyConfiguration(),failure('INVALID_RESPONSE','READ_FAILED'));
    assert.deepEqual(calls,['GET']);
  }
});

test('opted-in live writes remain unknown after timeout with exactly one write and no retries', async () => {
  for(const action of ['submitLimitOrder','setCashOnlyConfiguration']) {
    const calls=[];
    const broker=make(async(_url,init)=>{calls.push(init.method);return init.method==='GET'?json(configuration):new Promise(()=>{});},{mode:'live',allowLiveSubmission:true,timeoutMs:20});
    await assert.rejects(action==='submitLimitOrder'?broker[action](body):broker[action](),failure('TIMEOUT','UNKNOWN'));
    assert.deepEqual(calls,action==='submitLimitOrder'?['POST']:['GET','PATCH']);
  }
});

test('lookup missing client ID is null; returned ID must match', async () => {
  const calls=[];
  const broker=make(async(url)=>{calls.push(url);return json({message:'not found'},404);});
  assert.equal(await broker.getOrderByClientId('review-stable-one'),null);
  assert.equal(calls[0],'https://paper-api.alpaca.markets/v2/orders:by_client_order_id?client_order_id=review-stable-one');
  await assert.rejects(make(async()=>json({...order,client_order_id:'different'})).getOrderByClientId(order.client_order_id),failure('INVALID_RESPONSE','READ_FAILED'));
});

test('partial fills remain partial, without claiming completion or changing sizes', async () => {
  const partial={...order,status:'partially_filled',filled_qty:'1'};
  assert.deepEqual(await make(async()=>json(partial)).submitLimitOrder(body),partial);
  await assert.rejects(make(async()=>json({...order,filled_qty:'3'})).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
  await assert.rejects(make(async()=>json({...order,qty:'1'})).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
});

test('broker fill evidence must retain exact decimal-string precision on submission and lookup', async () => {
  for(const filled_qty of [undefined,null,0,1,0.123456789,'0.0000000001','1.0000000001','-0','-1','1e0','01','NaN']){
    const response={...order,filled_qty};
    await assert.rejects(make(async()=>json(response)).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
    await assert.rejects(make(async()=>json(response)).getOrderByClientId(order.client_order_id),failure('INVALID_RESPONSE','READ_FAILED'));
    await assert.rejects(make(async()=>json([response])).getOrders(),failure('INVALID_RESPONSE','READ_FAILED'));
  }
  for(const filled_qty of ['0','0.000000001','1.000000000','2']){
    const response={...order,filled_qty};
    assert.equal((await make(async()=>json(response)).getOrderByClientId(order.client_order_id)).filled_qty,filled_qty);
  }
});

test('HTTP failures are sanitized, bounded and never automatically retried', async () => {
  for (const [status,outcome,retryable] of [[400,'REJECTED',false],[401,'REJECTED',false],[403,'REJECTED',false],[422,'REJECTED',false],[429,'REJECTED',true],[408,'UNKNOWN',true],[409,'UNKNOWN',false],[500,'UNKNOWN',true],[503,'UNKNOWN',true]]) {
    let calls=0;
    const broker=make(async()=>{calls++;return json({message:'TEST-SECRET-PRIVATE TEST-KEY-PRIVATE account details'},status);});
    await assert.rejects(broker.submitLimitOrder(body),error=>{
      assert.equal(error.outcome,outcome);assert.equal(error.status,status);assert.equal(error.retryable,retryable);
      assert.equal(`${error.stack} ${JSON.stringify(error)}`.includes('TEST-SECRET'),false);
      assert.equal(`${error.stack} ${JSON.stringify(error)}`.includes('account details'),false);
      return true;
    });
    assert.equal(calls,1);
  }
});

test('duplicate client IDs require reconciliation instead of releasing reservation', async () => {
  await assert.rejects(make(async()=>json({message:'client_order_id must be unique'},422)).submitLimitOrder(body),failure('BROKER_REJECTED','UNKNOWN'));
});

test('redirects never follow or forward credentials and writes become unknown', async () => {
  let calls=0;
  const broker=make(async()=>{calls++;return new Response(null,{status:302,headers:{location:'https://evil.example/steal'}});});
  await assert.rejects(broker.submitLimitOrder(body),failure('REDIRECT_BLOCKED','UNKNOWN'));
  await assert.rejects(broker.getAccount(),failure('REDIRECT_BLOCKED','READ_FAILED'));
  assert.equal(calls,2);
});

test('transport failure and malformed success leave a submission unknown', async () => {
  await assert.rejects(make(async()=>{throw new Error('TEST-SECRET-PRIVATE');}).submitLimitOrder(body),failure('TRANSPORT_ERROR','UNKNOWN'));
  await assert.rejects(make(async()=>new Response('not json')).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
  await assert.rejects(make(async()=>json({})).submitLimitOrder(body),failure('INVALID_RESPONSE','UNKNOWN'));
});

test('timeout bounds fetch even when injected transport ignores abort', async () => {
  let signal;
  const start=Date.now();
  const broker=make(async(_url,init)=>{signal=init.signal;return new Promise(()=>{});},{timeoutMs:20});
  await assert.rejects(broker.submitLimitOrder(body),failure('TIMEOUT','UNKNOWN'));
  assert.equal(signal.aborted,true);assert.ok(Date.now()-start<1000);
});

test('timeout covers a response body that never completes', async () => {
  const broker=make(async()=>new Response(new ReadableStream({start(){}})),{timeoutMs:20});
  await assert.rejects(broker.getAccount(),failure('TIMEOUT','READ_FAILED'));
});

test('oversized body is rejected without returning its data', async () => {
  const broker=make(async()=>new Response('x'.repeat(2_000_001)));
  await assert.rejects(broker.getAccount(),failure('INVALID_RESPONSE','READ_FAILED'));
});

test('account scope mismatch and malformed critical financial data fail closed', async () => {
  await assert.rejects(make(async()=>json({...account,id:'different-account'})).getAccount(),failure('ACCOUNT_MISMATCH','READ_FAILED'));
  for(const changes of [{cash:'NaN'},{equity:null},{trading_blocked:'false'},{account_blocked:undefined}]) {
    await assert.rejects(make(async()=>json({...account,...changes})).getAccount(),failure('INVALID_RESPONSE','READ_FAILED'));
  }
});

test('reads current account, clock, positions, asset, orders and IEX quote into snapshot', async () => {
  const paths=[];
  const quote={bp:99.9,ap:100,t:NOW};
  const clock={is_open:true,timestamp:NOW,next_open:'2026-11-17T14:30:00Z',next_close:'2026-11-16T21:00:00Z'};
  const positions=[{symbol:'AAPL',qty:'3',market_value:'300'}];
  const asset={id:'asset-one',symbol:'AAPL',class:'us_equity',status:'active',tradable:true};
  const broker=make(async(url)=>{
    paths.push(url);const u=new URL(url);
    if(u.pathname==='/v2/account')return json(account);
    if(u.pathname==='/v2/clock')return json(clock);
    if(u.pathname==='/v2/positions')return json(positions);
    if(u.pathname==='/v2/orders')return json([order]);
    if(u.pathname==='/v2/assets/AAPL')return json(asset);
    if(u.pathname==='/v2/stocks/quotes/latest'){assert.equal(u.searchParams.get('feed'),'iex');return json({quotes:{AAPL:quote}});}
    throw new Error('unexpected path');
  },{now:()=>Date.parse(NOW)});
  const result=await broker.snapshot('AAPL');
  assert.equal(result.mode,'paper');assert.equal(result.capturedAt,NOW);
  assert.deepEqual(result.account,account);assert.deepEqual(result.positions,positions);
  assert.equal(result.asset.asset_class,'us_equity');assert.deepEqual(result.quote,quote);assert.equal(paths.length,6);
});

test('open-orders cap cannot silently hide reservations', async () => {
  const broker=make(async()=>json(Array.from({length:500},(_,i)=>({...order,id:`order-${i}`,client_order_id:`client-${i}`}))));
  await assert.rejects(broker.getOrders(),failure('INCOMPLETE_ORDERS','READ_FAILED'));
});

test('recent orders has explicit validated after/status, and no arbitrary endpoint parameter', async () => {
  let url;
  await make(async(u)=>{url=u;return json([]);}).getOrders({status:'all',after:NOW,limit:100});
  assert.equal(new URL(url).searchParams.get('after'),NOW);
  assert.equal(new URL(url).searchParams.get('status'),'all');
  for(const input of [{status:'bogus'},{after:'yesterday'},{limit:501}]) await assert.rejects(make(async()=>json([])).getOrders(input),failure('INVALID_REQUEST'));
});

test('quote omissions, bad timestamps, mismatched assets and malformed collections fail closed', async () => {
  await assert.rejects(make(async()=>json({quotes:{}})).getLatestQuotes(['AAPL']),failure('INVALID_RESPONSE'));
  await assert.rejects(make(async()=>json({quotes:{AAPL:{bp:1,ap:2,t:'yesterday'}}})).getLatestQuotes(['AAPL']),failure('INVALID_RESPONSE'));
  await assert.rejects(make(async()=>json({symbol:'MSFT',status:'active',tradable:true,class:'us_equity'})).getAsset('AAPL'),failure('INVALID_RESPONSE'));
  await assert.rejects(make(async()=>json({positions:[]})).getPositions(),failure('INVALID_RESPONSE'));
  await assert.rejects(make(async()=>json([{symbol:'AAPL',qty:'NaN',market_value:'10'}])).getPositions(),failure('INVALID_RESPONSE'));
});
test('explicit cancel transport uses one fixed-ID DELETE and recognizes only 204 acceptance',async()=>{
 const calls=[],client=make(async(url,init)=>{calls.push({url,init});return new Response(null,{status:204});},{mode:'live',allowLiveSubmission:true});
 assert.deepEqual(await client.cancelOrder('reviewed-order-id'),{accepted:true});
 assert.equal(calls.length,1);assert.equal(calls[0].url,'https://api.alpaca.markets/v2/orders/reviewed-order-id');assert.equal(calls[0].init.method,'DELETE');assert.equal(calls[0].init.body,undefined);
 await assert.rejects(make(()=>assert.fail('Read-only client wrote'),{mode:'live'}).cancelOrder('reviewed-order-id'),failure('LIVE_EXECUTION_DISABLED','NOT_SUBMITTED'));
 await assert.rejects(client.cancelOrder('../all'));assert.equal(calls.length,1);
});

test('reviewed protective transport preserves an exact whole-share GTC stop and never enables fractional or bracket variants',async()=>{
 const calls=[],input={client_order_id:'trp-reviewed',symbol:'AAPL',side:'sell',qty:'2',stop_price:'95.00',type:'stop',time_in_force:'gtc',extended_hours:false};
 const broker=make(async(url,init)=>{calls.push({url,init});return json({...input,id:'stop-1',filled_qty:'0',limit_price:null,status:'new',order_class:'simple',asset_class:'us_equity'});},{mode:'live',allowLiveSubmission:true});
 assert.equal(typeof broker.submitProtectiveStop,'function');
 assert.equal((await broker.submitProtectiveStop(input)).stop_price,'95.00');
 assert.deepEqual(JSON.parse(calls[0].init.body),input);assert.equal(calls[0].url,'https://api.alpaca.markets/v2/orders');
 for(const change of [{qty:'0.4'},{side:'short'},{side:'cover'},{time_in_force:'day'},{extended_hours:true},{type:'stop_limit'},{stop_price:'95.001'},{limit_price:'94.00'},{order_class:'oto'}])await assert.rejects(broker.submitProtectiveStop({...input,...change}),failure('INVALID_ORDER','NOT_SUBMITTED'));
 assert.equal(calls.length,1);
 await assert.rejects(make(()=>assert.fail('no request'),{mode:'live'}).submitProtectiveStop(input),failure('LIVE_EXECUTION_DISABLED','NOT_SUBMITTED'));
 const changed=make(async()=>json({...input,id:'stop-2',filled_qty:'0',status:'new',stop_price:'94.00'}),{mode:'live',allowLiveSubmission:true});
 await assert.rejects(changed.submitProtectiveStop(input),failure('INVALID_RESPONSE','UNKNOWN'));
});
// A short's stop is the same order with side buy: it closes the short if the
// price rises through it. It must go out as a buy, and a broker reply naming
// the other side is an order nobody reviewed.
test('a short\'s protective buy-stop is sent as a buy and a reply on the wrong side is refused',async()=>{
 const calls=[],input={client_order_id:'trp-short',symbol:'AAPL',side:'buy',qty:'2',stop_price:'105.00',type:'stop',time_in_force:'gtc',extended_hours:false};
 const broker=make(async(url,init)=>{calls.push({url,init});return json({...input,id:'stop-b',filled_qty:'0',limit_price:null,status:'new',order_class:'simple',asset_class:'us_equity'});},{mode:'live',allowLiveSubmission:true});
 assert.equal((await broker.submitProtectiveStop(input)).side,'buy');
 assert.equal(JSON.parse(calls[0].init.body).side,'buy');
 const flipped=make(async()=>json({...input,side:'sell',id:'stop-c',filled_qty:'0',limit_price:null,status:'new',order_class:'simple',asset_class:'us_equity'}),{mode:'live',allowLiveSubmission:true});
 await assert.rejects(flipped.submitProtectiveStop(input),failure('INVALID_RESPONSE','UNKNOWN'));
});
// The shorting writer has one fixed body and verifies the broker took it.
test('the shorting configuration writer sends one fixed body and verifies the result',async()=>{
 const calls=[];let config={no_shorting:true,max_margin_multiplier:'1',max_options_trading_level:0};
 const broker=make(async(url,init)=>{calls.push({url,method:init?.method??'GET',body:init?.body?JSON.parse(init.body):null});if(init?.method==='PATCH')config={...config,...JSON.parse(init.body)};return json(config);},{mode:'live',allowLiveSubmission:true});
 await assert.rejects(broker.setShortingConfiguration({max_margin_multiplier:'4'}),failure('INVALID_REQUEST'));
 const result=await broker.setShortingConfiguration();
 assert.equal(result.no_shorting,false);assert.equal(result.max_margin_multiplier,'2');
 assert.deepEqual(calls.filter(c=>c.method==='PATCH').map(c=>c.body),[{max_margin_multiplier:'2',no_shorting:false}]);
 await assert.rejects(make(()=>assert.fail('no request'),{mode:'live'}).setShortingConfiguration(),failure('LIVE_EXECUTION_DISABLED','NOT_SUBMITTED'));
 const ignored=make(async(url,init)=>json({no_shorting:true,max_margin_multiplier:'1'}),{mode:'live',allowLiveSubmission:true});
 await assert.rejects(ignored.setShortingConfiguration(),failure('INVALID_RESPONSE','UNKNOWN'));
});

test('immediate-or-cancel passes through the live submit unchanged (pair leg 1); other modes stay refused',async()=>{
  let sent=null;
  const broker=make(async(url,init)=>{sent=JSON.parse(init.body);return json({...order,time_in_force:'ioc'});});
  await broker.submitLimitOrder({...body,time_in_force:'ioc'});
  assert.equal(sent.time_in_force,'ioc');assert.equal(sent.type,'limit');assert.equal(sent.extended_hours,false);
  await assert.rejects(broker.submitLimitOrder({...body,time_in_force:'fok'}),failure('INVALID_ORDER','NOT_SUBMITTED'));
});
