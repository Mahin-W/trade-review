import {LIVE_POLICY,protectionRequiredFrom} from './live-risk.mjs';

const ID='transition-20261118-noon-v1';
const START='2026-11-18T14:45:00.000Z',END='2026-11-18T17:00:00.000Z',CLOSE_END='2026-11-18T20:30:00.000Z';
const keys='accountId,activatedAt,expiresAt,id,inventory,inventoryHash,snapshotAt,startsAt';
const stamp=value=>typeof value==='string'&&/^2026-11-18T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString()===value;

// Only an operator-installed secret can authorize this exact dated transition.
// Any malformed/expired configuration falls back to the unchanged base policy.
// Running unhedged is a distinct policy, so it gets a distinct version string.
// An approval records the version it was reviewed under and POLICY_CHANGED
// refuses to execute it under another, so flipping the flag retires every card
// reviewed under the old rules instead of silently re-interpreting it.
function unhedged(env){
 return protectionRequiredFrom(env)?LIVE_POLICY
  :Object.freeze({...LIVE_POLICY,protectionRequired:false,version:`${LIVE_POLICY.version}-unhedged`});
}
export function effectiveLivePolicy(env,at){
 const base=unhedged(env);
 if(!Number.isSafeInteger(at)||typeof env?.LIVE_TRANSITION_CONFIG!=='string'||env.LIVE_TRANSITION_CONFIG.length>20000)return base;
 let c;try{c=JSON.parse(env.LIVE_TRANSITION_CONFIG);}catch{return base;}
 if(!c||Array.isArray(c)||Object.keys(c).sort().join(',')!==keys||c.id!==ID||typeof env.ALPACA_EXPECTED_ACCOUNT_ID!=='string'||!env.ALPACA_EXPECTED_ACCOUNT_ID||c.accountId!==env.ALPACA_EXPECTED_ACCOUNT_ID||c.startsAt!==START||![END,CLOSE_END].includes(c.expiresAt)||!stamp(c.activatedAt)||!stamp(c.snapshotAt)||Date.parse(c.snapshotAt)>Date.parse(c.activatedAt)||Date.parse(c.activatedAt)>=Date.parse(c.expiresAt)||at<Math.max(Date.parse(START),Date.parse(c.activatedAt))||at>=Date.parse(c.expiresAt)||typeof c.inventoryHash!=='string'||! /^[a-f0-9]{64}$/.test(c.inventoryHash)||!Array.isArray(c.inventory)||c.inventory.length>50)return base;
 const seen=new Set(),inventory=[];
 for(const row of c.inventory){
  if(!row||Array.isArray(row)||Object.keys(row).sort().join(',')!=='maxQty,symbol'||!Object.hasOwn(LIVE_POLICY.allowedAssets,row.symbol)||seen.has(row.symbol)||typeof row.maxQty!=='string'||row.maxQty.length>32||! /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(row.maxQty)||Number(row.maxQty)<=0||Number(row.maxQty)>1e12)return base;
  seen.add(row.symbol);inventory.push(Object.freeze({symbol:row.symbol,maxQty:row.maxQty}));
 }
 const transition=Object.freeze({id:ID,active:true,activatedAt:c.activatedAt,startsAt:START,expiresAt:c.expiresAt,inventoryHash:c.inventoryHash,inventory:Object.freeze(inventory)});
 return Object.freeze({...base,version:`${base.version===LIVE_POLICY.version?'':'unhedged-'}${ID}-r3-${c.expiresAt===END?'noon':'close'}-${c.inventoryHash.slice(0,32)}`,namePercent:10,dailyTurnoverPercent:120,initialTurnoverPercent:120,slicePercent:10,minIntervalMinutes:0,transition});
}

export function publicTransition(policy){
 const t=policy?.transition;
 return t?{id:t.id,active:true,activatedAt:t.activatedAt,expiresAt:t.expiresAt,inventoryHash:t.inventoryHash}:undefined;
}
