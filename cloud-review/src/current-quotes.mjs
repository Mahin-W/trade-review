import {validateLiveQuote} from './live-risk.mjs';

// Refresh a temporarily old feed response before expensive account/journal
// work. Only GET data is reread; spread and order checks remain with callers.
export async function readCurrentQuotes(getLatestQuotes,symbols,now=Date.now){
 for(let attempt=0;attempt<3;attempt++){
  const quotes=await getLatestQuotes(symbols);let stale=null;
  for(const symbol of symbols){
   try{validateLiveQuote(quotes?.[symbol],now());}
   catch(error){
    if(error?.code==='STALE_DATA')stale=error;
    else if(error?.code!=='WIDE_QUOTE')throw error;
   }
  }
  if(!stale)return quotes;
  if(attempt===2)throw stale;
 }
}
