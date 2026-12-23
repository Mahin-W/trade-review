import {CASH_ONLY_ACTIVATION_VERSION} from '../src/live-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { createLiveTradingService } from '../src/live-trading.mjs';
import { hashTradeIntent, tradeClientOrderIdFor } from '../src/trade-intents.mjs';
import { LIVE_POLICY } from '../src/live-risk.mjs';
import { createWatchdog } from '../src/watchdog.mjs';
import { saveSubscription, sendNotification } from '../src/push.mjs';

const NOW=Date.parse('2026-11-17T17:20:00.000Z');
const stamp=offset=>new Date(NOW+offset).toISOString();

// Seed immutable, already-reviewed history. No activation or order-writing API
// is needed to exercise the real reconciliation service and its actual queries.
async function seedEntry(db,state){
  const filled=state==='FILLED',created=filled?-3600000:-600000;
  const item={id:crypto.randomUUID(),owner:'owner',accountId:'synthetic-budget-account',mode:'live',policyVersion:LIVE_POLICY.version,
    payload:{order:{symbol:'AAPL',side:'sell',qty:'0.1',limitPrice:'100.00',timeInForce:'day'},
      rationale:'Synthetic query-budget fixture.',risk:'No real order.',sources:[{title:'Fixture',url:'https://www.sec.gov/'}]},
    evidence:null,createdAt:stamp(created),expiresAt:stamp(created+1800000)};
  item.payloadHash=await hashTradeIntent(item);
  const clientId=await tradeClientOrderIdFor(item),approval={payloadHash:item.payloadHash,reviewerId:'owner',decision:'approve',approvedAt:stamp(created+1)};
  const brokerId='fixture-'+crypto.randomUUID();
  await db.prepare(`INSERT INTO trade_intents(id,owner,account_id,mode,policy_version,payload,payload_hash,created_at,expires_at,approval,approved_at,state,
    client_order_id,reserved_cash,remaining_qty,filled_qty,broker_order_id,broker_status,updated_at,dispatch_started_at,filled_average_price,filled_notional_cents)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`)
    .bind(item.id,item.owner,item.accountId,item.mode,item.policyVersion,JSON.stringify(item.payload),item.payloadHash,item.createdAt,item.expiresAt,
      JSON.stringify(approval),approval.approvedAt,state,clientId,filled?0:0.1,filled?0.1:0,brokerId,filled?'filled':'new',stamp(created+2),stamp(created+1),filled?'100.00':null,filled?'1000':null).run();
  return {item,order:{id:brokerId,client_order_id:clientId,symbol:'AAPL',side:'sell',qty:'0.1',limit_price:'100.00',
    type:'limit',time_in_force:'day',extended_hours:false,asset_class:'us_equity',order_class:'simple',status:filled?'filled':'new',filled_qty:filled?'0.1':'0',filled_avg_price:filled?'100.00':null}};
}

test('actual active-order reconciliation, terminal audit, monitoring and cold push stay within 50 subrequests',async t=>{
  t.mock.method(Date,'now',()=>NOW);
  t.mock.method(globalThis,'fetch',async()=>{assert.fail('This test must never reach a real network transport.');});
  const db=database();
  try{
    const terminal=await seedEntry(db,'FILLED'),active=await seedEntry(db,'ACKNOWLEDGED');
    const orders=new Map([terminal,active].map(({order})=>[order.client_order_id,order]));
    const signing=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
    const recipient=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits']);
    const jwk=await crypto.subtle.exportKey('jwk',signing.privateKey);
    const publicKey=Buffer.from(await crypto.subtle.exportKey('raw',signing.publicKey)).toString('base64url');
    const recipientKey=Buffer.from(await crypto.subtle.exportKey('raw',recipient.publicKey)).toString('base64url');
    const env={DB:db,ALPACA_READ_MODE:'live',ALPACA_READ_KEY:'synthetic-key',ALPACA_READ_SECRET:'synthetic-secret',ALPACA_EXPECTED_ACCOUNT_ID:active.item.accountId,
      LIVE_TRADING_ENABLED:'true',LEGACY_WRITER_STOPPED_AT:stamp(-86400000),BACKUP_MONITOR_ENABLED:'true',
      VAPID_PUBLIC_KEY:publicKey,VAPID_PRIVATE_KEY:jwk.d,VAPID_SUBJECT:'mailto:synthetic@example.invalid'};
    for(let i=0;i<5;i++)await saveSubscription(db,'owner',{endpoint:`https://web.push.apple.com/synthetic-budget-${i}`,
      keys:{p256dh:recipientKey,auth:Buffer.alloc(16,i+1).toString('base64url')}},NOW);
    await db.prepare('INSERT INTO live_trading_activation(account_id,policy_version,activated_at) VALUES(?,?,?)').bind(active.item.accountId,CASH_ONLY_ACTIVATION_VERSION,stamp(-86400000)).run();
    await db.prepare('INSERT INTO health_monitoring(singleton,started_at) VALUES(1,?)').bind(NOW-2*86400000).run();
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM push_auth_cache').first()).n,0);

    let brokerReads=0,brokerWrites=0,pushes=0,queries=0,reconciliationQueries=0,reconciliationReads=0,reconciled;
    const clientFactory=options=>{
      assert.equal(options.allowLiveSubmission,false);
      const read=value=>{brokerReads++;return structuredClone(value);};
      const write=()=>{brokerWrites++;assert.fail('Monitoring must not submit, cancel, or change broker settings.');};
      return {mode:'live',accountId:active.item.accountId,
        getAccount:async()=>read({id:active.item.accountId,status:'ACTIVE',currency:'USD',cash:'10000',equity:'10000',short_market_value:'0',trading_blocked:false,account_blocked:false,trade_suspended_by_user:false}),
        getAccountConfiguration:async()=>read({max_margin_multiplier:'1',no_shorting:true}),
        getClock:async()=>read({timestamp:stamp(0),is_open:true}),
        getCalendar:async date=>read([{date,open:'09:30',close:'16:00'}]),
        getLatestQuotes:async symbols=>read(Object.fromEntries(symbols.map(symbol=>[symbol,{bp:100,ap:100.01,t:stamp(0)}]))),
        getOrderByClientId:async id=>{assert.ok(orders.has(id));return read(orders.get(id));},
        submitLimitOrder:write,submitStopOrder:write,cancelOrder:write,setCashOnlyConfiguration:write};
    };
    const watchdog=createWatchdog(env,{alertGraceMs:0,now:()=>NOW,clientFactory,
      push:(database,owner,bindings,payload,_fetch,auth,delivery)=>sendNotification(database,owner,bindings,payload,async(url,options)=>{
        assert.equal(new URL(url).origin,'https://web.push.apple.com');assert.equal(options.method.toUpperCase(),'POST');
        assert.equal(options.redirect,'manual');assert.ok(options.headers.Authorization||options.headers.authorization);
        assert.ok(options.body.byteLength>0);pushes++;return new Response(null,{status:201});
      },auth,delivery)});
    for(const symbol of ['AAPL','MSFT','GOOG','AMZN'])await watchdog.observe({component:'quotes',subject:`market-data.quote.${symbol}`,ok:false,code:'STALE_QUOTE'});
    await watchdog.observe({component:'requests',subject:'api.fixture',ok:false,code:'REQUEST_FAILED'});

    // A D1 batch is one invocation. Track its own statement identities so any
    // unrelated concurrent statement still counts, unlike a global batch flag.
    const prepare=db.prepare.bind(db),batch=db.batch.bind(db),batched=new WeakSet();
    db.prepare=sql=>{
      const statement=prepare(sql);
      for(const method of ['first','all','run']){
        const original=statement[method].bind(statement);
        statement[method]=async()=>{if(!batched.has(statement))queries++;return original();};
      }
      return statement;
    };
    db.batch=async statements=>{queries++;for(const statement of statements)batched.add(statement);
      try{return await batch(statements);}finally{for(const statement of statements)batched.delete(statement);}};

    // report:true asks for the health page the owner's /api/health read gets.
    // The scheduled handler does not pass it, and must not: see runChecks.
    const health=await watchdog.runChecks({report:true,reconcile:async()=>{
      const beforeQueries=queries,beforeReads=brokerReads;
      reconciled=await createLiveTradingService(env,{now:()=>NOW,clientFactory}).reconcileAll();
      reconciliationQueries=queries-beforeQueries;reconciliationReads=brokerReads-beforeReads;
      return reconciled;
    }});
    const measured={queries,brokerReads,pushes,total:queries+brokerReads+pushes};
    assert.equal(reconciled.intents.length,1);assert.equal(reconciled.intents[0].id,active.item.id);assert.equal(reconciled.intents[0].state,'ACKNOWLEDGED');
    assert.equal(reconciled.audits.length,1);assert.equal(reconciled.audits[0].intentId,terminal.item.id);assert.equal(reconciled.audits[0].discrepancy,false);
    assert.equal(reconciliationReads,2);assert.ok(reconciliationQueries>=10);
    assert.equal(brokerWrites,0);assert.equal(pushes,1);assert.equal(health.lastPush.accepted,1);
    assert.ok(health.incidents.some(row=>row.kind==='research'&&row.code==='RESEARCH_NOT_STARTED'));
    assert.ok(health.incidents.some(row=>row.kind==='backup'&&row.code==='BACKUP_MISSING'));
    assert.ok(measured.queries<=50,JSON.stringify(measured));assert.ok(measured.total<=50,JSON.stringify(measured));
    t.diagnostic(`Measured ${queries} D1 + ${brokerReads} broker GET + ${pushes} intercepted push = ${measured.total}/50 subrequests; real reconciliation used ${reconciliationQueries} D1 + ${reconciliationReads} GET.`);
  }finally{db.close();}
});
