import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {normalizeManualOrder} from '../src/manual-order.mjs';
import {COMPONENTS,CODES} from '../src/watchdog.mjs';
import {buildGrid} from '../src/status-grid.mjs';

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
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: name => name.toLowerCase() === 'x-app-version' ? backend.appVersion ?? null : 'application/json' }, json: async () => body });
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
      if (path === '/api/health/grid') return backend.grid ? reply(200,backend.grid) : reply(503,{error:'Unavailable'});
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

test('signed-out startup and refresh never fetch private records or prompt for a credential', async () => {
  const h = await makeHarness({ enrolled: true });
  assert.deepEqual(h.requests.map((r) => r.path), ['/api/auth/status']);
  assert.equal(h.elements.get('private-desk').hidden, true);
  assert.equal(h.elements.get('auth-login').hidden, false);
  await h.click('refresh');
  h.documentEvents.get('visibilitychange')();
  await h.settle();
  assert.ok(h.requests.every((r) => r.path === '/api/auth/status' && r.method === 'GET'));
  assert.deepEqual(h.nativeCalls, { imports: 0, registration: 0, authentication: 0 });
});

test('setup fragment is immediately stripped and remains out of DOM and browser storage', async () => {
  const token = 'owner-private-test-token';
  const h = await makeHarness({ fragment: `#setup=${token}` });
  assert.deepEqual(h.replacements, [`/?trade=${tradeIntent().id}`]);
  assert.equal(h.elements.get('setup-link-ready').hidden, false);
  assert.equal(h.elements.get('setup-code-field').hidden, true);
  assert.equal(h.text().includes(token), false);
  assert.deepEqual(h.storageCalls, []);
  assert.equal(h.requests.some((r) => JSON.stringify(r).includes(token)), false);
  assert.equal(h.run('setupToken'), token);
});

test('explicit registration click sends the setup token only in POST bodies and clears it after success', async () => {
  const token = 'owner-private-test-token';
  const h = await makeHarness({ fragment: `#setup=${token}` });
  assert.equal(h.nativeCalls.registration, 0);
  await h.click('create-passkey');
  assert.deepEqual(h.nativeCalls, { imports: 1, registration: 1, authentication: 0 });
  const carryingToken = h.requests.filter((r) => JSON.stringify(r).includes(token));
  assert.deepEqual(carryingToken.map((r) => r.path), ['/api/auth/register/options', '/api/auth/register/verify']);
  assert.ok(carryingToken.every((r) => r.method === 'POST' && r.credentials === 'same-origin' && r.body.setupToken === token));
  assert.ok(h.requests.every((r) => r.path.startsWith('/') && !r.path.includes(token)));
  assert.equal(h.run('setupToken'), '');
  assert.equal(h.text().includes(token), false);
  assert.equal(h.elements.get('private-desk').hidden, false);
  assert.deepEqual(h.storageCalls, []);
});

test('rejected setup code is cleared so the user can correct it without reloading', async () => {
  const h = await makeHarness();
  h.backend.expectedSetupToken = 'correct-owner-code';
  const input = h.elements.get('setup-code');
  input.value = 'wrong-owner-code';
  input.events.get('input')();
  await h.click('create-passkey');
  assert.equal(h.nativeCalls.registration, 0);
  assert.equal(h.run('setupToken'), '');
  assert.equal(input.value, '');
  assert.equal(h.elements.get('setup-code-field').hidden, false);
  assert.equal(h.elements.get('setup-link-ready').hidden, true);
  input.value = 'correct-owner-code';
  input.events.get('input')();
  await h.click('create-passkey');
  assert.equal(h.nativeCalls.registration, 1);
  assert.equal(h.elements.get('private-desk').hidden, false);
  const requests = h.requests.filter((r) => r.path === '/api/auth/register/options');
  assert.deepEqual(requests.map((r) => r.body.setupToken), ['wrong-owner-code', 'correct-owner-code']);
  assert.equal(h.run('setupToken'), '');
});

test('login invokes a synthetic credential only after the explicit sign-in click', async () => {
  const h = await makeHarness({ enrolled: true });
  assert.equal(h.nativeCalls.authentication, 0);
  await h.click('sign-in');
  assert.deepEqual(h.nativeCalls, { imports: 1, registration: 0, authentication: 1 });
  assert.equal(h.elements.get('auth-panel').hidden, true);
  assert.equal(h.run('state.ready'), true);
});

test('cancelled credential ceremony does not verify, approve, or reveal private records', async () => {
  const h = await makeHarness({ enrolled: true });
  h.backend.ceremonyError = Object.assign(new Error('User declined'), { name: 'NotAllowedError' });
  await h.click('sign-in');
  assert.equal(h.requests.some((r) => r.path.endsWith('/verify')), false);
  assert.equal(h.requests.some((r) => r.path.includes('/decision')), false);
  assert.equal(h.requests.some((r) => r.path === '/api/trade-intents'), false);
  assert.equal(h.elements.get('private-desk').hidden, true);
  assert.match(h.elements.get('error').textContent, /cancelled or timed out/);
  assert.equal(h.elements.get('sign-in').disabled, false);
});

test('401 clears already displayed private records, history and session memory', async () => {
  const history=tradeIntent({id:'ca1d8b36-2f5f-4ec0-b3cd-d71798df4679',state:'FILLED',filledQty:0.125});
  const h = await makeHarness({ enrolled: true, authenticated: true, intents: [tradeIntent(),history], trading: tradingStatus(), broker: brokerSnapshot() });
  assert.equal(h.run('state.intents.length'), 2);
  assert.match(h.text(),/Filled/);
  assert.equal(h.text().includes('Owner-entered manual order'), true);
  h.backend.private401 = true;
  await h.run('load()');
  assert.equal(h.run('state.intents.length'), 0);
  assert.equal(h.run('state.session'), null);
  assert.equal(h.run('state.broker'), null);
  assert.equal(h.elements.get('broker-snapshot').children.length, 0);
  assert.equal(h.run('state.auth.authenticated'), false);
  assert.equal(h.elements.get('private-desk').hidden, true);
  assert.equal(h.text().includes('Private trade rationale'), false);
  assert.equal(h.elements.get('trade-intents').children.length, 0);
});

for (const format of ['html', 'malformed']) {
  test(`401 with ${format} response still purges private state`, async () => {
    const h = await makeHarness({ enrolled: true, authenticated: true, intents: [tradeIntent()], trading: tradingStatus() });
    h.backend.private401 = true;
    h.backend.private401Format = format;
    await h.run('load()');
    assert.equal(h.run('state.intents.length'), 0);
    assert.equal(h.run('state.session'), null);
    assert.equal(h.elements.get('private-desk').hidden, true);
    assert.equal(h.text().includes('Private trade rationale'), false);
  });
}

test('offline review disables decisions and reconnect does not replay any action', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, intents: [tradeIntent()], trading: tradingStatus() });
  assert.equal(h.tradeButtons().length, 2);
  assert.ok(h.tradeButtons().every((b) => !b.disabled));
  h.windowEvents.get('offline')();
  assert.ok(h.tradeButtons().every((b) => b.disabled));
  const requestsBefore = h.requests.length;
  h.tradeButtons()[1].events.get('click')(); // Also exercise the handler's guard.
  await h.settle();
  assert.equal(h.requests.length, requestsBefore);
  h.windowEvents.get('online')();
  await h.settle();
  assert.equal(h.tradeButtons().length, 2);
  assert.ok(h.tradeButtons().every((b) => !b.disabled));
  assert.equal(h.requests.some((r) => r.method === 'POST'), false);
});

test('logout clears private view and requires a deliberate new sign-in', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, intents: [tradeIntent()], trading: tradingStatus(), broker: brokerSnapshot() });
  await h.click('sign-out');
  assert.equal(h.run('state.intents.length'), 0);
  assert.equal(h.run('state.broker'), null);
  assert.equal(h.elements.get('broker-snapshot').children.length, 0);
  assert.equal(h.elements.get('private-desk').hidden, true);
  assert.equal(h.elements.get('auth-login').hidden, false);
  assert.equal(h.text().includes('Private trade rationale'), false);
  assert.equal(h.nativeCalls.authentication, 0);
});

test('research text is rendered literally and only safe HTTPS sources become links', async () => {
  const report = researchReport();
  report.title = '<img src=x onerror=alert(1)> Research';
  report.report = '<script>stealCookies()</script> Plain report text';
  report.sources = [
    { title: '<b>Primary source</b>', url: 'https://www.sec.gov/example-filing' },
    { title: 'Unsafe JS', url: 'javascript:alert(1)' },
    { title: 'Unsafe credentials', url: 'https://owner:secret@example.com/' },
    { title: 'Unsafe HTTP', url: 'http://example.com/' },
    { title: 'Relative URL', url: '/api/trade-intents/decision' },
  ];
  const h = await makeHarness({ enrolled: true, authenticated: true, reports: [report] });
  assert.equal(h.run('state.reports.length'), 1);
  assert.ok(h.text().includes(report.title));
  assert.ok(h.text().includes(report.report));
  const nodes = descendants(h.elements.get('research-reports'));
  assert.equal(nodes.some((el) => ['IMG', 'SCRIPT', 'BUTTON'].includes(el.tagName)), false);
  const links = nodes.filter((el) => el.tagName === 'A');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://www.sec.gov/example-filing');
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.equal(links[0].textContent, '<b>Primary source</b>');
});

test('research deep link opens the matching read-only report first', async () => {
  const first = researchReport();
  const linked = researchReport('347cb4d8-abaa-4912-8015-4e9bac5d940e');
  const h = await makeHarness({ enrolled: true, authenticated: true, query: `?research=${linked.id}`, reports: [first, linked] });
  const card = h.elements.get('research-reports').children[0];
  assert.equal(card.id, `research-${linked.id}`);
  assert.equal(card.open, true);
  assert.match(card.className, /highlight/);
  assert.equal(descendants(card).some((el) => el.tagName === 'BUTTON'), false);
});

test('partial research coverage stays visible in Research when opening the simple manual ticket',async()=>{
  const report={...researchReport(),sourceCoverage:{sourceCount:1,unavailableSources:2,sourceVerification:'model_reported_unverified'}};
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),reports:[report]});
  const card=h.elements.get('research-reports').children[0];
  const summary=descendants(card).find(el=>el.tagName==='SUMMARY');
  assert.match(descendants(summary).map(el=>el.textContent).join(' '),/Limited source coverage/);
  assert.match(h.text(),/Only 1 source loaded, fewer than the 4 expected/);
  assert.match(h.text(),/model-reported.*not independently verified/);
  descendants(card).find(el=>el.tagName==='BUTTON').events.get('click')();await h.settle();
  assert.equal(h.elements.has('trade-risk'),false);
  assert.match(h.text(),/Only 1 source loaded, fewer than the 4 expected/);
  assert.equal(h.requests.some(r=>r.path==='/api/trade-intents'&&r.method==='POST'),false);
});

test('legacy and complete-declared research do not claim independent verification',async()=>{
  const complete={...researchReport('347cb4d8-abaa-4912-8015-4e9bac5d940e'),sourceCoverage:{sourceCount:4,unavailableSources:2,sourceVerification:'model_reported_unverified'}};
  const h=await makeHarness({enrolled:true,authenticated:true,reports:[researchReport(),complete]});
  assert.equal(h.elements.get('research-reports').children.length,2);
  assert.doesNotMatch(h.text(),/Limited source coverage/);
  assert.match(h.text(),/Source access and claims are model-reported, not independently verified/);
});

test('invalid research coverage metadata is rejected rather than presented as complete',async()=>{
  for(const sourceCoverage of [null,{sourceCount:1,unavailableSources:-1,sourceVerification:'model_reported_unverified'},
    {sourceCount:1,unavailableSources:1,sourceVerification:'verified'},{sourceCount:0,unavailableSources:1,sourceVerification:'model_reported_unverified'}]){
    const h=await makeHarness({enrolled:true,authenticated:true,reports:[{...researchReport(),sourceCoverage}]});
    assert.match(h.elements.get('research-error').textContent,/could not be verified/);
    assert.doesNotMatch(h.text(),/Research body sentinel/);
  }
});

test('empty research inbox accurately says the Claude connection awaits setup', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true });
  assert.match(h.text(), /Claude connection awaiting setup/);
  assert.equal(h.requests.filter((r) => r.path === '/api/research').length, 1);
});

test('research fetch failure is visible without invalidating valid trade intents', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, intents: [tradeIntent()], trading: tradingStatus(), reports: [researchReport()] });
  h.backend.researchFailure = 503;
  await h.run('load()');
  assert.equal(h.run('state.ready'), true);
  assert.equal(h.run('state.intents.length'), 1);
  assert.equal(h.run('state.reports.length'), 1);
  assert.equal(h.elements.get('research-error').hidden, false);
  assert.match(h.elements.get('research-error').textContent, /unavailable/);
  assert.equal(h.tradeButtons().length, 2);
  assert.ok(h.tradeButtons().every((b) => !b.disabled));
});

test('research-only 401 cannot restore private state from other successful requests', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, intents: [tradeIntent()], trading: tradingStatus(), reports: [researchReport()] });
  h.backend.researchFailure = 401;
  await h.run('load()');
  assert.equal(h.run('state.auth.authenticated'), false);
  assert.equal(h.run('state.reports.length'), 0);
  assert.equal(h.run('state.intents.length'), 0);
  assert.equal(h.elements.get('private-desk').hidden, true);
  assert.equal(h.text().includes('Private research sentinel'), false);
});

test('research is visibly read-only offline and clears on logout', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, reports: [researchReport()] });
  h.windowEvents.get('offline')();
  assert.match(h.elements.get('research-sync').textContent, /Offline.*read-only/);
  assert.ok(h.text().includes('Private research sentinel'));
  h.windowEvents.get('online')();
  await h.settle();
  await h.click('sign-out');
  assert.equal(h.run('state.reports.length'), 0);
  assert.equal(h.text().includes('Private research sentinel'), false);
});

test('verified broker snapshot shows a read-only live account with balances, counts and as-of time', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, broker: brokerSnapshot() });
  const nodes = descendants(h.elements.get('broker-snapshot'));
  const text = nodes.map((el) => el.textContent).join(' ');
  assert.match(text, /Live account · ACTIVE/);
  assert.match(text, /Cash USD\s1,234\.56/);
  assert.match(text, /Equity USD\s7,890\.12/);
  assert.match(text, /Holdings 3\s+Open orders 2/);
  assert.match(text, /As of .*Nov 16.*Market open/);
  assert.equal(nodes.some((el) => el.tagName === 'BUTTON'), false);
  assert.match(markup, /Account snapshot only/);
  assert.equal(h.requests.filter((r) => r.path === '/api/broker').length, 1);
  assert.deepEqual(h.storageCalls, []);
});

test('unconfigured broker does not claim a verified connection', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true });
  assert.match(h.text(), /No brokerage account is connected/);
  assert.doesNotMatch(h.text(), /Live account/);
});

test('broker failure removes old balances, sanitizes errors and preserves research and approval inboxes', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, broker: brokerSnapshot(), intents: [tradeIntent()], trading: tradingStatus(), reports: [researchReport()] });
  h.backend.brokerFailure = 503;
  await h.run('load()');
  assert.equal(h.run('state.ready'), true);
  assert.equal(h.run('state.broker'), null);
  assert.equal(h.run('state.intents.length'), 1);
  assert.equal(h.run('state.reports.length'), 1);
  assert.match(h.text(), /Account snapshot is unavailable/);
  assert.doesNotMatch(h.text(), /Private broker error sentinel|1,234\.56|7,890\.12/);
  assert.equal(h.tradeButtons().length, 2);
  assert.ok(h.tradeButtons().every((button) => !button.disabled));
  h.backend.brokerFailure = null;
  await h.run('load()');
  assert.match(h.text(), /Live account · ACTIVE/);
  assert.doesNotMatch(h.text(), /Account snapshot is unavailable/);
});

for (const format of ['json', 'html', 'malformed']) {
  test(`broker-only 401 with ${format} cannot restore private state from successful concurrent requests`, async () => {
    const h = await makeHarness({ enrolled: true, authenticated: true, broker: brokerSnapshot(), intents: [tradeIntent()], trading: tradingStatus(), reports: [researchReport()] });
    h.backend.brokerFailure = 401;
    h.backend.brokerFailureFormat = format;
    await h.run('load()');
    assert.equal(h.run('state.auth.authenticated'), false);
    assert.equal(h.run('state.ready'), false);
    assert.equal(h.run('state.broker'), null);
    assert.equal(h.run('state.session'), null);
    assert.equal(h.run('state.reports.length'), 0);
    assert.equal(h.run('state.intents.length'), 0);
    assert.equal(h.elements.get('broker-snapshot').children.length, 0);
    assert.equal(h.elements.get('private-desk').hidden, true);
    assert.doesNotMatch(h.text(), /Private research sentinel|Private trade rationale|Private broker|1,234\.56|7,890\.12/);
  });
}

test('unexpected execution flag or malformed balances prevent a broker connection claim', async () => {
  for (const malformed of [{ ...brokerSnapshot(), executionEnabled: true }, { ...brokerSnapshot(), account: { ...brokerSnapshot().account, cash: 'unverified' } }]) {
    const h = await makeHarness({ enrolled: true, authenticated: true, broker: malformed, intents: [tradeIntent()], trading: tradingStatus() });
    assert.equal(h.run('state.ready'), true);
    assert.equal(h.run('state.broker'), null);
    assert.match(h.text(), /Account snapshot is unavailable/);
    assert.doesNotMatch(descendants(h.elements.get('broker-snapshot')).map(el=>el.textContent).join(' '), /Live account|unverified/);
    assert.match(descendants(h.elements.get('broker-snapshot')).map(el=>el.textContent).join(' '), /Account snapshot is unavailable/);
  }
});

test('notification diagnostics distinguish browser from Home Screen without prompting or leaking device data', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: { standalone: false } });
  assert.match(markup, /id="notification-diagnostics"/);
  assert.match(h.elements.get('notification-diagnostics').textContent, /Home Screen: no.*Permission: default.*Worker: ready.*Local subscription: no/);
  assert.equal(h.elements.get('enable-notifications').disabled, true);
  assert.deepEqual(h.pushCalls, []);
  assert.equal(h.requests.some(r => r.method === 'POST'), false);
  assert.doesNotMatch(h.text(), /private-device|private-push|dGVzdC1wdWJsaWM/);
});

test('explicit notification setup records each boundary and preserves saved status across refresh', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: {} });
  const diagnostic = () => h.elements.get('notification-diagnostics').textContent;
  let permissionInClick = false;
  let clicking = true;
  h.pushState.onPermission = () => {
    permissionInClick = clicking;
    assert.match(diagnostic(), /Requesting permission/);
    assert.equal(h.requests.some(r => r.method === 'POST'), false);
  };
  h.pushState.onSubscribe = () => assert.match(diagnostic(), /Subscribing/);
  h.pushState.onSave = () => assert.match(diagnostic(), /Saving subscription/);
  h.elements.get('enable-notifications').events.get('click')();
  clicking = false;
  await h.settle();
  assert.equal(permissionInClick, true);
  assert.match(diagnostic(), /Home Screen: yes.*Permission: granted.*Worker: ready.*Local subscription: yes.*Subscription saved; delivery unconfirmed/);
  await h.click('refresh');
  assert.match(diagnostic(), /Subscription saved; delivery unconfirmed/);
  assert.deepEqual(h.pushCalls, ['permission', 'subscribe']);
  assert.equal(h.requests.filter(r => r.path === '/api/subscriptions').length, 1);
  assert.doesNotMatch(h.text(), /private-device|private-push|private-encryption|dGVzdC1wdWJsaWM/);
});

for (const failure of ['permissionThrows', 'permissionError', 'subscribeError', 'saveFailure']) {
  test(`notification ${failure} is contained and identifies its boundary without automatic retry`, async () => {
    const err = Object.assign(new Error('private-endpoint-error-sentinel'), { name: 'NotAllowedError' });
    const h = await makeHarness({ enrolled: true, authenticated: true, push: { [failure]: failure === 'saveFailure' ? 503 : err } });
    await h.click('enable-notifications');
    const phase = failure === 'subscribeError' ? 'Subscribing' : failure === 'saveFailure' ? 'Saving subscription' : 'Requesting permission';
    assert.match(h.elements.get('notification-diagnostics').textContent, new RegExp(`${phase} failed`));
    assert.equal(h.run('state.busy'), false);
    assert.doesNotMatch(h.text(), /private-endpoint-error-sentinel/);
    const calls = [...h.pushCalls];
    await h.click('refresh');
    assert.deepEqual(h.pushCalls, calls);
    assert.match(h.elements.get('notification-diagnostics').textContent, new RegExp(`${phase} failed`));
    if (failure === 'saveFailure') assert.match(h.elements.get('notification-diagnostics').textContent, /Local subscription: yes/);
  });
}

test('notification test distinguishes acceptance from delivery and retains send errors', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: {} });
  await h.click('enable-notifications');
  h.pushState.onSend = () => assert.match(h.elements.get('notification-diagnostics').textContent, /Sending test/);
  await h.click('send-test');
  assert.match(h.elements.get('notification-diagnostics').textContent, /Accepted by push service; delivery unconfirmed/);
  await h.click('refresh');
  assert.match(h.elements.get('notification-diagnostics').textContent, /Accepted by push service; delivery unconfirmed/);
  h.documentEvents.get('visibilitychange')();
  await h.settle();
  assert.match(h.elements.get('notification-diagnostics').textContent, /Accepted by push service; delivery unconfirmed/);
  assert.equal(h.requests.filter(r => r.path === '/api/notifications/test').length, 1);
  h.pushState.sendFailure = 503;
  await h.click('send-test');
  assert.match(h.elements.get('notification-diagnostics').textContent, /Sending test failed/);
  assert.doesNotMatch(h.text(), /private-test-error-sentinel/);
  assert.equal(h.requests.filter(r => r.path === '/api/notifications/test').length, 2);
});

test('non-accepted push responses never become a delivered or accepted claim', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: {} });
  await h.click('enable-notifications');
  for (const [result, expected] of [
    [{ accepted: 0, failed: 1 }, /Push attempt failed; delivery unconfirmed/],
    [{ accepted: 0, failed: 0 }, /No saved subscriptions; no alert sent/],
    [{ accepted: 0, failed: 0, unavailable: true }, /Push result unavailable; delivery unconfirmed/],
    [{ accepted: -1, failed: 0 }, /Push result unavailable; delivery unconfirmed/],
  ]) {
    h.pushState.result = result;
    await h.click('send-test');
    assert.match(h.elements.get('notification-diagnostics').textContent, expected);
    assert.doesNotMatch(h.elements.get('notification-diagnostics').textContent, /Accepted by push service/);
  }
  assert.equal(h.requests.filter(r => r.path === '/api/notifications/test').length, 4);
});

test('notification worker failure is visible without requesting permission', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: { workerError: Object.assign(new Error('private-worker-error-sentinel'), { name: 'SecurityError' }) } });
  assert.match(h.elements.get('notification-diagnostics').textContent, /Worker: unavailable.*Preparing worker failed \(SecurityError\)/);
  assert.equal(h.elements.get('enable-notifications').disabled, true);
  assert.deepEqual(h.pushCalls, []);
  assert.doesNotMatch(h.text(), /private-worker-error-sentinel/);
});

test('push failures show the verified phase and safe provider or runtime details without inventing rejection', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: {} });
  await h.click('enable-notifications');
  for (const [failure, expected] of [
    [{ stage: 'prepare', status: null, code: 'OperationError' }, /prepare: OperationError/],
    [{ stage: 'transport', status: null, code: 'TimeoutError' }, /transport: TimeoutError/],
    [{ stage: 'push', status: 403, code: 'BadJwtToken' }, /push: HTTP 403 BadJwtToken/],
  ]) {
    h.pushState.result = { accepted: 0, failed: 1, failures: [failure] };
    await h.click('send-test');
    assert.match(h.elements.get('notification-diagnostics').textContent, expected);
    assert.match(h.elements.get('message').textContent, expected);
    assert.doesNotMatch(h.text(), /service rejected|service did not accept/);
  }
  h.pushState.result = { accepted: 1, failed: 1, failures: [{ stage: 'transport', status: null, code: 'AbortError' }] };
  await h.click('send-test');
  assert.match(h.elements.get('message').textContent, /Accepted.*transport: AbortError/);
  assert.match(h.elements.get('notification-diagnostics').textContent, /delivery unconfirmed.*transport: AbortError/);
});

test('push diagnostic details are allowlisted and bounded before entering the page', async () => {
  const h = await makeHarness({ enrolled: true, authenticated: true, push: {} });
  await h.click('enable-notifications');
  h.pushState.result = { accepted: 0, failed: 1, failures: [
    { stage: 'secret-stage', status: 503, code: 'BadJwtToken' },
    { stage: 'push', status: 'secret-status', code: 'BadJwtToken' },
    { stage: 'push', status: 403, code: 'https://secret-device.example/private-key' },
    { stage: 'transport', status: null, code: 'secret-error-name' },
    { stage: 'prepare', status: null, code: 'DataError', message: 'secret-raw-message' },
    { stage: 'push', status: 502, code: 'InternalServerError' },
  ] };
  await h.click('send-test');
  assert.doesNotMatch(h.text(), /secret-stage|secret-status|secret-device|private-key|secret-error|secret-raw-message|HTTP 502/);
  assert.match(h.elements.get('notification-diagnostics').textContent, /prepare: DataError/);
  assert.match(h.elements.get('message').textContent, /prepare: DataError/);
});

test('authenticated startup loads the real desk without demo requests or controls and keeps notification testing available', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()],reports:[researchReport()],broker:brokerSnapshot(),push:{}});
  assert.equal(h.run('state.ready'),true);
  assert.equal(h.run('state.intents.length'),1);
  assert.equal(h.run('state.reports.length'),1);
  assert.ok(h.run('state.broker'));
  assert.ok(h.run('state.health'));
  assert.equal(h.requests.some(request=>/^\/api\/(?:proposals|demo)(?:\/|$)/.test(request.path)),false);
  assert.doesNotMatch(markup,/id="(?:demo-tools|create-demo|proposals|history|history-list|history-count)"|synthetic|demo proposal|Approve test|Buy DEMO/i);
  assert.doesNotMatch(h.text(),/Approve test|Buy DEMO|SYNTHETIC TEST/);
  await h.click('refresh');
  h.documentEvents.get('visibilitychange')(); await h.settle();
  assert.ok(h.requests.every(request=>request.method==='GET'));
  await h.click('enable-notifications');
  await h.click('send-test');
  const writes=h.requests.filter(request=>request.method==='POST');
  assert.deepEqual(writes.map(request=>request.path),['/api/subscriptions','/api/notifications/test']);
  assert.equal(h.requests.some(request=>/^\/api\/(?:proposals|demo)(?:\/|$)/.test(request.path)),false);
});

test('owner session does not require a synthetic mode flag', async () => {
  for(const session of [
    {user:{name:'Owner'},vapidPublicKey:null},
    {mode:'live',user:{name:'Owner'},vapidPublicKey:'dGVzdC1wdWJsaWMta2V5'},
    {mode:'test',user:{name:'Owner'},vapidPublicKey:null},
  ]){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()],session});
    assert.equal(h.run('state.ready'),true);
    assert.match(h.text(),/Owner-entered manual order/);
    assert.equal(h.tradeButtons().length,2);
    assert.ok(h.tradeButtons().every(button=>!button.disabled));
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('malformed owner sessions cannot enable real trade actions', async () => {
  for(const session of [null,{}, {user:null,vapidPublicKey:null},{user:{name:42},vapidPublicKey:null},{user:{name:''},vapidPublicKey:null},{user:{name:'Owner'},vapidPublicKey:{private:'private-session-sentinel'}}]){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()],session});
    assert.equal(h.run('state.ready'),false);
    assert.equal(h.run('state.intents.length'),0);
    assert.equal(h.tradeButtons().length,0);
    assert.equal(h.elements.get('trade-create').disabled,true);
    assert.doesNotMatch(h.text(),/private-session-sentinel/);
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('ticket creates exact fractional pending intent only; approval sends only its saved hash', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  h.fillTrade();
  await h.click('trade-create');
  const create=h.requests.find(request=>request.path==='/api/trade-intents'&&request.method==='POST');
  assert.deepEqual(create.body,{order:tradeIntent().payload.order});
  assert.equal(h.requests.filter(request=>request.method==='POST').length,1);
  assert.equal(h.elements.get('trade-'+tradeIntent().id).focused,true);
  assert.match(h.text(),/0\.125 shares/);
  const approve=h.tradeButtons().find(button=>button.dataset.decision==='approve');
  approve.events.get('click')(); await h.settle();
  const decision=h.requests.find(request=>request.path.endsWith('/decision'));
  assert.deepEqual(decision.body,{decision:'approve',payloadHash:'b'.repeat(64)});
  assert.equal(decision.path,`/api/trade-intents/${tradeIntent().id}/decision`);
  assert.match(h.text(),/Accepted by Alpaca.*not.*fill/i);
  assert.equal(h.tradeButtons().length,0);
});

test('trade decisions preserve reviewed decimal values and block double clicks', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
  const approve=h.tradeButtons().find(button=>button.dataset.decision==='approve');
  h.backend.onTradeDecision=()=>assert.ok(h.tradeButtons().every(button=>button.disabled));
  approve.events.get('click')(); approve.events.get('click')(); await h.settle();
  assert.equal(h.requests.filter(request=>request.path.endsWith('/decision')).length,1);
});

test('invalid ticket values never create an intent and refresh preserves unsaved fields', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  h.fillTrade(); h.elements.get('trade-qty').value='1e2';
  await h.click('trade-create');
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
  assert.match(h.elements.get('error').textContent,/quantity/i);
  h.elements.get('trade-qty').value='0.125';
  await h.click('refresh');
  assert.equal(h.elements.get('trade-limit').value,'100.00');
});

test('cash-only activation is an explicit separate action and never creates an order', async () => {
  const disclosure=markup.match(/id="trading-activation"[^>]*>\s*<p>([^<]+)<\/p>/)?.[1];
  assert.equal(disclosure,'Sets maximum buying power to 1× and blocks short selling. Options trading is unavailable in Trade Review. This does not place a trade.');
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true,blockReasons:['Cash-only settings need activation.']})});
  assert.equal(h.elements.get('trading-activate').hidden,false);
  assert.equal(h.elements.get('trade-create').disabled,true);
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
  await h.click('trading-activate');
  assert.deepEqual(h.requests.filter(request=>request.method==='POST').map(request=>({path:request.path,body:request.body})),[{path:'/api/trading/activate',body:{}}]);
  assert.equal(h.elements.get('trading-activate').hidden,true);
  assert.equal(h.elements.get('trade-create').disabled,false);
});

test('trade failure and malformed capabilities disable trades while preserving read-only research', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()],reports:[researchReport()]});
  h.backend.tradeFailure=503; await h.click('refresh');
  assert.equal(h.elements.get('trade-create').disabled,true);
  assert.equal(h.tradeButtons().length,2);
  assert.ok(h.tradeButtons().every(button=>button.disabled));
  assert.equal(h.run('state.reports.length'),1);
  assert.match(h.text(),/Private research sentinel/);
  assert.doesNotMatch(h.text(),/Private trade backend sentinel/);
  h.backend.tradeFailure=null; h.backend.trading={...tradingStatus(),enabled:'yes'};
  await h.click('refresh');
  assert.equal(h.elements.get('trade-create').disabled,true);
});

test('expired or stale-policy trades cannot be approved, while stale-policy decline remains available', async () => {
  for (const patch of [{expiresAt:new Date(Date.now()-1000).toISOString()},{policyVersion:'inactive-policy'}]) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent(patch)]});
    const approve=h.tradeButtons().find(button=>button.dataset.decision==='approve');
    assert.ok(!approve||approve.disabled);
    if (patch.policyVersion) {
      const decline=h.tradeButtons().find(button=>button.dataset.decision==='decline');
      assert.equal(decline.disabled,false);
      decline.events.get('click')(); await h.settle();
      assert.deepEqual(h.requests.find(request=>request.path.endsWith('/decision')).body,{decision:'decline',payloadHash:'b'.repeat(64)});
    }
  }
});

test('UNKNOWN and APPROVED orders remain visible but cannot be submitted again by refresh or reconnect', async () => {
  for (const state of ['UNKNOWN','APPROVED','PARTIALLY_FILLED','FILLED']) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({state,filledQty:state==='FILLED'?0.125:0.05})]});
    assert.equal(h.tradeButtons().length,0);
    await h.click('refresh'); h.windowEvents.get('online')(); await h.settle();
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
    if(state==='UNKNOWN') assert.match(h.text(),/Do not resubmit/);
    if(state==='APPROVED') assert.match(h.text(),/not submitted/i);
  }
});

test('a rejection shows the market numbers it was decided on',async()=>{
  // Card 9a3d91de was refused WIDE_QUOTE and left no trace of the quote behind
  // it, so a crossed IEX book and a genuinely wide market read identically after
  // the fact. The numbers ride in their own field, never folded into `reason`.
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',reasonDetail:'bid 174.05 ask 172.10',
    clientOrderId:'allocated-before-validation',dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,filledQty:0,
    createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
    approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
  assert.equal(h.run('state.intents.length'),1,'the card is still shown');
  assert.match(h.text(),/Observed at the refusal: bid 174\.05 ask 172\.10\./);
});

test('a malformed refusal detail is dropped from the display and never hides the card',async()=>{
  // This is the whole reason the numbers are validated at the display site and
  // not in validTradeIntent. Raising a server limit and letting the value fail
  // client validation is how every proposal once vanished from the browser. A
  // detail that fails its check must cost one line, not the card.
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  for(const reasonDetail of ['<script>alert(1)</script>','bid one ask two','bid 174.05',
      'bid 174.05 ask 172.10 and some trailing prose',"'; DROP TABLE trade_intents;--",'']){
    const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',reasonDetail,
      clientOrderId:'allocated-before-validation',dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,filledQty:0,
      createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
      approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
    assert.equal(h.run('state.intents.length'),1,`a ${JSON.stringify(reasonDetail)} detail must not hide the card`);
    assert.match(h.text(),/SUBMISSION BLOCKED/,'and the rejection still explains itself');
    assert.doesNotMatch(h.text(),/Observed at the refusal/,`${JSON.stringify(reasonDetail)} must not be displayed`);
  }
});

test('a PRICE_MOVED rejection shows the approved limit against the side that broke it',async()=>{
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  const intent=tradeIntent({state:'REJECTED',reason:'PRICE_MOVED',reasonDetail:'limit 173.15 ask 174.02',
    clientOrderId:'allocated-before-validation',dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,filledQty:0,
    createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
    approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
  assert.match(h.text(),/Observed at the refusal: limit 173\.15 ask 174\.02\./);
});

test('a confirmed pre-dispatch WIDE_QUOTE rejection explains the block and never reuses the closed approval',async()=>{
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',clientOrderId:'allocated-before-validation',dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,filledQty:0,
    createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
  assert.match(h.text(),/You approved · Submission blocked\. Trade Review blocked this order before submission\. No order was sent to Alpaca\./);
  assert.match(h.text(),/SUBMISSION BLOCKED/);
  assert.ok(tradeNodes(h).some(el=>el.textContent.startsWith('You approved ')&&el.textContent.includes(`(${approvedAt}).`)));
  assert.match(h.text(),/The IEX quote was crossed, with the bid above the ask\. That is a broken quote rather than a wide market, so the order was not sent\./);
  assert.match(h.text(),/Blocked by the quote checks in effect when you approved\./);
  assert.match(h.text(),/This saved result does not show whether a fresh quote would pass current checks\./);
  assert.match(h.text(),/This card is closed\..*request a new review with fresh quote data\..*separate approval and may still be blocked/);
  const explanation=tradeNodes(h).find(el=>el.textContent.startsWith('The IEX quote was crossed,'));
  assert.ok(explanation);
  assert.doesNotMatch(explanation.textContent,/\b(?:0\.3|1\.0|1)%/,'A saved rejection must not imply a historical or current numerical cap.');
  assert.doesNotMatch(explanation.textContent,/[\d$%]/,'The explanation sentence itself states no bid, ask or spread; recorded numbers get their own line.');
  assert.doesNotMatch(h.text(),/Observed at the refusal/,'and this older rejection recorded none to show.');
  assert.equal(h.tradeButtons().length,0);
  await h.run("decideTrade(state.intents[0], 'approve')");
  await h.click('refresh'); h.windowEvents.get('online')(); await h.settle();
  assert.equal(h.run('state.intents[0].state'),'REJECTED');
  assert.equal(h.tradeButtons().length,0);
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('WIDE_QUOTE alone never proves no submission when dispatch or broker evidence is missing or contradictory',async()=>{
  for(const patch of [
    {dispatchStartedAt:Date.now()-1000},
    {brokerOrderId:'broker-order'},
    {brokerStatus:'rejected'},
    {filledQty:0.05},
    {dispatchStartedAt:undefined},
    {brokerOrderId:undefined},
    {brokerStatus:undefined},
  ]){
    const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',clientOrderId:'allocated-before-validation',...patch});
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
    assert.doesNotMatch(h.text(),/blocked.*before submission|No order was sent to Alpaca/i);
    assert.match(h.text(),/The IEX quote was crossed, with the bid above the ask/);
    assert.match(h.text(),/This saved result does not show whether a fresh quote would pass current checks\./);
    assert.match(h.text(),/Check the saved order status with Alpaca before taking another action\./);
    assert.equal(h.tradeButtons().length,0);
    await h.run("decideTrade(state.intents[0], 'approve')");
    await h.click('refresh');await h.settle();
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('GET price-bound and stale-data blocks preserve owner approval and explain the historical check',async()=>{
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  for(const [reason,explanation] of [['PRICE_MOVED','The available quote was outside the approved price bounds.'],
    ['STALE_DATA','The quote or account data was too old to pass the approval-time checks.']]){
    const intent=tradeIntent({state:'REJECTED',reason,clientOrderId:'allocated-before-validation',createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
      approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
    const missing={id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:intent.id,observedAt:new Date(now).toISOString(),discrepancy:true,observation:{kind:'missing',code:'ORDER_NOT_FOUND'}};
    for(const executionAudits of [[],[missing]]){
      const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent],executionAudits});
      assert.match(h.text(),/You approved · Submission blocked\..*No order was sent to Alpaca\./);
      assert.match(h.text(),/SUBMISSION BLOCKED/);
      assert.ok(tradeNodes(h).some(el=>el.textContent.startsWith('You approved ')&&el.textContent.includes(`(${approvedAt}).`)));
      assert.ok(tradeNodes(h).some(el=>el.textContent===explanation));
      assert.doesNotMatch(explanation,/[\d$%]|rose|fell|higher|lower|increased|decreased/i,'No unrecorded approval-time values or direction may be invented.');
      assert.match(h.text(),/checks in effect when you approved/);
      assert.match(h.text(),/This saved result does not show whether fresh quote and account data would pass current checks/);
      assert.match(h.text(),/This card is closed\..*separate approval and may still be blocked/);
      assert.doesNotMatch(h.text(),/You approved · Order rejected/);
      await h.run("decideTrade(state.intents[0],'approve')");await h.click('refresh');
      assert.equal(h.run('state.intents[0].state'),'REJECTED');
      assert.equal(h.tradeButtons().length,0);
      assert.equal(h.requests.some(request=>request.method==='POST'),false);
    }
  }
});

test('price-bound and stale-data reasons cannot override dispatch, broker or unknown-audit evidence',async()=>{
  const now=Date.now();
  for(const reason of ['PRICE_MOVED','STALE_DATA']){
    const base=tradeIntent({state:'REJECTED',reason,createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
      approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt:new Date(now-2000).toISOString()}});
    for(const [patch,observation] of [[{dispatchStartedAt:now-1000},null],[{dispatchStartedAt:undefined},null],
      [{brokerOrderId:'broker-order'},null],[{brokerStatus:'rejected'},null],[{filledQty:0.05},null],
      [{},{kind:'order',state:'ACKNOWLEDGED',brokerOrderId:'broker-order',filledQty:'0'}],[{},{kind:'invalid',code:'BROKER_MISMATCH'}],
      [{},{kind:'missing',code:'UNAVAILABLE'}],[{state:'UNKNOWN'},null]]){
      const executionAudits=observation?[{id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:base.id,observedAt:new Date(now).toISOString(),discrepancy:true,observation}]:[];
      const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[{...base,...patch}],executionAudits});
      assert.doesNotMatch(h.text(),/No order was sent to Alpaca|SUBMISSION BLOCKED/);
      assert.equal(h.tradeButtons().length,0);
      assert.equal(h.requests.some(request=>request.method==='POST'),false);
    }
  }
});

test('finite price-bound and stale-data reconciliation proofs keep the safe blocked result',async()=>{
  const now=Date.now();
  for(const reason of ['PRICE_MOVED','STALE_DATA']){
    const intent=tradeIntent({state:'REJECTED',reason,createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
      approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt:new Date(now-2000).toISOString()}});
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
    h.backend.tradeControlAudit={id:'c3190196-462c-4e06-8507-d4ad07e9f918',observedAt:new Date(now).toISOString(),checkedAt:new Date(now).toISOString(),discrepancy:false,
      observation:{kind:'not_submitted',code:'LOCAL_PREFLIGHT_REJECTED',reason}};
    await h.run("controlTrade(state.intents[0],'reconcile')");await h.settle();
    assert.equal(h.elements.get('error').hidden,true);
    assert.match(h.elements.get('message').textContent,/You approved · Submission blocked\..*No order was sent to Alpaca\./);
    assert.deepEqual(h.requests.filter(request=>request.method==='POST').map(request=>request.path),[`/api/trade-intents/${intent.id}/reconcile`]);
  }
});

test('a GET audit reporting no broker order preserves the proven pre-dispatch WIDE_QUOTE block',async()=>{
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',clientOrderId:'allocated-before-validation',
    createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
    approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
  const audit={id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:intent.id,observedAt:new Date(now).toISOString(),
    discrepancy:true,observation:{kind:'missing',code:'ORDER_NOT_FOUND'}};
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent],executionAudits:[audit]});
  assert.equal(h.run('state.orderAudits[state.intents[0].id].observation.code'),'ORDER_NOT_FOUND');
  assert.match(h.text(),/You approved · Submission blocked\..*No order was sent to Alpaca\./);
  assert.match(h.text(),/SUBMISSION BLOCKED/);
  assert.doesNotMatch(h.text(),/You approved · Order rejected/);
  assert.equal(h.tradeButtons().length,0);
  await h.click('refresh');
  assert.match(h.text(),/You approved · Submission blocked\..*No order was sent to Alpaca\./);
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
  for(const patch of [{dispatchStartedAt:now-1000},{dispatchStartedAt:undefined},{brokerOrderId:'broker-order'},{brokerStatus:'rejected'},{filledQty:0.05}]){
    h.backend.intents=[{...intent,...patch}];await h.click('refresh');
    assert.doesNotMatch(h.text(),/No order was sent to Alpaca|SUBMISSION BLOCKED/,'A missing-order lookup cannot replace explicit proof that dispatch never started.');
  }
});

test('actual broker and unknown audit observations received by GET still suppress a no-submission claim',async()=>{
  const now=Date.now();
  const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
    approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt:new Date(now-2000).toISOString()}});
  for(const observation of [{kind:'order',state:'ACKNOWLEDGED',brokerOrderId:'broker-order',filledQty:'0'},
    {kind:'invalid',code:'BROKER_MISMATCH'},{kind:'missing',code:'UNAVAILABLE'},
    {kind:'missing',code:'ORDER_NOT_FOUND',brokerOrderId:'broker-order'},
    {kind:'missing',code:'ORDER_NOT_FOUND',filledQty:'1'}]){
    const audit={id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:intent.id,observedAt:new Date(now).toISOString(),discrepancy:true,observation};
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent],executionAudits:[audit]});
    assert.equal(h.run('Object.keys(state.orderAudits).length'),1);
    assert.match(h.text(),/You approved · Order rejected/);
    assert.doesNotMatch(h.text(),/No order was sent to Alpaca|SUBMISSION BLOCKED/);
    assert.equal(h.tradeButtons().length,0);
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('reconciliation accepts only the finite verified local preflight audit response',async()=>{
  const now=Date.now(),intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),
    approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt:new Date(now-2000).toISOString()}});
  const audit={id:'c3190196-462c-4e06-8507-d4ad07e9f918',observedAt:new Date(now).toISOString(),checkedAt:new Date(now).toISOString(),discrepancy:false,
    observation:{kind:'not_submitted',code:'LOCAL_PREFLIGHT_REJECTED',reason:'WIDE_QUOTE'}};
  for(const [patch,valid] of [[{},true],[{discrepancy:true},false],
    [{observation:{...audit.observation,code:'UNAVAILABLE'}},false],
    [{observation:{...audit.observation,reason:'OTHER'}},false],
    [{observation:{...audit.observation,brokerOrderId:'broker-order'}},false]]){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
    h.backend.tradeControlAudit={...audit,...patch};
    const check=tradeNodes(h).find(el=>el.tagName==='BUTTON'&&el.dataset.action==='reconcile');
    check.events.get('click')();await h.settle();
    if(valid){
      assert.equal(h.elements.get('error').hidden,true);
      assert.match(h.elements.get('message').textContent,/You approved · Submission blocked\..*No order was sent to Alpaca\./);
    }else assert.match(h.elements.get('error').textContent,/Reconciliation evidence could not be verified/);
    assert.deepEqual(h.requests.filter(request=>request.method==='POST').map(request=>[request.path,request.body]),
      [[`/api/trade-intents/${intent.id}/reconcile`,{payloadHash:intent.payloadHash}]]);
    assert.equal(h.tradeButtons().length,0);
  }
});

test('a missing audit never hides another unresolved broker observation for the same review',async()=>{
  const now=Date.now(),intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE'});
  const missing={id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:intent.id,observedAt:new Date(now-1000).toISOString(),discrepancy:true,observation:{kind:'missing',code:'ORDER_NOT_FOUND'}};
  const conflict={id:'2720f477-338d-4da9-b8c5-e1a91cf8387a',intentId:intent.id,observedAt:new Date(now).toISOString(),discrepancy:true,observation:{kind:'order',state:'ACKNOWLEDGED',brokerOrderId:'broker-order',filledQty:'0'}};
  for(const executionAudits of [[conflict,missing],[missing,conflict]]){
    const h=await makeHarness({enrolled:true,authenticated:true,intents:[intent],executionAudits,trading:tradingStatus()});
    assert.equal(h.run('state.orderAudits[state.intents[0].id].id'),conflict.id);
    assert.doesNotMatch(h.text(),/No order was sent to Alpaca|SUBMISSION BLOCKED/);
    assert.equal(tradeNodes(h).some(el=>el.textContent==='Acknowledge verified no-submission record'),false);
  }
});

test('owner acknowledgment binds the historical missing audit after a fresh separate no-submission proof',async()=>{
  const now=Date.now(),intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString()});
  const historical={id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:intent.id,observedAt:new Date(now-500).toISOString(),discrepancy:true,observation:{kind:'missing',code:'ORDER_NOT_FOUND'}};
  const proof={id:'2720f477-338d-4da9-b8c5-e1a91cf8387a',observedAt:new Date(now-300000).toISOString(),checkedAt:new Date(now).toISOString(),discrepancy:false,
    observation:{kind:'not_submitted',code:'LOCAL_PREFLIGHT_REJECTED',reason:'WIDE_QUOTE'}};
  const h=await makeHarness({enrolled:true,authenticated:true,intents:[intent],executionAudits:[historical],trading:tradingStatus({enabled:false,executionDiscrepancy:true})});
  const control=action=>tradeNodes(h).find(el=>el.tagName==='BUTTON'&&el.dataset.action===action);
  assert.equal(control('acknowledge_discrepancy'),undefined);
  h.backend.tradeControlAudit=proof;
  control('reconcile').events.get('click')();await h.settle();
  assert.equal(h.run('state.orderAudits[state.intents[0].id].id'),historical.id,'The original unresolved audit ID must survive the benign reconciliation response and list refresh.');
  assert.equal(h.requests.filter(request=>request.method==='POST').length,1,'Checking must not automatically acknowledge.');
  const acknowledge=control('acknowledge_discrepancy');
  assert.ok(acknowledge);assert.equal(acknowledge.disabled,false);
  assert.equal(acknowledge.textContent,'Acknowledge verified no-submission record');
  assert.match(h.text(),/Acknowledgment does not send an order/);
  h.backend.onTradeControl=(path,body)=>{if(path.endsWith('/recover')){assert.equal(body.auditId,historical.id);h.backend.executionAudits=[];h.backend.trading=tradingStatus();}};
  acknowledge.events.get('click')();await h.settle();
  const posts=h.requests.filter(request=>request.method==='POST');
  assert.deepEqual(posts.map(request=>request.path),[`/api/trade-intents/${intent.id}/reconcile`,`/api/trade-intents/${intent.id}/recover`]);
  assert.deepEqual(posts[1].body,{payloadHash:intent.payloadHash,action:'acknowledge_discrepancy',auditId:historical.id,note:'Owner requested the verified recovery action in Trade Review.'});
  assert.equal(control('acknowledge_discrepancy'),undefined);
  assert.equal(h.tradeButtons().length,0);
  assert.equal(h.run('state.intents[0].state'),'REJECTED');
  await h.click('sign-out');assert.equal(h.run('Object.keys(state.noSubmissionProofs).length'),0);
});

test('missing-audit acknowledgment needs current exact proof and expires without granting a submission',async()=>{
  const now=Date.now(),intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE'});
  const historical={id:'c3190196-462c-4e06-8507-d4ad07e9f918',intentId:intent.id,observedAt:new Date(now-500).toISOString(),discrepancy:true,observation:{kind:'missing',code:'ORDER_NOT_FOUND'}};
  const proof={id:'2720f477-338d-4da9-b8c5-e1a91cf8387a',observedAt:new Date(now).toISOString(),checkedAt:new Date(now).toISOString(),discrepancy:false,
    observation:{kind:'not_submitted',code:'LOCAL_PREFLIGHT_REJECTED',reason:'WIDE_QUOTE'}};
  const h=await makeHarness({enrolled:true,authenticated:true,intents:[intent],executionAudits:[historical],trading:tradingStatus()});
  h.backend.tradeControlAudit=proof;await h.run("controlTrade(state.intents[0],'reconcile')");await h.settle();
  const controls=()=>tradeNodes(h).filter(el=>el.tagName==='BUTTON'&&el.dataset.action==='acknowledge_discrepancy');
  assert.equal(controls().length,1);
  for(const change of ["state.noSubmissionProofs[state.intents[0].id].audit.checkedAt=new Date(Date.now()-60001).toISOString()",
    "state.noSubmissionProofs[state.intents[0].id].audit.checkedAt=new Date(Date.now()+10000).toISOString()",
    "state.noSubmissionProofs[state.intents[0].id].payloadHash='c'.repeat(64)"]){
    h.run(`state.noSubmissionProofs[state.intents[0].id]={audit:${JSON.stringify(proof)},payloadHash:state.intents[0].payloadHash};${change};updateClocks()`);
    assert.equal(controls()[0].disabled,true);
    await h.run("controlTrade(state.intents[0],'acknowledge_discrepancy')");
    assert.equal(h.requests.filter(request=>request.method==='POST').length,1);
  }
});

test('a contradictory broker audit suppresses the WIDE_QUOTE no-submission claim',async()=>{
  const intent=tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE'});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
  h.run(`state.orderAudits={[${JSON.stringify(intent.id)}]:{discrepancy:true,observedAt:new Date().toISOString(),observation:{state:'ACKNOWLEDGED',filledQty:0}}}; renderTrades()`);
  assert.doesNotMatch(h.text(),/blocked.*before submission|No order was sent to Alpaca/i);
  assert.match(h.text(),/Check the saved order status with Alpaca before taking another action\./);
  assert.match(h.text(),/Broker reconciliation differs from the original record/);
  assert.equal(h.tradeButtons().length,0);
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('other broker rejections and unsafe reason text do not inherit the WIDE_QUOTE explanation',async()=>{
  for(const reason of ['BROKER_REJECTED','<img src=x onerror=private-rejection-sentinel>']){
    const intent=tradeIntent({state:'REJECTED',reason,dispatchStartedAt:Date.now()-1000,brokerOrderId:'broker-order',brokerStatus:'rejected'});
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
    assert.match(h.text(),/Rejected\./);
    assert.doesNotMatch(h.text(),/blocked.*before submission|No order was sent to Alpaca|The IEX quote failed|private-rejection-sentinel/i);
    assert.equal(h.tradeButtons().length,0);
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('saved exact owner approval stays visible after broker rejection or an unknown submission without claiming success',async()=>{
  const now=Date.now(),approvedAt=new Date(now-2000).toISOString();
  for(const state of ['REJECTED','UNKNOWN']){
    const intent=tradeIntent({state,reason:state==='REJECTED'?'BROKER_REJECTED':null,createdAt:new Date(now-10000).toISOString(),updatedAt:new Date(now-1000).toISOString(),dispatchStartedAt:now-1500,
      approval:{decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt}});
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
    assert.ok(tradeNodes(h).some(el=>el.textContent.startsWith('You approved ')&&el.textContent.includes(`(${approvedAt}).`)));
    assert.match(h.text(),state==='UNKNOWN'?/Submission outcome is unknown/:/rejected/i);
    assert.doesNotMatch(h.text(),/No order was sent to Alpaca|Submission blocked|Accepted by Alpaca/);
    assert.equal(h.tradeButtons().length,0);
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('missing, mismatched or invalid approval receipts never become an owner-approval claim',async()=>{
  const now=Date.now(),createdAt=new Date(now-10000).toISOString(),expiresAt=new Date(now+60000).toISOString(),updatedAt=new Date(now-1000).toISOString();
  const valid={decision:'approve',payloadHash:'b'.repeat(64),reviewerId:'owner',approvedAt:new Date(now-2000).toISOString()};
  for(const approval of [null,{...valid,decision:'decline'},{...valid,payloadHash:'c'.repeat(64)},{...valid,reviewerId:'not-owner'},
    {...valid,approvedAt:'private-approval-sentinel'},{...valid,approvedAt:valid.approvedAt.replace('Z','+00:00')},{...valid,approvedAt:new Date(now-11000).toISOString()},
    {...valid,approvedAt:new Date(now-500).toISOString()},
    {...valid,approvedAt:expiresAt},{...valid,approvedAt:new Date(now+1000).toISOString()}]){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({state:'REJECTED',reason:'WIDE_QUOTE',createdAt,expiresAt,updatedAt,approval})]});
    assert.doesNotMatch(h.text(),/You approved|private-approval-sentinel/);
    assert.equal(h.tradeButtons().length,0);
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
  for(const state of ['PENDING','DECLINED']){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({state,createdAt,expiresAt,approval:valid})]});
    assert.doesNotMatch(h.text(),/You approved/);
    assert.equal(h.requests.some(request=>request.method==='POST'),false);
  }
});

test('an approval blocked by a known local quote check immediately preserves approval without retrying',async()=>{
  for(const reason of ['WIDE_QUOTE','PRICE_MOVED','STALE_DATA']){
  const now=Date.now(),intent=tradeIntent({createdAt:new Date(now-10000).toISOString()});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
  h.backend.tradeDecisionSavedPatch={state:'REJECTED',reason,clientOrderId:'allocated-before-validation',dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,
    approval:{decision:'approve',payloadHash:intent.payloadHash,reviewerId:'owner',approvedAt:new Date(now-1000).toISOString()}};
  h.tradeButtons().find(button=>button.dataset.decision==='approve').events.get('click')();await h.settle();
  assert.match(h.elements.get('message').textContent,/You approved · Submission blocked\..*No order was sent to Alpaca\./);
  assert.match(h.text(),/SUBMISSION BLOCKED/);
  assert.equal(h.tradeButtons().length,0);
  assert.equal(h.requests.filter(request=>request.method==='POST').length,1);
  await h.run("decideTrade(state.intents[0], 'approve')");await h.settle();
  assert.equal(h.requests.filter(request=>request.method==='POST').length,1);
  }
});

test('timeout, conflict and mismatched decision responses never claim a fill or replay the decision', async () => {
  for (const failure of ['timeout','conflict','mismatch']) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
    if(failure==='timeout') h.backend.tradeDecisionError=Object.assign(new Error('private transport sentinel'),{name:'AbortError'});
    if(failure==='conflict') h.backend.tradeConflict=true;
    if(failure==='mismatch') h.backend.tradeDecisionPatch={payloadHash:'c'.repeat(64)};
    h.tradeButtons().find(button=>button.dataset.decision==='approve').events.get('click')(); await h.settle();
    assert.match(h.elements.get('error').textContent,/refresh/i);
    assert.doesNotMatch(h.elements.get('message').textContent,/filled/i);
    await h.click('refresh');
    assert.equal(h.requests.filter(request=>request.path.endsWith('/decision')).length,1);
  }
});

test('creation failure preserves the draft and requires checking saved status before resubmitting', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  h.fillTrade(); h.backend.tradePostError=Object.assign(new Error('private transport sentinel'),{name:'AbortError'});
  await h.click('trade-create');
  assert.match(h.elements.get('error').textContent,/refresh.*resubmit/i);
  assert.equal(h.elements.get('trade-qty').value,'0.125');
  assert.equal(h.requests.filter(request=>request.method==='POST').length,1);
});

test('offline prevents live actions, and trade-only 401 clears intents and unsaved ticket', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
  h.fillTrade(); h.windowEvents.get('offline')();
  assert.equal(h.elements.get('trade-create').disabled,true);
  assert.ok(h.tradeButtons().every(button=>button.disabled));
  h.tradeButtons()[0].events.get('click')(); await h.settle();
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
  h.windowEvents.get('online')(); await h.settle();
  h.backend.tradeFailure=401; await h.click('refresh');
  assert.equal(h.run('state.intents.length'),0);
  assert.equal(h.elements.get('trade-limit').value,'');
  assert.doesNotMatch(h.text(),/Private trade rationale|Private trade risk/);
  assert.equal(h.elements.get('private-desk').hidden,true);
});

test('research prefill never chooses a symbol, quantity or price or overwrites an existing ticket', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),reports:[researchReport()]});
  const button=descendants(h.elements.get('research-reports')).find(el=>el.tagName==='BUTTON');
  assert.ok(button);
  button.events.get('click')(); await h.settle();
  assert.equal(h.elements.get('trade-qty').value,'');
  assert.equal(h.elements.get('trade-limit').value,'');
  assert.equal(h.elements.get('trade-symbol').value,'');
  assert.equal(h.elements.has('trade-rationale'),false);
  h.elements.get('trade-stop').value='95.00';
  button.events.get('click')(); await h.settle();
  assert.equal(h.elements.get('trade-stop').value,'95.00');
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('Claude account-data access requires its own explicit opt-in after trading activation', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  assert.match(markup,/Shares account cash, holdings and requested quotes with your connected Claude account/);
  await h.click('refresh');
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
  await h.click('claude-drafts-enable');
  assert.deepEqual(h.requests.filter(request=>request.method==='POST').map(request=>({path:request.path,body:request.body})),[{path:'/api/trading/claude-access',body:{enabled:true}}]);
  assert.equal(h.elements.get('claude-drafts-enable').hidden,true);
  assert.match(h.elements.get('claude-drafts-status').textContent,/allowed/i);
  const blocked=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true})});
  assert.equal(blocked.elements.get('claude-drafts-enable').disabled,true);
  await blocked.click('trading-activate');
  assert.equal(blocked.requests.some(request=>request.path==='/api/trading/claude-access'),false);
});

test('unverified intents block trade actions and valid untrusted review text is rendered literally', async () => {
  const item=tradeIntent({origin:'claude'});
  item.payload.rationale='<img src=x onerror=alert(1)> literal review';
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[item]});
  const nodes=descendants(h.elements.get('claude-intents'));
  assert.ok(nodes.some(node=>node.textContent===item.payload.rationale));
  assert.equal(nodes.some(node=>node.tagName==='IMG'),false);
  h.backend.intents=[{...item,payload:{...item.payload,order:{...item.payload.order,qty:0.125}}}];
  await h.click('refresh');
  // The malformed card is hidden and named, so it offers no actions at all.
  assert.equal(h.run('state.intents.length'),0);
  assert.ok(h.tradeButtons().every(button=>button.disabled));
  assert.match(h.run('state.tradeWarning'),/could not be verified/);
  // One unverifiable saved card must not take the rest of the app down with it.
  assert.equal(h.run('state.tradeError'),'');
  assert.equal(h.elements.get('trade-create').disabled,false);
});

test('malformed creation response keeps the ticket and never reports an order submission', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  h.fillTrade(); h.backend.tradeMalformedCreate=true;
  await h.click('trade-create');
  assert.equal(h.elements.get('trade-qty').value,'0.125');
  assert.match(h.elements.get('error').textContent,/Refresh.*resubmitting/);
  assert.equal(h.requests.filter(request=>request.method==='POST').length,1);
  assert.doesNotMatch(h.elements.get('message').textContent,/saved|accepted|filled/i);
});

test('failed cash activation or Claude access never implies authorization or retries', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true})});
  h.backend.activationFailure=503;
  await h.click('trading-activate');
  assert.equal(h.elements.get('trade-create').disabled,true);
  assert.doesNotMatch(h.text(),/Private activation sentinel/);
  h.backend.activationFailure=null;
  await h.click('trading-activate');
  h.backend.claudeAccessFailure=503;
  await h.click('claude-drafts-enable');
  assert.equal(h.elements.get('claude-drafts-enable').hidden,false);
  assert.doesNotMatch(h.text(),/Private Claude access sentinel/);
  await h.click('refresh');
  assert.equal(h.requests.filter(request=>request.path==='/api/trading/claude-access').length,1);
});

test('activation shows only allowlisted diagnostic stages, codes and HTTP statuses without retrying', async () => {
  const stages=['PREFLIGHT','CONFIGURATION_WRITE','VERIFY','PERSIST','STATUS'];
  const codes=['BROKER_REJECTED','INVALID_RESPONSE','TIMEOUT','TRANSPORT_ERROR','REDIRECT_BLOCKED','ACCOUNT_MISMATCH','DEPLOYMENT_GATE','ACCOUNT_INELIGIBLE','CASH_ONLY_NOT_CONFIRMED','NOT_CONFIGURED','CLOCK_UNAVAILABLE','UNAVAILABLE'];
  for (const [index,code] of codes.entries()) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true})});
    const stage=stages[index%stages.length],brokerStatus=index%2 ? null : 422;
    h.backend.activationFailure=503;
    h.backend.activationFailureBody={error:'Private activation sentinel',activationDiagnostic:{stage,code,brokerStatus,account:'Private account sentinel',body:'Private broker body sentinel'}};
    await h.click('trading-activate');
    const feedback=h.elements.get('error').textContent;
    assert.ok(feedback.includes(`${stage} / ${code}`));
    assert.match(feedback,/HTTP 503/);
    if (brokerStatus!==null) assert.match(feedback,/broker HTTP 422/);
    else assert.doesNotMatch(feedback,/broker HTTP/);
    assert.match(feedback,/Refresh to check trading availability before trying again/);
    assert.doesNotMatch(h.text(),/Private activation sentinel|Private account sentinel|Private broker body sentinel/);
    assert.equal(h.elements.get('trade-create').disabled,true);
    assert.equal(h.elements.get('error').focused,true);
    await h.click('refresh');
    assert.equal(h.requests.filter(request=>request.path==='/api/trading/activate').length,1);
  }
});

test('malformed activation diagnostics fall back to HTTP status without exposing their values', async () => {
  const valid={stage:'CONFIGURATION_WRITE',code:'BROKER_REJECTED',brokerStatus:422};
  const diagnostics=[null,'Private diagnostic sentinel',{...valid,stage:'Private stage sentinel'},{...valid,code:'<img src=x onerror=alert(1)>'},
    {...valid,brokerStatus:'Private status sentinel'},{...valid,brokerStatus:399},{...valid,brokerStatus:600},{...valid,brokerStatus:422.5},
    {...valid,brokerStatus:undefined}];
  for (const activationDiagnostic of diagnostics) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true})});
    h.backend.activationFailure=503;
    h.backend.activationFailureBody={error:'Private activation sentinel',activationDiagnostic};
    await h.click('trading-activate');
    assert.match(h.elements.get('error').textContent,/Diagnostic: HTTP 503\./);
    assert.doesNotMatch(h.text(),/Private.*sentinel|CONFIGURATION_WRITE|BROKER_REJECTED|broker HTTP|onerror/);
    assert.equal(h.requests.filter(request=>request.path==='/api/trading/activate').length,1);
  }
});

test('activation diagnostics preserve HTTP-only 401 feedback and clear private state before parsing', async () => {
  for (const format of ['json','html','malformed']) {
    const h=await makeHarness({enrolled:true,authenticated:true,intents:[tradeIntent()],trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true})});
    h.fillTrade();
    h.backend.activationFailure=401;h.backend.activationFailureFormat=format;h.backend.authenticated=false;
    await h.click('trading-activate');
    assert.match(h.elements.get('error').textContent,/Diagnostic: HTTP 401\./);
    assert.equal(h.run('state.auth.authenticated'),false);
    assert.equal(h.run('state.trading'),null);
    assert.equal(h.run('state.intents.length'),0);
    assert.equal(h.elements.get('trade-qty').value,'');
    assert.equal(h.elements.get('private-desk').hidden,true);
    assert.doesNotMatch(h.text(),/Private activation|Private trade/);
    assert.equal(h.requests.filter(request=>request.path==='/api/trading/activate').length,1);
  }
});

test('activation API never copies server messages and diagnostics stay confined to activation', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  const body={error:'Private server message sentinel',activationDiagnostic:{stage:'VERIFY',code:'INVALID_RESPONSE',brokerStatus:null,secret:'Private secret sentinel'}};
  h.backend.activationFailure=503;h.backend.activationFailureBody=body;
  const activation=await h.run("api('/api/trading/activate', {}).catch(error=>({message:error.message,diagnostic:error.activationDiagnostic,status:error.status}))");
  assert.doesNotMatch(JSON.stringify(activation),/Private server message sentinel|Private secret sentinel/);
  assert.equal(activation.diagnostic.code,'INVALID_RESPONSE');
  assert.equal(activation.status,503);
  h.backend.claudeAccessFailure=503;h.backend.claudeAccessFailureBody=body;
  const other=await h.run("api('/api/trading/claude-access', {enabled:true}).catch(error=>({diagnostic:error.activationDiagnostic}))");
  assert.equal(other.diagnostic,undefined);
  await h.click('claude-drafts-enable');
  assert.doesNotMatch(h.elements.get('error').textContent,/Private|VERIFY|INVALID_RESPONSE/);
});

test('activation network and malformed success failures never invent a broker diagnostic', async () => {
  for (const failure of [{error:new TypeError('Private network sentinel')},{error:Object.assign(new Error('Private timeout sentinel'),{name:'AbortError'})},{status:200}]) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,requiresCashOnlyActivation:true})});
    h.backend.activationError=failure.error;h.backend.activationFailure=failure.status;
    await h.click('trading-activate');
    assert.match(h.elements.get('error').textContent,/could not be confirmed/);
    assert.doesNotMatch(h.text(),/Private network sentinel|Private timeout sentinel|Diagnostic:|broker HTTP/);
    assert.equal(h.requests.filter(request=>request.path==='/api/trading/activate').length,1);
  }
});

test('offline trade status stops claiming verified availability and preserves the unsaved ticket through recovery', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
  h.fillTrade();
  h.windowEvents.get('offline')();
  assert.equal(h.elements.get('trade-mode').textContent,'Review desk');
  assert.match(h.elements.get('trade-sync').textContent,/Offline/);
  assert.doesNotMatch(h.elements.get('trade-notice').textContent,/Live trading is enabled/);
  assert.doesNotMatch(descendants(h.elements.get('trading-status')).map(node=>node.textContent).join(' '),/Cash-only trading enabled/);
  assert.equal(h.elements.get('trade-create').disabled,true);
  assert.equal(h.elements.get('claude-drafts-enable').disabled,true);
  assert.ok(h.tradeButtons().every(button=>button.disabled));
  assert.equal(h.elements.get('trade-qty').value,'0.125');
  assert.equal(h.elements.get('trade-limit').value,'100.00');
  h.windowEvents.get('online')();await h.settle();
  assert.match(h.elements.get('trade-sync').textContent,/Checked/);
  assert.equal(h.elements.get('trade-create').disabled,false);
  assert.equal(h.elements.get('trade-qty').value,'0.125');
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('a failed status refresh marks previous trading capability stale without discarding a ticket', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
  h.fillTrade();h.backend.authStatusFailure=503;
  await h.click('refresh');
  assert.equal(h.elements.get('trade-mode').textContent,'Review desk');
  assert.match(h.elements.get('trade-sync').textContent,/unavailable|not verified/i);
  assert.doesNotMatch(h.elements.get('trade-sync').textContent,/Checked/);
  assert.doesNotMatch(h.elements.get('trade-notice').textContent,/Live trading is enabled/);
  assert.doesNotMatch(descendants(h.elements.get('trading-status')).map(node=>node.textContent).join(' '),/Cash-only trading enabled/);
  assert.equal(h.elements.get('trade-create').disabled,true);
  assert.ok(h.tradeButtons().every(button=>button.disabled));
  assert.equal(h.elements.get('trade-qty').value,'0.125');
  assert.equal(h.elements.get('trade-limit').value,'100.00');
  h.backend.authStatusFailure=null;await h.click('refresh');
  assert.match(h.elements.get('trade-sync').textContent,/Checked/);
  assert.equal(h.elements.get('trade-create').disabled,false);
  assert.equal(h.elements.get('trade-qty').value,'0.125');
  assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('Claude access failures expose bounded HTTP status only and never retry or reflect server details', async () => {
  for (const status of [401,409,503]) {
    for (const format of ['json','html','malformed']) {
      const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
      h.fillTrade();h.backend.claudeAccessFailure=status;h.backend.claudeAccessFailureFormat=format;
      h.backend.claudeAccessFailureBody={error:'Private Claude access sentinel',activationDiagnostic:{stage:'VERIFY',code:'INVALID_RESPONSE',brokerStatus:422},account:'Private account sentinel'};
      if (status===401) h.backend.authenticated=false;
      await h.click('claude-drafts-enable');
      assert.ok(h.elements.get('error').textContent.includes(`Diagnostic: HTTP ${status}.`));
      assert.doesNotMatch(h.text(),/Private Claude access sentinel|Private Claude parsing sentinel|Private account sentinel|VERIFY|INVALID_RESPONSE|broker HTTP/);
      if (status===401) {
        assert.equal(h.run('state.auth.authenticated'),false);
        assert.equal(h.run('state.intents.length'),0);
        assert.equal(h.elements.get('trade-qty').value,'');
        assert.equal(h.elements.get('private-desk').hidden,true);
      } else assert.equal(h.elements.get('trade-qty').value,'0.125');
      await h.click('refresh');
      assert.equal(h.requests.filter(request=>request.path==='/api/trading/claude-access').length,1);
    }
  }
});

test('Claude access API drops raw messages and rejects invalid HTTP status diagnostics', async () => {
  for (const status of [400,599,'503',399,600,503.5]) {
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
    h.backend.claudeAccessFailure=status;
    h.backend.claudeAccessFailureBody={error:'Private Claude access sentinel'};
    const error=await h.run("api('/api/trading/claude-access', {enabled:true}).catch(error=>({message:error.message,status:error.status}))");
    assert.doesNotMatch(JSON.stringify(error),/Private Claude access sentinel/);
    assert.equal(error.status,Number.isInteger(status)&&status>=400&&status<=599 ? status : undefined);
  }
});

test('health is a read-only finite status view with explicit freshness and no private subjects', async()=>{
  const id='12345678-1234-1234-1234-123456789abc';
  const h=await makeHarness({enrolled:true,authenticated:true,query:'?health='+id});
  assert.ok(h.requests.some(r=>r.path==='/api/health'&&r.method==='GET'));
  assert.match(h.text(),/Operational checks current/);
  h.backend.health=healthStatus({healthy:false,incidents:[{id,kind:'broker',subject:'private-account-sentinel',code:'BROKER_UNAVAILABLE',firstSeenAt:new Date().toISOString(),lastSeenAt:new Date().toISOString(),resolvedAt:null,notification:{accepted:1,failed:0,deliveryConfirmed:false}}],lastPush:{accepted:1,failed:0,removed:0,code:'OK',attemptedAt:new Date().toISOString(),deliveryConfirmed:false}});
  await h.click('refresh');
  assert.match(h.text(),/Broker unavailable/); assert.match(h.text(),/delivery unconfirmed/i);
  assert.doesNotMatch(h.text(),/private-account-sentinel/);
  assert.ok(descendants(h.elements.get('health-details')).some(el=>el.className.includes('highlight')));
  h.backend.health.checkedAt=new Date(Date.now()-240000).toISOString(); await h.click('refresh');
  assert.match(h.elements.get('health-summary').textContent,/Stale/); assert.doesNotMatch(h.elements.get('health-summary').textContent,/current/);
  h.windowEvents.get('offline')(); assert.match(h.elements.get('health-summary').textContent,/Offline/);
  assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

const monitorPill=h=>descendants(h.elements.get('status-pills')).filter(el=>el.className.startsWith('status-pill is-'))
  .filter(el=>el.children[0].textContent==='Monitor').map(el=>`${el.className.split(' is-')[1]}:${el.children[1].textContent}`)[0];

test('every component and code the monitor can record is readable by the desk', async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  const at=new Date().toISOString();
  h.backend.health=healthStatus({
    observations:[...COMPONENTS].map(component=>({component,subject:'',ok:true,code:'OK',lastAttemptAt:at,lastSuccessAt:at,consecutiveFailures:0}))
      .concat([...CODES].map(code=>({component:'pair_bars',subject:code,ok:true,code,lastAttemptAt:at,lastSuccessAt:at,consecutiveFailures:0}))),
  });
  await h.click('refresh');
  assert.equal(monitorPill(h),'ok:OK');
});

test('a check this page does not know costs one generic row, never the whole panel', async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  const at=new Date().toISOString();
  const row=(component,code)=>({component,subject:'',ok:true,code,lastAttemptAt:at,lastSuccessAt:at,consecutiveFailures:0});
  // The live shape that blanked the panel: a component newer than the page.
  h.backend.health=healthStatus({
    observations:[row('cron','OK'),row('future_check','FUTURE_CODE')],
    incidents:[{id:'6e73ee37-7b3b-4f48-8e4a-bfd85777f6c8',kind:'future_check',subject:'',code:'FUTURE_CODE',firstSeenAt:at,lastSeenAt:at,resolvedAt:at,notification:{accepted:0,failed:0,deliveryConfirmed:false}}],
    researchRuns:[{status:'COMPLETED',outcome:'future_outcome',startedAt:at,finishedAt:at}],
    lastPush:{accepted:0,failed:0,removed:0,code:'FUTURE_CODE',attemptedAt:at,deliveryConfirmed:false},
  });
  await h.click('refresh');
  assert.doesNotMatch(h.elements.get('health-summary').textContent,/unavailable/i);
  assert.match(h.text(),/Scheduled checks/); assert.match(h.text(),/Unrecognised check/);
  assert.doesNotMatch(h.text(),/future_check|FUTURE_CODE|future_outcome/);
});

test('an open page reloads after a deploy, but not over a typed ticket', async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  let reloads=0; h.context.location.reload=()=>{reloads++;};
  h.backend.appVersion='11111111-1111-1111-1111-111111111111';
  await h.click('refresh'); await h.click('refresh'); assert.equal(reloads,0);
  h.backend.appVersion='22222222-2222-2222-2222-222222222222';
  h.fillTrade(); await h.click('refresh'); assert.equal(reloads,0);
  for(const id of ['trade-symbol','trade-qty','trade-limit'])h.elements.get(id).value='';
  await h.click('refresh'); assert.equal(reloads,1);
});

test('the monitor pill ignores expected and unverifiable records but shows real ones', async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  const at=new Date().toISOString();
  const row=(component,code)=>({component,subject:'',ok:false,code,lastAttemptAt:at,lastSuccessAt:null,consecutiveFailures:1});
  const incident=(kind,code)=>({id:crypto.randomUUID(),kind,subject:'',code,firstSeenAt:at,lastSeenAt:at,resolvedAt:null,notification:{accepted:0,failed:0,deliveryConfirmed:false}});
  h.backend.health=healthStatus({healthy:false,observations:[row('requests','UNVERIFIED')],incidents:[incident('requests','UNVERIFIED')]});
  await h.click('refresh'); assert.equal(monitorPill(h),'ok:OK');
  // The server raises this only for a short now, so it must be seen.
  h.backend.health=healthStatus({healthy:false,observations:[row('protection','PROTECTION_UNRESOLVED')],incidents:[incident('protection','PROTECTION_UNRESOLVED')]});
  await h.click('refresh'); assert.equal(monitorPill(h),'warn:1 issue');
  h.backend.health=healthStatus({healthy:false,observations:[row('broker','BROKER_UNAVAILABLE')],incidents:[incident('broker','BROKER_UNAVAILABLE')]});
  await h.click('refresh'); assert.equal(monitorPill(h),'warn:1 issue');
  h.backend.health=healthStatus({healthy:false,lastCronAt:new Date(Date.now()-600000).toISOString()});
  await h.click('refresh'); assert.equal(monitorPill(h),'warn:Late');
  h.run('state.health=null;state.healthError=false;renderStatusStrip()'); assert.equal(monitorPill(h),'idle:Checking…');
});

test('health failure and invalid response use fixed unavailable text, preserve draft, and 401 purges',async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()}); h.fillTrade();
  for(const bad of [{...healthStatus(),incidents:[{kind:'private-health-sentinel'}]},null]){
    h.backend.health=bad; await h.click('refresh');
    assert.match(h.elements.get('health-summary').textContent,/unavailable/i); assert.doesNotMatch(h.text(),/private-health-sentinel/);
    assert.equal(h.elements.get('trade-limit').value,'100.00');
  }
  h.backend.healthFailure=503; await h.click('refresh'); assert.doesNotMatch(h.text(),/Private health sentinel/);
  h.backend.healthFailure=401; await h.click('refresh');
  assert.equal(h.run('state.health'),null); assert.equal(h.elements.get('private-desk').hidden,true);
  assert.equal(h.elements.get('trade-limit').value,'');
});

test('legacy proof can be declined; missing, future, wrong-symbol, or expired proof never approves',async()=>{
  const cases=[null,contextEvidence(Date.now()+10000),contextEvidence(Date.now()-1000,{symbols:['MSFT'],quotesAsOf:[{symbol:'MSFT',timestamp:new Date(Date.now()-1000).toISOString()}]}),contextEvidence(Date.now()-901000)];
  for(const evidence of cases){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({evidence})]});
    const approve=h.tradeButtons().find(b=>b.dataset.decision==='approve'); assert.ok(!approve||approve.disabled);
    await h.run("decideTrade(state.intents[0], 'approve')"); await h.settle(); assert.equal(h.requests.some(r=>r.method==='POST'),false);
    if(evidence===null){
      const decline=h.tradeButtons().find(b=>b.dataset.decision==='decline');assert.equal(decline.disabled,false);
      decline.events.get('click')();await h.settle();assert.equal(h.requests.filter(r=>r.method==='POST').length,1);
    }
  }
});

test('approval uses earliest proof deadline and rejects changed proof even with unchanged payload hash',async()=>{
  const evidence=contextEvidence(Date.now()-120000);
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({evidence})]});
  assert.match(h.text(),/Account context checked/); assert.match(h.text(),/Order checks/);
  const timer=tradeNodes(h).find(el=>el.dataset.tradeExpires);
  assert.equal(timer.dataset.tradeExpires,evidence.validUntil);
  h.backend.tradeDecisionPatch={evidence:{...evidence,contextHash:'d'.repeat(64)}};
  h.tradeButtons().find(b=>b.dataset.decision==='approve').events.get('click')();await h.settle();
  assert.match(h.elements.get('error').textContent,/could not be confirmed/);
  assert.equal(h.requests.filter(r=>r.method==='POST').length,1);
});

for(const [minutes,age] of [[30,20],[60,45],[90,80]])test(`a ${minutes}-minute card stays reviewable and disables approval exactly at its saved deadline`,async()=>{
  const issued=Date.now()-age*60000, deadline=issued+minutes*60000;
  const evidence=contextEvidence(issued,{validUntil:new Date(deadline).toISOString()});
  const intent=tradeIntent({evidence,createdAt:new Date(issued+1000).toISOString(),expiresAt:new Date(deadline+1000).toISOString()});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[intent]});
  const approve=h.tradeButtons().find(b=>b.dataset.decision==='approve');
  assert.ok(approve,'The unexpired proposal must render an approval control');
  assert.equal(approve.disabled,false);
  const timer=tradeNodes(h).find(el=>el.dataset.tradeExpires);
  assert.equal(timer.dataset.tradeExpires,evidence.validUntil);
  let clock=deadline-1;
  h.context.Date=class extends Date{static now(){return clock;}};
  h.run('state.nextRefreshAt=Infinity; updateClocks()');assert.equal(approve.disabled,false);
  clock=deadline;h.run('updateClocks()');assert.equal(approve.disabled,true);
  await h.run("decideTrade(state.intents[0], 'approve')");await h.settle();
  assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('old 15-minute cards keep their deadline and arbitrary review lifetimes are rejected',async()=>{
  const issued=Date.now()-20*60000;
  const legacy=contextEvidence(issued);
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({evidence:legacy,expiresAt:new Date(issued+1800000).toISOString()})]});
  assert.equal(h.run('tradeDeadline(state.intents[0])'),legacy.validUntil);
  assert.ok(h.tradeButtons().every(b=>b.disabled));
  const recent=Date.now()-1000;
  for(const duration of [0,900001,1200000,1800001,3600001,4500000,5400001]){
    const invalid=contextEvidence(recent,{validUntil:new Date(recent+duration).toISOString()});
    assert.equal(h.run(`validTradeEvidence(${JSON.stringify(invalid)})`),false);
  }
});

test('malformed proof is fail-closed and expiry while page is open disables approval',async()=>{
  for(const change of [{version:2},{sourceVerification:'verified'},{contextReceiptId:'bad'},{createBefore:new Date().toISOString()},{quotesAsOf:[]},{extra:'private-evidence-sentinel'}]){
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent({evidence:contextEvidence(Date.now()-1000,change)})]});
    assert.ok(h.tradeButtons().every(b=>b.disabled));assert.doesNotMatch(h.text(),/private-evidence-sentinel/);
  }
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent()]});
  h.run(`state.intents[0].evidence=${JSON.stringify(contextEvidence(Date.now()-901000))};updateClocks()`);
  assert.ok(h.tradeButtons().every(b=>b.disabled));
});

test('historical research remains dated in Research and is not copied into a manual order',async()=>{
  const report=researchReport();report.asOf='2020-01-02T12:00:00.000Z';report.sources[0].publishedAt='2020-01-01T12:00:00.000Z';
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),reports:[report]});
  descendants(h.elements.get('research-reports')).find(el=>el.tagName==='BUTTON').events.get('click')();await h.settle();
  assert.equal(h.elements.has('trade-rationale'),false);assert.equal(h.elements.has('trade-source-published'),false);
  assert.match(h.text(),/supplied.*unverified/i);
  h.fillTrade();await h.click('trade-create');
  assert.deepEqual(Object.keys(h.requests.find(r=>r.path==='/api/trade-intents'&&r.method==='POST').body),['order']);
});

test('health renders only bounded component/outcome vocabulary, including closed-market quote coverage',async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true});
  const timestamp=new Date().toISOString();
  h.backend.health=healthStatus({healthy:false,
    observations:[{component:'broker',subject:'private-account',ok:false,code:'ACCOUNT_BLOCKED',lastAttemptAt:timestamp,lastSuccessAt:null,consecutiveFailures:1},
      {component:'quotes',subject:'private-account',ok:true,code:'MARKET_CLOSED',lastAttemptAt:timestamp,lastSuccessAt:timestamp,consecutiveFailures:0}],
    researchRuns:[{runKey:'private-run',status:'COMPLETED',outcome:'no_material_change',startedAt:timestamp,finishedAt:timestamp}]
  });
  await h.click('refresh');
  assert.match(h.text(),/Broker account is not ready for trading/); assert.match(h.text(),/Market closed; quotes not checked/);assert.match(h.text(),/No material change/);
  assert.doesNotMatch(h.text(),/private-account|private-run/);
});

test('manual creation rejects a response relabeled as Claude and keeps the unsaved ticket',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});h.backend.tradeCreateChanges={origin:'claude'};h.fillTrade();
 await h.click('trade-create');assert.match(h.elements.get('error').textContent,/creation could not be confirmed/);
 assert.equal(h.elements.get('trade-qty').value,'0.125');assert.equal(h.requests.filter(r=>r.method==='POST').length,1);
 assert.equal(h.requests.some(r=>r.path.endsWith('/decision')),false);
});

test('foreground polling refreshes broker status without making any decision', async () => {
  const h = await makeHarness({enrolled:true,authenticated:true,intents:[tradeIntent({state:'ACKNOWLEDGED'})],trading:tradingStatus()});
  h.backend.intents = [tradeIntent({state:'FILLED',filledQty:0.125})];
  h.requests.length = 0;
  h.run('state.nextRefreshAt=Date.now()-1; updateClocks()');
  await h.settle();
  assert.equal(h.run('state.intents[0].state'),'FILLED');
  assert.ok(h.requests.some(r=>r.path==='/api/trade-intents'));
  assert.ok(h.requests.every(r=>r.method==='GET'));
  const count=h.requests.length;
  h.run('updateClocks()'); await h.settle();
  assert.equal(h.requests.length,count,'polling must be bounded');
});

test('foreground polling waits while hidden, offline or an action is busy', async () => {
  const h = await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
  h.requests.length=0;
  for (const flag of ['state.busy=true','state.offline=true','document.visibilityState="hidden"']) {
    h.run('state.busy=false;state.offline=false;document.visibilityState="visible";state.nextRefreshAt=Date.now()-1;'+flag+';updateClocks()');
    await new Promise(setImmediate);
    assert.equal(h.requests.length,0);
  }
});

test('owner can revoke Claude drafts even when new trading is paused', async () => {
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({enabled:false,paused:true,claudeDraftsEnabled:true})});
  await h.click('claude-drafts-disable');
  assert.equal(h.backend.trading.claudeDraftsEnabled,false);
  assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>[r.path,r.body]),[['/api/trading/claude-access',{enabled:false}]]);
});

test('simple manual ticket keeps a chosen protective stop through refresh and an uncertain save',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),query:''});h.backend.tradeMalformedCreate=true;
 h.fillTrade();h.elements.get('trade-side').value='buy';h.elements.get('trade-qty').value='2';h.elements.get('trade-stop').value='94.50';
 await h.click('refresh');assert.equal(h.elements.get('trade-stop').value,'94.50');
 await h.click('trade-create');assert.equal(h.elements.get('trade-stop').value,'94.50');
 assert.equal(h.elements.get('trade-qty').value,'2');assert.match(h.elements.get('error').textContent,/creation could not be confirmed/);
 assert.equal(h.requests.filter(r=>r.method==='POST').length,1);assert.equal(h.requests.some(r=>r.path.endsWith('/decision')),false);
});

test('security controls verify the existing passkey before exposing a fresh recovery code',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:''});
 assert.equal(typeof h.elements.get('security-recovery-create')?.events.get('click'),'function');
 await h.click('security-recovery-create');
 const calls=h.requests.filter(r=>r.method==='POST').map(r=>r.path);
 assert.deepEqual(calls,['/api/auth/login/options','/api/auth/login/verify','/api/auth/recovery/create','/api/auth/passkeys/list']);
 assert.equal(h.elements.get('security-recovery-code').value,'r'.repeat(43));
 await h.click('security-logout-all');
 assert.equal(h.backend.authenticated,false);
 assert.equal(h.elements.get('security-recovery-code').value,'');
 assert.equal(h.storageCalls.length,0);
});

test('pause and order controls call only their exact owner routes without a submission decision',async()=>{
 const intent=tradeIntent({state:'ACKNOWLEDGED'}),h=await makeHarness({enrolled:true,authenticated:true,query:'',intents:[intent],trading:tradingStatus({paused:false})});
 assert.equal(typeof h.elements.get('trading-pause')?.events.get('click'),'function');
 await h.click('trading-pause');assert.equal(h.backend.trading.paused,true);
 const controls=tradeNodes(h).filter(e=>e.tagName==='BUTTON'&&e.parent?.className==='order-controls');
 const cancel=controls.find(e=>e.dataset.action==='cancel');assert.ok(cancel);assert.equal(cancel.disabled,false);
 cancel.events.get('click')();await h.settle();
 assert.ok(h.requests.some(r=>r.path.endsWith('/cancel')&&r.body.payloadHash===intent.payloadHash));
 assert.equal(h.run('state.intents[0].state'),'ACKNOWLEDGED','a cancellation request must not pretend to be a cancellation confirmation');
 assert.ok(!h.requests.some(r=>r.path.endsWith('/decision')));
 await h.click('trading-pause');assert.equal(h.backend.trading.paused,false);
});

test('a buy stop is optional; a supplied one needs whole shares and shows the exact preauthorized protective stop',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 h.fillTrade();h.elements.get('trade-side').value='buy';h.elements.get('trade-stop').value='101.00';
 await h.click('trade-create');assert.equal(h.requests.filter(r=>r.method==='POST').length,0);
 h.elements.get('trade-qty').value='1';h.elements.get('trade-stop').value='95.00';
 await h.click('trade-create');
 const request=h.requests.find(r=>r.path==='/api/trade-intents'&&r.method==='POST');
 assert.deepEqual(request.body.protection,{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false});
 assert.match(h.text(),/USD 95.00/);assert.match(h.text(),/separate.*stop/i);assert.match(h.text(),/earlier.*approval/i);
 assert.equal(h.elements.get('trade-stop').value,'');
 const changed=structuredClone(request.body);changed.protection.stopPrice='90.00';
 h.contextPayloadLeft=request.body;
 assert.equal(h.run(`sameTradePayload(${JSON.stringify(request.body)},${JSON.stringify(changed)})`),false);
});
test('a buy without a stop can be approved and is never nagged about a stop',async()=>{
 const base=tradeIntent(),bare={...base,payload:{...base.payload,order:{...base.payload.order,side:'buy',qty:'1'}}};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[bare]});
 assert.doesNotMatch(h.text(),/No protective stop|left unprotected|add one later/);
 assert.equal(h.tradeButtons().find(b=>b.dataset.decision==='approve').disabled,false);
});

test('a successful in-flight read cannot re-enable actions after an offline event',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',intents:[tradeIntent()],trading:tradingStatus()});
 h.fillTrade();const original=h.context.fetch;let release,entered;const paused=new Promise(resolve=>entered=resolve);
 h.context.fetch=async(path,options)=>{const response=await original(path,options);if(path==='/api/trade-intents'&&options.method==='GET'){entered();await new Promise(resolve=>release=resolve);}return response;};
 const pending=h.run('load()');await paused;h.windowEvents.get('offline')();release();await pending;
 assert.equal(h.run('state.offline'),true);assert.equal(h.run('state.ready'),false);
 assert.equal(h.elements.get('trade-create').disabled,true);assert.match(h.text(),/Offline/);
 assert.equal(h.elements.get('trade-limit').value,'100.00');
 h.context.fetch=original;h.windowEvents.get('online')();await h.settle();
 assert.equal(h.run('state.ready'),true);assert.equal(h.elements.get('trade-create').disabled,false);
});

test('protective stop cancellation binds its older parent hash and never implies cancellation confirmation or a sale',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 const base=tradeIntent(),parent={...base,payload:{...base.payload,order:{...base.payload.order,side:'buy',qty:'2'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}},state:'FILLED',filledQty:2};
 const child={id:'12345678-1234-1234-1234-123456789abc',parentId:parent.id,parentPayloadHash:parent.payloadHash,symbol:'AAPL',qty:2,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'};
 h.backend.protectionParent=parent;h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:0};
 await h.click('refresh');assert.match(h.text(),/removes|Removing/);assert.match(h.text(),/does not sell/);
 const button=descendants(h.elements.get('protection-coverage')).find(x=>x.tagName==='BUTTON');
 assert.equal(button.disabled,false);button.events.get('click')();await h.settle();
 assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>({path:r.path,body:r.body})),[{path:`/api/trade-intents/${parent.id}/cancel-protection`,body:{payloadHash:parent.payloadHash,protectionId:child.id}}]);
 assert.match(h.elements.get('message').textContent,/not confirmed/);assert.doesNotMatch(h.elements.get('message').textContent,/now unprotected/);
});

test('a stop the broker moved can actually be cancelled, not just offered',async()=>{
 // The render gate was widened for a broker-moved stop while the click handler
 // kept its own narrower state list, so the control appeared, the owner tapped
 // it, and the handler returned before sending anything: no request, no error
 // message, no operator action. NEE's unapproved stop stayed live, its shares
 // stayed reserved and every buy stayed blocked. Offering a control and acting
 // on it must be decided by the same rule.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 const base=tradeIntent(),parent={...base,payload:{...base.payload,order:{...base.payload.order,side:'buy',qty:'2'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}},state:'FILLED',filledQty:2};
 const child={id:'12345678-1234-1234-1234-123456789abc',parentId:parent.id,parentPayloadHash:parent.payloadHash,symbol:'NEE',qty:2,filledQty:0,stopPrice:'95.00',state:'UNKNOWN',reason:'PROTECTION_MISMATCH'};
 h.backend.protectionParent=parent;h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:1};
 await h.click('refresh');
 // It must say what is wrong and open itself, not hide behind a summary.
 assert.match(h.text(),/broker changed its trigger/);
 assert.match(h.text(),/does not count as protection/);
 const button=descendants(h.elements.get('protection-coverage')).find(x=>x.tagName==='BUTTON');
 assert.ok(button,'a broker-moved stop must render a cancellation control');
 assert.equal(button.disabled,false);
 button.events.get('click')();await h.settle();
 assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>({path:r.path,body:r.body})),
  [{path:`/api/trade-intents/${parent.id}/cancel-protection`,body:{payloadHash:parent.payloadHash,protectionId:child.id}}],
  'the tap must reach the server rather than returning silently');
});

test('a control that cannot act says so instead of doing nothing',async()=>{
 // An uncertain lookup is not licence to cancel, but a tap must never be a
 // silent no-op either: that is indistinguishable from a broken button.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 const base=tradeIntent(),parent={...base,payload:{...base.payload,order:{...base.payload.order,side:'buy',qty:'2'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}},state:'FILLED',filledQty:2};
 const child={id:'12345678-1234-1234-1234-123456789abc',parentId:parent.id,parentPayloadHash:parent.payloadHash,symbol:'NEE',qty:2,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'};
 h.backend.protectionParent=parent;h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:0};
 await h.click('refresh');
 const button=descendants(h.elements.get('protection-coverage')).find(x=>x.tagName==='BUTTON');
 // The order settles underneath the rendered control.
 h.run("state.protection.reviewedChildren=[{...state.protection.reviewedChildren[0],state:'UNKNOWN',reason:'PROTECTION_LOOKUP_UNCERTAIN'}]");
 button.events.get('click')();await h.settle();
 assert.equal(h.requests.filter(r=>r.method==='POST').length,0,'an uncertain lookup must not be cancelled');
 assert.match(h.elements.get('error').textContent,/no longer in a state this control can cancel/);
});

test('component health keeps unresolved failure ahead of newer success and explains recovery',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true});const at=Date.now();
 h.backend.health=healthStatus({healthy:false,observations:[
  {component:'requests',ok:false,code:'REQUEST_FAILED',lastAttemptAt:new Date(at-10000).toISOString(),lastSuccessAt:null,consecutiveFailures:1},
  {component:'requests',ok:true,code:'OK',lastAttemptAt:new Date(at).toISOString(),lastSuccessAt:new Date(at).toISOString(),consecutiveFailures:0}],
  incidents:[{id:'12345678-1234-1234-1234-123456789abc',kind:'research',code:'RESEARCH_MISSING',firstSeenAt:new Date(at).toISOString(),lastSeenAt:new Date(at).toISOString(),resolvedAt:null,notification:{accepted:0,failed:0,deliveryConfirmed:false}}]});
 await h.click('refresh');assert.match(h.text(),/Service requests: Service request failed/);assert.doesNotMatch(h.text(),/Service requests: Check passed/);
 assert.match(h.text(),/Refresh tools list/);assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('readiness flags require their own fresh timestamp instead of a fresh status retrieval',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true});
 for(const checkedAt of [null,'invalid',new Date(Date.now()-240000).toISOString(),new Date(Date.now()+60000).toISOString()]){
  h.backend.health=healthStatus({readiness:{checkedAt,accountEligible:true,cashOnlyConfiguration:true}});await h.click('refresh');
  assert.match(h.text(),/Account configuration has not been verified recently/);assert.doesNotMatch(h.text(),/Broker account: ready/);
 }
 h.backend.health=healthStatus({readiness:{checkedAt:new Date().toISOString(),accountEligible:true}});await h.click('refresh');assert.match(h.text(),/Broker account: ready/);
});

const existingPush=key=>({options:{applicationServerKey:Uint8Array.from(Buffer.from(key||'test-public-key')).buffer},toJSON:()=>({endpoint:'https://push.example/old-device',keys:{auth:'synthetic-auth',p256dh:'synthetic-key'}})});
test('existing granted push subscription is reconciled once without prompts or test alerts',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,push:{permission:'granted',subscription:existingPush()}});
 assert.equal(h.requests.filter(r=>r.path==='/api/subscriptions').length,1);assert.deepEqual(h.pushCalls,[]);
 assert.match(h.text(),/Subscription saved; delivery unconfirmed/);assert.equal(h.elements.get('send-test').disabled,false);
 h.documentEvents.get('visibilitychange')();await h.settle();assert.equal(h.requests.filter(r=>r.path==='/api/subscriptions').length,1);
 h.run('state.pushCheckedAt=Date.now()-61000');h.documentEvents.get('visibilitychange')();await h.settle();
 assert.equal(h.requests.filter(r=>r.path==='/api/subscriptions').length,2);assert.equal(h.requests.some(r=>r.path==='/api/notifications/test'),false);
});
test('subscription save failure disables claimed readiness and reconnect retries after bounded delay',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,push:{permission:'granted',subscription:existingPush(),saveFailure:503}});
 assert.equal(h.elements.get('send-test').disabled,true);assert.match(h.text(),/Notification setup is unavailable/);assert.doesNotMatch(h.text(),/private-endpoint-error-sentinel/);
 h.pushState.saveFailure=null;h.run('state.pushCheckedAt=Date.now()-61000');h.windowEvents.get('online')();await h.settle();
 assert.equal(h.elements.get('send-test').disabled,false);assert.deepEqual(h.pushCalls,[]);
});
test('mismatched push key requires explicit reconnect and never silently saves or replaces it',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,push:{permission:'granted',subscription:existingPush('different-key')}});
 assert.equal(h.requests.some(r=>r.path==='/api/subscriptions'),false);assert.deepEqual(h.pushCalls,[]);
 assert.equal(h.elements.get('send-test').disabled,true);assert.match(h.text(),/Reconnect notifications/);
});

test('explicit reconnect replaces only a mismatched subscription and confirms the replacement save',async()=>{
 const old=existingPush('different-key');let unsubscribed=0;old.unsubscribe=async()=>{unsubscribed++;return true;};
 const h=await makeHarness({enrolled:true,authenticated:true,push:{permission:'granted',subscription:old}});
 assert.equal(h.elements.get('enable-notifications').textContent,'Reconnect notifications');
 await h.click('enable-notifications');assert.equal(unsubscribed,1);assert.deepEqual(h.pushCalls,['permission','subscribe']);
 assert.equal(h.requests.filter(r=>r.path==='/api/subscriptions').length,1);assert.equal(h.elements.get('send-test').disabled,false);
});
test('failed explicit subscription reset does not create a second subscription or claim readiness',async()=>{
 const old=existingPush('different-key');old.unsubscribe=async()=>false;
 const h=await makeHarness({enrolled:true,authenticated:true,push:{permission:'granted',subscription:old}});await h.click('enable-notifications');
 assert.deepEqual(h.pushCalls,['permission']);assert.equal(h.requests.some(r=>r.path==='/api/subscriptions'),false);
 assert.equal(h.elements.get('send-test').disabled,true);assert.match(h.text(),/Reconnecting subscription failed/);
});
test('signed-out, non-standalone and ungranted sessions never resave or silently subscribe',async()=>{
 for(const options of [{authenticated:false,permission:'granted',standalone:true},{authenticated:true,permission:'default',standalone:true},{authenticated:true,permission:'granted',standalone:false}]){
  const h=await makeHarness({enrolled:true,authenticated:options.authenticated,push:{...options,subscription:existingPush()}});
  assert.deepEqual(h.pushCalls,[]);assert.equal(h.requests.some(r=>r.path==='/api/subscriptions'),false);
 }
});

test('readiness details expire on the clock tick even when refresh is busy or delayed',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true});
 h.backend.health=healthStatus({readiness:{checkedAt:new Date().toISOString(),accountEligible:true}});await h.click('refresh');
 assert.match(h.text(),/Broker account: ready/);
 h.run('state.busy=true;state.health.readiness.checkedAt=new Date(Date.now()-181000).toISOString();updateClocks()');
 assert.doesNotMatch(h.text(),/Broker account: ready/);assert.match(h.text(),/Account configuration has not been verified recently/);
});


test('operational tabs default to Today and preserve an unsaved ticket across navigation',async()=>{
 // The desk used to open on a list of holdings, so a card with a one-hour life
 // sat behind a tab. Today leads, and it is the screen that names what is
 // waiting; Holdings is one tap away and keeps everything it had.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 assert.match(markup,/id="tab-today"/);assert.match(markup,/id="tab-holdings"/);assert.match(markup,/id="panel-settings"/);
 assert.equal(h.elements.get('panel-today').hidden,false);
 for(const other of ['holdings','proposals','settings','research'])assert.equal(h.elements.get('panel-'+other).hidden,true,other+' must start hidden');
 h.fillTrade();await h.click('tab-proposals');
 assert.equal(h.elements.get('panel-today').hidden,true);assert.equal(h.elements.get('panel-proposals').hidden,false);
 assert.equal(h.elements.get('tab-proposals').getAttribute('aria-selected'),'true');
 await h.click('tab-settings');assert.equal(h.elements.get('panel-settings').hidden,false);
 await h.click('tab-holdings');assert.equal(h.elements.get('trade-symbol').value,'AAPL');
 assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('operational deep links select the appropriate tab without changing authorization',async()=>{
 // A push about one card now opens that card's tab instead of dropping the
 // owner on a list one tap away from the thing the alert was about.
 for(const [query,tab] of [['?health=12345678-1234-1234-1234-123456789abc','settings'],['?research='+researchReport().id,'research'],['?trade='+tradeIntent().id,'proposals'],['','today']]){
  const h=await makeHarness({enrolled:true,authenticated:true,query});assert.equal(h.elements.get('panel-'+tab).hidden,false,query+' should open '+tab);
  for(const other of ['today','proposals','holdings','research','settings'].filter(x=>x!==tab))assert.equal(h.elements.get('panel-'+other).hidden,true);
  h.backend.private401=true;await h.click('refresh');assert.equal(h.elements.get('private-desk').hidden,true);
 }
});

test('compact pending review keeps exact protected terms visible while supporting explanation collapses',async()=>{
 const item=tradeIntent({payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}});
 const h=await makeHarness({enrolled:true,authenticated:true,intents:[item],trading:tradingStatus()});
 const card=h.elements.get('claude-intents').children[0],disclosure=descendants(card).find(el=>el.tagName==='DETAILS'&&el.className==='trade-supporting');
 assert.ok(disclosure);assert.notEqual(disclosure.open,true);
 const visible=descendants(card).filter(el=>{for(let p=el;p;p=p.parent)if(p===disclosure)return false;return true;}).map(el=>el.textContent).join(' ');
 assert.match(visible,/100.00/);assert.match(visible,/95.00/);assert.match(visible,/GTC/);assert.match(visible,/delay|gap/);assert.match(visible,/market/);
 assert.match(visible,/Owner-entered manual order/);assert.doesNotMatch(visible,/Why this trade|Private trade rationale|Private trade risk/);assert.equal(h.tradeButtons().find(b=>b.dataset.decision==='approve').disabled,false);
});


const positionSnapshot=(changes={})=>({...brokerSnapshot(),checkedAt:new Date().toISOString(),positions:[{
 symbol:'AAPL',qty:'2.5',qtyAvailable:'0.5',avgEntryPrice:'90.00',currentPrice:'100.00',marketValue:'250.00',costBasis:'225.00',unrealizedPl:'25.00',unrealizedPlPercent:11.111111,
 acquiredAt:null,markSource:'alpaca_position',markObservedAt:new Date().toISOString(),markTimestamp:null,markIsExecutable:false,sellBlockers:[],canPrepareSell:true,...changes
}]});

test('holdings shows broker P&L and unknown holding age without treating retrieval time as quote time',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 holdingToggle(h).events.get('click')();await h.settle();
 const text=positionText(h);
 assert.match(text,/Purchase cost/);assert.match(text,/225.00/);assert.match(text,/Current worth/);assert.match(text,/250.00/);assert.match(text,/Unrealized P&L/);assert.match(text,/25.00/);assert.match(text,/Percent change/);assert.match(text,/11.11%/);assert.match(text,/Time held Unknown/);
 assert.match(text,/not an executable quote/);assert.doesNotMatch(text,/held for 0|quote observed/);
});

test('holding Sell refreshes positions and fills only available quantity without a POST or guessed limit',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.backend.broker=positionSnapshot({qtyAvailable:'0.125'});
 const button=descendants(h.elements.get('holdings-list')).find(x=>x.tagName==='BUTTON'&&x.dataset.sellSymbol==='AAPL');assert.ok(button);
 button.events.get('click')();await h.settle();
 assert.equal(h.requests.filter(x=>x.path==='/api/broker').length,2);assert.equal(h.elements.get('trade-side').value,'sell');assert.equal(h.elements.get('trade-symbol').value,'AAPL');assert.equal(h.elements.get('trade-qty').value,'0.125');assert.equal(h.elements.get('trade-limit').value,'');
 assert.equal(h.elements.get('trade-ticket').open,true);assert.equal(h.requests.some(x=>x.method==='POST'),false);
});

test('holding Sell preserves unsaved edits and refuses missing, stale, or reserved holdings',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.fillTrade();const sell=()=>descendants(h.elements.get('holdings-list')).find(x=>x.dataset.sellSymbol==='AAPL');
 sell().events.get('click')();await h.settle();assert.equal(h.elements.get('trade-limit').value,'100.00');assert.equal(h.requests.filter(x=>x.path==='/api/broker').length,1);
 h.run('clearTradeTicket()');h.backend.broker=positionSnapshot({qtyAvailable:'0',canPrepareSell:false,sellBlockers:['NO_AVAILABLE_SHARES']});
 sell().events.get('click')();await h.settle();assert.equal(h.elements.get('trade-symbol').value,'');assert.equal(h.requests.some(x=>x.method==='POST'),false);
 h.backend.broker={...positionSnapshot(),checkedAt:new Date(Date.now()-240000).toISOString()};await h.click('refresh');
 assert.equal(sell().disabled,true);
});

test('all active proposals share one inbox while durable author origin is preserved',async()=>{
 const manual=tradeIntent(),claude=tradeIntent({id:'d1b92fa2-36d4-49f4-a124-e44c3a8f2e89',origin:'claude'});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'?trade='+claude.id,intents:[manual,claude],trading:tradingStatus()});
 assert.equal(h.elements.get('panel-proposals').hidden,false);
 assert.deepEqual(h.elements.get('claude-intents').children.filter(x=>x.id).map(x=>x.id),['trade-'+claude.id,'trade-'+manual.id]);
 assert.deepEqual(h.elements.get('trade-intents').children.filter(x=>x.id).map(x=>x.id),[]);
 assert.equal(h.run('state.intents.find(i=>i.origin==="manual").origin'),'manual');
 assert.equal(h.tradeButtons().filter(x=>x.dataset.decision==='approve').length,2);
});

test('filled entries use actual fill and dated price change without invented trade P&L or holding time',async()=>{
 const at=new Date().toISOString(),item=tradeIntent({state:'FILLED',filledQty:2,payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'}},filledAveragePrice:'90.00',valuation:{checkedAt:at,fillAveragePrice:'90.00',filledAt:at,fillTimeStatus:'verified',currentPrice:'100.00',markSource:'alpaca_position',markObservedAt:at,markTimestamp:null,markIsExecutable:false,priceChangeSinceFillPercent:11.111111,attributableUnrealizedPl:null,timeHeldSeconds:null,elapsedSinceFillSeconds:1}});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',intents:[item],broker:positionSnapshot(),trading:tradingStatus()});
 const history=tradeNodes(h).find(x=>x.className==='trade-history');assert.ok(history);assert.notEqual(history.open,true);
 const text=descendants(history.children[0]).map(x=>x.textContent).join(' ');assert.match(text,/Fill price/);assert.match(text,/90.00/);assert.match(text,/11.11%/);assert.match(text,/Price change since fill/);assert.match(text,/Since fill/);assert.doesNotMatch(text,/Unrealized P&L|Time held/);
});


test('Holdings renders the complete broker position set including legacy and policy-ineligible symbols',async()=>{
 const old=positionSnapshot({symbol:'LEGACY',canPrepareSell:false,sellBlockers:['SYMBOL_NOT_ALLOWED'],avgEntryPrice:null,unrealizedPl:null,unrealizedPlPercent:null}).positions[0];
 const broker={...positionSnapshot(),positionsCount:3,positions:[positionSnapshot().positions[0],old,{...old,symbol:'OLDER'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const cards=holdingCards(h);
 assert.equal(cards.length,3);
 assert.deepEqual(cards.map(card=>descendants(card).find(el=>el.dataset.holdingSymbol).dataset.holdingSymbol),['AAPL','LEGACY','OLDER']);
 assert.match(holdingPrimary(cards[1]),/Unavailable/);
 assert.equal(descendants(cards[1]).find(x=>x.dataset.sellSymbol).disabled,true);
 // Opening the policy-ineligible one still reaches its own screen.
 descendants(cards[1]).find(x=>x.dataset.holdingSymbol).events.get('click')();await h.settle();
 assert.match(positionText(h),/Time held Unknown/);
});

test('Sell prefill cannot restore private holdings or populate a ticket after401 or an offline transition',async()=>{
 for(const failure of ['401','offline']){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
  const button=descendants(h.elements.get('holdings-list')).find(x=>x.dataset.sellSymbol);
  if(failure==='401')h.backend.private401=true;else h.backend.onBrokerRead=()=>h.windowEvents.get('offline')();
  button.events.get('click')();await h.settle();
  assert.equal(h.elements.get('trade-symbol').value,'');assert.equal(h.requests.some(x=>x.method==='POST'),false);
  if(failure==='401'){assert.equal(h.elements.get('private-desk').hidden,true);assert.equal(h.elements.get('holdings-list').children.length,0);}
  else assert.equal(descendants(h.elements.get('holdings-list')).find(x=>x.dataset.sellSymbol).disabled,true);
 }
});

test('manual Buy and keyboard tab navigation prepare only a draft with no price or stop defaults',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 let prevented=false;h.elements.get('tab-holdings').events.get('keydown')({key:'ArrowRight',preventDefault(){prevented=true;}});
 assert.equal(prevented,true);assert.equal(h.elements.get('panel-proposals').hidden,false);assert.equal(h.elements.get('tab-proposals').focused,true);
 await h.click('tab-holdings');await h.click('manual-buy');assert.equal(h.elements.get('trade-side').value,'buy');
 for(const field of ['symbol','qty','limit','stop'])assert.equal(h.elements.get('trade-'+field).value,'');
 assert.equal(h.requests.some(x=>x.method==='POST'),false);
});

test('a draft entered while Sell refresh is pending is never overwritten',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.backend.onBrokerRead=()=>{h.elements.get('trade-symbol').value='MSFT';};
 descendants(h.elements.get('holdings-list')).find(x=>x.dataset.sellSymbol).events.get('click')();await h.settle();
 assert.equal(h.elements.get('trade-symbol').value,'MSFT');assert.equal(h.elements.get('trade-side').value,'');assert.equal(h.elements.get('trade-qty').value,'');
 assert.equal(h.requests.some(x=>x.method==='POST'),false);
});

test('manual ticket needs only exact order terms and does not ask for research essays',async()=>{
 assert.doesNotMatch(markup,/id="trade-(?:rationale|risk|source-title|source-url|source-published)"/);
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});
 for(const [key,value]of Object.entries({symbol:'AAPL',side:'sell',qty:'1',limit:'100.00'}))h.elements.get('trade-'+key).value=value;
 await h.click('trade-create');const request=h.requests.find(r=>r.path==='/api/trade-intents'&&r.method==='POST');
 assert.deepEqual(request.body,{order:{symbol:'AAPL',side:'sell',qty:'1',limitPrice:'100.00',timeInForce:'day'}});
 assert.doesNotMatch(h.text(),/Why this trade|Private trade rationale|Sources/);
});

test('signed legacy holdings remain visible but never gain a Sell action',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot({symbol:'LEGACY',qty:'-0.5',qtyAvailable:null,marketValue:'-50',canPrepareSell:false,sellBlockers:['NO_AVAILABLE_SHARES']}),trading:tradingStatus()});
 assert.equal(h.elements.get('holdings-list').children.length,1);assert.match(h.text(),/-0.5 shares/);
 assert.equal(descendants(h.elements.get('holdings-list')).find(x=>x.dataset.sellSymbol).disabled,true);
});


test('compact holding row emphasizes total worth and keeps purchase and per-share facts in details',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const card=holdingCards(h)[0];
 assert.equal(holdingBody(h),undefined,'no detail panel is built until a position is opened');
 const primary=holdingPrimary(card);
 assert.match(holdingsHeader(h),/Value/);assert.match(holdingsHeader(h),/Open P&L/);
 assert.match(primary,/250.00/);assert.doesNotMatch(primary,/Purchase cost|225.00/);
 assert.equal(h.requests.some(x=>/^\/api\/holdings\/[^/]+\/details$/.test(x.path)),false,'no detail is fetched until a position is opened');
 holdingToggle(h).events.get('click')();await h.settle();
 assert.match(positionText(h),/Purchase cost.*225.00/);
 // The agreed table carries a Last column, so a per-share mark on the row is
 // intended now. What must stay in the detail is the cost side: entry price,
 // purchase cost and the labelled metric list.
 assert.doesNotMatch(primary,/Average purchase price|Current price per share|90\.00/);
 assert.equal(descendants(card).find(x=>x.dataset.holdingSymbol==='AAPL').tagName,'BUTTON');
});


function holdingDetailSnapshot(symbol='AAPL',changes={}){const at=new Date().toISOString();return {schemaVersion:1,symbol,checkedAt:at,canExecute:false,
 dividends:{status:'unavailable',currency:'USD',windowStart:'2025-11-17T00:00:00.000Z',windowEnd:at,windowBasis:'activity_created_at',coverageComplete:false,pagesRead:0,records:[],totalNetAmount:null,reason:'DIVIDENDS_UNAVAILABLE',note:'Cash dividend activity only; not lifetime income.'},
 news:{requested:true,status:'available',reason:'NO_NEWS',retrievedAt:at,queryThrough:at,possibleDelayMinutes:15,coverage:'Alpaca news coverage is not exhaustive',moreAvailable:false,articles:[]},
 evaluations:{status:'available',reason:null,snapshot:null,proposals:[],note:'No stored hold/trim/sell judgment; snapshots are dated observations.'},...changes};}
const holdingToggle=(h,symbol='AAPL')=>descendants(h.elements.get('holdings-list')).find(x=>x.dataset.holdingSymbol===symbol);
// A holding opens its own screen now, so its detail panel lives in the position
// view rather than inside the table row that linked to it.
const holdingBody=(h,symbol='AAPL')=>descendants(h.elements.get('position-view')).find(x=>x.id==='holding-details-'+symbol);
const positionNodes=h=>descendants(h.elements.get('position-view'));
const positionText=h=>positionNodes(h).map(node=>node.textContent).join(' ');

test('holding details load only on expansion and remain separate from Sell and other holdings',async()=>{
 const broker={...positionSnapshot(),positions:[...positionSnapshot().positions,{...positionSnapshot().positions[0],symbol:'MSFT'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 assert.equal(h.requests.some(r=>/^\/api\/holdings\/[^/]+\/details$/.test(r.path)),false);
 holdingToggle(h).events.get('click')();await h.settle();
 assert.ok(holdingBody(h),'opening a holding builds its detail panel');
 assert.deepEqual(h.requests.filter(r=>/^\/api\/holdings\/[^/]+\/details$/.test(r.path)).map(r=>r.path),['/api/holdings/AAPL/details']);
 // Going back and reopening the same position must not re-fetch within the
 // cache window, and must never leave MSFT's screen showing AAPL's detail.
 h.elements.get('tab-holdings').events.get('click')();await h.settle();
 holdingToggle(h).events.get('click')();await h.settle();
 assert.equal(h.requests.filter(r=>/^\/api\/holdings\/[^/]+\/details$/.test(r.path)).length,1);
 assert.equal(holdingBody(h,'MSFT'),undefined,'only the open position has a detail panel');
 assert.equal(h.requests.some(r=>r.method==='POST'),false);
 assert.match(descendants(holdingBody(h)).map(x=>x.textContent).join(' '),/Average purchase price per share.*90.00/);
});

test('holding details distinguish partial dividend cash, delayed news and unavailable evaluation judgments',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});const value=holdingDetailSnapshot();
 value.dividends={...value.dividends,status:'partial',pagesRead:1,totalNetAmount:'12.3456',reason:'DIVIDENDS_INCOMPLETE',records:[{date:'2026-11-01',netAmount:'12.3456',qty:'2.5',perShareAmount:null}]};
 value.news={...value.news,reason:null,articles:[{headline:'Verified provider headline',url:'https://example.com/news',source:'Provider source',publishedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),retrievedAt:new Date().toISOString(),symbols:['AAPL']}]};h.backend.holdingDetails={AAPL:value};
 holdingToggle(h).events.get('click')();await h.settle();const text=descendants(holdingBody(h)).map(x=>x.textContent).join(' ');
 assert.match(text,/12.35/);assert.match(text,/Partial/);assert.match(text,/activity-created/i);assert.match(text,/15 minutes/);assert.match(text,/Verified provider headline/);assert.match(text,/No stored hold\/trim\/sell judgment/);assert.doesNotMatch(text,/Dividend income.*0.00|lifetime total|Claude recommends hold/i);
});

test('holding detail failure or mismatched symbol never hides holdings or borrows another symbol data',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});h.backend.holdingDetails={AAPL:holdingDetailSnapshot('MSFT')};
 holdingToggle(h).events.get('click')();await h.settle();assert.match(descendants(holdingBody(h)).map(x=>x.textContent).join(' '),/could not be verified/);
 assert.match(h.text(),/Purchase cost/);assert.doesNotMatch(h.text(),/Private holding details sentinel/);assert.equal(h.elements.get('private-desk').hidden,false);
});

test('offline holding expansion performs no request and401 detail failures purge private rows',async()=>{
 for(const kind of ['offline','401']){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
  if(kind==='offline')h.windowEvents.get('offline')();else h.backend.private401=true;
  holdingToggle(h).events.get('click')();await h.settle();
  if(kind==='offline'){assert.equal(h.requests.some(r=>/^\/api\/holdings\/[^/]+\/details$/.test(r.path)),false);assert.match(h.text(),/Offline/);}
  else{assert.equal(h.elements.get('private-desk').hidden,true);assert.equal(h.elements.get('holdings-list').children.length,0);}
 }
});


test('holdings sort keeps missing values last in both directions and compares fractional quantities exactly',async()=>{
 const base=positionSnapshot().positions[0],broker={...positionSnapshot(),positions:[{...base,symbol:'AAPL',qty:'100000000.000000002',unrealizedPl:'-10',dayUnrealizedPlPercent:null},{...base,symbol:'MSFT',qty:'100000000.000000001',unrealizedPl:'-2',dayUnrealizedPlPercent:-2},{...base,symbol:'ZERO',qty:'1',unrealizedPl:null,dayUnrealizedPlPercent:0}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const symbols=()=>h.elements.get('holdings-list').children.flatMap(descendants).filter(x=>x.dataset.holdingSymbol).map(x=>x.dataset.holdingSymbol);
 const sort=(key,direction)=>{h.elements.get('holdings-sort').value=key;h.elements.get('holdings-direction').value=direction;h.elements.get('holdings-sort').events.get('change')();};
 sort('unrealizedPl','asc');assert.deepEqual(symbols(),['AAPL','MSFT','ZERO']);sort('unrealizedPl','desc');assert.deepEqual(symbols(),['MSFT','AAPL','ZERO']);
 sort('qty','asc');assert.deepEqual(symbols(),['ZERO','MSFT','AAPL']);sort('qty','desc');assert.deepEqual(symbols(),['AAPL','MSFT','ZERO']);
 sort('dayUnrealizedPlPercent','desc');assert.deepEqual(symbols(),['ZERO','MSFT','AAPL']);sort('dayUnrealizedPlPercent','asc');assert.deepEqual(symbols(),['MSFT','ZERO','AAPL']);
});

test('holdings search and sorting preserve the selected details and manual draft without new detail requests',async()=>{
 const base=positionSnapshot().positions[0],broker={...positionSnapshot(),positions:[base,{...base,symbol:'MSFT'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});h.fillTrade();holdingToggle(h).events.get('click')();await h.settle();
 h.elements.get('holdings-search').value='aa';h.elements.get('holdings-search').events.get('input')();
 assert.equal(holdingBody(h).hidden,false);assert.equal(h.elements.get('holdings-list').children.length,1);assert.equal(h.elements.get('trade-limit').value,'100.00');
 assert.equal(h.requests.filter(r=>/^\/api\/holdings\/[^/]+\/details$/.test(r.path)).length,1);assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

const accountSummaryFixture=(overrides={})=>({currency:'USD',availableCash:'1200.1234',availableCashBasis:'cash_capped_by_non_marginable_buying_power',initialCapital:'3000.00',initialCapitalSource:'owner_configured',equityChange:'-900.1234',equityChangePercent:-30.00411333,performanceBasis:'account_equity_vs_initial_capital',cashFlowAdjusted:false,...overrides});
const totalsFixture=()=>({scope:'open_positions',positionCount:1,marketValue:'32.4164',costBasis:'30.0009',unrealizedPl:'2.4155',unrealizedPlPercent:8.0514,dayUnrealizedPl:'-0.1001',dayUnrealizedPlPercent:-0.3078,coverage:{marketValue:'complete',costBasis:'complete',unrealizedPl:'complete',dayUnrealizedPl:'complete'},note:'Current open holdings only; excludes closed trades, cash and dividends.'});
const summaryText=h=>descendants(h.elements.get('holdings-summary')).map(x=>x.textContent).join(' ');
test('top summary separates cash and invested value from open P&L and total equity change against the configured start',async()=>{
 const broker={...positionSnapshot({marketValue:'32.4164',costBasis:'30.0009',unrealizedPl:'2.4155'}),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});const text=summaryText(h);
 const labels=descendants(h.elements.get('holdings-summary')).filter(x=>x.tagName==='DT').map(x=>x.textContent);
 assert.deepEqual(labels,['Available cash','Invested','Unrealized P&L','Total change (%)']);
 assert.match(text,/Available cash.*1,200.12/);assert.match(text,/Invested.*32.42/);assert.match(text,/Unrealized P&L.*2.42/);assert.match(text,/-30.00%/);assert.match(text,/3,000.00/);assert.match(text,/deposits and withdrawals/i);assert.doesNotMatch(text,/8.05%|Today P&L|Purchase cost|32.4164/);
 h.elements.get('holdings-search').value='NONE';h.elements.get('holdings-search').events.get('input')();assert.equal(summaryText(h),text);
 broker.accountSummary=accountSummaryFixture({availableCash:'1000.01',equityChange:'60',equityChangePercent:2});await h.click('refresh');
 assert.match(summaryText(h),/Available cash.*1,000.01/);assert.match(summaryText(h),/\+2.00%/);assert.doesNotMatch(summaryText(h),/-30.00%/);
 broker.portfolioTotals={...broker.portfolioTotals,unrealizedPl:null,unrealizedPlPercent:null,coverage:{...broker.portfolioTotals.coverage,unrealizedPl:'partial'}};await h.click('refresh');
 assert.match(summaryText(h),/Unrealized P&L Unavailable/);assert.match(summaryText(h),/\+2.00%/);assert.equal(h.requests.some(r=>r.method==='POST'),false);
});
test('summary never invents starting capital or spendable cash and invalid optional data does not hide verified holdings',async()=>{
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture()};const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 assert.match(summaryText(h),/Available cash Unavailable/);assert.match(summaryText(h),/Total change \(%;?\) Unavailable/);assert.doesNotMatch(summaryText(h),/3,000/);assert.equal(h.elements.get('holdings-list').children.length,1);
 for(const patch of [{availableCash:'-1'},{initialCapital:'0'},{equityChangePercent:Infinity},{currency:'EUR'},{cashFlowAdjusted:true},{initialCapitalSource:'guessed'}]){
  broker.accountSummary=accountSummaryFixture(patch);await h.click('refresh');assert.match(summaryText(h),/Total change \(%;?\) Unavailable/);assert.doesNotMatch(summaryText(h),/NaN|Infinity|guessed/);
 }
 broker.accountSummary=accountSummaryFixture({availableCash:null,initialCapital:null,initialCapitalSource:null,equityChange:null,equityChangePercent:null});await h.click('refresh');assert.match(summaryText(h),/Available cash Unavailable/);assert.match(summaryText(h),/Invested.*32.42/);
 h.backend.private401=true;await h.click('refresh');assert.equal(h.elements.get('holdings-summary').children.length,0);
});

test('one expanded holding refreshes after the cache interval only on a normal refresh and late results cannot restore an old selection',async()=>{
 const base=positionSnapshot().positions[0],broker={...positionSnapshot(),positions:[base,{...base,symbol:'MSFT'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});holdingToggle(h).events.get('click')();await h.settle();
 h.run("state.holdingDetails.AAPL.requestedAt=Date.now()-61000");await h.click('refresh');assert.equal(h.requests.filter(r=>r.path==='/api/holdings/AAPL/details').length,2);
 h.run('updateClocks()');await h.settle();assert.equal(h.requests.filter(r=>r.path==='/api/holdings/AAPL/details').length,2);
 let resolve;h.backend.holdingDetailsPromise=new Promise(r=>{resolve=r;});h.run("state.holdingDetails.AAPL.requestedAt=Date.now()-61000");
 positionNodes(h).find(x=>x.dataset.refreshHolding).events.get('click')();h.backend.holdingDetailsPromise=null;
 holdingToggle(h,'MSFT').events.get('click')();resolve(holdingDetailSnapshot('AAPL'));await h.settle();
 assert.equal(holdingBody(h),undefined,'AAPL is no longer the open position');
 assert.ok(holdingBody(h,'MSFT'),'MSFT is');
 assert.equal(h.run("state.holdingDetails.AAPL?.data??null"),null,'and the late AAPL response was discarded');
});

test('a late details response cannot restore signed-out data or a private holding search',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.elements.get('holdings-search').value='AAPL';h.elements.get('holdings-search').events.get('input')();
 let resolve;h.backend.holdingDetailsPromise=new Promise(r=>{resolve=r;});holdingToggle(h).events.get('click')();
 h.backend.private401=true;await h.click('refresh');resolve(holdingDetailSnapshot());await h.settle();assert.equal(h.elements.get('private-desk').hidden,true);assert.equal(h.elements.get('holdings-search').value,'');
 assert.equal(h.elements.get('holdings-list').children.length,0);assert.equal(h.run('Object.keys(state.holdingDetails).length'),0);
 assert.equal(h.requests.some(r=>r.method==='POST'),false);
});


test('valid long provider headlines do not discard unrelated holding detail sections',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});const value=holdingDetailSnapshot(),at=new Date().toISOString();
 value.news={...value.news,reason:null,articles:[{headline:'H'.repeat(600),url:'https://example.com/long-headline',source:'Provider',publishedAt:at,updatedAt:at,retrievedAt:at,symbols:['AAPL']}]};h.backend.holdingDetails={AAPL:value};
 holdingToggle(h).events.get('click')();await h.settle();const text=descendants(holdingBody(h)).map(x=>x.textContent).join(' ');assert.match(text,/Cash dividends/);assert.ok(text.includes('H'.repeat(600)));assert.doesNotMatch(text,/could not be verified/);
});


// Charts group points by their Eastern date, so a fixture anchored to "now"
// straddles midnight whenever the suite runs late and silently splits into
// more sessions than the test describes. 18:00 UTC is the middle of the
// Eastern day under both EST and EDT, and is stepped back a day when that
// moment has not happened yet.
function midSessionUtc(daysBack=0){
 const now=Date.now();
 let at=Date.parse(new Date(now).toISOString().slice(0,10)+'T18:00:00.000Z');
 if(at>now-60000)at-=86400000;
 return at-daysBack*86400000;
}
function holdingHistorySnapshot(range='1D',symbols=['AAPL'],changes={}){
 const end=midSessionUtc(),start=end-3600000,stamp=at=>new Date(at).toISOString(),frames={'1H':'1Min','1D':'5Min','1W':'30Min','1M':'1Day','3M':'1Day','1Y':'1Week','5Y':'1Month'};
 return {schemaVersion:1,range,checkedAt:new Date().toISOString(),canExecute:false,provider:{name:'Alpaca',feed:'iex',currency:'USD',adjustment:'split,spin-off'},window:{start:stamp(start),end:stamp(end+1),timeframe:frames[range],regularSessionOnly:['1H','1D','1W'].includes(range),sessionDate:'2026-11-17',baseline:'first_observed_bar_close',timestampMeaning:'bar_start',incompleteBars:'excluded'},status:'available',symbols:symbols.map(symbol=>({symbol,status:'available',reason:null,points:[{timestamp:stamp(start),price:100},{timestamp:stamp(start+1800000),price:103},{timestamp:stamp(end),price:102}],firstObservedAt:stamp(start),asOf:stamp(end),priceChange:2,priceChangePercent:2,paginationComplete:true,truncated:false})),
  benchmarks:[{symbol:'SPY',name:'S&P 500',proxy:true,status:'available',reason:null,points:[{timestamp:stamp(start),price:600},{timestamp:stamp(start+1800000),price:603},{timestamp:stamp(end),price:606}],firstObservedAt:stamp(start),asOf:stamp(end),priceChange:6,priceChangePercent:1,paginationComplete:true,truncated:false},
   ...['QQQ','DIA','IWM'].map(symbol=>({symbol,name:symbol,proxy:true,status:'unavailable',reason:'NO_BARS',points:[],firstObservedAt:null,asOf:null,priceChange:null,priceChangePercent:null,paginationComplete:true,truncated:false}))],...changes};
}
const historyReads=h=>h.requests.filter(r=>r.path.startsWith('/api/holdings/history?range='));

test('an index comparison is refused when external flows make the percentage return unverified',async()=>{
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const data=portfolioHistorySnapshot('1W');
 // Equity rose 2000 -> 3050, but 1000 of that was a deposit, so the server
 // publishes no percentage return. Plotting +52.5% would be a fabricated one.
 data.performance={...data.performance,endEquity:'3050',equityChange:'1050',netExternalFlow:'1000',pnl:'50',returnPercent:null,returnMethod:'unavailable',externalFlowCount:1};
 data.points.at(-1).equity=3050;data.status='partial';data.reason='EXTERNAL_FLOWS';
 h.backend.portfolioHistory={'1W':data};await h.click('history-range-1W');
 const text=portfolioText(h);
 assert.doesNotMatch(text,/\+52.50%/);
 assert.match(text,/Account value · USD/);
 assert.match(text,/Index comparison is unavailable for this period/);
 assert.equal(portfolioNodes(h).filter(x=>x.getAttribute?.('class')==='portfolio-benchmark-line').length,0);
});
test('each holding leads with percent and shows its gap against the chosen index',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const card=holdingCards(h)[0];
 const primary=holdingPrimary(card);
 // Holding +2.00%, SPY +1.00%, so the position is one point ahead. The column
 // names the index once in the header; the row carries only the figure.
 assert.match(holdingsHeader(h),/vs SPY/);
 assert.match(primary,/\+1\.00 pts/);
 // Both halves of open P&L stay on the row: dollars, then the percentage.
 assert.match(primary,/\$25\.00\s*\+11\.11%/);
 // Switching the comparison index updates the holding rows too, not just the
 // account panel, and says when the chosen index has no observations.
 portfolioNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='IWM').events.get('click')();await h.settle();
 assert.match(holdingsHeader(h),/vs IWM/);
 assert.doesNotMatch(holdingsHeader(h),/vs SPY/);
 // No IWM observations, so the gap column reads as a dash rather than keeping
 // the SPY figure the owner is no longer comparing against.
 assert.doesNotMatch(holdingPrimary(holdingCards(h)[0]),/pts/);
});
test('period return is reported against a switchable index proxy in percentage points',async()=>{
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 // Account +2.50%, SPY 600 -> 606 = +1.00%, so the account is 1.50 points ahead.
 assert.match(portfolioText(h),/vs S&P 500/);
 assert.match(portfolioText(h),/\+1\.50 pts/);
 assert.match(portfolioText(h),/tradeable ETF proxy for the S&P 500, not the index itself/);
 // Switching the comparison to an index with no observations says so rather
 // than falling back to SPY or inventing a number.
 portfolioNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='DIA').events.get('click')();await h.settle();
 assert.match(portfolioText(h),/vs Dow 30/);
 assert.match(portfolioText(h),/No comparable DIA observations for this period/);
 assert.doesNotMatch(portfolioText(h),/\+1\.50 pts/);
});
test('an index comparison figure is withheld when the percentage return is unverified',async()=>{
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const data=portfolioHistorySnapshot('1W');
 data.performance={...data.performance,endEquity:'3050',equityChange:'1050',netExternalFlow:'1000',pnl:'50',returnPercent:null,returnMethod:'unavailable',externalFlowCount:1};
 data.points.at(-1).equity=3050;data.status='partial';data.reason='EXTERNAL_FLOWS';
 h.backend.portfolioHistory={'1W':data};await h.click('history-range-1W');
 assert.match(portfolioText(h),/A comparison needs a verified percentage return/);
 assert.doesNotMatch(portfolioText(h),/pts/);
});
test('the account chart overlays index proxies as thin percent lines, and says they are proxies',async()=>{
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 // SPY is on by default, so the account chart is in percent mode against it.
 const text=portfolioText(h);
 assert.match(text,/Percent change from the start of this period/);
 assert.match(text,/tradeable ETF proxies/);
 assert.match(text,/not the indexes themselves/);
 const overlay=portfolioNodes(h).filter(x=>x.getAttribute?.('class')==='portfolio-benchmark-line');
 assert.equal(overlay.length,1);
 // Thin, and in the benchmark colour rather than the account line colour.
 assert.equal(overlay[0].getAttribute('stroke-width'),'1');
 assert.equal(overlay[0].getAttribute('stroke'),'#8ab4f8');
 // Enabling a benchmark with no observations names it rather than dropping it.
 portfolioNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='Nasdaq 100').events.get('click')();await h.settle();
 assert.match(portfolioText(h),/No comparable observations for QQQ/);
 portfolioNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='Nasdaq 100').events.get('click')();await h.settle();
 // Turning the only overlay off returns the chart to dollars.
 const toggle=portfolioNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='S&P 500');
 assert.equal(toggle.getAttribute('aria-pressed'),'true');
 toggle.events.get('click')();await h.settle();
 assert.match(portfolioText(h),/Account value · USD/);
 assert.equal(portfolioNodes(h).filter(x=>x.getAttribute?.('class')==='portfolio-benchmark-line').length,0);
});
test('holdings charts use actual adjusted prices and one shared range without inventing period profit',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 assert.equal(historyReads(h).length,1);
 // The chart lives on the position screen the row opens, drawn from the same
 // shared range as the account curve.
 assert.match(holdingPrimary(holdingCards(h)[0]),/\+2.00%/);
 holdingToggle(h).events.get('click')();await h.settle();
 const chart=descendants(h.elements.get('position-view')).find(x=>x.tagName==='SVG');assert.ok(chart);
 const line=descendants(chart).find(x=>x.tagName==='POLYLINE');assert.equal(line.getAttribute('points').split(' ').length,3);
 assert.match(positionText(h),/1D price.*\+2.00%/);assert.match(positionText(h),/Current worth.*250.00/);assert.doesNotMatch(positionText(h),/period profit|1D P&L/);
 await h.click('history-range-1W');assert.equal(historyReads(h).length,2);assert.equal(h.elements.get('history-range-1W').getAttribute('aria-pressed'),'true');
 await h.click('history-range-1D');assert.equal(historyReads(h).length,2);
 assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('unavailable history keeps every holding and uses a dash instead of a fabricated sparkline',async()=>{
 const broker={...positionSnapshot(),positions:[...positionSnapshot().positions,{...positionSnapshot().positions[0],symbol:'LEGACY'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const data=holdingHistorySnapshot('1M',['AAPL','LEGACY']);data.status='partial';Object.assign(data.symbols[1],{status:'unavailable',reason:'NO_BARS',points:[],firstObservedAt:null,asOf:null,priceChange:null,priceChangePercent:null});h.backend.holdingHistory={'1M':data};
 await h.click('history-range-1M');const cards=holdingCards(h);assert.equal(cards.length,2);
 // The table draws no line at all, so an unavailable range must read as a dash
 // in its own column rather than borrowing the other holding's movement.
 assert.match(holdingsHeader(h),/1M/);
 // The unavailable holding's range cell is a dash; the available one carries a
 // real movement. Comparing the two rows is what proves nothing was borrowed.
 assert.match(holdingPrimary(cards[1]),/—/);
 assert.doesNotMatch(holdingPrimary(cards[1]),/\+2\.00%/);
 assert.match(holdingPrimary(cards[0]),/\+2\.00%/);
});

test('old range, offline and unauthenticated history responses cannot replace current chart state',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 let resolve;h.backend.holdingHistoryPromises={'1H':new Promise(r=>{resolve=r;})};h.elements.get('history-range-1H').events.get('click')();
 h.elements.get('history-range-1M').events.get('click')();resolve(holdingHistorySnapshot('1H'));await h.settle();
 assert.equal(h.run('state.holdingRange'),'1M');assert.match(holdingsHeader(h),/1M/);assert.doesNotMatch(holdingsHeader(h),/1H/);
 h.windowEvents.get('offline')();const count=historyReads(h).length;h.elements.get('history-range-5Y').events.get('click')();await h.settle();assert.equal(historyReads(h).length,count);
 h.backend.holdingHistoryFailure=401;h.windowEvents.get('online')();await h.settle();assert.equal(h.elements.get('private-desk').hidden,true);assert.equal(h.run('Object.keys(state.holdingHistoryCache).length'),0);
});

test('history refresh stays bounded to the current range and cache validity tracks the whole held symbol set',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.run('for(const entry of Object.values(state.holdingHistoryCache))entry.requestedAt=Date.now()-61000');await h.click('refresh');assert.equal(historyReads(h).length,2);
 h.run('updateClocks()');await h.settle();assert.equal(historyReads(h).length,2);
 h.backend.broker={...positionSnapshot(),positions:[...positionSnapshot().positions,{...positionSnapshot().positions[0],symbol:'MSFT'}]};await h.click('refresh');assert.equal(historyReads(h).length,3);
 assert.equal(holdingCards(h).length,2);
});

test('history remains idle on other tabs and while hidden, then refreshes on return to Holdings',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.run('for(const entry of Object.values(state.holdingHistoryCache))entry.requestedAt=Date.now()-61000');await h.click('tab-research');await h.click('refresh');assert.equal(historyReads(h).length,1);
 h.run("document.visibilityState='hidden'");await h.click('tab-holdings');assert.equal(historyReads(h).length,1);
 h.run("document.visibilityState='visible'");h.documentEvents.get('visibilitychange')();await h.settle();assert.equal(historyReads(h).length,2);
});

test('foreign or invalid history cannot draw a chart or replace operational holding values',async()=>{
 for(const corrupt of [data=>{data.symbols[0].symbol='FOREIGN';},data=>{data.symbols[0].points[1].price=-1;},data=>{data.symbols[0].points[1].timestamp=data.symbols[0].points[0].timestamp;}]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});const data=holdingHistorySnapshot('1W');corrupt(data);h.backend.holdingHistory={'1W':data};await h.click('history-range-1W');
  const card=holdingCards(h)[0];assert.equal(descendants(card).some(x=>x.tagName==='SVG'),false);assert.match(holdingPrimary(card),/\$250\.00/);assert.match(h.elements.get('holding-history-status').textContent,/unavailable/i);assert.doesNotMatch(h.text(),/FOREIGN|Private history sentinel/);
 }
});

test('selected period sorting keeps unavailable symbols last and leaves total P&L unchanged',async()=>{
 const base=positionSnapshot(),broker={...base,positions:[...base.positions,{...base.positions[0],symbol:'MSFT'},{...base.positions[0],symbol:'UNKNOWN'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});const data=holdingHistorySnapshot('1W',['AAPL','MSFT','UNKNOWN']);Object.assign(data.symbols[1],{priceChange:-3,priceChangePercent:-3});data.symbols[1].points.at(-1).price=97;
 Object.assign(data.symbols[2],{status:'unavailable',reason:'NO_BARS',points:[],firstObservedAt:null,asOf:null,priceChange:null,priceChangePercent:null});data.status='partial';h.backend.holdingHistory={'1W':data};await h.click('history-range-1W');
 const names=()=>holdingCards(h).map(card=>descendants(card).find(x=>x.className==='holding-symbol').textContent);
 h.elements.get('holdings-sort').value='periodChangePercent';h.elements.get('holdings-direction').value='asc';h.elements.get('holdings-sort').events.get('change')();assert.deepEqual(names(),['MSFT','AAPL','UNKNOWN']);
 h.elements.get('holdings-direction').value='desc';h.elements.get('holdings-direction').events.get('change')();assert.deepEqual(names(),['AAPL','MSFT','UNKNOWN']);
 assert.match(holdingPrimary(holdingCards(h)[1]),/\$25\.00\s*\+11\.11%/);
 holdingToggle(h,'MSFT').events.get('click')();await h.settle();const range=positionNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='1M');range.events.get('click')();await h.settle();assert.equal(h.run('state.holdingRange'),'1M');assert.equal(h.elements.get('history-range-1M').getAttribute('aria-pressed'),'true');
});

function portfolioHistorySnapshot(range='1D',changes={}){
 const end=Date.now()-1000,span=range==='1H'?3600000:range==='1W'?604800000:range==='1D'?6.5*3600000:86400000,start=end-span,stamp=at=>new Date(at).toISOString();
 return {schemaVersion:1,range,checkedAt:stamp(end),canExecute:false,provider:{name:'Alpaca',currency:'USD'},window:{start:stamp(start),end:stamp(end),timeZone:'America/New_York',label:range==='1D'?'This session':range==='1W'?'Last 7 days':range},observed:{start:stamp(start),end:stamp(end),timeframe:range==='1H'?'1Min':range==='1D'?'5Min':range==='1W'?'1H':'1D',baselineSource:'minute_history',endSource:'account_snapshot'},status:'available',reason:null,points:[{timestamp:stamp(start),equity:2000,source:'history'},{timestamp:stamp(start+span/2),equity:2100,source:'history'},{timestamp:stamp(end),equity:2050,source:'account_snapshot'}],performance:{startEquity:'2000',endEquity:'2050',equityChange:'50',netExternalFlow:'0',pnl:'50',returnPercent:2.5,method:'equity_change_less_verified_external_flows',returnMethod:'simple_no_external_flows',flowsVerified:true,externalFlowCount:0},coverage:{history:'complete',transfers:'complete',baseline:'minute'},note:'Real account equity, including cash and positions sold during this period. No external funding occurred.',...changes};
}
const portfolioReads=h=>h.requests.filter(r=>r.path.startsWith('/api/portfolio/history?range='));
const portfolioNodes=h=>descendants(h.elements.get('portfolio-performance'));
const portfolioText=h=>portfolioNodes(h).map(x=>x.textContent).join(' ');

test('closed-session holdings show dated closing marks while cash and available shares remain current',async()=>{
 const close=new Date(Date.now()-6*3600000).toISOString(),broker={...positionSnapshot({markSource:'alpaca_regular_close_iex',markTimestamp:close}),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture(),displaySession:{isOpen:false,asOf:close,nextOpen:new Date(Date.now()+12*3600000).toISOString(),basis:'regular_close'}};
 broker.account={...broker.account,equity:'9999',displayEquity:'2100'};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 assert.match(h.elements.get('holdings-sync').textContent,/Regular-session close/);
 assert.match(summaryText(h),/2,100.00/);assert.doesNotMatch(summaryText(h),/9,999.00/);
 holdingToggle(h).events.get('click')();await h.settle();
 assert.match(positionText(h),/Regular-session close/);
 assert.match(positionText(h),/Available to sell.*0.5/);
 assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('closed account history labels its close and rejects a current-account point disguised as closing data',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const data=portfolioHistorySnapshot('1W'),close=Date.now()-6*3600000,delta=Date.parse(data.window.end)-close;
 for(const key of ['start','end']){data.window[key]=new Date(Date.parse(data.window[key])-delta).toISOString();data.observed[key]=data.window[key];}
 data.points=data.points.map(p=>({...p,timestamp:new Date(Date.parse(p.timestamp)-delta).toISOString(),source:'history'}));data.observed.endSource='regular_close';
 data.displaySession={isOpen:false,asOf:data.window.end,nextOpen:new Date(Date.now()+12*3600000).toISOString(),basis:'regular_close'};
 h.backend.portfolioHistory={'1W':data};await h.click('history-range-1W');assert.match(portfolioText(h),/Regular-session close/);assert.match(portfolioText(h),/Period P&L.*50.00/);assert.doesNotMatch(portfolioText(h),/Current account observation/);
 data.points.at(-1).source='account_snapshot';assert.equal(h.run('validPortfolioHistory('+JSON.stringify(data)+',"1W")'),false);
});

test('a market closure is drawn as a break, never as a line through the closed hours',async()=>{
 // Two regular sessions a day apart. Closed time must consume no width and no
 // segment may be painted across the overnight gap.
 const data=portfolioHistorySnapshot('1W');
 const stamp=at=>new Date(at).toISOString();
 // Two points in each of two Eastern days, both anchored mid-session so the
 // pairing cannot be broken by the hour at which the suite happens to run.
 const at=[midSessionUtc(1)-3600000,midSessionUtc(1),midSessionUtc()-3600000,midSessionUtc()];
 data.points=at.map((t,i)=>({timestamp:stamp(t),equity:2000+i*10,source:i===at.length-1?'account_snapshot':'history'}));
 data.observed={...data.observed,start:stamp(at[0]),end:stamp(at.at(-1))};
 data.window={...data.window,end:stamp(at.at(-1))};
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 h.backend.portfolioHistory={'1W':data};await h.click('history-range-1W');
 const lines=portfolioNodes(h).filter(x=>x.tagName==='POLYLINE'&&x.getAttribute('class')!=='portfolio-benchmark-line');
 assert.equal(lines.length,2);
 for(const line of lines)assert.equal(line.getAttribute('points').split(' ').length,2);
 // One divider marks the closure, sitting between the two sessions.
 const breaks=portfolioNodes(h).filter(x=>x.getAttribute?.('class')==='portfolio-session-break');
 assert.equal(breaks.length,1);
 const xs=lines.flatMap(line=>line.getAttribute('points').split(' ').map(pair=>Number(pair.split(',')[0])));
 const breakX=Number(breaks[0].getAttribute('x1'));
 assert.ok(breakX>xs[1]&&breakX<xs[2]);
 // Evenly spaced by index: the overnight step is the same width as an in-session step.
 assert.ok(Math.abs((xs[2]-xs[1])-(xs[1]-xs[0]))<0.01);
});
test('shared range controls load account period dollars and percent separately from stock movement and lifetime equity',async()=>{
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 assert.equal(portfolioReads(h).length,1);assert.match(portfolioText(h),/Period P&L.*50.00/);assert.match(portfolioText(h),/Period return.*\+2.50%/);assert.match(portfolioText(h),/This session/);assert.match(summaryText(h),/-30.00%/);
 const vertices=h=>portfolioNodes(h).filter(x=>x.tagName==='POLYLINE'&&x.getAttribute('class')!=='portfolio-benchmark-line').reduce((n,x)=>n+x.getAttribute('points').split(' ').length,0)
  +portfolioNodes(h).filter(x=>x.tagName==='CIRCLE'&&x.getAttribute('r')==='1.5').length;
 assert.equal(vertices(h),3);
 await h.click('history-range-1W');assert.equal(portfolioReads(h).length,2);assert.equal(historyReads(h).length,2);assert.match(portfolioText(h),/Last 7 days/);
 holdingToggle(h).events.get('click')();await h.settle();positionNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='1M').events.get('click')();await h.settle();
 assert.equal(portfolioReads(h).at(-1).path,'/api/portfolio/history?range=1M');assert.equal(h.run('state.holdingRange'),'1M');assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('account history works with zero current holdings and search cannot change portfolio performance',async()=>{
 const broker={...positionSnapshot(),positions:[],positionsCount:0};const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 assert.equal(portfolioReads(h).length,1);assert.equal(historyReads(h).length,0);assert.match(portfolioText(h),/Period P&L.*50.00/);
 const before=portfolioText(h);h.elements.get('holdings-search').value='NONE';h.elements.get('holdings-search').events.get('input')();assert.equal(portfolioText(h),before);assert.equal(portfolioReads(h).length,1);
});

test('portfolio chart inspection exposes actual observation timestamps and values through keyboard, pointer and touch input',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const slider=portfolioNodes(h).find(x=>x.tagName==='INPUT'&&x.type==='range');assert.ok(slider);assert.equal(slider.getAttribute('aria-label'),'Inspect account history');
 slider.value='1';slider.events.get('input')();assert.match(portfolioText(h),/2,100.00/);assert.equal(slider.getAttribute('aria-valuetext').includes('2,100.00'),true);
 slider.value='0';slider.events.get('input')();assert.match(slider.getAttribute('aria-valuetext'),/2,000.00/);assert.doesNotMatch(slider.getAttribute('aria-valuetext'),/2,100.00/);
 const chart=portfolioNodes(h).find(x=>x.tagName==='SVG');assert.equal(chart.getAttribute('preserveAspectRatio'),'none');chart.getBoundingClientRect=()=>({left:100,width:320});
 chart.events.get('pointermove')({clientX:260,pointerType:'mouse'});assert.equal(slider.value,'1');assert.match(slider.getAttribute('aria-valuetext'),/2,100.00/);
 chart.events.get('pointerdown')({clientX:420,pointerType:'touch'});assert.equal(slider.value,'2');assert.match(slider.getAttribute('aria-valuetext'),/2,050.00/);
 chart.events.get('pointerdown')({clientX:-500,pointerType:'touch'});assert.equal(slider.value,'0');assert.match(slider.getAttribute('aria-valuetext'),/2,000.00/);
});

test('external funding and incomplete transfer coverage never create a fabricated percentage or profit',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const data=portfolioHistorySnapshot('1W');data.performance={...data.performance,endEquity:'3050',equityChange:'1050',netExternalFlow:'1000',pnl:'50',returnPercent:null,returnMethod:'unavailable',externalFlowCount:1};data.points.at(-1).equity=3050;data.status='partial';data.reason='EXTERNAL_FLOWS';h.backend.portfolioHistory={'1W':data};
 await h.click('history-range-1W');assert.match(portfolioText(h),/Period P&L.*50.00/);assert.match(portfolioText(h),/Period return Unavailable/);assert.match(portfolioText(h),/Net external funding.*1,000.00/);assert.doesNotMatch(portfolioText(h),/\+52.50%/);
 const missing=portfolioHistorySnapshot('1M');missing.performance={...missing.performance,pnl:null,returnPercent:null,returnMethod:'unavailable',netExternalFlow:null,flowsVerified:false};missing.coverage.transfers='unavailable';missing.status='partial';missing.reason='TRANSFERS_UNAVAILABLE';h.backend.portfolioHistory['1M']=missing;
 await h.click('history-range-1M');assert.match(portfolioText(h),/Period P&L Unavailable/);assert.match(portfolioText(h),/Period return Unavailable/);assert.equal(portfolioNodes(h).some(x=>x.tagName==='SVG'),true);
});

test('missing baseline or empty history retains unavailable performance instead of zero and avoids an invented line',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 for(const [range,points]of [['1W',[]],['1M',[{timestamp:new Date(Date.now()-1000).toISOString(),equity:2050,source:'account_snapshot'}]]]){
  const data=portfolioHistorySnapshot(range);data.points=points;if(points.length)points[0].timestamp=data.observed.end;data.status='unavailable';data.reason='NO_HISTORY';data.observed.start=null;data.observed.baselineSource=null;data.coverage.baseline='missing';data.coverage.history='unavailable';data.performance={...data.performance,startEquity:null,equityChange:null,pnl:null,returnPercent:null,returnMethod:'unavailable'};h.backend.portfolioHistory={...h.backend.portfolioHistory,[range]:data};
  await h.click('history-range-'+range);assert.match(portfolioText(h),/Period P&L Unavailable/);assert.equal(portfolioNodes(h).some(x=>x.tagName==='SVG'),false);assert.doesNotMatch(portfolioText(h),/0.00%/);assert.match(portfolioText(h),points.length?/Only one account observation/:/No account history/);
 }
});

test('portfolio cache is bounded by range and session, reuses fresh data, and only loads while Holdings is visible',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 for(const range of ['1H','1D','1W','1M','3M','1Y','5Y'])await h.click('history-range-'+range);
 assert.equal(portfolioReads(h).length,7);assert.equal(h.run('Object.keys(state.portfolioHistoryCache).length'),7);await h.click('history-range-1D');assert.equal(portfolioReads(h).length,7);
 h.run('for(const entry of Object.values(state.portfolioHistoryCache))entry.requestedAt=Date.now()-61000');await h.click('tab-research');await h.click('refresh');assert.equal(portfolioReads(h).length,7);
 h.run("document.visibilityState='hidden'");await h.click('tab-holdings');assert.equal(portfolioReads(h).length,7);h.run("document.visibilityState='visible'");h.documentEvents.get('visibilitychange')();await h.settle();assert.equal(portfolioReads(h).length,8);
});

test('late portfolio ranges, failed broker reads and signed-out responses cannot restore private performance',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});let resolve;
 h.backend.portfolioHistoryPromises={'1W':new Promise(r=>{resolve=r;})};h.elements.get('history-range-1W').events.get('click')();h.elements.get('history-range-1M').events.get('click')();resolve(portfolioHistorySnapshot('1W'));await h.settle();assert.equal(h.run('state.holdingRange'),'1M');assert.doesNotMatch(portfolioText(h),/Last 7 days/);
 h.backend.portfolioHistoryPromises={'1H':new Promise(r=>{resolve=r;})};h.elements.get('history-range-1H').events.get('click')();h.backend.brokerFailure=503;h.elements.get('refresh').events.get('click')();await new Promise(setImmediate);resolve(portfolioHistorySnapshot('1H'));await h.settle();assert.equal(h.run('Object.keys(state.portfolioHistoryCache).length'),0);assert.doesNotMatch(portfolioText(h),/Period P&L.*50.00/);
 h.backend.brokerFailure=null;h.backend.portfolioHistoryPromises={};await h.click('refresh');h.backend.private401=true;await h.click('refresh');assert.equal(h.elements.get('portfolio-performance').children.length,0);assert.equal(h.run('Object.keys(state.portfolioHistoryCache).length'),0);
});

test('portfolio responses arriving after going offline are discarded and saved observations are marked stale',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});let resolve;
 h.backend.portfolioHistoryPromises={'1W':new Promise(r=>{resolve=r;})};h.elements.get('history-range-1W').events.get('click')();h.windowEvents.get('offline')();resolve(portfolioHistorySnapshot('1W'));await h.settle();assert.equal(h.run("Object.values(state.portfolioHistoryCache).some(e=>e.data?.range==='1W')"),false);
 h.run("state.holdingRange='1D';renderHoldings()");assert.match(portfolioText(h),/Offline.*stale/);const count=portfolioReads(h).length;h.elements.get('history-range-3M').events.get('click')();await h.settle();assert.equal(portfolioReads(h).length,count);
});

test('long-range daily baselines show their actual dates and cannot silently extend past the bounded lookback',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const data=portfolioHistorySnapshot('3M');data.observed.start=new Date(Date.parse(data.window.start)-6*86400000).toISOString();data.points[0].timestamp=data.observed.start;data.observed.baselineSource='available_history';data.coverage.baseline='partial';data.status='partial';data.reason='PARTIAL_BASELINE';data.note='Daily baseline precedes the requested start; performance covers the displayed actual dates.';h.backend.portfolioHistory={'3M':data};
 await h.click('history-range-3M');assert.match(portfolioText(h),/Period P&L.*50.00/);assert.match(portfolioText(h),/Limited coverage/);assert.match(portfolioText(h),/Observed:/);assert.doesNotMatch(portfolioText(h),/History starts within/);
 const invalid=portfolioHistorySnapshot('1Y');invalid.observed.start=new Date(Date.parse(invalid.window.start)-8*86400000).toISOString();invalid.points[0].timestamp=invalid.observed.start;invalid.observed.baselineSource='available_history';invalid.coverage.baseline='partial';invalid.status='partial';h.backend.portfolioHistory['1Y']=invalid;
 await h.click('history-range-1Y');assert.match(portfolioText(h),/Period P&L Unavailable/);assert.equal(portfolioNodes(h).some(x=>x.tagName==='SVG'),false);
});

test('invalid portfolio identity, cashflow method or observations fail safely without hiding current holdings',async()=>{
 for(const corrupt of [d=>{d.range='FOREIGN';},d=>{d.points[1].timestamp=d.points[0].timestamp;},d=>{d.performance.flowsVerified=false;},d=>{d.performance.returnMethod='time_weighted';},d=>{d.points[1].equity=Infinity;},d=>{d.note='X'.repeat(2001);}]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});const data=portfolioHistorySnapshot('1W');corrupt(data);h.backend.portfolioHistory={'1W':data};await h.click('history-range-1W');assert.match(portfolioText(h),/unavailable/i);assert.equal(portfolioNodes(h).some(x=>x.tagName==='SVG'),false);assert.equal(h.elements.get('holdings-list').children.length,1);assert.doesNotMatch(portfolioText(h),/FOREIGN|Infinity|time_weighted/);
 }
});

test('optional attached analysis survives exact owner review without granting Claude provenance',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});h.fillTrade();
 const fields={'analysis-reason':'Codex review: reduce unsupported high-volatility exposure.','analysis-risk':'A rebound could make this sale costly; prices and limits need fresh validation.','analysis-source-title':'Dated company earnings','analysis-source-url':'https://www.sec.gov/newsroom'};
 for(const [key,value]of Object.entries(fields))h.elements.get('trade-'+key).value=value;
 await h.click('trade-create');const r=h.requests.find(r=>r.path==='/api/trade-intents'&&r.method==='POST');
 assert.equal(r.body.rationale,'Attached analysis: '+fields['analysis-reason']);assert.equal(r.body.risk,fields['analysis-risk']);
 assert.deepEqual(r.body.sources,[{title:fields['analysis-source-title'],url:fields['analysis-source-url']}]);
 assert.equal(h.backend.intents[0].origin,'manual');assert.match(h.text(),/Attached analysis.*Codex review/);assert.match(h.text(),/Dated company earnings/);
 assert.equal(h.elements.get('trade-analysis-reason').value,'');assert.equal(h.requests.some(r=>/\/decision$/.test(r.path)),false);
});
test('incomplete optional analysis cannot be silently discarded or saved',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});h.fillTrade();h.elements.get('trade-analysis-reason').value='Codex review: supported exit rationale.';
 await h.click('trade-create');assert.equal(h.requests.some(r=>r.method==='POST'),false);assert.match(h.text(),/Complete.*analysis/i);assert.equal(h.elements.get('trade-analysis-reason').value,'Codex review: supported exit rationale.');
});
test('changed saved analysis is rejected and the complete draft is preserved',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus()});h.fillTrade();
 for(const [key,value]of Object.entries({'analysis-reason':'Codex review: reduce unsupported high-volatility exposure.','analysis-risk':'Potential rebound and execution uncertainty.','analysis-source-title':'Dated company earnings','analysis-source-url':'https://www.sec.gov/newsroom'}))h.elements.get('trade-'+key).value=value;
 h.backend.tradeCreateChanges={payload:tradeIntent().payload};await h.click('trade-create');assert.match(h.text(),/could not be confirmed/i);assert.match(h.elements.get('trade-analysis-reason').value,/Codex review/);
});

test('temporary high-turnover status displays actual limits and expiry without enabling approvals at expiry',async()=>{
 const now=Date.now(),transition={id:'transition-20261118-noon-v1',active:true,activatedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+60000).toISOString(),inventoryHash:'a'.repeat(64)};
 const trading=tradingStatus({policyVersion:'phone-transition-fixture',transition,limits:{grossPercent:80,namePercent:10,sectorPercent:25,dailyTurnoverPercent:120,slicePercent:10,minIntervalMinutes:1}});
 const intent=tradeIntent({policyVersion:trading.policyVersion});const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading,intents:[intent]});
 await h.click('tab-settings');assert.match(h.text(),/Temporary transition.*120%.*10%.*2 minutes/);assert.match(h.text(),/ends.*UTC/i);
 await h.click('tab-holdings');assert.equal(h.tradeButtons().find(b=>b.dataset.decision==='approve').disabled,false);
 h.context.Date=class extends Date{static now(){return now+60000;}};await h.run('updateTradeControls()');
 assert.equal(h.tradeButtons().find(b=>b.dataset.decision==='approve').disabled,true);assert.equal(h.tradeButtons().find(b=>b.dataset.decision==='decline').disabled,true);assert.equal(h.elements.get('trade-create').disabled,true);
 await h.run("decideTrade(state.intents[0],'approve')");await h.settle();assert.equal(h.requests.some(r=>/\/decision$/.test(r.path)),false);
});
test('invalid transition metadata cannot produce an actionable trading status',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({transition:{id:'transition',active:true,activatedAt:'invalid',expiresAt:'invalid',inventoryHash:'x'}})});
 assert.equal(h.elements.get('trade-create').disabled,true);assert.match(h.text(),/unavailable|could not be verified/i);
});

test('array-valued transition hash cannot be coerced into valid policy metadata',async()=>{
 const at=Date.now(),transition={id:'transition',active:true,activatedAt:new Date(at-1000).toISOString(),expiresAt:new Date(at+60000).toISOString(),inventoryHash:['a'.repeat(64)]};
 const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({transition,limits:{grossPercent:80,namePercent:10,sectorPercent:25,dailyTurnoverPercent:120,slicePercent:10,minIntervalMinutes:1}})});
 assert.equal(h.elements.get('trade-create').disabled,true);
});

test('zero-interval transition renders no timed delay and accepts valid pending reviews',async()=>{
 const now=Date.now(),transition={id:'transition-20261118-noon-v1',active:true,activatedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+60000).toISOString(),inventoryHash:'a'.repeat(64)};
 const trading=tradingStatus({transition,limits:{grossPercent:80,namePercent:10,sectorPercent:25,dailyTurnoverPercent:120,slicePercent:10,minIntervalMinutes:0}});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading,intents:[tradeIntent()]});
 await h.click('tab-settings');assert.match(h.text(),/No timed delay between approvals/i);
 await h.click('tab-holdings');assert.equal(h.tradeButtons().find(b=>b.dataset.decision==='approve').disabled,false);
});

test('manual proposal deep links and newly saved tickets open the shared proposals tab',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,intents:[tradeIntent()],trading:tradingStatus()});assert.equal(h.elements.get('panel-proposals').hidden,false);
 await h.click('tab-holdings');h.fillTrade();await h.click('trade-create');assert.equal(h.elements.get('panel-proposals').hidden,false);assert.equal(h.elements.get('trade-symbol').value,'');
 assert.equal(h.requests.some(r=>/\/decision$/.test(r.path)),false);
});

test('transition review countdown ends at the policy deadline even when the card has ninety minutes of context',async()=>{
 const now=Date.now(),expiry=new Date(now+120000).toISOString(),transition={id:'transition-20261118-noon-v1',active:true,activatedAt:new Date(now-1000).toISOString(),expiresAt:expiry,inventoryHash:'a'.repeat(64)};
 const trading=tradingStatus({transition,limits:{grossPercent:80,namePercent:10,sectorPercent:25,dailyTurnoverPercent:120,slicePercent:10,minIntervalMinutes:0}}),intent=tradeIntent({expiresAt:new Date(now+5400000).toISOString(),evidence:contextEvidence(now-1000,{validUntil:new Date(now+5399000).toISOString()})});
 const h=await makeHarness({enrolled:true,authenticated:true,trading,intents:[intent]});assert.equal(h.run('tradeDeadline(state.intents[0])'),expiry);
 const clock=tradeNodes(h).find(el=>el.dataset.tradeExpires);assert.equal(clock.dataset.tradeExpires,expiry);
});

test('Holdings contains only Recent orders while the manual ticket lives in Proposals',async()=>{
 const holdings=markup.slice(markup.indexOf('<section id="panel-holdings"'),markup.indexOf('<section id="panel-proposals"'));
 const proposals=markup.slice(markup.indexOf('<section id="panel-proposals"'),markup.indexOf('<section id="panel-settings"'));
 assert.match(holdings,/>Recent orders<\/h2>/);assert.doesNotMatch(holdings,/id="trade-ticket"/);assert.match(proposals,/id="trade-ticket"/);
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});await h.click('manual-buy');assert.equal(h.elements.get('panel-proposals').hidden,false);assert.equal(h.elements.get('trade-ticket').open,true);
});

test('a ten-minute context proof is accepted and one unverifiable card never hides the others',async()=>{
 const now=Date.now()-1000;
 // The server issues createBefore at issuedAt+10min; the client must accept it.
 const current=tradeIntent({id:'11111111-1111-4111-8111-111111111111',evidence:contextEvidence(now,{createBefore:new Date(now+600000).toISOString()})});
 // A card whose proof uses an unsupported window must not take the rest down.
 const broken=tradeIntent({id:'22222222-2222-4222-8222-222222222222',evidence:contextEvidence(now,{createBefore:new Date(now+300000).toISOString()})});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[current,broken]});
 assert.equal(h.run('state.intents.length'),1);
 assert.equal(h.run('state.intents[0].id'),'11111111-1111-4111-8111-111111111111');
 assert.equal(h.run('state.hiddenIntents'),1);
 // A hidden card is a warning, never a hard error: it must not disable the
 // cards that did verify.
 assert.equal(h.run('state.tradeError'),'');
 assert.match(h.run('state.tradeWarning'),/1 saved trade could not be verified/);
 assert.match(h.run('state.tradeWarning'),/can still be approved/);
 const text=tradeNodes(h).map(x=>x.textContent).join(' ');
 assert.doesNotMatch(text,/Approve unavailable/);
});

test('a disabled Approve always states its reason instead of greying out silently',async()=>{
 const blocked=tradingStatus({enabled:false,blockReasons:['The owner paused new live submissions.']});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:blocked,intents:[tradeIntent()]});
 const text=tradeNodes(h).map(x=>x.textContent).join(' ');
 assert.match(text,/Approve unavailable/);
 assert.match(text,/The owner paused new live submissions/);
});
test('an approvable card shows no blocked reason',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[tradeIntent()]});
 const text=tradeNodes(h).map(x=>x.textContent).join(' ');
 assert.doesNotMatch(text,/Approve unavailable/);
});

// "Retry with fresh data" helpers. The quote is read from the owner-only quotes
// route at the moment of the tap; nothing here may fall back to a stored or cached one.
const liveBook=(overrides={},at=Date.now())=>({schemaVersion:1,checkedAt:new Date(at).toISOString(),canExecute:false,feed:'iex',
 note:'Observed IEX quote for display.',
 quotes:{AAPL:{bid:'99.9000',ask:'100.1000',spread:'0.2000',observedAt:new Date(at).toISOString(),status:'available',...overrides}}});
const blockedCard=(order,protection,extra={})=>tradeIntent({id:'33333333-3333-4333-8333-333333333333',state:'REJECTED',reason:'PRICE_MOVED',
 dispatchStartedAt:null,brokerOrderId:null,brokerStatus:null,clientOrderId:null,filledQty:0,
 payload:{...tradeIntent().payload,order,...(protection?{protection}:{})},...extra});
const buyOrder={symbol:'AAPL',side:'buy',qty:'4',limitPrice:'90.00',timeInForce:'day'};
const buyStop={type:'stop',stopPrice:'80.00',timeInForce:'gtc',extendedHours:false};
const quoteReads=h=>h.requests.filter(request=>request.path.startsWith('/api/quotes'));
const tapRetry=async h=>{
 const retry=tradeNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='Retry with fresh data');
 assert.ok(retry,'A blocked card must offer a retry');
 retry.events.get('click')();await h.settle();
};
const ticketIsEmpty=h=>['symbol','side','qty','limit','stop'].every(field=>!h.elements.get('trade-'+field).value);

test('a locally blocked card offers a one-click fresh review without resubmitting it',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  intents:[blockedCard(buyOrder,buyStop)],quotes:liveBook()});
 await tapRetry(h);
 // Every reviewed term carries over; only the limit is repriced off the live book.
 assert.equal(h.elements.get('trade-symbol').value,'AAPL');
 assert.equal(h.elements.get('trade-side').value,'buy');
 assert.equal(h.elements.get('trade-qty').value,'4');
 assert.equal(h.elements.get('trade-stop').value,'80.00');
 assert.equal(h.elements.get('trade-limit').value,'101.11');
 // Preparing a retry must never send anything.
 assert.equal(h.requests.some(r=>r.method==='POST'),false);
});

test('"retry with fresh data" reprices off the live book instead of reusing the refused limit',async()=>{
 // It refetched the quote and then copied the exact limit that had just been
 // refused, so a PRICE_MOVED card failed again on every single retry.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[blockedCard(buyOrder,buyStop)],trading:tradingStatus(),quotes:liveBook()});
 await tapRetry(h);
 // ceil-to-cent(100.10 ask x 1.01) = 101.11, so it cannot fall back inside the ask.
 assert.equal(h.elements.get('trade-limit').value,'101.11','the limit comes from the current ask, not the refused one');
 assert.notEqual(h.elements.get('trade-limit').value,'90.00');
 assert.equal(h.elements.get('trade-symbol').value,'AAPL');
 assert.equal(h.elements.get('trade-qty').value,'4');
 assert.equal(h.requests.some(request=>request.method==='POST'),false,'repricing sends nothing');
 assert.match(h.elements.get('message').textContent,/Nothing has been sent/);
 assert.match(h.elements.get('message').textContent,/approve it with your normal tap/);
});

test('retry reads the live quote at the moment of the tap, not the one stored or cached earlier',async()=>{
 // A pending AAPL card makes the desk cache an AAPL quote at load (15 s TTL). The
 // market then moves; the tap must see the move, so it must make its own read.
 const pending=tradeIntent({id:'c1b92fa2-36d4-49f4-a124-e44c3a8f2e89',state:'PENDING',
  payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'1',limitPrice:'101.00',timeInForce:'day'},protection:buyStop}});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[pending,blockedCard(buyOrder,buyStop)],trading:tradingStatus(),quotes:liveBook()});
 const before=quoteReads(h).length;
 assert.ok(before>=1,'the desk cached a display quote when it loaded');
 // The market moves between card creation and the tap.
 h.backend.quotes=liveBook({bid:'119.9000',ask:'120.1000',spread:'0.2000'});
 await tapRetry(h);
 assert.equal(quoteReads(h).length,before+1,'the tap made its own uncached read');
 // 120.10 x 1.01 = 121.301, rounded UP to the cent.
 assert.equal(h.elements.get('trade-limit').value,'121.31','priced off the quote at tap time, not the stored 100.10');
 // A second tap after the book moves again reads again.
 for(const field of ['symbol','side','qty','limit','stop','analysis-reason','analysis-risk','analysis-source-title','analysis-source-url'])h.elements.get('trade-'+field).value='';
 h.backend.quotes=liveBook({bid:'129.9000',ask:'130.0000',spread:'0.1000'});
 await tapRetry(h);
 assert.equal(h.elements.get('trade-limit').value,'131.30','130.00 x 1.01 is exact: 131.30');
 assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('retry rounds the limit the way the side needs: a sell floors, a buy ceils, to the cent',async()=>{
 const sell={symbol:'AAPL',side:'sell',qty:'4',limitPrice:'90.00',timeInForce:'day'};
 const cases=[
  [sell,{bid:'99.9000',ask:'100.1000'},'98.90'],   // 99.90 x 0.99 = 98.901  -> floor 98.90
  [sell,{bid:'50.0100',ask:'50.0300'},'49.50'],    // 50.01 x 0.99 = 49.5099 -> floor 49.50
  [buyOrder,{bid:'50.0000',ask:'50.0100'},'50.52'] // 50.01 x 1.01 = 50.5101 -> ceil  50.52
 ];
 for(const [order,book,expected] of cases){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
   intents:[blockedCard(order,order.side==='buy'?{...buyStop,stopPrice:'40.00'}:undefined)],
   quotes:liveBook({...book,spread:(Number(book.ask)-Number(book.bid)).toFixed(4)})});
  await tapRetry(h);
  assert.equal(h.elements.get('trade-limit').value,expected,`${order.side} ${JSON.stringify(book)}`);
 }
});

test('retry recomputes a short buy-stop to stay at least 2% above the new limit and above the ask',async()=>{
 const short={symbol:'AAPL',side:'short',qty:'4',limitPrice:'100.00',timeInForce:'day'};
 const stopAt=stopPrice=>({type:'stop',stopPrice,timeInForce:'gtc',extendedHours:false});
 // 99.90 bid x 0.99 = 98.901 -> floor 98.90. Original stop distance was exactly 2%, so 98.90 x 1.02 = 100.878 -> 100.88.
 let h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  intents:[blockedCard(short,stopAt('102.00'))],quotes:liveBook()});
 await tapRetry(h);
 assert.equal(h.elements.get('trade-limit').value,'98.90');
 assert.equal(h.elements.get('trade-stop').value,'100.88');
 assert.ok(Number(h.elements.get('trade-stop').value)>=Number(h.elements.get('trade-limit').value)*1.02);
 // A wider original distance (5%) is kept when it is larger than 2%: 98.90 x 1.05 = 103.845 -> 103.85.
 h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  intents:[blockedCard(short,stopAt('105.00'))],quotes:liveBook()});
 await tapRetry(h);
 assert.equal(h.elements.get('trade-stop').value,'103.85');
 // The approval check needs the stop strictly above the ask, so a wide book lifts it past the ask.
 h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  intents:[blockedCard(short,stopAt('102.00'))],quotes:liveBook({bid:'99.9000',ask:'104.0000',spread:'4.1000'})});
 await tapRetry(h);
 assert.equal(h.elements.get('trade-stop').value,'104.01');
 assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('retry refuses a missing, crossed or stale quote with a clear message and prepares nothing',async()=>{
 const stale=new Date(Date.now()-31*60000).toISOString();
 for(const [label,book,pattern] of [
  ['unavailable',liveBook({bid:null,ask:null,spread:null,status:'unavailable'}),/No live quote is available for AAPL/],
  ['crossed',liveBook({bid:'101.0000',ask:'100.0000',spread:'-1.0000'}),/crossed/],
  ['stale',liveBook({observedAt:stale}),/31 minutes old, older than the 30-minute limit/],
  ['no timestamp',liveBook({observedAt:null}),/no valid timestamp/]]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
   intents:[blockedCard(buyOrder,buyStop)],quotes:book});
  await tapRetry(h);
  assert.match(h.elements.get('error').textContent,pattern,label);
  assert.match(h.elements.get('error').textContent,/Nothing was sent/,label);
  assert.equal(ticketIsEmpty(h),true,`${label}: the refused limit must not be carried into the ticket`);
  assert.equal(h.requests.some(request=>request.method==='POST'),false,label);
 }
 // A quote just inside the 30-minute limit is accepted.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  intents:[blockedCard(buyOrder,buyStop)],quotes:liveBook({observedAt:new Date(Date.now()-29*60000).toISOString()})});
 await tapRetry(h);
 assert.equal(h.elements.get('trade-limit').value,'101.11');
});

test('retry reports a failed live read instead of silently keeping the refused limit',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  intents:[blockedCard(buyOrder,buyStop)],quotes:null});
 await tapRetry(h);
 assert.match(h.elements.get('error').textContent,/live quote could not be read/);
 assert.equal(ticketIsEmpty(h),true);
});

test('retry creates and approves nothing: only the ticket is filled, and the owner still has to create and approve',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus(),
  intents:[blockedCard(buyOrder,buyStop)],quotes:liveBook()});
 const before=h.requests.length;
 await tapRetry(h);
 const sent=h.requests.slice(before);
 assert.deepEqual(sent.map(request=>`${request.method} ${request.path}`),['GET /api/quotes?symbols=AAPL'],'one read-only quote request and nothing else');
 assert.equal(h.requests.some(request=>/\/decision$|\/trade-intents$/.test(request.path)&&request.method==='POST'),false);
 assert.equal(h.backend.intents.length,1,'no new card exists until the owner presses create');
});

test('retry stays hidden on pair cards and pair legs',async()=>{
 const leg=blockedCard(buyOrder,undefined,{});
 leg.payload={...leg.payload,pairLeg:{pairId:'11111111-1111-4111-8111-111111111111',leg:2,parentHash:'a'.repeat(64)}};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[leg],quotes:liveBook()});
 assert.match(tradeNodes(h).map(x=>x.textContent).join(' '),/AAPL/,'the leg itself is on screen');
 assert.equal(tradeNodes(h).some(x=>x.tagName==='BUTTON'&&x.textContent==='Retry with fresh data'),false);
});

test('the browser accepts exactly the context proofs the worker accepts',async()=>{
 const {validateContextEvidence}=await import('../src/context-proof.mjs');
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 const now=Date.parse('2026-11-19T17:10:40.945Z');
 const proof=(overrides={},quoteAgeMs=0)=>({
  version:1,contextReceiptId:'6e73ee37-7b3b-4f48-8e4a-bfd85777f6c8',contextHash:'c'.repeat(64),
  issuedAt:new Date(now).toISOString(),createBefore:new Date(now+600000).toISOString(),validUntil:new Date(now+5400000).toISOString(),
  symbols:['NVDA'],quotesAsOf:[{symbol:'NVDA',timestamp:new Date(now-quoteAgeMs).toISOString()}],sourceVerification:'unverified',...overrides});
 const cases=[
  ['current 10-minute window, 90-minute review',proof(),0],
  ['60-minute legacy review deadline',proof({validUntil:new Date(now+3600000).toISOString()}),0],
  ['30-minute legacy review deadline',proof({validUntil:new Date(now+1800000).toISOString()}),0],
  ['unsupported 75-minute deadline',proof({validUntil:new Date(now+4500000).toISOString()}),0],
  ['unsupported 91-minute deadline',proof({validUntil:new Date(now+5460000).toISOString()}),0],
  ['legacy 2-minute window',proof({createBefore:new Date(now+120000).toISOString()}),0],
  ['unsupported 5-minute window',proof({createBefore:new Date(now+300000).toISOString()}),0],
  ['15-minute review deadline',proof({validUntil:new Date(now+900000).toISOString()}),0],
  ['unsupported 45-minute deadline',proof({validUntil:new Date(now+2700000).toISOString()}),0],
  ['quote 14 minutes old',proof(),840000],
  ['quote 29 minutes old',proof(),1740000],
  ['quote 31 minutes old',proof(),1860000],
  ['quote from the future',proof(),-10000]
 ];
 for(const [label,evidence] of cases){
  let server=true;
  try{validateContextEvidence(evidence,{now});}catch{server=false;}
  const client=h.run(`validTradeEvidence(${JSON.stringify(evidence)})`);
  assert.equal(client,server,`${label}: browser ${client?'accepted':'rejected'} but worker ${server?'accepted':'rejected'}`);
 }
});

test('a refused trade creation names the server reason instead of a generic failure',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 h.backend.tradeCreateFailure={status:409,error:'The quote spread is too wide for a reviewed order.'};
 for(const [field,value] of [['symbol','dell'],['side','sell'],['qty','0.0777'],['limit','100']])h.elements.get('trade-'+field).value=value;
 h.elements.get('trade-create').events.get('click')();await h.settle();
 const text=h.elements.get('error').textContent;
 assert.match(text,/quote spread is too wide/);
 assert.match(text,/Your ticket has been kept/);
});

test('recent fills show approved orders and automatic stop sales distinctly',async()=>{
 const base=tradeIntent();
 const filled=tradeIntent({id:'44444444-4444-4444-8444-444444444444',state:'FILLED',filledQty:2,
  payload:{...base.payload,order:{...base.payload.order,symbol:'UPS',side:'buy',qty:'2',limitPrice:'112.00'},
    protection:{type:'stop',stopPrice:'108.65',timeInForce:'gtc',extendedHours:false}},
  filledAveragePrice:'111.53',updatedAt:new Date(Date.now()-3600000).toISOString()});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus(),intents:[filled]});
 h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[{
   id:'55555555-5555-4555-8555-555555555555',parentId:filled.id,parentPayloadHash:filled.payloadHash,
   symbol:'UPS',qty:2,stopPrice:'108.65',state:'FILLED',filledQty:2,filledAveragePrice:'108.63',
   lastFillAt:new Date(Date.now()-1800000).toISOString(),reservedQty:0,brokerStatus:'filled',reason:null,
   createdAt:new Date(Date.now()-7200000).toISOString(),updatedAt:new Date(Date.now()-1800000).toISOString(),dispatchStartedAt:null}]};
 await h.click('refresh');
 const text=descendants(h.elements.get('activity-list')).map(x=>x.textContent).join(' ');
 // The stop sale is shown even though the owner never approved it.
 assert.match(text,/UPS/);
 assert.match(text,/Protective stop triggered at \$108\.65 and sold automatically/);
 assert.match(text,/You did not approve this sale/);
 // The approved fill is shown too, and labelled as approved.
 assert.match(text,/You approved this order/);
 // Newest first.
 const rows=h.elements.get('activity-list').children.map(c=>descendants(c).map(x=>x.textContent).join(' '));
 assert.match(rows[0],/Protective stop/);
});

test('a ticket refused because new orders are blocked says so, instead of doing nothing',async()=>{
 // 2026-11-30: one stale execution-discrepancy row set trading.enabled false,
 // and "Review trade" then did nothing at all -- no request, no message, on
 // every symbol -- while the reason sat on another tab. The owner reported the
 // button as broken, which is exactly what it looked like.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',
  trading:tradingStatus({enabled:false,executionDiscrepancy:true,
   blockReasons:['An execution discrepancy requires explicit review.']})});
 for(const [field,value] of [['symbol','cfr'],['side','sell'],['qty','0.303297223'],['limit','141.80']])h.elements.get('trade-'+field).value=value;
 h.elements.get('trade-create').events.get('click')();await h.settle();
 const text=h.elements.get('error').textContent;
 assert.match(text,/blocked/i,'the refusal must be stated');
 assert.match(text,/An execution discrepancy requires explicit review\./,'it must name the actual blocker');
 assert.match(text,/ticket has been kept/i,'the owner must know their entries survived');
 assert.equal(h.requests.some(r=>r.method==='POST'),false,'a refused ticket must send nothing');
 // The entries really do survive, so the owner can clear the block and submit.
 assert.equal(h.elements.get('trade-symbol').value,'cfr');
 assert.equal(h.elements.get('trade-limit').value,'141.80');
});

test('an approved card repaints the moment the broker answers, not after the refresh',async()=>{
  // perform() awaited load() before anything repainted: a serial
  // /api/auth/status round trip plus the slowest of five parallel reads, one of
  // which (/api/broker) calls Alpaca. So the order was already gone while the
  // card still read "Awaiting your approval" beside a dead grey button, for a
  // second or more. The decision response is server-verified and already in
  // state by then, so it must reach the screen without waiting for the refresh.
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[tradeIntent()]});
  const original=h.context.fetch;
  let releaseDecision=null,releaseRefresh=null,decisionEntered,refreshEntered;
  const decisionInFlight=new Promise(resolve=>{decisionEntered=resolve;});
  const refreshHeld=new Promise(resolve=>{refreshEntered=resolve;});
  h.context.fetch=async(path,options)=>{
    if(path.endsWith('/decision')){decisionEntered();await new Promise(resolve=>{releaseDecision=resolve;});}
    else if(path==='/api/auth/status'&&releaseDecision){refreshEntered();await new Promise(resolve=>{releaseRefresh=resolve;});}
    return original(path,options);
  };
  const approve=h.tradeButtons().find(b=>b.dataset.decision==='approve');
  assert.equal(approve.disabled,false);
  assert.equal(approve.textContent,'Approve & send to Alpaca');
  assert.match(h.text(),/Awaiting your approval/);

  approve.events.get('click')();
  await decisionInFlight;
  // The one wait that cannot be removed -- a live order is being submitted --
  // must at least say so, rather than leaving the send label on a grey button.
  assert.equal(approve.disabled,true,'the control must be locked while the order is in flight');
  assert.equal(approve.textContent,'Sending to Alpaca…','an in-flight decision must name itself on the button');

  releaseDecision();
  await refreshHeld;
  // The refresh has not returned a single byte, and the card is already updated.
  assert.equal(h.run('state.intents[0].state'),'ACKNOWLEDGED');
  assert.doesNotMatch(h.text(),/Awaiting your approval/,
    'the card must be repainted from the verified decision, not after load() finishes');
  assert.match(h.text(),/Accepted by Alpaca/);
  assert.doesNotMatch(h.text(),/Sending to Alpaca/,'the in-flight label must clear as soon as the broker answers');

  releaseRefresh();
  await h.settle();
  h.context.fetch=original;
  assert.equal(h.requests.filter(r=>r.path.endsWith('/decision')).length,1,'exactly one decision may be sent');
  assert.equal(h.run('state.deciding'),null);
});

test('Today names what is waiting, and its review control opens the actual card',async()=>{
  // The desk's one time-critical object is a card with a one-hour life, and it
  // used to sit behind a tab on a screen that opened with a list of holdings.
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[tradeIntent()]});
  assert.equal(h.elements.get('panel-today').hidden,false);
  const needs=descendants(h.elements.get('needs-list'));
  const text=needs.map(node=>node.textContent).join(' ');
  assert.match(text,/Sell 0\.125 AAPL/,'the pending decision must be named on Today');
  assert.match(text,/100\.00/,'with the price it would be sent at');
  assert.match(h.elements.get('needs-count').textContent,/1 decision/);
  const review=needs.find(node=>node.tagName==='BUTTON');
  assert.ok(review,'a decision must carry a control that reaches the card');
  review.events.get('click')();await h.settle();
  assert.equal(h.elements.get('panel-proposals').hidden,false,'review must open the card, not just the tab list');
  assert.equal(h.requests.some(request=>request.method==='POST'),false,'surfacing a decision must never send one');
});

test('Today surfaces what already happened without being asked: a block and a stop that sold itself',async()=>{
  const sold={...tradeIntent(),id:'d2c03fb3-47e5-4a05-b235-f55d4b9f3f90',state:'FILLED',filledQty:1,
    payload:{...tradeIntent().payload,order:{symbol:'AES',side:'sell',qty:'1',limitPrice:'12.84',timeInForce:'day'}},
    filledAveragePrice:'12.84'};
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',intents:[sold],
    trading:tradingStatus({enabled:false,blockReasons:['An execution record needs your confirmation.']})});
  const text=descendants(h.elements.get('alerts-list')).map(node=>node.textContent).join(' ');
  assert.match(text,/New orders are blocked/);
  assert.match(text,/needs your confirmation/,'the reason the server gave must be shown, not a generic line');
  assert.doesNotMatch(h.elements.get('alerts-count').textContent,/Nothing outstanding/);
});

test('an empty desk says so rather than showing an empty box',async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
  assert.match(descendants(h.elements.get('needs-list')).map(node=>node.textContent).join(' '),/No order is waiting on you/);
  assert.match(descendants(h.elements.get('alerts-list')).map(node=>node.textContent).join(' '),/Nothing else needs a look/);
  assert.equal(h.elements.get('needs-count').textContent,'All clear');
  assert.equal(h.elements.get('alerts-count').textContent,'Nothing outstanding');
});

test('only a short is flagged for a missing stop; a long never is',async()=>{
 const base=positionSnapshot().positions[0];
 const broker={...positionSnapshot(),positionsCount:2,positions:[base,{...base,symbol:'MSFT',qtyAvailable:'2.5'}]};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,unresolvedProtection:0,reviewedChildren:[],
  positions:[{symbol:'AAPL',coverage:'none',heldQty:'2.5',protectedQty:'0',unprotectedQty:'2.5'},
             {symbol:'MSFT',coverage:'none',heldQty:'2.5',protectedQty:'0',unprotectedQty:'2.5'}]};
 await h.click('refresh');
 const rows=()=>descendants(h.elements.get('holdings-list')).map(node=>node.textContent).join(' ');
 // Planted regression: an unhedged long must produce no warning anywhere.
 assert.doesNotMatch(rows(),/No stop|Stop unknown|Part covered/);
 assert.match(rows(),/Shares reserved/,'broker-reserved shares are still reported');
 assert.equal(descendants(h.elements.get('holding-filters')).some(node=>node.textContent.startsWith('Short without stop')),false);
 assert.doesNotMatch(h.text(),/no complete (buy-)?stop|unprotected/i);
 assert.match(h.run('String(holdingIsExposed({side:"short",symbol:"AAPL"}))'),/true/,'an uncovered short is still exposed');
 assert.equal(h.run('String(holdingIsExposed({side:"long",symbol:"AAPL"}))'),'false');
});

test('a buy card states the money at stake, not just a quantity and two prices',async()=>{
  // The card gave a quantity, a limit and a stop and left the multiplication to
  // the owner. A percentage is easy to wave through at the moment of approval;
  // the dollar figure is not.
  const base=tradeIntent();
  const buy={...base,payload:{...base.payload,
    order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.00',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}};
  const h=await makeHarness({enrolled:true,authenticated:true,intents:[buy],trading:tradingStatus()});
  const text=tradeNodes(h).map(node=>node.textContent).join(' ');
  assert.match(text,/Estimated cost/);assert.match(text,/\$400\.00/,'4 shares at 100.00 is 400.00');
  assert.match(text,/5\.00% below your limit/,'the stop distance must be stated, not left to arithmetic');
  assert.match(text,/Most this can lose/);assert.match(text,/\$20\.00/,'4 shares losing 5.00 each is 20.00');
  assert.match(text,/fills exactly at its trigger/,'and it must say that figure assumes a clean fill');
});

test('an exit pair states its gain, and the win rate it needs just to break even',async()=>{
  const base=tradeIntent();
  const paired={...base,payload:{...base.payload,
    order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.00',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'95.00',takeProfitPrice:'110.00',timeInForce:'gtc',extendedHours:false}}};
  const h=await makeHarness({enrolled:true,authenticated:true,intents:[paired],trading:tradingStatus()});
  const text=tradeNodes(h).map(node=>node.textContent).join(' ');
  assert.match(text,/reward:risk 2\.00:1/);
  assert.match(text,/Gain at the target/);assert.match(text,/\$40\.00/,'4 shares gaining 10.00 each is 40.00');
  assert.match(text,/breaks even at a 33% win rate/,'2:1 needs one win in three; say so rather than implying it is free');
});

test('a sell card shows proceeds and carries no protection arithmetic',async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,intents:[tradeIntent()],trading:tradingStatus()});
  const text=tradeNodes(h).map(node=>node.textContent).join(' ');
  assert.match(text,/Estimated proceeds/);assert.match(text,/\$12\.50/,'0.125 shares at 100.00 is 12.50');
  assert.doesNotMatch(text,/Most this can lose/,'a sell has no stop, so it must claim no downside figure');
});

test('opening a holding goes to its own screen, and Back returns to the table',async()=>{
 // The desk looked like pages but behaved like tabs: following a row into a
 // position left no route back to the table you were comparing in.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 assert.equal(h.elements.get('panel-position').hidden,true);
 await h.click('tab-holdings');
 holdingToggle(h).events.get('click')();await h.settle();
 assert.equal(h.elements.get('panel-position').hidden,false,'the position screen opens');
 assert.equal(h.elements.get('panel-holdings').hidden,true);
 assert.equal(h.elements.get('tab-holdings').getAttribute('aria-selected'),'true','the rail keeps Holdings lit');
 assert.equal(h.elements.get('desk-back').hidden,false);
 assert.equal(h.elements.get('desk-back-label').textContent,'Back to Holdings');
 assert.match(positionText(h),/All holdings/);
 h.elements.get('desk-back').events.get('click')();await h.settle();
 assert.equal(h.elements.get('panel-holdings').hidden,false,'Back returns to the table it came from');
 assert.equal(h.elements.get('panel-position').hidden,true);
 assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('the position screen states coverage and the index gap without repeating one fact twice',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,unresolvedProtection:0,
  positions:[{symbol:'AAPL',coverage:'full',heldQty:'2.5',protectedQty:'2.5',unprotectedQty:'0'}],
  reviewedChildren:[{id:'12345678-1234-1234-1234-123456789abc',parentId:tradeIntent().id,parentPayloadHash:'b'.repeat(64),
    symbol:'AAPL',qty:2,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'}]};
 await h.click('refresh');
 holdingToggle(h).events.get('click')();await h.settle();
 const text=positionText(h);
 assert.match(text,/Stop price.*\$95\.00/,'the stop it is covered by');
 assert.match(text,/Distance.*5\.00% below the mark/,'and how far away that is');
 assert.match(text,/Shares covered.*2\.5 of 2\.5/);
 assert.match(text,/Against SPY/);
 assert.match(text,/Gap.*\+1\.00 pts/);
 // One source per fact: the shared detail body no longer repeats the totals
 // that the position panel already carries.
 assert.equal(text.match(/Current worth/g).length,1,'one source per fact');
 assert.equal(descendants(holdingBody(h)).some(node=>node.className==='holding-metrics'),false,
  'the shared detail body no longer repeats the totals the panel carries');
});

test('a pending card states what it costs and what cash is left, beside the case for it',async()=>{
 const broker={...positionSnapshot(),accountSummary:accountSummaryFixture({availableCash:'1000.00'})};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,
  intents:[tradeIntent({payload:{...tradeIntent().payload,
    order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.00',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}})],
  trading:tradingStatus()});
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.match(text,/Buy 4 AAPL at \$100\.00 or better/,'the headline says the whole order in one line');
 assert.match(text,/About \$400\.00, leaving \$600\.00 in cash\./,'and what it leaves behind');
 assert.match(text,/What approving does/);
 assert.match(text,/One day limit order goes to Alpaca\. One\./);
 assert.match(text,/Checked against your limits/);
 assert.match(text,/Per name at most 5% of the account/,'the caps come from the server, not a constant');
 // The arithmetic the owner would otherwise do in their head.
 assert.match(text,/Stop \(sell\)/);
 assert.match(text,/risks \$40\.00/);
});

test('the order ticket prices itself as it is typed, and says nothing it cannot verify',async()=>{
 const broker={...positionSnapshot(),accountSummary:accountSummaryFixture({availableCash:'1000.00'})};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const preview=()=>descendants(h.elements.get('ticket-preview')).map(node=>node.textContent).join(' ');
 assert.match(preview(),/Enter a side, symbol, quantity and limit/,'an empty ticket computes nothing');
 h.elements.get('trade-side').value='buy';h.elements.get('trade-symbol').value='AAPL';
 h.elements.get('trade-qty').value='4';h.elements.get('trade-limit').value='100.00';
 h.elements.get('trade-limit').events.get('input')();
 assert.match(preview(),/Cost \$400\.00/);
 assert.match(preview(),/Cash after \$600\.00/);
 assert.doesNotMatch(preview(),/Most you can lose/,'no stop yet, so no downside is claimed');
 h.elements.get('trade-stop').value='90.00';h.elements.get('trade-stop').events.get('input')();
 assert.match(preview(),/Most you can lose \$40\.00/);
 assert.match(preview(),/Stop distance −10\.00%/);
 assert.match(preview(),/Nothing here reserves cash, checks a quote or sends an order/);
 assert.equal(h.requests.some(request=>request.method==='POST'),false,'pricing a ticket sends nothing');
});

test('component health is on the screen, not inside a disclosure',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 const at=new Date().toISOString();
 h.backend.health=healthStatus({healthy:false,observations:[
  {component:'broker',subject:'private-account',ok:true,code:'OK',lastAttemptAt:at,lastSuccessAt:at,consecutiveFailures:0},
  {component:'quotes',subject:'private-quotes',ok:false,code:'STALE_QUOTE',lastAttemptAt:at,lastSuccessAt:null,consecutiveFailures:2}]});
 await h.click('refresh');
 const tiles=descendants(h.elements.get('health-components')).filter(node=>node.className?.startsWith('health-tile '));
 assert.equal(tiles.length,2,'both components render as tiles outside any disclosure');
 assert.match(tiles[0].className,/is-ok/);
 assert.match(tiles[1].className,/is-bad/);
 assert.match(descendants(tiles[1]).map(node=>node.textContent).join(' '),/No success recorded/);
});

const ownerQuotes=(overrides={})=>{
 const at=new Date().toISOString();
 return {schemaVersion:1,checkedAt:at,canExecute:false,feed:'iex',
  note:'Observed IEX quote for display. The approval-time check re-reads the quote.',
  quotes:{AAPL:{bid:'99.9000',ask:'100.1000',spread:'0.2000',observedAt:at,status:'available'}},...overrides};
};

test('a pending card shows the quote it is being decided against, and never calls it the approval check',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[tradeIntent({payload:{...tradeIntent().payload,
    order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.50',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}})],
  trading:tradingStatus(),quotes:ownerQuotes()});
 assert.deepEqual(h.requests.filter(request=>request.path.startsWith('/api/quotes')).map(request=>request.path),
  ['/api/quotes?symbols=AAPL'],'one display read, for the symbol actually awaiting a decision');
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.match(text,/Quote right now/);
 assert.match(text,/Bid \$99\.90/);assert.match(text,/Ask \$100\.10/);assert.match(text,/Spread \$0\.20/);
 assert.match(text,/Your limit \$100\.50/);
 assert.match(text,/at or above the ask, so this could fill on the observed book/);
 assert.match(text,/approval-time check re-reads the quote/,'the card must not present this as the approval check');
});

test('a limit that would rest says so, and an unusable book claims no price at all',async()=>{
 const resting=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[tradeIntent({payload:{...tradeIntent().payload,
    order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'99.00',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}})],
  trading:tradingStatus(),quotes:ownerQuotes()});
 assert.match(tradeNodes(resting).map(node=>node.textContent).join(' '),/below the ask, so this would rest rather than fill/);

 const at=new Date().toISOString();
 const broken=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[tradeIntent({payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.50',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}})],
  trading:tradingStatus(),quotes:ownerQuotes({quotes:{AAPL:{bid:null,ask:null,spread:null,observedAt:at,status:'unavailable'}}})});
 const text=tradeNodes(broken).map(node=>node.textContent).join(' ');
 assert.match(text,/No usable quote was observed/);
 assert.doesNotMatch(text,/could fill on the observed book|would rest rather than fill/,'no verdict without a book');
});

test('a crossed or late quote response cannot reach the card',async()=>{
 const at=new Date().toISOString();
 for(const corrupt of [
  {bid:'100.5000',ask:'99.5000',spread:'1.0000',observedAt:at,status:'available'},
  {bid:'0',ask:'100.1000',spread:'100.1000',observedAt:at,status:'available'},
  {bid:'99.9000',ask:'100.1000',spread:'0.2000',observedAt:new Date(Date.now()+600000).toISOString(),status:'available'},
 ]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
   intents:[tradeIntent({payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.50',timeInForce:'day'},
     protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}})],
   trading:tradingStatus(),quotes:ownerQuotes({quotes:{AAPL:corrupt}})});
  const text=tradeNodes(h).map(node=>node.textContent).join(' ');
  assert.doesNotMatch(text,/Bid \$/,'an unverified quote draws no figures');
  assert.match(text,/No usable quote was observed/);
 }
});

test('the status grids load only on the Status tab, explain a tapped square and purge on sign-out', async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 assert.equal(h.requests.some(r=>r.path==='/api/health/grid'),false,'no rows are read until the tab is open');
 h.backend.grid=buildGrid({at:Date.now(),monitoringStart:0,components:['cron','broker']});
 h.elements.get('tab-settings').events.get('click')(); await h.settle(); await new Promise(setImmediate);
 assert.equal(h.requests.filter(r=>r.path==='/api/health/grid').length,1);
 const buttons=id=>descendants(h.elements.get(id)).filter(node=>node.tagName==='BUTTON');
 assert.equal(buttons('research-grid').length,70,'ten days of seven slots');
 assert.equal(buttons('service-grid').length,h.backend.grid.services.length*10);
 const first=buttons('service-grid')[0];
 first.events.get('click')();
 assert.ok(descendants(h.elements.get('service-grid')).some(node=>node.className==='grid-detail'&&node.textContent===first.getAttribute('aria-label')));
 await h.click('refresh');
 assert.equal(h.requests.filter(r=>r.path==='/api/health/grid').length,1,'cached for five minutes');
 assert.equal(buttons('service-grid')[0],first,'an unchanged grid is not rebuilt');
 h.backend.private401=true; await h.click('refresh');
 assert.equal(buttons('service-grid').length,0); assert.equal(buttons('research-grid').length,0);
});

test('an old book is labelled as one and draws no fill judgment',async()=>{
 const at=new Date().toISOString();
 const old=new Date(Date.now()-20*60000).toISOString();
 const card=quotes=>makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[tradeIntent({payload:{...tradeIntent().payload,
    order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.50',timeInForce:'day'},
    protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}})],
  trading:tradingStatus(),quotes});
 // After the close the provider's last book is hours old. Presenting it as
 // "Quote right now … could fill" is the claim this desk must never make.
 const stale=await card({schemaVersion:1,checkedAt:at,canExecute:false,feed:'iex',note:'Observed IEX quote for display.',
  quotes:{AAPL:{bid:'99.9000',ask:'100.1000',spread:'0.2000',observedAt:old,status:'available'}}});
 const text=tradeNodes(stale).map(node=>node.textContent).join(' ');
 assert.match(text,/Last observed quote/);
 assert.doesNotMatch(text,/Quote right now/);
 assert.match(text,/not the current market\. No fill judgment is drawn from it/);
 assert.doesNotMatch(text,/could fill on the observed book/);
 // The figures themselves are still shown: they are a real observation.
 assert.match(text,/Bid \$99\.90/);
});

test('the hero change is the account figure Holdings reports, and the holdings-only one is named as such',async()=>{
 // Two screens disagreed about "today": the hero showed holdings-only intraday
 // P&L against holdings value, Holdings showed account equity change against
 // starting equity, and nothing said why they differed.
 const broker={...positionSnapshot(),portfolioTotals:totalsFixture(),accountSummary:accountSummaryFixture()};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker,trading:tradingStatus()});
 const hero=descendants(h.elements.get('today-hero')).map(node=>node.textContent).join(' ');
 // The account's own session change, matching Period P&L on Holdings.
 assert.match(portfolioText(h),/Period P&L.*50\.00/);
 assert.match(hero,/\$50\.00 · \+2\.50% this session/,'the hero quotes the account figure, on the account basis');
 // The holdings-only figure is still there, but labelled so it cannot be read
 // as the same measurement.
 assert.match(hero,/Holdings today/);
 const figures=descendants(h.elements.get('today-hero')).filter(node=>node.className?.startsWith('hero-sub-figure'));
 assert.ok(figures.length>=2,'the sub-line figures are their own elements');
 // This fixture's lifetime change is a loss, so it must read as one rather
 // than as the muted provenance text around it.
 // changeClass() emits is-positive/is-negative; rules written against .up and
 // .down matched nothing, so these figures were never coloured at all.
 assert.ok(figures.some(node=>node.className.includes('is-negative')),'a loss is coloured as one');
 assert.ok(figures.some(node=>node.className.includes('is-positive')),'and a gain as one');
});

test('the account chart offers only the styles it can actually draw, and area is one of them',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 const buttons=()=>descendants(h.elements.get('today-hero')).filter(node=>node.tagName==='BUTTON'&&node.getAttribute('aria-label'));
 const labels=buttons().map(node=>node.getAttribute('aria-label'));
 // Account equity has one value per bucket, so there is no candle to draw and
 // no button for one: a control that cannot act does not belong on the screen.
 assert.deepEqual(labels,['Line','Area']);
 const areaShapes=()=>descendants(h.elements.get('today-hero')).filter(node=>node.tagName==='POLYGON');
 assert.equal(areaShapes().length,0,'line style draws no fill');
 buttons().find(node=>node.getAttribute('aria-label')==='Area').events.get('click')();await h.settle();
 // Area used to be selectable and then ignored by the renderer.
 assert.ok(areaShapes().length>0,'choosing area actually fills the chart');
 assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('a range or index change repaints every screen that draws history, not just the one that asked',async()=>{
 // The position screen was never repainted on a range change: its own buttons
 // kept the old selection and its chart the old data until the next 30-second
 // auto-refresh, which read as lag. The click itself costs single-digit ms.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 await h.click('tab-holdings');
 holdingToggle(h).events.get('click')();await h.settle();
 const rangeButton=label=>positionNodes(h).find(node=>node.tagName==='BUTTON'&&node.textContent===label);
 assert.equal(rangeButton('1D').getAttribute('aria-pressed'),'true');
 rangeButton('1M').events.get('click')();
 // Synchronously, before any fetch resolves.
 assert.equal(rangeButton('1M').getAttribute('aria-pressed'),'true','the clicked range presses at once');
 assert.equal(rangeButton('1D').getAttribute('aria-pressed'),'false');
 await h.settle();
 assert.match(positionText(h),/1M price/,'and the position chart follows the data');
 assert.match(holdingsHeader(h),/1M/,'while the table it came from agrees');

 // Switching the comparison index must reach the position panel too: it used
 // to leave "Against SPY" beside a table already comparing with IWM.
 const iwm=portfolioNodes(h).find(node=>node.tagName==='BUTTON'&&node.textContent==='IWM');
 iwm.events.get('click')();await h.settle();
 assert.match(positionText(h),/Against IWM/);
 assert.doesNotMatch(positionText(h),/Against SPY/);
 assert.equal(h.requests.some(request=>request.method==='POST'),false);
});

test('the holding chart layers default to price change and volume on and SPY off, toggle independently and are remembered',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 await h.click('tab-holdings');holdingToggle(h).events.get('click')();await h.settle();
 const toggle=name=>positionNodes(h).find(x=>x.dataset.chartToggle===name);
 const pressed=()=>['priceChange','spy','volume'].map(name=>toggle(name).getAttribute('aria-pressed')==='true');
 const drawn=()=>positionNodes(h).some(x=>x.getAttribute?.('class')==='holding-entry-line');
 assert.deepEqual(pressed(),[true,false,true]);assert.equal(drawn(),true);
 assert.equal(h.run('spyOverlay().length'),1,'SPY data is there to be switched on');
 for(const [name,expected] of [['spy',[true,true,true]],['volume',[true,true,false]],['priceChange',[false,true,false]],['spy',[false,false,false]],['volume',[false,false,true]],['priceChange',[true,false,true]],['volume',[true,false,false]]]){
  toggle(name).events.get('click')();await h.settle();
  assert.deepEqual(pressed(),expected);assert.equal(drawn(),expected[0],expected.join());
 }
 assert.ok(h.storageCalls.some(call=>call[0]==='set'&&call[1]==='trade-review-holding-chart'&&JSON.parse(call[2]).volume===false&&JSON.parse(call[2]).spy===false));
 h.run("localStorage.getItem=()=>JSON.stringify({priceChange:true,spy:false,volume:false});state.savedToggles=null");
 assert.equal(h.run('chartToggles().volume'),false,'a saved choice is read back');
});

test('the holding chart uses one lot per buying day and a single average lot when fills cannot say',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 await h.click('tab-holdings');holdingToggle(h).events.get('click')();await h.settle();
 const overlay=()=>JSON.parse(h.run("JSON.stringify(holdingOverlayFor(state.broker.positions[0]))"));
 const average=Number(h.run('state.broker.positions[0].avgEntryPrice'));
 assert.deepEqual(overlay().lots.map(l=>[l.date,l.price]),[[null,average]]);assert.equal(overlay().openedAt,null,'no fills: no buy date');
 h.run("state.holdingOpened.AAPL.data={openedAt:'2026-12-01T15:00:00.000Z',lots:[{date:'2026-12-01T15:00:00.000Z',qty:1,price:80},{date:'2026-12-03T15:00:00.000Z',qty:2,price:777},{nonsense:true}],since:null}");
 const found=overlay(),current=found.current;
 assert.equal(found.lots.length,2);assert.equal(found.entry,777,'shading measures against the dearest lot');assert.equal(found.openedAt,'2026-12-01T15:00:00.000Z');
 assert.ok(Math.abs(found.pl-((current-80)+(current-777)*2))<1e-9);
 h.run('state.broker.positions[0].avgEntryPrice=null;state.holdingOpened.AAPL.data=null');
 assert.deepEqual(overlay().lots,[]);assert.equal(overlay().entry,null);
});

test('the account chart cannot be panned outside its own history and draws no library logo',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 await h.click('tab-holdings');
 const chart=portfolioNodes(h).find(x=>x.tagName==='SVG');
 assert.deepEqual([...chart.events.keys()].filter(name=>/wheel|scroll|drag/.test(name)),[],'no pan or zoom input');
 const xs=portfolioNodes(h).filter(x=>x.tagName==='POLYLINE').flatMap(x=>x.getAttribute('points').split(' ').map(p=>Number(p.split(',')[0])));
 assert.equal(Math.min(...xs),16,'the first observation sits on the left edge');assert.equal(Math.max(...xs),784,'and the latest on the right');
 chart.getBoundingClientRect=()=>({left:100,width:320});
 chart.events.get('pointerdown')({clientX:-5000,pointerType:'touch'});
 assert.equal(portfolioNodes(h).find(x=>x.getAttribute?.('aria-label')&&x.type==='range').value,'0');
 assert.equal(h.requests.some(r=>r.path.includes('/bars')),false,'no older pages for the account');
});

test('a routine refresh does not tear down the chart the owner is reading',async()=>{
 // The chart host was a fresh element on every repaint, so syncExpandedChart
 // saw a new host and rebuilt the chart -- including on the 30-second refresh,
 // which threw away the owner's zoom and pan twice a minute.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 await h.click('tab-holdings');
 holdingToggle(h).events.get('click')();await h.settle();
 assert.equal(h.run("Boolean(state.holdingViews.AAPL?.chartHost)"),true,'the position screen owns a chart host');
 h.run("state.holdingViews.AAPL.chartHost.sentinel='kept'");
 await h.click('refresh');
 assert.equal(h.run("state.holdingViews.AAPL?.chartHost?.sentinel??'rebuilt'"),'kept','the same host survives a refresh');
 // A range change is a different series, so it must rebuild.
 positionNodes(h).find(node=>node.tagName==='BUTTON'&&node.textContent==='1M').events.get('click')();await h.settle();
 assert.equal(h.run("state.holdingViews.AAPL?.chartHost?.sentinel??'rebuilt'"),'rebuilt','a new range gets a new host');
 // Leaving the screen must drop it, so returning mounts cleanly.
 h.run("state.holdingViews.AAPL.chartHost.sentinel='kept'");
 await h.click('tab-today');
 await h.click('tab-holdings');
 holdingToggle(h).events.get('click')();await h.settle();
 assert.equal(h.run("state.holdingViews.AAPL?.chartHost?.sentinel??'rebuilt'"),'rebuilt','and coming back builds a fresh one');
});

test('an unprotected holding never greys a buy, with or without a stop mandate',async()=>{
 const buy=tradeIntent({payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.00',timeInForce:'day'}}});
 for(const protectionRequired of [true,false]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
   intents:[buy],trading:tradingStatus({protectionRequired,protectionReady:false,unresolvedProtection:1})});
  assert.equal(h.tradeButtons().find(button=>button.dataset.decision==='approve').disabled,false);
  assert.doesNotMatch(statusText(h),/Buys stopped/);
 }
});

const unprotectedBuy=()=>tradeIntent({payload:{...tradeIntent().payload,
 order:{symbol:'AAPL',side:'buy',qty:'4',limitPrice:'100.00',timeInForce:'day'},
 protection:{type:'stop',stopPrice:'90.00',timeInForce:'gtc',extendedHours:false}}});

test('with stops not mandated, unresolved coverage no longer blocks a buy',async()=>{
 // This block mirrors a server gate. Once the owner turns automatic protection
 // off the server sends the buy whatever the coverage says, so blocking here
 // would refuse a card the broker would have taken -- and refuse it with no way
 // to clear it, because nothing re-arms a stop to make coverage resolve again.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[unprotectedBuy()],trading:tradingStatus({protectionRequired:false,protectionReady:false,unresolvedProtection:1})});
 const approve=h.tradeButtons().find(button=>button.dataset.decision==='approve');
 assert.equal(approve.disabled,false,'the approve button is offered');
 const note=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.doesNotMatch(note,/no working protective stop yet/,'and the card does not claim a block');
 assert.doesNotMatch(note,/Override in Status & Alerts/,'nor send the owner to an override they do not need');
});



const statusText=h=>descendants(h.elements.get('trading-status')).map(node=>node.textContent).join(' ');

const restsUntil=new Date(Date.now()+3*86400000).toISOString();
const restingBuy=(overrides={})=>tradeIntent({id:'7f1e0c3a-1111-4a22-8c44-aaaabbbbcccc',state:'ACKNOWLEDGED',
 brokerOrderId:'broker-1',clientOrderId:'client-1',resting:true,
 restUntil:restsUntil,
 payload:{...tradeIntent().payload,restUntil:restsUntil,
  order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'90.00',timeInForce:'gtc'},
  protection:{type:'stop',stopPrice:'80.00',timeInForce:'gtc',extendedHours:false}},...overrides});

test('Status names the resting buys holding the cash, instead of only reporting what survived them',async()=>{
 // The desk said "cash after the buffer is $14.67" and stopped there. Finding
 // out that two of the owner's own approved orders were sitting on $715 took a
 // database query, so a blocked buy read as a fault in the desk.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[restingBuy()],trading:tradingStatus(),quotes:ownerQuotes()});
 const text=statusText(h);
 assert.match(text,/\$180\.00 of your cash is reserved by 1 resting buy order\b/,'the total is stated');
 assert.match(text,/cannot fund any other buy until they fill, expire, or you cancel them/);
 assert.match(text,/AAPL: 2 @ \$90\.00 holds \$180\.00/,'and the order is named');
 assert.match(text,/10\.1% below the ask/,'with how far it sits from the market');
 assert.match(text,/Cancel it on its card in Proposals/,'and the way to free the cash');
});

test('a resting buy is priced even though it is not a pending card',async()=>{
 // Without a quote the owner cannot tell a live bid from dead weight, which is
 // the only question that matters about an order resting for days.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[restingBuy()],trading:tradingStatus(),quotes:ownerQuotes()});
 assert.deepEqual(h.requests.filter(request=>request.path.startsWith('/api/quotes')).map(request=>request.path),
  ['/api/quotes?symbols=AAPL'],'the resting symbol is quoted even with no pending card');
 assert.doesNotMatch(statusText(h),/no live quote to compare/);
});

test('a partly filled resting buy reserves only the remainder',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[restingBuy({state:'PARTIALLY_FILLED',filledQty:0.5})],trading:tradingStatus(),quotes:ownerQuotes()});
 assert.match(statusText(h),/\$135\.00 of your cash is reserved/,'1.5 unfilled shares at $90, not 2');
});

test('a resting SELL is not reported as holding cash, because it holds shares',async()=>{
 const sell=restingBuy();
 sell.payload.order={symbol:'AAPL',side:'sell',qty:'2',limitPrice:'110.00',timeInForce:'gtc'};
 delete sell.payload.protection;
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[sell],trading:tradingStatus(),quotes:ownerQuotes()});
 assert.doesNotMatch(statusText(h),/of your cash is reserved/);
});

test('a filled or cancelled resting buy reserves nothing',async()=>{
 for(const state of ['FILLED','CANCELED','EXPIRED','PENDING']){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
   intents:[restingBuy({state})],trading:tradingStatus(),quotes:ownerQuotes()});
  assert.doesNotMatch(statusText(h),/of your cash is reserved/,`${state} holds no cash at the broker`);
 }
});

test('a resting buy with no usable quote still reports the cash it holds',async()=>{
 const at=new Date().toISOString();
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[restingBuy()],trading:tradingStatus(),
  quotes:ownerQuotes({quotes:{AAPL:{bid:null,ask:null,spread:null,observedAt:at,status:'unavailable'}}})});
 const text=statusText(h);
 assert.match(text,/\$180\.00 of your cash is reserved/,'the reservation is arithmetic, not a quote');
 assert.match(text,/no live quote to compare/,'and the missing comparison is admitted, not guessed');
});

test('a sell is unaffected by a protection block, because only buys add exposure',async()=>{
 const sell=tradeIntent({payload:{...tradeIntent().payload,
  order:{symbol:'AAPL',side:'sell',qty:'1',limitPrice:'100.00',timeInForce:'day'}}});
 delete sell.payload.protection;
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),
  intents:[sell],trading:tradingStatus({protectionReady:false})});
 const approve=h.tradeButtons().find(button=>button.dataset.decision==='approve');
 assert.equal(approve.disabled,false,'selling out of an unprotected position is exactly what should stay possible');
});

// --- Protect-a-holding cards in the browser -------------------------------
// This app refuses to display a card it cannot fully verify, so a card shape
// the client does not know is a card the owner never sees. For protection that
// would mean the capability silently not existing: the server would accept the
// card, the phone would buzz, and the Proposals screen would be empty.
const protectCardIntent=(overrides={})=>tradeIntent({id:'3a7c55d1-2222-4b33-9c55-ddddeeeeffff',
 origin:'claude',payloadHash:'d'.repeat(64),
 createdAt:new Date(Date.now()-5000).toISOString(),
 payload:{protect:{symbol:'AAPL',qty:'6',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},
  rationale:'This holding carries no stop and is a material share of the account.',
  risk:'A stop is not a guaranteed exit price and does not protect outside the regular session.',
  sources:[{title:'Company filing',url:'https://www.sec.gov/newsroom'}]},
 ...overrides});
const protectHarness=async(overrides={},intentOverrides={})=>{
 const card=protectCardIntent(intentOverrides);
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[card],...overrides});
 h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,
  positions:[{symbol:'AAPL',heldQty:'6',protectedQty:'0',unprotectedQty:'6',coverage:'none',orderTypes:[],guaranteedFill:false}],
  reviewedChildren:[],unresolvedProtection:0,...overrides.protection};
 await h.click('refresh');
 return {h,card};
};

test('a protect-a-holding card is shown, priced against the market and approvable',async()=>{
 const {h,card}=await protectHarness({quotes:ownerQuotes({quotes:{AAPL:{bid:'100.0000',ask:'100.0200',spread:'0.0200',observedAt:new Date().toISOString(),status:'available'}}})});
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.match(text,/Protect 6 AAPL you already own with a stop at/);
 assert.match(text,/buys nothing and spends no cash/);
 // The distance below the market is the whole decision, so it is stated.
 assert.match(text,/5\.00% below the bid/);
 assert.match(text,/Cash required/);
 assert.match(text,/None\. Nothing is bought\./);
 // And the honest caveats about what a stop is.
 assert.match(text,/becomes a market order/);
 assert.match(text,/not protection outside the regular session/);
 const approve=tradeNodes(h).find(node=>node.tagName==='BUTTON'&&node.dataset?.decision==='approve');
 assert.ok(approve,'the card must offer an approve button');
 assert.equal(approve.textContent,'Approve & place the stop');
 assert.equal(approve.disabled,false);
 approve.events.get('click')();await h.settle();
 assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>({path:r.path,body:r.body})),
  [{path:`/api/trade-intents/${card.id}/decision`,body:{decision:'approve',payloadHash:card.payloadHash}}]);
});

test('a protect card and a buy both stay approvable while protection is unresolved',async()=>{
 // The buy path is frozen in exactly this state, and this card is the way out
 // of it. If the button were greyed here the owner's only remedy would be to
 // sell the position.
 const {h}=await protectHarness({trading:tradingStatus({protectionReady:false,unresolvedProtection:1})});
 const approve=tradeNodes(h).find(node=>node.tagName==='BUTTON'&&node.dataset?.decision==='approve');
 assert.equal(approve.disabled,false);
 const blocked=tradeNodes(h).find(node=>node.className?.includes?.('approve-blocked'));
 assert.equal(blocked.textContent,'');
 // A buy card in the same state is approvable too.
 const buy=tradeIntent({id:'4b8d66e2-3333-4c44-ad66-eeeeffff0000',
  payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},
   protection:{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}}});
 h.backend.intents=[buy];await h.click('refresh');
 assert.equal(tradeNodes(h).find(node=>node.tagName==='BUTTON'&&node.dataset?.decision==='approve').disabled,false);
});

test('an approved protect card reports the stop itself, not just that the approval was recorded',async()=>{
 const card=protectCardIntent({state:'APPROVED',
  approval:{decision:'approve',payloadHash:'d'.repeat(64),reviewerId:'owner',approvedAt:new Date(Date.now()-2000).toISOString()}});
 const child={id:'22345678-1234-1234-1234-123456789abc',parentId:card.id,parentPayloadHash:card.payloadHash,
  symbol:'AAPL',qty:6,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[card]});
 h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:0};
 await h.click('refresh');
 // "Approval recorded; order not submitted" is true of the card row and the
 // worst possible answer to "are my shares covered?".
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.match(text,/Protected\. Alpaca is holding a 6-share stop at/);
 assert.doesNotMatch(text,/order not submitted/);
});

test('an approved protect card whose stop never landed says so instead of claiming protection',async()=>{
 const card=protectCardIntent({state:'APPROVED',
  approval:{decision:'approve',payloadHash:'d'.repeat(64),reviewerId:'owner',approvedAt:new Date(Date.now()-2000).toISOString()}});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[card]});
 h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[],unresolvedProtection:1};
 await h.click('refresh');
 assert.match(tradeNodes(h).map(node=>node.textContent).join(' '),/no stop is recorded yet\. Approve again to retry/);
});

test('an approved protect card whose stop cannot be confirmed refuses to call the holding protected',async()=>{
 const card=protectCardIntent({state:'APPROVED',
  approval:{decision:'approve',payloadHash:'d'.repeat(64),reviewerId:'owner',approvedAt:new Date(Date.now()-2000).toISOString()}});
 const child={id:'32345678-1234-1234-1234-123456789abc',parentId:card.id,parentPayloadHash:card.payloadHash,
  symbol:'AAPL',qty:6,filledQty:0,stopPrice:'95.00',state:'UNKNOWN',reason:'PROTECTION_LOOKUP_UNCERTAIN'};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[card]});
 h.backend.protection={automaticNewPositionProtection:true,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:1};
 await h.click('refresh');
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.match(text,/could not be confirmed at Alpaca/);
 assert.match(text,/Do not assume these shares are protected/);
});

test('a malformed protect card is refused by the client rather than half rendered',async()=>{
 for(const protect of [
   {symbol:'AAPL',qty:'6.5',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false},
   {symbol:'AAPL',qty:'6',stopPrice:'95.00',timeInForce:'day',extendedHours:false},
   {symbol:'AAPL',qty:'6',stopPrice:'95.00',timeInForce:'gtc',extendedHours:true},
   {symbol:'AAPL',qty:'6',stopPrice:'0',timeInForce:'gtc',extendedHours:false},
   {symbol:'AAPL',qty:'6',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false,takeProfitPrice:'90.00'}]){
  const card=protectCardIntent();card.payload={...card.payload,protect};
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[card]});
  await h.click('refresh');
  assert.doesNotMatch(tradeNodes(h).map(node=>node.textContent).join(' '),/Protect 6/,JSON.stringify(protect));
 }
});

test('a card claiming to be both a protect and an order is refused outright',async()=>{
 // Whichever half such a card were read as, the other half would be terms the
 // owner approved without being shown them.
 const card=protectCardIntent();
 card.payload={...card.payload,order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'}};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[card]});
 await h.click('refresh');
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.doesNotMatch(text,/Protect 6/);
 assert.doesNotMatch(text,/Buy 2 AAPL/);
});

test('an exit pair over a holding says both ends sell without another approval',async()=>{
 const {h}=await protectHarness({},{payload:{protect:{symbol:'AAPL',qty:'6',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false,takeProfitPrice:'130.00'},
  rationale:'This holding carries no stop and is a material share of the account.',
  risk:'A stop is not a guaranteed exit price and does not protect outside the regular session.',
  sources:[{title:'Company filing',url:'https://www.sec.gov/newsroom'}]}});
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 assert.match(text,/one-cancels-other exit pair/);
 assert.match(text,/Take-profit/);
 assert.match(text,/both sides can fill/);
});

test('approving a protect card refuses to bind terms that are not the ones on screen',async()=>{
 // The button closes over the card as it was rendered. If the stored card has
 // since changed, approving must send nothing: every approved term is compared,
 // or an approval binds a stop the owner was never shown. The payload hash AND
 // the evidence are deliberately held identical here, so the term comparison is
 // the only thing that can catch each drift.
 for(const drift of [{stopPrice:'80.00'},{qty:'3'},{symbol:'MSFT'},{takeProfitPrice:'130.00'},{extendedHours:true},{timeInForce:'day'}]){
  const {h,card}=await protectHarness();
  const approve=tradeNodes(h).find(node=>node.tagName==='BUTTON'&&node.dataset?.decision==='approve');
  assert.ok(approve,'the unchanged card must be approvable to begin with');
  h.backend.intents=[{...card,payload:{...card.payload,protect:{...card.payload.protect,...drift}}}];
  await h.click('refresh');
  approve.events.get('click')();await h.settle();
  assert.deepEqual(h.requests.filter(r=>r.method==='POST'),[],`drift ${JSON.stringify(drift)} must not be approved`);
 }
 // The same click on a card that has not drifted does send.
 const {h,card}=await protectHarness();
 const approve=tradeNodes(h).find(node=>node.tagName==='BUTTON'&&node.dataset?.decision==='approve');
 approve.events.get('click')();await h.settle();
 assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>r.body),[{decision:'approve',payloadHash:card.payloadHash}]);
});

test('a protect card that reports a filled quantity is refused, not shown',async()=>{
 // A protect card is not an order and can never fill. A filled quantity on one
 // means the row is not what it claims to be, and the terms on screen cannot be
 // trusted to be the terms in force.
 for(const overrides of [{filledQty:3},{state:'FILLED',filledQty:6},{state:'ACKNOWLEDGED'},{state:'PARTIALLY_FILLED',filledQty:1}]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
   intents:[protectCardIntent(overrides)]});
  await h.click('refresh');
  assert.doesNotMatch(tradeNodes(h).map(node=>node.textContent).join(' '),/Protect 6/,JSON.stringify(overrides));
 }
});

// --- Unhedged buys in the browser ----------------------------------------
test('the manual ticket refuses a stop on a buy when automatic protection is off',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus()});
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,positions:[],reviewedChildren:[],unresolvedProtection:0};
 await h.click('refresh');
 h.fillTrade();h.elements.get('trade-side').value='buy';h.elements.get('trade-qty').value='1';h.elements.get('trade-stop').value='95.00';
 await h.click('trade-create');
 assert.equal(h.requests.filter(r=>r.method==='POST').length,0);
 assert.match(h.text(),/Buys carry no stop/);
});

test('an unprotected buy is approvable when the desk says stops are not required',async()=>{
 // The client refuses to approve terms it cannot verify, so a buy with no stop
 // would be rendered with a permanently blocked approve button while the server
 // was willing to accept it. That is the contract drift that hid the cancel
 // control for nine days, pointed at the approve button instead.
 const bare=tradeIntent({id:'5c9e77f3-4444-4d55-be77-00001111aaaa',
  payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'}}});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[bare]});
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,positions:[],reviewedChildren:[],unresolvedProtection:0};
 await h.click('refresh');
 const approve=tradeNodes(h).find(node=>node.tagName==='BUTTON'&&node.dataset?.decision==='approve');
 assert.ok(approve,'an unprotected buy must still render its approve button');
 assert.equal(approve.disabled,false);
 const text=tradeNodes(h).map(node=>node.textContent).join(' ');
 // Planted regression: longs never get a stop, and nothing asks for one.
 assert.doesNotMatch(text,/No protective stop|nothing will limit the loss|left unprotected/);
 assert.doesNotMatch(text,/No stop is placed/);
 assert.doesNotMatch(text,/request a new protected buy review/);
});


test('a stop that is present is still verified even with stops not required',async()=>{
 // Unhedged is a risk choice. Malformed approved terms are not.
 const bad=tradeIntent({id:'6daf88e4-5555-4e66-cf88-11112222bbbb',
  payload:{...tradeIntent().payload,order:{symbol:'AAPL',side:'buy',qty:'2',limitPrice:'100.00',timeInForce:'day'},
   protection:{type:'stop',stopPrice:'0',timeInForce:'gtc',extendedHours:false}}});
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),intents:[bad]});
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,positions:[],reviewedChildren:[],unresolvedProtection:0};
 await h.click('refresh');
 assert.doesNotMatch(tradeNodes(h).map(node=>node.textContent).join(' '),/Buy 2 AAPL/);
});

// --- Freeing reserved shares so a holding can be sold ---------------------
test('a holding whose every share is reserved by its own stop offers the way out, not a dead button',async()=>{
 // A fully covered holding reports qty_available 0, so NO_AVAILABLE_SHARES
 // disables Sell. That is correct -- nothing is free to sell -- but the button
 // simply greyed out with no reason given, on the one screen where the owner
 // decides what to sell. The shares were never gone; the owner's own stop held
 // them, and one tap releases them.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  broker:positionSnapshot({qtyAvailable:'0',canPrepareSell:false,sellBlockers:['NO_AVAILABLE_SHARES']})});
 const child={id:'42345678-1234-1234-1234-123456789abc',parentId:'52345678-1234-1234-1234-123456789abc',
  parentPayloadHash:'e'.repeat(64),symbol:'AAPL',qty:1,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'};
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,
  positions:[{symbol:'AAPL',heldQty:'1',protectedQty:'1',unprotectedQty:'0',coverage:'full',orderTypes:['stop'],guaranteedFill:false}],
  reviewedChildren:[child],unresolvedProtection:0};
 await h.click('refresh');
 holdingToggle(h).events.get('click')();await h.settle();
 const text=positionText(h);
 assert.match(text,/reserved by your own stop at/);
 assert.match(text,/nothing free to sell/);
 // With automatic protection off, cancelling is not undone by the next cron.
 assert.match(text,/no new stop will replace it/);
 assert.match(text,/does not sell anything/);
 const free=positionNodes(h).find(node=>node.dataset?.protectionId===child.id);
 assert.ok(free,'the holding must offer to free its reserved shares');
 assert.equal(free.disabled,false);
 free.events.get('click')();await h.settle();
 assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>({path:r.path,body:r.body})),
  [{path:`/api/trade-intents/${child.parentId}/cancel-protection`,body:{payloadHash:child.parentPayloadHash,protectionId:child.id}}]);
});

test('the way out is not offered when freeing the shares would not actually enable the sell',async()=>{
 // Any blocker other than the reservation means releasing the shares just moves
 // the dead end one tap further along, which is worse than a quiet button.
 for(const sellBlockers of [['NO_AVAILABLE_SHARES','OPEN_ORDER'],['OPEN_ORDER'],['ACCOUNT_BLOCKED'],['UNSUPPORTED_ASSET','NO_AVAILABLE_SHARES']]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
   broker:positionSnapshot({qtyAvailable:'0',canPrepareSell:false,sellBlockers})});
  const child={id:'42345678-1234-1234-1234-123456789abc',parentId:'52345678-1234-1234-1234-123456789abc',
   parentPayloadHash:'e'.repeat(64),symbol:'AAPL',qty:1,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'};
  h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:0};
  await h.click('refresh');
  holdingToggle(h).events.get('click')();await h.settle();
  assert.equal(positionNodes(h).some(node=>node.dataset?.protectionId===child.id),false,JSON.stringify(sellBlockers));
 }
});

test('no way out is offered when the stop is not in a state this control can cancel',async()=>{
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  broker:positionSnapshot({qtyAvailable:'0',canPrepareSell:false,sellBlockers:['NO_AVAILABLE_SHARES']})});
 const child={id:'42345678-1234-1234-1234-123456789abc',parentId:'52345678-1234-1234-1234-123456789abc',
  parentPayloadHash:'e'.repeat(64),symbol:'AAPL',qty:1,filledQty:0,stopPrice:'95.00',state:'FILLED'};
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:0};
 await h.click('refresh');
 holdingToggle(h).events.get('click')();await h.settle();
 assert.equal(positionNodes(h).some(node=>node.dataset?.protectionId===child.id),false);
});

test('a holding the desk says is sellable is never offered a protection cancellation',async()=>{
 // canPrepareSell and sellBlockers are two fields that should agree, and the
 // client checks both are well formed without checking they agree. If a
 // response ever claims a holding is sellable while still listing a blocker,
 // the safe reading is the one that does NOT cancel the owner's protection:
 // offering to drop a live stop on a position that can already be sold would
 // remove downside cover to solve a problem that is not there.
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',trading:tradingStatus(),
  broker:positionSnapshot({qtyAvailable:'0',canPrepareSell:true,sellBlockers:['NO_AVAILABLE_SHARES']})});
 const child={id:'42345678-1234-1234-1234-123456789abc',parentId:'52345678-1234-1234-1234-123456789abc',
  parentPayloadHash:'e'.repeat(64),symbol:'AAPL',qty:1,filledQty:0,stopPrice:'95.00',state:'ACKNOWLEDGED'};
 h.backend.protection={automaticNewPositionProtection:false,guaranteedFill:false,positions:[],reviewedChildren:[child],unresolvedProtection:0};
 await h.click('refresh');
 holdingToggle(h).events.get('click')();await h.settle();
 assert.equal(positionNodes(h).some(node=>node.dataset?.protectionId===child.id),false);
 assert.doesNotMatch(positionText(h),/reserved by your own stop/);
});

// ARCC's trailing stop was placed outside the app, reserved both shares and
// had no cancel control anywhere. The holding's own screen must show it,
// name what it is, and cancel exactly that order only after the owner agrees.
test('a broker stop Trade Review did not place is shown on its holding and cancelled only after the owner confirms',async()=>{
 const stop={id:'ext-aapl-1',type:'trailing_stop',qty:'2',stopPrice:null,trailPercent:'5',trailPrice:null,highWaterMark:'110.00',status:'new',createdAt:null};
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.backend.holdingDetails={AAPL:holdingDetailSnapshot('AAPL',{brokerStops:[stop]})};
 holdingToggle(h).events.get('click')();await h.settle();
 assert.match(positionText(h),/Stop not placed by Trade Review/);assert.match(positionText(h),/trailing stop/);assert.match(positionText(h),/5%/);
 const button=()=>positionNodes(h).find(x=>x.tagName==='BUTTON'&&x.textContent==='Cancel this broker stop');
 assert.ok(button(),'the foreign stop has its own control');assert.equal(button().disabled,false);
 h.backend.confirmAnswer=false;button().events.get('click')();await h.settle();
 assert.equal(h.backend.brokerStopCancels,undefined,'declining the prompt sends nothing');
 assert.match(h.backend.confirmations[0],/Cancel the trailing stop on AAPL\?/);assert.match(h.backend.confirmations[0],/places no sell/);
 h.backend.confirmAnswer=true;button().events.get('click')();await h.settle();
 assert.deepEqual(h.backend.brokerStopCancels,[{symbol:'AAPL',brokerOrderId:'ext-aapl-1'}]);
 assert.match(h.elements.get('message').textContent,/Alpaca confirmed the AAPL stop was canceled/);
});
test('holding details still render when the broker-stop list is absent, unavailable or malformed only in that field',async()=>{
 for(const [brokerStops,expect] of [[undefined,null],[null,/could not be checked/],[[],null]]){
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
  h.backend.holdingDetails={AAPL:holdingDetailSnapshot('AAPL',brokerStops===undefined?{}:{brokerStops})};
  holdingToggle(h).events.get('click')();await h.settle();
  assert.match(positionText(h),/Cash dividends/,`details render with brokerStops=${JSON.stringify(brokerStops)}`);
  if(expect)assert.match(positionText(h),expect);
  assert.ok(!positionNodes(h).some(x=>x.textContent==='Cancel this broker stop'));
 }
 const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(),trading:tradingStatus()});
 h.backend.holdingDetails={AAPL:holdingDetailSnapshot('AAPL',{brokerStops:[{id:'x',type:'limit',qty:'1'}]})};
 holdingToggle(h).events.get('click')();await h.settle();
 assert.doesNotMatch(positionText(h),/Cash dividends/,'an unverifiable stop is not rendered as if it were checked');
});

// ---- Short selling (2026-12-15) ----
// A card the browser does not recognise can hide every proposal, which is why
// these pin that short and cover cards validate and render beside a normal one.
const shortIntent=(changes={})=>tradeIntent({id:'5d0c0a51-3d1e-4f7a-9a43-6b1f0d2e7c11',payload:{order:{symbol:'AAPL',side:'short',qty:'2',limitPrice:'100.00',timeInForce:'day'},
  protection:{type:'stop',stopPrice:'103.00',timeInForce:'gtc',extendedHours:false},
  rationale:'Private short rationale',risk:'Private short risk',sources:[{title:'Company filing',url:'https://www.sec.gov/newsroom'}]},...changes});
test('a short card renders as a SHORT with its buy-stop, beside an ordinary card',async()=>{
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[tradeIntent(),shortIntent()]});
  const text=h.text();
  assert.match(text,/Short 2 AAPL at \$100\.00 or better/);
  assert.match(text,/This is a SHORT/);assert.match(text,/GTC BUY stop at \$103\.00/);assert.match(text,/no ceiling/);
  assert.match(text,/Sell 0\.125 AAPL/,'the other card is still shown');
});
test('a malformed short card is not rendered as if it were safe',async()=>{
  // Without its stop, or with the stop below the entry, a short is not a card
  // this app would ever create; it must never show an Approve for it.
  for(const protection of [undefined,{type:'stop',stopPrice:'101.00',timeInForce:'gtc',extendedHours:false},{type:'stop',stopPrice:'95.00',timeInForce:'gtc',extendedHours:false}]){
    const bad=shortIntent();if(protection)bad.payload.protection=protection;else delete bad.payload.protection;
    const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[bad]});
    assert.doesNotMatch(h.text(),/Short 2 AAPL at/,JSON.stringify(protection));
  }
});
test('a cover card renders as a COVER that spends cash',async()=>{
  const cover=tradeIntent({payload:{order:{symbol:'AAPL',side:'cover',qty:'2',limitPrice:'100.00',timeInForce:'day'},rationale:'Close the short',risk:'Price may fall further',sources:[{title:'Company filing',url:'https://www.sec.gov/newsroom'}]}});
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus(),intents:[cover]});
  assert.match(h.text(),/Cover 2 AAPL at \$100\.00 or better/);assert.match(h.text(),/This is a COVER/);
});
test('a short holding offers Cover, never Sell, and prepares a cover ticket for the free shares only',async()=>{
  const short={qty:'-5',qtyAvailable:null,marketValue:'-500.00',costBasis:'-520.00',unrealizedPl:'20.00',side:'short',sellBlockers:['NO_AVAILABLE_SHARES','SHORT_POSITION'],canPrepareSell:false,coverAvailableQty:'2',coverBlockers:[],canPrepareCover:true};
  const h=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot(short),trading:tradingStatus()});
  const nodes=descendants(h.elements.get('holdings-list'));
  assert.equal(nodes.some(x=>x.tagName==='BUTTON'&&x.dataset.sellSymbol==='AAPL'),false,'no Sell on a short');
  const cover=nodes.find(x=>x.tagName==='BUTTON'&&x.dataset.coverSymbol==='AAPL');assert.ok(cover);assert.equal(cover.disabled,false);
  h.backend.broker=positionSnapshot(short);
  cover.events.get('click')();await h.settle();
  assert.equal(h.elements.get('trade-side').value,'cover');assert.equal(h.elements.get('trade-qty').value,'2');assert.equal(h.elements.get('trade-limit').value,'');
  assert.equal(h.requests.some(x=>x.method==='POST'),false,'preparing a ticket sends nothing');
  // A short that claims it can be SOLD is inconsistent and is not shown as tradable.
  const bad=await makeHarness({enrolled:true,authenticated:true,query:'',broker:positionSnapshot({...short,canPrepareSell:true,sellBlockers:[]}),trading:tradingStatus()});
  assert.equal(descendants(bad.elements.get('holdings-list')).some(x=>x.tagName==='BUTTON'&&x.dataset.coverSymbol==='AAPL'),false);
});
test('the shorting switch shows only after cash-only setup and asks before changing anything',async()=>{
  const shorting={activated:false,brokerEnabled:false,configured:false,enabled:false,grossPercent:20,minimumEquity:2100};
  const h=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({shorting})});
  assert.equal(h.elements.get('shorting-settings').hidden,false);
  assert.match(h.elements.get('shorting-status').textContent,/2x/);assert.match(h.elements.get('shorting-status').textContent,/\$2,100/);
  assert.equal(h.elements.get('shorting-enable').hidden,false);assert.equal(h.elements.get('shorting-disable').hidden,true);
  const before=h.requests.length;h.backend.confirmAnswer=false;
  h.elements.get('shorting-enable').events.get('click')();await h.settle();
  assert.equal(h.requests.slice(before).some(x=>x.path==='/api/trading/enable-shorting'),false,'declining the confirm sends nothing');
  const pending=await makeHarness({enrolled:true,authenticated:true,trading:tradingStatus({shorting,requiresCashOnlyActivation:true,enabled:false})});
  assert.equal(pending.elements.get('shorting-settings').hidden,true);
});
