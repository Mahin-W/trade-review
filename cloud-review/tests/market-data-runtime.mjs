import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare,convertV4MiniflareOptions } from 'miniflare';

test('native workerd market reads use fixed GET routes and never follow an intercepted credential-bearing redirect',async t=>{
 const now=Date.parse('2026-11-17T15:00:00Z');
 const source=`import {readMarketData} from './src/market-data.mjs';
 export default {async fetch(){return Response.json(await readMarketData({ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'synthetic-key',ALPACA_READ_SECRET:'synthetic-secret'},{symbols:['AAPL']},{now:()=>${now}}));}};`;
 const bundle=await build({stdin:{contents:source,resolveDir:fileURLToPath(new URL('../',import.meta.url)),sourcefile:'market-data-native-fixture.mjs'},bundle:true,write:false,format:'esm',platform:'browser'});
 const outbound=[];let redirect=false;
 const intercept=async request=>{
  const url=new URL(request.url);outbound.push({origin:url.origin,path:url.pathname,method:request.method});
  assert.ok(['https://api.alpaca.markets','https://data.alpaca.markets'].includes(url.origin));
  assert.equal(request.method,'GET');assert.equal(request.headers.get('APCA-API-KEY-ID'),'synthetic-key');
  assert.equal(request.headers.get('APCA-API-SECRET-KEY'),'synthetic-secret');
  switch(url.pathname){
   case '/v2/calendar':return Response.json([{date:'2026-11-13',open:'09:30',close:'16:00'},{date:'2026-11-16',open:'09:30',close:'16:00'}]);
   case '/v2/stocks/quotes/latest':return redirect?new Response(null,{status:307,headers:{Location:'https://attacker.invalid/steal'}}):Response.json({quotes:{AAPL:{t:'2026-11-17T14:59:59Z',bp:99,ap:100},SPY:{t:'2026-11-17T14:59:59Z',bp:200,ap:201}}});
   case '/v2/stocks/bars':return Response.json({bars:Object.fromEntries(['AAPL','SPY'].map(symbol=>[symbol,[{t:'2026-11-13T05:00:00Z',o:100,h:100,l:100,c:100,v:1000},{t:'2026-11-16T05:00:00Z',o:101,h:101,l:101,c:101,v:1100}]])),next_page_token:null});
   default:assert.fail('Unexpected route remains intercepted; no network fallback exists');
  }
 };
 const mf=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,workers:[{name:'market-data-isolated',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-11-15',outboundService:intercept}]}));
 t.after(()=>mf.dispose());
 const accepted=await(await mf.dispatchFetch('https://isolated.example/')).json();
 assert.equal(accepted.symbols[0].quote.isFresh,true);assert.equal(accepted.symbols[0].metrics.returns['1d'].valuePercent,1);
 assert.equal(accepted.symbols[0].history.barCount,2);assert.equal(accepted.symbols[0].history.lastBar.close,101);
 assert.equal(Object.hasOwn(accepted.symbols[0].history,'bars'),false);assert.equal(Object.hasOwn(accepted.benchmark.history,'bars'),false);
 assert.equal(accepted.window.sessionCount,2);assert.equal(Object.hasOwn(accepted.window,'expectedSessionDates'),false);
 assert.equal(outbound.length,3);
 redirect=true;
 const rejected=await(await mf.dispatchFetch('https://isolated.example/')).json();
 assert.equal(rejected.symbols[0].quote.reason,'REDIRECT_BLOCKED');assert.equal(rejected.symbols[0].quote.bid,null);
 assert.equal(outbound.length,6);assert.ok(outbound.every(call=>call.method==='GET'&&call.origin!=='https://attacker.invalid'));
});
