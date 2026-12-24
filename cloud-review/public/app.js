import {QUOTE_MAX_AGE_MS,FUTURE_SKEW_MS,supportedCreateWindow,supportedLiveReviewDuration,HISTORY_RANGES,INTRADAY_RANGES,PORTFOLIO_FRAMES,HOLDING_FRAMES,BASELINE_MINUTE_TOLERANCE_MS,BASELINE_DAILY_LOOKBACK_MS,withinTurnoverCeiling,cancellableProtection,PROTECTION_MISMATCH_REASON,WORKING_PROTECTION_STATES,localPreflightRejection,PREFLIGHT_REJECTIONS} from './review-contract.js';
const $ = (id) => document.getElementById(id);
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const requestedResearchId = new URL(location.href).searchParams.get('research');
const requestedTradeId = new URL(location.href).searchParams.get('trade');
const requestedHealthId = new URL(location.href).searchParams.get('health');
let setupToken = (() => {
  const setupFragment = new URLSearchParams(location.hash.slice(1));
  if (!setupFragment.has('setup')) return '';
  const value = setupFragment.get('setup') || '';
  // Keep the owner bootstrap credential out of the address bar and history.
  history.replaceState(null, '', location.pathname + location.search);
  return value.length <= 512 ? value : '';
})();
const state = { ready: false, busy: false, loading: false, authBusy: false, auth: null, session: null, reports: [], researchError: '', researchUpdatedAt: null, broker: null, brokerError: '', intents: [], trading: null, tradeError: '', health: null, healthError: false, offline: false, registration: null, subscription: null, preparingPush: false, pushError: '', pushStage: 'Not started' };
const deskTabs=['today','holdings','proposals','settings','research'];
// A position opens as its own screen, like the approved layout, not as a row
// that expands in place -- but it belongs to Holdings, so the rail keeps
// Holdings lit while you are reading one.
const deskScreens=Object.freeze([...deskTabs,'position']);
// A trade deep link comes from a push about one specific card, so it opens the
// card's own tab. It used to fall through to the default and land the owner on
// a list, one tap from the thing the alert was about.
state.activeTab=requestedHealthId?'settings':requestedResearchId?'research':requestedTradeId?'proposals':'today';
state.userSelectedTab=false;
state.expandedHolding=null;state.holdingDetails={};state.holdingViews={};
state.holdingSort='symbol';state.holdingDirection='asc';state.holdingSearch='';state.holdingFilter='all';
state.holdingRange='1D';state.holdingHistoryCache={};state.chartStyle='candles';

// The decision currently in flight, so its button can say so. Never a gate.
state.deciding=null;
let expandedChartMount=null,expandedChartGeneration=0;
state.portfolioHistoryCache={};state.portfolioHistoryEpoch=0;
// Which index proxies are overlaid. SPY only by default so the chart stays legible.
state.benchmarksOn={SPY:true,QQQ:false,DIA:false,IWM:false};
// The holding chart's independent layers, remembered on this device. SPY
// starts off so the axis reads in dollars against what was paid.
const chartToggleKey='trade-review-holding-chart';
function savedChartToggles(){try{const saved=JSON.parse(localStorage.getItem(chartToggleKey));return {priceChange:saved?.priceChange!==false,spy:saved?.spy===true,volume:saved?.volume!==false};}catch{return {priceChange:true,spy:false,volume:true};}}
state.savedToggles=null;state.olderBars={};state.chartView=null;state.holdingOpened={};state.holdingExtreme=null;
function chartToggles(){return state.savedToggles??=savedChartToggles();}
function flipChartToggle(name){
  state.savedToggles={...chartToggles(),[name]:!chartToggles()[name]};
  try{localStorage.setItem(chartToggleKey,JSON.stringify(state.savedToggles));}catch{/* The choice still applies to this visit. */}
  // The stand-in chart depends on the layers too, so it is rebuilt with them.
  expandedChartHostKey='';renderPosition();void syncExpandedChart();
}
// Which single index the period comparison metric is measured against.
state.compareIndex='SPY';
let connectivityGeneration=0;
// A real back stack. The desk looked like a set of pages but behaved like a
// set of tabs, so following an alert into a card left no way back to where the
// owner started; "Back" has to return to the screen they actually came from.
const tabTitles=Object.freeze({today:'Today',holdings:'Holdings',proposals:'Proposals',settings:'Status & Alerts',research:'Research',position:'this position'});
state.navStack=[];
function goTo(tab){
  if(!deskScreens.includes(tab)||tab===state.activeTab)return;
  state.navStack.push(state.activeTab);
  if(state.navStack.length>20)state.navStack.shift();
  selectTab(tab,true);
}
function goBack(){
  const previous=state.navStack.pop();
  selectTab(deskScreens.includes(previous)?previous:'today',true);
  renderBackControl();
}
function renderBackControl(){
  const button=$('desk-back'),label=$('desk-back-label'),previous=state.navStack.at(-1);
  const show=Boolean(state.auth?.authenticated&&deskScreens.includes(previous));
  button.hidden=!show;
  if(show)label.textContent='Back to '+tabTitles[previous];
}
function selectTab(tab,fromUser=false) {
  if(!deskScreens.includes(tab))return;
  if(tab!=='position')disposeExpandedChart({resetHost:true});
  state.activeTab=tab;if(fromUser)state.userSelectedTab=true;
  for(const name of deskScreens)$('panel-'+name).hidden=name!==tab;
  for(const name of deskTabs){
    const lit=name===tab||(tab==='position'&&name==='holdings');
    $('tab-'+name).setAttribute('aria-selected',String(lit));
    $('tab-'+name).tabIndex=lit?0:-1;
  }
  if(fromUser&&['today','holdings','position'].includes(tab)){void loadHoldingHistory();void loadPortfolioHistory();void syncExpandedChart();}
  if(fromUser&&tab==='settings')void loadStatusGrid();
  renderBackControl();
}
for(const [index,name] of deskTabs.entries()){
  $('tab-'+name).addEventListener('click',()=>goTo(name));
  $('tab-'+name).addEventListener('keydown',event=>{
    const next=event.key==='ArrowRight'?deskTabs[(index+1)%deskTabs.length]:event.key==='ArrowLeft'?deskTabs[(index+deskTabs.length-1)%deskTabs.length]:event.key==='Home'?deskTabs[0]:event.key==='End'?deskTabs.at(-1):null;
    if(next){event.preventDefault();goTo(next);$('tab-'+next).focus();}
  });
}
state.pushCheckedAt=0;
state.pushSyncedAt=0;

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// The button that started a request shows a spinner until it finishes. Display
// only: it reads the busy flags and never gates anything.
document.addEventListener('click', event => {
  if (!state.busy && !state.authBusy) state.pressed = event.target?.closest?.('button') ?? null;
}, true);
function showPressedState() {
  const button = state.pressed;
  if (!button) return;
  if (state.busy || state.authBusy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

function notify(text, error = false) {
  const target = $(error ? 'error' : 'message');
  target.textContent = text;
  target.hidden = !text;
}

const activationStages = new Set(['PREFLIGHT', 'CONFIGURATION_WRITE', 'VERIFY', 'PERSIST', 'STATUS']);
const activationCodes = new Set(['BROKER_REJECTED', 'INVALID_RESPONSE', 'TIMEOUT', 'TRANSPORT_ERROR', 'REDIRECT_BLOCKED', 'ACCOUNT_MISMATCH', 'DEPLOYMENT_GATE', 'ACCOUNT_INELIGIBLE', 'CASH_ONLY_NOT_CONFIRMED', 'SHORTING_NOT_CONFIRMED', 'SHORT_EQUITY', 'ACTIVATION_REQUIRED', 'NOT_CONFIGURED', 'CLOCK_UNAVAILABLE', 'UNAVAILABLE']);
const errorHTTPStatus = value => Number.isInteger(value) && value >= 400 && value <= 599;
function safeActivationDiagnostic(value) {
  if (!value || Array.isArray(value) || !activationStages.has(value.stage) || !activationCodes.has(value.code)
    || !(value.brokerStatus === null || errorHTTPStatus(value.brokerStatus))) return null;
  return { stage: value.stage, code: value.code, brokerStatus: value.brokerStatus };
}

// The Home Screen app can stay open across deploys, and Refresh only refetches
// data. Old code reading a new server is how the health panel went blank, so a
// changed server version reloads the page once nothing typed would be lost.
let loadedVersion = null, outdated = false;
function noteAppVersion(value) {
  if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value ?? '')) return;
  if (loadedVersion === null) loadedVersion = value;
  else if (value !== loadedVersion) outdated = true;
}
function reloadIfOutdated() {
  if (!outdated || state.busy || state.authBusy || state.preparingPush || state.recoveryCode
    || ['trade-symbol','trade-qty','trade-limit','recovery-code'].some(id => $(id).value)) return;
  location.reload();
}

async function api(path, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  const activation = path === '/api/trading/activate' || path === '/api/trading/enable-shorting';
  const claudeAccess = path === '/api/trading/claude-access';
  const safeMutation = activation || claudeAccess;
  const mutationFailure = activation ? 'Account setting changes could not be confirmed.' : 'Claude access could not be confirmed.';
  let mutationStatus = null, activationDiagnostic = null;
  try {
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    noteAppVersion(response.headers.get('x-app-version'));
    if (safeMutation && errorHTTPStatus(response.status)) mutationStatus = response.status;
    // Purge on HTTP status before parsing; a proxy may return HTML or broken
    // JSON for an expired session, which must not leave private records visible.
    if (response.status === 401) clearPrivateState();
    if (!response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('Your session could not be verified. Reload this page to sign in.');
    }
    const data = await response.json();
    if (!response.ok) {
      if (activation) activationDiagnostic = safeActivationDiagnostic(data?.activationDiagnostic);
      const error = new Error(safeMutation ? mutationFailure
        : typeof data.error === 'string' ? data.error : 'The request was not accepted. Refresh to check its status.');
      error.status = response.status;
      throw error;
    }
    return data;
  } catch (error) {
    if (safeMutation) {
      // These routes expose only bounded HTTP status and the activation route's
      // fixed diagnostic vocabulary, never server messages or private details.
      const safe = new Error(mutationFailure);
      if (mutationStatus !== null) safe.status = mutationStatus;
      if (activationDiagnostic) safe.activationDiagnostic = activationDiagnostic;
      throw safe;
    }
    if (error.name === 'AbortError') throw new Error('The request timed out. Its result is unknown; refresh to check the saved status before trying again.');
    if (error instanceof TypeError) throw new Error('Could not reach the service. Check your connection or reload to sign in, then refresh the saved status.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function clearPrivateState() {
  disposeExpandedChart({resetHost:true});
  state.pushCheckedAt=0;
  state.pushSyncedAt=0;
  state.ready = false;
  state.session = null;
  state.reports = [];
  state.researchError = '';
  state.researchUpdatedAt = null;
  state.broker = null;
  state.brokerError = '';
  state.expandedHolding=null;state.holdingDetails={};state.holdingViews={};state.holdingOpened={};state.holdingExtreme=null;state.olderBars={};state.chartView=null;state.holdingSearch='';state.holdingHistoryCache={};
  clearPortfolioHistory();
  state.intents = [];
  state.quotes = null;
  state.deciding = null;
  state.trading = null;
  state.protection = null;
  state.orderAudits = {};
  state.noSubmissionProofs = {};
  state.tradeError = '';state.tradeWarning = '';
  state.health = null;
  state.healthError = false;
  state.grid = null;state.gridError = false;state.gridAt = 0;
  state.security = null;
  state.recoveryCode = '';
  $('security-recovery-code').value = '';
  $('recovery-code').value = '';
  clearTradeTicket();
  state.auth = { enrolled: state.auth?.enrolled ?? true, authenticated: false };
  notify('');
  render();
}

function passkeySupported() {
  return window.isSecureContext && 'PublicKeyCredential' in window && 'credentials' in navigator;
}

function renderAuth() {
  const authenticated = state.auth?.authenticated === true;
  $('private-desk').hidden = !authenticated;
  // The rail sits outside <main> so it can be a full-height column beside the
  // header, which is what the approved layout asks for; it follows the desk.
  $('desk-rail').hidden = !authenticated;
  $('auth-panel').hidden = authenticated;
  $('sign-out').hidden = !authenticated;
  $('auth-login').hidden = true;
  $('auth-register').hidden = true;
  $('passkey-support').hidden = true;
  $('auth-recovery').hidden = authenticated || state.auth?.enrolled !== true;
  if (authenticated) return;
  if (state.auth === null) {
    $('auth-title').textContent = state.loading ? 'Checking your sign-in.' : 'Sign-in is unavailable.';
    $('auth-copy').textContent = state.loading ? 'Your proposals stay hidden until your session is verified.' : 'Check your connection, then refresh this page to try again.';
  } else if (state.auth.enrolled) {
    $('auth-title').textContent = 'Welcome back.';
    $('auth-copy').textContent = 'Sign in with your passkey to open your proposals and review history.';
    $('auth-login').hidden = false;
  } else {
    $('auth-title').textContent = 'Make this desk yours.';
    $('auth-copy').textContent = 'Use your owner setup link or code to create a passkey. Only you can open this review desk.';
    $('auth-register').hidden = false;
    $('setup-link-ready').hidden = !setupToken;
    $('setup-code-field').hidden = Boolean(setupToken);
  }
  if (state.auth && !passkeySupported()) {
    $('passkey-support').hidden = false;
    $('passkey-support').textContent = 'Passkeys are unavailable in this browser. Open this site over HTTPS in Safari on your iPhone or a browser that supports passkeys.';
  }
  updateAuthControls();
}

function updateAuthControls() {
  const busy = state.authBusy || state.loading || state.busy;
  $('sign-in').disabled = busy || !passkeySupported();
  $('create-passkey').disabled = busy || !passkeySupported() || !(setupToken || $('setup-code').value.trim());
  $('setup-code').disabled = busy;
  $('sign-out').disabled = busy;
  for(const id of ['security-refresh','security-add','security-recovery-create','security-logout-all']) $(id).disabled = busy || !state.ready || !state.auth?.authenticated;
  $('recover-passkey').disabled = busy || !passkeySupported();
  $('sign-in').textContent = state.authBusy ? 'Waiting for your passkey…' : 'Sign in with passkey';
  $('create-passkey').textContent = state.authBusy ? 'Waiting for your device…' : 'Create my passkey';
}

function passkeyError(error) {
  const name = error.cause?.name || error.name;
  if (name === 'NotAllowedError' || name === 'AbortError' || error.code === 'ERROR_CEREMONY_ABORTED') {
    return 'The passkey request was cancelled or timed out. Nothing was approved. Tap the button when you are ready to try again.';
  }
  if (name === 'InvalidStateError') return 'This device may already have a passkey for Trade Review. Refresh the page and try signing in.';
  if (name === 'NotSupportedError') return 'Your browser or device could not create this passkey. Try a browser with passkey support, such as Safari or Chrome on your Mac, or Safari on your iPhone.';
  return error.message || 'Passkey sign-in could not be confirmed. Refresh to check your session.';
}

async function authenticate(register) {
  if (state.loading || state.busy || state.authBusy || !passkeySupported() || state.auth?.authenticated) return;
  if (register) {
    setupToken = setupToken || $('setup-code').value.trim();
    $('setup-code').value = '';
    if (!setupToken) { notify('Open your private setup link or enter your owner setup code first.', true); return; }
  }
  state.authBusy = true;
  notify('');
  notify('', true);
  renderAuth();
  updateControls();
  let failure = '';
  try {
    const passkeys = await passkeyClient();
    const kind = register ? 'register' : 'login';
    const challenge = await api(`/api/auth/${kind}/options`, register ? { setupToken } : {});
    if (typeof challenge.challengeId !== 'string' || !challenge.options || typeof challenge.options !== 'object') throw new Error('The passkey challenge was not valid. Refresh and try again.');
    const response = register
      ? await passkeys.startRegistration({ optionsJSON: challenge.options })
      : await passkeys.startAuthentication({ optionsJSON: challenge.options });
    const verified = await api(`/api/auth/${kind}/verify`, { challengeId: challenge.challengeId, response, ...(register ? { setupToken } : {}) });
    if (verified.ok !== true) throw new Error('Passkey sign-in could not be confirmed. Refresh to check your session.');
    if (register) setupToken = '';
    $('setup-code').value = '';
    notify(register ? 'Your passkey is ready. You are signed in. No proposal was approved.' : 'Signed in with your passkey.');
  } catch (error) {
    if (register && error.status === 403) {
      // A rejected bootstrap credential must not trap the owner behind a
      // hidden input or continue to be presented as a ready setup link.
      setupToken = '';
      $('setup-code').value = '';
    }
    failure = passkeyError(error);
  } finally {
    state.authBusy = false;
    await load();
    updateControls();
    if (failure) notify(failure, true);
  }
}

async function signOut(all = false) {
  if (state.loading || state.busy || state.authBusy || !state.auth?.authenticated) return;
  state.authBusy = true;
  updateControls();
  let failure = '';
  try {
    const result = await api(all ? '/api/auth/logout-all' : '/api/auth/logout', {});
    if (result.ok !== true) throw new Error('Sign-out could not be confirmed. Refresh to check your session.');
    clearPrivateState();
    notify('Signed out. Your proposals are hidden.');
  } catch (error) { failure = error.message; }
  finally {
    state.authBusy = false;
    await load();
    if (failure) notify(failure, true);
  }
}

async function passkeyClient() {
  try { return await import('/vendor/passkeys.js'); }
  catch { throw new Error('Passkey support could not be loaded. Check your connection, then refresh.'); }
}

function validSecurity(value) {
  return value && typeof value.recoveryConfigured==='boolean' && Array.isArray(value.credentials) && value.credentials.length<=5
    && value.credentials.every(k=>k&&typeof k.id==='string'&&/^[A-Za-z0-9_-]{1,1024}$/.test(k.id)&&validTimestamp(k.createdAt)&&typeof k.primary==='boolean');
}
function renderSecurity() {
  const target=$('security-passkeys');target.replaceChildren();
  $('security-recovery-output').hidden = !state.auth?.authenticated || !state.recoveryCode;
  $('security-recovery-code').value=state.auth?.authenticated ? state.recoveryCode || '' : '';
  if(!state.auth?.authenticated || !state.security)return;
  target.append(element('p','tiny-note',state.security.recoveryConfigured?'A recovery code is configured.':'No recovery code is configured.'));
  for(const key of state.security.credentials) {
    const row=element('div','security-key');row.append(element('p','tiny-note',`Passkey added ${readableTime(key.createdAt)}`));
    const button=element('button','button button-danger','Revoke this passkey and sign out all devices');
    button.type='button';button.disabled=state.security.credentials.length<2 || state.busy || state.loading || state.authBusy;
    button.addEventListener('click',()=>void securityAction('revoke',key.id));row.append(button);target.append(row);
  }
}
async function loadSecurity() {
  if(!state.ready || !state.auth?.authenticated || state.busy || state.loading || state.authBusy)return;
  await perform(async()=>{
    const result=await api('/api/auth/passkeys/list',{});
    if(!validSecurity(result))throw new Error('Passkey list could not be verified.');
    state.security=result;
  });
  renderSecurity();
}
async function securityAction(action,credentialId) {
  if(!state.ready || !state.auth?.authenticated || state.busy || state.loading || state.authBusy)return;
  state.authBusy=true;updateControls();let failure='';
  try {
    const client=await passkeyClient();
    const login=await api('/api/auth/login/options',{});
    const response=await client.startAuthentication({optionsJSON:login.options});
    const verified=await api('/api/auth/login/verify',{challengeId:login.challengeId,response});
    if(verified.ok!==true)throw new Error('Verify your existing passkey before changing account security.');
    if(action==='add') {
      const c=await api('/api/auth/passkeys/add/options',{});
      const added=await api('/api/auth/passkeys/add/verify',{challengeId:c.challengeId,response:await client.startRegistration({optionsJSON:c.options})});
      if(added.ok!==true)throw new Error('Backup passkey enrollment could not be confirmed.');
    } else if(action==='recovery') {
      const result=await api('/api/auth/recovery/create',{});
      if(result.ok!==true || typeof result.recoveryCode!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(result.recoveryCode))throw new Error('Recovery code creation could not be confirmed. Create a new code when you are ready to save it.');
      state.recoveryCode=result.recoveryCode;
    } else if(action==='revoke') {
      const result=await api('/api/auth/passkeys/revoke',{credentialId});
      if(result.ok!==true)throw new Error('Passkey revocation could not be confirmed.');
      clearPrivateState();
    }
    if(state.auth?.authenticated) {
      const result=await api('/api/auth/passkeys/list',{});
      if(!validSecurity(result))throw new Error('Passkey list could not be verified. Refresh it before making another change.');
      state.security=result;
    }
  } catch(error){failure=passkeyError(error);}
  finally {state.authBusy=false;await load();renderSecurity();if(failure)notify(failure,true);}
}
async function recoverPasskey() {
  if(state.auth?.authenticated || state.busy || state.loading || state.authBusy)return;
  const recoveryCode=$('recovery-code').value.trim();$('recovery-code').value='';
  if(!/^[A-Za-z0-9_-]{43}$/.test(recoveryCode)){notify('Enter your saved recovery code.',true);return;}
  state.authBusy=true;updateControls();let failure='';
  try {
    const client=await passkeyClient(),c=await api('/api/auth/recovery/options',{recoveryCode});
    const response=await client.startRegistration({optionsJSON:c.options});
    const result=await api('/api/auth/recovery/verify',{recoveryCode,challengeId:c.challengeId,response});
    if(result.ok!==true)throw new Error('Recovery could not be confirmed. Try signing in with the passkey you just created.');
  }catch(error){failure=passkeyError(error);}
  finally{state.authBusy=false;await load();if(failure)notify(failure,true);}
}

function validResearchReport(report) {
  return report && report.mode === 'research' && uuid.test(report.id)
    && typeof report.title === 'string' && typeof report.report === 'string'
    && Number.isFinite(Date.parse(report.asOf)) && Number.isFinite(Date.parse(report.createdAt))
    && Array.isArray(report.sources) && report.sources.every((source) => source
      && typeof source.title === 'string' && typeof source.url === 'string')
    && (!Object.hasOwn(report,'sourceCoverage') || (report.sourceCoverage
      && Number.isInteger(report.sourceCoverage.sourceCount) && report.sourceCoverage.sourceCount>=report.sources.length && report.sourceCoverage.sourceCount<=12
      && Number.isInteger(report.sourceCoverage.unavailableSources) && report.sourceCoverage.unavailableSources>=0 && report.sourceCoverage.unavailableSources<=8
      && report.sourceCoverage.sourceVerification==='model_reported_unverified'));
}

function researchSourceGap(report) {
  // Mirrors RESEARCH_LIMITS.minSources. Failed retrievals that other sources replaced are not a gap.
  const count=report.sourceCoverage?.sourceCount;
  return Number.isInteger(count)&&count<4
    ? `Only ${count} source${count===1?'':'s'} loaded, fewer than the 4 expected. This report has limited source coverage; review its omissions and risks.` : '';
}

function safeSourceURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function readableTime(value) {
  return new Date(value).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

function validBrokerSnapshot(snapshot) {
  if (!snapshot || snapshot.executionEnabled !== false) return false;
  if (snapshot.configured === false) return true;
  const amount = (value) => typeof value === 'string' && value.length <= 50
    && /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  return snapshot.configured === true && ['live', 'paper'].includes(snapshot.mode)
    && typeof snapshot.checkedAt === 'string' && Number.isFinite(Date.parse(snapshot.checkedAt))
    && typeof snapshot.account?.status === 'string' && /^[A-Z_]{1,64}$/.test(snapshot.account.status)
    && typeof snapshot.account.currency === 'string' && /^[A-Z]{3}$/.test(snapshot.account.currency)
    && amount(snapshot.account.cash) && amount(snapshot.account.equity)
    && typeof snapshot.account.tradingBlocked === 'boolean' && typeof snapshot.account.accountBlocked === 'boolean'
    && (snapshot.account.daytradeCount === null || count(snapshot.account.daytradeCount))
    && count(snapshot.positionsCount) && count(snapshot.openOrdersCount) && typeof snapshot.marketOpen === 'boolean'
    && validDisplaySession(snapshot.displaySession)
    && (snapshot.positions === undefined || (Array.isArray(snapshot.positions) && snapshot.positions.length <= 1000 && snapshot.positions.every(validHolding) && new Set(snapshot.positions.map(p=>p.symbol)).size===snapshot.positions.length));
}

const displayAmount=value=>typeof value==='string'&&value.length<=64&&/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)&&Number.isFinite(Number(value))&&Math.abs(Number(value))<=1e12;
const nullableAmount=value=>value===null||displayAmount(value);
function validDisplaySession(v){
  if(v===undefined)return true;
  if(!v||!['regular_session','regular_close','unavailable'].includes(v.basis)||(v.isOpen!==null&&typeof v.isOpen!=='boolean')||!(v.nextOpen===null||validTimestamp(v.nextOpen)))return false;
  if(v.basis==='unavailable')return v.asOf===null;
  return validTimestamp(v.asOf)&&Date.parse(v.asOf)<=Date.now()+2000&&v.isOpen===(v.basis==='regular_session');
}
const regularCloseLabel=v=>v?.basis==='regular_close'?`Regular-session close ${readableTime(v.asOf)}`:v?.basis==='unavailable'?'Closing valuations unavailable':null;
const usd=value=>displayAmount(value)?new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:4}).format(Number(value)):'Unavailable';
const aggregateAmount=value=>typeof value==='string'&&value.length<=80&&/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)&&Number.isFinite(Number(value))&&Math.abs(Number(value))<=1e15;
const totalCurrency=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:2});
function usdTotal(value){
  if(!aggregateAmount(value))return 'Unavailable';
  const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.'),digits=fraction.padEnd(3,'0');
  const cents=BigInt(whole)*100n+BigInt(digits.slice(0,2))+(digits[2]>='5'?1n:0n),integer=cents/100n,decimal=(cents%100n).toString().padStart(2,'0');
  return totalCurrency.formatToParts(negative&&cents>0n?(integer===0n?-0:-integer):integer).map(p=>p.type==='fraction'?decimal:p.value).join('');
}
const percent=value=>typeof value==='number'&&Number.isFinite(value)?`${value>0?'+':''}${value.toFixed(2)}%`:'Unavailable';
function validHolding(p){
  return p&&typeof p.symbol==='string'&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(p.symbol)&&displayAmount(p.qty)
    &&(p.qtyAvailable===null||(displayAmount(p.qtyAvailable)&&Number(p.qtyAvailable)>=0&&Number(p.qtyAvailable)<=Math.max(0,Number(p.qty))))
    &&['avgEntryPrice','currentPrice','marketValue','costBasis','unrealizedPl'].every(key=>nullableAmount(p[key]))
    &&(p.unrealizedPlPercent===null||(typeof p.unrealizedPlPercent==='number'&&Number.isFinite(p.unrealizedPlPercent)))
    &&(p.previousClosePrice===undefined||nullableAmount(p.previousClosePrice))&&(p.dayUnrealizedPl===undefined||nullableAmount(p.dayUnrealizedPl))
    &&['dayPriceChangePercent','dayUnrealizedPlPercent'].every(key=>p[key]===undefined||p[key]===null||typeof p[key]==='number'&&Number.isFinite(p[key]))
    &&p.acquiredAt===null&&['alpaca_position','alpaca_regular_close_iex','regular_close_unavailable'].includes(p.markSource)&&validTimestamp(p.markObservedAt)&&(p.markTimestamp===null||validTimestamp(p.markTimestamp))&&p.markIsExecutable===false
    &&(p.markSource!=='alpaca_position'||p.markTimestamp===null)
    &&(p.markSource!=='regular_close_unavailable'||p.markTimestamp===null&&p.currentPrice===null&&p.marketValue===null&&p.unrealizedPl===null)
    &&typeof p.canPrepareSell==='boolean'&&Array.isArray(p.sellBlockers)&&p.sellBlockers.length<=20&&p.sellBlockers.every(code=>typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(code))
    // Optional so an older server still validates. A short must say so
    // consistently: negative shares, side short, and no Sell offered.
    &&(p.side===undefined||(['long','short'].includes(p.side)&&(p.side==='short')===(Number(p.qty)<0)&&(p.side!=='short'||!p.canPrepareSell)))
    &&(p.canPrepareCover===undefined||(typeof p.canPrepareCover==='boolean'&&Array.isArray(p.coverBlockers)&&p.coverBlockers.length<=20&&p.coverBlockers.every(code=>typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(code))
      &&(p.coverAvailableQty===null||(typeof p.coverAvailableQty==='string'&&/^(?:0|[1-9]\d{0,8})$/.test(p.coverAvailableQty)))
      &&(!p.canPrepareCover||(p.side==='short'&&/^[1-9]\d*$/.test(p.coverAvailableQty??'')&&Number(p.coverAvailableQty)<=Math.abs(Number(p.qty))))));
}
function holdingsCurrent(){
  const age=Date.now()-Date.parse(state.broker?.checkedAt);
  return Boolean(state.ready&&state.auth?.authenticated&&!state.offline&&!state.brokerError&&state.broker?.configured&&Array.isArray(state.broker.positions)&&age>=-2000&&age<=180000);
}
const holdingSortKeys=new Set(['symbol','marketValue','costBasis','unrealizedPl','unrealizedPlPercent','dayUnrealizedPl','dayUnrealizedPlPercent','dayPriceChangePercent','periodChangePercent','qty']);
function compareAmounts(a,b){
  const split=value=>{const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');return {negative,whole,fraction};};
  const left=split(a),right=split(b),scale=Math.max(left.fraction.length,right.fraction.length),factor=10n**BigInt(scale);
  const integer=x=>(x.negative?-1n:1n)*(BigInt(x.whole)*factor+BigInt(x.fraction.padEnd(scale,'0')||'0'));
  const x=integer(left),y=integer(right);return x<y?-1:x>y?1:0;
}
// Whether a holding is actually protected was only visible inside a collapsed
// disclosure on another tab, so a position with no live stop looked exactly
// like one that had one -- on the screen where you decide what to sell.
function protectionFor(symbol){
  const row=(state.protection?.positions??[]).find(entry=>entry.symbol===symbol);
  if(!row)return null;
  const child=(state.protection?.reviewedChildren??[]).find(entry=>entry.symbol===symbol&&WORKING_PROTECTION_STATES.includes(entry.state));
  return {coverage:row.coverage,stopPrice:child?.stopPrice??null};
}
// Longs carry no stop by the owner's choice, so only a short can be exposed.
function holdingIsExposed(position){
  if(position.side!=='short')return false;
  const info=protectionFor(position.symbol);
  return Boolean(info&&(info.coverage==='none'||info.coverage==='partial'));
}
function holdingIsReserved(position){
  return position.qtyAvailable!==null&&position.qtyAvailable!==undefined
    &&compareAmounts(String(position.qtyAvailable),String(position.qty))<0;
}
// A fully covered holding reports qty_available 0, so NO_AVAILABLE_SHARES
// disables its Sell button -- correctly, there is nothing free to sell. But the
// button simply greyed out, saying nothing, on the one screen where the owner
// decides what to sell. The shares were not gone; they were reserved by the
// owner's own stop, and one tap would release them. A dead control with no
// stated reason and no way forward is indistinguishable from a broken app.
function sellBlockedByOwnStop(position){
  if(!position||position.canPrepareSell)return null;
  // Only when the reservation is the ONLY thing in the way. Any other blocker
  // means freeing the shares would not actually enable the sell, and offering
  // it would just move the dead end one tap further along.
  if(position.sellBlockers.length!==1||position.sellBlockers[0]!=='NO_AVAILABLE_SHARES')return null;
  const child=(state.protection?.reviewedChildren??[]).find(entry=>entry.symbol===position.symbol&&cancellableProtection(entry));
  return child??null;
}
function protectionBadge(position){
  if(position.side!=='short')return null;
  const info=protectionFor(position.symbol);
  if(!info)return null;
  const label=info.coverage==='full'?(info.stopPrice?`Stop ${usd(info.stopPrice)}`:'Stop in place')
    :info.coverage==='partial'?'Part covered'
    :info.coverage==='none'?'No stop'
    :'Stop unknown';
  const tone=info.coverage==='full'?'is-covered':info.coverage==='unknown'?'is-unsure':'is-exposed';
  return element('span',`holding-stop-badge ${tone}`,label);
}
function visibleHoldings(rows){
  const key=holdingSortKeys.has(state.holdingSort)?state.holdingSort:'symbol',direction=state.holdingDirection==='desc'?-1:1,search=state.holdingSearch.trim().toUpperCase();
  const chip=state.holdingFilter;
  return rows.filter(p=>p.symbol.includes(search)
    &&(chip!=='exposed'||holdingIsExposed(p))
    &&(chip!=='reserved'||holdingIsReserved(p))
    &&(chip!=='losing'||(p.unrealizedPlPercent!==null&&Number(p.unrealizedPlPercent)<0))).sort((a,b)=>{
    const x=key==='periodChangePercent'?holdingHistoryRow(a.symbol)?.priceChangePercent:a[key],y=key==='periodChangePercent'?holdingHistoryRow(b.symbol)?.priceChangePercent:b[key];if(x==null&&y!=null)return 1;if(y==null&&x!=null)return -1;
    const order=x==null?0:key==='symbol'?x.localeCompare(y):typeof x==='string'&&typeof y==='string'?compareAmounts(x,y):x<y?-1:x>y?1:0;
    return order*direction||a.symbol.localeCompare(b.symbol);
  });
}
function validPortfolioTotals(v){
  return v?.scope==='open_positions'&&Number.isSafeInteger(v.positionCount)&&v.positionCount>=0&&v.positionCount<=1000
    &&['marketValue','costBasis','unrealizedPl','dayUnrealizedPl'].every(k=>(v[k]===null||aggregateAmount(v[k]))&&['complete','partial'].includes(v.coverage?.[k])&&(v.coverage[k]!=='partial'||v[k]===null))
    &&['unrealizedPlPercent','dayUnrealizedPlPercent'].every(k=>v[k]===null||typeof v[k]==='number'&&Number.isFinite(v[k]))&&boundedText(v.note,2000);
}
function validAccountSummary(v){
  const nullable=value=>value===null||aggregateAmount(value),finite=value=>value===null||typeof value==='number'&&Number.isFinite(value);
  return v?.currency==='USD'&&v.availableCashBasis==='cash_capped_by_non_marginable_buying_power'
    &&nullable(v.availableCash)&&(v.availableCash===null||Number(v.availableCash)>=0)
    &&nullable(v.initialCapital)&&(v.initialCapital===null||Number(v.initialCapital)>0)
    &&v.initialCapitalSource===(v.initialCapital===null?null:'owner_configured')
    &&nullable(v.equityChange)&&finite(v.equityChangePercent)
    &&(v.initialCapital!==null||v.equityChange===null&&v.equityChangePercent===null)
    &&(v.equityChange===null)===(v.equityChangePercent===null)
    &&v.performanceBasis==='account_equity_vs_initial_capital'&&v.cashFlowAdjusted===false;
}
function renderHoldingTotals(){
  const target=$('holdings-summary');target.replaceChildren();if(!state.auth?.authenticated)return;
  const totals=validPortfolioTotals(state.broker?.portfolioTotals)?state.broker.portfolioTotals:null;
  const account=validAccountSummary(state.broker?.accountSummary)?state.broker.accountSummary:null;
  const values=element('dl','holdings-summary-metrics');
  detail(values,'Available cash',usdTotal(account?.availableCash));detail(values,'Invested',usdTotal(totals?.marketValue));detail(values,'Unrealized P&L',usdTotal(totals?.unrealizedPl));detail(values,'Total change (%)',percent(account?.equityChangePercent));target.append(values);
  const baseline=account?.initialCapital?`Since your ${usdTotal(account.initialCapital)} start`:'Starting balance unavailable';
  const explanation=element('details','holding-total-note');explanation.append(element('summary','',`${baseline}${totals?` · ${totals.positionCount} holdings`:''}${holdingsCurrent()?'':' · Values may be stale'}`),
    element('p','tiny-note',`Account equity: ${usdTotal(state.broker?.account&&Object.hasOwn(state.broker.account,'displayEquity')?state.broker.account.displayEquity:state.broker?.account?.equity)}. Change since start: ${usdTotal(account?.equityChange)}. Total change compares account equity with your starting balance; deposits and withdrawals are not adjusted out.`),
    element('p','tiny-note','Available cash is the nonnegative cash balance capped at Alpaca’s non-margin buying power. Order reservations, safety buffers and current trading checks can further limit an order. Invested is the current market value of all holdings; unrealized P&L covers only those unsold holdings.'));
  target.append(explanation);
  const closeLabel=regularCloseLabel(state.broker?.displaySession);if(closeLabel)target.append(element('p','tiny-note',`${closeLabel}. Cash, quantities and order availability remain current.`));
}
for(const id of ['holdings-sort','holdings-direction'])$(id).addEventListener('change',()=>{state.holdingSort=$('holdings-sort').value;state.holdingDirection=$('holdings-direction').value;renderHoldings();});
$('holdings-search').addEventListener('input',()=>{state.holdingSearch=$('holdings-search').value.slice(0,15);renderHoldings();});
const holdingRanges=HISTORY_RANGES,holdingFrames=HOLDING_FRAMES;
const holdingHistoryTTL=60000;
const holdingHistoryReasons=new Set([null,'ACCESS_DENIED','RATE_LIMITED','PROVIDER_UNAVAILABLE','REDIRECT_BLOCKED','TIMEOUT','TRANSPORT_ERROR','INVALID_RESPONSE','PAGINATION_LIMIT','POINT_LIMIT','NO_BARS','INSUFFICIENT_POINTS','CALENDAR_UNAVAILABLE','NO_COMPLETED_SESSION']);
const changeClass=value=>typeof value==='number'&&Number.isFinite(value)?value>0?'is-positive':value<0?'is-negative':'':'';
function heldSymbols(){return Array.isArray(state.broker?.positions)?state.broker.positions.map(p=>p.symbol).sort():[];}
function holdingHistoryKey(range=state.holdingRange){return range+'|'+heldSymbols().join(',');}
function holdingHistoryEntry(){return state.holdingHistoryCache[holdingHistoryKey()];}
function holdingHistoryRow(symbol){return holdingHistoryEntry()?.data?.symbols.find(row=>row.symbol===symbol)??null;}
// ETF proxies for the major indexes. Alpaca serves no raw index values, so the
// UI labels these as proxies rather than claiming to plot the index itself.
const benchmarkCatalogue=Object.freeze([{symbol:'SPY',label:'S&P 500',color:'#8ab4f8'},{symbol:'QQQ',label:'Nasdaq 100',color:'#c58af9'},
  {symbol:'DIA',label:'Dow 30',color:'#f8c76a'},{symbol:'IWM',label:'Russell 2000',color:'#7fd1b9'}]);
const benchmarkSymbols=benchmarkCatalogue.map(b=>b.symbol);
function validHoldingHistory(value,range,symbols){
  if(!value||value.schemaVersion!==1||value.range!==range||value.canExecute!==false||!validTimestamp(value.checkedAt)||Date.parse(value.checkedAt)>Date.now()+2000
    ||value.provider?.name!=='Alpaca'||value.provider.feed!=='iex'||value.provider.currency!=='USD'||value.provider.adjustment!=='split,spin-off'
    ||!['available','partial','unavailable','empty'].includes(value.status)||!Array.isArray(value.symbols)||value.symbols.length>50)return false;
  const w=value.window,nullableStamp=x=>x===null||validTimestamp(x),finite=x=>typeof x==='number'&&Number.isFinite(x);
  if(!w||!nullableStamp(w.start)||!nullableStamp(w.end)||(w.start===null)!==(w.end===null)||(w.start!==null&&Date.parse(w.start)>Date.parse(w.end))
    ||w.timeframe!==holdingFrames[range]||w.regularSessionOnly!==INTRADAY_RANGES.includes(range)||!(w.sessionDate===null||dateText(w.sessionDate))
    ||w.baseline!=='first_observed_bar_close'||w.timestampMeaning!=='bar_start'||w.incompleteBars!=='excluded')return false;
  const validRow=(row,allowed,seen)=>{
    if(!row||!allowed.includes(row.symbol)||seen.has(row.symbol)||!['available','partial','unavailable'].includes(row.status)||!holdingHistoryReasons.has(row.reason)
      ||!Array.isArray(row.points)||row.points.length>250||!nullableStamp(row.firstObservedAt)||!nullableStamp(row.asOf)
      ||!(row.priceChange===null||finite(row.priceChange))||!(row.priceChangePercent===null||finite(row.priceChangePercent))
      ||typeof row.paginationComplete!=='boolean'||typeof row.truncated!=='boolean')return false;
    seen.add(row.symbol);let previous=-Infinity;
    for(const point of row.points){const at=Date.parse(point?.timestamp);
      if(!validTimestamp(point?.timestamp)||!finite(point.price)||point.price<=0||point.price>1e12||at<=previous||w.start===null||at<Date.parse(w.start)||at>=Date.parse(w.end)||at>Date.parse(value.checkedAt)+2000)return false;
      const bar=point.ohlc;
      if(bar!==undefined&&bar!==null&&(![bar.open,bar.high,bar.low,bar.close].every(v=>finite(v)&&v>0&&v<=1e12)||bar.close!==point.price||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close)||bar.low>bar.high||!(bar.volume===null||finite(bar.volume)&&bar.volume>=0&&bar.volume<=1e15)))return false;
      previous=at;
    }
    if(row.points.length?(row.firstObservedAt!==row.points[0].timestamp||row.asOf!==row.points.at(-1).timestamp):(row.firstObservedAt!==null||row.asOf!==null))return false;
    if(row.status==='available'&&(row.points.length<2||!row.paginationComplete||row.truncated))return false;
    if(row.status==='unavailable'&&(row.priceChange!==null||row.priceChangePercent!==null))return false;
    return true;
  };
  const seen=new Set();
  for(const row of value.symbols)if(!validRow(row,symbols,seen))return false;
  // Benchmarks are optional for older payloads, but when present they must be
  // exactly the known proxies and pass the same observation checks.
  if(value.benchmarks!==undefined){
    if(!Array.isArray(value.benchmarks)||value.benchmarks.length>benchmarkSymbols.length)return false;
    const benchSeen=new Set();
    for(const row of value.benchmarks){
      if(!validRow(row,benchmarkSymbols,benchSeen)||row.proxy!==true||!boundedText(row.name,40))return false;
    }
  }
  return true;
}
// What the holding chart draws besides price: one lot per buying day still
// held, or a single undated lot at the average when fills cannot say. Anything
// missing stays null, and whatever depends on it is simply left out.
function holdingOverlayFor(position){
  if(!position||!chartToggles().priceChange)return null;
  const number=value=>value===null||value===undefined||value===''||!Number.isFinite(Number(value))?null:Number(value);
  const opened=state.holdingOpened[position.symbol],data=opened?.data;
  const side=position.side==='short'?'short':'long',sign=side==='short'?-1:1,current=number(position.currentPrice),average=number(position.avgEntryPrice),qty=number(position.qty);
  let lots=(Array.isArray(data?.lots)?data.lots:[]).filter(lot=>lot&&validTimestamp(lot.date)&&number(lot.qty)>0&&number(lot.price)>0)
    .map(lot=>({date:lot.date,qty:number(lot.qty),price:number(lot.price)}));
  const dated=lots.length>0;
  if(!dated&&average>0)lots=[{date:null,qty:qty===null?null:Math.abs(qty),price:average}];
  const known=current>0&&lots.length>0&&lots.every(lot=>lot.qty!==null);
  // The shading measures against the worst case: the dearest lot, or the cheapest short sale.
  const entry=lots.length?(side==='short'?Math.min:Math.max)(...lots.map(lot=>lot.price)):null;
  return {side,entry,current,lots,pl:known?lots.reduce((sum,lot)=>sum+(current-lot.price)*lot.qty*sign,0):null,
    // undefined while loading, null when no lot could be determined.
    openedAt:dated?lots[0].date:opened&&(!opened.loading||data)?null:undefined,since:dated?data.since??null:null};
}
const holdingOpenedTTL=300000;
function validHoldingOpened(value,symbol){
  return Boolean(value)&&value.symbol===symbol&&value.canExecute===false&&(value.openedAt===null||validTimestamp(value.openedAt));
}
async function loadHoldingOpened(symbol){
  const position=state.broker?.positions?.find(row=>row.symbol===symbol);
  if(!position||!state.auth?.authenticated||!state.ready||state.offline)return;
  const old=state.holdingOpened[symbol];
  if(old&&old.qty===position.qty&&(old.loading||Date.now()-old.requestedAt<holdingOpenedTTL))return;
  // A changed quantity may be a different position; do not carry its date over.
  const generation=connectivityGeneration,entry={loading:true,requestedAt:Date.now(),qty:position.qty,data:old?.qty===position.qty?old.data:null};
  state.holdingOpened[symbol]=entry;
  try{
    const data=await api(`/api/holdings/${encodeURIComponent(symbol)}/opened`);
    if(validHoldingOpened(data,symbol))entry.data=data;
  }catch{/* The chart still draws; it just has no purchase date. */}
  entry.loading=false;
  if(state.holdingOpened[symbol]===entry&&generation===connectivityGeneration&&state.expandedHolding===symbol&&state.auth?.authenticated)void syncExpandedChart();
}
// Lot and current prices for the SVG fallback, pinned to the edge when a level
// is outside what was observed.
function holdingLevels(svg,holding,{width,height,pad,low,high,yAt}){
  const add=(tag,attributes,text)=>{const node=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [key,value] of Object.entries(attributes))node.setAttribute(key,String(value));if(text!==undefined)node.textContent=text;svg.append(node);};
  const sign=holding.side==='short'?-1:1,tone=move=>move<0?'#ff9478':move>0?'#4ade9b':'#9ba5b4';
  const lots=[...holding.lots].sort((a,b)=>b.qty-a.qty).slice(0,6);
  const levels=lots.map(lot=>['entry',lot.price,tone(holding.current===null?0:(holding.current-lot.price)*sign),'#262d38','#f2f4f7']);
  if(holding.current>0)levels.push(['now',holding.current,tone(holding.pl??0),tone(holding.pl??0),'#101318']);
  const tags=levels.map(([kind,value,stroke,fill,ink])=>{
    const off=value<low||value>high,y=value>high?pad:value<low?height-pad:yAt(value);
    add('line',{class:`holding-${kind}-line`,x1:0,x2:width,y1:y,y2:y,stroke,'stroke-width':2,...(kind==='entry'?{'stroke-dasharray':off?'3 9':'9 6'}:off?{'stroke-dasharray':'3 9'}:{})});
    return {kind,value,fill,ink,stroke,y};
  }).sort((a,b)=>a.y-b.y);
  const gap=Math.min(28,(height-26)/Math.max(1,tags.length-1));
  let floor=13;for(const tag of tags){tag.y=Math.max(tag.y,floor);floor=tag.y+gap;}
  let ceiling=height-13;for(let i=tags.length-1;i>=0;i--){tags[i].y=Math.min(tags[i].y,ceiling);ceiling=tags[i].y-gap;}
  for(const tag of tags){
    add('rect',{x:width+2,y:tag.y-12,width:104,height:24,rx:5,fill:tag.fill,stroke:tag.stroke});
    add('text',{class:`holding-tag holding-tag-${tag.kind}`,x:width+54,y:tag.y+7,fill:tag.ink,'font-size':19,'font-weight':700,'text-anchor':'middle'},`$${tag.value.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}`);
  }
}
function makeHoldingChart(row,large=false,holding=null){
  if(!row||row.status==='unavailable'||row.points.length<2)return element('span','holding-chart-unavailable','—');
  const axis=large&&holding&&(holding.entry!==null||holding.current!==null)?108:0;
  const width=(large?640:140)-axis,height=large?220:48,pad=large?10:3,points=row.points;
  const low=Math.min(...points.map(p=>p.price)),high=Math.max(...points.map(p=>p.price)),span=high-low;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox',`0 0 ${width+axis} ${height}`);
  svg.setAttribute('class',`${large?'holding-chart-large':'holding-sparkline'} ${changeClass(row.priceChangePercent)}`);svg.setAttribute('role','img');
  svg.setAttribute('aria-label',`${row.symbol} ${state.holdingRange} observed stock-price history${row.status==='partial'?' · Partial coverage':''}`);
  // Same rule as the account chart: even index spacing and one line per
  // session, so overnight gaps are breaks rather than long straight segments.
  const last=points.length-1,xAt=index=>pad+(last?index/last:0.5)*(width-pad-(large?0:pad));
  const yAt=price=>span?height-pad-(price-low)/span*(height-pad*2):height/2;
  for(const segment of sessionSegments(points,intradayFrame(holdingHistoryEntry()?.data?.window?.timeframe))){
    if(segment.length<2)continue;
    const line=document.createElementNS('http://www.w3.org/2000/svg','polyline');
    line.setAttribute('points',segment.map(s=>`${xAt(s.index).toFixed(2)},${yAt(s.point.price).toFixed(2)}`).join(' '));
    line.setAttribute('fill','none');line.setAttribute('stroke','currentColor');line.setAttribute('stroke-width',large?'2':'1.8');line.setAttribute('vector-effect','non-scaling-stroke');svg.append(line);
  }
  if(axis)holdingLevels(svg,holding,{width,height,pad,low,high,yAt});
  return svg;
}
function chooseHoldingRange(range){if(!holdingRanges.includes(range))return;state.holdingRange=range;repaintHistoryViews();void loadHoldingHistory();void loadPortfolioHistory();}
const chartStyles=Object.freeze(['candles','line','area']);
function chooseChartStyle(style){if(!chartStyles.includes(style)||style===state.chartStyle)return;state.chartStyle=style;repaintHistoryViews();void syncExpandedChart();}
// Every screen that draws history, repainted together. Each loader used to
// name its own subset, and whichever screen it forgot kept stale controls.
function repaintHistoryViews(){renderHoldings();renderToday();renderPosition();}
// Built as nodes, never as markup: this desk renders untrusted report text and
// a single innerHTML path is one mistake away from executing it.
const styleIcons=Object.freeze({
  candles:[['path',{d:'M7 4v4M7 16v4M17 3v5M17 15v6'}],['rect',{x:4.5,y:8,width:5,height:8,rx:1}],['rect',{x:14.5,y:8,width:5,height:7,rx:1}]],
  line:[['path',{d:'M3 17l5-6 4 3 8-9'}]],
  area:[['path',{d:'M3 18l5-6 4 3 9-9v12z',fill:'currentColor','fill-opacity':'0.25'}]]});
function iconSvg(shapes){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  for(const [key,value] of Object.entries({viewBox:'0 0 24 24',width:'15',height:'15',fill:'none',stroke:'currentColor',
    'stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))svg.setAttribute(key,value);
  for(const [tag,attributes] of shapes){
    const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [key,value] of Object.entries(attributes))node.setAttribute(key,String(value));
    svg.append(node);
  }
  return svg;
}
/** Range and chart-style pickers. `candlesReal` is false where the series has
 *  no high/low to draw, so the control says so instead of inventing a body. */
function chartControls({onRange=chooseHoldingRange,candlesReal=true}={}){
  const row=element('div','chart-controls');
  const ranges=element('div','chart-range-group');ranges.setAttribute('role','group');ranges.setAttribute('aria-label','Chart range');
  for(const range of holdingRanges){
    const button=element('button','',range);button.type='button';
    button.setAttribute('aria-pressed',String(range===state.holdingRange));
    button.disabled=Boolean(state.offline||!state.ready);
    button.addEventListener('click',()=>onRange(range));ranges.append(button);
  }
  const styles=element('div','chart-style-group');styles.setAttribute('role','group');styles.setAttribute('aria-label','Chart style');
  const offered=candlesReal?chartStyles:chartStyles.filter(style=>style!=='candles');
  const active=offered.includes(state.chartStyle)?state.chartStyle:'line';
  for(const style of offered){
    const button=element('button','');button.type='button';
    button.setAttribute('aria-pressed',String(style===active));
    button.setAttribute('aria-label',style==='candles'?'Candlesticks':style==='line'?'Line':'Area');
    button.append(iconSvg(styleIcons[style]));
    button.addEventListener('click',()=>chooseChartStyle(style));styles.append(button);
  }
  row.append(ranges,styles);return row;
}
for(const range of holdingRanges)$('history-range-'+range).addEventListener('click',()=>chooseHoldingRange(range));
function renderHoldingHistoryStatus(){
  const entry=holdingHistoryEntry(),data=entry?.data;
  for(const range of holdingRanges){$('history-range-'+range).setAttribute('aria-pressed',String(range===state.holdingRange));$('history-range-'+range).disabled=Boolean(state.offline||!state.ready);}
  $('holding-history-status').textContent=!state.auth?.authenticated?'':state.offline?'Offline · Saved price history may be stale.':entry?.loading?'Loading price history…':entry?.error?'Price history unavailable. Saved charts may be stale; other holding values remain separate.':data?`${state.holdingRange} stock-price movement · IEX · Split-adjusted bar closes${data.status==='partial'?' · Partial coverage':data.status==='unavailable'?' · Unavailable':data.status==='empty'?' · No holdings':''} · Checked ${readableTime(data.checkedAt)}${Date.now()-entry.requestedAt>holdingHistoryTTL?' · May be stale':''}`:'Price history not yet checked.';
}
async function loadHoldingHistory(){
  if(!['today','holdings','position'].includes(state.activeTab)||document.visibilityState!=='visible'||!holdingsCurrent())return;
  const range=state.holdingRange,symbols=heldSymbols(),symbolKey=symbols.join(','),key=holdingHistoryKey(range),old=state.holdingHistoryCache[key];
  // Bound private memory to this account's current held set and seven ranges.
  for(const cached of Object.keys(state.holdingHistoryCache))if(cached.slice(cached.indexOf('|')+1)!==symbolKey)delete state.holdingHistoryCache[cached];
  if(!symbols.length||old?.loading||old&&Date.now()-old.requestedAt<holdingHistoryTTL)return;
  const generation=connectivityGeneration,entry={loading:true,requestedAt:Date.now(),data:old?.data??null,error:false};state.holdingHistoryCache[key]=entry;renderHoldingHistoryStatus();
  try{
    const data=await api('/api/holdings/history?range='+range);
    if(generation!==connectivityGeneration||state.holdingHistoryCache[key]!==entry||!state.auth?.authenticated||state.offline||heldSymbols().join(',')!==symbolKey)return;
    if(!validHoldingHistory(data,range,symbols))throw new Error('Unverified history');
    entry.data=data;
  }catch{
    if(generation===connectivityGeneration&&state.holdingHistoryCache[key]===entry&&state.auth?.authenticated&&!state.offline)entry.error=true;
  }finally{
    entry.loading=false;
    if(state.holdingHistoryCache[key]===entry&&(generation!==connectivityGeneration||heldSymbols().join(',')!==symbolKey))delete state.holdingHistoryCache[key];
    if(state.auth?.authenticated&&generation===connectivityGeneration&&key===holdingHistoryKey())repaintHistoryViews();
  }
}
function spyOverlay(){
  const row=holdingHistoryEntry()?.data?.benchmarks?.find(r=>r.symbol==='SPY');
  return row&&row.status!=='unavailable'&&row.points.length>=2?[{symbol:'SPY',label:benchmarkCatalogue[0].label,color:'#f8c76a',points:row.points}]:[];
}
// Older bars for the holding chart, kept for the session per symbol and bar size.
const olderBarLimit=5000;
function mergeBars(older,newer){
  const byTime=new Map([...older,...newer].map(point=>[point.timestamp,point]));
  return [...byTime.values()].sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
}
function olderHistory(symbol,range,row){
  const key=`${symbol}|${holdingFrames[range]}`,spy=holdingHistoryEntry()?.data?.benchmarks?.find(r=>r.symbol==='SPY')?.points??[];
  let cache=state.olderBars[key];
  // A window that no longer touches what is held would leave a hole: start over.
  if(!cache||Date.parse(row.points[0].timestamp)>Date.parse(cache.points.at(-1).timestamp))cache=state.olderBars[key]={points:[],spy:[],before:null,done:false,pending:null};
  cache.points=mergeBars(cache.points,row.points);cache.spy=mergeBars(cache.spy,spy);
  const snapshot=()=>({points:cache.points,spy:cache.spy,done:cache.done});
  const fetchPage=async()=>{
    const before=cache.before??cache.points[0].timestamp,generation=connectivityGeneration;
    const data=await api(`/api/holdings/${encodeURIComponent(symbol)}/bars?range=${range}&before=${encodeURIComponent(before)}`);
    if(generation!==connectivityGeneration||!state.auth?.authenticated||data?.symbol!==symbol||data.canExecute!==false||!Array.isArray(data.points)||!Array.isArray(data.benchmark))throw new Error('unverified');
    const usable=rows=>rows.filter(point=>validTimestamp(point?.timestamp)&&typeof point.price==='number'&&point.price>0&&Date.parse(point.timestamp)<Date.parse(before));
    cache.points=mergeBars(usable(data.points),cache.points);cache.spy=mergeBars(usable(data.benchmark),cache.spy);
    const next=validTimestamp(data.before)&&Date.parse(data.before)<Date.parse(before)?data.before:null;
    cache.before=next??before;cache.done=data.done===true||next===null||cache.points.length>=olderBarLimit;
  };
  const load=async()=>{
    cache.pending??=fetchPage().finally(()=>{cache.pending=null;});
    await cache.pending;return snapshot();
  };
  return {...snapshot(),load};
}
function disposeExpandedChart({resetHost=false}={}){
  expandedChartGeneration++;
  const mounted=expandedChartMount;expandedChartMount=null;
  if(mounted?.controller){state.chartView={key:mounted.viewKey,view:mounted.controller.view?.()??null};mounted.controller.dispose();}
  if(resetHost){expandedChartHostNode=null;expandedChartHostKey='';state.chartView=null;}
}
async function syncExpandedChart(){
  const symbol=state.expandedHolding,view=state.holdingViews[symbol],row=holdingHistoryRow(symbol),host=view?.chartHost;
  if(!state.auth?.authenticated||state.activeTab!=='position'||document.visibilityState!=='visible'||state.offline||!host?.isConnected||view.body.hidden||!row||row.status==='unavailable'||row.points.length<2){disposeExpandedChart();return;}
  // Changing the overlay selection must remount, so it is part of the identity.
  const overlays=chartToggles().spy?spyOverlay():[];
  const overlayKey=`${overlays.map(b=>b.symbol).join(',')}|${chartToggles().priceChange}|${chartToggles().volume}`;
  const position=()=>state.broker?.positions?.find(p=>p.symbol===symbol);
  // Price marks and the purchase date move without new bars, so they are pushed
  // into the mounted chart instead of rebuilding it and losing zoom and pan.
  if(expandedChartMount?.host===host&&expandedChartMount.row===row&&expandedChartMount.overlayKey===overlayKey){expandedChartMount.controller?.update?.(holdingOverlayFor(position()));return;}
  disposeExpandedChart();const generation=expandedChartGeneration,range=state.holdingRange,mounted={host,row,overlayKey,controller:null,viewKey:`${symbol}|${state.holdingRange}`};expandedChartMount=mounted;
  const isCurrent=()=>expandedChartMount===mounted&&generation===expandedChartGeneration&&state.auth?.authenticated&&state.expandedHolding===symbol&&state.activeTab==='position'&&document.visibilityState==='visible'&&!state.offline&&state.holdingRange===range&&host.isConnected&&!view.body.hidden;
  try{
    const module=await import('./expanded-chart.js');if(!isCurrent())return;
    const extremeKey=`${symbol}|${range}`,history=olderHistory(symbol,range,row);
    const controller=await module.mountExpandedChart(host,{row,range,type:state.chartStyle==='candles'?'candles':'line',benchmarks:overlays.map(o=>({...o,points:history.spy})),history,view:state.chartView?.key===mounted.viewKey?state.chartView.view:null,onTypeChange:type=>{if(isCurrent())state.chartStyle=type==='candles'?'candles':'line';},isCurrent,
      showVolume:chartToggles().volume,holding:holdingOverlayFor(position()),selected:state.holdingExtreme?.key===extremeKey?state.holdingExtreme.kind:null,onSelect:kind=>{state.holdingExtreme=kind?{key:extremeKey,kind}:null;}});
    if(!isCurrent()){controller?.dispose();return;}mounted.controller=controller;controller?.update?.(holdingOverlayFor(position()));
  }catch{
    if(isCurrent()){host.replaceChildren(makeHoldingChart(row,true,holdingOverlayFor(position())),element('p','tiny-note','Interactive chart unavailable. The observed price line remains visible.'));}
  }
}
// The chart host persists across repaints of the same symbol and range. It
// used to be a fresh element every render, so syncExpandedChart saw a new host
// and tore the chart down and rebuilt it -- including on the routine 30-second
// refresh, which discarded the owner's zoom and pan twice a minute while they
// were reading a position.
let expandedChartHostNode=null,expandedChartHostKey='';
function expandedChartHost(symbol,row,holding=null){
  const key=`${symbol}|${state.holdingRange}`;
  if(expandedChartHostKey!==key||!expandedChartHostNode){
    expandedChartHostKey=key;
    expandedChartHostNode=element('div','expanded-chart-host');
    expandedChartHostNode.append(makeHoldingChart(row,true,holding));
  }
  return expandedChartHostNode;
}
function renderExpandedHoldingChart(body,position){
  const section=element('section','holding-chart-section'),controls=element('div','holding-range-controls');controls.setAttribute('aria-label','Portfolio and stock history range');
  for(const range of holdingRanges){const button=element('button','',range);button.type='button';button.setAttribute('aria-pressed',String(range===state.holdingRange));button.disabled=Boolean(state.offline||!state.ready);button.addEventListener('click',()=>chooseHoldingRange(range));controls.append(button);}
  const row=holdingHistoryRow(position.symbol),entry=holdingHistoryEntry(),host=expandedChartHost(position.symbol,row,holdingOverlayFor(position));
  if(state.holdingViews[position.symbol])state.holdingViews[position.symbol].chartHost=host;
  section.append(controls,host);
  const toggles=element('div','holding-chart-toggles');toggles.setAttribute('role','group');toggles.setAttribute('aria-label','Chart layers');
  for(const [name,label] of [['priceChange','Price change'],['spy','SPY'],['volume','Volume']]){
    const button=element('button','',label);button.type='button';button.dataset.chartToggle=name;
    button.setAttribute('aria-pressed',String(chartToggles()[name]));
    button.addEventListener('click',()=>flipChartToggle(name));toggles.append(button);
  }
  section.append(toggles);
  section.append(element('p',`holding-period-detail ${changeClass(row?.priceChangePercent)}`,`${state.holdingRange} price ${row?.priceChangePercent==null?'—':percent(row.priceChangePercent)}${row?.status==='partial'?' · Partial coverage':''}`));
  section.append(element('p','tiny-note',row?.asOf?`Observed ${readableTime(row.firstObservedAt)} → ${readableTime(row.asOf)} (bar start times). ${holdingFrames[state.holdingRange]} bars · Complete bars only. ${entry?.data?.window.regularSessionOnly?'Regular-session bars. ':''}IEX split/spin-off-adjusted closes; gaps may exist. Movement is first-to-last observed price, not your profit.${entry?.error||state.offline||Date.now()-(entry?.requestedAt??0)>holdingHistoryTTL?' Saved history may be stale.':''}`:'Price history is unavailable for this range. No performance value is inferred.'));
  body.append(section);
  if(state.expandedHolding===position.symbol)void Promise.resolve().then(()=>{if(chartToggles().priceChange)void loadHoldingOpened(position.symbol);return syncExpandedChart();});
}
const portfolioHistoryTTL=60000;
const portfolioFrames=PORTFOLIO_FRAMES;
function clearPortfolioHistory(){state.portfolioHistoryEpoch++;state.portfolioHistoryCache={};}
function portfolioHistoryKey(range=state.holdingRange){return `${state.portfolioHistoryEpoch}|${range}`;}
function portfolioHistoryEntry(){return state.portfolioHistoryCache[portfolioHistoryKey()];}
function accountHistoryCurrent(){
  const age=Date.now()-Date.parse(state.broker?.checkedAt);
  return Boolean(state.ready&&state.auth?.authenticated&&!state.offline&&!state.brokerError&&state.broker?.configured&&age>=-2000&&age<=180000);
}
function validPortfolioHistory(value,range){
  const nullableStamp=v=>v===null||validTimestamp(v),amount=v=>v===null||aggregateAmount(v),finite=v=>typeof v==='number'&&Number.isFinite(v);
  if(!value||value.schemaVersion!==1||value.range!==range||value.canExecute!==false||!validTimestamp(value.checkedAt)||Date.parse(value.checkedAt)>Date.now()+2000
    ||value.provider?.name!=='Alpaca'||value.provider.currency!=='USD'||!['available','partial','unavailable'].includes(value.status)
    ||!(value.reason===null||typeof value.reason==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(value.reason))||!boundedText(value.note,2000))return false;
  const w=value.window,o=value.observed,p=value.performance,c=value.coverage;
  const baselineLookback=!INTRADAY_RANGES.includes(range)&&o?.baselineSource==='available_history'?BASELINE_DAILY_LOOKBACK_MS:BASELINE_MINUTE_TOLERANCE_MS;
  if(!w||!validTimestamp(w.start)||!validTimestamp(w.end)||Date.parse(w.start)>=Date.parse(w.end)||Date.parse(w.end)>Date.parse(value.checkedAt)+2000
    ||w.timeZone!=='America/New_York'||!boundedText(w.label,100)||!o||!nullableStamp(o.start)||!nullableStamp(o.end)
    ||o.timeframe!==portfolioFrames[range]||!['minute_history','session_open','available_history',null].includes(o.baselineSource)||!['account_snapshot','regular_close'].includes(o.endSource)||!validDisplaySession(value.displaySession)
    ||(o.endSource==='regular_close'&&(value.displaySession?.basis!=='regular_close'||value.displaySession.asOf!==w.end||o.end!==w.end))
    ||(o.start===null)!==(o.baselineSource===null)||(o.start!==null&&(o.end===null||Date.parse(o.start)>Date.parse(o.end)||Date.parse(o.start)<Date.parse(w.start)-baselineLookback))
    ||(o.end!==null&&Date.parse(o.end)>Date.parse(value.checkedAt)+2000)||!p
    ||!['startEquity','endEquity','equityChange','netExternalFlow','pnl'].every(k=>amount(p[k]))
    ||['startEquity','endEquity'].some(k=>p[k]!==null&&Number(p[k])<0)
    ||!(p.returnPercent===null||finite(p.returnPercent))||p.method!=='equity_change_less_verified_external_flows'
    ||!['simple_no_external_flows','unavailable'].includes(p.returnMethod)||typeof p.flowsVerified!=='boolean'
    ||!Number.isInteger(p.externalFlowCount)||p.externalFlowCount<0||p.externalFlowCount>400
    ||(p.returnPercent===null)!==(p.returnMethod==='unavailable')
    ||(!p.flowsVerified&&(p.pnl!==null||p.returnPercent!==null))
    ||(p.returnPercent!==null&&(!p.flowsVerified||p.externalFlowCount!==0||p.netExternalFlow===null||Number(p.netExternalFlow)!==0||p.startEquity===null||Number(p.startEquity)<=0||p.pnl===null))
    ||!c||!['complete','partial','unavailable'].includes(c.history)||!['complete','partial','unavailable'].includes(c.transfers)||!['minute','session_open','partial','missing'].includes(c.baseline)
    ||!Array.isArray(value.points)||value.points.length>300)return false;
  let previous=-Infinity;
  for(const [index,point] of value.points.entries()){
    const at=Date.parse(point?.timestamp);
    if(!validTimestamp(point?.timestamp)||!finite(point.equity)||point.equity<0||point.equity>1e15||!['history','account_snapshot'].includes(point.source)
      ||at<=previous||at>Date.parse(value.checkedAt)+2000||at<Date.parse(w.start)-baselineLookback||(o.start!==null&&at<Date.parse(o.start))
      ||(point.source==='account_snapshot'&&(index!==value.points.length-1||o.endSource==='regular_close'))||at>Date.parse(w.end)+2000)return false;
    previous=at;
  }
  if(value.points.length&&o.end!==null&&value.points.at(-1).timestamp!==o.end)return false;
  if(o.start===null&&(p.startEquity!==null||p.pnl!==null||p.returnPercent!==null))return false;
  return true;
}
// Charts compress closed time away: points only exist inside regular sessions,
// so spacing them evenly by index removes overnight, weekend and holiday dead
// space entirely. Sessions are split on the New York calendar date and drawn as
// separate polylines, so no line is ever painted across a market closure.
const sessionDateFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
function sessionDateOf(timestamp){return sessionDateFormatter.format(new Date(timestamp));}
function sessionSegments(points,intraday){
  if(!intraday)return [points.map((point,index)=>({point,index}))];
  const segments=[];let date=null;
  for(let index=0;index<points.length;index++){
    const day=sessionDateOf(points[index].timestamp);
    if(day!==date){segments.push([]);date=day;}
    segments.at(-1).push({point:points[index],index});
  }
  return segments.filter(segment=>segment.length);
}
// Derived from the contract: a frame is intraday when some intraday range
// resolves to it, so adding a range cannot leave this list behind.
const intradayFrames=new Set(INTRADAY_RANGES.flatMap(range=>[PORTFOLIO_FRAMES[range],HOLDING_FRAMES[range]]));
function intradayFrame(timeframe){return intradayFrames.has(timeframe);}
function portfolioDate(value){return new Date(value).toLocaleString(undefined,{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit',timeZone:'America/New_York',timeZoneName:'short'});}
// Period return minus the chosen index proxy's return over its own observed
// window, in percentage points. Returns null whenever either side is unverified
// rather than implying a comparison the data cannot support.
function benchmarkComparison(data){
 const choice=benchmarkCatalogue.find(b=>b.symbol===state.compareIndex)??benchmarkCatalogue[0];
 const row=holdingHistoryEntry()?.data?.benchmarks?.find(r=>r.symbol===choice.symbol)??null;
 const mine=data?.performance?.returnPercent;
 const theirs=row&&row.status!=='unavailable'?row.priceChangePercent:null;
 const usable=typeof mine==='number'&&Number.isFinite(mine)&&typeof theirs==='number'&&Number.isFinite(theirs);
 return {choice,row,theirs,excess:usable?mine-theirs:null,
  reason:typeof mine!=='number'||!Number.isFinite(mine)?'RETURN_UNAVAILABLE':theirs===null?'BENCHMARK_UNAVAILABLE':null};
}
function compareIndexRow(onChange){
 const row=element('div','compare-index-controls');row.setAttribute('role','group');row.setAttribute('aria-label','Compare period return against');
 row.append(element('span','compare-index-caption','Compare to'));
 for(const b of benchmarkCatalogue){
  const on=state.compareIndex===b.symbol;
  const button=element('button',`compare-index-option benchmark-${b.symbol}${on?' compare-index-on':''}`,b.symbol);button.type='button';
  button.setAttribute('aria-pressed',String(on));button.setAttribute('title',b.label);
  button.addEventListener('click',()=>{if(state.compareIndex===b.symbol)return;state.compareIndex=b.symbol;onChange();});
  row.append(button);
 }
 return row;
}
// Percentage-point gap between an observed price move and the chosen index
// proxy over the same window. Null whenever either side is missing.
function pointsText(excess){return excess===null?'—':`${excess>=0?'+':'\u2212'}${Math.abs(excess).toFixed(2)} pts`;}
function chosenBenchmark(){
 const choice=benchmarkCatalogue.find(b=>b.symbol===state.compareIndex)??benchmarkCatalogue[0];
 const row=holdingHistoryEntry()?.data?.benchmarks?.find(r=>r.symbol===choice.symbol)??null;
 const value=row&&row.status!=='unavailable'?row.priceChangePercent:null;
 return {choice,percent:typeof value==='number'&&Number.isFinite(value)?value:null};
}
function holdingVsIndex(row){
 const {choice,percent:theirs}=chosenBenchmark(),mine=row?.priceChangePercent;
 const usable=typeof mine==='number'&&Number.isFinite(mine)&&theirs!==null;
 return {choice,theirs,excess:usable?mine-theirs:null};
}
function portfolioMetric(list,label,text,amount){
  const cell=element('div');cell.append(element('dt','',label),element('dd',changeClass(amount),text));list.append(cell);
}
// Enabled benchmark rows that actually carry enough observations to draw.
function activeBenchmarks(){
  const rows=holdingHistoryEntry()?.data?.benchmarks;
  if(!Array.isArray(rows))return [];
  return benchmarkCatalogue.filter(b=>state.benchmarksOn[b.symbol])
    .map(b=>({...b,row:rows.find(r=>r.symbol===b.symbol)}))
    .filter(b=>b.row&&b.row.status!=='unavailable'&&b.row.points.length>=2);
}
// Percent change from a series' own first observation in the window.
const percentSeries=(values,base)=>values.map(v=>(v/base-1)*100);
// Benchmark bars and account observations use different frames, so overlays are
// positioned by timestamp against the account's own compressed index axis.
function timeToIndex(times,at){
  if(at<=times[0])return 0;
  if(at>=times[times.length-1])return times.length-1;
  let low=0,high=times.length-1;
  while(high-low>1){const mid=(low+high)>>1;if(times[mid]<=at)low=mid;else high=mid;}
  const span=times[high]-times[low];
  return span>0?low+(at-times[low])/span:low;
}
function benchmarkToggleRow(onChange){
  const row=element('div','benchmark-toggles');row.setAttribute('role','group');row.setAttribute('aria-label','Index proxy overlays');
  for(const b of benchmarkCatalogue){
    const on=Boolean(state.benchmarksOn[b.symbol]);
    const button=element('button',`benchmark-toggle benchmark-${b.symbol}${on?' benchmark-toggle-on':''}`,b.label);button.type='button';
    button.setAttribute('aria-pressed',String(on));
    button.addEventListener('click',()=>{state.benchmarksOn={...state.benchmarksOn,[b.symbol]:!state.benchmarksOn[b.symbol]};onChange();});
    row.append(button);
  }
  return row;
}
function makePortfolioChart(data,entry){
  const container=element('div','portfolio-chart-area'),points=data.points;
  if(points.length<2){container.append(element('p','tiny-note',points.length?'Only one account observation is available. A performance line cannot be drawn.':'No account history is available for this period.'));return container;}
  const width=800,height=230,pad=16;
  // With an overlay on, every series is rebased to percent change from its own
  // first observation; that is the only basis on which they are comparable.
  // External cash flows make an equity percentage meaningless as a return, and
  // the server already refuses to publish one. Never plot the raw percent as a
  // comparison in that case: stay in dollars and say why.
  const selected=activeBenchmarks(),returnUsable=typeof data.performance?.returnPercent==='number'&&Number.isFinite(data.performance.returnPercent);
  const overlays=returnUsable?selected:[],comparing=overlays.length>0;
  const times=points.map(p=>Date.parse(p.timestamp));
  const equityPercent=percentSeries(points.map(p=>p.equity),points[0].equity);
  const overlaySeries=overlays.map(b=>{
    const inWindow=b.row.points.filter(point=>{const at=Date.parse(point.timestamp);return at>=times[0]&&at<=times[times.length-1];});
    const used=inWindow.length>=2?inWindow:b.row.points;
    return {...b,values:percentSeries(used.map(point=>point.price),used[0].price),at:used.map(point=>Date.parse(point.timestamp))};
  });
  const plotted=comparing?equityPercent:points.map(p=>p.equity);
  const all=comparing?[...plotted,...overlaySeries.flatMap(b=>b.values)]:plotted;
  const low=Math.min(...all),high=Math.max(...all),span=high-low;
  // Even index spacing: closed hours occupy no width at all.
  const last=points.length-1,xAt=index=>pad+(last?index/last:0.5)*(width-pad*2);
  const yValue=value=>span?height-pad-(value-low)/span*(height-pad*2):height/2;
  const y=point=>yValue(comparing?equityPercent[points.indexOf(point)]:point.equity);
  const yAtIndex=index=>yValue(plotted[index]);
  const intraday=intradayFrame(data.observed?.timeframe),segments=sessionSegments(points,intraday);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox',`0 0 ${width} ${height}`);svg.setAttribute('preserveAspectRatio','none');svg.setAttribute('class',`portfolio-chart ${changeClass(data.performance.equityChange===null?null:Number(data.performance.equityChange))}`);svg.setAttribute('role','img');svg.setAttribute('aria-label',`${data.range} observed account equity history`);
  const base=document.createElementNS('http://www.w3.org/2000/svg','line');for(const[k,v]of Object.entries({x1:pad,x2:width-pad,y1:y(points[0]),y2:y(points[0]),class:'portfolio-baseline'}))base.setAttribute(k,v);svg.append(base);
  // Area was selectable but never drawn: the control set the state and the
  // chart ignored it. One filled polygon per session, under that session's own
  // line, so a closure stays a break here too.
  if(state.chartStyle==='area')for(const segment of segments){
    if(segment.length<2)continue;
    const floor=height-pad;
    const area=document.createElementNS('http://www.w3.org/2000/svg','polygon');
    area.setAttribute('points',[`${xAt(segment[0].index).toFixed(2)},${floor}`,
      ...segment.map(s=>`${xAt(s.index).toFixed(2)},${yAtIndex(s.index).toFixed(2)}`),
      `${xAt(segment.at(-1).index).toFixed(2)},${floor}`].join(' '));
    area.setAttribute('fill','currentColor');area.setAttribute('fill-opacity','0.16');
    area.setAttribute('class','portfolio-area');svg.append(area);
  }
  // One polyline per session, so a closure is a visible break rather than a
  // straight line drawn through hours the market was shut.
  for(const segment of segments){
    if(segment.length===1){
      const dot=document.createElementNS('http://www.w3.org/2000/svg','circle');
      dot.setAttribute('cx',xAt(segment[0].index).toFixed(2));dot.setAttribute('cy',yAtIndex(segment[0].index).toFixed(2));dot.setAttribute('r','1.5');dot.setAttribute('fill','currentColor');svg.append(dot);continue;
    }
    const line=document.createElementNS('http://www.w3.org/2000/svg','polyline');
    line.setAttribute('points',segment.map(s=>`${xAt(s.index).toFixed(2)},${yAtIndex(s.index).toFixed(2)}`).join(' '));
    line.setAttribute('fill','none');line.setAttribute('stroke','currentColor');line.setAttribute('stroke-width','2');line.setAttribute('vector-effect','non-scaling-stroke');svg.append(line);
  }
  // Thin overlays sit behind the account line's weight, mapped onto the same
  // compressed axis by timestamp and broken at the same session boundaries.
  for(const b of overlaySeries){
    let run=[];
    const flush=()=>{
      if(run.length>1){
        const line=document.createElementNS('http://www.w3.org/2000/svg','polyline');
        line.setAttribute('points',run.join(' '));line.setAttribute('fill','none');line.setAttribute('stroke',b.color);
        line.setAttribute('stroke-width','1');line.setAttribute('vector-effect','non-scaling-stroke');line.setAttribute('class','portfolio-benchmark-line');svg.append(line);
      }
      run=[];
    };
    let day=null;
    for(let i=0;i<b.values.length;i++){
      const date=intraday?sessionDateOf(b.at[i]):null;
      if(intraday&&date!==day){flush();day=date;}
      run.push(`${xAt(timeToIndex(times,b.at[i])).toFixed(2)},${yValue(b.values[i]).toFixed(2)}`);
    }
    flush();
  }
  for(let i=1;i<segments.length;i++){
    const divider=document.createElementNS('http://www.w3.org/2000/svg','line'),at=(xAt(segments[i-1].at(-1).index)+xAt(segments[i][0].index))/2;
    for(const[k,v]of Object.entries({x1:at.toFixed(2),x2:at.toFixed(2),y1:pad,y2:height-pad,class:'portfolio-session-break'}))divider.setAttribute(k,v);
    svg.append(divider);
  }
  const cursor=document.createElementNS('http://www.w3.org/2000/svg','line');cursor.setAttribute('class','portfolio-cursor');cursor.setAttribute('y1',pad);cursor.setAttribute('y2',height-pad);svg.append(cursor);
  const dot=document.createElementNS('http://www.w3.org/2000/svg','circle');dot.setAttribute('r','4');dot.setAttribute('class','portfolio-point');svg.append(dot);
  const readout=element('p','portfolio-point-readout'),slider=element('input','portfolio-point-slider');slider.type='range';slider.min='0';slider.max=String(points.length-1);slider.step='1';slider.setAttribute('aria-label','Inspect account history');
  const update=index=>{
    if(!state.auth?.authenticated||portfolioHistoryEntry()!==entry)return;
    const i=Math.max(0,Math.min(points.length-1,Number.isInteger(index)?index:points.length-1)),point=points[i];entry.inspectedIndex=i;slider.value=String(i);
    const label=`${portfolioDate(point.timestamp)} · ${usdTotal(String(point.equity))}${comparing?` · ${percent(equityPercent[i])}`:''}${point.source==='account_snapshot'?' · Current account observation':''}`;
    readout.textContent=label;slider.setAttribute('aria-valuetext',label);cursor.setAttribute('x1',xAt(i));cursor.setAttribute('x2',xAt(i));dot.setAttribute('cx',xAt(i));dot.setAttribute('cy',yAtIndex(i));
  };
  const inspect=event=>{
    if(!Number.isFinite(event.clientX)||!svg.getBoundingClientRect)return;
    const rect=svg.getBoundingClientRect();if(!(rect.width>0))return;
    const fraction=Math.max(0,Math.min(1,((event.clientX-rect.left)/rect.width*width-pad)/(width-pad*2)));
    update(Math.round(fraction*last));
  };
  svg.addEventListener('pointermove',inspect);svg.addEventListener('pointerdown',inspect);slider.addEventListener('input',()=>update(Number(slider.value)));
  const axis=element('div','portfolio-chart-axis');axis.append(element('span','',portfolioDate(points[0].timestamp)),element('span','',portfolioDate(points.at(-1).timestamp)));
  const caption=element('p','portfolio-chart-caption',comparing?'Percent change from the start of this period · Account vs index proxies':'Account value · USD');
  container.append(caption,readout,svg,axis,slider,benchmarkToggleRow(repaintHistoryViews));
  if(comparing){
    const legend=element('div','benchmark-legend');
    legend.append(element('span','benchmark-key benchmark-key-account','Account'));
    for(const b of overlaySeries)legend.append(element('span',`benchmark-key benchmark-${b.symbol}`,`${b.label} (${b.symbol})`));
    container.append(legend,element('p','tiny-note','Index overlays are the tradeable ETF proxies SPY, QQQ, DIA and IWM, not the indexes themselves; they track closely but not exactly. Account percent is the verified period return.'));
  }
  if(!returnUsable&&benchmarkCatalogue.some(b=>state.benchmarksOn[b.symbol])){
    container.append(element('p','tiny-note','Index comparison is unavailable for this period because a verified percentage return is not available; external cash flows or incomplete transfer coverage would distort it.'));
  }else{
    const missing=benchmarkCatalogue.filter(b=>state.benchmarksOn[b.symbol]&&!overlaySeries.some(o=>o.symbol===b.symbol));
    if(missing.length)container.append(element('p','tiny-note',`No comparable observations for ${missing.map(b=>b.symbol).join(', ')} in this period.`));
  }
  container.append(element('p','portfolio-chart-help','Touch or move over the chart, or use the slider to inspect an observation.'));
  update(entry.inspectedIndex??points.length-1);return container;
}
function renderPortfolioPerformance(){
  const target=$('portfolio-performance');target.replaceChildren();if(!state.auth?.authenticated)return;
  const entry=portfolioHistoryEntry(),data=entry?.data;
  const title=element('div','portfolio-heading');title.append(element('h2','','Portfolio performance'),element('span','portfolio-period-label',data?.window.label??state.holdingRange));target.append(title);
  const stats=element('dl','portfolio-period-metrics'),p=data?.performance;
  portfolioMetric(stats,'Period P&L',usdTotal(p?.pnl),p?.pnl==null?null:Number(p.pnl));portfolioMetric(stats,'Period return',percent(p?.returnPercent),p?.returnPercent);
  const comparison=data?benchmarkComparison(data):null;
  if(comparison){
    portfolioMetric(stats,`vs ${comparison.choice.label}`,comparison.excess===null?'Unavailable':pointsText(comparison.excess),comparison.excess);
  }
  target.append(stats);
  if(data){
    target.append(compareIndexRow(repaintHistoryViews));
    const note=comparison.excess!==null
      ?`Your period return ${percent(p?.returnPercent)} against ${comparison.choice.symbol} ${percent(comparison.theirs)} over its own observed window. ${comparison.choice.symbol} is a tradeable ETF proxy for the ${comparison.choice.label}, not the index itself.`
      :comparison.reason==='RETURN_UNAVAILABLE'
        ?'A comparison needs a verified percentage return, which is unavailable for this period.'
        :`No comparable ${comparison.choice.symbol} observations for this period.`;
    target.append(element('p','tiny-note compare-index-note',note));
  }
  const status=element('p','tiny-note portfolio-performance-status');status.setAttribute('role','status');
  const stale=Boolean(state.offline||!accountHistoryCurrent()||entry?.error||entry&&Date.now()-entry.requestedAt>portfolioHistoryTTL||data&&Date.now()-Date.parse(data.checkedAt)>180000);
  status.textContent=state.offline?'Offline · Saved account performance may be stale.':entry?.loading?`Refreshing account performance…${data?` Saved observations as of ${portfolioDate(data.checkedAt)}.`:''}`:entry?.error?'Account performance is unavailable. Saved observations may be stale.':!data?'Account performance is unavailable until history is checked.':`${data.status==='partial'?'Limited coverage · ':data.status==='unavailable'?'Performance unavailable · ':''}As of ${portfolioDate(data.checkedAt)}${stale?' · Saved values may be stale':''}`;target.append(status);
  if(!data)return;
  const closeLabel=regularCloseLabel(data.displaySession);if(closeLabel)target.append(element('p','tiny-note',`${closeLabel}. This view resumes at the next regular session.`));
  target.append(makePortfolioChart(data,entry));
  target.append(element('p','portfolio-period-window',`Requested: ${portfolioDate(data.window.start)} → ${portfolioDate(data.window.end)}`));
  if(data.observed.start)target.append(element('p','portfolio-observed-window',`Observed: ${portfolioDate(data.observed.start)} → ${portfolioDate(data.observed.end)}${data.coverage.baseline==='partial'?' · Actual history coverage':''}`));
  const details=element('details','portfolio-method');details.append(element('summary','','Dates and calculation'));
  details.append(element('p','tiny-note',data.observed.start?`The calculation covers the observed dates${data.coverage.baseline==='partial'?', which differ from the requested period':''}.`:'A verified starting observation is unavailable.'));
  const observations=element('dl','portfolio-observations');detail(observations,'Starting equity',usdTotal(p.startEquity));detail(observations,'Latest equity',usdTotal(p.endEquity));detail(observations,'Equity change',usdTotal(p.equityChange));detail(observations,'Net external funding',usdTotal(p.netExternalFlow));details.append(observations);
  details.append(element('p','tiny-note','Period P&L uses the whole account, including cash and positions since sold: end equity minus start equity minus verified external funding. The percentage uses starting equity only when there were no external cash flows. This is separate from current-holding unrealized P&L, the lifetime starting-balance comparison and stock-price charts.'),element('p','tiny-note',data.note));
  if(p.returnPercent===null&&p.externalFlowCount>0)details.append(element('p','tiny-note','A percentage return is unavailable because external funding occurred in this period.'));
  target.append(details);
}
async function loadPortfolioHistory(){
  if(!['today','holdings','position'].includes(state.activeTab)||document.visibilityState!=='visible'||!accountHistoryCurrent())return;
  const range=state.holdingRange,key=portfolioHistoryKey(range),old=state.portfolioHistoryCache[key];
  if(old?.loading||old&&Date.now()-old.requestedAt<portfolioHistoryTTL)return;
  const generation=connectivityGeneration,epoch=state.portfolioHistoryEpoch,entry={loading:true,requestedAt:Date.now(),data:old?.data??null,error:false,inspectedIndex:old?.inspectedIndex};state.portfolioHistoryCache[key]=entry;renderPortfolioPerformance();renderTodayHero();
  try{
    const data=await api('/api/portfolio/history?range='+range);
    if(generation!==connectivityGeneration||epoch!==state.portfolioHistoryEpoch||state.portfolioHistoryCache[key]!==entry||!state.auth?.authenticated||state.offline||!accountHistoryCurrent())return;
    if(!validPortfolioHistory(data,range))throw new Error('Unverified account history');entry.data=data;
  }catch{
    if(generation===connectivityGeneration&&epoch===state.portfolioHistoryEpoch&&state.portfolioHistoryCache[key]===entry&&state.auth?.authenticated&&!state.offline)entry.error=true;
  }finally{
    entry.loading=false;
    if(state.portfolioHistoryCache[key]===entry&&(generation!==connectivityGeneration||epoch!==state.portfolioHistoryEpoch))delete state.portfolioHistoryCache[key];
    if(state.auth?.authenticated&&generation===connectivityGeneration&&key===portfolioHistoryKey()){renderPortfolioPerformance();renderTodayHero();}
  }
}

const quotesTTL=15000,QUOTE_DISPLAY_FRESH_MS=60000;
function validOwnerQuotes(value,symbols){
  if(!value||value.schemaVersion!==1||value.canExecute!==false||value.feed!=='iex'||!validTimestamp(value.checkedAt)
    ||Date.parse(value.checkedAt)>Date.now()+2000||!boundedText(value.note,2000)||!value.quotes||typeof value.quotes!=='object')return false;
  if(Object.keys(value.quotes).length!==symbols.length)return false;
  for(const symbol of symbols){
    const quote=value.quotes[symbol];
    if(!quote||!['available','unavailable'].includes(quote.status))return false;
    if(quote.status==='unavailable'){if(quote.bid!==null||quote.ask!==null||quote.spread!==null)return false;continue;}
    if(!displayAmount(quote.bid)||!displayAmount(quote.ask)||!displayAmount(quote.spread))return false;
    if(!(Number(quote.ask)>=Number(quote.bid))||Number(quote.bid)<=0)return false;
    if(!validTimestamp(quote.observedAt)||Date.parse(quote.observedAt)>Date.parse(value.checkedAt)+2000)return false;
  }
  return true;
}
function pendingQuoteSymbols(){
  const ticket=$('trade-symbol').value.trim().toUpperCase();
  // A resting order waits days, so its own symbol is as worth pricing as a
  // pending card's: the only way to tell a live bid from dead weight holding
  // cash hostage is how far its limit sits from the market right now.
  const symbols=(state.intents??[]).filter(intent=>tradeStatus(intent)==='PENDING'||openRestingBuy(intent))
    .flatMap(intent=>tradeIntentSymbols(intent)).filter(symbol=>typeof symbol==='string');
  if(/^[A-Z][A-Z0-9.-]{0,14}$/.test(ticket))symbols.push(ticket);
  return [...new Set(symbols)].sort().slice(0,8);
}
const openRestingBuy=intent=>restingIntent(intent)&&intent?.payload?.order?.side==='buy'
  &&['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(intent?.state);
// An open resting buy holds its whole unfilled notional in cash at the broker
// until it fills or expires, which can be days. The desk reported the cash that
// survived that reservation and never once said where the rest had gone, so a
// blocked buy looked like a fault in the desk instead of two of the owner's own
// approved orders sitting on the money.
function restingCashHeld(){
  const rows=[];let total=0;
  for(const intent of state.intents??[]){
    if(!openRestingBuy(intent))continue;
    const order=intent.payload?.order??{},symbol=order.symbol;
    const qty=Number(order.qty),limit=Number(order.limitPrice),filled=Number(intent.filledQty??0);
    if(typeof symbol!=='string'||!Number.isFinite(qty)||!Number.isFinite(limit)||!(limit>0))continue;
    const open=qty-(Number.isFinite(filled)?filled:0);
    if(!(open>0))continue;
    total+=open*limit;
    const quote=state.quotes?.data?.quotes?.[symbol];
    const reference=quote?.status==='available'?Number(quote.ask):NaN;
    rows.push({symbol,qty:String(Math.round(open*1e9)/1e9),limit:limit.toFixed(2),
      reserved:open*limit,restUntil:intent.restUntil??null,
      away:Number.isFinite(reference)&&reference>0?(limit/reference-1)*100:null});
  }
  return {total,rows};
}
// One display read per desk refresh, only while something is actually waiting
// on a decision. The free data plan has a request budget, so this never polls
// on its own timer and never runs for a screen with no pending card.
async function loadQuotes(){
  const symbols=pendingQuoteSymbols();
  if(!symbols.length){state.quotes=null;return;}
  if(!state.auth?.authenticated||state.offline)return;
  const key=symbols.join(',');
  if(state.quotes?.key===key&&Date.now()-state.quotes.requestedAt<quotesTTL)return;
  const generation=connectivityGeneration,entry={key,requestedAt:Date.now(),data:null};
  state.quotes=entry;
  try{
    const data=await api('/api/quotes?symbols='+encodeURIComponent(key));
    if(generation!==connectivityGeneration||state.quotes!==entry||!state.auth?.authenticated||state.offline)return;
    if(!validOwnerQuotes(data,symbols))throw new Error('Unverified quotes');
    entry.data=data;
  }catch{if(state.quotes===entry)entry.data=null;}
  finally{
    if(state.quotes===entry&&state.auth?.authenticated&&generation===connectivityGeneration){renderTrades();updateTradeControls();}
  }
}
const holdingDetailsTTL=60000;
const holdingNewsReasons=new Set([null,'NO_NEWS','ACCESS_DENIED','RATE_LIMITED','PROVIDER_UNAVAILABLE','REDIRECT_BLOCKED','TIMEOUT','TRANSPORT_ERROR','INVALID_RESPONSE']);
const dateText=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value));
const nullableTime=value=>value===null||validTimestamp(value);
const brokerStopTypes={stop:'stop',stop_limit:'stop-limit',trailing_stop:'trailing stop'};
const stopDecimal=v=>v===null||typeof v==='string'&&v.length<=32&&/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(v);
function validBrokerStop(x){
  return Boolean(x)&&typeof x.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x.id)&&Object.hasOwn(brokerStopTypes,x.type)
    &&typeof x.qty==='string'&&stopDecimal(x.qty)&&['stopPrice','trailPercent','trailPrice','highWaterMark'].every(k=>stopDecimal(x[k]))
    &&typeof x.status==='string'&&/^[a-z_]{1,32}$/.test(x.status)&&(x.createdAt===null||validTimestamp(x.createdAt));
}
function validHoldingDetails(value,symbol){
  if(!value||value.schemaVersion!==1||value.symbol!==symbol||value.canExecute!==false||!validTimestamp(value.checkedAt)||Date.parse(value.checkedAt)>Date.now()+2000)return false;
  const d=value.dividends,n=value.news,e=value.evaluations;
  if(!d||!['available','partial','unavailable'].includes(d.status)||d.currency!=='USD'||!validTimestamp(d.windowStart)||!validTimestamp(d.windowEnd)||Date.parse(d.windowStart)>Date.parse(d.windowEnd)||d.windowBasis!=='activity_created_at'||typeof d.coverageComplete!=='boolean'||!Number.isInteger(d.pagesRead)||d.pagesRead<0||d.pagesRead>10||!nullableAmount(d.totalNetAmount)||![null,'DIVIDENDS_UNAVAILABLE','DIVIDENDS_INCOMPLETE'].includes(d.reason)||!boundedText(d.note,2000)||!Array.isArray(d.records)||d.records.length>200||!d.records.every(r=>r&&(dateText(r.date)||validTimestamp(r.date))&&displayAmount(r.netAmount)&&nullableAmount(r.qty)&&nullableAmount(r.perShareAmount)))return false;
  if(!n||n.requested!==true||!['available','unavailable'].includes(n.status)||!holdingNewsReasons.has(n.reason)||!validTimestamp(n.retrievedAt)||!validTimestamp(n.queryThrough)||n.possibleDelayMinutes!==15||!boundedText(n.coverage,1000)||typeof n.moreAvailable!=='boolean'||!Array.isArray(n.articles)||n.articles.length>10||!n.articles.every(r=>r&&boundedText(r.headline,1000)&&boundedText(r.source,200)&&safeSourceURL(r.url)&&validTimestamp(r.publishedAt)&&validTimestamp(r.updatedAt)&&validTimestamp(r.retrievedAt)&&Array.isArray(r.symbols)&&r.symbols.length<=50&&r.symbols.includes(symbol)&&r.symbols.every(s=>typeof s==='string'&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(s))))return false;
  if(!e||!['available','unavailable'].includes(e.status)||![null,'EVALUATIONS_UNAVAILABLE'].includes(e.reason)||!boundedText(e.note,2000)||!Array.isArray(e.proposals)||e.proposals.length>5||!e.proposals.every(r=>r&&uuid.test(r.id)&&validTimestamp(r.createdAt)&&tradeStates.has(r.state)&&['buy','sell'].includes(r.side)&&tradeQuantity(r.qty)&&tradePrice(r.limitPrice)&&boundedText(r.rationale,4000)&&boundedText(r.risk,2000)))return false;
  // brokerStops: null when the read failed, absent from a response cached
  // before the field existed. Either way the rest of the page still renders.
  if(value.brokerStops!==undefined&&value.brokerStops!==null&&!(Array.isArray(value.brokerStops)&&value.brokerStops.length<=20&&value.brokerStops.every(validBrokerStop)))return false;
  if(e.snapshot!==null){const x=e.snapshot,p=x?.position;
    if(!x||!uuid.test(x.id)||!validTimestamp(x.asOf)||!validTimestamp(x.validUntil)||Date.parse(x.validUntil)<=Date.parse(x.asOf)||!boundedText(x.source?.title,160)||!safeSourceURL(x.source?.url)||p?.symbol!==symbol||typeof p.usableForExitReview!=='boolean')return false;
    for(const key of ['1d','5d','20d'])if(!(p.returns?.[key]?.valuePercent===null||typeof p.returns?.[key]?.valuePercent==='number'&&Number.isFinite(p.returns[key].valuePercent))||!(p.relativeToSPY?.[key]?.excessPercentagePoints===null||typeof p.relativeToSPY?.[key]?.excessPercentagePoints==='number'&&Number.isFinite(p.relativeToSPY[key].excessPercentagePoints)))return false;
  }
  return true;
}
function showHoldingProposal(id){
  const intent=state.intents.find(row=>row.id===id);
  if(!intent){goTo('proposals');notify('That saved proposal is outside the current list. Refresh to check the latest available proposals.');return;}
  const active=!['FILLED','DECLINED','CANCELED','EXPIRED','REJECTED'].includes(tradeStatus(intent));
  goTo(active?'proposals':'holdings');
  const card=document.getElementById('trade-'+id);if(card){if(card.tagName==='DETAILS')card.open=true;card.focus();card.scrollIntoView?.({block:'nearest'});}
}
// `totals` is off on the position screen, where the same figures already lead
// the "Your position" panel; repeating them reads as two sources for one fact.
function renderHoldingDetailBody(body,position,{chart=true,totals:withTotals=true}={}){
  body.replaceChildren();if(chart)renderExpandedHoldingChart(body,position);const totals=element('dl','holding-metrics');
  detail(totals,'Purchase cost',usdTotal(position.costBasis));detail(totals,'Current worth',usdTotal(position.marketValue));detail(totals,'Shares',position.qty);detail(totals,'Unrealized P&L',usdTotal(position.unrealizedPl));detail(totals,'Percent change',percent(position.unrealizedPlPercent));detail(totals,'Today P&L (%)',percent(position.dayUnrealizedPlPercent));detail(totals,'Today P&L',usdTotal(position.dayUnrealizedPl??null));
  const gap=holdingVsIndex(holdingHistoryRow(position.symbol));
  detail(totals,`${state.holdingRange} vs ${gap.choice.symbol}`,pointsText(gap.excess));
  detail(totals,'Time held','Unknown');if(withTotals)body.append(totals);
  if(withTotals)body.append(element('p','tiny-note',gap.excess===null
    ?`No comparable ${gap.choice.symbol} observations for this period.`
    :`${state.holdingRange} price move against ${gap.choice.symbol} ${percent(gap.theirs)} over the same window. ${gap.choice.symbol} is a tradeable ETF proxy for the ${gap.choice.label}; both figures are price-only and exclude dividends.`));
  const prices=element('dl','holding-detail-prices');
  detail(prices,'Average purchase price per share',usd(position.avgEntryPrice));detail(prices,'Current price per share',usd(position.currentPrice));detail(prices,'Previous close per share',usd(position.previousClosePrice??null));detail(prices,'Today price change',percent(position.dayPriceChangePercent));body.append(prices);
  body.append(element('p','tiny-note',`${withTotals?'Purchase cost is Alpaca’s cost basis for the remaining shares, not all-time gross purchases. Unrealized P&L covers the unsold holding and is not realized profit. Acquisition time is unavailable. ':''}${position.markSource==='alpaca_regular_close_iex'?`Regular-session close ${position.markTimestamp?readableTime(position.markTimestamp):'unavailable'} · IEX mark for current shares. `:''}Position mark retrieved ${readableTime(position.markObservedAt)}; not an executable quote.`));
  const entry=state.holdingDetails[position.symbol],data=entry?.data;
  if(state.offline)body.append(element('p','tiny-note','Offline · Additional details cannot refresh and saved information may be stale.'));
  if(entry?.loading)body.append(element('p','tiny-note','Loading dividends, news and recent evaluations…'));
  if(entry?.error)body.append(element('p','message message-error',entry.error));
  if(data){
    body.append(element('p','tiny-note',`Details checked ${readableTime(data.checkedAt)}${Date.now()-Date.parse(data.checkedAt)>holdingDetailsTTL||state.offline?' · May be stale':''}.`));
    renderForeignStops(body,position.symbol,data.brokerStops);
    const d=data.dividends;body.append(element('h4','','Cash dividends'));
    if(d.status==='unavailable')body.append(element('p','tiny-note','Dividend activity is unavailable. No zero-income conclusion can be drawn.'));
    else{
      body.append(element('p','detail-value',`${d.status==='partial'?'Partial net cash dividends':'Net cash dividends'}: ${usdTotal(d.totalNetAmount)}`));
      body.append(element('p','tiny-note',`Activity-created window ${d.windowStart.slice(0,10)} through ${d.windowEnd.slice(0,10)}. ${d.coverageComplete?'Returned window complete.':'Coverage incomplete; this amount may omit activity.'}`));
      if(d.records.length){const records=element('details','holding-records');records.append(element('summary','',`${d.records.length} returned cash-dividend records`));for(const r of d.records)records.append(element('p','tiny-note',`${r.date.slice(0,10)} · ${usdTotal(r.netAmount)}${r.perShareAmount!==null?` · ${usd(r.perShareAmount)} per share`:''}`));body.append(records);}
    }
    body.append(element('p','tiny-note',d.note));
    const n=data.news;body.append(element('h4','','Related news'),element('p','tiny-note','Provider news may be delayed 15 minutes or longer; coverage is not exhaustive. Headlines are not a verified investment thesis.'));
    if(n.status==='unavailable')body.append(element('p','tiny-note','Related news is unavailable.'));
    else if(!n.articles.length)body.append(element('p','tiny-note','No headlines were returned for this request. This does not establish that no news exists.'));
    else for(const article of n.articles){const row=element('div','holding-news');const link=element('a','',article.headline);link.href=safeSourceURL(article.url);link.target='_blank';link.rel='noopener noreferrer';row.append(link,element('p','tiny-note',`${article.source} · Published ${readableTime(article.publishedAt)} · Retrieved ${readableTime(article.retrievedAt)}`));body.append(row);}
    if(n.moreAvailable)body.append(element('p','tiny-note','More provider headlines exist beyond this bounded result.'));
    const e=data.evaluations;body.append(element('h4','','Recent evaluations'));
    if(e.status==='unavailable')body.append(element('p','tiny-note','Saved evaluation observations are unavailable.'));
    else if(e.snapshot){const x=e.snapshot;body.append(element('p','tiny-note',`Recorded portfolio observations ${readableTime(x.asOf)}. ${Date.parse(x.validUntil)<=Date.now()?'This research snapshot has expired.':'This is dated research, not an executable quote.'}`));
      const metrics=element('dl','holding-detail-prices');for(const key of ['1d','5d','20d']){detail(metrics,`${key} completed-session return`,percent(x.position.returns[key].valuePercent));const relative=x.position.relativeToSPY[key].excessPercentagePoints;detail(metrics,`${key} versus SPY`,relative===null?'Unavailable':`${relative>0?'+':''}${relative.toFixed(2)} percentage points`);}body.append(metrics);
    }else body.append(element('p','tiny-note','No recorded portfolio observations were found for this holding.'));
    body.append(element('p','tiny-note',e.note));
    for(const proposal of e.proposals){const section=element('div','holding-evaluation');section.append(element('p','',`${proposal.side==='buy'?'Buy':'Sell'} ${proposal.qty} shares · Limit ${usd(proposal.limitPrice)} · ${proposal.state.replaceAll('_',' ')}`),element('p','tiny-note',`Saved ${readableTime(proposal.createdAt)}`),reviewText('Saved rationale',proposal.rationale));const more=element('details','holding-records');more.append(element('summary','','Saved risk'),element('p','tiny-note',proposal.risk));section.append(more);const open=element('button','button button-quiet','Open saved proposal');open.type='button';open.addEventListener('click',()=>showHoldingProposal(proposal.id));section.append(open);body.append(section);}
  }else if(!entry?.loading&&!entry?.error&&!state.offline)body.append(element('p','tiny-note','Expand this holding to load additional details.'));
  const refresh=element('button','button button-quiet',entry?.loading?'Loading details…':'Refresh details');refresh.type='button';refresh.dataset.refreshHolding=position.symbol;if(entry?.loading)refresh.setAttribute('aria-busy','true');
  refresh.disabled=Boolean(entry?.loading||state.offline||!state.ready||!state.auth?.authenticated);refresh.addEventListener('click',()=>void loadHoldingDetails(position.symbol,true));body.append(refresh);
}
// A stop Trade Review never placed reserves shares exactly like one it did,
// but the journal cannot see it, so it needs its own line and its own control.
function renderForeignStops(body,symbol,stops){
  if(stops===null){body.append(element('p','tiny-note','Broker stops on this holding could not be checked. Refresh details to try again.'));return;}
  if(!Array.isArray(stops)||!stops.length)return;
  body.append(element('h4','','Stop not placed by Trade Review'));
  for(const stop of stops){
    const box=element('div','holding-evaluation'),facts=element('dl','holding-detail-prices');
    detail(facts,'Order',brokerStopTypes[stop.type]);detail(facts,'Shares reserved',stop.qty);
    if(stop.stopPrice)detail(facts,'Trigger',usd(stop.stopPrice));
    if(stop.trailPercent)detail(facts,'Trails by',`${stop.trailPercent}%`);
    if(stop.trailPrice)detail(facts,'Trails by',usd(stop.trailPrice));
    if(stop.highWaterMark)detail(facts,'High-water mark',usd(stop.highWaterMark));
    box.append(facts,element('p','tiny-note','This order was placed outside Trade Review, so no card approved it and the app does not track it. While it is open its shares cannot be sold here.'));
    const cancel=element('button','button button-danger','Cancel this broker stop');cancel.type='button';
    cancel.disabled=!tradeAvailable()||state.busy||state.loading||state.authBusy;
    cancel.addEventListener('click',()=>void cancelForeignStop(symbol,stop));
    box.append(cancel);body.append(box);
  }
}
async function cancelForeignStop(symbol,stop){
  if(!tradeAvailable()||state.busy||state.loading||state.authBusy||!validBrokerStop(stop))return;
  if(!confirm(`Cancel the ${brokerStopTypes[stop.type]} on ${symbol}?\n\nIts ${stop.qty} shares become sellable and unprotected. This places no sell; a sale still needs its own approval.`))return;
  await perform(async()=>{
    const result=await api('/api/trading/cancel-broker-stop',{symbol,brokerOrderId:stop.id});
    if(result?.symbol!==symbol||result.brokerStop?.id!==stop.id||typeof result.cancel?.confirmed!=='boolean'||!validTrading(result.trading))throw new Error('Stop cancellation could not be verified. Refresh before taking another action.');
    state.trading=result.trading;
    notify(result.cancel.confirmed?`Alpaca confirmed the ${symbol} stop was canceled. Its shares are now sellable and unprotected.`:'Cancellation was sent but is not confirmed yet. The stop may still be active or have filled; refresh to check.');
    state.nextRefreshAt=Date.now();
  });
  void loadHoldingDetails(symbol,true);
}
async function loadHoldingDetails(symbol,force=false){
  const view=state.holdingViews[symbol],old=state.holdingDetails[symbol];
  if(!view||state.expandedHolding!==symbol||!state.auth?.authenticated||!state.ready||state.offline||old?.loading||(!force&&old&&Date.now()-old.requestedAt<holdingDetailsTTL))return;
  const generation=connectivityGeneration,entry={loading:true,data:old?.data??null,error:'',requestedAt:Date.now()};state.holdingDetails[symbol]=entry;renderHoldingDetailBody(view.body,view.position,{chart:false,totals:false});
  try{
    const data=await api(`/api/holdings/${encodeURIComponent(symbol)}/details`);
    if(generation!==connectivityGeneration||state.holdingDetails[symbol]!==entry||!state.auth?.authenticated||state.offline||state.expandedHolding!==symbol||!state.broker?.positions?.some(p=>p.symbol===symbol))return;
    if(!validHoldingDetails(data,symbol))throw new Error('unverified');entry.data=data;entry.error='';
  }catch{
    if(state.holdingDetails[symbol]===entry&&state.auth?.authenticated&&generation===connectivityGeneration&&!state.offline)entry.error='Additional holding details could not be verified. The position values above remain separate. Try Refresh details.';
  }finally{
    entry.loading=false;
    if(state.holdingDetails[symbol]===entry&&(state.expandedHolding!==symbol||generation!==connectivityGeneration))delete state.holdingDetails[symbol];
    if(state.holdingDetails[symbol]===entry&&state.auth?.authenticated){const current=state.holdingViews[symbol];if(current)renderHoldingDetailBody(current.body,current.position,{chart:false,totals:false});}
  }
}
// Opening a holding is a navigation, not a disclosure: it goes to that
// position's own screen, and Back returns to the table you were comparing in.
function openHolding(symbol){
  if(!Array.isArray(state.broker?.positions)||!state.broker.positions.some(row=>row.symbol===symbol))return;
  disposeExpandedChart({resetHost:true});
  state.expandedHolding=symbol;
  goTo('position');
  renderPosition();
  void loadHoldingDetails(symbol);
  void syncExpandedChart();
}
function renderPosition(){
  const host=$('position-view');host.replaceChildren();
  if(!state.auth?.authenticated)return;
  const symbol=state.expandedHolding;
  const position=Array.isArray(state.broker?.positions)?state.broker.positions.find(row=>row.symbol===symbol):null;
  if(!position){
    host.append(element('p','trade-empty','That holding is no longer in the account snapshot.'));
    const back=element('button','button button-secondary','Back to holdings');back.type='button';
    back.addEventListener('click',()=>goTo('holdings'));host.append(back);
    return;
  }
  const head=element('header','position-head');
  const crumb=element('button','position-crumb','← All holdings');crumb.type='button';
  crumb.addEventListener('click',()=>goBack());
  head.append(crumb);
  const identity=element('div','position-identity');
  identity.append(element('span','holding-mark',symbol.slice(0,2)));
  const names=element('div','position-names');
  names.append(element('h2','position-symbol',symbol));
  const facts=element('p','position-facts',`${position.qty} shares${position.qtyAvailable===null?'':` · ${position.qtyAvailable} available to sell`}`);
  names.append(facts);
  identity.append(names);
  const badges=element('div','position-badges'),stopBadge=protectionBadge(position);
  if(stopBadge)badges.append(stopBadge);
  if(holdingIsReserved(position))badges.append(element('span','holding-stop-badge is-reserved','Shares reserved'));
  if(badges.children.length)identity.append(badges);
  const sell=element('button','button button-secondary','Sell');sell.type='button';sell.dataset.sellSymbol=symbol;
  sell.disabled=!holdingsCurrent()||!position.canPrepareSell||!tradeAvailable()||state.busy||state.loading||state.authBusy;
  sell.addEventListener('click',()=>void prepareHoldingSell(symbol));
  const actions=element('div','position-actions');actions.append(sell);
  const reserving=sellBlockedByOwnStop(position);
  if(reserving){
    const free=element('button','button button-danger','Cancel the stop to free these shares');
    free.type='button';free.dataset.protectionId=reserving.id;
    free.disabled=!tradeAvailable()||state.busy||state.loading||state.authBusy;
    free.addEventListener('click',()=>void cancelReviewedProtection(reserving));
    actions.append(free);
  }
  identity.append(actions);
  if(reserving)identity.append(element('p','tiny-note',
    `All ${position.qty} shares are reserved by your own stop at ${usd(reserving.stopPrice)}, so there is nothing free to sell. Cancelling it releases them${stopsMandated()?', though a new stop may be placed again automatically':' and, with automatic protection off, no new stop will replace it'}. Cancelling does not sell anything and is not confirmed until the broker reports it.`));
  head.append(identity);
  const priceLine=element('div','position-price-line');
  priceLine.append(element('span','position-price',usdTotal(position.currentPrice)));
  const dayPercent=position.dayPriceChangePercent??position.dayUnrealizedPlPercent??null;
  priceLine.append(element('span',`position-price-change ${changeClass(dayPercent)}`,
    dayPercent===null?'No intraday change published':`${usdTotal(position.dayUnrealizedPl??null)} · ${percent(dayPercent)} today`));
  head.append(priceLine);
  head.append(element('p','tiny-note',position.markObservedAt
    ?`Position mark retrieved ${readableTime(position.markObservedAt)} · not an executable quote.`
    :'Position mark time is unavailable.'));
  host.append(head);

  const panels=element('div','position-panels');
  const panel=title=>{const box=element('section','position-panel');box.append(element('h3','',title));panels.append(box);return box;};

  const yours=panel('Your position');
  // This panel is the only place these figures appear on the screen: the shared
  // detail body no longer repeats them, so every disclosure it carried has to
  // be here, under the same names.
  const mine=element('dl','position-metrics');
  detail(mine,'Shares',position.qty);
  detail(mine,'Available to sell',position.qtyAvailable===null?'Unavailable':position.qtyAvailable);
  detail(mine,'Average cost',usd(position.avgEntryPrice));
  detail(mine,'Purchase cost',usdTotal(position.costBasis));
  detail(mine,'Current worth',usdTotal(position.marketValue));
  detail(mine,'Unrealized P&L',usdTotal(position.unrealizedPl));
  detail(mine,'Percent change',percent(position.unrealizedPlPercent));
  detail(mine,'Today P&L',usdTotal(position.dayUnrealizedPl??null));
  detail(mine,'Today P&L (%)',percent(dayPercent));
  detail(mine,'Time held','Unknown');
  yours.append(mine,element('p','tiny-note','Purchase cost is Alpaca’s cost basis for the remaining shares, not all-time gross purchases. Unrealized P&L covers the unsold holding and is not realized profit. The broker does not publish an acquisition time.'));

  const live=(state.protection?.reviewedChildren??[]).find(entry=>entry.symbol===symbol&&WORKING_PROTECTION_STATES.includes(entry.state));
  if(position.side==='short'||live){
  const guard=panel(position.side==='short'?'Short stop':'Live stop at broker');
  const info=protectionFor(symbol);
  const row=(state.protection?.positions??[]).find(entry=>entry.symbol===symbol);
  if(!info)guard.append(element('p','tiny-note','Protective coverage for this holding is not available in the current snapshot.'));
  else{
    const guardBadge=protectionBadge(position);if(guardBadge)guard.append(guardBadge);
    const facts=element('dl','position-metrics');
    detail(facts,'Stop price',info.stopPrice?usd(info.stopPrice):'Unavailable');
    const price=Number(position.currentPrice),stop=Number(info.stopPrice);
    detail(facts,'Distance',Number.isFinite(price)&&price>0&&Number.isFinite(stop)&&stop>0?`${(Math.abs(price-stop)/price*100).toFixed(2)}% ${position.side==='short'?'above':'below'} the mark`:'Unavailable');
    detail(facts,'Shares covered',row?`${row.protectedQty??'Unknown'} of ${row.heldQty}`:'Unknown');
    guard.append(facts);
    guard.append(element('p','tiny-note','A GTC stop triggers in the regular session only — not overnight. A triggered stop becomes a market order, so the fill can be worse than the trigger. It can trade without asking you; you authorised it when you approved the order.'));
    const child=(state.protection?.reviewedChildren??[]).find(entry=>entry.symbol===symbol&&WORKING_PROTECTION_STATES.includes(entry.state));
    if(child&&cancellableProtection(child)){
      const cancel=element('button','button button-danger','Cancel this stop');cancel.type='button';
      cancel.disabled=!tradeAvailable()||state.busy||state.loading||state.authBusy;
      cancel.addEventListener('click',()=>void cancelReviewedProtection(child));
      guard.append(cancel);
    }
  }
  }

  const history=holdingHistoryRow(symbol),gap=holdingVsIndex(history);
  const versus=panel(`Against ${gap.choice.symbol}`);
  const compare=element('dl','position-metrics');
  detail(compare,`${state.holdingRange} price move`,history?.priceChangePercent==null?'Unavailable':percent(history.priceChangePercent));
  detail(compare,`${gap.choice.symbol} over the same window`,gap.theirs===null?'Unavailable':percent(gap.theirs));
  detail(compare,'Gap',pointsText(gap.excess));
  versus.append(compare,element('p','tiny-note',`Price-only and dividends excluded, over this chart's own observed window. ${gap.choice.symbol} is a tradeable ETF proxy for the ${gap.choice.label}, not the index itself.`));

  const body=element('div','holding-detail-body');body.id='holding-details-'+symbol;
  state.holdingViews={[symbol]:{body,button:crumb,position}};
  const chart=element('div','position-chart');
  renderExpandedHoldingChart(chart,position);
  renderHoldingDetailBody(body,position,{chart:false,totals:false});
  host.append(chart,panels,body);
}
function toggleHolding(symbol){
  disposeExpandedChart();
  const open=state.expandedHolding!==symbol;state.expandedHolding=open?symbol:null;
  for(const [name,view]of Object.entries(state.holdingViews)){
    view.body.hidden=state.expandedHolding!==name;
    // The detail lives in its own table row, which has to be hidden with it or
    // the table keeps an empty band where the closed position used to be.
    if(view.row)view.row.hidden=view.body.hidden;
    view.button.setAttribute('aria-expanded',String(!view.body.hidden));
  }
  if(open){void loadHoldingDetails(symbol);void syncExpandedChart();}
}
// Everything that actually executed, newest first: orders the owner approved
// and protective stops that sold without them. Four positions were opened and
// closed in a week without the owner noticing either end, because the app only
// ever showed current holdings and pending cards.
function recentFills(){
  const rows=[];
  for(const intent of state.intents??[]){
    const qty=Number(intent.filledQty);
    if(!(qty>0)||!intent.payload?.order)continue;
    rows.push({at:intent.updatedAt,symbol:intent.payload.order.symbol,side:intent.payload.order.side,
      qty,price:intent.valuation?.fillAveragePrice??intent.filledAveragePrice??null,kind:'approved',id:intent.id});
  }
  for(const child of state.protection?.reviewedChildren??[]){
    const qty=Number(child.filledQty);
    if(!(qty>0))continue;
    rows.push({at:child.lastFillAt??child.updatedAt,symbol:child.symbol,side:'sell',qty,
      price:child.filledAveragePrice??null,kind:'stop',id:child.id,stopPrice:child.stopPrice});
  }
  return rows.filter(row=>validTimestamp(row.at)).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)).slice(0,40);
}
function renderActivity(){
  const list=$('activity-list');if(!list)return;
  list.replaceChildren();
  if(!state.auth?.authenticated)return;
  const rows=recentFills();
  if(!rows.length){list.append(element('p','tiny-note','No order has filled yet.'));return;}
  for(const row of rows){
    const card=element('div',`activity-row activity-${row.kind}`);
    const head=element('div','activity-head');
    head.append(element('span','activity-symbol',row.symbol),
      element('span',`activity-side activity-${row.side}`,row.side==='buy'?'Bought':'Sold'),
      element('span','activity-qty',`${row.qty} ${row.qty===1?'share':'shares'}`),
      element('span','activity-price',row.price===null?'price unavailable':`@ ${usdTotal(String(row.price))}`));
    card.append(head);
    const detail=row.kind==='stop'
      ? `Protective stop triggered at ${usdTotal(String(row.stopPrice))} and sold automatically. You did not approve this sale; the stop was authorised when you approved the buy.`
      : 'You approved this order.';
    card.append(element('p','tiny-note',`${readableTime(row.at)} · ${detail}`));
    list.append(card);
  }
}
// Counts are live, so an empty filter is visibly empty rather than a chip that
// quietly matches nothing.
function renderHoldingFilters(rows){
  const host=$('holding-filters');if(!host)return;
  host.replaceChildren();
  const options=[['all','All',rows.length],
    ['exposed','Short without stop',rows.filter(holdingIsExposed).length],
    ['reserved','Shares reserved',rows.filter(holdingIsReserved).length],
    ['losing','Down',rows.filter(p=>p.unrealizedPlPercent!==null&&Number(p.unrealizedPlPercent)<0).length]];
  for(const [key,label,count] of options){
    if(key!=='all'&&!count)continue;
    const chip=element('button',`holding-filter${state.holdingFilter===key?' is-on':''}`,`${label} ${count}`);
    chip.type='button';chip.setAttribute('aria-pressed',String(state.holdingFilter===key));
    chip.addEventListener('click',()=>{state.holdingFilter=state.holdingFilter===key?'all':key;renderHoldings();});
    host.append(chip);
  }
}
function renderHoldings(){
  const list=$('holdings-list');list.replaceChildren();renderHoldingTotals();renderHoldingHistoryStatus();renderPortfolioPerformance();renderActivity();
  $('holdings-search').value=state.holdingSearch;$('holdings-sort').value=state.holdingSort;$('holdings-direction').value=state.holdingDirection;
  const current=holdingsCurrent(),rows=state.broker?.positions;
  $('holdings-sync').textContent=state.offline?'Offline · Values may be stale':!current?'Holdings unavailable or stale':`${regularCloseLabel(state.broker.displaySession)??'Regular-session values'} · Checked ${readableTime(state.broker.checkedAt)}`;
  if(!state.auth?.authenticated)return;
  if(!Array.isArray(rows)){list.append(element('p','trade-empty','Current holdings are unavailable. Refresh to try again.'));return;}
  const symbols=new Set(rows.map(row=>row.symbol));for(const name of Object.keys(state.holdingDetails))if(!symbols.has(name))delete state.holdingDetails[name];
  if(!symbols.has(state.expandedHolding))state.expandedHolding=null;
  if(!rows.length){list.append(element('p','trade-empty','No current holdings.'));return;}
  renderHoldingFilters(rows);
  const shown=visibleHoldings(rows);
  if(state.holdingSearch)$('holdings-sync').textContent+=` · ${shown.length} of ${rows.length} shown`;
  if(!shown.length){list.append(element('p','trade-empty','No holdings match this symbol search.'));return;}
  // One scrollable table rather than a column of cards: the whole book has to
  // be comparable at a glance, which stacked cards never are. A row expands in
  // place so opening a position does not lose the comparison.
  const wrap=element('div','holdings-table-wrap'),table=element('table','holdings-table');
  const head=element('thead'),headRow=element('tr');
  for(const [label,className] of [['Position','col-position'],['Last','col-number'],['Today','col-number'],
    [state.holdingRange,'col-number'],[`vs ${state.compareIndex}`,'col-number'],['Value','col-number'],
    ['Open P&L','col-number'],['Flags','col-stop'],['Act','col-act']]){
    const cell=element('th',className,label);cell.setAttribute('scope','col');headRow.append(cell);
  }
  head.append(headRow);table.append(head);
  for(const position of shown){
    const body=element('tbody','holding-card');table.append(body);
    const row=element('tr','holding-row'),history=holdingHistoryRow(position.symbol),gap=holdingVsIndex(history);
    const expanded=state.expandedHolding===position.symbol;
    if(expanded)row.className='holding-row is-open';
    const nameCell=element('th','col-position');nameCell.setAttribute('scope','row');
    const toggle=element('button','holding-toggle');toggle.type='button';toggle.dataset.holdingSymbol=position.symbol;
    toggle.setAttribute('aria-expanded',String(expanded));toggle.setAttribute('aria-controls','holding-details-'+position.symbol);
    toggle.append(element('span','holding-mark',position.symbol.slice(0,2)));
    const identity=element('span','holding-identity');
    identity.append(element('span','holding-symbol',position.symbol),element('span','holding-shares',`${position.qty} shares`));
    toggle.append(identity);toggle.addEventListener('click',()=>openHolding(position.symbol));
    nameCell.append(toggle);row.append(nameCell);
    const number=(text,value,extra='')=>{
      const cell=element('td',`col-number ${changeClass(value)} ${extra}`.trim(),text);return cell;
    };
    row.append(number(usdTotal(position.currentPrice),null));
    const today=position.dayPriceChangePercent??position.dayUnrealizedPlPercent??null;
    row.append(number(today===null?'—':percent(today),today));
    row.append(number(history?.priceChangePercent==null?'—':percent(history.priceChangePercent)+(history.status==='partial'?' ·':''),history?.priceChangePercent??null));
    row.append(number(pointsText(gap.excess),gap.excess));
    row.append(number(usdTotal(position.marketValue),null,'col-value'));
    const pl=element('td',`col-number ${changeClass(position.unrealizedPlPercent===null?null:Number(position.unrealizedPlPercent))}`);
    pl.append(element('span','holding-pl-money',usdTotal(position.unrealizedPl)),element('span','holding-pl-percent',percent(position.unrealizedPlPercent)));
    row.append(pl);
    const stopCell=element('td','col-stop'),stop=protectionBadge(position);
    if(stop)stopCell.append(stop);
    if(holdingIsReserved(position))stopCell.append(element('span','holding-stop-badge is-reserved','Shares reserved'));
    if(!stopCell.children.length&&position.side==='short')stopCell.append(element('span','holding-stop-badge','Stop unknown'));
    row.append(stopCell);
    const actCell=element('td','col-act');
    if(position.side==='short'){
      const cover=element('button','button button-secondary','Cover');cover.type='button';cover.dataset.coverSymbol=position.symbol;
      cover.disabled=!current||!position.canPrepareCover||!tradeAvailable()||state.busy||state.loading||state.authBusy;
      cover.title=position.canPrepareCover?'':'The short shares are reserved by an open order or this holding cannot be covered now.';
      cover.addEventListener('click',()=>void prepareHoldingSell(position.symbol,'cover'));
      actCell.append(cover);
    }else{
    const sell=element('button','button button-secondary','Sell');sell.type='button';sell.dataset.sellSymbol=position.symbol;
    sell.disabled=!current||!position.canPrepareSell||!tradeAvailable()||state.busy||state.loading||state.authBusy;
    sell.title=position.sellBlockers.length?'Some shares are reserved or this holding is not eligible for a new sell review.':'';
    sell.addEventListener('click',()=>void prepareHoldingSell(position.symbol));
    actCell.append(sell);
    }
    row.append(actCell);
    body.append(row);
  }
  wrap.append(table);list.append(wrap);
}
async function prepareHoldingSell(symbol,side='sell'){
  const covering=side==='cover';
  if(!holdingsCurrent()||!tradeAvailable()||state.busy||state.loading||state.authBusy)return;
  if(tradeFields.some(field=>$('trade-'+field).value.trim())){goTo('proposals');$('trade-ticket').open=true;notify('Your unsaved ticket is still here. Clear it before preparing a different order.',true);return;}
  const generation=connectivityGeneration;
  state.busy=true;notify('');notify('',true);updateControls();
  try {
    let snapshot;try{snapshot=await api('/api/broker');}catch{throw new Error('Holdings could not be refreshed. No sell ticket was prepared.');}
    if(generation!==connectivityGeneration||!state.auth?.authenticated||state.offline)throw new Error('Connection or sign-in changed. Refresh before preparing a sell.');
    if(!validBrokerSnapshot(snapshot)||!Array.isArray(snapshot.positions))throw new Error('Holdings could not be verified. No sell ticket was prepared.');
    state.broker=snapshot;state.brokerError='';const position=snapshot.positions.find(p=>p.symbol===symbol);
    const qty=covering?position?.coverAvailableQty:position?.qtyAvailable;
    if(!holdingsCurrent()||!(covering?position?.canPrepareCover===true&&position.side==='short':position?.canPrepareSell)||!tradeQuantity(qty))throw new Error(`Available shares could not be verified for this ${covering?'cover':'sell'}. Refresh and check existing orders.`);
    if(tradeFields.some(field=>$('trade-'+field).value.trim()))throw new Error('Your ticket changed while holdings refreshed. Its contents were preserved.');
    $('trade-symbol').value=symbol;$('trade-side').value=covering?'cover':'sell';$('trade-qty').value=qty;
    goTo('proposals');$('trade-ticket').open=true;$('trade-limit').focus();
    notify(covering?'Cover ticket prepared from the short shares not already reserved by its stop. Enter the most you will pay per share and review the terms. No order has been sent.'
      :'Sell ticket prepared from current available shares. Enter your minimum sale price and review the terms. No order has been sent.');
  } catch(error) { notify(error.message,true); }
  finally { state.busy=false;render(); }
}
function prepareManualBuy(){
  if(!tradeAvailable()||state.busy||state.loading||state.authBusy)return;
  goTo('proposals');$('trade-ticket').open=true;
  if(tradeFields.some(field=>$('trade-'+field).value.trim())){notify('Your unsaved ticket is still here. Clear it before preparing a different order.',true);return;}
  $('trade-side').value='buy';$('trade-symbol').focus();
}
$('manual-buy').addEventListener('click',prepareManualBuy);

function renderBroker() {
  const target = $('broker-snapshot');
  target.replaceChildren();
  if (!state.auth?.authenticated) return;
  if (state.brokerError) {
    target.append(element('p', 'broker-unavailable', state.brokerError));
    return;
  }
  const snapshot = state.broker;
  if (!snapshot?.configured) {
    target.append(element('p', 'broker-unavailable', snapshot?.configured === false ? 'No brokerage account is connected.' : 'Account snapshot has not been verified.'));
    return;
  }
  const account = snapshot.account;
  target.append(element('p', 'broker-account-status', `${snapshot.mode === 'live' ? 'Live' : 'Paper'} account · ${account.status.replaceAll('_', ' ')}`));
  const balances = element('dl', 'broker-balances');
  const money = (value) => new Intl.NumberFormat(undefined, { style: 'currency', currency: account.currency, currencyDisplay: 'code' }).format(Number(value));
  detail(balances, 'Cash', money(account.cash));
  const shownEquity=Object.hasOwn(account,'displayEquity')?account.displayEquity:account.equity;
  detail(balances, 'Equity', displayAmount(shownEquity)?money(shownEquity):'Unavailable');
  detail(balances, 'Holdings', String(snapshot.positionsCount));
  detail(balances, 'Open orders', String(snapshot.openOrdersCount));
  target.append(balances);
  if (account.accountBlocked || account.tradingBlocked) {
    target.append(element('p', 'broker-restriction', account.accountBlocked ? 'Broker reports this account is blocked.' : 'Broker reports trading is blocked.'));
  }
  target.append(element('p', 'broker-asof', `As of ${readableTime(snapshot.checkedAt)} · Market ${snapshot.marketOpen ? 'open' : 'closed'}${state.offline ? ' · Offline snapshot' : ''}`));
}

function researchCard(report, open = false) {
  const card = element('details', 'research-report' + (requestedResearchId === report.id ? ' highlight' : ''));
  card.id = `research-${report.id}`;
  card.open = open || requestedResearchId === report.id;
  const summary = element('summary', 'research-summary');
  summary.append(element('span', 'research-title', report.title), element('span', 'research-asof', `As of ${readableTime(report.asOf)}`));
  const sourceGap=researchSourceGap(report);
  if(sourceGap)summary.append(element('span','tiny-note','Limited source coverage'));
  const body = element('div', 'research-content');
  body.append(element('p', 'research-readonly', 'Research note · No trade requested'));
  if(sourceGap)body.append(element('p','broker-restriction',sourceGap));
  body.append(element('p','tiny-note','Source access and claims are model-reported, not independently verified.'),element('p', 'research-body', report.report));
  if (report.sources.length) {
    const sources = element('ul', 'research-sources');
    body.append(element('h3', 'research-sources-heading', 'Sources'));
    for (const source of report.sources) {
      const row = element('li');
      const href = safeSourceURL(source.url);
      if (href) {
        const link = element('a', '', source.title);
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        row.append(link);
      } else row.append(element('span', '', `${source.title} — source link unavailable`));
      if (source.publishedAt && Number.isFinite(Date.parse(source.publishedAt))) row.append(element('span', 'source-published', `Publication time supplied, unverified: ${readableTime(source.publishedAt)}`));
      sources.append(row);
    }
    body.append(sources);
  } else body.append(element('p', 'tiny-note', 'No source links were supplied with this report.'));
  body.append(element('p', 'research-received', `Received ${readableTime(report.createdAt)}`));
  if (state.trading?.configured) {
    const prepare = element('button', 'button button-secondary', 'Start a trade ticket from this note');
    prepare.type = 'button';
    prepare.addEventListener('click', () => prefillTrade(report));
    body.append(prepare);
  }
  card.append(summary, body);
  return card;
}

function updateResearchStatus() {
  $('research-sync').textContent = state.offline ? 'Offline · read-only'
    : state.researchError ? 'Refresh unavailable'
      : state.researchUpdatedAt ? `Updated ${new Date(state.researchUpdatedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
        : state.loading ? 'Syncing…' : 'Awaiting setup';
}

function renderResearch() {
  const target = $('research-reports');
  target.replaceChildren();
  const error = $('research-error');
  error.hidden = !state.researchError;
  error.textContent = state.researchError;
  const reports = [...state.reports].sort((a, b) => a.id === requestedResearchId ? -1 : b.id === requestedResearchId ? 1 : 0);
  reports.forEach((report, index) => target.append(researchCard(report, index === 0)));
  // A list beside the reading pane, as the approved layout has it: which slot,
  // how much it rests on, and whether its coverage was thin -- without having
  // to open each report to find out.
  const index=$('research-list');index.replaceChildren();
  for(const report of reports){
    const item=element('button','research-index-item');item.type='button';
    item.dataset.reportId=report.id;
    const head=element('span','research-index-head');
    head.append(element('span','research-index-slot',readableTime(report.asOf)));
    head.append(element('span','research-index-count',`${report.sources.length} ${report.sources.length===1?'source':'sources'}`));
    item.append(head,element('span','research-index-title',report.title));
    if(researchSourceGap(report))item.append(element('span','research-index-flag','Limited source coverage'));
    item.addEventListener('click',()=>{
      const card=document.getElementById('research-'+report.id);
      if(!card)return;
      card.open=true;card.scrollIntoView?.({block:'nearest'});card.focus?.();
      for(const node of index.children)node.setAttribute('aria-current',String(node.dataset.reportId===report.id));
    });
    index.append(item);
  }
  if(reports.length)index.children[0].setAttribute('aria-current','true');
  if(!reports.length)index.append(element('p','tiny-note','No reports yet.'));
  if (!reports.length) {
    const empty = element('div', 'research-empty');
    empty.append(element('p', 'research-empty-title', state.researchError ? 'Research could not be loaded.' : 'Claude connection awaiting setup.'),
      element('p', '', state.researchError ? 'Refresh when the service is available. No research action has been taken.' : 'Research notes will appear here after the connection is configured. They will not place trades.'));
    target.append(empty);
  }
  if (requestedResearchId && state.researchUpdatedAt && (!uuid.test(requestedResearchId) || !state.reports.some((report) => report.id === requestedResearchId))) {
    error.hidden = false;
    error.textContent = state.researchError || 'This linked research note is unavailable. Your current research inbox is shown below.';
  }
  updateResearchStatus();
}

const tradeFields = ['symbol', 'side', 'qty', 'limit', 'stop', 'analysis-reason', 'analysis-risk', 'analysis-source-title', 'analysis-source-url'];
const tradeStates = new Set(['PENDING', 'DECLINED', 'APPROVED', 'SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'EXPIRED', 'REJECTED']);
const boundedText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const tradeQuantity = (value) => typeof value === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/.test(value) && Number(value) > 0 && Number(value) <= 999999999;
const tradePrice = (value) => typeof value === 'string' && /^(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/.test(value) && Number(value) > 0 && (Number(value) < 1 || (value.split('.')[1]?.length || 0) <= 2);
const validTimestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
const canonicalTimestamp = value => validTimestamp(value) && new Date(Date.parse(value)).toISOString() === value;
function validTradeEvidence(e) {
  if (!e || Object.keys(e).sort().join(',') !== 'contextHash,contextReceiptId,createBefore,issuedAt,quotesAsOf,sourceVerification,symbols,validUntil,version'
    || e.version !== 1 || e.sourceVerification !== 'unverified' || typeof e.contextReceiptId !== 'string' || !uuid.test(e.contextReceiptId)
    || typeof e.contextHash !== 'string' || !/^[a-f0-9]{64}$/.test(e.contextHash)
    || ![e.issuedAt,e.createBefore,e.validUntil].every(canonicalTimestamp)) return false;
  const issued = Date.parse(e.issuedAt);
  // The window rules come from the shared contract, so this cannot drift from
  // the server again.
  return supportedCreateWindow(Date.parse(e.createBefore) - issued) && supportedLiveReviewDuration(Date.parse(e.validUntil)-issued)
    && Array.isArray(e.symbols) && e.symbols.length <= 5 && new Set(e.symbols).size === e.symbols.length
    && e.symbols.every(s => typeof s === 'string' && /^[A-Z][A-Z0-9.-]{0,14}$/.test(s))
    && Array.isArray(e.quotesAsOf) && e.quotesAsOf.length === e.symbols.length
    && e.quotesAsOf.every((q,i) => q && Object.keys(q).sort().join(',') === 'symbol,timestamp' && q.symbol === e.symbols[i]
      // IEX quotes are routinely minutes old for thinner names; the server binds
      // them with the same budget, so a hard-coded 10s here hid valid cards.
      && validTimestamp(q.timestamp) && Date.parse(q.timestamp) >= issued-QUOTE_MAX_AGE_MS && Date.parse(q.timestamp) <= issued+FUTURE_SKEW_MS);
}
function currentTradeEvidence(intent) {
  const e = intent.evidence;
  return validTradeEvidence(e) && tradeIntentSymbols(intent).every(symbol => e.symbols.includes(symbol))
    && Date.parse(e.issuedAt) <= Date.now() && Date.now() < Date.parse(e.validUntil) && Date.now() < Date.parse(intent.expiresAt);
}
function sameTradeEvidence(left, right) {
  if (left == null || right == null) return left == null && right == null;
  return validTradeEvidence(left) && validTradeEvidence(right)
    && ['version','contextReceiptId','contextHash','issuedAt','createBefore','validUntil','sourceVerification'].every(key => left[key] === right[key])
    && left.symbols.length === right.symbols.length && left.symbols.every((s,i) => s === right.symbols[i]
      && left.quotesAsOf[i].symbol === right.quotesAsOf[i].symbol && left.quotesAsOf[i].timestamp === right.quotesAsOf[i].timestamp);
}
function tradeDeadline(intent) {
  const deadlines=[intent.expiresAt];
  if(validTradeEvidence(intent.evidence))deadlines.push(intent.evidence.validUntil);
  if(state.trading?.transition&&intent.policyVersion===state.trading.policyVersion)deadlines.push(state.trading.transition.expiresAt);
  return deadlines.reduce((a,b)=>Date.parse(a)<Date.parse(b)?a:b);
}

const healthComponents = {cron:'Scheduled checks',broker:'Broker',quotes:'Market quotes',calendar:'Trading calendar',research:'Claude research',order:'Order status',reconciliation:'Order reconciliation',requests:'Service requests',push:'Notifications',backup:'Backup monitor',protection:'Short stops',pair_bars:'Pair price history'};
const healthCodes = {OK:'Check passed',UNSPECIFIED:'Check needs attention',CRON_FAILED:'Scheduled check failed',BROKER_UNAVAILABLE:'Broker unavailable',ACCOUNT_BLOCKED:'Broker account is not ready for trading',STALE_CLOCK:'Broker clock is stale',STALE_QUOTE:'Market quote is stale',MARKET_CLOSED:'Market closed; quotes not checked',CALENDAR_UNAVAILABLE:'Trading calendar unavailable',RESEARCH_MISSING:'Research completion missing',RESEARCH_FAILED:'Research run failed',ORDER_UNCERTAIN:'Order outcome is uncertain',ORDER_SUBMITTING_STUCK:'Order submission needs review',RECONCILIATION_FAILED:'Order status could not be reconciled',REQUEST_FAILED:'Service request failed',PUSH_FAILED:'Notification request failed',PUSH_UNAVAILABLE:'Notification service unavailable',NO_SUBSCRIPTIONS:'No notification subscription',BACKUP_MISSING:'Backup monitor heartbeat missing'};
const researchOutcomes = {report_created:'Report saved',no_material_change:'No material change',market_closed:'Market closed',failed:'Run failed'};
Object.assign(healthCodes,{QUOTE_PROVIDER_UNAVAILABLE:'Quote provider unavailable',MONITOR_CAPACITY:'Monitoring storage needs attention',BACKUP_NOT_READY:'Backup notification configuration is not ready',READINESS_BLOCKED:'Required account configuration is blocked',UNVERIFIED:'Previous condition has not been reverified',PROTECTION_UNRESOLVED:'A short is missing its buy-stop',PROTECTION_UNAVAILABLE:'Protective stop monitoring is unavailable'});
Object.assign(healthCodes,{INVALID_TIME:'Data timestamp was invalid',PAGINATION_LIMIT:'Data request was too large',INVALID_RESPONSE:'Data provider response was invalid',MISSING_SYMBOL:'Price history is missing a symbol',DB_ERROR:'Stored data could not be read or written',PROVIDER_UNAVAILABLE:'Data provider unavailable'});
Object.assign(healthCodes,{RESEARCH_NOT_STARTED:'Scheduled research has not started',CONNECTOR_INPUT_REJECTED:'Claude tool request was invalid'});
function healthAction(code) {
  if(['RESEARCH_MISSING','RESEARCH_NOT_STARTED','RESEARCH_FAILED','CONNECTOR_INPUT_REJECTED'].includes(code)) return 'Check the latest run in Claude Scheduled tasks. If Trade Review tools are missing, use Refresh tools list in the connector settings, verify its research permissions, then start a new run of that scheduled task. This app cannot repair Claude permissions or its scheduler.';
  if(['ORDER_UNCERTAIN','ORDER_SUBMITTING_STUCK','RECONCILIATION_FAILED'].includes(code)) return 'Refresh the existing order and check Alpaca before taking another action. Do not create a replacement trade while the original outcome is uncertain.';
  if(['PUSH_FAILED','PUSH_UNAVAILABLE','NO_SUBSCRIPTIONS'].includes(code)) return 'Reopen the Home Screen app, reconnect notifications, and send a test. Check the phone for the alert; provider acceptance alone does not confirm delivery.';
  if(['PROTECTION_UNRESOLVED','PROTECTION_UNAVAILABLE'].includes(code)) return 'Review Short stops and the existing orders in Alpaca. A short may be unprotected.';
  if(['STALE_QUOTE','QUOTE_PROVIDER_UNAVAILABLE'].includes(code)) return 'Wait for a fresh quote and refresh the card. A stale or unavailable quote cannot authorize an order.';
  return null;
}
// A newer server may record a check this page does not know yet. That must cost
// one generic row, never the whole panel. The raw value is validated as a short
// token and is never displayed.
const healthToken = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(value);
const componentLabel = value => Object.hasOwn(healthComponents,value) ? healthComponents[value] : 'Unrecognised check';
const codeLabel = value => Object.hasOwn(healthCodes,value) ? healthCodes[value] : 'Unrecognised result';
const outcomeLabel = value => value === null ? 'Started; completion not recorded' : Object.hasOwn(researchOutcomes,value) ? researchOutcomes[value] : 'Unrecognised outcome';
const healthRowComponents = rows => [...new Set([...Object.keys(healthComponents),...rows.map(row=>row.component)])];
const healthCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000;
const optionalTime = value => value === null || validTimestamp(value);
function validHealth(value) {
  return value && validTimestamp(value.checkedAt) && optionalTime(value.monitoringStartedAt) && typeof value.healthy === 'boolean' && optionalTime(value.lastCronAt)
    && Array.isArray(value.observations) && value.observations.length <= 512 && value.observations.every(row => row && healthToken(row.component)
      && typeof row.ok === 'boolean' && healthToken(row.code) && validTimestamp(row.lastAttemptAt) && optionalTime(row.lastSuccessAt) && healthCount(row.consecutiveFailures))
    && Array.isArray(value.incidents) && value.incidents.length <= 256 && value.incidents.every(row => row && typeof row.id === 'string' && uuid.test(row.id)
      && healthToken(row.kind) && healthToken(row.code) && validTimestamp(row.firstSeenAt) && validTimestamp(row.lastSeenAt)
      && optionalTime(row.resolvedAt) && healthCount(row.notification?.accepted) && healthCount(row.notification?.failed) && row.notification.deliveryConfirmed === false)
    && Array.isArray(value.researchRuns) && value.researchRuns.length <= 100 && value.researchRuns.every(row => row && ['STARTED','COMPLETED','FAILED'].includes(row.status)
      && (row.outcome === null || healthToken(row.outcome)) && validTimestamp(row.startedAt) && optionalTime(row.finishedAt))
    && (value.lastPush === null || (healthCount(value.lastPush?.accepted) && healthCount(value.lastPush.failed) && healthCount(value.lastPush.removed)
      && healthToken(value.lastPush.code) && validTimestamp(value.lastPush.attemptedAt) && value.lastPush.deliveryConfirmed === false));
}
function updateHealthStatus() {
  const h = state.health, age = h ? Date.now()-Date.parse(h.checkedAt) : Infinity;
  const current = state.ready && state.auth?.authenticated && !state.offline && !state.healthError && h && age >= -2000 && age <= 180000;
  const cronCurrent = h?.lastCronAt && Date.now()-Date.parse(h.lastCronAt) >= -2000 && Date.now()-Date.parse(h.lastCronAt) <= 180000;
  $('health-summary').textContent = !state.auth?.authenticated ? 'Sign in to view operational health.' : state.offline ? 'Offline · Health cannot be checked.'
    : !h || state.healthError || !state.ready ? 'Health status unavailable. Refresh to check again.' : !current ? 'Stale health status. Refresh to check again.'
    : h.healthy && cronCurrent && !h.incidents.some(i => i.resolvedAt === null && !i.pending) ? (h.incidents.some(i => i.resolvedAt === null) ? 'Operational checks current · Checking a recent blip.' : 'Operational checks current · No active incident recorded.') : 'Operational checks need attention.';
  $('health-sync').textContent = h ? `Last checked ${readableTime(h.checkedAt)}${current ? '' : ' · May be stale'}` : 'Not checked';
}
function readinessIsFresh() {
  const checkedAt=state.health?.readiness?.checkedAt,age=Date.now()-Date.parse(checkedAt);
  return Boolean(validTimestamp(checkedAt)&&age>=-2000&&age<=180000);
}
// Two history grids, aggregated by the server: research slots by day, and one
// row per service by day. Fetched only while the Status tab is open.
const gridLevels=Object.freeze({ok:['✓','OK'],warn:['!','Minor issue'],bad:['✕','Problem'],none:['–','No data or not applicable']});
const gridTTL=300_000;
const validGridCell=cell=>cell&&Object.hasOwn(gridLevels,cell.level)&&typeof cell.note==='string'&&cell.note.length<=600;
function validStatusGrid(value){
  return Boolean(value&&validTimestamp(value.generatedAt)&&Array.isArray(value.days)&&value.days.length>0&&value.days.length<=14
    &&value.days.every(day=>/^\d{4}-\d{2}-\d{2}$/.test(day))&&Array.isArray(value.slots)&&value.slots.length<=12&&value.slots.every(Number.isInteger)
    &&Array.isArray(value.runs)&&value.runs.length===value.days.length&&value.runs.every(row=>row&&value.days.includes(row.date)&&Array.isArray(row.cells)&&row.cells.length===value.slots.length&&row.cells.every(validGridCell))
    &&Array.isArray(value.services)&&value.services.length<=24&&value.services.every(row=>row&&typeof row.label==='string'&&row.label.length<=60&&Array.isArray(row.cells)&&row.cells.length===value.days.length&&row.cells.every(validGridCell)));
}
async function loadStatusGrid(){
  if(state.activeTab!=='settings'||!state.ready||!state.auth?.authenticated||state.offline||state.gridLoading||Date.now()-(state.gridAt??0)<gridTTL)return;
  const generation=connectivityGeneration;
  state.gridLoading=true;state.gridAt=Date.now();
  try{
    const data=await api('/api/health/grid');
    if(generation!==connectivityGeneration||!state.auth?.authenticated)return;
    if(!validStatusGrid(data))throw new Error('Unverified history');
    state.grid=data;state.gridError=false;
  }catch{if(state.auth?.authenticated){state.gridError=true;state.gridAt=0;}}
  finally{state.gridLoading=false;if(state.auth?.authenticated)renderStatusGrids();}
}
function gridTable(host,title,columns,rows){
  host.append(element('h3','',title));
  const table=element('table','status-grid'),head=element('thead'),headRow=element('tr'),body=element('tbody');
  const detail=element('p','grid-detail','Tap a square to see why.');detail.setAttribute('role','status');
  for(const text of ['',...columns]){const th=element('th','',text);th.setAttribute('scope','col');headRow.append(th);}
  head.append(headRow);
  for(const row of rows){
    const line=element('tr'),label=element('th','',row.label);label.setAttribute('scope','row');line.append(label);
    row.cells.forEach((cell,index)=>{
      const [glyph,name]=gridLevels[cell.level],text=`${row.label}, ${row.context(index)}: ${name}. ${cell.note}`;
      const box=element('td'),button=element('button',`grid-cell level-${cell.level}`,glyph);
      button.type='button';button.setAttribute('title',text);button.setAttribute('aria-label',text);
      button.addEventListener('click',()=>{detail.textContent=text;});
      box.append(button);line.append(box);
    });
    body.append(line);
  }
  table.append(head,body);
  const scroll=element('div','grid-scroll');scroll.append(table);
  host.append(scroll,detail);
}
function renderStatusGrids(){
  const runs=$('research-grid'),services=$('service-grid');
  const grid=state.auth?.authenticated?state.grid:null;
  // Rebuilding unchanged grids would drop the tapped detail and keyboard focus.
  const key=grid?`${grid.generatedAt}|${Boolean(state.gridError)}`:`none|${Boolean(state.gridError&&state.auth?.authenticated)}`;
  if(state.gridRendered===key)return;
  state.gridRendered=key;
  runs.replaceChildren();services.replaceChildren();
  if(!grid){
    if(state.gridError&&state.auth?.authenticated)runs.append(element('p','tiny-note','Run history is unavailable. Refresh to try again.'));
    return;
  }
  const short=date=>date.slice(5);
  gridTable(runs,'Did each slot reach the server?',grid.slots.map(String),
    grid.runs.map(row=>({label:short(row.date),cells:row.cells,context:index=>`${grid.slots[index]}:00 ET`})));
  const legend=element('ul','grid-key');
  for(const [level,text] of [['ok','Full run or no issues'],['warn','Minor issue or recovered'],['bad','Missed, failed or outage'],['none','Not due, closed or no data']]){
    const item=element('li');item.append(element('span',`grid-swatch level-${level}`,gridLevels[level][0]),element('span','',text));legend.append(item);
  }
  runs.append(legend,element('p','tiny-note','Eastern slot hours. A full run saved a report from at least 4 loaded sources with none unavailable.'));
  // Newest first, so today is visible before a narrow screen scrolls.
  gridTable(services,'Services by day',grid.days.map(short),
    grid.services.map(row=>({label:row.label,cells:row.cells,context:index=>short(grid.days[index])})));
  if(state.gridError)services.append(element('p','tiny-note','The latest refresh failed; these grids may be out of date.'));
}
// Component status belongs on the screen, not inside a disclosure: "is anything
// broken right now" is the question this tab exists to answer.
function renderHealthComponents(){
  const host=$('health-components');host.replaceChildren();
  const h=state.health;
  if(!state.auth?.authenticated||!h)return;
  for(const component of healthRowComponents(h.observations)){
    const row=h.observations.filter(entry=>entry.component===component)
      .sort((a,b)=>Number(a.ok)-Number(b.ok)||Date.parse(b.lastAttemptAt)-Date.parse(a.lastAttemptAt))[0];
    if(!row)continue;
    const tile=element('div',`health-tile ${row.ok?'is-ok':row.pending?'is-pending':'is-bad'}`);
    tile.append(element('p','health-tile-name',componentLabel(component)));
    tile.append(element('p','health-tile-state',!row.ok&&row.pending?'Checking…':codeLabel(row.code)));
    tile.append(element('p','health-tile-when',row.lastSuccessAt?`Last success ${readableTime(row.lastSuccessAt)}`:'No success recorded'));
    host.append(tile);
  }
  if(!host.children.length)host.append(element('p','tiny-note','No component observations have been recorded yet.'));
}
function renderHealth() {
  updateHealthStatus();
  state.renderedReadinessFresh=readinessIsFresh();
  const target = $('health-details'); target.replaceChildren();
  const h = state.health;
  renderHealthComponents();
  renderStatusGrids();
  if (!state.auth?.authenticated || !h) return;
  if (requestedHealthId && uuid.test(requestedHealthId)) $('health-history').open = true;
  target.append(element('p','tiny-note',`Status retrieved ${h.checkedAt}. Last scheduled check completed ${h.lastCronAt || 'not recorded'}.`));
  // Only incidents that still need attention are listed. A blip that resolved
  // itself is not news; showing it buried the items that do need action. A
  // deep-linked incident stays visible even once resolved so tapping its
  // notification never lands on an empty panel.
  const active = h.incidents.filter(row => row.resolvedAt === null || row.id === requestedHealthId);
  const incidents = [...active].sort((a,b) => a.id === requestedHealthId ? -1 : b.id === requestedHealthId ? 1 : Number(a.resolvedAt !== null)-Number(b.resolvedAt !== null));
  for (const row of incidents.slice(0,10)) {
    const item = element('div','health-incident'+(row.id === requestedHealthId ? ' highlight' : ''));
    item.append(element('p','',`${componentLabel(row.kind)} · ${codeLabel(row.code)} · ${row.resolvedAt ? 'Recovered' : row.pending ? 'Checking…' : 'Needs attention'}`),
      element('p','tiny-note',`First recorded ${readableTime(row.firstSeenAt)} · Last observed ${readableTime(row.lastSeenAt)}${row.resolvedAt ? ` · Recovery recorded ${readableTime(row.resolvedAt)}` : ''}.`));
    const action=healthAction(row.code);if(!row.resolvedAt&&action)item.append(element('p','tiny-note',action));
    target.append(item);
  }
  if (incidents.length > 10) target.append(element('p','tiny-note',`${incidents.length-10} additional incident records are not shown.`));
  else if (!incidents.length) target.append(element('p','tiny-note','No incident needs attention. Self-recovered checks are not listed.'));
  if (requestedHealthId && (!uuid.test(requestedHealthId) || !h.incidents.some(row => row.id === requestedHealthId))) target.append(element('p','tiny-note','This linked alert is unavailable. Current saved health status is shown.'));
  const observations = element('ul','health-observations');
  for (const component of healthRowComponents(h.observations)) {
    const row = h.observations.filter(row => row.component === component).sort((a,b) => Number(a.ok)-Number(b.ok)||Date.parse(b.lastAttemptAt)-Date.parse(a.lastAttemptAt))[0];
    if (row) observations.append(element('li','',`${componentLabel(component)}: ${codeLabel(row.code)} · Last attempt ${readableTime(row.lastAttemptAt)} · Last success ${row.lastSuccessAt ? readableTime(row.lastSuccessAt) : 'not recorded'}.`));
  }
  target.append(observations);
  if (h.researchRuns.length) {
    target.append(element('h3','health-subheading','Recent research receipts'));
    for (const row of h.researchRuns.slice(0,5)) target.append(element('p','tiny-note',`${outcomeLabel(row.outcome)} · Started ${readableTime(row.startedAt)}${row.finishedAt ? ` · Finished ${readableTime(row.finishedAt)}` : ''}.`));
  }
  if (h.lastPush) target.append(element('p','tiny-note',`Last push attempt ${readableTime(h.lastPush.attemptedAt)}: ${codeLabel(h.lastPush.code)}; accepted ${h.lastPush.accepted}, failed ${h.lastPush.failed}, removed ${h.lastPush.removed}. Device delivery unconfirmed.`));
  else target.append(element('p','tiny-note','No push attempt recorded. Device delivery unconfirmed.'));
  if(h.observationsTruncated===true)target.append(element('p','tiny-note','Showing a bounded selection of checks, with failures first. Older successful checks are omitted.'));
  if(h.readiness&&typeof h.readiness==='object'){
    const readinessFresh=state.renderedReadinessFresh;
    if(!readinessFresh)target.append(element('p','tiny-note','Account configuration has not been verified recently. Refreshing this page alone does not reverify it.'));
    for(const [key,label] of readinessFresh?[['accountEligible','Broker account'],['cashOnlyConfiguration','Account settings'],['ownerActivated','Owner activation'],['claudeDraftsEnabled','Claude draft access'],['executionConfigured','Execution configuration']]:[]){
      const value=h.readiness[key];if(typeof value==='boolean')target.append(element('p','tiny-note',`${label}: ${value?'ready':'not ready'}.`));
    }
    target.append(element('p','tiny-note','Claude schedule and tool-permission settings live outside this service. Missing research completion is monitored; infrastructure health alone does not verify those settings.'));
  }
}

function validTransition(value){
  return value&&value.active===true&&boundedText(value.id,100)&&typeof value.inventoryHash==='string'&&/^[a-f0-9]{64}$/.test(value.inventoryHash)
    &&canonicalTimestamp(value.activatedAt)&&canonicalTimestamp(value.expiresAt)&&Date.parse(value.activatedAt)<Date.parse(value.expiresAt);
}
function currentTradingPolicy(){return !state.trading?.transition||Date.now()<Date.parse(state.trading.transition.expiresAt);}

// Shorting state is four booleans and the two owner limits. Absent on an older
// server; anything else malformed hides trading rather than guess.
function validShortingStatus(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && ['activated', 'brokerEnabled', 'configured', 'enabled'].every(key => typeof value[key] === 'boolean')
    && Number.isFinite(value.grossPercent) && value.grossPercent > 0 && value.grossPercent <= 100
    && Number.isFinite(value.minimumEquity) && value.minimumEquity >= 2000
    && (!value.enabled || (value.activated && value.brokerEnabled && value.configured));
}

function validTrading(value) {
  return value && typeof value.configured === 'boolean' && typeof value.enabled === 'boolean' && value.mode === 'live'
    && boundedText(value.accountLabel, 120) && boundedText(value.policyVersion, 100)
    && (value.transition===undefined||(validTransition(value.transition)&&['dailyTurnoverPercent','slicePercent','minIntervalMinutes'].every(k=>Number.isFinite(value.limits?.[k]))))
    && withinTurnoverCeiling(value.limits?.dailyTurnoverPercent)
    && ['slicePercent','minIntervalMinutes'].every(k=>value.limits?.[k]===undefined||(Number.isFinite(value.limits[k])&&(k==='minIntervalMinutes'?value.limits[k]>=0:value.limits[k]>0)&&value.limits[k]<=100))
    && typeof value.requiresCashOnlyActivation === 'boolean'
    && (value.shorting === undefined || validShortingStatus(value.shorting))
    && (value.claudeDraftsEnabled === undefined || typeof value.claudeDraftsEnabled === 'boolean')
    && ['paused','monitoringReady','executionDiscrepancy','protectionReady'].every(key=>value[key]===undefined||typeof value[key]==='boolean')
    && (value.unresolvedProtection===undefined||healthCount(value.unresolvedProtection))
    && (!value.enabled || (value.configured && !value.requiresCashOnlyActivation))
    && Array.isArray(value.blockReasons) && value.blockReasons.length <= 20 && value.blockReasons.every(reason => boundedText(reason, 300))
    && typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt))
    && ['grossPercent', 'namePercent', 'sectorPercent'].every(key => Number.isFinite(value.limits?.[key]) && value.limits[key] > 0 && value.limits[key] <= 100);
}

// A protect-a-holding card: a stop over shares the account already owns, with
// no order and no cash. This app refuses to display a card it cannot fully
// verify, so a card shape the client does not know is a card the owner never
// sees -- which for protection would mean the capability silently not existing.
const protectIntent = intent => intent?.payload?.protect !== undefined;
const tradeIntentSymbol = intent => protectIntent(intent) ? intent.payload.protect.symbol : intent?.payload?.order?.symbol;
// An exit pair sells at the target or the stop, whichever comes first. Either
// kind of card can carry one, in its own field.
const tradeIntentSymbols = intent => pairIntent(intent) ? pairSymbols(intent.payload) : [tradeIntentSymbol(intent)];
const protectPlan = intent => protectIntent(intent) ? intent.payload.protect : intent?.payload?.protection;
function validProtectPlan(payload) {
  const p = payload?.protect, keys = p ? Object.keys(p) : [];
  return Boolean(p) && keys.length >= 5 && keys.length <= 6
    && typeof p.symbol === 'string' && /^[A-Z][A-Z0-9.\-]{0,14}$/.test(p.symbol)
    && typeof p.qty === 'string' && /^[1-9]\d{0,8}$/.test(p.qty)
    && tradePrice(p.stopPrice) && p.timeInForce === 'gtc' && p.extendedHours === false
    && (keys.length === 5 || (p.takeProfitPrice !== undefined && tradePrice(p.takeProfitPrice) && Number(p.takeProfitPrice) > Number(p.stopPrice)));
}
function validReviewedText(payload) {
  return boundedText(payload?.rationale, 4000) && boundedText(payload.risk, 2000)
    && Array.isArray(payload.sources) && payload.sources.length >= 1 && payload.sources.length <= 12
    && payload.sources.every(source => source && boundedText(source.title, 160) && boundedText(source.url, 2048) && safeSourceURL(source.url)
      && (source.publishedAt === undefined || validTimestamp(source.publishedAt)));
}
// A short sells shares the account does not own; a cover buys them back. For
// prices and cash a cover behaves like a buy and a short like a sell.
const SIDE_LABELS={buy:'Buy',sell:'Sell',short:'Short',cover:'Cover'};
const sideLabel=side=>SIDE_LABELS[side]??'Order';
const buysShares=side=>side==='buy'||side==='cover';
const isShortSide=side=>side==='short'||side==='cover';

// ---- Pair trades -----------------------------------------------------------
// A pair parent is ONE card for two orders: `pair` replaces `order`. The owner
// approves it once; the server derives two ordinary child orders, already
// approved, and sends the second only after the first has fully filled.
const pairIntent = intent => intent?.payload?.pair !== undefined;
const PAIR_SYMBOL_RE = /^[A-Z][A-Z0-9.\-]{0,14}$/;
const pairSymbols = payload => payload.pair.legs.map(leg => leg.order.symbol);
function validPairLeg(leg, side, stopped, timeInForce) {
  const o = leg?.order;
  if (!o || typeof o.symbol !== 'string' || !PAIR_SYMBOL_RE.test(o.symbol) || o.side !== side || !tradeQuantity(o.qty) || !tradePrice(o.limitPrice) || o.timeInForce !== timeInForce) return false;
  if ((side === 'short' || side === 'cover') && !/^[1-9]\d*$/.test(o.qty)) return false;
  if (!stopped) return leg.protection === undefined;
  const p = leg.protection;
  return Boolean(p) && p.type === 'stop' && p.timeInForce === 'gtc' && p.extendedHours === false && tradePrice(p.stopPrice) && Number(p.stopPrice) > Number(o.limitPrice);
}
function validPairPayload(payload) {
  const pair = payload?.pair;
  if (!pair || payload.order !== undefined || payload.protect !== undefined || payload.protection !== undefined || payload.restUntil !== undefined || payload.pairLeg !== undefined) return false;
  if (pair.kind !== 'entry' && pair.kind !== 'exit') return false;
  if (typeof pair.watchlistId !== 'string' || !/^[A-Z][A-Z0-9.\-]{0,14}-[A-Z][A-Z0-9.\-]{0,14}$/.test(pair.watchlistId)) return false;
  if (pair.signal !== undefined && !(typeof pair.signal.z === 'string' && /^-?\d{1,3}(?:\.\d{1,4})?$/.test(pair.signal.z) && validTimestamp(pair.signal.asOf))) return false;
  if (pair.kind === 'entry' && pair.signal === undefined) return false;
  if (!Array.isArray(pair.legs) || pair.legs.length !== 2) return false;
  const entering = pair.kind === 'entry', [l1, l2] = pair.legs;
  return validPairLeg(l1, entering ? 'short' : 'cover', entering, 'ioc') && validPairLeg(l2, entering ? 'buy' : 'sell', false, 'day')
    && l1.order.symbol !== l2.order.symbol && validReviewedText(payload);
}
function validPairLegTag(tag) {
  return tag === undefined || (tag !== null && typeof tag === 'object' && Object.keys(tag).sort().join(',') === 'leg,pairId,parentHash'
    && (tag.leg === 1 || tag.leg === 2) && typeof tag.pairId === 'string' && uuid.test(tag.pairId) && typeof tag.parentHash === 'string' && /^[a-f\d]{64}$/i.test(tag.parentHash));
}
const pairLegTag = intent => intent?.payload?.pairLeg ?? null;
function samePairPayload(left, right) {
  const a = left.pair, b = right.pair;
  return a.kind === b.kind && a.watchlistId === b.watchlistId && a.signal?.z === b.signal?.z && a.signal?.asOf === b.signal?.asOf
    && a.legs.every((leg, i) => ['symbol', 'side', 'qty', 'limitPrice', 'timeInForce'].every(key => leg.order[key] === b.legs[i].order[key])
      && ['type', 'stopPrice', 'timeInForce', 'extendedHours'].every(key => leg.protection?.[key] === b.legs[i].protection?.[key]));
}
// Plain-English text for refusal codes. Anything not listed falls back to the
// code itself, lower-cased, so a new server code is still readable.
const REFUSAL_TEXT = Object.freeze({
  PAIR_UNVERIFIED: 'The pair could not be verified, so the buy leg was not sent.',
  PAIR_LEG1_UNFILLED: "Short leg hadn't filled yet, so the buy leg was not sent.",
  PAIR_LEG1_INCOMPLETE: "Short leg didn't fully fill, so the buy leg was not sent.",
  PAIR_STOP_PENDING: 'Short filled — placing its protective stop before the buy leg is sent',
  PAIR_EXIT_STOP_LIVE: "Cancel the short's protective stop first, then approve the close",
  PAIR_PARENT_MISMATCH: "This leg doesn't match the pair you approved, so it was not sent.",
  PAIR_SYMBOL: "This symbol isn't one of the two on the pair watchlist, so it was not sent.",
  PAIR_SYMBOL_HELD: 'You already hold or have an order in one of these symbols outside the pair, so it was not sent.',
  SWING_LIMIT: 'Too many swing positions are already open, so this one was not sent.',
  PAIR_SLEEVE_LIMIT: "Pair trades are already at their share of the account, so this one was not sent."
});
// Broker-reserved shares: name the tap and the holding.
const RESERVED_TEXT = Object.freeze({
  PROTECTED_POSITION: symbol => `An open order or stop at Alpaca holds ${symbol}. For a stop, open the ${symbol} holding and tap "Cancel this stop" (or "Cancel this broker stop"); for a resting order, cancel it on its card. Then send this again.`,
  INSUFFICIENT_SHARES: symbol => `Not enough free ${symbol} shares. If a stop reserves them, open the ${symbol} holding and tap "Cancel this stop" (or "Cancel this broker stop"), then send this again.`,
  PAIR_EXIT_STOP_LIVE: symbol => `Open the ${symbol} holding, tap "Cancel this stop", then approve the close again.`
});
const reasonLabel = (code, intent) => {
  const symbol = intent?.payload?.order?.symbol ?? intent?.payload?.pair?.legs?.[0]?.order?.symbol;
  if (symbol && RESERVED_TEXT[code]) return RESERVED_TEXT[code](symbol);
  return REFUSAL_TEXT[code] ?? code.toLowerCase().replaceAll('_', ' ');
};
const zMeaning = z => {
  const n = Math.abs(Number(z));
  return Number.isFinite(n) ? `Spread is ${n.toFixed(1)} standard deviations wide; bet is it narrows` : 'Spread is unusually wide; bet is it narrows';
};

function validTradePayload(payload) {
  if (payload?.pair !== undefined) return validPairPayload(payload);
  // A card is one kind or the other. A protect card carrying an order, or an
  // order card carrying a protect block, is rejected rather than read as
  // whichever half happens to validate.
  if (payload?.protect !== undefined) {
    return validReviewedText(payload) && validProtectPlan(payload)
      && payload.order === undefined && payload.protection === undefined && payload.restUntil === undefined;
  }
  const order = payload?.order;
  return order && typeof order.symbol === 'string' && /^[A-Z][A-Z0-9.\-]{0,14}$/.test(order.symbol)
    && ['buy', 'sell', 'short', 'cover'].includes(order.side) && tradeQuantity(order.qty) && tradePrice(order.limitPrice)
    && (['day', 'gtc'].includes(order.timeInForce) || (order.timeInForce === 'ioc' && payload.pairLeg?.leg === 1 && isShortSide(order.side)))
    && (order.timeInForce === 'gtc' ? validTimestamp(payload.restUntil) : payload.restUntil === undefined)
    // Shorts and covers are same-session whole shares, and a short always
    // carries its buy-stop while a cover never carries one.
    && (!isShortSide(order.side) || (['day', 'ioc'].includes(order.timeInForce) && /^[1-9]\d*$/.test(order.qty)))
    && (order.side === 'short' ? validTradeProtection(payload) : order.side === 'cover' ? payload.protection === undefined : true)
    && (payload.protection === undefined || validTradeProtection(payload))
    && validPairLegTag(payload.pairLeg)
    && validReviewedText(payload);
}

function validTradeProtection(payload) {
  const p=payload?.protection;
  const keys=p?Object.keys(p):[];
  if(payload?.order?.side==='short')
    // A short's stop sits ABOVE the entry, at least 2% above it, and has no target.
    return /^[1-9]\d*$/.test(payload.order.qty) && p && keys.length===4 && p.type==='stop' && p.timeInForce==='gtc' && p.extendedHours===false
      && tradePrice(p.stopPrice) && Number(p.stopPrice)>=Number(payload.order.limitPrice)*1.02;
  return payload?.order?.side==='buy' && /^[1-9]\d*$/.test(payload.order.qty)
    && p && keys.length>=4 && keys.length<=5 && p.type==='stop' && p.timeInForce==='gtc' && p.extendedHours===false
    && tradePrice(p.stopPrice) && Number(p.stopPrice)<Number(payload.order.limitPrice)
    && (keys.length===4 || (p.takeProfitPrice!==undefined && tradePrice(p.takeProfitPrice) && Number(p.takeProfitPrice)>Number(payload.order.limitPrice)));
}
// An exit pair sells at the target or the stop, whichever the market reaches
// first, with no further approval. The card has to say so in those words.
const exitPair=intent=>protectPlan(intent)?.takeProfitPrice!==undefined;
function validManualPayload(payload){
 const order=payload?.order;
 return order&&typeof order.symbol==='string'&&/^[A-Z][A-Z0-9.\-]{0,14}$/.test(order.symbol)
  && ['buy','sell','short','cover'].includes(order.side)&&tradeQuantity(order.qty)&&tradePrice(order.limitPrice)&&order.timeInForce==='day'
  && (order.side==='short'?validTradeProtection(payload):payload.protection===undefined||order.side==='buy'&&validTradeProtection(payload))
  && (!isShortSide(order.side)||/^[1-9]\d*$/.test(order.qty));
}
const stopsMandated=()=>state.protection?.automaticNewPositionProtection!==false;
function approvedProtectionTerms(intent){
 if(pairIntent(intent))return validPairPayload(intent.payload);
 if(protectIntent(intent))return validProtectPlan(intent.payload);
 if(intent.payload.order.side==='short')return validTradeProtection(intent.payload);
 if(intent.payload.order.side!=='buy')return true;
 // Only a short needs a stop. A stop that IS present is checked in full.
 if(intent.payload.protection===undefined)return true;
 return validTradeProtection(intent.payload);
}

// Why Approve is unavailable, in the owner's words. A silently greyed button
// with no stated cause is indistinguishable from a broken app.
function approveBlockReason(intent){
 if(!state.ready)return 'The app is still loading.';
 if(state.offline)return 'You are offline.';
 if(state.tradeError)return state.tradeError;
 if(state.busy||state.loading||state.authBusy)return 'Another action is still in progress.';
 if(!state.trading?.configured)return 'Live trading is not configured.';
 if(!currentTradingPolicy())return 'The temporary trading policy has expired.';
 if(intent.policyVersion!==state.trading.policyVersion)return 'Trading rules changed after this card was created, so it can only be declined.';
 if(!state.trading.enabled)return state.trading.blockReasons?.length?`Live submissions are blocked: ${state.trading.blockReasons.join(' ')}`:'Live submissions are blocked.';
 if(!approvedProtectionTerms(intent))return protectIntent(intent)
  ?'The reviewed protective stop terms on this card are not valid.'
  :'The reviewed protective stop terms are not valid for this buy.';
 const expiry=restingExpiryBlockReason(intent);if(expiry)return expiry;
 if(!currentTradeEvidence(intent)){
  const e=intent.evidence;
  if(!e)return 'This card has no market-context proof, so it cannot be approved.';
  if(!validTradeEvidence(e))return 'The market-context proof on this card could not be verified by this app version.';
  if(!tradeIntentSymbols(intent).every(symbol=>e.symbols.includes(symbol)))return 'The market-context proof does not cover both symbols.';
  return 'The market context backing this card has expired.';
 }
 return null;
}
// The market numbers a quote refusal was decided on. Deliberately NOT part of
// validTradeIntent: a value that fails this check is dropped from the display,
// never allowed to fail the card. Raising a server limit and letting it fail
// client validation is how every proposal got hidden in the browser before.
const REFUSAL_DETAIL = /^(?:bid \d{1,9}\.\d{2} ask \d{1,9}\.\d{2}|limit \d{1,9}\.\d{2} (?:bid|ask) \d{1,9}\.\d{2})$/;
function appendRefusalNumbers(main, intent) {
  if (typeof intent.reasonDetail === 'string' && REFUSAL_DETAIL.test(intent.reasonDetail))
    main.append(element('p', 'tiny-note', `Observed at the refusal: ${intent.reasonDetail}.`));
}

function validTradeIntent(intent) {
  return intent && typeof intent.id === 'string' && uuid.test(intent.id) && intent.mode === 'live' && tradeStates.has(intent.state)
    && (intent.resting === undefined || intent.resting === restingIntent(intent))
    && (intent.restUntil == null || (validTimestamp(intent.restUntil) && restingIntent(intent)))
    && typeof intent.payloadHash === 'string' && /^[a-f\d]{64}$/i.test(intent.payloadHash) && boundedText(intent.policyVersion, 100)
    && ['createdAt', 'expiresAt', 'updatedAt'].every(key => typeof intent[key] === 'string' && Number.isFinite(Date.parse(intent[key])))
    && validTradePayload(intent.payload) && (intent.evidence == null || validTradeEvidence(intent.evidence)) && Number.isFinite(intent.filledQty) && intent.filledQty >= 0
    // A protect card is not an order and can never fill: any filled quantity on
    // one means the row is not what it claims to be.
    && (pairIntent(intent) ? true
      : protectIntent(intent)
      ? intent.filledQty === 0 && !['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED'].includes(intent.state)
      : intent.filledQty <= Number(intent.payload.order.qty)
        && (intent.state !== 'FILLED' || intent.filledQty === Number(intent.payload.order.qty)));
}

function sameTradePayload(left, right) {
  return sameManualOrder(left,right)
    && left.rationale === right.rationale && left.risk === right.risk && left.sources.length === right.sources.length
    && left.sources.every((source, index) => ['title', 'url', 'publishedAt'].every(key => source[key] === right.sources[index][key]));
}
function sameManualOrder(left,right){
 // The two kinds are only ever equal to their own kind, and every approved term
 // is compared: this is what stops an approval binding terms the owner was not
 // looking at when they tapped.
 if((left.pair!==undefined)!==(right.pair!==undefined))return false;
 if(left.pair!==undefined)return samePairPayload(left,right);
 if((left.protect!==undefined)!==(right.protect!==undefined))return false;
 if(left.protect!==undefined){
  return ['symbol','qty','stopPrice','timeInForce','extendedHours','takeProfitPrice']
   .every(key=>left.protect[key]===right.protect[key]);
 }
 return ['symbol','side','qty','limitPrice','timeInForce'].every(key=>left.order[key]===right.order[key])
  && left.restUntil===right.restUntil
  && ['type','stopPrice','timeInForce','extendedHours','takeProfitPrice'].every(key=>left.protection?.[key]===right.protection?.[key]);
}
// A resting card is one the broker will hold across sessions. Nothing else
// about review changes, so this is the only place the distinction is drawn.
const restingIntent=intent=>intent?.payload?.order?.timeInForce==='gtc';
const RESTING_MAX_DAYS=10;
// The server measures the ten days from the moment it writes the approval, a
// little after the owner taps. The margin keeps a deliberate "latest possible"
// choice from being refused for arriving a second late.
const restingLatest=()=>Date.now()+RESTING_MAX_DAYS*86400000-300000;
function restingLocalValue(iso){
 const at=Date.parse(iso);
 if(!Number.isFinite(at))return '';
 const local=new Date(at-new Date(at).getTimezoneOffset()*60000);
 return local.toISOString().slice(0,16);
}
function restingChosenInstant(intent){
 const field=document.getElementById(`rest-until-${intent.id}`);
 const raw=field?.value;
 if(!raw)return null;
 const at=Date.parse(raw);
 if(!Number.isFinite(at))return null;
 return new Date(Math.floor(at/1000)*1000).toISOString();
}
function restingExpiryBlockReason(intent){
 if(!restingIntent(intent))return null;
 const chosen=restingChosenInstant(intent);
 if(chosen===null)return 'Set a resting expiry date and time before approving.';
 const at=Date.parse(chosen);
 if(at<=Date.now())return 'The resting expiry must be in the future.';
 if(at>restingLatest())return `A resting order cannot last more than ${RESTING_MAX_DAYS} days.`;
 return null;
}

function tradeStatus(intent) {
  return intent.state === 'PENDING' && Date.parse(tradeDeadline(intent)) <= Date.now() ? 'EXPIRED' : intent.state;
}

function missingOrderAudit(audit) {
  const observation = audit?.observation;
  return audit?.discrepancy === true && observation?.kind === 'missing' && observation.code === 'ORDER_NOT_FOUND'
    && Object.keys(observation).sort().join(',') === 'code,kind';
}

// A locally blocked card is closed and immutable. Retrying means preparing a
// NEW review from the same terms, repriced off the market AS IT IS WHEN THE
// OWNER TAPS; it never resubmits the old order, and nothing is created or sent
// until the owner presses the ticket's own create button and then approves the
// new card with the normal tap. The previous limit is only a starting point.
//
// Why this used to do nothing. It reused the display refresh (loadQuotes), which
// serves a quote cached for up to 15 seconds, returns at once while another
// fetch is in flight (leaving no data), and swallows every failure -- so a miss
// read as "no live quote" and the refused limit stayed. It also returned
// silently when the desk was busy, never looked at the quote's age, and left a
// second tap with only a toast while the first retry still sat in the ticket.
// Now it makes its own uncached read of the owner-only quotes route, and every
// refusal says why.
const RETRY_MIN_SHORT_STOP_PERCENT=2;
// ceil-to-cent(ask x 1.01) for a buy or cover, floor-to-cent(bid x 0.99) for a
// sell or short. Rounding is in the direction that keeps the limit marketable.
function retryLimit(side,bid,ask){
  const buy=buysShares(side),touch=buy?ask:bid;
  if(!Number.isFinite(touch)||touch<=0)return null;
  // Settle float noise (100.10 x 100 x 1.01) before rounding in cents.
  const cents=Math.round(touch*100*(buy?1+LIMIT_BUFFER_PERCENT/100:1-LIMIT_BUFFER_PERCENT/100)*1e6)/1e6;
  const rounded=(buy?Math.ceil(cents):Math.floor(cents))/100;
  return rounded>0?rounded.toFixed(2):null;
}
// A short's buy-stop stays at least 2% above the new limit, and keeps the
// original stop-to-limit distance when that was wider. The approval check also
// needs it strictly above the current ask, so that is enforced here too.
function retryShortStop(oldLimit,oldStop,newLimit,ask){
  const old=Number(oldStop)/Number(oldLimit)-1;
  const pct=Math.max(RETRY_MIN_SHORT_STOP_PERCENT/100,Number.isFinite(old)?old:0);
  let cents=Math.ceil(Math.round(Number(newLimit)*100*(1+pct)*1e6)/1e6);
  if(cents<=Math.floor(Math.round(ask*100*1e6)/1e6))cents=Math.floor(Math.round(ask*100*1e6)/1e6)+1;
  return (cents/100).toFixed(2);
}
// One uncached read of the live book for one symbol, or a plain-English reason
// it cannot be used. Missing, crossed and stale quotes are all refused.
async function readLiveQuoteNow(symbol){
  let data;
  try{data=await api('/api/quotes?symbols='+encodeURIComponent(symbol));}
  catch(error){return {reason:`The live quote could not be read (${error.message||'request failed'}).`};}
  if(!validTimestamp(data?.checkedAt)||!data.quotes||typeof data.quotes!=='object')return {reason:'The live quote response could not be verified.'};
  const quote=data.quotes[symbol];
  if(!quote||quote.status!=='available')return {reason:`No live quote is available for ${symbol} right now.`};
  const bid=Number(quote.bid),ask=Number(quote.ask);
  if(!displayAmount(quote.bid)||!displayAmount(quote.ask)||!(bid>0)||!(ask>0))return {reason:`The ${symbol} quote is missing a bid or ask.`};
  if(ask<bid)return {reason:`The ${symbol} quote is crossed (bid ${usd(quote.bid)} above ask ${usd(quote.ask)}), so it cannot be used to price an order.`};
  if(!validTimestamp(quote.observedAt))return {reason:`The ${symbol} quote has no valid timestamp.`};
  const age=Date.parse(data.checkedAt)-Date.parse(quote.observedAt);
  if(!(age>=-FUTURE_SKEW_MS)||age>QUOTE_MAX_AGE_MS)return {reason:`The ${symbol} quote is ${Math.round(age/60000)} minutes old, older than the ${QUOTE_MAX_AGE_MS/60000}-minute limit, so it cannot be used to price an order.`};
  return {bid,ask,quote,data};
}
let retryInFlight=false;
async function retryBlockedTrade(intent){
  if(pairLegTag(intent)||pairIntent(intent))return;
  if(retryInFlight)return;
  if(!tradeAvailable()||state.busy||state.loading||state.authBusy){notify('The desk is busy refreshing. Try again in a moment.',true);return;}
  goTo('proposals');$('trade-ticket').open=true;
  if(tradeFields.some(field=>$('trade-'+field).value.trim())){notify('Your unsaved ticket is still here. Clear it before preparing a different order.',true);return;}
  const order=intent.payload.order,source=intent.payload.sources?.[0];
  retryInFlight=true;
  try{
    notify('Reading the live quote…');
    const live=await readLiveQuoteNow(order.symbol);
    if(!state.auth?.authenticated)return;
    if(live.reason){notify(`Retry not prepared: ${live.reason} Nothing was sent. Try again, or set a limit by hand.`,true);return;}
    if(tradeFields.some(field=>$('trade-'+field).value.trim())){notify('Your ticket changed while the quote was read, so it was left alone. Nothing was sent.',true);return;}
    const repriced=retryLimit(order.side,live.bid,live.ask);
    if(!repriced){notify(`Retry not prepared: no usable ${buysShares(order.side)?'ask':'bid'} to price from. Nothing was sent.`,true);return;}
    const oldStop=intent.payload.protection?.stopPrice;
    let stop='',stopNote='';
    if(order.side==='short'){
      stop=Number.isFinite(Number(oldStop))&&Number(oldStop)>0?retryShortStop(order.limitPrice,oldStop,repriced,live.ask):retryShortStop(repriced,repriced,repriced,live.ask);
      stopNote=` Your buy-stop was recomputed to ${usd(stop)}, at least 2% above the new limit and above the ask.`;
    }else if(order.side==='buy'&&oldStop!==undefined&&stopsMandated()){
      stop=oldStop;
      const value=Number(oldStop);
      if(value>=live.bid||value>Number(repriced)*0.98)stopNote=` Your ${usd(oldStop)} stop is no longer below the bid and at least 2% below the new limit, so lower or clear it before creating this.`;
    }
    $('trade-symbol').value=order.symbol;$('trade-side').value=order.side;$('trade-qty').value=order.qty;
    $('trade-limit').value=repriced;$('trade-stop').value=stop;
    $('trade-analysis-reason').value=intent.payload.rationale??'';
    $('trade-analysis-risk').value=intent.payload.risk??'';
    if(source){$('trade-analysis-source-title').value=source.title??'';$('trade-analysis-source-url').value=source.url??'';}
    // Show the book this price came from, not whatever the display refresh last cached.
    const shown={...(state.quotes?.data?.quotes??{}),[order.symbol]:live.quote};
    const wanted=pendingQuoteSymbols();
    state.quotes={key:wanted.join(','),requestedAt:wanted.every(name=>shown[name])?Date.now():0,data:{...live.data,quotes:shown}};
    renderTicketPreview();renderTicketQuote();$('trade-limit').focus();$('trade-limit').select?.();
    notify(`Fresh ${order.side} review prepared for ${order.qty} ${order.symbol}, repriced to ${usd(repriced)} off the live ${buysShares(order.side)?'ask':'bid'} ${usd(buysShares(order.side)?live.quote.ask:live.quote.bid)} read just now.`
      +stopNote+' Nothing has been sent: create the review, then approve it with your normal tap.',Boolean(stopNote)&&order.side!=='short');
  }finally{retryInFlight=false;}
}
function localPreflightRecord(intent) {
  // This held a third copy of the reason list, and a shorter one than the
  // server's -- it never had the two resting reasons at all. A refusal off the
  // list rendered no acknowledge control, so the owner could not clear a block
  // the server had raised. Same structural rule as the server now.
  return localPreflightRejection(intent);
}

function verifiedNoSubmissionAudit(audit) {
  const observation = audit?.observation;
  return audit?.discrepancy === false && canonicalTimestamp(audit.checkedAt)
    && observation?.kind === 'not_submitted' && observation.code === 'LOCAL_PREFLIGHT_REJECTED'
    && typeof observation.reason === 'string' && PREFLIGHT_REJECTIONS.includes(observation.reason)
    && Object.keys(observation).sort().join(',') === 'code,kind,reason';
}

function canAcknowledgeNoSubmission(intent) {
  const proof = state.noSubmissionProofs?.[intent.id];
  const age = Date.now() - Date.parse(proof?.audit?.checkedAt);
  return localPreflightRecord(intent) && missingOrderAudit(state.orderAudits?.[intent.id])
    && proof?.payloadHash === intent.payloadHash && verifiedNoSubmissionAudit(proof.audit)
    && proof.audit.observation.reason === intent.reason && age >= 0 && age <= 60_000;
}

function localQuoteRejection(intent) {
  // A client order ID is allocated before validation; only the dispatch marker
  // and broker observations distinguish this local block from an attempted send.
  const audit = state.orderAudits?.[intent.id];
  // A lookup finding no order is compatible with the explicit no-dispatch
  // record. Unknown, invalid or actual-order observations are not that proof.
  return intent.state === 'REJECTED' && ['WIDE_QUOTE','PRICE_MOVED','STALE_DATA'].includes(intent.reason) && intent.dispatchStartedAt === null
    && intent.brokerOrderId === null && intent.brokerStatus === null && intent.filledQty === 0
    && (audit?.discrepancy !== true || missingOrderAudit(audit));
}

function savedApprovalTime(intent) {
  const approval = intent.approval;
  if (['PENDING', 'DECLINED'].includes(intent.state) || approval?.decision !== 'approve' || approval.reviewerId !== 'owner'
    || approval.payloadHash !== intent.payloadHash || !canonicalTimestamp(approval.approvedAt)) return null;
  const at = Date.parse(approval.approvedAt);
  return at >= Date.parse(intent.createdAt) && at < Date.parse(intent.expiresAt) && at <= Date.parse(intent.updatedAt) && at <= Date.now()
    ? approval.approvedAt : null;
}

const protectChild=intent=>(state.protection?.reviewedChildren??[]).find(child=>child.parentId===intent.id&&validProtectiveChild(child))??null;
// A protect card's own state says only whether the owner approved it. Whether
// the HOLDING is protected is a fact about the stop, which lives on the
// protective child -- so this reports that. "Approval recorded; order not
// submitted" would be literally true of the card and exactly the wrong answer
// to give someone asking whether their shares are covered.
function protectStatusText(intent,approved){
  if(intent.state==='PENDING')return 'Awaiting your approval. No stop has been placed.';
  if(intent.state==='DECLINED')return 'Declined. No stop was placed.';
  if(!approved)return intent.state==='EXPIRED'
    ?'This card expired before you approved it. No stop was placed.'
    :'No approval is recorded on this card. No stop was placed.';
  const child=protectChild(intent);
  if(!child)return 'You approved, but no stop is recorded yet. Approve again to retry placing it.';
  return {
    CLAIMED:`You approved. The ${child.qty}-share stop at ${usd(child.stopPrice)} is recorded but has not reached Alpaca yet.`,
    UNKNOWN:'You approved, but the stop could not be confirmed at Alpaca. Do not assume these shares are protected; check the holding.',
    ACKNOWLEDGED:`Protected. Alpaca is holding a ${child.qty}-share stop at ${usd(child.stopPrice)}.`,
    PARTIALLY_FILLED:`The stop has sold ${child.filledQty} of ${child.qty} shares.`,
    FILLED:`The stop sold all ${child.qty} shares.`,
    CANCELED:'The stop was cancelled, so it is no longer protecting these shares.',
    EXPIRED:'The stop expired at Alpaca, so it is no longer protecting these shares.',
    REJECTED:'Alpaca rejected the stop. These shares are not protected by it.'
  }[child.state];
}
function pairStatusText(intent) {
  const first = intent.payload.pair.kind === 'entry' ? 'short' : 'cover';
  return {
    PENDING: 'Awaiting your approval. No order has been sent.',
    DECLINED: 'Declined. No order was sent.',
    APPROVED: `Approved. The ${first} leg is sent first; the second leg follows only after it fully fills. See the two leg orders for their status.`,
    SUBMITTING: 'Sending the first leg. Do not approve this again.',
    UNKNOWN: 'Outcome unknown. Do not resubmit. Check Alpaca.',
    ACKNOWLEDGED: 'Accepted by Alpaca. See the two leg orders for fills.',
    PARTIALLY_FILLED: 'Partly filled. See the two leg orders for fills.',
    FILLED: 'Both legs are done. See the two leg orders for fills.',
    CANCELED: 'Canceled. See the two leg orders for what filled.',
    EXPIRED: 'Expired before it was sent.',
    REJECTED: 'Refused before anything was sent, or a leg was refused. See the leg orders.'
  }[tradeStatus(intent)];
}
function tradeStatusText(intent) {
  const approved = savedApprovalTime(intent);
  if (protectIntent(intent)) return protectStatusText(intent, approved);
  if (pairIntent(intent)) return pairStatusText(intent);
  if (localQuoteRejection(intent)) return approved
    ? 'You approved · Submission blocked. Trade Review blocked this order before submission. No order was sent to Alpaca.'
    : 'Blocked by Trade Review before submission. No order was sent to Alpaca.';
  if (intent.state === 'REJECTED' && approved) return 'You approved · Order rejected. Check the saved order status before taking another action.';
  return {
    PENDING:'Awaiting your approval. No order has been sent.',
    DECLINED:'Declined. No order was sent.',
    APPROVED:'Approval recorded; order not submitted. Refresh checks status only and will not send it.',
    SUBMITTING:'Submission in progress. Do not submit this trade again.',
    UNKNOWN:'Submission outcome is unknown. Do not resubmit. Refresh to check the existing order.',
    ACKNOWLEDGED:'Accepted by Alpaca. This is not a confirmed fill.',
    PARTIALLY_FILLED:`Partially filled: ${intent.filledQty} of ${intent.payload.order.qty} shares.`,
    FILLED:`Filled: ${intent.filledQty} shares.`,
    CANCELED:`Canceled. Filled quantity: ${intent.filledQty} shares.`,
    EXPIRED:`Expired. Recorded filled quantity: ${intent.filledQty} shares.`,
    REJECTED:'Rejected. Review the saved status before preparing another trade.'
  }[tradeStatus(intent)];
}

function applyApproveBlockReason(note, intent) {
  const blocked = intent ? approveBlockReason(intent) : 'This card is no longer available.';
  note.textContent = blocked ? `Approve unavailable — ${blocked}` : '';
  note.hidden = !blocked;
}

function tradeAvailable() {
  return state.ready && state.auth?.authenticated && !state.offline && !state.tradeError && Boolean(state.trading?.configured);
}

function updateTradeControls() {
  const idle = !state.busy && !state.loading && !state.authBusy;
  const canEdit = tradeAvailable() && idle;
  $('trade-create').disabled = !canEdit || !state.trading.enabled || !currentTradingPolicy();
  $('trade-clear').disabled = !idle;
  $('manual-buy').disabled=!canEdit;
  for(const button of document.querySelectorAll('[data-sell-symbol]')){const p=state.broker?.positions?.find(p=>p.symbol===button.dataset.sellSymbol);button.disabled=!canEdit||!holdingsCurrent()||!p?.canPrepareSell;}
  for(const button of document.querySelectorAll('[data-cover-symbol]')){const p=state.broker?.positions?.find(p=>p.symbol===button.dataset.coverSymbol);button.disabled=!canEdit||!holdingsCurrent()||!p?.canPrepareCover;}
  for (const field of tradeFields) $('trade-' + field).disabled = !canEdit;
  $('trading-activate').disabled = !canEdit || !state.trading.requiresCashOnlyActivation;
  $('claude-drafts-enable').disabled = !canEdit || !state.trading.enabled || state.trading.claudeDraftsEnabled === true;
  $('claude-drafts-disable').disabled = !canEdit || state.trading.claudeDraftsEnabled !== true;
  $('trading-pause').disabled = !canEdit;
  document.querySelectorAll('.trade-actions button').forEach(button => {
    const intent = state.intents.find(item => item.id === button.dataset.intentId);
    // One source for both: the button's enabled state and the note under it are
    // the same question, and keeping two lists of reasons meant adding one to
    // the note left the button live, so the owner could press Approve and meet
    // a refusal the card had already explained.
    button.disabled = !canEdit || !intent || tradeStatus(intent) !== 'PENDING'
      || (button.dataset.decision === 'approve' && Boolean(approveBlockReason(intent)));
    // While the decision is in flight the button says what is happening rather
    // than going quietly grey with its original label still on it.
    const sending = state.deciding?.id === button.dataset.intentId && state.deciding?.decision === button.dataset.decision;
    const label = sending ? (button.dataset.decision === 'approve' ? 'Sending to Alpaca…' : 'Recording your decline…') : button.dataset.label;
    if (label && button.textContent !== label) button.textContent = label;
  });
  document.querySelectorAll('.resting-expiry-input').forEach(input => { input.disabled = !canEdit; });
  document.querySelectorAll('.approve-blocked').forEach(note => {
    applyApproveBlockReason(note, state.intents.find(item => item.id === note.dataset.intentId));
  });
  document.querySelectorAll('.order-controls button').forEach(button=>{
    const intent=state.intents.find(item=>item.id===button.dataset.intentId);
    button.disabled=!canEdit || (button.dataset.action==='acknowledge_discrepancy'
      && missingOrderAudit(state.orderAudits?.[button.dataset.intentId]) && (!intent || !canAcknowledgeNoSubmission(intent)));
  });
  document.querySelectorAll('.protection-actions button').forEach(button=>{button.disabled=!canEdit;});
}

function clearTradeTicket() {
  for (const field of tradeFields) $('trade-' + field).value = '';
}

function prefillTrade(report) {
  if (!tradeAvailable() || state.busy || state.loading || state.authBusy) return;
  if (tradeFields.some(field => $('trade-' + field).value.trim())) {
    notify('Your ticket has unsaved entries. Clear the ticket before starting from this note.', true);
    return;
  }
  goTo('proposals');
  $('trade-ticket').open = true;
  $('trade-symbol').focus();
  notify('Manual ticket opened. Choose the exact order terms; a short also needs its buy-stop. The research note remains in Research. No trade was requested.');
}

// Rendered on its own rather than threaded through the buy/sell card: a protect
// card shares none of that card's arithmetic -- no limit, no cost, no cash left
// over, no fill verdict -- and conditionals for all of it would put the one card
// that must never misreport an order at risk of doing exactly that.
function protectCardView(intent){
  const plan=intent.payload.protect,pending=tradeStatus(intent)==='PENDING';
  const card=element('article','proposal trade-card'+(intent.id===requestedTradeId?' highlight':'')+(pending?' is-pending':''));
  card.id=`trade-${intent.id}`;card.setAttribute('tabindex','-1');
  const grid=element('div','trade-card-grid'),main=element('div','trade-order'),aside=element('aside','trade-case');
  const top=element('div','proposal-top');
  top.append(element('span','proposal-label live-label','LIVE ACCOUNT · REAL ORDER'),
    element('span','status',tradeStatus(intent).replaceAll('_',' ')));
  main.append(top);
  const chips=element('div','trade-chips');
  chips.append(element('span','trade-side trade-side-protect','Protect a holding'),
    element('span','trade-terms-chip',exitPair(intent)?'GTC exit pair · regular session':'GTC stop · regular session'));
  main.append(chips);
  main.append(element('h3','trade-order-title',
    `Protect ${plan.qty} ${plan.symbol} you already own with a stop at ${usd(plan.stopPrice)}`));
  main.append(element('p','trade-sizing','This buys nothing and spends no cash. It places a sell order that waits, and sells only if the price falls to the trigger.'));
  const approvedAt=savedApprovalTime(intent);
  if(approvedAt)main.append(element('p','tiny-note',`You approved ${readableTime(approvedAt)} (${approvedAt}).`));
  const stop=Number(plan.stopPrice),qty=Number(plan.qty);
  const held=(state.protection?.positions??[]).find(p=>p.symbol===plan.symbol)??null;
  if(pending){
    const quote=state.quotes?.data?.quotes?.[plan.symbol];
    const quoteAge=validTimestamp(quote?.observedAt)?Date.now()-Date.parse(quote.observedAt):null;
    const quoteCurrent=quoteAge!==null&&quoteAge>=-FUTURE_SKEW_MS&&quoteAge<=QUOTE_DISPLAY_FRESH_MS;
    const panel=element('section','trade-quote');
    const head=element('div','trade-quote-head');
    head.append(element('h4','',quote?.status==='available'&&!quoteCurrent?'Last observed quote':'Quote right now'),
      element('span','trade-quote-age',quote?.observedAt?`observed ${readableTime(quote.observedAt)}`:'not available'));
    panel.append(head);
    if(quote?.status==='available'){
      const figures=element('div','trade-quote-figures');
      const cell=(label,value,tone,sub)=>{
        const box=element('div','trade-figure');
        box.append(element('p','trade-figure-label',label),element('p',`trade-figure-value ${tone??''}`.trim(),value));
        if(sub)box.append(element('p','trade-figure-sub',sub));
        figures.append(box);
      };
      const bid=Number(quote.bid);
      cell('Bid',usd(quote.bid));cell('Ask',usd(quote.ask));
      cell('Your stop',usd(plan.stopPrice),'is-negative',
        Number.isFinite(bid)&&bid>0&&Number.isFinite(stop)?`${((bid-stop)/bid*100).toFixed(2)}% below the bid`:null);
      panel.append(figures);
      // A stop is not a price you are promised. Saying what it caps, in
      // dollars, is the only figure that makes the decision concrete.
      if(Number.isFinite(bid)&&bid>0&&Number.isFinite(stop)&&stop<bid&&Number.isFinite(qty)){
        panel.append(element('p','trade-quote-verdict',
          `If this triggers at today's bid, it gives up about ${usdTotal((qty*(bid-stop)).toFixed(2))} of the holding's current value rather than letting the fall continue.`));
      }
    } else panel.append(element('p','tiny-note','No usable quote was observed for this symbol. The approval-time check reads the quote itself and will refuse the stop if it cannot.'));
    panel.append(element('p','tiny-note','The approval-time check re-reads the quote and refuses a stop that is not safely below the current bid. This display is not that check.'));
    main.append(panel);
    const track=element('div','review-window');
    const fill=element('span','review-window-fill');
    fill.dataset.reviewExpires=tradeDeadline(intent);
    fill.dataset.reviewIssued=validTradeEvidence(intent.evidence)?intent.evidence.issuedAt:intent.createdAt;
    track.append(fill);main.append(track);
  }
  const details=element('dl','order-details');
  detail(details,'Account',state.trading?.accountLabel||'Existing Alpaca live account');
  detail(details,'Shares to protect',`${plan.qty} of the ${plan.symbol} you already hold`);
  if(held)detail(details,'This holding now',
    `${held.heldQty} shares held · ${held.coverage==='none'?'no stop':held.coverage==='full'?'fully covered':held.coverage==='partial'?`partly covered (${held.unprotectedQty??'?'} unprotected)`:'coverage unknown'}`);
  detail(details,'Stop trigger',`USD ${plan.stopPrice} · GTC sell stop · regular session only`);
  if(exitPair(intent))detail(details,'Take-profit',`USD ${plan.takeProfitPrice} · GTC sell limit`);
  if(Number.isFinite(qty)&&Number.isFinite(stop)&&stop>0)detail(details,'Proceeds if it triggers exactly',
    `${usdTotal((qty*stop).toFixed(2))} · a stop becomes a market order, so the actual price can be worse`);
  detail(details,'Cash required','None. Nothing is bought.');
  main.append(details);
  main.append(element('p','trade-result',tradeStatusText(intent)));
  main.append(element('p','proposal-disclaimer',exitPair(intent)
    ?'Approval places a one-cancels-other exit pair on shares you already own: Alpaca holds the take-profit limit and the stop together and cancels whichever does not fill. It can sell on any session, including this one, at either price with no further approval and no fresh check. In a fast market both sides can fill before the cancellation lands.'
    :'Approval places a GTC sell stop on shares you already own. It triggers during regular hours only and becomes a market order, so the sale price can be worse than the trigger — a stop is not a guaranteed exit price, and it is not protection outside the regular session. It sells with no further approval. Alpaca holds it until it triggers, you cancel it, or the broker expires it.'));
  aside.append(reviewText('Claude’s case',intent.payload.rationale));
  aside.append(reviewText('What would make this wrong',intent.payload.risk,true));
  const supporting=element('details','trade-supporting');
  supporting.append(element('summary','','Risks, sources and checks'));
  const sources=element('ul','research-sources');
  for(const source of intent.payload.sources){
    const row=element('li'),link=element('a','',source.title);
    link.href=safeSourceURL(source.url);link.target='_blank';link.rel='noopener noreferrer';
    row.append(link,element('span','source-published',source.publishedAt?`Publication time supplied, unverified: ${readableTime(source.publishedAt)}`:'Publication time not supplied.'));
    sources.append(row);
  }
  supporting.append(element('h4','research-sources-heading','Sources'),sources);
  const proof=element('div','trade-evidence');
  if(validTradeEvidence(intent.evidence)){
    proof.append(element('p','',`Account context checked ${readableTime(intent.evidence.issuedAt)} (${intent.evidence.issuedAt}).`));
    for(const quote of intent.evidence.quotesAsOf)proof.append(element('p','tiny-note',`${quote.symbol} IEX quote observed ${quote.timestamp}.`));
    proof.append(element('p','tiny-note',`Review deadline ${readableTime(tradeDeadline(intent))} (${tradeDeadline(intent)}). Broker checks run again on approval.`));
    if(intent.state==='PENDING'&&!currentTradeEvidence(intent))proof.append(element('p','tiny-note','Current account context could not be verified for this card. Approval is unavailable.'));
  } else proof.append(element('p','','This older review has no account-context proof. It can be declined but cannot be approved.'));
  supporting.append(proof);aside.append(supporting);
  if(typeof intent.reason==='string'&&/^[A-Z_]{1,80}$/.test(intent.reason))
    main.append(element('p','tiny-note',`Status reason: ${reasonLabel(intent.reason,intent)}${REFUSAL_TEXT[intent.reason]||RESERVED_TEXT[intent.reason]?'':'.'}`));
  main.append(element('p','tiny-note',`Status checked ${readableTime(intent.updatedAt)}${!state.ready||state.offline||state.tradeError?' · May be stale':''}`));
  if(pending){
    const expiry=element('div','proposal-expiry'),time=element('time');
    time.dateTime=tradeDeadline(intent);time.dataset.tradeExpires=tradeDeadline(intent);
    expiry.append(element('span','','Approval window'),time);main.append(expiry);
    const blockedNote=element('p','tiny-note approve-blocked');
    blockedNote.dataset.intentId=intent.id;
    applyApproveBlockReason(blockedNote,intent);
    main.append(blockedNote);
    const actions=element('div','trade-actions');
    for(const [decision,label] of [['decline','Decline'],['approve','Approve & place the stop']]){
      const button=element('button','button '+(decision==='approve'?'button-primary':'button-secondary'),label);
      button.type='button';button.dataset.intentId=intent.id;button.dataset.decision=decision;button.dataset.label=label;
      button.addEventListener('click',()=>void decideTrade(intent,decision));actions.append(button);
    }
    main.append(actions);
    const steps=element('section','trade-steps');
    steps.append(element('h4','','What approving does'));
    const list=element('ol','trade-steps-list');
    for(const step of ['Your device asks for your passkey.',
      'Alpaca is re-read to confirm you still hold these shares free and clear.',
      `One GTC sell ${exitPair(intent)?'exit pair goes':'stop goes'} to Alpaca. One. Nothing is bought.`,
      'The stop then shows on this holding wherever the app reports coverage.'])list.append(element('li','',step));
    steps.append(list);
    steps.append(element('p','tiny-note','If placing it fails you are told, and the shares stay unprotected until you act. Approving again retries it.'));
    aside.append(steps);
  }
  const child=protectChild(intent);
  if(child&&cancellableProtection(child)){
    const actions=element('div','order-controls');
    const button=element('button','button button-danger','Cancel this stop');
    button.type='button';button.dataset.protectionId=child.id;
    button.addEventListener('click',()=>void cancelReviewedProtection(child));
    actions.append(button);main.append(actions);
  }
  grid.append(main);
  if(aside.children.length)grid.append(aside);
  card.append(grid);
  return card;
}

function tradeCard(intent) {
  if (pairIntent(intent)) return pairCardView(intent);
  if (protectIntent(intent)) return protectCardView(intent);
  const order = intent.payload.order;
  const manual=intent.origin==='manual';
  const attached=manual&&intent.payload.rationale.startsWith('Attached analysis: ');
  const hasResearch=!manual||attached;
  const card = element('article', 'proposal trade-card' + (intent.id === requestedTradeId ? ' highlight' : ''));
  card.id = `trade-${intent.id}`;
  card.setAttribute('tabindex', '-1');
  // The approved layout splits a decision in two: the order and its arithmetic
  // on the left, the argument for it on the right. Stacking the case above the
  // buttons meant the owner scrolled past the reasoning to reach Approve.
  const grid=element('div','trade-card-grid'),main=element('div','trade-order'),aside=element('aside','trade-case');
  if(tradeStatus(intent)==='PENDING')card.className+=' is-pending';
  const top = element('div', 'proposal-top');
  top.append(element('span', 'proposal-label live-label', 'LIVE ACCOUNT · REAL ORDER'), element('span', 'status', localQuoteRejection(intent) ? 'SUBMISSION BLOCKED' : tradeStatus(intent).replaceAll('_', ' ')));
  main.append(top);
  const chips=element('div','trade-chips');
  chips.append(element('span',`trade-side trade-side-${order.side}`,sideLabel(order.side)),
    element('span','trade-terms-chip',restingIntent(intent)?'GTC resting · regular session':'Day limit · regular session'));
  main.append(chips);
  main.append(element('h3','trade-order-title',
    `${sideLabel(order.side)} ${order.qty} ${order.symbol} at ${usd(order.limitPrice)} or better`));
  if (pairLegTag(intent)) main.append(pairLegBadge(intent));
  const approvedAt = savedApprovalTime(intent);
  if (approvedAt) main.append(element('p', 'tiny-note', `You approved ${readableTime(approvedAt)} (${approvedAt}).`));
  // The sizing line the mockup leads with: what it costs, what is left, and how
  // big a bite of the account it is. Each part is dropped when the number it
  // needs is not verified, rather than guessed at.
  const qtyNow=Number(order.qty),limitNow=Number(order.limitPrice);
  const notional=Number.isFinite(qtyNow)&&qtyNow>0&&Number.isFinite(limitNow)&&limitNow>0?qtyNow*limitNow:null;
  if(notional!==null){
    const summary=validAccountSummary(state.broker?.accountSummary)?state.broker.accountSummary:null;
    const cash=summary?.availableCash===null||summary?.availableCash===undefined?null:Number(summary.availableCash);
    const equity=Number(accountEquity());
    const parts=[`About ${usdTotal(notional.toFixed(2))}`];
    if(buysShares(order.side)&&cash!==null&&Number.isFinite(cash))parts.push(`leaving ${usdTotal(Math.max(0,cash-notional).toFixed(2))} in cash`);
    if(order.side==='sell'&&cash!==null&&Number.isFinite(cash))parts.push(`returning cash to about ${usdTotal((cash+notional).toFixed(2))}`);
    const line=element('p','trade-sizing',parts.join(', ')+'.');
    if(Number.isFinite(equity)&&equity>0)line.textContent+=` This would be ${(notional/equity*100).toFixed(1)}% of the account.`;
    main.append(line);
  }
  if(tradeStatus(intent)==='PENDING'){
    const quote=state.quotes?.data?.quotes?.[order.symbol];
    const quoteAge=validTimestamp(quote?.observedAt)?Date.now()-Date.parse(quote.observedAt):null;
    const quoteCurrent=quoteAge!==null&&quoteAge>=-FUTURE_SKEW_MS&&quoteAge<=QUOTE_DISPLAY_FRESH_MS;
    const panel=element('section','trade-quote');
    const head=element('div','trade-quote-head');
    head.append(element('h4','',quote?.status==='available'&&!quoteCurrent?'Last observed quote':'Quote right now'));
    head.append(element('span','trade-quote-age',quote?.observedAt?`observed ${readableTime(quote.observedAt)}`:'not available'));
    panel.append(head);
    if(quote?.status==='available'){
      const figures=element('div','trade-quote-figures');
      const cell=(label,value,tone)=>{
        const box=element('div','trade-figure');
        box.append(element('p','trade-figure-label',label),element('p',`trade-figure-value ${tone??''}`.trim(),value));
        figures.append(box);
      };
      cell('Bid',usd(quote.bid));cell('Ask',usd(quote.ask));cell('Spread',usd(quote.spread));
      cell('Your limit',usd(order.limitPrice),'is-limit');
      panel.append(figures);
      // Whether this limit can cross right now, stated as a fact about the
      // observed book -- never as a prediction about the approval-time check.
      const bid=Number(quote.bid),ask=Number(quote.ask),limitValue=Number(order.limitPrice);
      const crosses=buysShares(order.side)?limitValue>=ask:limitValue<=bid;
      // No fill verdict on a book that is no longer current: "could fill" read
      // off an hours-old close is the kind of claim this desk must not make.
      panel.append(quoteCurrent
        ?element('p',`trade-quote-verdict ${crosses?'is-positive':''}`.trim(),crosses
          ?`Your limit is ${buysShares(order.side)?'at or above the ask':'at or below the bid'}, so this could fill on the observed book.`
          :`Your limit is ${buysShares(order.side)?'below the ask':'above the bid'}, so this would rest rather than fill on the observed book.`)
        :element('p','trade-quote-verdict',`This book was observed ${elapsedLabel(quote.observedAt).toLowerCase()} ago, so it is not the current market. No fill judgment is drawn from it.`));
    } else panel.append(element('p','tiny-note','No usable quote was observed for this symbol. The approval-time check reads the quote itself and will refuse the order if it cannot.'));
    panel.append(element('p','tiny-note',state.quotes?.data?.note
      ??'The approval-time check re-reads the quote and applies the spread, price and freshness rules. This display is not that check.'));
    main.append(panel);
    const track=element('div','review-window');
    const fill=element('span','review-window-fill');
    fill.dataset.reviewExpires=tradeDeadline(intent);
    fill.dataset.reviewIssued=validTradeEvidence(intent.evidence)?intent.evidence.issuedAt:intent.createdAt;
    track.append(fill);main.append(track);
  }
  const details = element('dl', 'order-details');
  detail(details, 'Account', state.trading?.accountLabel || 'Existing Alpaca live account');
  detail(details, 'Quantity', `${order.qty} shares`);
  detail(details, 'Limit price', `USD ${order.limitPrice}`);
  if(restingIntent(intent)){
    detail(details,'Order terms','GTC resting limit · Regular session · Held across sessions');
    detail(details,'Proposed expiry',`${readableTime(intent.payload.restUntil)} (${intent.payload.restUntil})`);
    if(intent.restUntil)detail(details,'Approved expiry',`${readableTime(intent.restUntil)} (${intent.restUntil})`);
  } else detail(details, 'Order terms', order.timeInForce === 'ioc' ? 'Immediate-or-cancel limit · Regular session · fills now or is cancelled' : 'DAY limit · Regular session');
  // What the order is worth, in the currency the owner actually thinks in. The
  // card stated a quantity and a limit and left the multiplication to them.
  const qty=Number(order.qty),limitPrice=Number(order.limitPrice);
  const sized=Number.isFinite(qty)&&qty>0&&Number.isFinite(limitPrice)&&limitPrice>0;
  if(sized)detail(details,buysShares(order.side)?'Estimated cost':order.side==='short'?'Short-sale proceeds (owed back)':'Estimated proceeds',
    `${usdTotal((qty*limitPrice).toFixed(2))} at this limit`);
  if(validTradeProtection(intent.payload)){
    const stop=Number(intent.payload.protection.stopPrice);
    const measurable=sized&&Number.isFinite(stop)&&stop>0;
    detail(details,'Approved protective trigger',
      `USD ${intent.payload.protection.stopPrice} · GTC sell stop${measurable?` · ${((limitPrice-stop)/limitPrice*100).toFixed(2)}% below your limit`:''}`);
    // A percentage is easy to wave through; the dollar figure is not.
    if(measurable)detail(details,'Most this can lose',
      `${usdTotal((qty*(limitPrice-stop)).toFixed(2))} if the stop fills exactly at its trigger`);
    if(exitPair(intent)){
      detail(details,'Approved take-profit',`USD ${intent.payload.protection.takeProfitPrice} · GTC sell limit`);
      const target=Number(intent.payload.protection.takeProfitPrice);
      const reward=(target-limitPrice)/(limitPrice-stop);
      detail(details,'Exit pair',`+${((target-limitPrice)/limitPrice*100).toFixed(2)}% target against −${((limitPrice-stop)/limitPrice*100).toFixed(2)}% stop · reward:risk ${reward.toFixed(2)}:1`);
      if(measurable&&Number.isFinite(reward)&&reward>0)detail(details,'Gain at the target',
        `${usdTotal((qty*(target-limitPrice)).toFixed(2))} · this pair breaks even at a ${(100/(1+reward)).toFixed(0)}% win rate`);
    }
    detail(details,'Protective quantity','Confirmed purchased whole shares only');
  }
  main.append(details);
  if(validTradeProtection(intent.payload)&&notional!==null){
    const stopPrice=Number(intent.payload.protection.stopPrice);
    const targetPrice=exitPair(intent)?Number(intent.payload.protection.takeProfitPrice):null;
    if(Number.isFinite(stopPrice)&&stopPrice>0&&stopPrice<limitNow){
      const panel=element('section','trade-protection');
      panel.append(element('h4','',exitPair(intent)?'If it fills, this pair goes on':'If it fills, this stop goes on'));
      const figures=element('div','trade-protection-figures');
      const figure=(label,value,sub,tone)=>{
        const box=element('div','trade-figure');
        box.append(element('p','trade-figure-label',label),element('p',`trade-figure-value ${tone??''}`.trim(),value));
        if(sub)box.append(element('p','trade-figure-sub',sub));
        figures.append(box);
      };
      figure('Stop (sell)',usd(intent.payload.protection.stopPrice),`−${((limitNow-stopPrice)/limitNow*100).toFixed(2)}% · risks ${usdTotal((qtyNow*(limitNow-stopPrice)).toFixed(2))}`,'is-negative');
      if(targetPrice!==null&&Number.isFinite(targetPrice)&&targetPrice>limitNow){
        const reward=(targetPrice-limitNow)/(limitNow-stopPrice);
        figure('Target (sell)',usd(intent.payload.protection.takeProfitPrice),`+${((targetPrice-limitNow)/limitNow*100).toFixed(2)}% · gains ${usdTotal((qtyNow*(targetPrice-limitNow)).toFixed(2))}`,'is-positive');
        figure('Reward to risk',`${reward.toFixed(2)} : 1`,`breaks even at a ${(100/(1+reward)).toFixed(0)}% win rate`);
        panel.append(figures);
        const bar=element('div','trade-ratio-bar');
        bar.setAttribute('role','img');
        bar.setAttribute('aria-label',`Risk is ${(100/(1+reward)).toFixed(0)} percent of the pair and reward the rest.`);
        const risk=element('span','trade-ratio-risk'),gain=element('span','trade-ratio-reward');
        risk.style.width=`${(100/(1+reward)).toFixed(1)}%`;
        bar.append(risk,gain);panel.append(bar);
      } else panel.append(figures);
      main.append(panel);
    }
  }
  if(tradeStatus(intent)==='PENDING'&&state.trading?.limits){
    const limits=state.trading.limits,checks=element('section','trade-checks');
    checks.append(element('h4','','Checked against your limits'));
    const list=element('ul','trade-check-list');
    for(const text of [
      order.side==='buy'||order.side==='short'?`Whole shares only — ${order.qty}`:order.side==='cover'?`Short shares only — ${order.qty}`:`Available shares only — ${order.qty}`,
      ...(order.side==='short'?[`All shorts together at most ${state.trading.shorting?.grossPercent??20}% of the account`]:[]),
      `Per name at most ${limits.namePercent}% of the account`,
      `Per sector at most ${limits.sectorPercent}% of the account`,
      `Total invested at most ${limits.grossPercent}% of the account`,
    ])list.append(element('li','',text));
    checks.append(list,element('p','tiny-note','Every one of these is measured again at the moment you approve, against fresh numbers. The caps are shown here; the current usage is checked server-side, and passing now is not a promise it will pass then.'));
    main.append(checks);
  }
  if(restingIntent(intent))main.append(element('p','proposal-disclaimer','This is a resting order. Approving it sends a GTC limit order that Alpaca holds until the price is reached, you cancel it, or its expiry passes — which can be on a later day, after news you have not seen. There is no fresh quote or risk check at the moment it fills. This app cancels it at the approved expiry; if its scheduled checks are down, the order stays live at Alpaca until they resume or you cancel it there.'));
  if(hasResearch)aside.append(reviewText(attached?'Attached analysis':'Claude’s case',intent.payload.rationale));
  else aside.append(element('p','tiny-note','Owner-entered manual order. Review the exact terms before sending.'));
  if(hasResearch)aside.append(reviewText('What would make this wrong',intent.payload.risk,true));
  const supporting=element('details','trade-supporting');supporting.append(element('summary','',hasResearch?'Risks, sources and checks':'Order checks'));

  if(exitPair(intent))main.append(element('p','proposal-disclaimer','Your approval also authorizes a one-cancels-other exit pair after confirmed whole-share fills: Alpaca holds the take-profit limit and the stop together and cancels whichever does not fill. It can sell on any session, including this one, at either price without a further approval or any fresh check. In a fast market both sides can fill before the cancellation lands.'));
  if(order.side==='short')main.append(element('p','proposal-disclaimer',`This is a SHORT: it sells ${order.qty} ${order.symbol} shares you do not own, borrowed through Alpaca. It profits if the price falls and loses if it rises, and unlike a purchase the loss has no ceiling. Your approval also authorizes one GTC BUY stop at ${usd(intent.payload.protection.stopPrice)} after the short fills, which buys the shares back if the price rises through it. The stop becomes a market order, so a gap or halt can fill it well above the trigger. A hard-to-borrow recall can force a buy-in at any time.`));
  else if(order.side==='cover')main.append(element('p','proposal-disclaimer','This is a COVER: it buys back shares this account is short, closing that much of the short. It spends cash.'));
  else if(validTradeProtection(intent.payload))main.append(element('p','proposal-disclaimer','Your approval also authorizes separate GTC sell stop orders at this exact trigger after confirmed whole-share fills. Protection is not active during the delay before Alpaca accepts the stop. Stops trigger during regular hours and become market orders; the sale price can be worse than the trigger. Broker expiry limits apply. An earlier discretionary exit requires another approval.'));
  const sources = element('ul', 'research-sources');
  for (const source of hasResearch?intent.payload.sources:[]) {
    const row = element('li');
    const link = element('a', '', source.title);
    link.href = safeSourceURL(source.url); link.target = '_blank'; link.rel = 'noopener noreferrer';
    row.append(link, element('span', 'source-published', source.publishedAt ? `Publication time supplied, unverified: ${readableTime(source.publishedAt)}` : 'Publication time not supplied.')); sources.append(row);
  }
  if(hasResearch)supporting.append(element('h4','research-sources-heading','Sources'),sources);
  main.append(element('p','trade-result',tradeStatusText(intent)));
  const proof = element('div', 'trade-evidence');
  if (validTradeEvidence(intent.evidence)) {
    proof.append(element('p', '', `Account context checked ${readableTime(intent.evidence.issuedAt)} (${intent.evidence.issuedAt}).`));
    for (const quote of intent.evidence.quotesAsOf) proof.append(element('p', 'tiny-note', `${quote.symbol} IEX quote observed ${quote.timestamp}.`));
    proof.append(element('p', 'tiny-note', `Review deadline ${readableTime(tradeDeadline(intent))} (${tradeDeadline(intent)}). Broker and risk checks run again on approval.`));
    if (intent.state === 'PENDING' && !currentTradeEvidence(intent)) proof.append(element('p', 'tiny-note', 'Current account context could not be verified for this order. Approval is unavailable.'));
  } else proof.append(element('p', '', 'This older review has no account-context proof. It can be declined but cannot be approved.'));
  if(hasResearch)proof.append(element('p', 'tiny-note', 'Source publication times are supplied and unverified. Account context does not verify the thesis or source content.'));
  supporting.append(proof);aside.append(supporting);
  if (intent.state === 'REJECTED' && ['WIDE_QUOTE','PRICE_MOVED','STALE_DATA','RESTING_MARKETABLE','RESTING_EXPIRED'].includes(intent.reason)) {
    if (approvedAt && localQuoteRejection(intent)) main.append(element('p', 'tiny-note', intent.reason === 'STALE_DATA'
      ? 'Blocked by the quote or account-data checks in effect when you approved.'
      : 'Blocked by the quote checks in effect when you approved.'));
    const explanation = {
      WIDE_QUOTE:'The IEX quote was crossed, with the bid above the ask. That is a broken quote rather than a wide market, so the order was not sent.',
      PRICE_MOVED:'The available quote was outside the approved price bounds.',
      STALE_DATA:'The quote or account data was too old to pass the approval-time checks.',
      RESTING_MARKETABLE:'A resting limit must sit away from the current quote. This one would have filled immediately, which needs a same-session order instead.',
      RESTING_EXPIRED:'The approved resting expiry had already passed when the order was about to be sent.'
    }[intent.reason];
    main.append(element('p', 'tiny-note', explanation));
    appendRefusalNumbers(main, intent);
    main.append(element('p', 'tiny-note', intent.reason === 'WIDE_QUOTE'
      ? 'This saved result does not show whether a fresh quote would pass current checks.'
      : 'This saved result does not show whether fresh quote and account data would pass current checks.'));
    main.append(element('p', 'tiny-note', localQuoteRejection(intent)
      ? 'This card is closed. If you still want to consider this trade, request a new review with fresh quote data. It requires a separate approval and may still be blocked.'
      : 'Check the saved order status with Alpaca before taking another action.'));
  } else if (typeof intent.reason === 'string' && /^[A-Z_]{1,80}$/.test(intent.reason)) {
    main.append(element('p', 'tiny-note', `Status reason: ${reasonLabel(intent.reason,intent)}${REFUSAL_TEXT[intent.reason]||RESERVED_TEXT[intent.reason]? '' : '.'}`));
    appendRefusalNumbers(main, intent);
  }
  main.append(element('p', 'tiny-note', `Status checked ${readableTime(intent.updatedAt)}${!state.ready || state.offline || state.tradeError ? ' · May be stale' : ''}`));
  if (tradeStatus(intent) === 'PENDING') {
    const expiry = element('div', 'proposal-expiry');
    const time = element('time'); time.dateTime = tradeDeadline(intent); time.dataset.tradeExpires = tradeDeadline(intent);
    expiry.append(element('span', '', 'Approval window'), time); main.append(expiry);
    if(restingIntent(intent)){
      const field=element('div','proposal-expiry resting-expiry');
      const label=element('label','','How long this order may rest');
      label.htmlFor=`rest-until-${intent.id}`;
      const input=document.createElement('input');
      input.type='datetime-local';input.id=`rest-until-${intent.id}`;input.className='resting-expiry-input';
      input.value=restingLocalValue(intent.payload.restUntil);
      input.min=restingLocalValue(Date.now()+60000);
      input.max=restingLocalValue(restingLatest());
      input.addEventListener('change',()=>{updateTradeControls();});
      field.append(label,input);
      main.append(field,element('p','tiny-note',`Claude proposed ${readableTime(intent.payload.restUntil)}. Change it to any time within ${RESTING_MAX_DAYS} days; what you approve is what binds the order.`));
    }
    const blockedNote = element('p', 'tiny-note approve-blocked');
    blockedNote.dataset.intentId = intent.id;
    applyApproveBlockReason(blockedNote, intent);
    main.append(blockedNote);
    const actions = element('div', 'trade-actions');
    for (const [decision, label] of [['decline', 'Decline'], ['approve', 'Approve & send to Alpaca']]) {
      const button = element('button', 'button ' + (decision === 'approve' ? 'button-primary' : 'button-secondary'), label);
      button.type = 'button'; button.dataset.intentId = intent.id; button.dataset.decision = decision; button.dataset.label = label;
      button.addEventListener('click', () => void decideTrade(intent, decision)); actions.append(button);
    }
    main.append(actions, element('p', 'proposal-disclaimer', restingIntent(intent)
      ? 'Approval immediately places this exact resting order on your live account, subject to current checks, and it may fill on any session until its expiry.'
      : 'Approval immediately attempts this exact order on your live account, subject to current checks.'));
  }
  if(['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED'].includes(intent.state)){
    const actions=element('div','order-controls');
    const add=(action,label)=>{const button=element('button','button '+(action==='cancel'?'button-danger':'button-quiet'),label);button.type='button';button.dataset.intentId=intent.id;button.dataset.action=action;button.addEventListener('click',()=>void controlTrade(intent,action));actions.append(button);};
    add('reconcile','Check this order with Alpaca');
    if(['SUBMITTING','UNKNOWN'].includes(intent.state))add('confirm_not_submitted','Resolve only if submission never started');
    if(['ACKNOWLEDGED','PARTIALLY_FILLED'].includes(intent.state))add('cancel','Request cancellation of the unfilled remainder');
    // A pair leg is never retried on its own: a fresh single-order ticket would
    // detach it from the pair's sequencing. Pair parents have their own view with
    // no controls, so the reprice retry is unavailable for both.
    if(localPreflightRecord(intent)&&!pairLegTag(intent)){
      const retry=element('button','button button-secondary','Retry with fresh data');
      retry.type='button';retry.dataset.intentId=intent.id;retry.dataset.retryBlocked='1';
      retry.disabled=!tradeAvailable()||state.busy||state.loading||state.authBusy;
      retry.addEventListener('click',()=>void retryBlockedTrade(intent));actions.append(retry);
    }
    const audit=state.orderAudits?.[intent.id];
    if(audit?.discrepancy){
      if(localPreflightRecord(intent)&&missingOrderAudit(audit)){
        main.append(element('p','tiny-note','The broker lookup found no order. A historical discrepancy remains recorded. Check this order with Alpaca, then explicitly acknowledge the verified no-submission record. Acknowledgment does not send an order.'));
        if(canAcknowledgeNoSubmission(intent))add('acknowledge_discrepancy','Acknowledge verified no-submission record');
      }else{
        main.append(element('p','tiny-note',`Broker reconciliation differs from the original record. Checked ${readableTime(audit.observedAt)}. Original: ${intent.state}, ${intent.filledQty} shares. Latest broker: ${audit.observation.state || 'unavailable'}, ${audit.observation.filledQty ?? 'unknown'} shares. New orders remain blocked until resolved.`));
        if(['FILLED','CANCELED','EXPIRED','REJECTED'].includes(audit.observation.state))add('acknowledge_discrepancy','Acknowledge this verified broker correction');
      }
    }
    main.append(actions);
  }
  if(tradeStatus(intent)==='PENDING'){
    const steps=element('section','trade-steps');
    steps.append(element('h4','','What approving does'));
    const list=element('ol','trade-steps-list');
    for(const step of ['Your device asks for your passkey.',
      'Prices, cash and every limit are checked again.',
      `One ${restingIntent(intent)?'GTC':'day'} limit order goes to Alpaca. One.`,
      ...(validTradeProtection(intent.payload)
        ?[`If all ${order.qty} shares fill, the ${exitPair(intent)?'stop and target pair is':'protective stop is'} placed.`]
        :[])])
      list.append(element('li','',step));
    steps.append(list);
    if(validTradeProtection(intent.payload))steps.append(element('p','tiny-note','There is a gap between the fill and the protection being live. If placing it fails you are told, and the shares are unprotected until you act.'));
    aside.append(steps);
  }
  grid.append(main);
  if(aside.children.length)grid.append(aside);
  card.append(grid);
  return card;
}

function validValuation(v){
  return v&&validTimestamp(v.checkedAt)&&nullableAmount(v.fillAveragePrice)&&nullableAmount(v.currentPrice)
    &&['verified','unavailable'].includes(v.fillTimeStatus)&&(v.filledAt===null||validTimestamp(v.filledAt))
    &&(v.fillTimeStatus!=='verified'||v.filledAt!==null)&&(v.markSource===null||v.markSource==='alpaca_position')
    &&(v.markObservedAt===null||validTimestamp(v.markObservedAt))&&v.markTimestamp===null&&v.markIsExecutable===false
    &&(v.priceChangeSinceFillPercent===null||(typeof v.priceChangeSinceFillPercent==='number'&&Number.isFinite(v.priceChangeSinceFillPercent)))
    &&v.attributableUnrealizedPl===null&&v.timeHeldSeconds===null;
}
function elapsedLabel(value){
  if(!validTimestamp(value))return 'Unknown';const seconds=Math.floor((Date.now()-Date.parse(value))/1000);if(seconds<0)return 'Unknown';
  if(seconds<60)return 'Less than a minute';if(seconds<3600)return `${Math.floor(seconds/60)} min`;if(seconds<86400)return `${Math.floor(seconds/3600)} hr`;return `${Math.floor(seconds/86400)} days`;
}
// "Pair leg 1/2 of XOM-CVX". The child carries only the parent's id, so the
// watchlist name is read from the parent card when it is loaded.
function pairLegText(intent){
  const tag=pairLegTag(intent),parent=(state.intents??[]).find(item=>item.id===tag.pairId&&pairIntent(item));
  return `Pair leg ${tag.leg}/2${parent?` of ${parent.payload.pair.watchlistId}`:''}`;
}
function pairLegBadge(intent){return element('p','pair-leg-tag',pairLegText(intent));}
function pairLegLine(leg){
  const o=leg.order,verb=sideLabel(o.side);
  return `${verb} ${o.qty} ${o.symbol} @ ${usd(o.limitPrice)} or better${o.timeInForce==='ioc'?' (fill now or cancel)':''}${leg.protection?` (stop ${usd(leg.protection.stopPrice)})`:''}`;
}
// Every string from the payload goes in through textContent (element()), never
// markup: the rationale and symbols are untrusted text.
function pairCardView(intent){
  const pair=intent.payload.pair,[leg1,leg2]=pair.legs,entering=pair.kind==='entry';
  const card=element('article','proposal trade-card pair-card'+(intent.id===requestedTradeId?' highlight':''));
  card.id=`trade-${intent.id}`;card.setAttribute('tabindex','-1');
  const grid=element('div','trade-card-grid'),main=element('div','trade-order'),aside=element('aside','trade-case');
  if(tradeStatus(intent)==='PENDING')card.className+=' is-pending';
  const top=element('div','proposal-top');
  top.append(element('span','proposal-label live-label','LIVE ACCOUNT · REAL ORDERS'),element('span','status',tradeStatus(intent).replaceAll('_',' ')));
  main.append(top);
  const head=element('div','trade-chips');
  head.append(element('span','pair-badge',entering?'Open':'Close'));
  main.append(head);
  main.append(element('h3','trade-order-title',`Pair trade: ${leg1.order.symbol} / ${leg2.order.symbol}`));
  const approvedAt=savedApprovalTime(intent);
  if(approvedAt)main.append(element('p','tiny-note',`You approved ${readableTime(approvedAt)} (${approvedAt}).`));
  const legs=element('ol','pair-legs');
  for(const leg of [leg1,leg2])legs.append(element('li','pair-leg-line',pairLegLine(leg)));
  main.append(legs);
  const gross=pair.legs.reduce((sum,leg)=>sum+Number(leg.order.qty)*Number(leg.order.limitPrice),0);
  if(Number.isFinite(gross)&&gross>0)main.append(element('p','trade-sizing',`Total gross about ${usdTotal(gross.toFixed(2))} across both legs.`));
  if(pair.signal)main.append(element('p','pair-signal',`z-score ${pair.signal.z}. ${zMeaning(pair.signal.z)}.`));
  if(entering)main.append(element('p','pair-hold','Expected hold: usually 1–4 weeks, closed by 20 trading days.'));
  main.append(element('p','proposal-disclaimer',`One tap approves both legs. The first leg fills now or is cancelled; the ${entering?'buy':'sell'} is sent only after it fully fills (within 10 minutes of your approval).`));
  if(state.pairProgress?.[intent.id])main.append(element('p','tiny-note pair-progress',state.pairProgress[intent.id]));
  aside.append(reviewText('Claude’s case',intent.payload.rationale));
  aside.append(reviewText('What would make this wrong',intent.payload.risk,true));
  const supporting=element('details','trade-supporting');
  supporting.append(element('summary','','Sources and checks'));
  const sources=element('ul','research-sources');
  for(const source of intent.payload.sources){
    const row=element('li'),link=element('a','',source.title);
    link.href=safeSourceURL(source.url);link.target='_blank';link.rel='noopener noreferrer';
    row.append(link,element('span','source-published',source.publishedAt?`Publication time supplied, unverified: ${readableTime(source.publishedAt)}`:'Publication time not supplied.'));
    sources.append(row);
  }
  supporting.append(element('h4','research-sources-heading','Sources'),sources);
  const proof=element('div','trade-evidence');
  if(validTradeEvidence(intent.evidence)){
    proof.append(element('p','',`Account context checked ${readableTime(intent.evidence.issuedAt)} (${intent.evidence.issuedAt}).`));
    proof.append(element('p','tiny-note',`Review deadline ${readableTime(tradeDeadline(intent))} (${tradeDeadline(intent)}). Broker and risk checks run again on approval.`));
    if(intent.state==='PENDING'&&!currentTradeEvidence(intent))proof.append(element('p','tiny-note','Current account context could not be verified for this card. Approval is unavailable.'));
  } else proof.append(element('p','','This older review has no account-context proof. It can be declined but cannot be approved.'));
  supporting.append(proof);aside.append(supporting);
  main.append(element('p','trade-result',tradeStatusText(intent)));
  if(typeof intent.reason==='string'&&/^[A-Z_]{1,80}$/.test(intent.reason))
    main.append(element('p','tiny-note',`Status reason: ${reasonLabel(intent.reason,intent)}${REFUSAL_TEXT[intent.reason]||RESERVED_TEXT[intent.reason]?'':'.'}`));
  main.append(element('p','tiny-note',`Status checked ${readableTime(intent.updatedAt)}${!state.ready||state.offline||state.tradeError?' · May be stale':''}`));
  if(tradeStatus(intent)==='PENDING'){
    const expiry=element('div','proposal-expiry');
    const time=element('time');time.dateTime=tradeDeadline(intent);time.dataset.tradeExpires=tradeDeadline(intent);
    expiry.append(element('span','','Approval window'),time);main.append(expiry);
    const blockedNote=element('p','tiny-note approve-blocked');
    blockedNote.dataset.intentId=intent.id;
    applyApproveBlockReason(blockedNote,intent);
    main.append(blockedNote);
    const actions=element('div','trade-actions');
    for(const [decision,label] of [['decline','Decline'],['approve','Approve both legs']]){
      const button=element('button','button '+(decision==='approve'?'button-primary':'button-secondary'),label);
      button.type='button';button.dataset.intentId=intent.id;button.dataset.decision=decision;button.dataset.label=label;
      button.addEventListener('click',()=>void decideTrade(intent,decision));actions.append(button);
    }
    main.append(actions);
  }
  grid.append(main,aside);card.append(grid);
  return card;
}

function tradeHistory(intent){
  const row=element('details','trade-history');row.id=`trade-${intent.id}`;row.open=intent.id===requestedTradeId;
  const summary=element('summary','trade-history-summary'),order=intent.payload.order;
  summary.append(element('span','history-symbol',pairIntent(intent)
    ?`Pair trade · ${intent.payload.pair.legs.map(leg=>leg.order.symbol).join(' / ')}`
    :protectIntent(intent)
    ?`${intent.payload.protect.symbol} · Protect ${intent.payload.protect.qty}`
    :`${order.symbol} · ${sideLabel(order.side)} ${order.qty}${pairLegTag(intent)?` · ${pairLegText(intent)}`:''}`),element('span','status',localQuoteRejection(intent)?'SUBMISSION BLOCKED':tradeStatus(intent).replaceAll('_',' ')));
  const metrics=element('dl','history-metrics'),v=validValuation(intent.valuation)?intent.valuation:null;
  if(intent.filledQty>0){
    detail(metrics,'Fill price',usd(v?.fillAveragePrice??intent.filledAveragePrice??null));detail(metrics,'Current price',usd(v?.currentPrice??null));
    detail(metrics,'Price change since fill',percent(v?.priceChangeSinceFillPercent));detail(metrics,'Since fill',v?.fillTimeStatus==='verified'?elapsedLabel(v.filledAt):'Unknown');
    if(v?.markObservedAt)summary.append(element('span','history-mark tiny-note',`Position mark retrieved ${readableTime(v.markObservedAt)}${!state.ready||state.offline||state.tradeError?' · May be stale':''}`));
  }else summary.append(element('span','tiny-note',tradeStatusText(intent)));
  summary.append(metrics);row.append(summary);
  if(intent.filledQty>0)row.append(element('p','tiny-note','Price change compares this fill with the current account position mark. It is not realized profit or attributable trade P&L; Holdings shows broker-reported unrealized P&L. “Since fill” is not the age of every share still held.'));
  const card=tradeCard(intent);card.id='';row.append(card);return row;
}

function renderTrades() {
  const status = $('trading-status'); status.replaceChildren();
  const target = $('trade-intents'); target.replaceChildren();
  const proposals=$('claude-intents');proposals.replaceChildren();
  const trading = state.trading;
  const verified = state.ready && state.auth?.authenticated === true && !state.offline && !state.tradeError && Boolean(trading);
  const enabled = verified && trading.enabled;
  $('trading-activation').hidden = !state.auth?.authenticated || !trading?.configured || !trading.requiresCashOnlyActivation;
  $('trading-activate').hidden = $('trading-activation').hidden;
  renderShorting(trading);
  $('claude-drafts-access').hidden = !state.auth?.authenticated || !trading?.configured;
  $('claude-drafts-enable').hidden = trading?.claudeDraftsEnabled === true;
  $('claude-drafts-disable').hidden = trading?.claudeDraftsEnabled !== true;
  $('trading-pause').hidden=!state.auth?.authenticated || !trading?.configured;
  $('trading-pause').textContent=trading?.paused?'Resume new orders':'Pause new orders';
  $('claude-drafts-status').textContent = !verified
    ? 'Claude access status could not be verified. Refresh to check its saved status.'
    : trading?.claudeDraftsEnabled === true
    ? 'Claude trade drafts are allowed. Every order still needs your explicit approval.'
    : trading?.enabled ? 'Not allowed. Trade tools cannot read account data until you grant this access.'
      : 'Not allowed. Enable cash-only trading before granting this separate access.';
  $('trade-error').textContent = state.tradeError || state.tradeWarning; $('trade-error').hidden = !(state.tradeError || state.tradeWarning);
  $('trade-mode').textContent = enabled ? 'Live trading' : 'Review desk';
  $('trade-mode').className = enabled ? 'mode-label is-live' : 'mode-label';
  $('trade-notice').className = enabled ? 'is-live' : '';
  $('trade-notice').textContent = enabled
    ? 'Live trading is enabled. “Approve & send to Alpaca” attempts a real order.'
    : 'Real orders require verified trading availability and your explicit approval.';
  $('trade-sync').textContent = state.offline ? 'Offline · Actions disabled' : state.tradeError || (trading && !verified) ? 'Status unavailable' : trading ? `Checked ${readableTime(trading.checkedAt)}` : 'Not verified';
  status.className = 'trading-status ' + (!verified ? 'is-bad' : !trading.configured ? 'is-idle' : enabled ? 'is-ok' : trading.paused ? 'is-warn' : 'is-bad');
  if (!state.auth?.authenticated) return;
  status.append(element('p', '', !verified ? 'Trading availability could not be verified. Refresh before taking action.' : !trading.configured ? 'Live trading is not configured.' : enabled ? `${trading.accountLabel} · Cash-only trading enabled` : 'Live trading is blocked.'));
  if (verified && trading.configured) {
    for (const reason of trading.blockReasons) status.append(element('p', 'tiny-note', reason));
    status.append(element('p', 'tiny-note', `Exposure limits: ${trading.limits.grossPercent}% total, ${trading.limits.namePercent}% per name, ${trading.limits.sectorPercent}% per sector. Each submission is checked again.`));
    if(trading.transition){
      const l=trading.limits;
      status.append(element('p','message',`Temporary transition · ${l.dailyTurnoverPercent}% daily gross turnover · ${l.slicePercent}% per order · ${l.minIntervalMinutes===0?'No timed delay between approvals':`${l.minIntervalMinutes+1} minutes between approvals`} · ends ${readableTime(trading.transition.expiresAt)} (${trading.transition.expiresAt}, UTC). Each order needs your approval.`));
      if(!currentTradingPolicy())status.append(element('p','message message-error','The temporary policy ended. Refresh to load the normal limits; these transition cards cannot be sent.'));
    }

    // The blockers above can say cash is gone without saying where it went.
    const held=restingCashHeld();
    if(held.total>0){
      status.append(element('p','message',`$${held.total.toFixed(2)} of your cash is reserved by ${held.rows.length} resting buy order${held.rows.length===1?'':'s'}. It cannot fund any other buy until they fill, expire, or you cancel them.`));
      for(const row of held.rows){
        const away=row.away===null?'no live quote to compare'
          :`limit is ${Math.abs(row.away).toFixed(1)}% ${row.away<0?'below':'above'} the ask`;
        status.append(element('p','tiny-note',`${row.symbol}: ${row.qty} @ $${row.limit} holds $${row.reserved.toFixed(2)} · ${away} · rests until ${row.restUntil?readableTime(row.restUntil):'unknown'}. Cancel it on its card in Proposals to free the cash.`));
      }
    }
    if(trading.monitoringReady===false)status.append(element('p','tiny-note','Order reconciliation is not current. New orders are blocked; monitoring or a read-only order check can restore readiness.'));
  }
  const protection=$('protection-coverage');protection.replaceChildren();
  const shorts=(state.protection?.positions??[]).filter(p=>String(p.heldQty).startsWith('-'));
  const stops=(state.protection?.reviewedChildren??[]).filter(c=>cancellableProtection(c)||shorts.some(p=>p.symbol===c.symbol));
  const section=protection.closest('details');
  if(section)section.hidden=!(verified&&state.protection&&(shorts.length||stops.length));
  if(verified&&state.protection&&(shorts.length||stops.length)){
    // Unresolved short coverage blocks new shorts, so the section that explains
    // it must not stay folded away.
    const needsOwner=stops.some(c=>c.state==='UNKNOWN'&&c.reason===PROTECTION_MISMATCH_REASON);
    if(needsOwner||state.protection.unresolvedProtection)protection.closest('details')?.setAttribute('open','');
    protection.append(element('p','tiny-note','Stop coverage is based on broker orders. Stops have gaps, regular-session triggers, and broker expiry limits; they do not guarantee a fill price.'));
    for(const p of shorts)protection.append(element('p','tiny-note',`${p.symbol}: ${p.coverage} coverage; held ${p.heldQty}, protected ${p.protectedQty??'unknown'}, unprotected ${p.unprotectedQty??'unknown'} shares.`));
    if(state.protection.unresolvedProtection)protection.append(element('p','message message-error',`${state.protection.unresolvedProtection} short(s) have no complete buy-stop. New shorts are blocked until this is fixed.`));
    for(const child of stops){
      const row=element('div','protective-order');
      row.append(element('p','tiny-note',`${child.symbol}: reviewed stop USD ${child.stopPrice} for ${child.qty} shares · ${child.state.replaceAll('_',' ')} · ${child.filledQty} sold.`));
      // A broker that moves a reviewed stop away from its approved trigger used
      // to be unresolvable: the order was refused as protection, its state sat
      // at UNKNOWN, and UNKNOWN rendered no control at all, so the shares stayed
      // reserved and every buy stayed blocked with nothing for the owner to tap.
      const mismatched=child.state==='UNKNOWN'&&child.reason===PROTECTION_MISMATCH_REASON;
      if(cancellableProtection(child)){
        const review=element('details','protection-actions');
        // A stop the broker moved is the only thing blocking every buy, and it
        // was sitting behind two collapsed disclosures: the owner saw a summary
        // line and nothing else. Anything that needs a decision opens itself.
        if(mismatched)review.open=true;
        review.append(element('summary','',mismatched?'Resolve this stop: the broker changed its trigger':'Review removal of this protective stop'));
        if(mismatched)review.append(element('p','message message-error',`The broker is holding this order at a trigger that does not match the USD ${child.stopPrice} you approved, so it does not count as protection. It blocks no buys. Cancelling removes the unapproved order and releases these shares; it does not sell them.`));
        review.append(element('p','proposal-disclaimer','Removing this stop leaves its remaining shares unprotected. It does not sell them. An earlier discretionary sale needs a separate trade approval. A cancellation request is not confirmation; the stop may fill first.'));
        const button=element('button','button button-danger','Approve cancellation of this exact stop');button.type='button';button.dataset.protectionId=child.id;
        button.addEventListener('click',()=>void cancelReviewedProtection(child));review.append(button);row.append(review);
      }
      protection.append(row);
    }
  }
  const intents = [...state.intents].sort((a, b) => a.id === requestedTradeId ? -1 : b.id === requestedTradeId ? 1 : 0);
  const terminal=new Set(['FILLED','DECLINED','CANCELED','EXPIRED','REJECTED']);
  let proposalCount=0,manualCount=0;
  for(const intent of intents){
    if(terminal.has(tradeStatus(intent))){target.append(tradeHistory(intent));manualCount++;}
    else {proposals.append(tradeCard(intent));proposalCount++;}
  }
  $('claude-proposals-count').textContent=`${proposalCount} active`;
  if(!proposalCount)proposals.append(element('p','trade-empty','No active proposals. Saved trade requests from every source appear here for your approval.'));
  if(!manualCount)target.append(element('p','trade-empty','No order history. Buy or Sell prepares a review in Proposals before any order can be sent.'));
  if(!state.userSelectedTab&&requestedTradeId){const linked=intents.find(i=>i.id===requestedTradeId);if(linked)selectTab(!terminal.has(tradeStatus(linked))?'proposals':'holdings');}

}

async function createTrade() {
  // A bare return here is why "Review trade" looked broken on 2026-11-30: one
  // stale execution-discrepancy row set trading.enabled false, and the button
  // then did nothing at all, on every symbol, with the reason only on another
  // tab. Anything rendered must either act or say why it cannot.
  if (state.busy || state.loading || state.authBusy) return;
  if (!tradeAvailable() || !currentTradingPolicy() || !state.trading?.enabled) {
    const reasons = Array.isArray(state.trading?.blockReasons) ? state.trading.blockReasons.filter(r => typeof r === 'string' && r.length <= 256).slice(0, 4) : [];
    notify(state.tradeError ? 'Trade status could not be verified, so no ticket can be prepared. Refresh and try again.'
      : state.offline ? 'You are offline, so no ticket can be prepared.'
      : reasons.length ? `New orders are blocked, so this ticket was not prepared. ${reasons.join(' ')} Your ticket has been kept. See Status & Alerts.`
      : 'New orders are not available right now, so this ticket was not prepared. Your ticket has been kept. See Status & Alerts.', true);
    $('error').focus();
    return;
  }
  const value = field => $('trade-' + field).value.trim();
  const payload = {order:{symbol:value('symbol').toUpperCase(),side:value('side'),qty:value('qty'),limitPrice:value('limit'),timeInForce:'day'}};
  if(payload.order.side==='short'){
    if(!/^[1-9]\d*$/.test(payload.order.qty)){notify('A short must be a whole number of shares.',true);return;}
    payload.protection={type:'stop',stopPrice:value('stop'),timeInForce:'gtc',extendedHours:false};
    if(!validTradeProtection(payload)){notify('A short needs its protective buy-stop: enter an exact stop at least 2% ABOVE the short limit. No stop price is chosen automatically.',true);return;}
  }
  if(payload.order.side==='buy'&&value('stop')&&!stopsMandated()){notify('Buys carry no stop. Clear the stop field; only a short takes one.',true);return;}
  if(payload.order.side==='buy'&&value('stop')){
    if(!/^[1-9]\d*$/.test(payload.order.qty)){notify('A buy with a stop needs a positive whole-share quantity. Clear the stop to buy without one.',true);return;}
    payload.protection={type:'stop',stopPrice:value('stop'),timeInForce:'gtc',extendedHours:false};
    if(!validTradeProtection(payload)){notify('A buy stop must be an exact price below the buy limit, or left blank.',true);return;}
  }
  if (!tradeQuantity(payload.order.qty)) { notify('Enter a positive share quantity with up to 9 decimal places.', true); $('error').focus(); return; }
  if (!validManualPayload(payload)) { notify('Check the symbol, side, shares and decimal limit price before review.', true); $('error').focus(); return; }
  const notes=['analysis-reason','analysis-risk','analysis-source-title','analysis-source-url'].map(value);
  if(notes.some(Boolean)){
    payload.rationale='Attached analysis: '+notes[0];payload.risk=notes[1];payload.sources=[{title:notes[2],url:notes[3]}];
    if(!notes.every(Boolean)||!validTradePayload(payload)){notify('Complete all optional analysis fields with a valid source URL, or clear them to use a simple ticket.',true);return;}
  }
  let createdId = null;
  await perform(async () => {
    try {
      const result = await api('/api/trade-intents', payload);
      if (!validTradeIntent(result.intent) || result.intent.origin!=='manual' || result.intent.state !== 'PENDING' || !sameManualOrder(result.intent.payload, payload) || (payload.rationale!==undefined&&!sameTradePayload(result.intent.payload,payload)) || !validTrading(result.trading)) throw new Error('Unverified response');
      state.trading = result.trading;
      state.intents = [result.intent, ...state.intents.filter(intent => intent.id !== result.intent.id)];
      createdId = result.intent.id;
      clearTradeTicket(); $('trade-ticket').open = false;
      notify('Trade saved for review. No order was sent. Read the saved details before approving.');
    } catch (error) {
      // The server names the exact reason (WIDE_QUOTE, PRICE_MOVED, a limit).
      // Swallowing it left the owner with an unactionable message, so pass a
      // bounded server message through and keep the generic text otherwise.
      const reason = typeof error?.message === 'string' && error.status >= 400 && error.status < 500 && error.message.length <= 300 ? ` ${error.message}` : '';
      throw new Error(`Trade creation could not be confirmed.${reason} Refresh and check saved trades before resubmitting. Your ticket has been kept.`);
    }
  });
  if (createdId && state.auth?.authenticated) {goTo('proposals');document.getElementById('trade-' + createdId)?.focus();}
  else if (!$('error').hidden) $('error').focus();
}

// Approving a pair only records it. The server sends the short (first leg) when this asks it to advance, then the
// buy (second leg) once the short has filled in full. This asks every few seconds, starting at once, for at most
// 90 s or until the pair leaves OPENING/CLOSING; if the app is closed the server's minute cron advances the pair.
// The endpoint only sends a leg the owner already approved, after the same server checks, so polling confers no authority.
const PAIR_POLL_MS = 3000, PAIR_POLL_LIMIT_MS = 90000;
function pairProgressText(pair, action) {
  if (!pair || ['ORPHAN_SHORT', 'DRIFT'].includes(pair.state) || pair.reason) return 'Pair needs attention';
  if (pair.state === 'OPEN') return 'Short filled, buy sent';
  if (pair.state === 'CLOSED') return 'Pair closed';
  if (pair.shortFilledQty !== '0' || action === 'LEG2_PENDING') return 'Short filled, buy sent';
  return action === undefined || action === 'LEG1_PENDING' ? 'Sending short\u2026' : 'Waiting for short fill';
}
async function watchPair(intentId, pair) {
  const started = Date.now();
  state.pairProgress = {...(state.pairProgress ?? {}), [intentId]: pairProgressText(pair)};
  renderTrades();
  let first = true;
  while (Date.now() - started < PAIR_POLL_LIMIT_MS && ['OPENING', 'CLOSING'].includes(pair?.state) && state.auth?.authenticated) {
    if (!first) await new Promise(resolve => setTimeout(resolve, PAIR_POLL_MS));
    first = false;
    try {
      const result = await api(`/api/pairs/${encodeURIComponent(pair.id)}/advance`, {});
      if (!result || typeof result.pair?.id !== 'string' || result.pair.id !== pair.id) break;
      pair = result.pair;
      state.pairProgress = {...state.pairProgress, [intentId]: pairProgressText(pair, result.action)};
      renderTrades();
    } catch { state.pairProgress = {...state.pairProgress, [intentId]: 'Pair needs attention'}; renderTrades(); return; }
  }
  if (['OPENING', 'CLOSING'].includes(pair?.state)) { state.pairProgress = {...state.pairProgress, [intentId]: 'Pair needs attention'}; renderTrades(); }
}

async function decideTrade(intent, decision) {
  if (!tradeAvailable() || state.busy || state.loading || state.authBusy || !['approve', 'decline'].includes(decision) || tradeStatus(intent) !== 'PENDING') return;
  const current = state.intents.find(item => item.id === intent.id);
  if (!current || current.payloadHash !== intent.payloadHash || tradeStatus(current) !== 'PENDING' || !sameTradePayload(current.payload, intent.payload) || !sameTradeEvidence(current.evidence, intent.evidence)) return;
  if (decision === 'approve' && (!currentTradingPolicy() || !state.trading.enabled || intent.policyVersion !== state.trading.policyVersion || !currentTradeEvidence(intent) || !currentTradeEvidence(current) || !approvedProtectionTerms(current))) return;
  // The expiry sent is the one read back out of the control the owner can see,
  // so an approval can never bind a life the owner was not looking at.
  const restUntil = decision === 'approve' && restingIntent(current) ? restingChosenInstant(current) : null;
  if (decision === 'approve' && restingIntent(current) && (restUntil === null || restingExpiryBlockReason(current) !== null)) return;
  // This POST submits a live order, so it is the one wait the owner cannot be
  // spared. Name it on the button instead of just grimly disabling it.
  state.deciding = {id: intent.id, decision};
  try {
  await perform(async () => {
    try {
      const result = await api(`/api/trade-intents/${encodeURIComponent(intent.id)}/decision`, restUntil === null ? {decision,payloadHash:intent.payloadHash} : {decision,payloadHash:intent.payloadHash,restUntil});
      state.deciding = null;
      if (!validTradeIntent(result.intent) || result.intent.id !== intent.id || result.intent.payloadHash !== intent.payloadHash
        || !sameTradePayload(result.intent.payload, intent.payload) || !sameTradeEvidence(result.intent.evidence, intent.evidence) || !validTrading(result.trading)
        || (restUntil !== null && result.intent.restUntil !== restUntil)
        || (decision === 'decline' ? result.intent.state !== 'DECLINED' : ['PENDING', 'DECLINED'].includes(result.intent.state))) throw new Error('Unverified response');
      state.trading = result.trading;
      state.intents = state.intents.map(item => item.id === intent.id ? result.intent : item);
      notify(tradeStatusText(result.intent));
      if (decision === 'approve' && pairIntent(intent) && typeof result.pair?.id === 'string' && uuid.test(result.pair.id)) void watchPair(intent.id, result.pair);
    } catch { state.deciding = null; throw new Error('The trade decision could not be confirmed. Refresh to check the saved order status before taking another action. Do not resubmit an uncertain order.'); }
  });
  } finally { state.deciding = null; }
  if (!$('error').hidden) $('error').focus();
  else if (state.auth?.authenticated) document.getElementById('trade-' + intent.id)?.focus();
}

function renderShorting(trading) {
  const shorting = trading?.shorting, section = $('shorting-settings');
  // Shown only once cash-only trading is set up: shorting is added on top of it.
  section.hidden = !state.auth?.authenticated || !trading?.configured || !shorting || trading.requiresCashOnlyActivation;
  if (section.hidden) return;
  const canEdit = tradeAvailable() && !state.busy && !state.loading && !state.authBusy;
  $('shorting-status').textContent = shorting.enabled
    ? `Shorting is on. Shorts are easy-to-borrow only, whole shares, same-day orders, each with a mandatory buy-stop, and all shorts together stay within ${shorting.grossPercent}% of equity. Buys still spend only cash.`
    : `Shorting is off. Turning it on sets Alpaca's buying power to 2x (required to short at all) and allows short selling. Buys here still spend only cash; the margin only backs shorts. New shorts need $${shorting.minimumEquity.toLocaleString('en-US')} equity. This does not place a trade.`;
  $('shorting-enable').hidden = shorting.enabled;
  $('shorting-enable').disabled = !canEdit || shorting.enabled;
  $('shorting-disable').hidden = !shorting.enabled;
  $('shorting-disable').disabled = !canEdit || !shorting.enabled;
}

async function changeShorting(enable) {
  if (!tradeAvailable() || state.busy || state.loading || state.authBusy || !state.trading?.shorting) return;
  if (!confirm(enable
    ? 'Turn on shorting? Alpaca buying power becomes 2x and short selling is allowed. A short can lose more than it cost; each one will carry a mandatory buy-stop. No order is placed now.'
    : 'Turn shorting off? Alpaca goes back to 1x cash-only and blocks new shorts. Any short already open stays open with its stop until you cover it.')) return;
  await perform(async () => {
    try {
      const result = await api(enable ? '/api/trading/enable-shorting' : '/api/trading/activate', {});
      if (!validTrading(result.trading)) throw new Error('Unverified response');
      state.trading = result.trading;
      notify(enable
        ? (result.trading.shorting?.enabled ? 'Shorting is on. No order was sent.' : 'Shorting could not be confirmed on; the account was left cash-only. No order was sent.')
        : 'Shorting is off; the account is back to cash-only. No order was sent.');
    } catch (error) {
      const details = [], diagnostic = safeActivationDiagnostic(error?.activationDiagnostic);
      if (diagnostic) details.push(`${diagnostic.stage} / ${diagnostic.code}`);
      if (errorHTTPStatus(error?.status)) details.push(`HTTP ${error.status}`);
      throw new Error('Account setting changes could not be confirmed. Refresh to check trading availability before trying again.'
        + (details.length ? ` Diagnostic: ${details.join('; ')}.` : ''));
    }
  });
  if (!$('error').hidden) $('error').focus();
  else if (!$('message').hidden) $('message').focus();
}

async function activateTrading() {
  if (!tradeAvailable() || state.busy || state.loading || state.authBusy || !state.trading.requiresCashOnlyActivation) return;
  await perform(async () => {
    try {
      const result = await api('/api/trading/activate', {});
      if (!validTrading(result.trading)) throw new Error('Unverified response');
      state.trading = result.trading;
      notify(result.trading.enabled ? 'Cash-only trading enabled. No order was sent.' : 'Account settings checked. Trading remains blocked; review the status above. No order was sent.');
    } catch (error) {
      const details = [], diagnostic = safeActivationDiagnostic(error?.activationDiagnostic);
      if (diagnostic) details.push(`${diagnostic.stage} / ${diagnostic.code}`);
      if (errorHTTPStatus(error?.status)) details.push(`HTTP ${error.status}`);
      if (diagnostic && diagnostic.brokerStatus !== null) details.push(`broker HTTP ${diagnostic.brokerStatus}`);
      throw new Error('Account setting changes could not be confirmed. Refresh to check trading availability before trying again.'
        + (details.length ? ` Diagnostic: ${details.join('; ')}.` : ''));
    }
  });
  if (!$('error').hidden) $('error').focus();
  else if (!$('message').hidden) $('message').focus();
}

async function allowClaudeDrafts(enabled = true) {
  if (!tradeAvailable() || state.busy || state.loading || state.authBusy || (enabled && !state.trading.enabled) || state.trading.claudeDraftsEnabled === enabled) return;
  await perform(async () => {
    try {
      const result = await api('/api/trading/claude-access', {enabled});
      if (!validTrading(result.trading) || result.trading.claudeDraftsEnabled !== enabled) throw new Error('Unverified response');
      state.trading = result.trading;
      notify(enabled ? 'Claude trade drafts are allowed. No order was sent. Only your explicit trade approval can submit an order.' : 'Claude account access and new trade drafts are disabled. Existing reviews and broker orders are unchanged.');
    } catch (error) {
      throw new Error('Claude access could not be confirmed. Refresh to check its saved status before trying again.'
        + (errorHTTPStatus(error?.status) ? ` Diagnostic: HTTP ${error.status}.` : ''));
    }
  });
  if (!$('error').hidden) $('error').focus();
  else if (!$('message').hidden) $('message').focus();
}

function validProtection(value){
  const number=value=>typeof value==='string'&&/^\d+(?:\.\d+)?$/.test(value)&&value.length<=50;
  return value&&typeof value.automaticNewPositionProtection==='boolean'&&value.guaranteedFill===false&&Array.isArray(value.positions)&&value.positions.length<=500
    &&value.positions.every(p=>p&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(p.symbol)&&['none','partial','full','unknown'].includes(p.coverage)&&number(p.heldQty)&&[p.protectedQty,p.unprotectedQty].every(v=>v===null||number(v)))
    &&(value.reviewedChildren===undefined||Array.isArray(value.reviewedChildren)&&value.reviewedChildren.length<=250&&value.reviewedChildren.every(validProtectiveChild))
    &&(value.unresolvedProtection===undefined||healthCount(value.unresolvedProtection));
}
function validProtectiveChild(c){
  return c&&uuid.test(c.id??'')&&uuid.test(c.parentId??'')&&typeof c.parentPayloadHash==='string'&&/^[a-f0-9]{64}$/i.test(c.parentPayloadHash)
    &&typeof c.symbol==='string'&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(c.symbol)&&tradePrice(c.stopPrice)
    &&Number.isSafeInteger(c.qty)&&c.qty>0&&c.qty<=999999999&&Number.isFinite(c.filledQty)&&c.filledQty>=0&&c.filledQty<=c.qty
    &&(c.filledAveragePrice===undefined||c.filledAveragePrice===null||tradePrice(c.filledAveragePrice))
    &&(c.lastFillAt===undefined||c.lastFillAt===null||validTimestamp(c.lastFillAt))
    &&['CLAIMED','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED','CANCELED','EXPIRED','REJECTED'].includes(c.state)
    // cancellableProtection reads reason, so it must be a typed value and not
    // whatever the response happened to carry.
    &&(c.reason===undefined||c.reason===null||typeof c.reason==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(c.reason));
}
async function cancelReviewedProtection(child){
  if(!tradeAvailable()||state.busy||state.loading||state.authBusy||!validProtectiveChild(child))return;
  const current=state.protection?.reviewedChildren?.find(c=>c.id===child.id);
  if(!current||current.parentPayloadHash!==child.parentPayloadHash)return;
  // Anything rendered must either act or say why it cannot. A bare return here
  // is what made the one control that mattered look broken.
  if(!cancellableProtection(current)){notify('This stop is no longer in a state this control can cancel. Refresh to see its current status.',true);return;}
  await perform(async()=>{
    const result=await api(`/api/trade-intents/${encodeURIComponent(child.parentId)}/cancel-protection`,{payloadHash:child.parentPayloadHash,protectionId:child.id});
    if(!validTradeIntent(result.intent)||result.intent.id!==child.parentId||result.intent.payloadHash!==child.parentPayloadHash||!validProtectiveChild(result.protection)||result.protection.id!==child.id||result.protection.stopPrice!==child.stopPrice||!validTrading(result.trading))throw new Error('Stop cancellation could not be verified. Refresh before taking another action.');
    state.trading=result.trading;state.protection.reviewedChildren=state.protection.reviewedChildren.map(c=>c.id===child.id?result.protection:c);
    notify(result.cancel?.confirmed===true&&result.protection.state==='CANCELED'?'Alpaca confirmed this protective stop was canceled. Its unsold shares are now unprotected.':'Cancellation was requested but is not confirmed. The stop may still be active or have filled; refresh to check.');
    state.nextRefreshAt=Date.now();
  });
}
async function pauseTrading(){
  if(!tradeAvailable()||state.busy||state.loading||state.authBusy)return;
  const paused=state.trading.paused!==true;
  await perform(async()=>{
    const result=await api('/api/trading/pause',{paused,reason:paused?'Owner paused new orders in Trade Review.':'Owner resumed new orders in Trade Review.'});
    if(!validTrading(result.trading)||result.trading.paused!==paused)throw new Error('Pause status could not be confirmed. Refresh before taking another action.');
    state.trading=result.trading;notify(paused?'New order submission is paused. Existing broker orders remain active.':'Pause removed. Every new order still needs your approval and current checks.');
  });
}
async function controlTrade(intent,action){
  if(!tradeAvailable()||state.busy||state.loading||state.authBusy)return;
  const current=state.intents.find(i=>i.id===intent.id);
  if(!current||current.payloadHash!==intent.payloadHash)return;
  const recovering=['confirm_not_submitted','acknowledge_discrepancy'].includes(action),route=recovering?'recover':action;
  if(!['recover','reconcile','cancel'].includes(route))return;
  const body={payloadHash:intent.payloadHash};
  if(recovering){body.action=action;body.note='Owner requested the verified recovery action in Trade Review.';}
  if(action==='acknowledge_discrepancy'){
    const audit=state.orderAudits?.[intent.id];if(!audit?.discrepancy||(missingOrderAudit(audit)&&!canAcknowledgeNoSubmission(current)))return;body.auditId=audit.id;
  }
  if(action==='reconcile'&&state.noSubmissionProofs)delete state.noSubmissionProofs[intent.id];
  await perform(async()=>{
    const result=await api(`/api/trade-intents/${encodeURIComponent(intent.id)}/${route}`,body);
    if(!validTradeIntent(result.intent)||result.intent.id!==intent.id||result.intent.payloadHash!==intent.payloadHash||!sameTradePayload(result.intent.payload,intent.payload)||!validTrading(result.trading))throw new Error('The order action could not be verified. Refresh and check Alpaca before taking another action.');
    state.trading=result.trading;state.intents=state.intents.map(i=>i.id===intent.id?result.intent:i);
    if(result.audit){
      const a=result.audit,o=a.observation;
      const noSubmission=verifiedNoSubmissionAudit(a);
      if(!uuid.test(a.id)||!validTimestamp(a.observedAt)||typeof a.discrepancy!=='boolean'||!o||(!['order','missing','invalid'].includes(o.kind)&&!noSubmission)||(o.state!==undefined&&!tradeStates.has(o.state))||(o.filledQty!==undefined&&(!Number.isFinite(Number(o.filledQty))||Number(o.filledQty)<0)))throw new Error('Reconciliation evidence could not be verified. No discrepancy was acknowledged.');
      if(noSubmission){state.noSubmissionProofs??={};state.noSubmissionProofs[intent.id]={audit:a,payloadHash:result.intent.payloadHash};}
      else {state.orderAudits??={};state.orderAudits[intent.id]=a;}
    }
    notify(action==='cancel'&&result.intent.state!=='CANCELED'?'Cancellation requested or awaiting verification. Fills may still occur; refresh to check the broker result.':tradeStatusText(result.intent));
  });
}

function detail(list, title, value) {
  const cell = element('div');
  cell.append(element('dt', '', title), element('dd', '', value));
  list.append(cell);
}

function reviewText(title, text, risk = false) {
  const section = element('div', risk ? 'review-text review-risk' : 'review-text');
  section.append(element('h4', '', title), element('p', '', text));
  return section;
}

// ---- Today -----------------------------------------------------------------
// One screen that answers "is anything waiting on me?" before anything else.
// Everything here is derived from state the desk already loads, so Today can
// never be fresher or staler than the tab beside it, and it fetches nothing.
function accountEquity(){
  const account=state.broker?.account;
  if(!account)return null;
  return Object.hasOwn(account,'displayEquity')?account.displayEquity:account.equity??null;
}
function renderTodayHero(){
  const host=$('today-hero');host.replaceChildren();
  if(!state.auth?.authenticated)return;
  const totals=validPortfolioTotals(state.broker?.portfolioTotals)?state.broker.portfolioTotals:null;
  const account=validAccountSummary(state.broker?.accountSummary)?state.broker.accountSummary:null;
  host.append(element('p','eyebrow','PORTFOLIO VALUE'));
  const headline=element('div','hero-value-line');
  headline.append(element('span','today-value',usdTotal(accountEquity())));
  // The big number is account equity, so the change beside it must be account
  // equity's own change over the charted period -- the same figure Holdings
  // reports as Period P&L. It used to show holdings-only intraday P&L, which is
  // a different basis against a different denominator, so the two screens
  // disagreed about "today" with nothing on either saying why.
  const performance=portfolioHistoryEntry()?.data?.performance;
  const label=portfolioHistoryEntry()?.data?.window?.label;
  const equityChange=performance&&performance.equityChange!==null?performance.equityChange:null;
  const equityPercent=performance&&typeof performance.returnPercent==='number'?performance.returnPercent:null;
  const arrow=equityPercent===null?'':equityPercent>0?'↑ ':equityPercent<0?'↓ ':'';
  const period=label?label.toLowerCase():state.holdingRange;
  headline.append(element('span',`hero-change ${changeClass(equityPercent??(equityChange===null?null:Number(equityChange)))}`,
    equityChange===null?'Account change unavailable'
      :equityPercent===null?`${usdTotal(equityChange)} ${period}`
      :`${arrow}${usdTotal(equityChange)} · ${percent(equityPercent)} ${period}`));
  host.append(headline);
  // Coloured where a figure is a gain or a loss, muted where it is provenance.
  const sub=element('p','hero-sub');
  const plain=text=>sub.append(element('span','',text));
  const money=(prefix,value,amount)=>{
    if(prefix)sub.append(element('span','',prefix));
    sub.append(element('span',`hero-sub-figure ${changeClass(amount)}`,value));
  };
  plain(state.offline?'Offline · these values may be stale'
    :holdingsCurrent()?`Regular-session IEX marks · checked ${readableTime(state.broker.checkedAt)}`
    :'Holdings are unavailable or stale. Refresh before acting on these numbers.');
  if(totals&&totals.dayUnrealizedPl!==null&&totals.dayUnrealizedPlPercent!==null){
    // Named "Holdings today" on purpose: it excludes cash and is measured
    // against each position's previous close, so it will not equal the
    // account's session change above and should not look as though it should.
    money(' · Holdings today ',`${usdTotal(totals.dayUnrealizedPl)} · ${percent(totals.dayUnrealizedPlPercent)}`,totals.dayUnrealizedPlPercent);
  }
  if(totals&&totals.unrealizedPl!==null){
    money(' · Open P&L ',usdTotal(totals.unrealizedPl),Number(totals.unrealizedPl));
    plain(` across ${totals.positionCount} ${totals.positionCount===1?'position':'positions'}`);
  } else if(totals) plain(` · ${totals.positionCount} ${totals.positionCount===1?'position':'positions'}`);
  if(account?.initialCapital){
    plain(` · Since your ${usdTotal(account.initialCapital)} start `);
    sub.append(element('span',`hero-sub-figure ${changeClass(account.equityChangePercent)}`,
      `${usdTotal(account.equityChange)} · ${percent(account.equityChangePercent)}`));
  }
  host.append(sub);
  host.append(renderHeroChart());
}
// The account series is one equity value per bucket, so there is no candle to
// draw for it -- the open/high/low/close shown here is of the plotted series
// over the chosen period, which is a real summary and not an invented bar.
function heroOhlcLine(points){
  if(!points||points.length<2)return null;
  const values=points.map(point=>point.equity);
  return `O ${usdTotal(String(values[0]))} · H ${usdTotal(String(Math.max(...values)))} · L ${usdTotal(String(Math.min(...values)))} · C ${usdTotal(String(values.at(-1)))}`;
}
function renderHeroChart(){
  const wrap=element('section','hero-chart');
  wrap.append(chartControls({candlesReal:false}));
  const entry=portfolioHistoryEntry(),data=entry?.data;
  const summary=heroOhlcLine(data?.points);
  if(summary)wrap.append(element('p','hero-ohlc',summary));
  if(entry?.error)wrap.append(element('p','tiny-note','Account history could not be verified for this period. The portfolio value above is unaffected.'));
  else if(!data)wrap.append(element('p','tiny-note','Loading account history…'));
  else wrap.append(makePortfolioChart(data,entry));
  return wrap;
}
// A decision the owner has not made outranks every notice. Alerts below it are
// things that already happened and that the desk used to show only if you went
// looking: an order refused before it was sent, a stop that sold on its own.
function needsYouItems(){
  const items=[],day=86400000,now=Date.now();
  for(const intent of state.intents??[]){
    if(pairIntent(intent)&&tradeStatus(intent)==='PENDING'){
      const [a,b]=intent.payload.pair.legs;
      items.push({kind:'decision',id:intent.id,side:a.order.side,expiresAt:intent.expiresAt,
        title:`Pair trade: ${a.order.symbol} / ${b.order.symbol}`,detail:`${sideLabel(a.order.side)} ${a.order.qty} ${a.order.symbol}, ${sideLabel(b.order.side).toLowerCase()} ${b.order.qty} ${b.order.symbol}`});
      continue;
    }
    const order=intent.payload?.order;
    if(!order||tradeStatus(intent)!=='PENDING')continue;
    items.push({kind:'decision',id:intent.id,side:order.side,expiresAt:intent.expiresAt,
      title:`${sideLabel(order.side)} ${order.qty} ${order.symbol}`,
      detail:`Limit ${usd(order.limitPrice)}${['buy','short'].includes(order.side)&&intent.payload.protection?` · stop ${usd(intent.payload.protection.stopPrice)}`:''}`});
  }
  if(state.trading&&state.trading.enabled===false){
    const reasons=Array.isArray(state.trading.blockReasons)?state.trading.blockReasons.filter(r=>typeof r==='string'&&r.length<=256).slice(0,4):[];
    items.push({kind:'alert',tone:'warn',title:'New orders are blocked',
      detail:reasons.length?reasons.join(' '):'Trading is not available right now.',action:{label:'Open Status & Alerts',tab:'settings'}});
  }
  for(const intent of state.intents??[]){
    const order=intent.payload?.order;
    if(!order||!localPreflightRejection(intent))continue;
    if(!validTimestamp(intent.updatedAt)||now-Date.parse(intent.updatedAt)>day)continue;
    items.push({kind:'alert',tone:'warn',
      title:`${sideLabel(order.side)} ${order.symbol} was refused before it was sent`,
      detail:`${REFUSAL_TEXT[intent.reason]??intent.reason+'.'} Nothing reached Alpaca and no shares moved.`,
      action:{label:'See the card',proposal:intent.id}});
  }
  for(const row of recentFills().filter(row=>row.kind==='stop'&&now-Date.parse(row.at)<=7*day).slice(0,3))
    items.push({kind:'alert',tone:'warn',title:`A stop sold ${row.symbol} without asking you`,
      detail:`${row.qty} ${row.qty===1?'share':'shares'}${row.price===null?'':` at ${usdTotal(String(row.price))}`} on ${readableTime(row.at)}. You authorised this when you approved the buy.`});
  const exposed=(state.protection?.positions??[]).filter(row=>String(row.heldQty).startsWith('-')&&(row.coverage==='none'||row.coverage==='partial'));
  if(exposed.length)items.push({kind:'alert',tone:'warn',
    title:`${exposed.length} ${exposed.length===1?'short has':'shorts have'} no complete buy-stop`,
    detail:`${exposed.slice(0,6).map(row=>row.symbol).join(', ')}.`,action:{label:'Open Status & Alerts',tab:'settings'}});
  const incidents=(state.health?.incidents??[]).filter(row=>!row.resolvedAt&&!row.pending);
  if(incidents.length)items.push({kind:'alert',tone:'info',
    title:`${incidents.length} operational ${incidents.length===1?'check needs':'checks need'} attention`,
    detail:`${incidents.slice(0,3).map(row=>`${row.kind} ${row.code.replaceAll('_',' ').toLowerCase()}`).join(' · ')}.`,
    action:{label:'Open Status & Alerts',tab:'settings'}});
  return items;
}
function renderToday(){
  renderTodayHero();renderCapacity();
  const list=$('needs-list'),count=$('needs-count'),alerts=$('alerts-list'),alertCount=$('alerts-count');
  list.replaceChildren();alerts.replaceChildren();count.textContent='';alertCount.textContent='';
  if(!state.auth?.authenticated)return;
  const items=needsYouItems();
  const decisions=items.filter(item=>item.kind==='decision'),notices=items.filter(item=>item.kind!=='decision');
  count.textContent=decisions.length?`${decisions.length} ${decisions.length===1?'decision':'decisions'}`:'All clear';
  alertCount.textContent=notices.length?`${notices.length} ${notices.length===1?'alert':'alerts'}`:'Nothing outstanding';
  if(!decisions.length)list.append(element('p','trade-empty','No order is waiting on you.'));
  if(!notices.length)alerts.append(element('p','trade-empty','Nothing else needs a look.'));
  for(const item of items){
    const decision=item.kind==='decision';
    const card=element(decision?'article':'div',`needs-item needs-${item.kind}${item.tone?' needs-'+item.tone:''}`);
    if(decision){
      const top=element('div','needs-item-top');
      top.append(element('span',`needs-side needs-side-${item.side}`,sideLabel(item.side)));
      const clock=element('time','needs-item-clock');clock.dataset.tradeExpires=item.expiresAt;top.append(clock);
      card.append(top);
    }
    card.append(element('p','needs-item-title',item.title));
    if(item.detail)card.append(element('p','needs-item-detail',item.detail));
    if(decision){
      const button=element('button','button button-primary','Review this order');button.type='button';
      button.addEventListener('click',()=>showHoldingProposal(item.id));card.append(button);
    }else if(item.action){
      const button=element('button','button button-secondary',item.action.label);button.type='button';
      button.addEventListener('click',()=>item.action.proposal?showHoldingProposal(item.action.proposal):goTo(item.action.tab));
      card.append(button);
    }
    (decision?list:alerts).append(card);
  }
}
function renderCapacity(){
  const host=$('capacity-body');host.replaceChildren();
  if(!state.auth?.authenticated)return;
  const totals=validPortfolioTotals(state.broker?.portfolioTotals)?state.broker.portfolioTotals:null;
  const account=validAccountSummary(state.broker?.accountSummary)?state.broker.accountSummary:null;
  const equity=Number(accountEquity()),invested=Number(totals?.marketValue);
  const share=Number.isFinite(equity)&&equity>0&&Number.isFinite(invested)?invested/equity*100:null;
  const values=element('dl','holdings-summary-metrics');
  detail(values,'Available cash',usdTotal(account?.availableCash));
  detail(values,'Invested',usdTotal(totals?.marketValue));
  detail(values,'Share invested',percent(share));
  detail(values,'Holdings',totals?String(totals.positionCount):'—');
  host.append(values,element('p','tiny-note','Share invested is current holdings measured against account equity. It is an observation, not a target. Nothing here reserves cash or authorises an order.'));
}

function render() {
  renderAuth();
  renderToday();
  renderPosition();
  selectTab(state.activeTab);
  renderHealth();
  renderBroker();
  renderHoldings();
  renderResearch();
  renderTrades();
  updateControls();
  updateClocks();
}

// The rail carries the same counts the owner would otherwise have to open a
// tab to find: how many holdings, how many cards waiting, whether anything is
// wrong. A zero or absent value renders nothing rather than a misleading 0.
function renderRailMeta(){
  const set=(id,text,kind)=>{
    const node=document.getElementById(id);if(!node)return;
    node.textContent=text??'';
    node.className='rail-meta'+(text&&kind?' '+kind:'');
    if(kind==='rail-dot'&&text)node.setAttribute('aria-label','Needs attention');else node.removeAttribute('aria-label');
  };
  const positions=Array.isArray(state.broker?.positions)?state.broker.positions.length:null;
  set('meta-holdings',positions===null||positions===0?'':String(positions));
  const pending=(state.intents??[]).filter(intent=>tradeStatus(intent)==='PENDING').length;
  set('meta-proposals',pending?String(pending):'','rail-badge');
  const unwell=(state.health?.incidents??[]).some(row=>!row.resolvedAt&&!row.pending)||state.healthError||state.trading?.enabled===false;
  set('meta-settings',unwell?'·':'','rail-dot');
}
// Market state and the time of the last successful read belong above the
// content, not buried: a stale desk that looks live is the dangerous failure.
// One pill per fact the desk already holds. Colour means state: ok, idle,
// warn (needs attention) or bad (error or blocked).
function renderStatusStrip(){
  const host=$('status-pills');host.replaceChildren();
  if(!state.auth?.authenticated)return;
  const pill=(tone,name,value)=>{const item=element('span',`status-pill is-${tone}`);item.append(element('span','status-pill-name',name),element('span','status-pill-value',value));host.append(item);};
  const trading=state.trading;
  if(state.offline)pill('bad','Connection','Offline');
  if(!state.ready||state.offline||state.tradeError||!trading)pill(state.loading?'idle':'bad','Orders',state.loading?'Checking':'Unverified');
  else if(!trading.configured)pill('idle','Orders','Not set up');
  else if(trading.paused)pill('warn','Orders','Paused');
  else if(!trading.enabled)pill('bad','Orders','Blocked');
  else pill('ok','Orders','Live');
  if(trading?.shorting)pill(trading.shorting.enabled?'ok':'idle','Shorting',trading.shorting.enabled?'On':'Off');
  const h=state.health;
  // No reading yet is not a fault: only a read that failed says "Unavailable".
  if(state.healthError){pill(state.loading?'idle':'bad','Monitor',state.loading?'Checking…':'Unavailable');return;}
  const age=h?Date.now()-Date.parse(h.checkedAt):Infinity;
  if(!h||age>180000){pill('idle','Monitor','Checking…');return;}
  // Judge the scheduled run against the reading's own time, not the screen's.
  const ran=Date.parse(h.lastCronAt),lag=Date.parse(h.checkedAt)-ran;
  const onTime=Number.isFinite(ran)&&lag>=-2000&&lag<=180000;
  // An old request failure nothing can reverify stays on the Status tab only.
  // PROTECTION_UNRESOLVED now means an unprotected short, so it is shown.
  const quiet=code=>code==='UNVERIFIED';
  const open=h.incidents.filter(row=>row.resolvedAt===null&&!row.pending&&!quiet(row.code)).length;
  const failing=h.observations.filter(row=>!row.ok&&!row.pending);
  if(!onTime)pill('warn','Monitor','Late');
  else if(open)pill('warn','Monitor',`${open} ${open===1?'issue':'issues'}`);
  else if(failing.some(row=>!quiet(row.code))||(!h.healthy&&!failing.length&&!h.incidents.some(row=>row.resolvedAt===null)&&!h.observations.some(row=>row.pending)))pill('warn','Monitor','Check');
  else pill('ok','Monitor','OK');
}
function renderTopbar(){
  const pill=$('market-pill'),label=$('refresh-label');
  const snapshot=state.broker;
  const known=Boolean(state.auth?.authenticated&&snapshot?.configured&&typeof snapshot.marketOpen==='boolean');
  pill.hidden=!known;
  if(known){
    // Compact on purpose: the pill shares one row with Back and Refresh on a
    // phone, and the full close label is already in the line under the value.
    const session=snapshot.displaySession;
    const closedAt=session?.basis==='regular_close'&&validTimestamp(session.asOf)
      ?new Date(session.asOf).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}):null;
    pill.textContent=snapshot.marketOpen?'Market open':closedAt?`Market closed · ${closedAt}`:'Market closed';
    pill.className='market-pill'+(snapshot.marketOpen?' is-open':'');
  }
  renderStatusStrip();
  if(label)label.textContent=state.loading?'Refreshing…'
    :validTimestamp(snapshot?.checkedAt)?'Updated '+new Date(snapshot.checkedAt).toLocaleTimeString()
    :'Refresh';
}

// The ticket asked for a quantity, a limit and a stop, then said nothing about
// what they add up to until a card already existed. This computes it from the
// fields as they are typed, and shows nothing for a number it cannot verify.
function renderTicketPreview(){
  const host=$('ticket-preview');if(!host)return;
  host.replaceChildren();
  const side=$('trade-side').value,symbol=$('trade-symbol').value.trim().toUpperCase();
  const qty=Number($('trade-qty').value.trim()),limit=Number($('trade-limit').value.trim()),stop=Number($('trade-stop').value.trim());
  const sized=Number.isFinite(qty)&&qty>0&&Number.isFinite(limit)&&limit>0;
  if(!side||!symbol||!sized){
    host.append(element('p','tiny-note','Enter a side, symbol, quantity and limit to see what this order would cost and risk.'));
    return;
  }
  host.append(element('h4','',buysShares(side)?'If this fills in full':side==='short'?'If this short fills in full':'If this sells in full'));
  const notional=qty*limit,list=element('dl','ticket-preview-list');
  const row=(label,value,tone)=>{
    const box=element('div');box.append(element('dt','',label),element('dd',tone??'',value));list.append(box);
  };
  row(buysShares(side)?'Cost':side==='short'?'Short-sale proceeds (owed back)':'Proceeds',usdTotal(notional.toFixed(2)));
  const summary=validAccountSummary(state.broker?.accountSummary)?state.broker.accountSummary:null;
  const cash=summary?.availableCash==null?null:Number(summary.availableCash);
  if(cash!==null&&Number.isFinite(cash)&&side!=='short')row('Cash after',usdTotal((buysShares(side)?Math.max(0,cash-notional):cash+notional).toFixed(2)));
  if(side==='short'&&Number.isFinite(stop)&&stop>limit){
    row('Loss if the stop fills at its trigger',usdTotal((qty*(stop-limit)).toFixed(2)),'is-negative');
    row('Stop distance',`+${((stop-limit)/limit*100).toFixed(2)}%`,'is-negative');
  }
  if(side==='buy'&&Number.isFinite(stop)&&stop>0&&stop<limit){
    row('Most you can lose',usdTotal((qty*(limit-stop)).toFixed(2)),'is-negative');
    row('Stop distance',`−${((limit-stop)/limit*100).toFixed(2)}%`,'is-negative');
  }
  const equity=Number(accountEquity());
  if(Number.isFinite(equity)&&equity>0)row('Share of the account',`${(notional/equity*100).toFixed(1)}%`);
  host.append(list);
  if(side==='buy'&&Number.isFinite(stop)&&stop>0&&stop<limit)
    host.append(element('p','tiny-note','“Most you can lose” assumes the stop fills exactly at its trigger. A triggered stop becomes a market sell, so the real fill can be worse.'));
  host.append(element('p','tiny-note','Arithmetic only. Nothing here reserves cash, checks a quote or sends an order.'));
}

// The live book, on the screen where the owner types a limit. Without it they
// were pricing from a number they could not see, and the server requires the
// limit to be marketable at that instant: a buy needs ask <= limit, a sell
// needs bid >= limit. Every refusal today came from that gap.
const LIMIT_BUFFER_PERCENT=1.00;
function bufferedLimit(side,bid,ask){
  const touch=buysShares(side)?ask:bid;
  if(!Number.isFinite(touch)||touch<=0)return null;
  const margin=Math.max(0.01,touch*LIMIT_BUFFER_PERCENT/100);
  const raw=buysShares(side)?touch+margin:touch-margin;
  if(!(raw>0))return null;
  // Round the way the side needs: up for a buy, down for a sell, so rounding
  // can never push the limit back inside the quote it was meant to clear.
  const places=raw>=1?2:4,factor=10**places;
  return ((buysShares(side)?Math.ceil(raw*factor):Math.floor(raw*factor))/factor).toFixed(places);
}
function renderTicketQuote(){
  const host=$('ticket-quote');if(!host)return;
  host.replaceChildren();
  const symbol=$('trade-symbol').value.trim().toUpperCase(),side=$('trade-side').value;
  if(!/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol))return;
  const quote=state.quotes?.data?.quotes?.[symbol];
  if(!quote||quote.status!=='available'){
    host.append(element('p','tiny-note',`No usable quote for ${symbol} yet. The limit is still checked against the live book when the card is saved.`));
    return;
  }
  const row=element('div','ticket-quote-row');
  for(const [label,value] of [['Bid',usd(quote.bid)],['Ask',usd(quote.ask)],['Spread',usd(quote.spread)]]){
    const cell=element('span','ticket-quote-cell');
    cell.append(element('span','ticket-quote-label',label),element('span','ticket-quote-value',value));
    row.append(cell);
  }
  host.append(row);
  if(!side){host.append(element('p','tiny-note','Choose a side to price this against the book.'));return;}
  const suggested=bufferedLimit(side,Number(quote.bid),Number(quote.ask));
  if(suggested){
    const apply=element('button','button button-secondary ticket-quote-apply',
      `Use ${buysShares(side)?'ask':'bid'} ${usd(suggested)}`);
    apply.type='button';
    apply.addEventListener('click',()=>{$('trade-limit').value=suggested;renderTicketPreview();renderTicketQuote();});
    host.append(apply);
    host.append(element('p','tiny-note',`${buysShares(side)?'Ask':'Bid'} ${usd(buysShares(side)?quote.ask:quote.bid)} plus a ${LIMIT_BUFFER_PERCENT}% margin, so a tick against you does not refuse the order. A marketable limit fills at the opposing quote, not at your limit.`));
  }
  const typed=Number($('trade-limit').value.trim());
  if(Number.isFinite(typed)&&typed>0){
    const marketable=buysShares(side)?typed>=Number(quote.ask):typed<=Number(quote.bid);
    host.append(element('p',`ticket-quote-verdict ${marketable?'is-positive':'is-negative'}`,marketable
      ?`Marketable now: ${usd(typed)} is ${buysShares(side)?'at or above the ask':'at or below the bid'}.`
      :`NOT marketable: ${usd(typed)} is ${buysShares(side)?'below the ask':'above the bid'}, so saving this card will be refused.`));
  }
  host.append(element('p','tiny-note',`Observed ${readableTime(quote.observedAt)}. The book moves; the card is checked again when it is saved and again when you approve it.`));
}

function updateControls() {
  $('refresh').disabled = state.loading || state.busy || state.authBusy;
  $('refresh').setAttribute('aria-busy', String(Boolean(state.loading)));
  showPressedState();
  renderTopbar();
  renderRailMeta();
  renderBackControl();
  renderTicketPreview();
  renderTicketQuote();
  updateNotificationState();
  updateAuthControls();
  updateTradeControls();
  renderSecurity();
}

function updateClocks() {
  updateHealthStatus();
  if(state.renderedReadinessFresh!==readinessIsFresh())renderHealth();
  // The review window is a real deadline, so the bar has to drain with it
  // rather than sit at a decorative fixed width.
  document.querySelectorAll('[data-review-expires]').forEach((bar) => {
    const ends=Date.parse(bar.dataset.reviewExpires),began=Date.parse(bar.dataset.reviewIssued);
    const span=ends-began,left=ends-Date.now();
    bar.style.width=Number.isFinite(span)&&span>0?`${Math.max(0,Math.min(100,left/span*100)).toFixed(1)}%`:'0%';
  });
  document.querySelectorAll('time[data-trade-expires]').forEach((clock) => {
    const remaining = Math.max(0, Math.floor((Date.parse(clock.dataset.tradeExpires) - Date.now()) / 1000));
    clock.textContent = remaining > 0 ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')} remaining` : 'Review expired';
  });
  updateTradeControls();
  if (document.visibilityState === 'visible' && state.auth?.authenticated && !state.offline && !state.loading && !state.busy && !state.authBusy
      && Date.now() >= (state.nextRefreshAt ?? Infinity)) void load();
}

async function load() {
  if (state.loading || state.authBusy) return;
  const generation=connectivityGeneration;
  const connectionChanged=()=>generation!==connectivityGeneration||state.offline||navigator.onLine===false;
  state.loading = true;
  state.nextRefreshAt = Date.now() + 30_000;
  $('trade-intents').setAttribute('aria-busy', 'true');
  updateControls();
  try {
    const auth = await api('/api/auth/status');
    if(connectionChanged()){state.ready=false;return;}
    if (typeof auth.enrolled !== 'boolean' || typeof auth.authenticated !== 'boolean') throw new Error('Sign-in status could not be verified. Please refresh.');
    state.auth = auth;
    if (!auth.authenticated) {
      clearPrivateState();
      notify('', true);
      return;
    }
    const [session, research, broker, trades, health] = await Promise.all([
      api('/api/session'),
      api('/api/research').then((data) => ({ data })).catch((error) => ({ error })),
      api('/api/broker').then((data) => ({ data })).catch((error) => ({ error })),
      api('/api/trade-intents').then((data) => ({ data })).catch((error) => ({ error })),
      api('/api/health').then((data) => ({ data })).catch(() => ({ error: true })),
    ]);
    if(connectionChanged()){state.ready=false;return;}
    // A research- or broker-only 401 may arrive while other reads succeed. Never
    // restore private data after api() has revoked the local session state.
    if (!state.auth?.authenticated) throw new Error('Your session expired. Sign in again to view your inbox.');
    if (!session || typeof session.user?.name !== 'string' || !session.user.name.trim() || session.user.name.length > 100
      || !(session.vapidPublicKey === null || (typeof session.vapidPublicKey === 'string' && session.vapidPublicKey.length <= 256))) {
      throw new Error('The service returned an unverified session. Review is disabled until it can be verified.');
    }
    state.session = session;
    state.healthError = Boolean(health.error || !validHealth(health.data));
    if (!state.healthError) state.health = health.data;
    if (trades.error || !validTrading(trades.data?.trading) || !Array.isArray(trades.data?.intents)) {
      state.trading = null;
      state.tradeError = 'Trade status could not be verified. Saved details may be stale. Refresh before taking action.';
      state.tradeWarning = '';
    } else {
      state.trading = trades.data.trading;
      // Show every card that verifies. Dropping the whole list because one row
      // failed made real pending proposals invisible with no explanation.
      const verified = trades.data.intents.filter(validTradeIntent), hidden = trades.data.intents.length - verified.length;
      state.intents = verified;
      state.hiddenIntents = hidden;
      state.protection = validProtection(trades.data.protection) ? trades.data.protection : null;
      if(Array.isArray(trades.data.executionAudits)){
        state.orderAudits={};
        for(const a of trades.data.executionAudits.slice(0,25))if(a&&uuid.test(a.id)&&uuid.test(a.intentId)&&validTimestamp(a.observedAt)&&a.discrepancy===true&&a.observation&&['order','missing','invalid'].includes(a.observation.kind)&&(a.observation.state===undefined||tradeStates.has(a.observation.state))&&(a.observation.filledQty===undefined||(/^\d+(?:\.\d+)?$/.test(a.observation.filledQty)&&a.observation.filledQty.length<=50))){
          const previous=state.orderAudits[a.intentId];
          // A missing-order lookup must never hide a separate unresolved broker
          // order or invalid observation, regardless of the response ordering.
          if(!previous||(missingOrderAudit(previous)&&!missingOrderAudit(a)))state.orderAudits[a.intentId]=a;
        }
      }
      state.tradeError = '';
      state.tradeWarning = hidden ? `${hidden} saved trade${hidden===1?'':'s'} could not be verified and ${hidden===1?'is':'are'} hidden. The trades shown below are unaffected and can still be approved.` : '';
    }
    if (research.error) state.researchError = `Research could not be refreshed: ${research.error.message} Previously loaded notes may be stale.`;
    else if (!Array.isArray(research.data?.reports) || !research.data.reports.every(validResearchReport)) state.researchError = 'The research response could not be verified. Previously loaded notes may be stale.';
    else {
      state.reports = research.data.reports;
      state.researchError = '';
      state.researchUpdatedAt = Date.now();
    }
    // Never display broker error bodies or retain balances after a failed read.
    if (broker.error || !validBrokerSnapshot(broker.data)) {
      state.broker = null;
      state.brokerError = 'Account snapshot is unavailable. Refresh to try again.';
      clearPortfolioHistory();
    } else {
      const previousSession=state.broker?.displaySession,nextSession=broker.data.displaySession;
      if(previousSession&&nextSession&&(previousSession.basis!==nextSession.basis||nextSession.basis==='regular_close'&&previousSession.asOf!==nextSession.asOf)){
        clearPortfolioHistory();state.holdingHistoryCache={};
      }
      state.broker = broker.data;
      state.brokerError = '';
    }
    state.ready = true;
    state.offline = false;
    void prepareServiceWorker();
    notify('', true);
  } catch (error) {
    if(connectionChanged()){state.ready=false;return;}
    state.ready = false;
    if (state.auth?.authenticated) state.tradeError = 'Trade status could not be verified. Saved details may be stale. Refresh before taking action.';
    notify(error.message, true);
  } finally {
    const failed = !state.ready || state.healthError || state.tradeError || state.brokerError || state.researchError;
    state.refreshFailures = failed ? Math.min(4, (state.refreshFailures ?? 0) + 1) : 0;
    state.nextRefreshAt = Date.now() + Math.min(300_000, 30_000 * 2 ** state.refreshFailures);
    state.loading = false;
    $('trade-intents').setAttribute('aria-busy', 'false');
    render();
    reloadIfOutdated();
    if(state.expandedHolding)void loadHoldingDetails(state.expandedHolding);
    void loadHoldingHistory();
    void loadPortfolioHistory();
    void loadStatusGrid();
    void loadQuotes();
    if(generation!==connectivityGeneration&&!state.offline&&!state.busy&&!state.authBusy)void load();
  }
}

async function perform(action) {
  if (!state.ready || state.busy || state.loading || state.authBusy) return;
  state.busy = true;
  notify('');
  notify('', true);
  updateControls();
  let failure = '';
  try { await action(); } catch (error) { failure = error.message; }
  finally {
    // Paint the verified result BEFORE refreshing. An action that succeeded has
    // already written server-confirmed state into `state`, while load() costs a
    // serial /api/auth/status round trip plus the slowest of five reads, one of
    // which (/api/broker) calls Alpaca. Waiting for all of that is why an
    // approved card sat unchanged -- still reading "Approve & send to Alpaca"
    // -- for a second or more after the order had already gone. The refresh
    // still runs, it just no longer gates the pixels; load() sets
    // state.loading synchronously, so controls stay disabled across the gap.
    state.busy = false;
    if (!failure) render();
    await load();
    updateControls();
    // load() clears the error banner when its own reads succeed, so a failure
    // raised by the action itself has to be re-stated after it, not before.
    if (failure) notify(failure, true);
  }
}

function validPushCounts(result) {
  return result && Number.isInteger(result.accepted) && result.accepted >= 0 && Number.isInteger(result.failed) && result.failed >= 0;
}

function pushFailureDetails(result) {
  if (!Array.isArray(result?.failures)) return '';
  // Match the server's finite diagnostic vocabulary. Never reflect a provider
  // body, URL, arbitrary exception name or other unverified server text.
  const providerCodes = new Set(['BadTtl','BadUrgency','BadWebPushRequest','BadWebPushTopic','VapidPkHashMismatch','IdleTimeout','BadAuthorizationHeader','BadJwtToken','BadVapidPublicKey','BadPath','MethodNotAllowed','PayloadTooLarge','TooManyRequests','InternalServerError','ServiceUnavailable','Shutdown','Unregistered','BadWebPushToken','Unspecified']);
  const runtimeCodes = new Set(['OperationError','DataError','TypeError','TimeoutError','AbortError','InvalidAccessError','NotSupportedError','Unspecified']);
  const details = [];
  for (const failure of result.failures.slice(0, 5)) {
    if (failure?.stage === 'push' && Number.isInteger(failure.status) && failure.status >= 300 && failure.status <= 599 && providerCodes.has(failure.code)) {
      details.push(`push: HTTP ${failure.status} ${failure.code}`);
    } else if (['prepare', 'transport'].includes(failure?.stage) && failure.status === null && runtimeCodes.has(failure.code)) {
      details.push(`${failure.stage}: ${failure.code}`);
    }
  }
  return details.length ? ` Details: ${details.join('; ')}.` : '';
}

function pushOutcome(result) {
  if (result?.unavailable) return 'Notifications are not configured yet. No push was sent.';
  if (!validPushCounts(result)) return 'Push status is unknown. Check your phone before trying again.';
  if (result.accepted > 0) return `Accepted by the push service for ${result.accepted} device${result.accepted === 1 ? '' : 's'}. Check your phone to confirm receipt.${result.failed ? ' Some notification attempts failed.' + pushFailureDetails(result) : ''}`;
  if (result.failed > 0) return 'The notification attempt failed. No phone delivery is confirmed.' + pushFailureDetails(result);
  return 'No notification subscriptions are available. Open this app from your Home Screen and enable notifications first.';
}

function standalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
}

function setPushStage(stage) {
  state.pushStage = stage;
  updateNotificationState();
}

function pushFailure(stage, error) {
  // Browser and server error messages can contain device URLs. Only expose a
  // known error category, never a raw message, endpoint or encryption key.
  const names = ['NotAllowedError', 'SecurityError', 'NotSupportedError', 'AbortError', 'InvalidStateError', 'NetworkError', 'TypeError'];
  const name = names.includes(error?.name) ? ` (${error.name})` : '';
  const message = `${stage} failed${name}. No phone delivery is confirmed.`;
  setPushStage(message);
  return new Error(message);
}

function updateNotificationState() {
  let message = 'Checking notification setup…';
  let enabled = false;
  const configured = typeof state.session?.vapidPublicKey === 'string' && state.session.vapidPublicKey.length > 0;
  if (!state.ready) message = 'Sign-in and a connection are needed to set up alerts.';
  else if (!configured) message = 'Notifications are not configured yet. You can still review saved trades here.';
  else if (!pushSupported()) message = 'Push is unavailable in this browser. Use Safari and add this app to your Home Screen.';
  else if (!standalone()) message = 'Open Trade Review from your Home Screen to enable alerts.';
  else if (Notification.permission === 'denied') message = 'Notifications are blocked. Allow Trade Review notifications in iPhone Settings, then reopen the app.';
  else if (state.pushError) message = state.pushError;
  else if (!state.registration) message = 'Preparing notifications. If this persists, reload the app.';
  else if (state.subscription && state.pushSyncedAt>0 && Notification.permission === 'granted') {
    message = 'This browser has a saved notification subscription. Send a test to check phone delivery.';
    enabled = true;
  } else message = 'Ready to ask your permission. Tap Enable notifications below.';
  $('notification-status').textContent = message;
  $('notification-dot').classList.toggle('ready', enabled);
  $('enable-notifications').textContent = state.subscription ? 'Reconnect notifications' : 'Enable notifications';
  $('enable-notifications').disabled = !state.ready || state.busy || state.loading || state.authBusy || state.preparingPush || !configured || !pushSupported() || !standalone() || !state.registration || Notification.permission === 'denied';
  $('send-test').disabled = !state.ready || state.busy || state.loading || state.authBusy || state.preparingPush || !configured || !enabled;
  const permission = 'Notification' in window && ['default', 'granted', 'denied'].includes(Notification.permission) ? Notification.permission : 'unavailable';
  const worker = state.registration?.active ? 'ready' : state.preparingPush ? 'pending' : 'unavailable';
  $('notification-diagnostics').textContent = `Home Screen: ${standalone() ? 'yes' : 'no'}. Permission: ${permission}. Worker: ${worker}. Local subscription: ${state.subscription ? 'yes' : 'no'}. Last action: ${state.pushStage}.`;
}

function applicationServerKey(value) {
  const bytes = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bytes, (character) => character.charCodeAt(0));
}
function matchingPushKey(subscription) {
  try {
    const expected=applicationServerKey(state.session.vapidPublicKey);
    const actual=new Uint8Array(subscription?.options?.applicationServerKey||[]);
    return actual.length===expected.length&&actual.every((byte,i)=>byte===expected[i]);
  } catch { return false; }
}

async function prepareServiceWorker() {
  if (!state.auth?.authenticated || !state.ready || state.offline || !pushSupported() || state.preparingPush || Date.now()-state.pushCheckedAt<60000) return;
  state.pushCheckedAt=Date.now();
  state.preparingPush = true;
  let stage = 'Preparing worker';
  try {
    if(!state.registration){
      setPushStage(stage);
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      let timer;
      try {state.registration=await Promise.race([navigator.serviceWorker.ready,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Worker unavailable')),12000);})]);}
      finally{clearTimeout(timer);}
    }
    if(!state.auth?.authenticated||!state.ready||state.offline)return;
    stage = 'Checking local subscription';
    state.subscription = await state.registration.pushManager.getSubscription();
    if(!state.auth?.authenticated||!state.ready||state.offline)return;
    if(state.subscription&&Notification.permission==='granted'&&standalone()){
      state.pushSyncedAt=0;
      if(!matchingPushKey(state.subscription)){
        state.pushError='Notification keys changed or could not be verified. Tap Reconnect notifications to repair this device.';
        setPushStage('Reconnect notifications required; no alert sent');
        return;
      }
      stage='Saving subscription';
      const saved=await api('/api/subscriptions',state.subscription.toJSON());
      if(saved?.ok!==true)throw new Error('Subscription not confirmed');
      if(!state.auth?.authenticated||!state.ready||state.offline)return;
      const recovering=Boolean(state.pushError)||!state.pushStage.includes('delivery unconfirmed');
      state.pushSyncedAt=Date.now();state.pushError='';
      if(recovering)setPushStage('Subscription saved; delivery unconfirmed');
    }else{
      state.pushSyncedAt=0;state.pushError='';
      setPushStage('Setup checked; no alert sent');
    }
  } catch (error) {
    state.pushSyncedAt=0;
    pushFailure(stage, error);
    state.pushError = 'Notification setup is unavailable. Reload after checking your connection and sign-in.';
  } finally {
    state.preparingPush = false;
    updateNotificationState();
  }
}

$('refresh').addEventListener('click', () => void load());
$('desk-back').addEventListener('click', goBack);
$('trade-create').addEventListener('click', () => void createTrade());
$('trade-clear').addEventListener('click', () => { if (!state.busy && !state.loading && !state.authBusy) clearTradeTicket(); });
$('trading-activate').addEventListener('click', () => void activateTrading());
$('shorting-enable').addEventListener('click', () => void changeShorting(true));
$('shorting-disable').addEventListener('click', () => void changeShorting(false));
$('claude-drafts-enable').addEventListener('click', () => void allowClaudeDrafts());
$('claude-drafts-disable').addEventListener('click', () => void allowClaudeDrafts(false));
$('trading-pause').addEventListener('click', () => void pauseTrading());
$('sign-in').addEventListener('click', () => void authenticate(false));
$('create-passkey').addEventListener('click', () => void authenticate(true));
$('sign-out').addEventListener('click', () => void signOut());
$('security-refresh').addEventListener('click', () => void loadSecurity());
$('security-add').addEventListener('click', () => void securityAction('add'));
$('security-recovery-create').addEventListener('click', () => void securityAction('recovery'));
$('security-logout-all').addEventListener('click', () => void signOut(true));
$('recover-passkey').addEventListener('click', () => void recoverPasskey());
$('setup-code').addEventListener('input', updateAuthControls);
// The read-out has to follow the fields as they are typed, not only a refresh.
for(const field of ['symbol','side','qty','limit','stop'])
  for(const event of ['input','change'])$('trade-'+field).addEventListener(event,()=>{renderTicketPreview();renderTicketQuote();});
// A new symbol needs its own book, so the ticket asks for one as it is typed.
for(const event of ['input','change'])$('trade-symbol').addEventListener(event,()=>void loadQuotes());
$('setup-code').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); void authenticate(true); }
});
$('send-test').addEventListener('click', () => void perform(async () => {
  setPushStage('Sending test');
  try {
    const result = await api('/api/notifications/test', {});
    const valid = validPushCounts(result);
    const outcome = !valid || result.unavailable ? 'Push result unavailable; delivery unconfirmed' : result.accepted > 0 ? 'Accepted by push service; delivery unconfirmed' : result.failed > 0 ? 'Push attempt failed; delivery unconfirmed' : 'No saved subscriptions; no alert sent';
    setPushStage(outcome + (valid && !result.unavailable && result.failed > 0 ? pushFailureDetails(result) : ''));
    notify(pushOutcome(result));
  } catch (error) { throw pushFailure('Sending test', error); }
}));
$('enable-notifications').addEventListener('click', () => {
  if (!state.ready || state.busy || state.loading || state.authBusy || !pushSupported() || !standalone() || !state.registration) return;
  // Request in the click handler, before any network call, to retain user activation.
  let permission;
  let stage = 'Requesting permission';
  setPushStage(stage);
  try { permission = Notification.requestPermission(); }
  catch (error) { notify(pushFailure(stage, error).message, true); return; }
  void perform(async () => {
    try {
      if (await permission !== 'granted') {
        setPushStage('Permission not granted; no alert sent');
        notify('Notifications were not enabled. Allow them in Settings before trying again.', true);
        return;
      }
      stage = 'Checking local subscription';
      setPushStage(stage);
      let subscription = await state.registration.pushManager.getSubscription();
      if(subscription&&!matchingPushKey(subscription)){
        stage='Reconnecting subscription';setPushStage(stage);
        if(!await subscription.unsubscribe())throw new Error('Subscription reset was not confirmed');
        subscription=null;state.subscription=null;state.pushSyncedAt=0;
      }
      if (!subscription) {
        stage = 'Subscribing';
        setPushStage(stage);
        subscription = await state.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(state.session.vapidPublicKey) });
      }
      state.subscription = subscription;
      stage = 'Saving subscription';
      setPushStage(stage);
      state.pushCheckedAt=Date.now();state.pushSyncedAt=0;
      if((await api('/api/subscriptions', subscription.toJSON()))?.ok!==true)throw new Error('Subscription not confirmed');
      state.pushSyncedAt=Date.now();
      state.pushError = '';
      setPushStage('Subscription saved; delivery unconfirmed');
      notify('Notification subscription saved. Send a test and check your iPhone to confirm it arrives.');
    } catch (error) { throw pushFailure(stage, error); }
  });
});
document.addEventListener('visibilitychange', () => {
  if(document.visibilityState!=='visible')disposeExpandedChart();
  if (document.visibilityState === 'visible' && !state.busy && !state.authBusy) void load();
});
navigator.serviceWorker?.addEventListener?.('message', event => {
  if (event.data?.type !== 'trade-review-refresh') return;
  state.nextRefreshAt = Date.now();
  if (document.visibilityState === 'visible' && state.auth?.authenticated && !state.offline && !state.loading && !state.busy && !state.authBusy) void load();
});
window.addEventListener('online', () => {
  state.offline = false;
  if (!state.busy && !state.authBusy) void load();
});
window.addEventListener('offline', () => {
  connectivityGeneration++;
  for(const [symbol,entry]of Object.entries(state.holdingDetails))if(entry.loading)delete state.holdingDetails[symbol];
  for(const [key,entry]of Object.entries(state.holdingHistoryCache))if(entry.loading)delete state.holdingHistoryCache[key];
  for(const [key,entry]of Object.entries(state.portfolioHistoryCache))if(entry.loading)delete state.portfolioHistoryCache[key];
  state.ready = false;
  state.offline = true;
  notify('You are offline. Decisions are disabled until the saved status can be refreshed.', true);
  updateResearchStatus();
  renderBroker();
  renderHoldings();
  renderTrades();
  renderHealth();
  updateControls();
});
setInterval(updateClocks, 1000);
void load();
