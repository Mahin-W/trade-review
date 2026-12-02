// This loopback-only synthetic preview is not imported by the deployed Worker.
// It does not read the trading bot .env, use Cloudflare credentials or send push.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {database} from '../tests/db.mjs';
import {createHandler} from '../src/worker.mjs';
import {createResearch,researchRunKey} from '../src/research-store.mjs';
import {syntheticBroker,ACCOUNT_ID,INITIAL_CAPITAL} from './preview-broker.mjs';
import {previewDesk} from './preview-desk.mjs';
import {readBrokerStatus} from '../src/broker-status.mjs';
import {readClosingValuation} from '../src/closing-valuation.mjs';
import {readHoldingHistory} from '../src/holding-history.mjs';
import {readPortfolioHistory} from '../src/portfolio-history.mjs';
import {readHoldingDetails} from '../src/holding-details.mjs';
import {readOwnerQuotes} from '../src/owner-quotes.mjs';
import {createAlpacaClient} from '../src/alpaca.mjs';

const origin='http://127.0.0.1:8788';
const publicDir=fileURLToPath(new URL('../public/',import.meta.url));
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
// Synthetic read credentials for the in-process brokerage in preview-broker.mjs.
// They are not secrets and reach no network: every Alpaca request is answered
// by syntheticBroker() below, and any non-GET is refused there.
const env={DB:database(),APP_ORIGIN:origin,
  ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'preview-synthetic-read-key',ALPACA_READ_SECRET:'preview-synthetic-read-secret',
  ALPACA_EXPECTED_ACCOUNT_ID:ACCOUNT_ID,PORTFOLIO_INITIAL_CAPITAL:INITIAL_CAPITAL,
  ASSETS:{async fetch(request){
  const url=new URL(request.url);
  let path;
  try {path=decodeURIComponent(url.pathname);} catch {return new Response('Not found',{status:404});}
  const filename=resolve(publicDir,'.'+(path==='/'?'/index.html':path));
  if (!filename.startsWith(resolve(publicDir)+sep)) return new Response('Not found',{status:404});
  try {
    const body=await readFile(filename);
    const extension=filename.substring(filename.lastIndexOf('.'));
    return new Response(body,{headers:{'Content-Type':types[extension]||'application/octet-stream'}});
  } catch {return new Response('Not found',{status:404});}
}}};
await createResearch(env.DB,'owner',{
  runKey:researchRunKey(),title:'Layout test — synthetic research',
  report:'This is invented preview content for testing the research inbox. It is not market research or a recommendation.\n\nResearch reports have no approval buttons. A separate synthetic proposal below exercises the review flow.',
  asOf:new Date().toISOString(),sources:[{title:'Example source for layout testing',url:'https://example.com/'}]
});
// Real readers, synthetic market: broker-status, position-valuation,
// closing-valuation, holding-history, portfolio-history and holding-details all
// run their own parsers here, so the preview exercises the server and not a
// hand-written copy of its output. Only the desk state is stubbed.
// Synthetic research receipts so the slot grid has something to draw. These
// are invented rows in the in-memory test database; nothing is fetched and no
// real run is represented.
{
  const hour=at=>new Date(at).toISOString().slice(0,13).replace(/[-:]/g,'').replace('T','T');
  const day=86400000,now=Date.now();
  const statements=[];
  for(let back=1;back<=11;back++){
    const date=new Date(now-back*day);
    if([0,6].includes(date.getUTCDay()))continue;
    for(const slot of [14,15,16,17,18,19,20]){
      const at=Date.parse(date.toISOString().slice(0,10)+'T'+String(slot).padStart(2,'0')+':00:00.000Z');
      if(at>now)continue;
      // The real pattern this grid exists to show: the first slots of the day
      // are the ones that fail.
      const early=slot<=15,failed=early&&back%3!==0,manual=early&&back%5===0&&!failed;
      const key=(manual?'manual-':'research-')+hour(at).slice(0,11)+(manual?'-'+'1'.repeat(8)+'-1111-4111-8111-'+'1'.repeat(12):'');
      statements.push(env.DB.prepare("INSERT OR IGNORE INTO research_runs(owner,run_key,status,outcome,report_id,started_at,finished_at) VALUES('owner',?,?,?,?,?,?)")
        .bind(key,failed?'FAILED':'COMPLETED',failed?'failed':'report_created',failed?null:'preview-report-'+back+'-'+slot,at+600000,at+900000));
    }
  }
  if(statements.length)await env.DB.batch(statements);
}
const fetchImpl=syntheticBroker();
const handle=createHandler({
  authorize:async()=>({id:'owner',name:'Local test'}),
  tradingFactory:()=>previewDesk(),
  brokerStatus:(env,options)=>readBrokerStatus(env,{...options,
    clientFactory:config=>createAlpacaClient({...config,fetchImpl}),
    closingValuationReader:(env,input)=>readClosingValuation(env,input,{fetchImpl})}),
  holdingHistoryReader:(env,input,options)=>readHoldingHistory(env,input,{...options,fetchImpl}),
  portfolioHistoryReader:(env,input,options)=>readPortfolioHistory(env,input,{...options,fetchImpl}),
  holdingDetailsReader:(env,input,options)=>readHoldingDetails(env,input,{...options,
    clientFactory:config=>createAlpacaClient({...config,fetchImpl})}),
  ownerQuoteReader:(env,input,options)=>readOwnerQuotes(env,input,{...options,
    clientFactory:config=>createAlpacaClient({...config,fetchImpl})}),
});
const server=createServer(async (req,res)=>{
  try {
    if(req.headers.host!=='127.0.0.1:8788') {res.writeHead(403);res.end();return;}
    const headers=new Headers();
    for(const [key,value] of Object.entries(req.headers)) if(value) headers.set(key,Array.isArray(value)?value.join(','):value);
    const options={method:req.method,headers};
    if(!['GET','HEAD'].includes(req.method)) {options.body=req;options.duplex='half';}
    const response=req.method==='GET' && req.url==='/api/auth/status'
      ? Response.json({enrolled:true,authenticated:true})
      : await handle(new Request(origin+req.url,options),env);
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {res.writeHead(500);res.end('Preview failed');}
});
server.listen(8788,'127.0.0.1',()=>console.log('Local TEST preview: '+origin+' — no brokerage connection or real notifications.'));
