import {hashIntentPayload} from './execution.mjs';
import {ReviewError} from './errors.mjs';

const active=['SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED'];
const terminal=['FILLED','CANCELED','EXPIRED','REJECTED'];
const validTime=t=>typeof t==='string' && new Date(t).toISOString()===t;
function present(row) {
  if(!row) return null;
  return {id:row.id,owner:row.owner,accountId:row.account_id,mode:row.mode,payload:JSON.parse(row.payload),payloadHash:row.payload_hash,createdAt:row.created_at,expiresAt:row.expires_at,approval:row.approval?JSON.parse(row.approval):null,state:row.state,clientOrderId:row.client_order_id,reservedCash:row.reserved_cash,remainingQty:row.remaining_qty,filledQty:row.filled_qty,brokerOrderId:row.broker_order_id,brokerStatus:row.broker_status,reason:row.reason,updatedAt:row.updated_at};
}
// No HTTP or machine-token caller is connected to this store. It is the durable
// paper execution foundation; only a future authenticated human decision route
// may call decide. It cannot store live intents, even through a configuration flag.
export function createExecutionStore(db,{owner,accountId,mode}) {
  if(!owner||!accountId||mode!=='paper') throw new ReviewError(400,'Paper account scope is required.');
  const scope=[owner,accountId,mode];
  const getIntent=async id=>present(await db.prepare('SELECT * FROM paper_intents WHERE owner=? AND account_id=? AND mode=? AND id=?').bind(...scope,id).first());
  return {
    getIntent,
    async createIntent({payload,now=Date.now()}) {
      const createdAt=new Date(now).toISOString();
      const intent={id:crypto.randomUUID(),accountId,mode,payload,createdAt,expiresAt:new Date(now+900000).toISOString()};
      const payloadHash=await hashIntentPayload(intent);
      const body=JSON.stringify(payload);
      if(body.length>16000) throw new ReviewError(400,'Paper proposal is too large.');
      const row=await db.prepare("INSERT INTO paper_intents(id,owner,account_id,mode,payload,payload_hash,created_at,expires_at,state,updated_at) VALUES(?,?,?,?,?,?,?,?,'PENDING',?) RETURNING *").bind(intent.id,...scope,body,payloadHash,createdAt,intent.expiresAt,createdAt).first();
      return present(row);
    },
    async decide(id,{payloadHash,decision,reviewerId,now=Date.now()}) {
      if(!['approve','decline'].includes(decision)||reviewerId!==owner||!/^[a-f0-9]{64}$/.test(payloadHash||'')) throw new ReviewError(400,'A valid human decision is required.');
      const at=new Date(now).toISOString();
      const approval={decision,payloadHash,reviewerId,approvedAt:at};
      const row=await db.prepare("UPDATE paper_intents SET state=?,approval=?,approved_at=?,updated_at=? WHERE owner=? AND account_id=? AND mode=? AND id=? AND payload_hash=? AND state='PENDING' AND created_at<=? AND expires_at>? RETURNING *")
        .bind(decision==='approve'?'APPROVED':'DECLINED',JSON.stringify(approval),at,at,...scope,id,payloadHash,at,at).first();
      if(!row) throw new ReviewError(409,'Paper proposal expired or was already decided.');
      return present(row);
    },
    async claimIntent(id,{expectedHash,clientOrderId,reservedCash,remainingQty,claimedAt}) {
      if(!validTime(claimedAt)||!Number.isFinite(reservedCash)||reservedCash<0||!Number.isFinite(remainingQty)||remainingQty<=0||!/^trp-[a-f0-9]{40}$/.test(clientOrderId)) throw new ReviewError(400,'Invalid paper reservation.');
      const earliest=new Date(Date.parse(claimedAt)-60000).toISOString();
      // One conditional UPDATE is the lock. An earlier SELECT never owns cash.
      // Every unresolved order blocks a new claim until terminal reconciliation.
      // This prevents a concurrent reconciliation from releasing reserves while
      // a subsequent intent reads cash and positions from different endpoints.
      const row=await db.prepare("UPDATE paper_intents SET state='SUBMITTING',client_order_id=?,reserved_cash=?,remaining_qty=?,updated_at=? WHERE owner=? AND account_id=? AND mode=? AND id=? AND state='APPROVED' AND payload_hash=? AND approved_at>=? AND approved_at<=? AND expires_at>? AND json_extract(approval,'$.decision')='approve' AND json_extract(approval,'$.payloadHash')=payload_hash AND json_extract(approval,'$.reviewerId')=owner AND NOT EXISTS (SELECT 1 FROM paper_intents blocker WHERE blocker.account_id=? AND blocker.mode=? AND blocker.state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED')) RETURNING id")
        .bind(clientOrderId,reservedCash,remainingQty,claimedAt,...scope,id,expectedHash,earliest,claimedAt,claimedAt,accountId,mode).first();
      return Boolean(row);
    },
    async finishIntent(id,patch) {
      if(![...active,...terminal].includes(patch.state)||!validTime(patch.updatedAt)||!Number.isFinite(patch.reservedCash)||patch.reservedCash<0||!Number.isFinite(patch.remainingQty)||patch.remainingQty<0) throw new ReviewError(400,'Invalid paper execution result.');
      if(terminal.includes(patch.state)&&(patch.reservedCash!==0||patch.remainingQty!==0)) throw new ReviewError(400,'Terminal paper result must release reservation.');
      const filled=patch.filledQty??null;
      if(filled!==null&&(!Number.isFinite(filled)||filled<0)) throw new ReviewError(400,'Invalid paper filled quantity.');
      // Terminal rows never regress. An older partial-fill observation cannot
      // overwrite a newer fill. Unknown retains the engine's full reservation.
      const row=await db.prepare("UPDATE paper_intents SET state=?,reserved_cash=?,remaining_qty=?,filled_qty=COALESCE(?,filled_qty),broker_order_id=COALESCE(?,broker_order_id),broker_status=COALESCE(?,broker_status),reason=?,updated_at=? WHERE owner=? AND account_id=? AND mode=? AND id=? AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED') AND updated_at<=? AND (? IS NULL OR filled_qty<=?) AND (? IS NULL OR client_order_id=?) RETURNING *")
        .bind(patch.state,patch.reservedCash,patch.remainingQty,filled,patch.brokerOrderId??null,patch.brokerStatus??null,patch.reason??null,patch.updatedAt,...scope,id,patch.updatedAt,filled,filled,patch.clientOrderId??null,patch.clientOrderId??null).first();
      return row?present(row):getIntent(id);
    },
    async listReservations(requestAccountId,requestMode) {
      if(requestAccountId!==accountId||requestMode!==mode) throw new ReviewError(403,'Reservation scope does not match.');
      const rows=await db.prepare("SELECT * FROM paper_intents WHERE account_id=? AND mode=? AND state IN ('SUBMITTING','UNKNOWN','ACKNOWLEDGED','PARTIALLY_FILLED')").bind(accountId,mode).all();
      return rows.results.map(row=>{const intent=present(row);return {id:intent.id,state:intent.state,symbol:intent.payload.order.symbol,side:intent.payload.order.side,remainingQty:intent.remainingQty,reservedCash:intent.reservedCash,clientOrderId:intent.clientOrderId};});
    }
  };
}
