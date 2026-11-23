// Local provisioning only; .local is excluded from source and hosted assets.
import {mkdir,readFile,writeFile,chmod} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import QRCode from 'qrcode';

const directory=new URL('../.local/',import.meta.url);
await mkdir(directory,{recursive:true,mode:0o700});
await chmod(directory,0o700);
const config=JSON.parse(await readFile(new URL('../wrangler.jsonc',import.meta.url),'utf8'));
const origin=config.vars.APP_ORIGIN;
let secrets;
try {secrets=JSON.parse(await readFile(new URL('provisioning.json',directory),'utf8'));}
catch(error) {
  if(error.code!=='ENOENT') throw error;
  const key=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const pub=await crypto.subtle.exportKey('raw',key.publicKey);
  const privateKey=await crypto.subtle.exportKey('jwk',key.privateKey);
  secrets={setupToken:randomBytes(32).toString('base64url'),vapidPublic:Buffer.from(pub).toString('base64url'),vapidPrivate:privateKey.d};
  await writeFile(new URL('provisioning.json',directory),JSON.stringify(secrets),{mode:0o600,flag:'wx'});
}
if(!secrets.researchToken) {
  secrets.researchToken=randomBytes(32).toString('base64url');
  await writeFile(new URL('provisioning.json',directory),JSON.stringify(secrets),{mode:0o600});
}
const hosted={
  SETUP_TOKEN_HASH:createHash('sha256').update(secrets.setupToken).digest('hex'),
  RESEARCH_TOKEN_HASH:createHash('sha256').update(secrets.researchToken).digest('hex'),
  VAPID_PUBLIC_KEY:secrets.vapidPublic,VAPID_PRIVATE_KEY:secrets.vapidPrivate,VAPID_SUBJECT:origin
};
await writeFile(new URL('hosted-secrets.json',directory),JSON.stringify(hosted),{mode:0o600});
const link=origin+'/?phone=1#setup='+encodeURIComponent(secrets.setupToken);
const qr=await QRCode.toDataURL(link,{errorCorrectionLevel:'M',width:400,margin:2});
const html=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Private iPhone setup</title><style>body{font:18px system-ui;max-width:680px;margin:40px auto;padding:20px;color:#132332}img{max-width:100%;height:auto}a{color:#065b67}li{margin:16px 0}code{overflow-wrap:anywhere}</style><h1>Trade Review — private setup</h1><p>This page contains your one-time owner setup link. Keep it private. It is stored only on this Mac.</p><p><img src="${qr}" alt="Private owner setup QR code"></p><ol><li>Scan the QR code with your iPhone camera and open it in Safari.</li><li>Tap <b>Create my passkey</b> and complete Face ID. The page removes the setup code from its address bar.</li><li>In Safari, tap Share → Add to Home Screen. Open the new icon and sign in if asked.</li><li>Tap <b>Enable notifications</b>, allow the iOS prompt, then send a test notification.</li></ol><p><a href="${link}">Open your private setup link on this device</a></p><p>The deployed app is a synthetic review test. It is not connected to a brokerage and cannot trade. Claude integration and actual iPhone delivery are separate checks.</p>`;
await writeFile(new URL('iphone-setup.html',directory),html,{mode:0o600});
const connector=`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Private Claude connector setup</title><style>body{font:18px system-ui;max-width:760px;margin:40px auto;padding:20px}input{width:100%;font:16px monospace;padding:12px;box-sizing:border-box}li{margin:16px 0}</style><h1>Claude research connection — private setup</h1><p>This credential can write public-market research drafts only. It cannot sign in as you, approve proposals, or trade.</p><p>The connector is not yet authorized in Claude. Keep this file private and complete this step when you are ready to grant that access.</p><ol><li>In Claude: Customize → Connectors → Add custom connector.</li><li>Name: Trade Review Research. URL: <b>${origin}/mcp/research</b>.</li><li>In Request headers, add <b>Authorization</b> with the value below.</li><li>After connecting, verify only the three research tools appear. Run a test, check the report appears in the Home Screen app, then update the research task instructions to enable delivery.</li></ol><label for="credential">Private request-header value</label><input id="credential" readonly value="Bearer ${secrets.researchToken}"><p>Do not paste this value into a Claude conversation, email, source code, or public URL.</p>`;
await writeFile(new URL('connector-setup.html',directory),connector,{mode:0o600});
console.log('Prepared private local provisioning files and iPhone QR handoff. No secret values printed.');
