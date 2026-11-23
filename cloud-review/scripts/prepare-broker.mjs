// Reuse precisely the existing trader's Alpaca credentials. Never source .env
// as shell code, print secrets, change the old file, or submit a broker order.
import {readFile,writeFile,mkdir,chmod} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {createAlpacaClient} from '../src/alpaca.mjs';
import {readBrokerStatus} from '../src/broker-status.mjs';

try {
  const legacy=parseEnv(await readFile(new URL('../../.env',import.meta.url),'utf8'));
  if(!legacy.ALPACA_API_KEY || !legacy.ALPACA_SECRET_KEY || !['0','1','true','false'].includes(legacy.ALPACA_PAPER)) throw new Error('Legacy Alpaca configuration is incomplete.');
  const mode=['1','true'].includes(legacy.ALPACA_PAPER)?'paper':'live';
  const client=createAlpacaClient({keyId:legacy.ALPACA_API_KEY,secretKey:legacy.ALPACA_SECRET_KEY,mode});
  const account=await client.getAccount();
  if(typeof account.id!=='string'||!/^[a-f0-9-]{36}$/i.test(account.id)) throw new Error('Account identity was not verified.');
  const hosted={ALPACA_READ_KEY:legacy.ALPACA_API_KEY,ALPACA_READ_SECRET:legacy.ALPACA_SECRET_KEY,ALPACA_READ_MODE:mode,ALPACA_EXPECTED_ACCOUNT_ID:account.id};
  const status=await readBrokerStatus(hosted);
  const dir=new URL('../.local/',import.meta.url);
  await mkdir(dir,{recursive:true,mode:0o700});
  await chmod(dir,0o700);
  const path=new URL('hosted-alpaca-secrets.json',dir);
  await writeFile(path,JSON.stringify(hosted),{mode:0o600});
  await chmod(path,0o600);
  // No balances, account identifiers, position symbols or credentials in logs.
  const receipt={verifiedAt:new Date().toISOString(),mode,connectionVerified:true,executionEnabled:false,source:'existing trader .env',accountStatus:status.account.status,positionsCount:status.positionsCount,openOrdersCount:status.openOrdersCount};
  await writeFile(new URL('broker-verification.json',dir),JSON.stringify(receipt,null,2),{mode:0o600});
  console.log(JSON.stringify(receipt));
} catch {
  console.error('Broker preparation failed. No credentials printed and no order was submitted. Check the local configuration or broker availability.');
  process.exitCode=1;
}
