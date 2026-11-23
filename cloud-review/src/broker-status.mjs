import { createAlpacaClient } from './alpaca.mjs';
import { ReviewError } from './errors.mjs';
import {ownerPositions,ownerPositionTotals,ownerAccountSummary} from './position-valuation.mjs';
import {displayCalendarQuery,resolveDisplaySession,displaySessionMetadata} from './display-session.mjs';
import {readClosingValuation,applyClosingMarks} from './closing-valuation.mjs';

// This surface is read-only even when the existing credentials belong to live.
// Neither a request parameter nor a model tool can select an endpoint or trade.
export async function readBrokerStatus(env,{clientFactory=createAlpacaClient,now=Date.now,closingValuationReader=readClosingValuation}={}) {
  const names=['ALPACA_READ_KEY','ALPACA_READ_SECRET','ALPACA_READ_MODE','ALPACA_EXPECTED_ACCOUNT_ID'];
  if(names.every(name=>!env[name])) return {configured:false,executionEnabled:false};
  if(names.some(name=>!env[name]) || !['live','paper'].includes(env.ALPACA_READ_MODE)) throw new ReviewError(503,'The brokerage connection is incomplete.');
  const started=now();
  try {
    const client=clientFactory({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:env.ALPACA_READ_MODE,expectedAccountId:env.ALPACA_EXPECTED_ACCOUNT_ID});
    const [account,clock,positions,orders]=await Promise.all([client.getAccount(),client.getClock(),client.getPositions(),client.getOrders({status:'open',limit:500})]);
    if(account.id!==env.ALPACA_EXPECTED_ACCOUNT_ID || !Array.isArray(positions) || !Array.isArray(orders) || orders.length>=500) throw new Error('unverified');
    const money=value=>typeof value==='string' && /^-?\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value));
    if(!money(account.cash)||!money(account.equity)||typeof account.status!=='string'||account.currency!=='USD'||typeof account.trading_blocked!=='boolean'||typeof account.account_blocked!=='boolean'||typeof clock.is_open!=='boolean') throw new Error('unverified');
    let held=ownerPositions(positions,{orders,account,checkedAt:now()}),displayEquity=null,valuationStatus='unavailable';
    let displaySession={isOpen:clock.is_open,asOf:null,nextOpen:null,basis:'unavailable',reason:'SESSION_UNAVAILABLE'};
    // Only valuation fields use the closing view. Live balances, order status
    // and available quantities must remain fresh for manual ticket preparation.
    try{
      const query=displayCalendarQuery(started),session=resolveDisplaySession(await client.getCalendar(query.start,query.end),started);
      if(session.isOpen!==clock.is_open)throw Error('Calendar and clock disagree.');
      displaySession=displaySessionMetadata(session);
      if(session.isOpen){displayEquity=account.equity;valuationStatus='complete';}
      else{
        const closing=await closingValuationReader(env,{symbols:positions.map(p=>p.symbol),closeMs:session.lastCloseMs,nowMs:started});
        const created=Date.parse(account.created_at),existedAtClose=!Number.isFinite(created)||created<=session.lastCloseMs;
        displayEquity=existedAtClose&&money(closing?.equity)&&Number(closing.equity)>=0&&closing.equityAsOf===new Date(session.lastCloseMs).toISOString()?closing.equity:null;
        held=applyClosingMarks(held,closing?.marks??{});
        valuationStatus=displayEquity!==null&&held.every(p=>p.currentPrice!==null)?'complete':displayEquity!==null||held.some(p=>p.currentPrice!==null)?'partial':'unavailable';
      }
    }catch{
      held=applyClosingMarks(held,{});displayEquity=null;valuationStatus='unavailable';
      displaySession={isOpen:clock.is_open,asOf:null,nextOpen:null,basis:'unavailable',reason:'SESSION_VALUATION_UNAVAILABLE'};
    }
    return {
      configured:true,mode:env.ALPACA_READ_MODE,executionEnabled:false,checkedAt:new Date(started).toISOString(),
      account:{status:account.status,currency:account.currency,cash:account.cash,equity:account.equity,displayEquity,tradingBlocked:account.trading_blocked,accountBlocked:account.account_blocked,daytradeCount:Number.isSafeInteger(account.daytrade_count)&&account.daytrade_count>=0?account.daytrade_count:null},
      accountSummary:ownerAccountSummary({...account,equity:displayEquity},{initialCapital:env.PORTFOLIO_INITIAL_CAPITAL}),displaySession,valuationStatus,
      positionsCount:positions.length,positions:held,portfolioTotals:ownerPositionTotals(held),openOrdersCount:orders.length,marketOpen:clock.is_open
    };
  } catch {
    throw new ReviewError(503,'The brokerage snapshot could not be verified. Refresh to try again. Execution remains disabled.');
  }
}
