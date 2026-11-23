// Isolated workerd/D1 test. It never reads hosted secrets or contacts a broker.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {authenticator,origin,setupToken,hash} from '../tests/passkey-fixture.mjs';

const researchToken='isolated-research-test-token-never-used-on-host';
const mf=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,workers:[{
  name:'test-review',modules:true,scriptPath:'dist/worker.js',compatibilityDate:'2026-11-15',d1Databases:['DB'],
  outboundService:async request=>{const u=new URL(request.url);assert.equal(u.origin,'https://api.alpaca.markets');assert.equal(u.pathname,'/v2/calendar');assert.equal(request.method,'GET');return Response.json([{date:u.searchParams.get('start'),open:'09:30',close:'16:00'}]);},
  bindings:{ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'synthetic-calendar-key',ALPACA_READ_SECRET:'synthetic-calendar-secret',APP_ORIGIN:origin,SETUP_TOKEN_HASH:Buffer.from(await hash(setupToken)).toString('hex'),RESEARCH_TOKEN_HASH:Buffer.from(await hash(researchToken)).toString('hex')}
}]}));
try {
  const db=await mf.getD1Database('DB');
  for(const path of readdirSync('migrations').filter(p=>p.endsWith('.sql')).sort()) {
    const sql=readFileSync('migrations/'+path,'utf8');
    // Use the pinned Wrangler migration parser: triggers contain semicolons,
    // while D1 exec() separates lines rather than complete SQL statements.
    for(const statement of unstable_splitSqlQuery(sql)) await db.prepare(statement).run();
  }
  let cookie='';
  const call=async(path,body)=>{
    const response=await mf.dispatchFetch(origin+path,{method:body===undefined?'GET':'POST',
      headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},
      body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,body:await response.json(),cookie:response.headers.get('set-cookie'),headers:response.headers};
  };
  assert.equal((await call('/api/proposals')).status,401);
  assert.equal((await call('/api/research')).status,401);
  assert.equal((await mf.dispatchFetch(origin+'/api/research',{headers:{Authorization:'Bearer '+researchToken}})).status,401);
  let savedResearch;
  for(const mode of ['legacy','auto']) {
    const client=new Client({name:'isolated-runtime-test',version:'1.0.0'},{versionNegotiation:{mode}});
    const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp/research'),{
      requestInit:{headers:{Authorization:'Bearer '+researchToken}},
      fetch:(input,options)=>mf.dispatchFetch(input,options)
    });
    try {
      await client.connect(transport);
      assert.equal((await client.listTools()).tools.length,5);
      const policy=(await client.callTool({name:'get_research_policy',arguments:{}})).structuredContent;
      assert.equal(policy.canTrade,false);
      if(!savedResearch){
        const started=await client.callTool({name:'start_research_run',arguments:{runKey:policy.runKey,attemptKey:'native-research-fixture'}});assert.equal(started.isError,false,JSON.stringify(started));
        savedResearch={runKey:policy.runKey,runToken:started.structuredContent.receipt.runToken,title:'Isolated runtime test',report:'Synthetic research fixture. No recommendation.',asOf:policy.serverTime,sources:[{title:'Example source',url:'https://example.com/'}],
          coverage:{windowStart:started.structuredContent.receipt.coverageWindowStart,windowEnd:policy.serverTime,searches:1,sourceOpens:1,unavailableSources:0,sources:[{url:'https://example.com/',accessedAt:policy.serverTime}]}};
      }
      const saved=await client.callTool({name:'create_research_draft',arguments:savedResearch});
      assert.equal(saved.isError,false,JSON.stringify(saved));
      assert.equal(saved.structuredContent.created,mode==='legacy');
      assert.equal(saved.structuredContent.notification.deliveryConfirmed,false);
      const done=await client.callTool({name:'complete_research_run',arguments:{runKey:savedResearch.runKey,runToken:savedResearch.runToken,outcome:'report_created',reportId:saved.structuredContent.receipt.id}});assert.equal(done.isError,false,JSON.stringify(done));
    } finally {await client.close();}
  }
  assert.deepEqual((await call('/api/auth/status')).body,{enrolled:false,authenticated:false});
  const key=await authenticator();
  const registration=await call('/api/auth/register/options',{setupToken});
  assert.equal(registration.status,200,JSON.stringify(registration.body));
  const registered=await call('/api/auth/register/verify',{setupToken,challengeId:registration.body.challengeId,response:await key.register(registration.body.options)});
  assert.equal(registered.status,200,JSON.stringify(registered.body));
  assert.match(registered.cookie,/HttpOnly; Secure; SameSite=Strict/);
  assert.equal(registered.headers.get('cache-control'),'no-store');
  cookie=registered.cookie.split(';')[0];
  const research=await call('/api/research');
  assert.equal(research.body.reports.length,1);
  assert.equal(research.body.reports[0].report,savedResearch.report);
  const created=await call('/api/demo',{});
  assert.equal(created.status,201,JSON.stringify(created.body));
  const {proposal}=created.body;
  assert.equal((await call(`/api/proposals/${proposal.id}/decision`,{decision:'approve',hash:proposal.hash})).status,200);
  assert.equal((await call(`/api/proposals/${proposal.id}/decision`,{decision:'approve',hash:proposal.hash})).status,409);
  assert.equal((await call('/api/auth/logout',{})).status,200);
  assert.equal((await call('/api/proposals')).status,401);
  cookie='';
  const login=await call('/api/auth/login/options',{});
  const signedIn=await call('/api/auth/login/verify',{challengeId:login.body.challengeId,response:await key.login(login.body.options)});
  assert.equal(signedIn.status,200,JSON.stringify(signedIn.body));
  cookie=signedIn.cookie.split(';')[0];
  assert.equal((await call('/api/proposals')).body.proposals[0].status,'approved');
  console.log('PASS: packaged workerd + D1 passkeys, secure sessions, review persistence/replay/logout; modern+legacy MCP, immutable research retry and authenticated inbox.');
} finally {await mf.dispose();}
