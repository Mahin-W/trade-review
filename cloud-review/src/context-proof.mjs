import {ReviewError} from './errors.mjs';
import { QUOTE_MAX_AGE_MS, SYSTEM_MAX_AGE_MS, FUTURE_SKEW_MS } from './freshness.mjs';
// Window rules come from the shared contract the browser also imports, so the
// two can never disagree about which proofs are valid.
export {LIVE_REVIEW_MILLISECONDS, CREATE_WINDOW_MILLISECONDS, supportedCreateWindow, supportedLiveReviewDuration} from '../public/review-contract.js';
import {LIVE_REVIEW_MILLISECONDS, CREATE_WINDOW_MILLISECONDS, supportedCreateWindow, supportedLiveReviewDuration} from '../public/review-contract.js';
const check=(value)=>{if(!value)throw new ReviewError(409,'Fresh account-bound market context is required.');};
const iso=n=>new Date(n).toISOString();
const time=n=>check(Number.isSafeInteger(n)&&n>=0&&n<=Date.parse('9999-12-31T23:59:59.999Z')-LIVE_REVIEW_MILLISECONDS);
const stamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
async function digest(value){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value))))].map(x=>x.toString(16).padStart(2,'0')).join('');}
export function validateContextEvidence(e,{symbol,now,forCreation=false}={}){
 time(now);
 check(e&&Object.keys(e).sort().join(',')==='contextHash,contextReceiptId,createBefore,issuedAt,quotesAsOf,sourceVerification,symbols,validUntil,version'&&e.version===1&&e.sourceVerification==='unverified');
 check(typeof e.contextReceiptId==='string'&&/^[a-f0-9-]{36}$/.test(e.contextReceiptId)&&typeof e.contextHash==='string'&&/^[a-f0-9]{64}$/.test(e.contextHash));
 check([e.issuedAt,e.createBefore,e.validUntil].every(v=>stamp(v)&&iso(Date.parse(v))===v));
 const issued=Date.parse(e.issuedAt);check(supportedCreateWindow(Date.parse(e.createBefore)-issued)&&supportedLiveReviewDuration(Date.parse(e.validUntil)-issued)&&issued<=now&&now<Date.parse(forCreation?e.createBefore:e.validUntil));
 check(Array.isArray(e.symbols)&&e.symbols.length<=5&&new Set(e.symbols).size===e.symbols.length&&e.symbols.every(s=>typeof s==='string'&&/^[A-Z][A-Z0-9.-]{0,14}$/.test(s)));
 check(Array.isArray(e.quotesAsOf)&&e.quotesAsOf.length===e.symbols.length&&e.quotesAsOf.every((q,i)=>q&&Object.keys(q).sort().join(',')==='symbol,timestamp'&&q.symbol===e.symbols[i]&&stamp(q.timestamp)&&Date.parse(q.timestamp)>=issued-QUOTE_MAX_AGE_MS&&Date.parse(q.timestamp)<=issued+FUTURE_SKEW_MS));
 if(symbol!==undefined)check(e.symbols.includes(symbol));
 return e;
}
export function createContextProofStore(db,binding){
 const {owner,accountId,mode,policyVersion}=binding;
 check(mode==='live'&&[owner,accountId,policyVersion].every(v=>typeof v==='string'&&v.length>0&&v.length<=128));
 const hash=(context,evidence)=>digest({version:'context-proof-v1',owner,accountId,mode,policyVersion,context,evidence});
 return {
  async mint(context,{now=Date.now(),startedAt=now}={}){
   time(now);time(startedAt);check(startedAt<=now&&now-startedAt<=SYSTEM_MAX_AGE_MS);
   const within=(v,maxAge)=>stamp(v)&&Date.parse(v)>=now-maxAge&&Date.parse(v)<=now+FUTURE_SKEW_MS;
   const fresh=v=>within(v,SYSTEM_MAX_AGE_MS),quoteFresh=v=>within(v,QUOTE_MAX_AGE_MS);
   check(context&&fresh(context.asOf)&&fresh(context.clock?.timestamp)&&Array.isArray(context.quotes)&&context.quotes.length<=5);
   check(context.quotes.every(q=>q&&quoteFresh(q.timestamp)&&q.feed==='iex'&&Number.isFinite(q.bid)&&Number.isFinite(q.ask)&&q.bid>0&&q.ask>=q.bid));
   const evidence={version:1,contextReceiptId:crypto.randomUUID(),issuedAt:iso(now),createBefore:iso(now+CREATE_WINDOW_MILLISECONDS),validUntil:iso(now+LIVE_REVIEW_MILLISECONDS),symbols:context.quotes.map(q=>q.symbol),quotesAsOf:context.quotes.map(q=>({symbol:q.symbol,timestamp:q.timestamp})),sourceVerification:'unverified'};
   evidence.contextHash=await hash(context,evidence);validateContextEvidence(evidence,{now});
   await db.prepare('INSERT INTO trade_context_proofs(id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(evidence.contextReceiptId,owner,accountId,mode,policyVersion,JSON.stringify(context),JSON.stringify(evidence),now,now+CREATE_WINDOW_MILLISECONDS,now+LIVE_REVIEW_MILLISECONDS).run();
   return evidence;
  },
  async get(id,{symbol,now=Date.now(),forCreation=true}={}){
   const row=await db.prepare('SELECT context,evidence FROM trade_context_proofs WHERE id=? AND owner=? AND account_id=? AND mode=? AND policy_version=?').bind(id,owner,accountId,mode,policyVersion).first();check(row);
   let context,evidence;try{context=JSON.parse(row.context);evidence=JSON.parse(row.evidence);}catch{check(false);}
   const {contextHash,...unsigned}=evidence;check(await hash(context,unsigned)===contextHash);
   return validateContextEvidence(evidence,{symbol,now,forCreation});
  }
 };
}
