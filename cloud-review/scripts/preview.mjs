// This loopback-only synthetic preview is not imported by the deployed Worker.
// It does not read the trading bot .env, use Cloudflare credentials or send push.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {database} from '../tests/db.mjs';
import {createHandler} from '../src/worker.mjs';
import {createResearch,researchRunKey} from '../src/research-store.mjs';

const origin='http://127.0.0.1:8788';
const publicDir=fileURLToPath(new URL('../public/',import.meta.url));
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
const env={DB:database(),APP_ORIGIN:origin,ASSETS:{async fetch(request){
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
const handle=createHandler({authorize:async()=>({id:'owner',name:'Local test'})});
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
