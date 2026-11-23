import { ReviewError } from './errors.mjs';

export async function digest(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
}
function present(row) {
  return {
    ...JSON.parse(row.payload), id: row.id, hash: row.hash, status: row.status,
    createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
    decidedAt: row.decided_at === null ? null : new Date(row.decided_at).toISOString()
  };
}
async function expire(db, owner, now) {
  await db.prepare("UPDATE proposals SET status='expired' WHERE owner=? AND status='pending' AND expires_at<=?").bind(owner, now).run();
}
export async function listProposals(db, owner, now = Date.now()) {
  await expire(db, owner, now);
  const result = await db.prepare('SELECT * FROM proposals WHERE owner=? ORDER BY created_at DESC, id DESC LIMIT 50').bind(owner).all();
  return result.results.map(present);
}
export async function createDemo(db, owner, now = Date.now()) {
  const id = crypto.randomUUID();
  const expiresAt = now + 15 * 60 * 1000;
  const payload = JSON.stringify({
    mode: 'test',
    order: {symbol:'DEMO',side:'buy',quantity:'1',limitPrice:'100.00',timeInForce:'day'},
    rationale: 'A synthetic proposal to test your review screen. DEMO is not a recommended investment and $100 is not a market quote.',
    risk: 'This test sends no order and uses no money. Approving it only records your test response.'
  });
  const hash = await digest(JSON.stringify({id,owner,payload,createdAt:now,expiresAt}));
  // Both statements run in one D1 transaction; the partial unique index is a
  // second guard against concurrent creation of two pending demo proposals.
  await db.batch([
    db.prepare("UPDATE proposals SET status='expired' WHERE owner=? AND status='pending' AND expires_at<=?").bind(owner,now),
    db.prepare("INSERT INTO proposals (id,owner,payload,hash,created_at,expires_at,status) VALUES (?,?,?,?,?,?,'pending') ON CONFLICT DO NOTHING").bind(id,owner,payload,hash,now,expiresAt)
  ]);
  const row = await db.prepare("SELECT * FROM proposals WHERE owner=? AND status='pending'").bind(owner).first();
  if (!row) throw new ReviewError(409, 'The inbox changed. Refresh and try again.');
  return present(row);
}
export async function decide(db, owner, id, hash, decision, now = Date.now()) {
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(hash || '') || !['approve','decline'].includes(decision)) {
    throw new ReviewError(400, 'Invalid review request.');
  }
  await expire(db,owner,now);
  // This single conditional update is the authority. UI state and a prior
  // SELECT can never authorize an expired, modified or already reviewed item.
  const row = await db.prepare("UPDATE proposals SET status=?,decided_at=? WHERE id=? AND owner=? AND hash=? AND status='pending' AND expires_at>? RETURNING *")
    .bind(decision === 'approve' ? 'approved':'declined',now,id,owner,hash,now).first();
  if (!row) throw new ReviewError(409, 'This proposal expired, changed, or has already been reviewed. Refresh the inbox.');
  return present(row);
}
