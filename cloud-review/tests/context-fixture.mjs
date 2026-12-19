import {createContextProofStore} from '../src/context-proof.mjs';
import {digest} from '../src/store.mjs';
import {hashTradeIntent} from '../src/trade-intents.mjs';
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
export async function mintProof(db,binding,symbol,now){
 const t=new Date(now).toISOString();
 return createContextProofStore(db,binding).mint({asOf:t,clock:{timestamp:t,isOpen:true},quotes:[{symbol,bid:99,ask:100,timestamp:t,feed:'iex'}]},{now,startedAt:now});
}

// Fixed persisted pre-upgrade fixtures, independent of the current minting TTL.
export async function mintLegacyProof(db,binding,symbol,now,duration=900000){
 if(![900000,1800000,3600000].includes(duration))throw new Error('Legacy fixture duration must be fifteen, thirty or sixty minutes.');
 const iso=value=>new Date(value).toISOString(),context={asOf:iso(now),clock:{timestamp:iso(now),isOpen:true},quotes:[{symbol,bid:99,ask:100,timestamp:iso(now),feed:'iex'}]};
 const evidence={version:1,contextReceiptId:crypto.randomUUID(),issuedAt:iso(now),createBefore:iso(now+120000),validUntil:iso(now+duration),symbols:[symbol],quotesAsOf:[{symbol,timestamp:iso(now)}],sourceVerification:'unverified'};
 evidence.contextHash=await digest(canonical({version:'context-proof-v1',...binding,context,evidence}));
 await db.prepare('INSERT INTO trade_context_proofs(id,owner,account_id,mode,policy_version,context,evidence,issued_at,create_before,valid_until) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(evidence.contextReceiptId,binding.owner,binding.accountId,binding.mode,binding.policyVersion,JSON.stringify(context),JSON.stringify(evidence),now,now+120000,now+duration).run();
 return evidence;
}

export async function seedLegacyPending(db,binding,payload,now,duration=900000){
 // A protect card names its symbol under protect, having no order at all.
 const evidence=await mintLegacyProof(db,binding,payload.order?.symbol??payload.protect?.symbol,now,duration);
 const intent={...binding,id:crypto.randomUUID(),payload,evidence,createdAt:new Date(now).toISOString(),expiresAt:new Date(now+duration).toISOString()};
 intent.payloadHash=await hashTradeIntent(intent);
 await db.prepare("INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,state,updated_at,evidence) VALUES(?,?,?,?,?,?,?,?,?,'PENDING',?,?)").bind(intent.id,binding.owner,binding.accountId,binding.mode,binding.policyVersion,JSON.stringify(payload),intent.payloadHash,intent.createdAt,intent.expiresAt,intent.createdAt,JSON.stringify(evidence)).run();
 return intent;
}
