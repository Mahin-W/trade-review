import { ReviewError } from './errors.mjs';

// Research storage has no dependency on passkeys, approval records or a broker.
// Text and URLs are inert data here; callers must render them as text, not HTML.
export const RESEARCH_LIMITS = Object.freeze({
  reportCharacters: 12_000, titleCharacters: 120, sources: 12,
  // Source budget, shared by the run writer and the list reader so the two can
  // never disagree. A report backed by fewer than minSources loaded sources is
  // shown as limited coverage (public/app.js mirrors minSources, sources and
  // displayedUnavailable; tests/research-coverage.test.mjs holds them equal).
  minSources: 4, runSources: 8, runSourceOpens: 14,
  coverageCount: 1000, displayedUnavailable: 8,
  sourceTitleCharacters: 160, sourceUrlCharacters: 2_048,
  payloadBytes: 60_000, ageMilliseconds: 24 * 60 * 60 * 1_000,
  futureMilliseconds: 5 * 60 * 1_000, retentionDays: 90,
  reports: 1200, listLimit: 256, reportsPerDay: 12, requestsPerMinute: 120
});
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const RETENTION = RESEARCH_LIMITS.retentionDays * DAY;
const encoder = new TextEncoder();
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function ownerOnly(owner) {
  if (owner !== 'owner') throw new ReviewError(403, 'Research is available only to the configured owner.');
}

function time(now) {
  if (!Number.isSafeInteger(now) || now < 0 || now > Date.parse('9999-12-31T23:59:59.999Z')) {
    throw new ReviewError(503, 'The research clock is unavailable.');
  }
  return now;
}

function object(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      required.some(key => !own(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new ReviewError(400, 'Research fields do not match the accepted schema.');
  }
}

function text(value, max, label, multiline = false) {
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (typeof value !== 'string' || !value.trim() || value.length > max || controls.test(value)) {
    throw new ReviewError(400, `${label} is missing, too long or contains unsupported control characters.`);
  }
  return value;
}

function timestamp(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    throw new ReviewError(400, `${label} must be a valid ISO UTC timestamp.`);
  }
  const parsed = Date.parse(value);
  const normalized = value.includes('.') ? value : value.replace('Z', '.000Z');
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== normalized) {
    throw new ReviewError(400, `${label} must be a real UTC calendar time.`);
  }
  return new Date(parsed).toISOString();
}

function sourceURL(value) {
  text(value, RESEARCH_LIMITS.sourceUrlCharacters, 'Source URL');
  let url;
  try { url = new URL(value); } catch { throw new ReviewError(400, 'Source URL must be a public HTTPS URL.'); }
  const host = url.hostname.toLowerCase();
  if (value !== value.trim() || !value.startsWith('https://') || url.protocol !== 'https:' ||
      url.username || url.password || url.port || host.endsWith('.') || !host.includes('.') ||
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':') || host.includes('[') ||
      /(?:^|\.)(?:localhost|local|internal|invalid|test)$/.test(host)) {
    throw new ReviewError(400, 'Source URL must be a public HTTPS URL without credentials or a custom port.');
  }
  // Preserve the literal validated URL in the immutable report. The service
  // never fetches it or interprets its fragment/query as instructions.
  return value;
}

export function researchRunKey(now = Date.now()) {
  const iso = new Date(time(now)).toISOString();
  return `research-${iso.slice(0, 10).replaceAll('-', '')}T${iso.slice(11, 13)}`;
}

function runKey(value) {
  const match = typeof value === 'string' && value.match(/^(?:research|manual)-(\d{4})(\d{2})(\d{2})T(\d{2})(?:-([a-f0-9-]{36}))?$/i);
  if (!match) throw new ReviewError(400, 'The research run key is invalid.');
  const parsed = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:00:00.000Z`);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || (value.startsWith('research-') ? researchRunKey(parsed) !== value : !match[5] || value.slice(7,18) !== researchRunKey(parsed).slice(9))) {
    throw new ReviewError(400, 'The research run key is not a valid UTC hour.');
  }
  return value;
}

function canonicalInput(input) {
  object(input, ['runKey', 'title', 'report', 'asOf', 'sources']);
  if (!Array.isArray(input.sources) || input.sources.length < 1 || input.sources.length > RESEARCH_LIMITS.sources) {
    throw new ReviewError(400, 'Research requires between one and twelve sources.');
  }
  const sources = input.sources.map(source => {
    object(source, ['title', 'url'], ['publishedAt']);
    return {
      title: text(source.title, RESEARCH_LIMITS.sourceTitleCharacters, 'Source title'),
      url: sourceURL(source.url),
      ...(own(source, 'publishedAt') ? { publishedAt: timestamp(source.publishedAt, 'Source publication time') } : {})
    };
  });
  const value = {
    runKey: runKey(input.runKey),
    title: text(input.title, RESEARCH_LIMITS.titleCharacters, 'Research title'),
    report: text(input.report, RESEARCH_LIMITS.reportCharacters, 'Research report', true),
    asOf: timestamp(input.asOf, 'Research as-of time'), sources
  };
  const payload = JSON.stringify(value);
  if (encoder.encode(payload).length > RESEARCH_LIMITS.payloadBytes) {
    throw new ReviewError(400, 'Research payload is too large.');
  }
  return { value, payload };
}

async function hash(payload) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`research-v1:owner:${payload}`)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function present(row) {
  return { ...JSON.parse(row.payload), id: row.id, mode: 'research',
    createdAt: new Date(row.created_at).toISOString(), contentHash: row.content_hash };
}

function receipt(row) {
  const report = present(row);
  return { id: report.id, runKey: report.runKey, mode: report.mode,
    asOf: report.asOf, createdAt: report.createdAt, contentHash: report.contentHash };
}

function stored(db, owner, key, now) {
  return db.prepare('SELECT * FROM research_reports WHERE owner=? AND run_key=? AND created_at>?')
    .bind(owner, key, now - RETENTION).first();
}

function replay(row, contentHash) {
  if (row.content_hash !== contentHash) throw new ReviewError(409, 'This run key already has different immutable research content.');
  return { report: present(row), created: false };
}

export async function listResearch(db, owner, now = Date.now()) {
  ownerOnly(owner); time(now);
  const rows = await db.prepare(`SELECT r.*, run.coverage AS run_coverage FROM research_reports r
    LEFT JOIN research_runs run ON run.owner=r.owner AND run.run_key=r.run_key AND run.public_report_id=r.id
    WHERE r.owner=? AND r.created_at>? ORDER BY r.created_at DESC, r.id DESC LIMIT ?`)
    .bind(owner, now - RETENTION, RESEARCH_LIMITS.listLimit).all();
  return rows.results.map(row=>{
    const report=present(row);
    if(row.run_coverage==null)return report;
    // Owner-only presentation metadata, never part of the immutable payload,
    // hash or MCP receipt. Source truth remains model-reported, not verified.
    let coverage;
    try{coverage=JSON.parse(row.run_coverage);}catch{throw new ReviewError(503,'Research source coverage is unavailable.');}
    // These bounds are the ones research-runs.mjs ENFORCES when it saves
    // coverage (the shared RESEARCH_LIMITS bounds). Overruns of the soft
    // search/open budgets are recorded, not punished, so older or busier runs
    // legitimately hold 7 sources or 10 opens. Tighter bounds here once made
    // one such row fail the WHOLE list with a 503 and blanked the Research page.
    if(!Array.isArray(coverage?.sources)||coverage.sources.length<1||coverage.sources.length>RESEARCH_LIMITS.sources||
      !Number.isInteger(coverage.unavailableSources)||coverage.unavailableSources<0||coverage.unavailableSources>RESEARCH_LIMITS.coverageCount||
      !Number.isInteger(coverage.sourceOpens)||coverage.sourceOpens<coverage.sources.length+coverage.unavailableSources||coverage.sourceOpens>RESEARCH_LIMITS.coverageCount){
      throw new ReviewError(503,'Research source coverage is unavailable.');
    }
    return {...report,sourceCoverage:{sourceCount:coverage.sources.length,unavailableSources:Math.min(coverage.unavailableSources,RESEARCH_LIMITS.displayedUnavailable),sourceVerification:'model_reported_unverified'}};
  });
}

export async function getResearchStatus(db, owner, key, now = Date.now()) {
  ownerOnly(owner); time(now); runKey(key);
  const row = await stored(db, owner, key, now);
  return row ? receipt(row) : null;
}

export async function createResearch(db, owner, input, now = Date.now(), {beforeCreate,lease} = {}) {
  ownerOnly(owner); time(now);
  const { value, payload } = canonicalInput(input);
  const contentHash = await hash(payload);
  const existing = await stored(db, owner, value.runKey, now);
  // A retry is a read of the original immutable report, even if the original
  // as-of timestamp or hourly slot is no longer fresh enough for a new report.
  if (existing) return replay(existing, contentHash);

  if (!beforeCreate && ![researchRunKey(now), researchRunKey(Math.max(0, now - HOUR))].includes(value.runKey)) {
    throw new ReviewError(400, 'A new report must use the current or previous UTC hourly run key.');
  }
  if (beforeCreate) await beforeCreate();
  const asOf = Date.parse(value.asOf);
  if (asOf < now - RESEARCH_LIMITS.ageMilliseconds || asOf > now + RESEARCH_LIMITS.futureMilliseconds ||
      value.sources.some(source => source.publishedAt && Date.parse(source.publishedAt) > now + RESEARCH_LIMITS.futureMilliseconds)) {
    throw new ReviewError(400, 'Research timestamps are stale or in the future.');
  }

  // Retention is enforced on every read; physical pruning happens on a new
  // create. Capacity pressure never evicts unexpired reports.
  await db.prepare('DELETE FROM research_reports WHERE owner=? AND created_at<=?').bind(owner, now - RETENTION).run();
  const dayStart = Math.floor(now / DAY) * DAY;
  const row = await db.prepare(`
    INSERT INTO research_reports (id, owner, run_key, payload, content_hash, created_at)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM research_reports WHERE owner=?) < ?
      AND (SELECT COUNT(*) FROM research_reports WHERE owner=? AND created_at>=? AND created_at<?) < ?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM research_runs WHERE owner='owner' AND run_key=? AND lease_token=? AND status='STARTED' AND lease_expires_at>? AND private_started=0))
    ON CONFLICT(owner, run_key) DO NOTHING RETURNING *
  `).bind(crypto.randomUUID(), owner, value.runKey, payload, contentHash, now,
    owner, RESEARCH_LIMITS.reports, owner, dayStart, dayStart + DAY, RESEARCH_LIMITS.reportsPerDay,lease?.runToken??null,value.runKey,lease?.runToken??null,now).first();
  if (row) return { report: present(row), created: true };
  // Another writer may have created this run between the first SELECT and
  // this atomic INSERT. Return its receipt only when content is identical.
  const concurrent = await stored(db, owner, value.runKey, now);
  if (concurrent) return replay(concurrent, contentHash);
  if(lease){const active=await db.prepare("SELECT run_key FROM research_runs WHERE owner='owner' AND run_key=? AND lease_token=? AND status='STARTED' AND lease_expires_at>? AND private_started=0").bind(value.runKey,lease.runToken,now).first();if(!active)throw new ReviewError(409,'The public research lease is no longer active. Recover any saved receipt before retrying.');}
  throw new ReviewError(429, 'Research storage capacity or the daily new-report limit has been reached.');
}

export async function consumeResearchRequest(db, owner, now = Date.now()) {
  ownerOnly(owner); time(now);
  const cutoff = now - 60_000;
  const row = await db.prepare(`
    INSERT INTO research_rate_limits (owner, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(owner) DO UPDATE SET
      attempts=CASE WHEN window_start<=? THEN 1 ELSE attempts+1 END,
      window_start=CASE WHEN window_start<=? THEN excluded.window_start ELSE window_start END
    WHERE window_start<=? OR attempts<? RETURNING attempts
  `).bind(owner, now, cutoff, cutoff, cutoff, RESEARCH_LIMITS.requestsPerMinute).first();
  if (!row) throw new ReviewError(429, 'Research request limit reached. Try again in one minute.');
}
