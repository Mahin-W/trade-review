import { refreshPairBars, pairBarsNeedsRefresh } from './pair-bars.mjs';
import { createReadTransport } from './market-data.mjs';
import { createWatchdog } from './watchdog.mjs';

// Scheduled-job bodies, kept out of worker.mjs because every named export of the Workers entry module is treated as
// a handler. This module must never import worker.mjs: runPairAdvance takes `tradingFactory` and runProtectionCron
// takes `protection` (worker.mjs's runScheduledProtection) as injected options.
export const PAIR_BARS_CRON='0 13 * * 1-5';
// Every minute, and ONLY this: continue pairs the owner already approved (send leg 2 once leg 1 filled). When nothing
// is in flight it costs a single indexed D1 read.
export const PAIR_ADVANCE_CRON='* * * * *';
export async function runPairAdvance(env,{tradingFactory}={}){
  const trading=await tradingFactory(env,{owner:'owner'});
  return trading.advanceOpenPairs({limit:1});
}
export async function runPairBarsRefresh(env,{refresh=refreshPairBars,transportFactory=createReadTransport,now=Date.now,watchdogFactory=createWatchdog}={}){
  let result;
  try{result=await refresh({db:env.DB,request:transportFactory(env,{timeoutMs:10000,maxBytes:3_000_000}),now:now()});}
  catch{result={ok:false,code:'PROVIDER_UNAVAILABLE'};}
  console.log(JSON.stringify({event:'pair_bars_refresh',ok:result.ok===true,...(result.ok?{symbols:result.symbols,missing:result.missing}:{code:result.code})}));
  // A partial refresh (some symbols without bars) is a warning, not an outage: the health model has no
  // warning state, so it is recorded ok and only logged, never paged. Telemetry must never break the run.
  try{await watchdogFactory(env,{now}).observe({component:'pair_bars',ok:result.ok===true,...(result.ok?{}:{code:result.code})});}catch{}
  return result;
}
// Self-heal for a cold or failed pair-bar cache. Everything is swallowed: this runs after the
// protective work and must never alter its result or throw into it.
export async function runPairBarsSelfHeal(env,{needsRefresh=pairBarsNeedsRefresh,refresh=runPairBarsRefresh,now=Date.now}={}){
  try{
    if(!await needsRefresh({db:env.DB,now:now()}))return null;
    return await refresh(env,{now});
  }catch{return null;}
}
// Protection first; the self-heal gets the leftover subrequest budget (protection measures 33/50 worst case,
// a refresh adds at most ~10) and its outcome, good or bad, never reaches the protection result.
export async function runProtectionCron(env,{protection,selfHeal=runPairBarsSelfHeal}={}){
  try{return await protection(env);}
  finally{try{await selfHeal(env);}catch{}}
}
