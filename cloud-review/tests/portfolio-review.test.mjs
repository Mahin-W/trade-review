import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from './db.mjs';
import {createResearchRuns,createResearchRunGuard,scheduledResearchSlot} from '../src/research-runs.mjs';
import {createResearch} from '../src/research-store.mjs';

const AT=Date.parse('2026-11-17T18:02:00.000Z'),iso=at=>new Date(at).toISOString();
const api=await import('../src/portfolio-review.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
function available(symbol,at=AT){
 const returns=Object.fromEntries([1,5,20].map(n=>[`${n}d`,{sessions:n,valuePercent:n,startDate:'2026-10-01',endDate:'2026-11-16',reason:null}]));
 return {symbol,quote:{status:'available',reason:null,bid:99,ask:99.1,timestamp:iso(at),ageSeconds:0,isFresh:true},
  history:{status:'complete',reason:null,asOfDate:'2026-11-16',expectedThroughDate:'2026-11-16',bars:['must not disclose']},metrics:{returns},
  benchmarkComparison:{symbol:'SPY',returns:Object.fromEntries(Object.entries(returns).map(([key,r])=>[key,{...r,excessPercentagePoints:1}]))}};
}
async function fixture(t,symbols=['AAPL','MSFT'],options={}){
 const db=database();t.after(()=>db.close());let at=options.at??AT,reads=0;
 const env={DB:db,APP_ORIGIN:'https://review.example.com',ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:'private-account'};
 await db.prepare("INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES('owner',1,?)").bind(at).run();
 const now=()=>at,runs=createResearchRuns(db,{now,portfolioEnv:env,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]});
 const hour=options.hour??13,slot=scheduledResearchSlot(at,hour);
 if(options.legacy)await db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,kind,scheduled_hour,slot_at) VALUES('owner',?,'STARTED',?,'scheduled',?,?)").bind(slot.runKey,at-1000,hour,Date.parse(slot.slotAt)).run();
 const started=await runs.start({runKey:slot.runKey,scheduledHour:hour,attemptKey:'portfolio-fixture'});
 const lease={runKey:slot.runKey,runToken:started.runToken},source={title:'Public fixture',url:'https://www.sec.gov/'};
 const input={...lease,title:'Public fixture',report:'Synthetic public observations.',asOf:iso(at),sources:[source],coverage:{windowStart:started.coverageWindowStart,windowEnd:iso(at),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:source.url,accessedAt:iso(at)}]}};
 const {runToken,coverage,...draft}=input,saved=await createResearch(db,'owner',draft,at,{beforeCreate:()=>runs.prepareReport(input)});await runs.recordReport(input,saved.report);
 const guard=createResearchRunGuard(db,{now,portfolioEnv:env});await guard({...lease,symbols:[]},{operation:'context'});
 const context={asOf:iso(at),positions:symbols.map(symbol=>({symbol,qty:'1',qtyAvailable:'0.5',marketValue:'99',secret:'must not disclose'})),
  protection:{positions:symbols.map(symbol=>({symbol,coverage:'partial',protectedQty:'0.5',unprotectedQty:'0.5'}))},secret:'must not disclose'};
 const readMarket=async(_env,input)=>{reads++;assert.deepEqual(input,{symbols});return {retrievedAt:iso(at),calendar:{status:'available'},symbols:symbols.map(s=>available(s,at)),benchmark:available('SPY',at),secret:'must not disclose'};};
 return {env,db,lease,context,now,readMarket,runs,guard,source,reportId:saved.report.id,get reads(){return reads;},advance:ms=>{at+=ms;},
  create:options=>api.createPortfolioReview(env,{...lease,context},{now,readMarket,...options})};
}

test('private portfolio snapshot covers every held symbol and exposes only dated compact observations',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t),saved=await f.create();
 assert.equal(saved.scope,'private_portfolio_research');assert.equal(saved.canExecute,false);assert.equal(saved.status,'complete');
 assert.deepEqual(saved.positions.map(p=>p.symbol),['AAPL','MSFT']);assert.equal(saved.coverage.holdingsCount,2);assert.equal(saved.coverage.usableCount,2);
 assert.equal(saved.positions[0].returns['20d'].valuePercent,20);assert.equal(saved.positions[0].relativeToSPY['5d'].excessPercentagePoints,1);
 assert.equal(saved.source.url,`${f.env.APP_ORIGIN}/api/trading/portfolio-reviews/${saved.id}`);
 assert.doesNotMatch(JSON.stringify(saved),/private-account|must not disclose|runToken|bars/);
 assert.deepEqual(await api.getPortfolioReview(f.env,{id:saved.id,owner:'owner'}),saved);
 await assert.rejects(api.getPortfolioReview(f.env,{id:saved.id,owner:'other'}),e=>e.status===404);
 await assert.rejects(api.getPortfolioReview({...f.env,ALPACA_EXPECTED_ACCOUNT_ID:'other'},{id:saved.id,owner:'owner'}),e=>e.status===404);
});

test('same-run retry returns identical immutable bytes without market reread or deadline extension',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t),saved=await f.create();f.advance(60000);
 assert.deepEqual(await f.create(),saved);assert.equal(f.reads,1);
 await assert.rejects(f.db.prepare('UPDATE portfolio_reviews SET payload=? WHERE id=?').bind('{}',saved.id).run(),/immutable/i);
 f.advance(30*60000);await assert.rejects(f.create(),e=>e.status===409);assert.equal(f.reads,1);
 assert.deepEqual(await api.getPortfolioReview(f.env,{id:saved.id,owner:'owner'}),saved,'historical evidence remains readable as originally dated');
});

test('concurrent snapshot creation has one durable winner and no replacement',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t),results=await Promise.all([f.create(),f.create()]);
 assert.deepEqual(results[0],results[1]);assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM portfolio_reviews').first()).n,1);
});

test('empty holdings record an explicit empty review without market IO; more than50 reject before IO',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const empty=await fixture(t,[]),saved=await empty.create({readMarket:async()=>assert.fail('Empty portfolio performed market IO')});
 assert.equal(saved.status,'empty');assert.equal(saved.coverage.holdingsCount,0);assert.deepEqual(saved.positions,[]);
 const large=await fixture(t,Array.from({length:51},(_,i)=>'T'+i));await assert.rejects(large.create(),e=>e.status===409);assert.equal(large.reads,0);
});

test('missing or duplicated provider rows never silently truncate the held portfolio',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t);
 for(const symbols of [[available('AAPL')],[available('AAPL'),available('AAPL')],[available('AAPL'),available('OTHER')]])await assert.rejects(f.create({readMarket:async()=>({retrievedAt:iso(AT),symbols,calendar:{status:'available'}})}),e=>e.status===503);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM portfolio_reviews').first()).n,0);
});

test('unavailable history cannot support an exit; stale research quotes stay explicit without replacing fresh order context',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t);
 const a=available('AAPL');a.quote={...a.quote,isFresh:false,reason:'STALE_QUOTE',timestamp:iso(AT-1800001),ageSeconds:1800};
 const m=available('MSFT');m.history.status='unavailable';m.history.reason='NO_BARS';
 for(const key of ['1d','5d','20d']){m.metrics.returns[key]={...m.metrics.returns[key],valuePercent:null,reason:'MISSING_SESSIONS'};m.benchmarkComparison.returns[key]={...m.benchmarkComparison.returns[key],excessPercentagePoints:null,reason:'MISSING_SESSIONS'};}
 m.quote={status:'unavailable',reason:'NO_QUOTE',bid:null,ask:null,timestamp:null,isFresh:false,ageSeconds:null};
 const saved=await f.create({readMarket:async()=>({retrievedAt:iso(AT),calendar:{status:'available'},symbols:[a,m],benchmark:available('SPY')})});
 assert.equal(saved.status,'partial');assert.deepEqual(saved.coverage.quoteIssueSymbols,['AAPL','MSFT']);assert.equal(saved.positions[1].usableForExitReview,false);assert.equal(saved.positions[0].usableForExitReview,true);
 await assert.rejects(api.assertPortfolioReviewSource(f.env,{...f.lease,url:saved.source.url,symbol:'MSFT',side:'sell'},{now:f.now}),e=>e.status===409);
});

test('snapshot source permits only exact same-run held-symbol sells and never arbitrary links or buys',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t),saved=await f.create();
 const input={...f.lease,url:saved.source.url,symbol:'AAPL',side:'sell'};await assert.doesNotReject(api.assertPortfolioReviewSource(f.env,input,{now:f.now}));
 for(const change of [{side:'buy'},{symbol:'NVDA'},{runKey:'research-20261117T19'},{runToken:crypto.randomUUID()},{url:saved.source.url+'?x=1'},{url:saved.source.url.replace('review.example.com','evil.example.com')}])await assert.rejects(api.assertPortfolioReviewSource(f.env,{...input,...change},{now:f.now}),e=>e.status===409);
 const payload={order:{symbol:'AAPL',side:'sell'},sources:[saved.source]};await assert.doesNotReject(f.guard({...f.lease,payload},{operation:'proposal'}));
 await assert.rejects(f.guard({...f.lease,payload:{...payload,order:{symbol:'AAPL',side:'buy'}}},{operation:'proposal'}),e=>e.status===409);
 await assert.rejects(f.guard({...f.lease,payload:{...payload,sources:[saved.source,{title:'Unrelated',url:'https://unrelated.example.com/'}]}},{operation:'proposal'}),e=>e.status===409);
});

test('lease expiry during market collection cannot create a snapshot or authorize an exit source',async t=>{
 assert.equal(typeof api.createPortfolioReview,'function');const f=await fixture(t);
 await assert.rejects(f.create({readMarket:async()=>{f.advance(31*60000);return {retrievedAt:iso(AT),symbols:['AAPL','MSFT'].map(s=>available(s)),calendar:{status:'available'}};}}),e=>[409,503].includes(e.status));
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM portfolio_reviews').first()).n,0);
});

test('new hourly completion requires dated private portfolio data, including honest empty and partial outcomes',async t=>{
 const f=await fixture(t,[]),row=await f.db.prepare('SELECT portfolio_required FROM research_runs WHERE run_key=?').bind(f.lease.runKey).first();
 assert.equal(row.portfolio_required,1);
 await assert.rejects(f.runs.complete({...f.lease,outcome:'report_created',reportId:f.reportId}),e=>e.status===409&&/portfolio/i.test(e.message));
 await f.create();assert.equal((await f.runs.complete({...f.lease,outcome:'report_created',reportId:f.reportId})).status,'COMPLETED');
});

test('existing in-flight hourly and morning slots retain the prior completion contract',async t=>{
 for(const options of [{legacy:true},{legacy:true,hour:9,at:Date.parse('2026-11-17T14:02:00.000Z')}]){
  const f=await fixture(t,[],options),row=await f.db.prepare('SELECT portfolio_required FROM research_runs WHERE run_key=?').bind(f.lease.runKey).first();
  assert.equal(row.portfolio_required,0);
  await assert.rejects(f.db.prepare('UPDATE research_runs SET portfolio_required=1 WHERE run_key=?').bind(f.lease.runKey).run(),/immutable/);
  assert.equal((await f.runs.complete({...f.lease,outcome:'report_created',reportId:f.reportId})).status,'COMPLETED');
 }
});

test('new morning runs require a private holdings snapshot but cannot create trade proposals',async t=>{
 const f=await fixture(t,[],{hour:9,at:Date.parse('2026-11-17T14:02:00.000Z')});
 const row=await f.db.prepare('SELECT portfolio_required FROM research_runs WHERE run_key=?').bind(f.lease.runKey).first();
 assert.equal(row.portfolio_required,1);
 await assert.rejects(f.runs.complete({...f.lease,outcome:'report_created',reportId:f.reportId}),e=>e.status===409&&/portfolio/i.test(e.message));
 await assert.rejects(f.runs.complete({...f.lease,outcome:'no_material_change'}),e=>e.status===409);
 await f.create();
 await assert.rejects(f.guard({...f.lease,payload:{sources:[f.source]}},{operation:'proposal'}),e=>e.status===429);
 assert.equal((await f.db.prepare('SELECT used_proposal FROM research_runs WHERE run_key=?').bind(f.lease.runKey).first()).used_proposal,0);
 assert.equal((await f.runs.complete({...f.lease,outcome:'report_created',reportId:f.reportId})).status,'COMPLETED');
});

test('a new hourly slot cannot skip the holdings pass through early no-material-change completion',async t=>{
 const db=database();t.after(()=>db.close());const runs=createResearchRuns(db,{now:()=>AT,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]}),slot=scheduledResearchSlot(AT,13);
 const started=await runs.start({runKey:slot.runKey,scheduledHour:13,attemptKey:'must-review'}),lease={runKey:slot.runKey,runToken:started.runToken},benchmark={symbol:'SPY',quote:{isFresh:true},history:{status:'complete'}};
 await runs.recordMarket(lease,{retrievedAt:iso(AT),calendar:{status:'available'},symbols:[benchmark],benchmark});
 const coverage={windowStart:started.coverageWindowStart,windowEnd:iso(AT),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:'https://www.sec.gov/',accessedAt:iso(AT)}]};
 await assert.rejects(runs.complete({...lease,outcome:'no_material_change',coverage}),e=>e.status===409&&/portfolio/i.test(e.message));
});

test('one supported latest return permits an exit review while missing other windows keeps partial quality',async t=>{
 const f=await fixture(t,['AAPL']),row=available('AAPL');row.history.status='partial';row.history.reason='MISSING_SESSIONS';
 for(const key of ['5d','20d']){row.metrics.returns[key]={...row.metrics.returns[key],valuePercent:null,reason:'MISSING_SESSIONS'};row.benchmarkComparison.returns[key]={...row.benchmarkComparison.returns[key],excessPercentagePoints:null,reason:'MISSING_SESSIONS'};}
 const saved=await f.create({readMarket:async()=>({retrievedAt:iso(AT),calendar:{status:'available'},symbols:[row]})});
 assert.equal(saved.status,'partial');assert.equal(saved.positions[0].usableForExitReview,true);
 await assert.doesNotReject(api.assertPortfolioReviewSource(f.env,{...f.lease,url:saved.source.url,symbol:'AAPL',side:'sell'},{now:f.now}));
});

test('all fifty held symbols fit the stored bounded compact snapshot with no silent omissions',async t=>{
 const f=await fixture(t,Array.from({length:50},(_,i)=>'T'+i)),saved=await f.create();
 assert.equal(saved.coverage.holdingsCount,50);assert.equal(saved.positions.length,50);assert.equal(new Set(saved.positions.map(p=>p.symbol)).size,50);
 assert.ok(Buffer.byteLength(JSON.stringify(saved))<=150000);
});

test('a second permitted attempt reuses the original same-run snapshot without extending it or trusting an old lease',async t=>{
 const f=await fixture(t),saved=await f.create();await f.runs.complete({...f.lease,outcome:'failed',failureReason:'TIMEOUT'});f.advance(60000);
 const next=await f.runs.start({runKey:f.lease.runKey,scheduledHour:13,attemptKey:'retry-two'}),lease={runKey:f.lease.runKey,runToken:next.runToken};
 await f.guard({...lease,symbols:[]},{operation:'context'});
 const replay=await api.createPortfolioReview(f.env,{...lease,context:f.context},{now:f.now,readMarket:async()=>assert.fail('A same-run retry must not redate evidence')});
 assert.deepEqual(replay,saved);
 await assert.doesNotReject(api.assertPortfolioReviewSource(f.env,{...lease,url:saved.source.url,symbol:'AAPL',side:'sell'},{now:f.now}));
 await assert.rejects(api.assertPortfolioReviewSource(f.env,{...f.lease,url:saved.source.url,symbol:'AAPL',side:'sell'},{now:f.now}),e=>e.status===409);
 assert.equal((await f.runs.complete({...lease,outcome:'report_created',reportId:f.reportId})).status,'COMPLETED');
});

test('hourly completion cannot count a snapshot from a different current account binding',async t=>{
 const f=await fixture(t,[]);await f.create();f.env.ALPACA_EXPECTED_ACCOUNT_ID='changed-account';
 await assert.rejects(f.runs.complete({...f.lease,outcome:'report_created',reportId:f.reportId}),e=>e.status===409&&/portfolio/i.test(e.message));
});

test('private snapshot storage stops at1200 recent rows instead of exhausting the database',async t=>{
 const f=await fixture(t,[]);
 await f.db.prepare("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1200) INSERT INTO portfolio_reviews(id,owner,account_id,mode,run_key,run_token,created_at,valid_until,payload,content_hash) SELECT 'capacity-'||i,'owner','private-account','live','capacity-run-'||i,'fixture-token',?,?,?,? FROM n").bind(AT-1000,AT+60000,'{}','0'.repeat(64)).run();
 await assert.rejects(f.create(),e=>e.status===409);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM portfolio_reviews').first()).n,1200);
});

// An open short is a NEGATIVE quantity at Alpaca. The review used to reject any
// quantity at or below zero, so one open short would have failed the whole
// research pass. It is reviewed like any holding, and cites as a COVER source.
test('an open short is reviewed, and its snapshot supports a cover but not a sell',async t=>{
 const f=await fixture(t,['AAPL','MSFT']);
 f.context.positions[1]={...f.context.positions[1],qty:'-3',qtyAvailable:'-1',marketValue:'-297'};
 const saved=await f.create();
 assert.deepEqual(saved.positions.map(p=>p.symbol),['AAPL','MSFT']);
 const base={...f.lease,url:saved.source.url};
 await assert.doesNotReject(api.assertPortfolioReviewSource(f.env,{...base,symbol:'MSFT',side:'cover'},{now:f.now}));
 await assert.rejects(api.assertPortfolioReviewSource(f.env,{...base,symbol:'MSFT',side:'sell'},{now:f.now}),e=>e.status===409);
 await assert.rejects(api.assertPortfolioReviewSource(f.env,{...base,symbol:'AAPL',side:'cover'},{now:f.now}),e=>e.status===409,'a long cannot be covered');
 await assert.rejects(api.assertPortfolioReviewSource(f.env,{...base,symbol:'MSFT',side:'short'},{now:f.now}),e=>e.status===409,'opening a short is new risk, not an exit');
});
test('a holding whose available shares contradict its sign is still refused',async t=>{
 for(const change of [{qty:'-3',qtyAvailable:'1'},{qty:'3',qtyAvailable:'-1'},{qty:'-3',qtyAvailable:'-4'},{qty:'0',qtyAvailable:'0'}]){
  const f=await fixture(t,['AAPL']);f.context.positions[0]={...f.context.positions[0],...change};
  await assert.rejects(f.create(),e=>e.status===503,JSON.stringify(change));
 }
});

test('holdings carry today’s session for intraday exits, and a bad block degrades instead of failing',async t=>{
 const f=await fixture(t),today={status:'available',reason:null,sessionDate:'2026-11-17',asOf:iso(AT-60000),open:100,high:104,low:99,last:103,vwap:101.5,iexVolume:5000,previousClose:100,changePercent:3,fromOpenPercent:3,rangePositionPercent:80,excessVsSPYPercentagePoints:2.5};
 const saved=await f.create({readMarket:async()=>({retrievedAt:iso(AT),calendar:{status:'available'},symbols:[{...available('AAPL'),today},{...available('MSFT'),today:{status:'available',last:'not a number'}}],benchmark:available('SPY')})});
 assert.deepEqual(saved.positions.find(p=>p.symbol==='AAPL').today,today);
 const bad=saved.positions.find(p=>p.symbol==='MSFT').today;assert.equal(bad.status,'unavailable');assert.equal(bad.last,null);
 assert.match(saved.interpretation,/today’s partial IEX session/);
 assert.ok(api.portfolioReviewSchema.safeParse({...saved,interpretation:'Dated Alpaca IEX observations; completed adjusted sessions, not today’s intraday returns, original entry thesis, forecasts, or execution authority. Source access is private; selected-symbol context and owner approval remain required.'}).success,'a review saved before this change still verifies');
});

test('a long past max(2%, 2 daily moves) from its average entry is flagged as a soft stop',async t=>{
 const f=await fixture(t,['AAPL','MSFT','NVDA']);
 // 31.74% annualised volatility is a 2% daily move, so the threshold is 4%.
 const rows=['AAPL','MSFT','NVDA'].map(symbol=>{const row=available(symbol);row.metrics.volatility20d={valuePercent:31.74};return row;});
 delete rows[2].metrics.volatility20d;
 f.context.positions[0]={...f.context.positions[0],avgEntryPrice:'105',unrealizedPercent:-4};
 f.context.positions[1]={...f.context.positions[1],avgEntryPrice:'103',unrealizedPercent:-3.99};
 f.context.positions[2]={...f.context.positions[2],avgEntryPrice:'200',unrealizedPercent:-50};
 const saved=await f.create({readMarket:async()=>({retrievedAt:iso(AT),calendar:{status:'available'},symbols:rows,benchmark:available('SPY')})});
 assert.deepEqual(saved.positions.map(p=>[p.avgEntryPrice,p.unrealizedPercent,p.softStopPercent,p.softStop]),
  [['105',-4,4,true],['103',-3.99,4,false],['200',-50,null,null]]);
});

test('the soft stop floor is 2 percent and shorts never get one',()=>{
 assert.deepEqual(api.softStopFields({qty:'1',unrealizedPercent:-2},8),{softStopPercent:2,softStop:true});
 assert.deepEqual(api.softStopFields({qty:'1',unrealizedPercent:-1.9},8),{softStopPercent:2,softStop:false});
 assert.deepEqual(api.softStopFields({qty:'1'},8),{softStopPercent:2,softStop:null});
 assert.deepEqual(api.softStopFields({qty:'-1',unrealizedPercent:-90},8),{});
});
