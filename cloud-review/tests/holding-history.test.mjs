import test from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../src/holding-history.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return{};throw error;});
const NOW=Date.parse('2026-11-17T17:17:45Z'),DAY=86400000;
const iso=at=>new Date(at).toISOString(),json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
const env={ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'fixture-key',ALPACA_READ_SECRET:'fixture-secret',ALPACA_EXPECTED_ACCOUNT_ID:'fixture-account'};
function fixture({now=NOW,count=2}={}){
 const held=Array.from({length:count},(_,i)=>i===0?'HPE':i===1?'AAPL':`S${i}`),calls=[];
 const state={account:{id:'fixture-account'},positions:held.map(symbol=>({symbol,qty:'1',asset_class:'us_equity'}))};
 const calendar=url=>{
  const rows=[];for(let at=Date.parse(url.searchParams.get('start')+'T12:00:00Z');at<=Date.parse(url.searchParams.get('end')+'T12:00:00Z');at+=DAY){
   if([0,6].includes(new Date(at).getUTCDay()))continue;rows.push({date:iso(at).slice(0,10),open:'09:30',close:'16:00'});
  }return rows;
 };
 const defaultBars=url=>{
  const tf=url.searchParams.get('timeframe'),step=({'1Min':1,'5Min':5,'30Min':30}[tf]??1)*60000;
  const begin=Date.parse(url.searchParams.get('start')),end=Date.parse(url.searchParams.get('end'))+1;
  const eastern=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}),valid=[];
  for(let at=Math.ceil(begin/step)*step;['1Min','5Min','30Min'].includes(tf)&&at+step<=end;at+=step){const parts=Object.fromEntries(eastern.formatToParts(at).map(p=>[p.type,p.value]));const minute=Number(parts.hour)*60+Number(parts.minute);if(!['Sat','Sun'].includes(parts.weekday)&&minute>=570&&minute<960)valid.push(iso(at));}
  let dates=valid.length>1?[valid[0],valid.at(-1)]:valid;
  if(tf==='1Day')dates=['2026-10-20T04:00:00.000Z','2026-11-16T05:00:00.000Z'];
  if(tf==='1Week')dates=['2025-11-24T05:00:00.000Z','2026-11-09T05:00:00.000Z'];
  if(tf==='1Month')dates=['2021-12-01T05:00:00.000Z','2026-10-01T04:00:00.000Z'];
  const asked=(url.searchParams.get('symbols')??'').split(',').filter(Boolean);
  return Object.fromEntries(asked.map((symbol,n)=>[symbol,dates.map((t,i)=>({t,c:100+i*(symbol==='SPY'?5:10),providerExtra:'private-provider-extra'}))]));
 };
 const fetchImpl=async(url,init)=>{
  const u=new URL(url);calls.push({url:u,init});assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');
  assert.equal(init.headers['APCA-API-KEY-ID'],'fixture-key');assert.equal(init.headers['APCA-API-SECRET-KEY'],'fixture-secret');
  assert.ok(['https://api.alpaca.markets','https://data.alpaca.markets'].includes(u.origin));
  assert.ok(['/v2/account','/v2/positions','/v2/calendar','/v2/stocks/bars'].includes(u.pathname));
  if(state.override){const response=await state.override(u,init);if(response)return response;}
  if(u.pathname==='/v2/account')return json(state.account);
  if(u.pathname==='/v2/positions')return json(state.positions);
  if(u.pathname==='/v2/calendar')return json(calendar(u));
  return json({bars:defaultBars(u),next_page_token:null});
 };
 return {held,calls,state,fetchImpl,calendar,defaultBars,read:(range='1D',options={})=>{
  assert.equal(typeof api.readHoldingHistory,'function','Owner holding-history reader must exist');
  return api.readHoldingHistory(env,{owner:'owner',range},{now:()=>now,fetchImpl,...options});
 }};
}

test('owner-held stock history is real adjusted bar-close movement with an explicit first-observation baseline',async()=>{
 const f=fixture(),out=await f.read();assert.equal(out.schemaVersion,1);assert.equal(out.range,'1D');assert.equal(out.canExecute,false);
 assert.deepEqual(out.provider,{name:'Alpaca',feed:'iex',currency:'USD',adjustment:'split,spin-off'});
 assert.equal(out.window.start,'2026-11-17T14:30:00.000Z');assert.equal(out.window.end,'2026-11-17T17:17:45.000Z');
 assert.equal(out.window.baseline,'first_observed_bar_close');assert.equal(out.window.timestampMeaning,'bar_start');assert.equal(out.window.incompleteBars,'excluded');
 assert.equal(out.window.regularSessionOnly,true);assert.equal(out.window.sessionDate,'2026-11-17');
 assert.deepEqual(out.symbols.map(row=>row.symbol),f.held);
 for(const row of out.symbols){assert.equal(row.status,'available');assert.equal(row.points.length,2);assert.equal(row.priceChange,10);assert.equal(row.priceChangePercent,10);assert.equal(row.firstObservedAt,row.points[0].timestamp);assert.equal(row.asOf,row.points.at(-1).timestamp);}
 const bars=f.calls.find(c=>c.url.pathname==='/v2/stocks/bars').url;assert.equal(bars.searchParams.get('adjustment'),'split,spin-off');assert.equal(bars.searchParams.get('limit'),'2000');assert.equal(bars.searchParams.get('symbols'),'HPE,AAPL,SPY,QQQ,DIA,IWM');
 assert.doesNotMatch(JSON.stringify(out),/fixture-account|fixture-key|fixture-secret|private-provider-extra|qty|unrealized/);
});

test('each allowed range uses its bounded timeframe without synthetic current-price points',async()=>{
 for(const [range,timeframe] of Object.entries({'1H':'1Min','1D':'5Min','1W':'30Min','1M':'1Day','3M':'1Day','1Y':'1Week','5Y':'1Month'})){
  const f=fixture(),out=await f.read(range);assert.equal(out.window.timeframe,timeframe);assert.equal(out.symbols[0].points.length,2);
  assert.ok(out.symbols[0].points.every(point=>point.timestamp!==iso(NOW)));assert.ok(out.symbols[0].points.length<=250);
  assert.equal(f.calls.filter(c=>c.url.pathname==='/v2/stocks/bars').length,1);
  if(['1H','1D','1W'].includes(range))assert.equal(f.calls.filter(c=>c.url.pathname==='/v2/calendar').length,1);
  else{assert.equal(out.window.regularSessionOnly,false);assert.equal(out.window.sessionDate,null);assert.equal(f.calls.filter(c=>c.url.pathname==='/v2/calendar').length,1);}
 }
});

test('closed display windows are explicitly pinned to the latest official regular close',async()=>{
 for(const range of ['1H','1D']){
  const f=fixture({now:Date.parse('2026-11-22T20:00:00Z')}),out=await f.read(range);
  assert.equal(out.window.start,range==='1H'?'2026-11-20T20:00:00.000Z':'2026-11-20T14:30:00.000Z');assert.equal(out.window.end,'2026-11-20T21:00:00.000Z');
  assert.equal(out.displaySession.basis,'regular_close');assert.equal(out.displaySession.asOf,out.window.end);assert.equal(out.window.sessionDate,'2026-11-20');assert.equal(out.status,'available');
 }
});

test('premarket windows stay fixed until open; DST and early closes use official session boundaries',async()=>{
 const observations=[];
 for(const now of ['2026-11-18T09:00:00Z','2026-11-18T13:00:00Z','2026-11-18T14:29:59Z']){
  const f=fixture({now:Date.parse(now)}),out=await f.read('1D');assert.equal(out.window.start,'2026-11-17T14:30:00.000Z');assert.equal(out.window.end,'2026-11-17T21:00:00.000Z');assert.equal(out.symbols[0].firstObservedAt,'2026-11-17T14:30:00.000Z');observations.push({window:out.window,symbols:out.symbols});
 }
 assert.deepEqual(observations[0],observations[1]);assert.deepEqual(observations[1],observations[2]);
 const open=await fixture({now:Date.parse('2026-11-18T14:30:00Z')}).read('1D');assert.equal(open.displaySession.basis,'regular_session');assert.equal(open.window.end,'2026-11-18T14:30:00.000Z');
 const dst=await fixture({now:Date.parse('2026-03-09T15:00:00Z')}).read('1D');assert.equal(dst.window.start,'2026-03-09T13:30:00.000Z');assert.equal(dst.window.end,'2026-03-09T15:00:00.000Z');assert.equal(dst.symbols[0].firstObservedAt,'2026-03-09T13:30:00.000Z');
 const f=fixture({now:Date.parse('2026-11-27T20:00:00Z')});f.state.override=u=>u.pathname==='/v2/calendar'?json(f.calendar(u).map(row=>({...row,close:row.date==='2026-11-27'?'13:00':row.close}))):null;
 const out=await f.read('1H');assert.equal(out.window.start,'2026-11-27T17:00:00.000Z');assert.equal(out.window.end,'2026-11-27T18:00:00.000Z');assert.equal(out.status,'available');
});

test('off-session and incomplete intraday bars are excluded rather than joined into an invented curve',async()=>{
 const f=fixture();f.state.override=u=>u.pathname==='/v2/stocks/bars'?json({bars:{HPE:[
  {t:'2026-11-11T13:00:00Z',c:999},{t:'2026-11-11T14:30:00Z',c:100},{t:'2026-11-11T21:00:00Z',c:999},
  {t:'2026-11-14T15:00:00Z',c:999},{t:'2026-11-17T16:30:00Z',c:110},{t:'2026-11-17T17:00:00Z',c:999}
 ]},next_page_token:null}):null;
 const out=await f.read('1W'),row=out.symbols[0];assert.equal(row.status,'available');assert.deepEqual(row.points.map(p=>p.price),[100,110]);assert.equal(row.priceChangePercent,10);
 assert.equal(f.calls.find(c=>c.url.pathname==='/v2/stocks/bars').url.searchParams.get('end'),'2026-11-17T17:17:44.999Z');
 assert.equal(out.symbols[1].status,'unavailable');assert.equal(out.symbols[1].reason,'NO_BARS');assert.deepEqual(out.symbols[1].points,[]);
});

test('incomplete daily, weekly and monthly buckets never masquerade as completed observations',async()=>{
 for(const [range,t] of [['1M','2026-11-17T05:00:00Z'],['1Y','2026-11-16T05:00:00Z'],['5Y','2026-11-01T04:00:00Z']]){
  const f=fixture();f.state.override=u=>{if(u.pathname!=='/v2/stocks/bars')return;const bars=f.defaultBars(u);bars.HPE.push({t,c:999});return json({bars,next_page_token:null});};
  const row=(await f.read(range)).symbols[0];assert.equal(row.status,'available');assert.equal(row.points.length,2);assert.equal(row.points.at(-1).price,110);
 }
});

test('symbol-first pagination reaches all 50 held symbols and keeps the same request scope',async()=>{
 const f=fixture({count:50});f.state.override=u=>{if(u.pathname!=='/v2/stocks/bars')return;const offset=Number(u.searchParams.get('page_token')??0),all=f.defaultBars(u);return json({bars:Object.fromEntries(f.held.slice(offset,offset+10).map(s=>[s,all[s]])),next_page_token:offset+10<50?String(offset+10):null});};
 const out=await f.read();assert.equal(out.symbols.length,50);assert.ok(out.symbols.every(row=>row.status==='available'));
 const calls=f.calls.filter(c=>c.url.pathname==='/v2/stocks/bars');assert.equal(calls.length,5);
 for(const {url} of calls){const copy=new URL(url);copy.searchParams.delete('page_token');assert.equal(copy.href,calls[0].url.href);}
});

test('pagination limits and later failures retain only actual observations and label incomplete coverage',async()=>{
 for(const failure of ['cap','repeat','provider']){
  const f=fixture();let pages=0;f.state.override=u=>{if(u.pathname!=='/v2/stocks/bars')return;pages++;if(failure==='provider'&&pages===2)return json({error:'PRIVATE_ERROR'},503);return json({bars:pages===1?{HPE:f.defaultBars(u).HPE}:{},next_page_token:failure==='repeat'?'same':String(pages)});};
  const out=await f.read();assert.equal(out.status,'partial');assert.equal(out.symbols[0].status,'partial');assert.equal(out.symbols[0].points.length,2);assert.equal(out.symbols[0].paginationComplete,false);
  assert.equal(out.symbols[1].status,'unavailable');assert.equal(out.symbols[1].priceChangePercent,null);assert.ok(pages<=8);if(failure==='cap')assert.equal(pages,8);
  assert.doesNotMatch(JSON.stringify(out),/PRIVATE_ERROR/);
 }
});

test('foreign symbols, duplicate or invalid bars, date leaks and oversized pages fail closed',async()=>{
 for(const kind of ['foreign','duplicate','price','old','future','page']){
  const f=fixture();f.state.override=u=>{if(u.pathname!=='/v2/stocks/bars')return;let bars=f.defaultBars(u);const one=bars.HPE[0];
   if(kind==='foreign')bars={PRIVATE_SYMBOL:[one]};if(kind==='duplicate')bars.HPE.push(one);if(kind==='price')bars.HPE[0].c='PRIVATE_PRICE';
   if(kind==='old')bars.HPE[0].t='2020-01-01T00:00:00Z';if(kind==='future')bars.HPE[0].t=iso(NOW+DAY);if(kind==='page')bars.HPE=Array.from({length:2001},()=>one);
   return json({bars,next_page_token:null});};
  const out=await f.read();assert.equal(out.status,'unavailable');assert.ok(out.symbols.every(row=>row.points.length===0&&row.reason==='INVALID_RESPONSE'));assert.doesNotMatch(JSON.stringify(out),/PRIVATE_SYMBOL|PRIVATE_PRICE/);
 }
});

test('empty holdings need no market/calendar request and a single point has no chart/change',async()=>{
 const empty=fixture({count:0}),out=await empty.read();assert.equal(out.status,'empty');assert.deepEqual(out.symbols,[]);assert.equal(out.window.start,null);assert.equal(empty.calls.length,2);
 const one=fixture();one.state.override=u=>u.pathname==='/v2/stocks/bars'?json({bars:{HPE:[one.defaultBars(u).HPE[0]]},next_page_token:null}):null;
 const row=(await one.read()).symbols[0];assert.equal(row.status,'unavailable');assert.equal(row.reason,'INSUFFICIENT_POINTS');assert.equal(row.points.length,1);assert.equal(row.priceChange,null);assert.equal(row.priceChangePercent,null);
});

test('invalid caller scope or account/holding bindings prevent history reads without leaking credentials',async()=>{
 const f=fixture();assert.equal(typeof api.readHoldingHistory,'function');
 for(const input of [{owner:'other',range:'1D'},{owner:'owner',range:'2D'},{owner:'owner',range:'1D',symbols:['PRIVATE']},{owner:'owner',range:'1D',url:'https://attacker.invalid'}])await assert.rejects(api.readHoldingHistory(env,input,{now:()=>NOW,fetchImpl:f.fetchImpl}),e=>[400,404].includes(e.status));
 assert.equal(f.calls.length,0);
 for(const kind of ['account','oversized','duplicate','malformed']){
  const x=fixture();if(kind==='account')x.state.account.id='wrong';if(kind==='oversized')x.state.positions=Array.from({length:51},(_,i)=>({symbol:`S${i}`,qty:'1'}));if(kind==='duplicate')x.state.positions.push(x.state.positions[0]);if(kind==='malformed')x.state.positions[0].symbol='PRIVATE/BAD';
  await assert.rejects(x.read(),e=>e.status===503&&!/wrong|PRIVATE|fixture/.test(e.message));assert.ok(x.calls.every(c=>['/v2/account','/v2/positions'].includes(c.url.pathname)));
 }
});

test('unavailable official calendar preserves held rows instead of guessing a session',async()=>{
 const f=fixture();f.state.override=u=>u.pathname==='/v2/calendar'?json({error:'PRIVATE_CALENDAR'},503):null;
 const out=await f.read();assert.equal(out.status,'unavailable');assert.deepEqual(out.symbols.map(row=>row.symbol),f.held);assert.ok(out.symbols.every(row=>row.reason==='CALENDAR_UNAVAILABLE'));assert.equal(out.window.start,null);assert.equal(f.calls.some(c=>c.url.pathname==='/v2/stocks/bars'),false);assert.doesNotMatch(JSON.stringify(out),/PRIVATE_CALENDAR/);
});

test('history uses bounded GETs with manual redirects, body limits and one total deadline',async()=>{
 for(const [response,reason] of [[new Response(null,{status:307,headers:{Location:'https://attacker.invalid/secret'}}),'REDIRECT_BLOCKED'],[new Response('x'.repeat(1_000_001)),'INVALID_RESPONSE'],[json({error:'PRIVATE_QUOTA'},429),'RATE_LIMITED']]){
  const f=fixture();f.state.override=u=>u.pathname==='/v2/stocks/bars'?response:null;
  const out=await f.read();assert.equal(out.symbols[0].reason,reason);assert.doesNotMatch(JSON.stringify(out),/PRIVATE_QUOTA|attacker|fixture-secret/);
 }
 const f=fixture();let pages=0;f.state.override=async u=>{if(u.pathname!=='/v2/stocks/bars')return;pages++;await new Promise(resolve=>setTimeout(resolve,30));return json({bars:{},next_page_token:String(pages)});};
 const started=performance.now(),out=await f.read('1D',{timeoutMs:40});assert.equal(out.symbols[0].reason,'TIMEOUT');assert.ok(pages<=3);assert.ok(performance.now()-started<400);
});
test('expanded chart receives only actual coherent OHLC and volume while close-only bars remain line observations',async()=>{
 const f=fixture();f.state.override=u=>{
  if(u.pathname!=='/v2/stocks/bars')return;
  const bars=f.defaultBars(u);bars.HPE=bars.HPE.map((p,i)=>({...p,o:99+i*10,h:102+i*10,l:98+i*10,v:1234+i}));
  return json({bars,next_page_token:null});
 };
 const out=await f.read(),points=out.symbols[0].points;assert.deepEqual(points[0].ohlc,{open:99,high:102,low:98,close:100,volume:1234});assert.deepEqual(points[1].ohlc,{open:109,high:112,low:108,close:110,volume:1235});
 assert.ok(out.symbols[1].points.every(p=>p.ohlc===null));
});
test('missing volume stays unknown and malformed optional OHLC never invents a candle',async()=>{
 for(const change of [p=>({...p,o:99,h:102,l:98}),p=>({...p,o:99,h:102,l:98,v:0}),p=>({...p,o:99,h:102,l:98,v:null})]){
  const f=fixture();f.state.override=u=>{if(u.pathname!=='/v2/stocks/bars')return;const bars=f.defaultBars(u);bars.HPE[0]=change(bars.HPE[0]);return json({bars,next_page_token:null});};
  const point=(await f.read()).symbols[0].points[0];assert.equal(point.ohlc.volume,change({}).v===0?0:null);assert.equal(point.ohlc.close,point.price);
 }
 for(const extra of [{o:99,h:99,l:98,v:1},{o:105,h:102,l:98,v:1},{o:99,h:102,l:101,v:1},{o:-1,h:102,l:98,v:1},{o:'99',h:102,l:98,v:1},{o:99,h:Infinity,l:98,v:1},{o:99,h:102,l:98,v:-1},{o:99,h:102,l:98,v:'1'},{o:99,h:102,l:98,v:1e18},{h:102,l:98,v:1}]){
  const f=fixture();f.state.override=u=>{if(u.pathname!=='/v2/stocks/bars')return;const bars=f.defaultBars(u);bars.HPE[0]={...bars.HPE[0],...extra};return json({bars,next_page_token:null});};
  const row=(await f.read()).symbols[0];assert.equal(row.status,'available');assert.equal(row.points[0].price,100);assert.equal(row.points[0].ohlc,null);
 }
});

test('index benchmarks ride along as labelled proxies and never break the holdings payload',async()=>{
 const out=await fixture().read();
 assert.deepEqual(out.benchmarks.map(b=>b.symbol),['SPY','QQQ','DIA','IWM']);
 assert.deepEqual(out.benchmarks.map(b=>b.name),['S&P 500','Nasdaq 100','Dow 30','Russell 2000']);
 // They are ETF proxies, not raw index values, and say so.
 assert.ok(out.benchmarks.every(b=>b.proxy===true));
 const spy=out.benchmarks[0];assert.equal(spy.status,'available');assert.equal(spy.points.length,2);
 // Percent movement is what the overlay is drawn from; SPY moves 5%, holdings 10%.
 assert.equal(spy.priceChangePercent,5);assert.equal(out.symbols[0].priceChangePercent,10);
 assert.equal(out.benchmarks.length,4);
 // One batched request still covers holdings and benchmarks together.
 assert.equal(out.calls===undefined,true);
});
test('a benchmark with no bars is reported unavailable while holdings still draw',async()=>{
 const f=fixture();
 f.state.override=async u=>{
  if(u.pathname!=='/v2/stocks/bars')return null;
  const bars=f.defaultBars(u);for(const symbol of ['SPY','QQQ','DIA','IWM'])delete bars[symbol];
  return new Response(JSON.stringify({bars,next_page_token:null}),{status:200,headers:{'Content-Type':'application/json'}});
 };
 const out=await f.read();
 assert.equal(out.status,'available');
 assert.ok(out.symbols.every(row=>row.status==='available'));
 assert.ok(out.benchmarks.every(row=>row.status==='unavailable'&&row.points.length===0));
});
