const validProposalId = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

const healthLabels = new Map([
  ['broker', 'Broker connection'], ['quotes', 'Market data'],
  ['calendar', 'Market calendar'], ['research', 'Research checks'],
  ['order', 'Order status'], ['reconciliation', 'Order reconciliation'],
  ['requests', 'App or connector'], ['push', 'Push notifications'],
  ['backup', 'Backup monitor'], ['cron', 'Scheduled monitor'],
  ['service', 'Trade Review service'],
  ['protection','Protective stops'],
  ['pair_bars','Pair price history'],
]);
const tradeLabels = new Map([
  ['ACKNOWLEDGED','Alpaca accepted your order. This is not a confirmed fill.'],
  ['PARTIALLY_FILLED','Your order is partially filled. Open Trade Review for the recorded status.'],
  ['FILLED','Your order is filled. Open Trade Review for the recorded status.'],
  ['CANCELED','Your order was canceled. Check whether any shares filled before cancellation.'],
  ['EXPIRED','Your order expired. Check whether any shares filled before expiry.'],
  ['REJECTED','Your order was rejected. Open Trade Review for its saved status.'],
]);
const protectionLabels = new Map([
  ['ACKNOWLEDGED','Alpaca accepted your protective stop. It has not filled.'],
  ['PARTIALLY_FILLED','Your protective stop partially filled. Open Trade Review for its recorded status.'],
  ['FILLED','Your protective stop filled. Open Trade Review for its recorded status.'],
  ['CANCELED','Your protective stop was canceled. Open Trade Review to check remaining protection.'],
  ['EXPIRED','Your protective stop expired. Open Trade Review to check remaining protection.'],
  ['REJECTED','Your protective stop was rejected. Open Trade Review to check remaining protection.'],
]);
const tradeRank = state => state==='ACKNOWLEDGED'?1:state==='PARTIALLY_FILLED'?2:tradeLabels.has(state)?3:0;
const safeSymbol = /^[A-Z][A-Z0-9.-]{0,14}$/, safeQty = /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/;
// Name the reviewed trade in the alert itself. Only the symbol, side and
// quantity already in the push payload are shown: never a price, account value
// or holding. Anything unrecognised falls back to the generic wording.
function proposalBody(payload){
  const symbol=payload.tradeSymbol, side=payload.tradeSide, qty=payload.tradeQty;
  if(typeof symbol!=='string'||!safeSymbol.test(symbol)||!['buy','sell','short','cover'].includes(side)
    ||typeof qty!=='string'||qty.length>24||!safeQty.test(qty)||!(Number(qty)>0)){
    return 'A trade is ready for review. Your explicit approval is required before submission.';
  }
  return `${{buy:'Buy',sell:'Sell',short:'Short',cover:'Cover'}[side]} ${qty} ${symbol} is ready for review. Your explicit approval is required before submission.`;
}
let pushTail=Promise.resolve();
async function currentTradeNotice(id,incoming,protective=false,proposal='A trade is ready for review. Your explicit approval is required before submission.') {
  const labels=protective?protectionLabels:tradeLabels;
  // Only a random review/child ID and finite status are retained. This is never a
  // cached account response, actionable review, or source of execution state.
  try {
    const cache=await caches.open('trade-review-notification-stages-v1');
    // A parent entry fill must never hide its child's later stop acceptance.
    const key=new URL('/__notification-stage/'+(protective?'protection/':'')+id,self.location.origin).href;
    const oldResponse=await cache.match(key),old=oldResponse?await oldResponse.json():null;
    const recent=old&&Number.isSafeInteger(old.at)&&old.at<=Date.now()&&Date.now()-old.at<48*60*60*1000&&labels.has(old.state);
    const state=recent&&tradeRank(old.state)>=tradeRank(incoming)?old.state:incoming;
    if(labels.has(state)){
      await cache.put(key,new Response(JSON.stringify({state,at:Date.now()}),{headers:{'Content-Type':'application/json'}}));
      const keys=await cache.keys();
      for(const stale of keys.slice(0,Math.max(0,keys.length-512)))await cache.delete(stale);
    }
    return labels.get(state)||(protective?'Protective stop status updated. Open Trade Review to check the latest saved status.':proposal);
  } catch {
    return protective?'Protective stop status updated. Open Trade Review to check the latest saved status.':'Order status updated. Open Trade Review to check the latest saved status.';
  }
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Do not cache authenticated pages or private API responses. Offline review
// must never present a saved approval as a current, actionable proposal.
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data?.json() || {}; } catch { /* Show a generic alert. */ }
  const proposalId = typeof payload.proposalId === 'string' && validProposalId.test(payload.proposalId) ? payload.proposalId : null;
  const researchId = typeof payload.researchId === 'string' && validProposalId.test(payload.researchId) ? payload.researchId : null;
  const tradeId = typeof payload.tradeIntentId === 'string' && validProposalId.test(payload.tradeIntentId) ? payload.tradeIntentId : null;
  const protective = payload.protectionId !== undefined || payload.protectionState !== undefined;
  const protectionId = tradeId && typeof payload.protectionId === 'string' && validProposalId.test(payload.protectionId)
    && protectionLabels.has(payload.protectionState) && payload.tradeState === undefined ? payload.protectionId : null;
  const healthId = typeof payload.healthAlertId === 'string' && validProposalId.test(payload.healthAlertId) && ['problem','recovered'].includes(payload.healthState) ? payload.healthAlertId : null;
  const choices=[['research',researchId],['proposal',proposalId],['trade',protective?null:tradeId],['protection',protectionId],['health',healthId]].filter(([,id])=>id);
  const [kind,id]=choices.length===1&&(!protective||protectionId)?choices[0]:[null,null];
  const url = kind === 'protection' ? `/?trade=${encodeURIComponent(tradeId)}` : kind ? `/?${kind}=${encodeURIComponent(id)}` : '/';
  const healthLabel = healthLabels.get(payload.healthComponent);
  // Protective coverage is the one check that stops the account trading, so its
  // alert has to say that. "Protective stops: attention required" was true and
  // useless: the owner had no way to know buying had stopped until they noticed
  // a session produce no cards at all.
  const protectionHealth = payload.healthComponent === 'protection';
  const healthBody = protectionHealth
    ? (payload.healthState === 'recovered'
      ? 'Buys resumed. Protective coverage is complete again.'
      : 'BUYS STOPPED: a holding has no working protective stop, so no new order can be proposed. Open Status & Alerts to restore a stop or override the block.')
    : healthLabel
    ? `${healthLabel}: ${payload.healthState === 'recovered' ? 'recovered' : 'attention required'}. Open Trade Review to check current health.`
    : `An operational check ${payload.healthState === 'recovered' ? 'recovered' : 'needs attention'}. Open Trade Review to check current health.`;
  const work=pushTail.then(async () => {
    const tradeBody = kind === 'protection' ? await currentTradeNotice(id,payload.protectionState,true)
      : kind === 'trade' ? await currentTradeNotice(id,payload.tradeState,false,proposalBody(payload)) : null;
    await self.registration.showNotification('Trade Review', {
    body: kind === 'health' ? healthBody : kind === 'research' ? 'A research note is ready. Open your private inbox to read it.' : kind === 'proposal' ? 'A test proposal is ready for your review. No real trade will be made.' : kind === 'trade' || kind === 'protection' ? tradeBody : 'Open Trade Review to check your inbox.',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: kind ? `${kind}-${id}` : 'trade-review-inbox',
    data: { url },
    });
    try {
      const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true});
      for (const client of windows) {
        try { if (new URL(client.url).origin === self.location.origin) client.postMessage({type:'trade-review-refresh'}); } catch {}
      }
    } catch { /* Displayed alerts do not depend on a foreground window. */ }
  });
  pushTail=work.catch(()=>{});
  event.waitUntil(work);
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let destination = new URL('/', self.location.origin);
  try {
    const candidate = new URL(event.notification.data?.url || '/', self.location.origin);
    const proposalId = candidate.searchParams.get('proposal');
    const researchId = candidate.searchParams.get('research');
    const tradeId = candidate.searchParams.get('trade');
    const healthId = candidate.searchParams.get('health');
    const choices=[['research',researchId],['proposal',proposalId],['trade',tradeId],['health',healthId]].filter(([,id])=>id);
    const [kind,id]=choices.length===1?choices[0]:[null,null];
    if (candidate.origin === self.location.origin && candidate.pathname === '/' && kind && candidate.searchParams.getAll(kind).length === 1 && validProposalId.test(id)) {
      destination.searchParams.set(kind, id);
    }
  } catch { /* Invalid data opens the inbox only. */ }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      try {
        if (new URL(client.url).origin === self.location.origin && 'navigate' in client) {
          await client.navigate(destination.href);
          return client.focus();
        }
      } catch { /* Try another same-origin window or open the inbox. */ }
    }
    return self.clients.openWindow(destination.href);
  })());
});
