import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';

export const origin = 'https://trade-review.example.com';
export const setupToken = 'unit-test-bootstrap-token-32-bytes-long';
export const b64 = bytes => Buffer.from(bytes).toString('base64url');
export const unb64 = text => new Uint8Array(Buffer.from(text, 'base64url'));
export const hash = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? new TextEncoder().encode(value) : value));
const concat = (...values) => new Uint8Array(Buffer.concat(values.map(v => Buffer.from(v))));
const u32 = value => { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value); return out; };

function cborHead(major, value) {
  if (value < 24) return Uint8Array.of(major * 32 + value);
  if (value < 256) return Uint8Array.of(major * 32 + 24, value);
  if (value < 65536) return Uint8Array.of(major * 32 + 25, value >> 8, value & 255);
  throw new Error('Fixture CBOR value too large');
}

function cbor(value) {
  if (Number.isInteger(value)) return cborHead(value >= 0 ? 0 : 1, value >= 0 ? value : -1 - value);
  if (typeof value === 'string') { const bytes = new TextEncoder().encode(value); return concat(cborHead(3, bytes.length), bytes); }
  if (value instanceof Uint8Array) return concat(cborHead(2, value.length), value);
  if (value instanceof Map) return concat(cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
  throw new Error('Unsupported fixture CBOR value');
}

// A software authenticator fixture signs real ES256 assertions. No verifier is mocked.
export async function authenticator() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
  const id = b64(crypto.getRandomValues(new Uint8Array(32)));
  const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, unb64(jwk.x)], [-3, unb64(jwk.y)]]));
  const privateKey = createPrivateKey({ key: privateJwk, format: 'jwk' });
  return {
    id,
    async register(options, overrides = {}) {
      const rpID = overrides.rpID ?? new URL(origin).hostname;
      const flags = overrides.flags ?? 0x45;
      const counter = overrides.counter ?? 0;
      const credential = unb64(id);
      const authData = concat(await hash(rpID), Uint8Array.of(flags), u32(counter), new Uint8Array(16), Uint8Array.of(0, credential.length), credential, cose);
      const clientDataJSON = b64(new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false, ...overrides.clientData })));
      const attestationObject = b64(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])));
      return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON, attestationObject, transports: ['internal'] } };
    },
    async login(options, overrides = {}) {
      const rpID = overrides.rpID ?? new URL(origin).hostname;
      const authenticatorData = concat(await hash(rpID), Uint8Array.of(overrides.flags ?? 0x05), u32(overrides.counter ?? 0));
      const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false, ...overrides.clientData }));
      const signature = sign('sha256', concat(authenticatorData, await hash(clientData)), privateKey);
      return {
        id, rawId: id, type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(authenticatorData), signature: b64(signature), userHandle: overrides.userHandle ?? null }
      };
    }
  };
}

export async function fixture(t, { beforeMigration } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const path of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')&&(!beforeMigration||name<beforeMigration)).sort()) {
    sqlite.exec(readFileSync(new URL(`../migrations/${path}`, import.meta.url), 'utf8'));
  }
  t.after(() => sqlite.close());
  let pendingBatch=Promise.resolve();
  const db = {
    batch(statements) {
      const work=pendingBatch.then(async()=>{
        sqlite.exec('BEGIN');
        try { const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results; }
        catch(error){sqlite.exec('ROLLBACK');throw error;}
      });
      pendingBatch=work.catch(()=>{});return work;
    },
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async run() { const result = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(result.changes) } }; }
      };
    }
  };
  const env = { DB: db, APP_ORIGIN: origin, SETUP_TOKEN_HASH: Buffer.from(await hash(setupToken)).toString('hex') };
  const request = (path, { cookie, requestOrigin = origin, method = 'POST', clientIP = '198.51.100.10', forwardedFor } = {}) => new Request(origin + path, {
    method,
    headers: { Origin: requestOrigin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}),
      ...(clientIP ? { 'CF-Connecting-IP': clientIP } : {}), ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}) }
  });
  return { env, sqlite, request };
}
