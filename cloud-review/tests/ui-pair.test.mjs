import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {normalizeManualOrder} from '../src/manual-order.mjs';

const originalSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const markup = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
// Node cannot resolve a browser's absolute module URL. Replace only that
// external dependency boundary; the application's event/control flow is real.
const browserImport = "import('/vendor/passkeys.js')";
assert.equal(originalSource.split(browserImport).length - 1, 1);
// The browser loads review-contract.js as a real module. This VM evaluates
// app.js as a classic script, so inline that one module the way an import
// would, rather than letting the test diverge from what ships.
const contractImport = /^import \{[^}]*\} from '\.\/review-contract\.js';\n/;
assert.match(originalSource, contractImport, 'app.js must import the shared contract, never re-inline its constants');
const contractSource = readFileSync(new URL('../public/review-contract.js', import.meta.url), 'utf8').replaceAll(/^export /gm, '');
const source = contractSource + '\n' + originalSource.replace(contractImport, '').replace(browserImport, '__loadPasskeyModule()');

class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.className = '';
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.events = new Map();
    this.attributes = new Map();
    this.classList = { toggle() {} };
  }
  append(...children) {
    for (const child of children) { child.parent = this; this.children.push(child); }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...children);
  }
  style = {};
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  // The desk opens the disclosure around anything that needs an owner decision
  // by walking up from the panel, so the fake DOM has to support that walk or
  // that line ships untested -- which is how a dead cancel button got through.
  closest(selector) {
    for (let node = this; node; node = node.parent) {
      if (node.tagName === selector.toUpperCase()) return node;
      if (selector.startsWith('.') && node.className.split(' ').includes(selector.slice(1))) return node;
    }
    return null;
  }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { this.focused = true; }
  set innerHTML(_value) { throw new Error('Untrusted report content must not use innerHTML'); }
  addEventListener(name, callback) { this.events.set(name, callback); }
}

const researchReport = (id = 'c9d269f9-f542-422b-877f-867932adcc18') => ({
  id, mode: 'research', title: 'Private research sentinel', report: 'Research body sentinel',
  asOf: new Date().toISOString(), createdAt: new Date().toISOString(),
  sources: [{ title: 'Company filing', url: 'https://www.sec.gov/example-filing', publishedAt: new Date().toISOString() }],
});

const brokerSnapshot = () => ({
  configured: true, mode: 'live', executionEnabled: false, checkedAt: '2026-11-16T15:30:00.000Z',
  account: { status: 'ACTIVE', currency: 'USD', cash: '1234.56', equity: '7890.12', tradingBlocked: false, accountBlocked: false, daytradeCount: 0 },
  positionsCount: 3, openOrdersCount: 2, marketOpen: true,
});

const tradingStatus = (overrides = {}) => ({
  configured:true, enabled:true, mode:'live', accountLabel:'Existing Alpaca live account',
  policyVersion:'cash-only-v1', blockReasons:[], requiresCashOnlyActivation:false, protectionRequired:true,
  limits:{grossPercent:80,namePercent:5,sectorPercent:25}, checkedAt:new Date().toISOString(), ...overrides
});
const contextEvidence = (issued = Date.now()-1000, overrides = {}) => ({
  version:1,contextReceiptId:'6e73ee37-7b3b-4f48-8e4a-bfd85777f6c8',contextHash:'c'.repeat(64),
  issuedAt:new Date(issued).toISOString(),createBefore:new Date(issued+120000).toISOString(),validUntil:new Date(issued+900000).toISOString(),
  symbols:['AAPL'],quotesAsOf:[{symbol:'AAPL',timestamp:new Date(issued).toISOString()}],sourceVerification:'unverified',...overrides
});
const healthStatus = (overrides = {}) => ({
  checkedAt:new Date().toISOString(),monitoringStartedAt:new Date().toISOString(),healthy:true,lastCronAt:new Date().toISOString(),
  observations:[],incidents:[],researchRuns:[],lastPush:null,...overrides
});
const tradeIntent = (overrides = {}) => ({
  id:'c1b92fa2-36d4-49f4-a124-e44c3a8f2e89', mode:'live', policyVersion:'cash-only-v1',
  origin:'manual', payloadHash:'b'.repeat(64), state:'PENDING', createdAt:new Date().toISOString(),
  expiresAt:new Date(Date.now()+900000).toISOString(), updatedAt:new Date().toISOString(),
  payload:{order:{symbol:'AAPL',side:'sell',qty:'0.125',limitPrice:'100.00',timeInForce:'day'},
    rationale:'Private trade rationale',risk:'Private trade risk',sources:[{title:'Company filing',url:'https://www.sec.gov/newsroom'}]},
  evidence:contextEvidence(),filledQty:0, remainingQty:0, reservedCash:0, brokerStatus:null, brokerOrderId:null,
  clientOrderId:null, dispatchStartedAt:null, reason:null, approval:null, ...overrides
});

// Holdings render as one scrollable table: each position is a <tbody>, whose
// first row is the summary line and whose second row holds the detail panel.
const holdingCards=h=>descendants(h.elements.get('holdings-list')).filter(node=>node.className==='holding-card');
const holdingPrimary=card=>descendants(card.children[0]).map(node=>node.textContent).join(' ');
const holdingsHeader=h=>descendants(h.elements.get('holdings-list')).filter(node=>node.tagName==='THEAD').flatMap(descendants).map(node=>node.textContent).join(' ');

function tradeNodes(h){return [...descendants(h.elements.get('trade-intents')),...descendants(h.elements.get('claude-intents'))];}

function descendants(element) {
  return [element, ...element.children.flatMap(descendants)];
}

async function makeHarness({ enrolled = false, authenticated = false, fragment = '', query = `?trade=${tradeIntent().id}`, reports = [], broker = { configured: false, executionEnabled: false }, push = null, intents = [], executionAudits = [], trading = tradingStatus({configured:false,enabled:false}), session, quotes = null } = {}) {
  const elements = new Map();
  const requests = [];
  const replacements = [];
  const storageCalls = [];
  const documentEvents = new Map();
  const windowEvents = new Map();
  const nativeCalls = { imports: 0, registration: 0, authentication: 0 };
  const backend = { enrolled, authenticated, reports, broker, intents, executionAudits, trading, session, quotes, health:healthStatus(), private401: false, ceremonyError: null, researchFailure: null, brokerFailure: null };
  const pushCalls = [];
  const subscription = { options:{applicationServerKey:Uint8Array.from(Buffer.from('test-public-key')).buffer}, toJSON: () => ({ endpoint: 'https://push.example/private-device-sentinel', keys: { auth: 'private-push-key-sentinel', p256dh: 'private-encryption-sentinel' } }) };
  const pushState = { standalone: true, permission: 'default', subscription: null, result: { accepted: 1, failed: 0, removed: 0 }, ...push };
  const notification = {
    get permission() { return pushState.permission; },
    requestPermission() {
      pushCalls.push('permission');
      pushState.onPermission?.();
      if (pushState.permissionThrows) throw pushState.permissionThrows;
      return pushState.permissionPromise || Promise.resolve().then(() => {
        if (pushState.permissionError) throw pushState.permissionError;
        pushState.permission = pushState.permissionResult || 'granted';
        return pushState.permission;
      });
    },
  };
  const registration = { active: {}, pushManager: {
    getSubscription: async () => { if (pushState.lookupError) throw pushState.lookupError; return pushState.subscription; },
    subscribe: async () => {
      pushCalls.push('subscribe');
      pushState.onSubscribe?.();
      if (pushState.subscribeError) throw pushState.subscribeError;
      pushState.subscription = subscription;
      return subscription;
    },
  } };
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        const el = new Element();
        el.hidden = /\bhidden(?:\s|>|=)/.test(markup.match(new RegExp(`<[^>]+id="${id}"[^>]*>`))?.[0] || '');
        elements.set(id, el);
      }
      return elements.get(id);
    },
    createElement: (tag) => new Element(tag),
    createElementNS: (_namespace,tag) => new Element(tag),
    querySelectorAll(selector) {
      const trades = [...descendants(this.getElementById('trade-intents')),...descendants(this.getElementById('claude-intents'))];
      if (selector === '[data-sell-symbol]') return descendants(this.getElementById('holdings-list')).filter(el=>el.tagName==='BUTTON'&&el.dataset.sellSymbol);
      if (selector === '[data-cover-symbol]') return descendants(this.getElementById('holdings-list')).filter(el=>el.tagName==='BUTTON'&&el.dataset.coverSymbol);
      if (selector === '.trade-actions button') return trades.filter((el) => el.tagName === 'BUTTON' && el.parent?.className === 'trade-actions');
      if (selector === '.order-controls button') return trades.filter((el) => el.tagName === 'BUTTON' && el.parent?.className === 'order-controls');
      if (selector === '.protection-actions button') return descendants(this.getElementById('protection-coverage')).filter(el=>el.tagName==='BUTTON'&&el.parent?.className==='protection-actions');
      if (selector === 'time[data-trade-expires]') return trades.filter((el) => el.tagName === 'TIME' && el.dataset.tradeExpires);
      if (selector === '[data-review-expires]') return trades.filter((el) => el.dataset.reviewExpires);
      if (selector === '.resting-expiry-input') return trades.filter((el) => el.className === 'resting-expiry-input');
      if (selector === '.approve-blocked') return trades.filter((el) => el.className === 'tiny-note approve-blocked');
      throw new Error(`Unexpected selector: ${selector}`);
    },
    addEventListener: (name, callback) => documentEvents.set(name, callback),
    visibilityState: 'visible',
  };
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => 'application/json' }, json: async () => body });
  const storage = { getItem(...args) { storageCalls.push(['get', ...args]); }, setItem(...args) { storageCalls.push(['set', ...args]); } };
  const context = vm.createContext({
    document, location: new URL(`https://review.example/${query}${fragment}`),
    history: { replaceState(_state, _unused, url) { replacements.push(url); } },
    URL, URLSearchParams, AbortController, Date, setTimeout, clearTimeout, atob, setInterval() {},
    confirm: message => { backend.confirmations=(backend.confirmations??[]).concat(message); return backend.confirmAnswer!==false; },
    localStorage: storage, sessionStorage: storage,
    console: { log() { throw new Error('UI must not log setup credentials'); }, error() { throw new Error('UI must not log setup credentials'); } },
    window: { isSecureContext: true, PublicKeyCredential: function () {}, matchMedia: () => ({ matches: Boolean(push && pushState.standalone) }), addEventListener: (name, callback) => windowEvents.set(name, callback), ...(push ? { PushManager: function () {}, Notification: notification } : {}) },
    navigator: { credentials: {}, ...(push ? { serviceWorker: {
      register: async () => { if (pushState.workerError) throw pushState.workerError; return registration; },
      ready: Promise.resolve(registration),
    } } : {}) },
    ...(push ? { Notification: notification } : {}),
    __loadPasskeyModule: async () => {
      nativeCalls.imports += 1;
      return {
        startRegistration: async (input) => { assert.ok(input.optionsJSON); nativeCalls.registration += 1; if (backend.ceremonyError) throw backend.ceremonyError; return { id: 'synthetic-credential' }; },
        startAuthentication: async (input) => { assert.ok(input.optionsJSON); nativeCalls.authentication += 1; if (backend.ceremonyError) throw backend.ceremonyError; return { id: 'synthetic-credential' }; },
      };
    },
    fetch: async (path, options) => {
      requests.push({ path, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body), credentials: options.credentials });
      if (path === '/api/auth/status') return backend.authStatusFailure ? reply(backend.authStatusFailure,{error:'Sign-in status is temporarily unavailable.'}) : reply(200, { enrolled: backend.enrolled, authenticated: backend.authenticated });
      if (path.startsWith('/api/auth/register/') && backend.expectedSetupToken && JSON.parse(options.body || '{}').setupToken !== backend.expectedSetupToken) return reply(403, { error: 'Setup code was not accepted' });
      if (path.endsWith('/options')) return reply(200, { challengeId: 'synthetic-challenge', options: { challenge: 'synthetic-challenge' } });
      if (path.endsWith('/verify')) { backend.enrolled = true; backend.authenticated = true; return reply(200, { ok: true }); }
      if (path === '/api/auth/logout' || path === '/api/auth/logout-all') { backend.authenticated = false; return reply(200, { ok: true }); }
      if (path === '/api/auth/passkeys/list') return reply(200,{credentials:[{id:'a'.repeat(43),createdAt:new Date().toISOString(),primary:true}],recoveryConfigured:true});
      if (path === '/api/auth/recovery/create') return reply(200,{ok:true,recoveryCode:'r'.repeat(43)});
      if (backend.private401) {
        const response = reply(401, { error: 'Session expired' });
        if (backend.private401Format === 'html') response.headers.get = () => 'text/html';
        if (backend.private401Format === 'malformed') response.json = async () => { throw new SyntaxError('Invalid JSON'); };
        return response;
      }
      if (path === '/api/session') return reply(200, backend.session === undefined ? { user: { name: 'Owner' }, vapidPublicKey: push ? 'dGVzdC1wdWJsaWMta2V5' : null } : backend.session);
      if (path === '/api/subscriptions') {
        pushState.onSave?.();
        return pushState.saveFailure ? reply(pushState.saveFailure, { error: 'private-endpoint-error-sentinel' }) : reply(200, { ok: true });
      }
      if (path === '/api/notifications/test') {
        pushState.onSend?.();
        return pushState.sendFailure ? reply(pushState.sendFailure, { error: 'private-test-error-sentinel' }) : reply(200, pushState.result);
      }
      if (/^\/api\/(?:proposals|demo)(?:\/|$)/.test(path)) throw new Error('The real review desk must not request demo endpoints');
      if(path.startsWith('/api/portfolio/history?range=')){
        const range=new URL('https://review.example'+path).searchParams.get('range');backend.onPortfolioHistory?.(range);
        if(backend.portfolioHistoryPromises?.[range])return reply(200,await backend.portfolioHistoryPromises[range]);
        return backend.portfolioHistoryFailure?reply(backend.portfolioHistoryFailure,{error:'Private portfolio sentinel'}):reply(200,backend.portfolioHistory?.[range]??portfolioHistorySnapshot(range));
      }
      if(path.startsWith('/api/holdings/history?range=')){
        const range=new URL('https://review.example'+path).searchParams.get('range');backend.onHoldingHistory?.(range);
        if(backend.holdingHistoryPromises?.[range])return reply(200,await backend.holdingHistoryPromises[range]);
        return backend.holdingHistoryFailure?reply(backend.holdingHistoryFailure,{error:'Private history sentinel'}):reply(200,backend.holdingHistory?.[range]??holdingHistorySnapshot(range,backend.broker.positions?.map(p=>p.symbol)??[]));
      }
      if (/^\/api\/holdings\/[^/]+\/details$/.test(path)) {
        const symbol=decodeURIComponent(path.split('/')[3]);backend.onHoldingDetails?.(symbol);
        if(backend.holdingDetailsPromise)return reply(200,await backend.holdingDetailsPromise);
        return backend.holdingDetailsFailure ? reply(backend.holdingDetailsFailure,{error:'Private holding details sentinel'}) : reply(200,backend.holdingDetails?.[symbol]??holdingDetailSnapshot(symbol));
      }
      if (path === '/api/health') return backend.healthFailure ? reply(backend.healthFailure,{error:'Private health sentinel'}) : reply(200,backend.health);
      if (path.startsWith('/api/quotes')) return backend.quotes ? reply(200,backend.quotes) : reply(503,{error:'Quotes are unavailable.'});
      if (path === '/api/trade-intents') {
        if (options.method === 'POST') {
          backend.onTradeCreate?.();
          if (backend.tradePostError) throw backend.tradePostError;
          if (backend.tradeCreateFailure) return reply(backend.tradeCreateFailure.status,{error:backend.tradeCreateFailure.error});
          const intent = tradeIntent({payload:normalizeManualOrder(JSON.parse(options.body),{origin:'https://review.example.com'}),...backend.tradeCreateChanges});
          backend.intents = [intent];
          return reply(201,backend.tradeMalformedCreate ? {} : {intent,trading:backend.trading});
        }
        return backend.tradeFailure ? reply(backend.tradeFailure,{error:'Private trade backend sentinel'}) : reply(200,{intents:backend.intents,trading:backend.trading,protection:backend.protection,executionAudits:backend.executionAudits});
      }
      if (path === '/api/trading/activate') {
        if (backend.activationError) throw backend.activationError;
        if (backend.activationFailure) {
          const response=reply(backend.activationFailure,backend.activationFailureBody ?? {error:'Private activation sentinel'});
          if (backend.activationFailureFormat==='html') response.headers.get=()=> 'text/html';
          if (backend.activationFailureFormat==='malformed') response.json=async()=>{throw new SyntaxError('Private activation parse sentinel');};
          return response;
        }
        backend.trading = tradingStatus();
        return reply(200,{trading:backend.trading});
      }
      if (path === '/api/trading/claude-access') {
        if (backend.claudeAccessFailure) {
          const response=reply(backend.claudeAccessFailure,backend.claudeAccessFailureBody ?? {error:'Private Claude access sentinel'});
          if (backend.claudeAccessFailureFormat==='html') response.headers.get=()=> 'text/html';
          if (backend.claudeAccessFailureFormat==='malformed') response.json=async()=>{throw new SyntaxError('Private Claude parsing sentinel');};
          return response;
        }
        backend.trading = {...backend.trading,claudeDraftsEnabled:JSON.parse(options.body).enabled};
        return reply(200,{trading:backend.trading});
      }
      if(path==='/api/trading/pause'){
        const {paused}=JSON.parse(options.body);backend.trading={...backend.trading,paused,enabled:!paused};return reply(200,{trading:backend.trading});
      }
      if(path==='/api/trading/cancel-broker-stop'){
        const sent=JSON.parse(options.body);backend.brokerStopCancels=(backend.brokerStopCancels??[]).concat([sent]);
        return reply(200,{symbol:sent.symbol,brokerStop:{id:sent.brokerOrderId,status:'canceled'},cancel:{requested:true,confirmed:backend.brokerStopConfirmed!==false},trading:backend.trading});
      }
      if(path.endsWith('/cancel-protection')){
        const child=backend.protection.reviewedChildren[0];
        return reply(200,{intent:backend.protectionParent,protection:child,cancel:{requested:true,confirmed:false},trading:backend.trading});
      }
      if(/^\/api\/trade-intents\/[a-f0-9-]+\/(reconcile|recover|cancel)$/.test(path)){
        backend.onTradeControl?.(path,JSON.parse(options.body));
        return reply(200,{intent:backend.intents[0],audit:backend.tradeControlAudit??null,cancel:{requested:true,confirmed:false},trading:backend.trading});
      }
      if (/^\/api\/trade-intents\/[a-f0-9-]+\/decision$/.test(path)) {
        backend.onTradeDecision?.();
        if (backend.tradeDecisionError) throw backend.tradeDecisionError;
        if (backend.tradeConflict) return reply(409,{error:'Intent changed or expired'});
        const body = JSON.parse(options.body);
        const intent = {...backend.intents[0],state:body.decision==='decline'?'DECLINED':'ACKNOWLEDGED',...backend.tradeDecisionSavedPatch};
        backend.intents = [intent];
        return reply(200,{intent:{...intent,...backend.tradeDecisionPatch},trading:backend.trading});
      }
      if (path === '/api/research') return backend.researchFailure ? reply(backend.researchFailure, { error: 'Research temporarily unavailable' }) : reply(200, { reports: backend.reports });
      if (path === '/api/broker') {
        backend.onBrokerRead?.();
        const response = backend.brokerFailure ? reply(backend.brokerFailure, { error: 'Private broker error sentinel' }) : reply(200, backend.broker);
        if (backend.brokerFailureFormat === 'html') response.headers.get = () => 'text/html';
        if (backend.brokerFailureFormat === 'malformed') response.json = async () => { throw new SyntaxError('Private broker parsing sentinel'); };
        return response;
      }
      throw new Error(`Unexpected API request: ${path}`);
    },
  });
  vm.runInContext(source, context);
  async function settle() {
    for (let i = 0; i < 15; i += 1) {
      await new Promise(setImmediate);
      if (vm.runInContext('!state.loading && !state.authBusy && !state.busy && !state.preparingPush && Object.values(state.holdingDetails??{}).every(row=>!row.loading) && Object.values(state.holdingHistoryCache??{}).every(row=>!row.loading) && Object.values(state.portfolioHistoryCache??{}).every(row=>!row.loading)', context)) return;
    }
    throw new Error('UI operation did not settle');
  }
  await settle();
  return {
    elements, requests, replacements, storageCalls, nativeCalls, backend, context, documentEvents, windowEvents, pushState, pushCalls,
    settle, run: (code) => vm.runInContext(code, context),
    click: async (id) => { const el = document.getElementById(id); assert.equal(el.disabled, false, `${id} should be enabled`); el.events.get('click')(); await settle(); },
    text: () => [...elements.values()].flatMap(descendants).map((el) => el.textContent + el.value).join(' '),
    tradeButtons: () => document.querySelectorAll('.trade-actions button'),
    fillTrade: () => {
      const values = {symbol:'AAPL',side:'sell',qty:'0.125',limit:'100.00'};
      for (const [key,value] of Object.entries(values)) document.getElementById('trade-'+key).value=value;
    },
  };
}

// Stubs: the pair tests never read history or holding detail, but the harness
// routes reference these helpers.
function holdingDetailSnapshot() { throw new Error('not used by pair tests'); }
function holdingHistorySnapshot() { throw new Error('not used by pair tests'); }
function portfolioHistorySnapshot() { throw new Error('not used by pair tests'); }

const PARENT_ID = 'a1b92fa2-36d4-49f4-a124-e44c3a8f2e01';
const pairPayload = (kind = 'entry', rationale = 'Spread is wide versus its history') => ({
  pair: { kind, watchlistId: 'XOM-CVX', ...(kind === 'entry' ? { signal: { z: '2.31', asOf: new Date().toISOString() } } : {}),
    legs: kind === 'entry'
      ? [{ order: { symbol: 'XOM', side: 'short', qty: '3', limitPrice: '115.20', timeInForce: 'ioc' },
           protection: { type: 'stop', stopPrice: '117.60', timeInForce: 'gtc', extendedHours: false } },
         { order: { symbol: 'CVX', side: 'buy', qty: '2.1', limitPrice: '155.40', timeInForce: 'day' } }]
      : [{ order: { symbol: 'XOM', side: 'cover', qty: '3', limitPrice: '110.00', timeInForce: 'ioc' } },
         { order: { symbol: 'CVX', side: 'sell', qty: '2.1', limitPrice: '150.00', timeInForce: 'day' } }] },
  rationale, risk: 'The spread can keep widening', sources: [{ title: 'Filing', url: 'https://www.sec.gov/newsroom' }]
});
const pairEvidence = () => { const t = Date.now() - 1000, at = new Date(t).toISOString();
  return contextEvidence(t, { symbols: ['CVX', 'XOM'], quotesAsOf: [{ symbol: 'CVX', timestamp: at }, { symbol: 'XOM', timestamp: at }] }); };
const pairParent = (overrides = {}) => tradeIntent({ id: PARENT_ID, origin: 'claude', payload: pairPayload(),
  evidence: pairEvidence(), ...overrides });
const pairChild = (leg, overrides = {}) => {
  const p = pairPayload().pair.legs[leg - 1];
  return tradeIntent({ id: `b1b92fa2-36d4-49f4-a124-e44c3a8f2e0${leg}`, state: 'APPROVED', origin: 'claude',
    payload: { order: p.order, ...(p.protection ? { protection: p.protection } : {}), rationale: 'r', risk: 'k',
      sources: [{ title: 'Filing', url: 'https://www.sec.gov/newsroom' }], pairLeg: { pairId: PARENT_ID, leg, parentHash: 'b'.repeat(64) } },
    approval: null, ...overrides });
};
const open = (intents) => makeHarness({ enrolled: true, authenticated: true, trading: tradingStatus(), intents });

test('pair parent renders both legs and exactly one approve button', async () => {
  const h = await open([pairParent()]);
  const text = h.text();
  assert.match(text, /Pair trade: XOM \/ CVX/);
  assert.match(text, /Short 3 XOM @ \$115\.20 or better \(fill now or cancel\) \(stop \$117\.60\)/);
  assert.match(text, /Buy 2\.1 CVX @ \$155\.40 or better Total/, 'leg 2 is not fill-now-or-cancel');
  assert.match(text, /2\.3 standard deviations wide; bet is it narrows/);
  assert.match(text, /usually 1–4 weeks, closed by 20 trading days/);
  assert.match(text, /One tap approves both legs/);
  assert.match(text, /Spread is wide versus its history/);
  assert.equal(h.tradeButtons().filter(b => b.dataset.decision === 'approve').length, 1);
  assert.equal(h.tradeButtons().filter(b => b.dataset.decision === 'decline').length, 1);
  assert.equal(h.run('state.hiddenIntents'), 0);
});

test('approve posts the parent id and payloadHash', async () => {
  const h = await open([pairParent({ payloadHash: 'd'.repeat(64) })]);
  const approve = h.tradeButtons().find(b => b.dataset.decision === 'approve');
  assert.equal(approve.disabled, false);
  h.backend.onTradeDecision = () => {};
  approve.events.get('click')(); await h.settle();
  const decision = h.requests.find(r => r.path.endsWith('/decision'));
  assert.equal(decision.path, `/api/trade-intents/${PARENT_ID}/decision`);
  assert.deepEqual(decision.body, { decision: 'approve', payloadHash: 'd'.repeat(64) });
});

test('malicious rationale is text only, never markup', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const h = await open([pairParent({ payload: pairPayload('entry', evil) })]);
  // The fake Element throws on innerHTML, so merely rendering proves no markup path.
  assert.ok(h.text().includes(evil));
  const nodes = tradeNodes(h);
  assert.equal(nodes.some(n => n.tagName === 'IMG'), false);
});

test('children render as order rows with a leg tag and no decision buttons', async () => {
  const h = await open([pairParent({ state: 'APPROVED' }), pairChild(1), pairChild(2)]);
  assert.match(h.text(), /Pair leg 1\/2 of XOM-CVX/);
  assert.match(h.text(), /Pair leg 2\/2 of XOM-CVX/);
  assert.equal(h.tradeButtons().length, 0);
});

test('a refused pair leg never offers the fresh-data retry', async () => {
  const child = pairChild(2, { state: 'REJECTED', reason: 'PAIR_LEG1_INCOMPLETE' });
  const h = await open([pairParent({ state: 'APPROVED' }), child]);
  assert.equal(h.run('document.querySelectorAll(".order-controls button").some(b=>b.dataset.retryBlocked==="1")'), false);
  assert.match(h.text(), /Short leg didn't fully fill, so the buy leg was not sent/);
});

test('valid parents are visible; malformed ones are hidden and counted', async () => {
  const bad = pairParent({ id: 'a1b92fa2-36d4-49f4-a124-e44c3a8f2e09' });
  bad.payload.pair.legs[0].order.side = 'buy';
  const h = await open([pairParent(), bad]);
  assert.equal(h.run('state.intents.length'), 1);
  assert.equal(h.run('state.hiddenIntents'), 1);
});

test('exit pair shows Close and cover/sell lines', async () => {
  const h = await open([pairParent({ payload: pairPayload('exit') })]);
  assert.match(h.text(), /Close/);
  assert.match(h.text(), /Cover 3 XOM @ \$110\.00 or better \(fill now or cancel\)/);
  assert.match(h.text(), /Sell 2\.1 CVX @ \$150\.00 or better/);
});

test('every new refusal code has plain-English text', async () => {
  const h = await open([]);
  for (const code of ['PAIR_UNVERIFIED', 'PAIR_LEG1_UNFILLED', 'PAIR_LEG1_INCOMPLETE', 'PAIR_STOP_PENDING', 'PAIR_EXIT_STOP_LIVE', 'PAIR_PARENT_MISMATCH', 'PAIR_SYMBOL', 'PAIR_SYMBOL_HELD', 'SWING_LIMIT', 'PAIR_SLEEVE_LIMIT']) {
    const t = h.run(`reasonLabel(${JSON.stringify(code)})`);
    assert.ok(t.length > 20 && !/^[A-Z_]+$/.test(t) && !t.includes('_') && t === t.trim() && t !== code.toLowerCase().replaceAll('_', ' '), code);
  }
});
