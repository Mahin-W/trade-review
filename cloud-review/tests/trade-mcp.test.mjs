import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { database } from './db.mjs';
import { createTradeIntentStore,hashTradeProposalPayload } from '../src/trade-intents.mjs';
import { createResearchMcpHandler } from '../src/research-mcp.mjs';
import { registerTradeTools } from '../src/trade-mcp.mjs';
import {mintProof,seedLegacyPending} from './context-fixture.mjs';
import {createContextProofStore} from '../src/context-proof.mjs';
import {manualResearchRunKey} from '../src/research-runs.mjs';
const NOW = Date.parse('2026-11-16T17:00:00.000Z'), origin = 'https://review.example.com';
const token = 'research-test-' + 'A'.repeat(40);
const scope = { owner: 'owner', accountId: 'private-account-identifier', mode: 'live', policyVersion: 'policy-v1' };
const payload = change => ({ order: { symbol: 'AAPL', side: 'buy', qty: '0.3', limitPrice: '100.00', timeInForce: 'day' },
  rationale: 'Synthetic proposal fixture.', risk: 'Synthetic risk fixture.',
  sources: [{ title: 'Source fixture', url: 'https://www.sec.gov/newsroom' }], ...change });
const call = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const leaseFields={runKey:'research-20261116T17',runToken:'b3d6b3d6-1111-4111-8111-b3d6b3d6b3d6'};
const request = message => new Request(origin + '/mcp/research', { method: 'POST', headers: {
  Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json'
}, body: JSON.stringify(message.method==='tools/call'&&['get_trade_context','create_trade_proposal','get_market_data'].includes(message.params.name)?{...message,params:{...message.params,arguments:{...leaseFields,...message.params.arguments}}}:message) });
async function decode(response) {
  const body = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    return JSON.parse(body.split('\n').find(line => line.startsWith('data: ')).slice(6));
  }
  return JSON.parse(body);
}
const content = response => response.result.structuredContent;
function context(symbols) {
  return { canExecute: false, accountId: scope.accountId, secret: 'private-context-secret',
    trading: { configured: true, enabled: true, mode: 'live', policyVersion: scope.policyVersion,
      requiresCashOnlyActivation: false, checkedAt: new Date(NOW).toISOString(), accountId: scope.accountId },
    asOf: new Date(NOW).toISOString(), cash: '500.00', equity: '1000.00',
    positions: [{ symbol: 'AAPL', qty: '0.5', qtyAvailable: '0.5', marketValue: '50.00', accountId: scope.accountId }],
    limits: { grossPercent: 80, namePercent: 5, sectorPercent: 25, dailyTurnoverPercent: 20, slicePercent: 2,
      minIntervalMinutes: 10, openDelayMinutes: 15, closeBufferMinutes: 30 }, allowedSymbols: ['AAPL', 'MSFT'],
    clock: { isOpen: true, timestamp: new Date(NOW).toISOString(), nextOpen: '2026-11-17T14:30:00.000Z', nextClose: '2026-11-16T21:00:00.000Z' },
    quotes: symbols.map(symbol => ({ symbol, bid: 99.99, ask: 100, timestamp: new Date(NOW).toISOString(), feed: 'iex', secret: 'private-quote-secret' })) };
}
function fixture(t, options = {}) {
  const original = database(); t.after(() => original.close());
  let queue = Promise.resolve();
  const db = { ...original, batch(statements) { const result = queue.then(() => original.batch(statements)); queue = result.catch(() => {}); return result; } };
  const env = { DB: db, APP_ORIGIN: origin, RESEARCH_TOKEN_HASH: createHash('sha256').update(token).digest('hex'),
    ALPACA_EXPECTED_ACCOUNT_ID: scope.accountId, ALPACA_READ_MODE: 'live', ...(options.env ?? {}) };
  let factoryCalls = 0, creates = 0, pushes = 0;
  const store = createTradeIntentStore(db, scope);
  const proofs=new Map();
  const proof=async symbol=>{if(!proofs.has(symbol))proofs.set(symbol,mintProof(db,scope,symbol,NOW));return proofs.get(symbol);};
  const tradingFactory = async (actualEnv, opts) => {
    factoryCalls++; assert.equal(actualEnv, env); assert.equal(opts.owner, 'owner');
    return { context: async symbols => ({...context(symbols),contextReceipt:await proof(symbols[0]??'AAPL')}),
      create: async (data, input) => { creates++; return store.createPendingOnce(data, { ...input, now: NOW }); },
      decide() { assert.fail('Machine invoked decision'); }, activate() { assert.fail('Machine invoked activation'); } };
  };
  const handle = createResearchMcpHandler({ now: () => NOW, tradingFactory, runGuard:async()=>({runKey:leaseFields.runKey}),
    onTradeCreated: async () => { pushes++; return { accepted: 1, failed: 0, removed: 0 }; }, ...options });
  return { db, env, store, handle, get factoryCalls() { return factoryCalls; }, get creates() { return creates; }, get pushes() { return pushes; },
    async enable(value = 1) { await db.prepare('INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at').bind('owner', value, NOW).run(); },
    async invoke(name, args = {}) {
      if(name==='create_trade_proposal'&&!Object.hasOwn(args,'contextReceiptId'))args={...args,contextReceiptId:(await proof(/^[A-Z][A-Z0-9.-]{0,14}$/.test(args?.payload?.order?.symbol??'')?args.payload.order.symbol:'AAPL')).contextReceiptId};
      return decode(await handle(request(call(name, args)), env));
    },
    async tools() { return (await decode(await handle(request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), env))).result.tools; }
  };
}

test('exports optional trade-tool registration', () => assert.equal(typeof registerTradeTools, 'function'));
test('context accepts temporary120% daily turnover only and exposes sanitized transition metadata',async t=>{
 const metadata={id:'transition-20261118-noon-v1',active:true,activatedAt:'2026-11-18T14:45:00.000Z',expiresAt:'2026-11-18T17:00:00.000Z',inventoryHash:'a'.repeat(64)};let excess=null;
 const f=fixture(t,{tradingFactory:async()=>({context:async symbols=>{const output=context(symbols);output.limits.dailyTurnoverPercent=120;if(excess)output.limits[excess]=excess==='dailyTurnoverPercent'?401:101;output.trading.transition={...metadata,accountId:'private-transition-account',inventory:[{symbol:'AAPL',maxQty:'1'}]};return {...output,contextReceipt:await mintProof(f.db,scope,symbols[0]??'AAPL',NOW)};}})});await f.enable();
 const response=await f.invoke('get_trade_context',{symbols:['AAPL']});assert.equal(response.result.isError,false,JSON.stringify(response));const output=content(response);assert.equal(output.limits.dailyTurnoverPercent,120);assert.deepEqual(output.trading.transition,metadata);assert.doesNotMatch(JSON.stringify(output),/private-transition-account|maxQty/);
 for(const name of Object.keys(context([]).limits)){excess=name;const rejected=await f.invoke('get_trade_context',{symbols:['AAPL']});assert.equal(rejected.result.isError,true,`${name} must retain its bound`);}
});
test('real leased empty-symbol context returns private portfolio evidence without adding order coverage or tools',async t=>{
 let f;f=fixture(t,{runGuard:undefined,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}],tradingFactory:async()=>({context:async symbols=>{
  assert.deepEqual(symbols,[]);const output={...context([]),positions:[]};
  return {...output,contextReceipt:await createContextProofStore(f.db,scope).mint(output,{now:NOW,startedAt:NOW})};
 }})});await f.enable();
 const toolsBefore=await f.tools();
 const started=content(await f.invoke('start_research_run',{runKey:leaseFields.runKey,scheduledHour:12,attemptKey:'private-empty'}));
 const lease={runKey:leaseFields.runKey,runToken:started.receipt.runToken},source={title:'SEC',url:'https://www.sec.gov/'};
 const draft=content(await f.invoke('create_research_draft',{...lease,title:'Public fixture',report:'Synthetic public observations.',asOf:new Date(NOW).toISOString(),sources:[source],coverage:{windowStart:started.receipt.coverageWindowStart,windowEnd:new Date(NOW).toISOString(),searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:source.url,accessedAt:new Date(NOW).toISOString()}]}}));
 const response=await f.invoke('get_trade_context',{...lease,symbols:[]});assert.equal(response.result.isError,false,JSON.stringify(response));const output=content(response);
 assert.equal(output.portfolioReview.status,'empty');assert.equal(output.portfolioReview.scope,'private_portfolio_research');assert.deepEqual(output.contextReceipt.symbols,[]);assert.deepEqual(output.quotes,[]);
 assert.doesNotMatch(JSON.stringify(output),/private-account-identifier|private-context-secret|runToken/);
 assert.deepEqual(await f.tools(),toolsBefore);
 assert.equal((await f.invoke('complete_research_run',{...lease,outcome:'report_created',reportId:draft.receipt.id})).result.isError,false);
});
test('manual context-only lease keeps its read-only empty-symbol account view without inventing public research',async t=>{
 const f=fixture(t,{runGuard:undefined,calendarForDate:async date=>[{date,open:'09:30',close:'16:00'}]});await f.enable();
 const runKey=manualResearchRunKey(NOW),started=content(await f.invoke('start_research_run',{runKey,attemptKey:'manual-account-view'}));
 const lease={runKey,runToken:started.receipt.runToken},response=await f.invoke('get_trade_context',{...lease,symbols:[]});
 assert.equal(response.result.isError,false,JSON.stringify(response));assert.equal(content(response).canExecute,false);assert.equal('portfolioReview' in content(response),false);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM portfolio_reviews').first()).n,0);
 assert.equal(content(await f.invoke('get_market_data',{...lease,symbols:['SPY']})).status,409);
 assert.equal(content(await f.invoke('create_trade_proposal',{...lease,requestKey:'manual-cannot-draft',payload:payload()})).status,409);
});
test('trade tool operational failures reach safe scoped hooks and only matching success recovers them',async t=>{
 const observations=[];let broken=true;
 const f=fixture(t,{onOperationalFailure:async value=>observations.push(value),onOperationalSuccess:async value=>observations.push(value),
  tradingFactory:async()=>({context:async symbols=>{
   if(broken)throw Error('private account and transport secret');
   return {...context(symbols),contextReceipt:await mintProof(f.db,scope,symbols[0]??'AAPL',NOW)};
  }})});
 await f.enable();
 const failed=await f.invoke('get_trade_context',{symbols:['AAPL']});assert.equal(content(failed).status,503);
 assert.ok(observations.some(x=>x.component==='requests'&&x.subject==='trade-context:AAPL'&&x.ok===false&&x.code==='REQUEST_FAILED'));
 assert.doesNotMatch(JSON.stringify(observations),/private|account|secret/);
 observations.length=0;await f.invoke('get_trade_proposal_receipt',{requestKey:'missing'});
 assert.equal(observations.some(x=>x.subject==='trade-context:AAPL'&&x.ok),false);
 broken=false;await f.invoke('get_trade_context',{symbols:[]});await f.invoke('get_trade_context',{symbols:['MSFT']});
 assert.equal(observations.some(x=>x.subject==='trade-context:AAPL'&&x.ok),false);
 await f.invoke('get_trade_context',{symbols:['AAPL']});assert.ok(observations.some(x=>x.subject==='trade-context:AAPL'&&x.ok));
});

test('proposal failure after commit alerts once and exact replay recovers without extra card or push',async t=>{
 const observations=[];let journal,creates=0;
 const f=fixture(t,{onOperationalFailure:async value=>observations.push(value),onOperationalSuccess:async value=>observations.push(value),
  tradingFactory:async()=>({create:async(data,options)=>{creates++;await journal.createPendingOnce(data,{...options,now:NOW});throw Error('private post-commit failure');}})});
 journal=f.store;await f.enable();const input={requestKey:'monitored-lost-reply',payload:payload()};
 assert.equal(content(await f.invoke('create_trade_proposal',input)).status,503);
 assert.ok(observations.some(x=>x.subject==='trade-create'&&!x.ok));observations.length=0;
 assert.equal(content(await f.invoke('create_trade_proposal',input)).created,false);
 assert.ok(observations.some(x=>x.subject==='trade-create'&&x.ok));assert.equal(creates,1);assert.equal(f.pushes,0);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,1);
});

test('trade monitoring hook errors cannot change successful results and expected review rejection does not signal outage',async t=>{
 let failures=0;
 const f=fixture(t,{onOperationalFailure:async()=>{failures++;throw Error('private monitor failure');},onOperationalSuccess:async()=>{throw Error('private monitor failure');}});
 await f.enable();assert.equal((await f.invoke('get_trade_context',{symbols:['AAPL']})).result.isError,false);
 const result=await decode(await f.handle(request(call('create_trade_proposal',{requestKey:'missing-proof',payload:payload()})),f.env));
 assert.equal(content(result).status,409);assert.equal(failures,0);assert.doesNotMatch(JSON.stringify(result),/private monitor failure/);
});
test('receipt-storage and market-tool failures propagate through the full MCP handler into distinct health scopes',async t=>{
 const observations=[],f=fixture(t,{onOperationalFailure:async value=>observations.push(value),onOperationalSuccess:async value=>observations.push(value)});await f.enable();
 const original=f.db.prepare.bind(f.db);let broken=true;
 f.db.prepare=sql=>{if(broken&&sql.includes('FROM claude_trade_receipts'))throw Error('private receipt database failure');return original(sql);};
 assert.equal(content(await f.invoke('get_trade_proposal_receipt',{requestKey:'missing'})).status,503);
 assert.ok(observations.some(x=>x.subject==='trade-receipt'&&x.ok===false));broken=false;
 assert.equal(content(await f.invoke('get_trade_proposal_receipt',{requestKey:'missing'})).found,false);
 assert.ok(observations.some(x=>x.subject==='trade-receipt'&&x.ok===true));
 // No market credentials exist in this fixture, so failure precedes all IO.
 assert.equal(content(await f.invoke('get_market_data',{symbols:['SPY']})).status,503);
 assert.ok(observations.some(x=>x.subject==='market-data.tool'&&x.ok===false));
 assert.doesNotMatch(JSON.stringify(observations),/private|database/);
});
test('new MCP proposals need fresh symbol coverage but legacy exact receipts remain replayable',async t=>{
 const f=fixture(t);await f.enable();
 const invoke=async args=>decode(await f.handle(request(call('create_trade_proposal',args)),f.env));
 const missing={requestKey:'no-context',payload:payload()};
 assert.equal(content(await invoke(missing)).status,409);assert.equal(f.creates,0);
 const legacy={requestKey:'legacy-receipt',payload:payload({rationale:'Original old receipt.'})};
 const original=await f.store.createPendingOnce(legacy.payload,{requestKey:legacy.requestKey,requestHash:await hashTradeProposalPayload(legacy.payload),now:NOW});
 const replay=content(await invoke(legacy));assert.equal(replay.created,false);assert.equal(replay.receipt.id,original.intent.id);assert.equal(f.pushes,0);
 for(const [symbol,time] of [['MSFT',NOW],['AAPL',NOW-600001]]){
  const proof=await mintProof(f.db,scope,symbol,time);
  const invalid=await invoke({requestKey:'coverage-'+symbol+time,contextReceiptId:proof.contextReceiptId,payload:payload({rationale:'New proof validation.'})});
  assert.equal(content(invalid).status,409);
 }
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,1);
});
test('changing only the context receipt cannot refresh an existing request key',async t=>{
 const f=fixture(t);await f.enable();
 const first=await mintProof(f.db,scope,'AAPL',NOW),second=await mintProof(f.db,scope,'AAPL',NOW);
 const input={requestKey:'same-economics-new-proof',contextReceiptId:first.contextReceiptId,payload:payload()};
 assert.equal((await f.invoke('create_trade_proposal',input)).result.isError,false);
 const conflict=await f.invoke('create_trade_proposal',{...input,contextReceiptId:second.contextReceiptId});
 assert.equal(content(conflict).status,409);assert.equal(f.pushes,1);
});

test('existing bearer retains only research and run-receipt tools without owner opt-in and never constructs trading service', async t => {
  const f = fixture(t);
  assert.equal((await f.tools()).length, 5);
  await f.enable(0); assert.equal((await f.tools()).length, 5);
  const attempted = await f.invoke('create_trade_proposal', { requestKey: 'first', payload: payload() });
  assert.ok(attempted.error || attempted.result?.isError);
  assert.equal(f.factoryCalls, 0); assert.equal(f.creates, 0);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 0);
});

test('explicit opt-in adds only read context/market data, pending-proposal and receipt tools', async t => {
  const f = fixture(t); await f.enable();
  const tools = await f.tools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['complete_research_run','create_research_draft', 'create_trade_proposal',
    'get_market_data','get_pair_signals','get_research_draft_status', 'get_research_policy', 'get_trade_context', 'get_trade_proposal_receipt','start_research_run']);
  assert.equal(f.factoryCalls, 0);
  const create = tools.find(tool => tool.name === 'create_trade_proposal');
  assert.equal(create.annotations.readOnlyHint, false); assert.equal(create.annotations.idempotentHint, true);
  assert.equal(create.inputSchema.additionalProperties, false);
  for (const name of ['approve_trade', 'execute_trade', 'activate_trading', 'enable_trade_access', 'decide']) {
    const result = await f.invoke(name); assert.ok(result.error || result.result?.isError);
  }
  assert.equal(f.factoryCalls, 0);
});

test('context output strips internal identifiers and secrets while exposing bounded holdings, quotes and policy', async t => {
  const f = fixture(t); await f.enable();
  const result = await f.invoke('get_trade_context', { symbols: ['AAPL'] });
  assert.equal(result.result.isError, false);
  const output = content(result);
  assert.equal(output.canExecute, false); assert.equal(output.cash, '500.00'); assert.equal(output.positions[0].qty, '0.5');
  assert.equal(output.quotes[0].symbol, 'AAPL'); assert.equal(output.limits.grossPercent, 80);
  assert.doesNotMatch(JSON.stringify(output), /private-account-identifier|private-context-secret|private-quote-secret|accountId/);
});

test('proposal creation is durable and idempotent, returns only a receipt and pushes once', async t => {
  const f = fixture(t); await f.enable();
  const input = { requestKey: 'claude-request-1', payload: payload() };
  const first = content(await f.invoke('create_trade_proposal', input));
  assert.equal(first.created, true); assert.equal(first.receipt.requestKey, input.requestKey);
  assert.equal(Date.parse(first.receipt.expiresAt)-Date.parse(first.receipt.createdAt),5400000);
  assert.equal(first.receipt.canExecute, false); assert.equal(first.notification.accepted, 1);
  assert.doesNotMatch(JSON.stringify(first), /private-account-identifier|rationale|approval|reviewerId|brokerOrderId/);
  const second = content(await f.invoke('create_trade_proposal', input));
  assert.equal(second.created, false); assert.deepEqual(second.receipt, first.receipt); assert.equal(f.pushes, 1);
  assert.equal(f.creates, 1);
  const status = content(await f.invoke('get_trade_proposal_receipt', { requestKey: input.requestKey }));
  assert.deepEqual(status, { found: true, receipt: first.receipt });
  const intent = await f.store.getIntent(first.receipt.id, { now: NOW });
  assert.equal(intent.state, 'PENDING'); assert.equal(intent.approval, null);
});

test('MCP replay and receipt lookup preserve persisted fifteen-minute tickets after the one-hour upgrade',async t=>{
 const f=fixture(t,{now:()=>NOW+20*60000});await f.enable();
 const item=await seedLegacyPending(f.db,scope,payload(),NOW),requestKey='legacy-fifteen-minute',contextReceiptId=item.evidence.contextReceiptId;
 const requestHash=await hashTradeProposalPayload(payload(),contextReceiptId);
 await f.db.prepare('INSERT INTO claude_trade_receipts(owner,account_id,mode,request_key,payload_hash,intent_id) VALUES(?,?,?,?,?,?)').bind(scope.owner,scope.accountId,scope.mode,requestKey,requestHash,item.id).run();
 const replay=content(await f.invoke('create_trade_proposal',{requestKey,contextReceiptId,payload:payload()}));
 assert.equal(replay.created,false);assert.equal(replay.receipt.id,item.id);assert.equal(replay.receipt.payloadHash,item.payloadHash);
 assert.equal(replay.receipt.expiresAt,new Date(NOW+900000).toISOString());
 const found=content(await f.invoke('get_trade_proposal_receipt',{requestKey}));assert.deepEqual(found.receipt,replay.receipt);
 assert.equal(f.creates,0);assert.equal(f.pushes,0);
});

test('concurrent identical MCP writes create one pending card and one notification', async t => {
  const f = fixture(t); await f.enable();
  const input = { requestKey: 'concurrent', payload: payload() };
  const results = await Promise.all(Array.from({ length: 4 }, () => f.invoke('create_trade_proposal', input)));
  assert.ok(results.every(result => result.result.isError === false));
  assert.equal(results.filter(result => content(result).created).length, 1);
  assert.equal(new Set(results.map(result => content(result).receipt.id)).size, 1);
  assert.equal(f.pushes, 1); assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 1);
});

test('same request key with changed content returns409; different key same pending content cannot duplicate it', async t => {
  const f = fixture(t); await f.enable();
  await f.invoke('create_trade_proposal', { requestKey: 'same-key', payload: payload() });
  for (const input of [{ requestKey: 'same-key', payload: payload({ risk: 'Changed risk.' }) },
    { requestKey: 'other-key', payload: payload() }]) {
    const result = await f.invoke('create_trade_proposal', input);
    assert.equal(result.result.isError, true); assert.equal(content(result).status, 409);
  }
  assert.equal(f.pushes, 1); assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 1);
});

test('unknown receipt and receipt replay after human approval reveal no approval or order authority', async t => {
  const f = fixture(t); await f.enable();
  assert.deepEqual(content(await f.invoke('get_trade_proposal_receipt', { requestKey: 'absent' })), { found: false, receipt: null });
  const input = { requestKey: 'after-human', payload: payload() }, first = content(await f.invoke('create_trade_proposal', input));
  const item = await f.store.getIntent(first.receipt.id, { now: NOW });
  await f.store.decideExplicit(item.id, { payloadHash: item.payloadHash, reviewerId: 'owner', decision: 'approve', now: NOW + 1 });
  const again = content(await f.invoke('create_trade_proposal', input));
  assert.deepEqual(again.receipt, first.receipt); assert.equal(again.created, false);
  assert.equal((await f.store.getIntent(item.id, { now: NOW + 1 })).state, 'APPROVED');
  assert.equal(f.creates, 1); assert.equal(f.pushes, 1);
});

test('revoked access removes tools and blocks new context, creation and receipt lookup', async t => {
  const f = fixture(t); await f.enable();
  await f.invoke('create_trade_proposal', { requestKey: 'created-before-revocation', payload: payload() });
  await f.enable(0); const before = f.factoryCalls;
  assert.equal((await f.tools()).length, 5);
  for (const [name, args] of [['get_trade_context', { symbols: [] }],
    ['create_trade_proposal', { requestKey: 'new', payload: payload() }],
    ['get_trade_proposal_receipt', { requestKey: 'created-before-revocation' }]]) {
    const result = await f.invoke(name, args); assert.ok(result.error || result.result?.isError);
  }
  assert.equal(f.factoryCalls, before);
});

test('strict input denies approval, account, policy, digest injection, malformed sources and unbounded symbol reads', async t => {
  const f = fixture(t); await f.enable();
  for (const input of [
    { requestKey: 'key', requestHash: 'a'.repeat(64), payload: payload() },
    { requestKey: 'key', enabled: true, payload: payload() },
    { requestKey: 'key', payload: payload({ approval: { decision: 'approve' } }) },
    { requestKey: 'key', payload: payload({ accountId: 'other' }) },
    { requestKey: 'key', payload: payload({ policyVersion: 'fake' }) },
    { requestKey: 'key', payload: payload({ sources: [{ title: 'Bad', url: 'http://localhost/' }] }) },
    { requestKey: 'x'.repeat(81), payload: payload() }
  ]) { const result = await f.invoke('create_trade_proposal', input); assert.ok(result.error || result.result?.isError); }
  for (const symbols of [['AAPL', 'AAPL'], ['AAPL', 'MSFT', 'NVDA', 'AMD', 'TSLA', 'META']]) {
    const result = await f.invoke('get_trade_context', { symbols }); assert.ok(result.error || result.result?.isError);
  }
  assert.equal(f.creates, 0); assert.equal(f.pushes, 0);
});

test('notification failure preserves successful creation and never repeats a push on retry', async t => {
  let attempts = 0;
  const f = fixture(t, { onTradeCreated: async () => { attempts++; throw new Error('private-notification-secret'); } });
  await f.enable(); const input = { requestKey: 'push-failure', payload: payload() };
  const first = await f.invoke('create_trade_proposal', input);
  assert.equal(first.result.isError, false); assert.equal(content(first).notification.unavailable, true);
  assert.doesNotMatch(JSON.stringify(first), /private-notification-secret/);
  await f.invoke('create_trade_proposal', input); assert.equal(attempts, 1);
});

test('a lost response after atomic commit is recovered by receipt without creating another card', async t => {
  let journal, creates = 0;
  const f = fixture(t, { tradingFactory: async () => ({ create: async (data, options) => {
    creates++; await journal.createPendingOnce(data, { ...options, now: NOW });
    throw new Error('private response failure after commit');
  } }) });
  journal = f.store; await f.enable();
  const input = { requestKey: 'lost-response', payload: payload() };
  const first = await f.invoke('create_trade_proposal', input);
  assert.equal(first.result.isError, true); assert.equal(content(first).status, 503);
  assert.doesNotMatch(JSON.stringify(first), /private response failure/);
  const recovered = content(await f.invoke('create_trade_proposal', input));
  assert.equal(recovered.created, false); assert.equal(creates, 1);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 1);
  assert.deepEqual(content(await f.invoke('get_trade_proposal_receipt', { requestKey: input.requestKey })).receipt, recovered.receipt);
});

test('revocation after registration still blocks the saved handler before factory access', async t => {
  const f = fixture(t); await f.enable();
  const tools = new Map(); let calls = 0;
  await registerTradeTools({ registerTool(name, _definition, handler) { tools.set(name, handler); } }, {
    env: f.env, now: () => NOW, tradingFactory: () => { calls++; assert.fail('Revoked access reached the factory'); }
  });
  await f.enable(0);
  const output = await tools.get('get_trade_context')({ symbols: [] });
  assert.equal(output.isError, true); assert.equal(output.structuredContent.status, 403); assert.equal(calls, 0);
});

test('pending-cap rejection leaves no orphan receipt and receipt lookup cannot cross account bindings', async t => {
  const f = fixture(t); await f.enable();
  for (let i = 0; i < 20; i++) {
    const saved = await f.invoke('create_trade_proposal', { requestKey: `bounded-${i}`, payload: payload({ rationale: `Distinct synthetic fixture ${i}.` }) });
    assert.equal(saved.result.isError, false);
  }
  const blocked = await f.invoke('create_trade_proposal', { requestKey: 'bounded-21', payload: payload({ rationale: 'Twenty-first fixture.' }) });
  assert.equal(blocked.result.isError, true); assert.equal(content(blocked).status, 429);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n, 20);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM claude_trade_receipts').first()).n, 20);
  f.env.ALPACA_EXPECTED_ACCOUNT_ID = 'different-private-account';
  assert.deepEqual(content(await f.invoke('get_trade_proposal_receipt', { requestKey: 'bounded-0' })), { found: false, receipt: null });
});
test('default trade drafting guard refuses omitted leases before any account read',async t=>{
 const db=database();t.after(()=>db.close());await db.prepare('INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES(?,?,?)').bind('owner',1,NOW).run();
 const registered=new Map();await registerTradeTools({registerTool(name,meta,callback){registered.set(name,{meta,callback});}},{env:{DB:db,ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:scope.accountId},now:()=>NOW,tradingFactory:()=>assert.fail('Unleased access read private data')});
 const response=await registered.get('get_trade_context').callback({symbols:['AAPL']});
 assert.equal(response.isError,true);assert.equal(response.structuredContent.status,400);
});

test('a protect card is refused, and unadvertised, while the account runs unhedged',async t=>{
 // The owner chose unhedged on 2026-12-10. The research bot kept proposing
 // protect cards anyway, because this tool's own description told it to -- and
 // each approved one armed a GTC stop, which makes the broker report
 // qty_available 0 and leaves the holding unsellable. KO was reserved that way
 // on 2026-12-11. Proposing a new stop now contradicts a standing decision and
 // creates the exact block the owner asked to be rid of.
 const f=fixture(t,{env:{AUTOMATIC_PROTECTION_ENABLED:'false'}});await f.enable();
 const created=await f.invoke('create_trade_proposal',{requestKey:'protect-unhedged-1',payload:{
   protect:{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false},
   rationale:'The holding carries no stop.',risk:'A stop is not a guaranteed fill.',
   sources:[{title:'Source fixture',url:'https://www.sec.gov/newsroom'}]}});
 assert.equal(created.result.isError,true,JSON.stringify(created));
 assert.equal(f.creates,0,'nothing reaches the journal');
 assert.match(JSON.stringify(created),/not accepted/,'and the refusal says why');

 // A buy is unaffected: this gates the protect shape only, not trading.
 const buy=await f.invoke('create_trade_proposal',{requestKey:'buy-unhedged-1',payload:payload()});
 assert.equal(buy.result.isError,false,JSON.stringify(buy));
 assert.equal(f.creates,1,'the buy still goes through');
});

test('a buy carrying its own stop is refused while the account runs unhedged',async t=>{
 // Gating the protect shape alone left this open, and it showed up live within
 // two hours: card 9a3d91de, BUY 1 PG at 173.15 with a 168.20/181.50 exit pair,
 // over a PG share an older stop had already reserved. Approving it would have
 // left two PG shares unsellable. The owner's decision was to cancel stops AND
 // stop creating them; a buy that arrives wearing one rebuilds the block one
 // share at a time.
 const f=fixture(t,{env:{AUTOMATIC_PROTECTION_ENABLED:'false'}});await f.enable();
 const withStop={...payload(),protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}};
 const blocked=await f.invoke('create_trade_proposal',{requestKey:'buy-with-stop-1',payload:withStop});
 assert.equal(blocked.result.isError,true,JSON.stringify(blocked));
 assert.equal(f.creates,0,'nothing reaches the journal');
 assert.match(JSON.stringify(blocked),/must not carry a stop or exit pair/);

 // An exit pair is the same refusal, not a loophole.
 const pair={...payload(),protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false,takeProfitPrice:'120.00'}};
 const blockedPair=await f.invoke('create_trade_proposal',{requestKey:'buy-with-pair-1',payload:pair});
 assert.equal(blockedPair.result.isError,true,JSON.stringify(blockedPair));
 assert.equal(f.creates,0);

 // The same order without protection is accepted: this gates the stop, not the trade.
 const bare=await f.invoke('create_trade_proposal',{requestKey:'buy-bare-1',payload:payload()});
 assert.equal(bare.result.isError,false,JSON.stringify(bare));
 assert.equal(f.creates,1,'the unprotected buy goes through');
});

test('a short is the exception: it must carry its buy-stop even while longs run unhedged',async t=>{
 // The unhedged decision was made for longs, whose worst case is zero. A
 // short's is not, so its stop is mandatory and the refusal above must not
 // strip it -- and a short without one must not get through either.
 const f=fixture(t,{env:{AUTOMATIC_PROTECTION_ENABLED:'false'}});await f.enable();
 const order={...payload().order,side:'short',qty:'2'};
 const bare=await f.invoke('create_trade_proposal',{requestKey:'short-bare-1',payload:{...payload(),order}});
 assert.equal(bare.result.isError,true,JSON.stringify(bare));
 assert.equal(f.creates,0,'a short without its stop never reaches the journal');
 const limit=Number(order.limitPrice),stopPrice=(Math.ceil(limit*1.03*100)/100).toFixed(2);
 const covered=await f.invoke('create_trade_proposal',{requestKey:'short-stop-1',payload:{...payload(),order,protection:{type:'stop',stopPrice,timeInForce:'gtc',extendedHours:false}}});
 assert.equal(covered.result.isError,false,JSON.stringify(covered));
 assert.equal(f.creates,1,'the protected short goes through');
 // A cover is a closing buy and carries no stop, like a sell.
 const cover=await f.invoke('create_trade_proposal',{requestKey:'cover-stop-1',payload:{...payload(),order:{...order,side:'cover'},protection:{type:'stop',stopPrice,timeInForce:'gtc',extendedHours:false}}});
 assert.equal(cover.result.isError,true,JSON.stringify(cover));
});

test('a buy may still carry a stop while protection is mandated',async t=>{
 // The refusal must key off the flag, not the field: with a mandate in force a
 // buy is REQUIRED to carry one, so a blanket ban would block all buying.
 const f=fixture(t,{env:{AUTOMATIC_PROTECTION_ENABLED:'true'}});await f.enable();
 // Whole shares: a protected buy cannot be fractional, since the protective
 // journal counts coverage in integer ranges.
 const withStop=payload({order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},
   protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}});
 const created=await f.invoke('create_trade_proposal',{requestKey:'buy-with-stop-mandated',payload:withStop});
 assert.equal(created.result.isError,false,JSON.stringify(created));
 assert.equal(f.creates,1);
});

test('the tool stops advertising protect cards when protection is off',async t=>{
 // The description is what the model reads. Refusing the payload without
 // retracting the instruction burns a research slot on a card that cannot be
 // created, and the slot is the scarce thing.
 const seen=new Map();
 for(const flag of ['true','false']){
  const db=database();t.after(()=>db.close());
  // Registration is skipped entirely unless the owner has enabled drafts.
  await db.prepare('INSERT INTO claude_trade_access(owner,enabled,updated_at) VALUES(?,?,?)').bind('owner',1,NOW).run();
  await registerTradeTools({registerTool(name,meta){seen.set(`${name}:${flag}`,meta.description);}},
   {env:{DB:db,ALPACA_READ_MODE:'live',ALPACA_EXPECTED_ACCOUNT_ID:scope.accountId,AUTOMATIC_PROTECTION_ENABLED:flag},
    now:()=>NOW,tradingFactory:()=>assert.fail('registration must not read private data')});
 }
 assert.match(seen.get('create_trade_proposal:true'),/send protect to put a stop on shares ALREADY HELD/);
 assert.doesNotMatch(seen.get('create_trade_proposal:false'),/send protect to put a stop on shares ALREADY HELD/);
 assert.match(seen.get('create_trade_proposal:false'),/NOT accepted on this account/);
 assert.match(seen.get('create_trade_proposal:false'),/do not treat coverage none .* as a problem to fix/);
 // The exit-pair instruction is retracted on the same flag, for the same reason.
 assert.match(seen.get('create_trade_proposal:true'),/supply protection.takeProfitPrice to attach a one-cancels-other exit pair/);
 assert.doesNotMatch(seen.get('create_trade_proposal:false'),/supply protection.takeProfitPrice/);
 assert.match(seen.get('create_trade_proposal:false'),/Do NOT send protection with an order/);
});

test('Claude can draft a protect-a-holding card, and only in the exact accepted shape',async t=>{
 const f=fixture(t);await f.enable();
 const protectPayload=change=>({protect:{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false,...change},
   rationale:'The holding carries no stop.',risk:'A stop is not a guaranteed fill.',
   sources:[{title:'Source fixture',url:'https://www.sec.gov/newsroom'}]});
 const created=await f.invoke('create_trade_proposal',{requestKey:'protect-aapl-1',payload:protectPayload()});
 assert.equal(created.result.isError,false,JSON.stringify(created));
 assert.equal(content(created).created,true);
 assert.equal(f.creates,1);
 const saved=JSON.parse((await f.db.prepare('SELECT payload FROM trade_intents').first()).payload);
 assert.deepEqual(saved.protect,{symbol:'AAPL',qty:'6',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false});
 assert.equal(Object.hasOwn(saved,'order'),false);
 // The schema is the first gate, and these shapes must die on it rather than
 // deeper: fractional shares the protective journal cannot count, a stop that
 // could rest outside the regular session, and a card pretending to be both
 // kinds at once. A schema rejection carries no result body at all, whereas the
 // payload validator answers with a status and a sentence -- so asserting the
 // absence is what pins the refusal to the boundary, where the model is told
 // which field is wrong instead of just being told no.
 let key=0;
 for(const bad of [protectPayload({qty:'6.5'}),protectPayload({qty:'0'}),protectPayload({qty:'06'}),
   protectPayload({timeInForce:'day'}),protectPayload({extendedHours:true}),protectPayload({symbol:'aapl'}),
   {...protectPayload(),order:payload().order},{...protectPayload(),restUntil:new Date(NOW+86400000).toISOString()},
   {...protectPayload(),protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}]){
  const rejected=await f.invoke('create_trade_proposal',{requestKey:`protect-bad-${key++}`,payload:bad});
  assert.equal(rejected.result.isError,true,JSON.stringify(bad));
  assert.equal(rejected.result.structuredContent,undefined,JSON.stringify(bad));
 }
 // And one the schema allows but the reviewed terms do not, to show the second
 // gate still answers in its own voice.
 const narrow=await f.invoke('create_trade_proposal',{requestKey:'protect-narrow',payload:protectPayload({takeProfitPrice:'90.50'})});
 assert.equal(narrow.result.structuredContent.status,400);
 assert.match(narrow.result.structuredContent.error,/must span at least 3%/);
 assert.equal(f.creates,1);
 assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM trade_intents').first()).n,1);
});

test('the proposal tool tells Claude when a protect card is the right card',async t=>{
 const f=fixture(t);await f.enable();
 const tool=(await f.tools()).find(item=>item.name==='create_trade_proposal');
 // Without this the capability exists and is never reached: the model has no
 // other way to learn that an unprotected holding has a remedy.
 assert.match(tool.description,/shares ALREADY HELD/);
 assert.match(tool.description,/coverage none or partial/);
 assert.match(tool.description,/2% below the current bid/);
 assert.match(tool.description,/protectionReady is false/);
});
