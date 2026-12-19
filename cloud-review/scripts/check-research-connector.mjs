// Tests the hosted research connector without enrolling a human or trading.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
const {researchToken}=JSON.parse(readFileSync('.local/provisioning.json','utf8'));
const origin=JSON.parse(readFileSync('wrangler.jsonc','utf8')).vars.APP_ORIGIN;
const endpoint=new URL(origin+'/mcp/research');
assert.equal((await fetch(endpoint,{method:'POST',body:'{}',signal:AbortSignal.timeout(15000)})).status,401);
assert.equal((await fetch(origin+'/api/session',{headers:{Authorization:'Bearer '+researchToken},signal:AbortSignal.timeout(15000)})).status,401);
for(const mode of ['legacy','auto']) {
  const client=new Client({name:'trade-review-readonly-check',version:'1.0.0'},{versionNegotiation:{mode}});
  const transport=new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:'Bearer '+researchToken}},fetch:(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(15000)})});
  try {
    await client.connect(transport);
    const definitions=(await client.listTools()).tools;
    const names=definitions.map(tool=>tool.name).sort();
    for(const name of ['create_research_draft','complete_research_run',...names.filter(name=>['get_market_data','get_pair_signals','get_trade_context','create_trade_proposal'].includes(name))])for(const field of ['runKey','runToken'])assert.ok(definitions.find(tool=>tool.name===name).inputSchema.required.includes(field));
    assert.ok(definitions.find(tool=>tool.name==='start_research_run').inputSchema.required.includes('attemptKey'));
    const base=['complete_research_run','create_research_draft','get_research_draft_status','get_research_policy','start_research_run'];
    const opted=['create_trade_proposal','get_market_data','get_pair_signals','get_trade_context','get_trade_proposal_receipt'];
    assert.deepEqual(names,names.length===5?base:[...base,...opted].sort());
    const policy=await client.callTool({name:'get_research_policy',arguments:{}});
    assert.equal(policy.isError,false);
    assert.equal(policy.structuredContent.canTrade,false);assert.match(policy.structuredContent.runKey,/^manual-\d{8}T\d{2}-/);
    console.log(`PASS: hosted ${client.getProtocolEra()} MCP discovery and research policy; ${names.length} allowlisted research/draft tools, no approval or execution tool.`);
  } finally {await client.close();}
}
console.log('PASS: research bearer cannot sign in as the owner. No report, approval or order was created.');
