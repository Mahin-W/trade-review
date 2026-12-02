import {createAlpacaClient} from './alpaca.mjs';
import {LIVE_POLICY} from './live-risk.mjs';
import {ReviewError} from './errors.mjs';

// Owner display only. This is a fixed-origin IEX GET for the symbols on cards
// awaiting a decision, so the review screen can state the quote it is being
// decided against. It is NOT the approval check: execution re-reads the quote
// itself and applies the spread, price and freshness rules. Nothing here can
// authorise, size or send an order, and no caller-chosen endpoint is exposed.
const MAX_SYMBOLS=8;
const SYMBOL=/^[A-Z][A-Z0-9.-]{0,14}$/;
const amount=value=>{
  const number=Number(value);
  return typeof value==='string'&&/^\d+(?:\.\d+)?$/.test(value)&&Number.isFinite(number)?number:null;
};

export function requestedQuoteSymbols(raw){
  const symbols=[...new Set(String(raw??'').split(',').map(part=>part.trim().toUpperCase()).filter(Boolean))];
  if(!symbols.length||symbols.length>MAX_SYMBOLS)throw new ReviewError(400,'Request between one and eight symbols.');
  for(const symbol of symbols)if(!SYMBOL.test(symbol))throw new ReviewError(400,'Request between one and eight symbols.');
  return symbols;
}

export async function readOwnerQuotes(env,{symbols,owner}={},{now=Date.now,clientFactory=createAlpacaClient}={}){
  if(owner!=='owner')throw new ReviewError(404,'Quotes not found.');
  const names=['ALPACA_READ_KEY','ALPACA_READ_SECRET','ALPACA_READ_MODE','ALPACA_EXPECTED_ACCOUNT_ID'];
  if(names.some(name=>!env?.[name])||!['live','paper'].includes(env.ALPACA_READ_MODE))throw new ReviewError(503,'Quotes are unavailable.');
  if(!Array.isArray(symbols)||!symbols.length||symbols.length>MAX_SYMBOLS)throw new ReviewError(400,'Request between one and eight symbols.');
  const at=now();
  if(!Number.isSafeInteger(at)||at<=0)throw new ReviewError(503,'Quotes are unavailable.');
  // The desk only ever needs quotes for assets its own policy admits, so an
  // arbitrary ticker is never priced. It comes back as no price rather than
  // refusing the whole request: one card on a since-delisted symbol must not
  // blank the quote on every other card awaiting a decision.
  const priceable=symbols.filter(symbol=>Object.hasOwn(LIVE_POLICY.allowedAssets,symbol));
  let raw={};
  if(priceable.length){
    try{
      const client=clientFactory({keyId:env.ALPACA_READ_KEY,secretKey:env.ALPACA_READ_SECRET,mode:env.ALPACA_READ_MODE,expectedAccountId:env.ALPACA_EXPECTED_ACCOUNT_ID});
      raw=await client.getLatestQuotes(priceable,{feed:'iex'});
    }catch{throw new ReviewError(503,'The quote feed could not be verified. Approval checks run separately.');}
  }
  const quotes={};
  for(const symbol of symbols){
    const quote=raw?.[symbol],bid=amount(quote?.bp),ask=amount(quote?.ap);
    const observedAt=typeof quote?.t==='string'&&Number.isFinite(Date.parse(quote.t))?quote.t:null;
    // A zero or crossed book is not a price. Reporting it as one would make the
    // card look decidable on a quote execution would refuse.
    const usable=bid!==null&&ask!==null&&bid>0&&ask>0&&ask>=bid&&observedAt!==null&&Date.parse(observedAt)<=at+2000;
    quotes[symbol]=usable
      ?{bid:bid.toFixed(4),ask:ask.toFixed(4),spread:(ask-bid).toFixed(4),observedAt,status:'available'}
      :{bid:null,ask:null,spread:null,observedAt:priceable.includes(symbol)?observedAt:null,status:'unavailable'};
  }
  return {schemaVersion:1,checkedAt:new Date(at).toISOString(),canExecute:false,feed:'iex',
    note:'Observed IEX quote for display. The approval-time check re-reads the quote and applies the spread, price and freshness rules; passing here is not a promise it will pass then.',
    quotes};
}
