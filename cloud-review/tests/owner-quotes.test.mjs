import test from 'node:test';
import assert from 'node:assert/strict';
import {readOwnerQuotes,requestedQuoteSymbols} from '../src/owner-quotes.mjs';

const env={ALPACA_READ_KEY:'k',ALPACA_READ_SECRET:'s',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'account'};
const at=Date.parse('2026-12-02T15:30:00.000Z');
const factory=quotes=>()=>({getLatestQuotes:async(symbols,options)=>{
  assert.deepEqual(options,{feed:'iex'},'display reads are IEX only');
  return Object.fromEntries(symbols.map(symbol=>[symbol,quotes[symbol]]));
}});
const good=t=>({bp:'99.90',ap:'100.10',t});

test('only policy symbols are accepted, and never more than a review screen needs',()=>{
  assert.deepEqual(requestedQuoteSymbols('aapl, msft ,AAPL'),['AAPL','MSFT'],'case and duplicates are normalised');
  assert.throws(()=>requestedQuoteSymbols(''),/one and eight/);
  assert.throws(()=>requestedQuoteSymbols('AAPL,MSFT,NVDA,AVGO,AMD,INTC,MU,CSCO,ORCL'),/one and eight/);
  assert.throws(()=>requestedQuoteSymbols('../../v2/account'),/one and eight/);
});

test('a symbol outside the policy is never priced, and cannot blank the other cards',async()=>{
  let asked=null;
  const result=await readOwnerQuotes(env,{symbols:['AAPL','ZZZZ'],owner:'owner'},
    {now:()=>at,clientFactory:()=>({getLatestQuotes:async symbols=>{
      asked=symbols;return {AAPL:good('2026-12-02T15:29:58.000Z')};
    }})});
  assert.deepEqual(asked,['AAPL'],'the provider is never asked for an unlisted ticker');
  assert.equal(result.quotes.AAPL.status,'available','one bad symbol does not blank the rest');
  assert.deepEqual(result.quotes.ZZZZ,{bid:null,ask:null,spread:null,observedAt:null,status:'unavailable'});
});

test('a request with nothing priceable asks the provider for nothing at all',async()=>{
  let called=false;
  const result=await readOwnerQuotes(env,{symbols:['ZZZZ'],owner:'owner'},
    {now:()=>at,clientFactory:()=>({getLatestQuotes:async()=>{called=true;return {};}})});
  assert.equal(called,false,'and spends no provider request doing it');
  assert.equal(result.quotes.ZZZZ.status,'unavailable');
});

test('an observed book is reported with its spread and its observation time',async()=>{
  const result=await readOwnerQuotes(env,{symbols:['AAPL'],owner:'owner'},
    {now:()=>at,clientFactory:factory({AAPL:good('2026-12-02T15:29:58.000Z')})});
  assert.equal(result.schemaVersion,1);
  assert.equal(result.canExecute,false,'this surface can never execute');
  assert.equal(result.feed,'iex');
  assert.deepEqual(result.quotes.AAPL,{bid:'99.9000',ask:'100.1000',spread:'0.2000',
    observedAt:'2026-12-02T15:29:58.000Z',status:'available'});
  assert.match(result.note,/approval-time check re-reads the quote/,'it must not read as the approval check');
});

test('a crossed, zero, undated or future book is reported as no price rather than a bad one',async()=>{
  for(const quote of [{bp:'100.10',ap:'99.90',t:'2026-12-02T15:29:58.000Z'},
    {bp:'0',ap:'100.10',t:'2026-12-02T15:29:58.000Z'},
    {bp:'99.90',ap:'100.10',t:'not-a-time'},
    {bp:'99.90',ap:'100.10',t:'2026-12-02T15:40:00.000Z'}]){
    const result=await readOwnerQuotes(env,{symbols:['AAPL'],owner:'owner'},
      {now:()=>at,clientFactory:factory({AAPL:quote})});
    assert.equal(result.quotes.AAPL.status,'unavailable',JSON.stringify(quote));
    assert.equal(result.quotes.AAPL.bid,null);
    assert.equal(result.quotes.AAPL.ask,null);
  }
});

test('a provider failure, a foreign owner and incomplete credentials all refuse without leaking why',async()=>{
  await assert.rejects(readOwnerQuotes(env,{symbols:['AAPL'],owner:'someone-else'},{now:()=>at}),
    error=>error.status===404);
  await assert.rejects(readOwnerQuotes({...env,ALPACA_READ_KEY:''},{symbols:['AAPL'],owner:'owner'},{now:()=>at}),
    error=>error.status===503);
  await assert.rejects(readOwnerQuotes(env,{symbols:['AAPL'],owner:'owner'},
    {now:()=>at,clientFactory:()=>({getLatestQuotes:async()=>{throw new Error('PRIVATE_BROKER_DETAIL');}})}),
    error=>error.status===503&&!/PRIVATE/.test(error.message));
});
