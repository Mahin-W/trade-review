import {validateLiveQuote} from './live-risk.mjs';

// A crossed or very wide IEX book is almost always a momentary artifact of a
// single venue, not a real market. It used to get exactly one read: a stale
// quote was reread up to three times, a wide one was passed straight through,
// and the caller then refused the order WIDE_QUOTE. REJECTED is terminal, so
// one unlucky tick permanently killed an approved card and the owner waited for
// the next research slot. Observed live: card 9a3d91de, BUY 1 PG, approved
// 2026-12-14T15:27:59.308Z and refused 0.5s later -- 1% of a $173 midpoint is
// $1.73, a spread PG does not actually trade at.
//
// So a wide quote now earns the same reread the stale path already had. The
// spread verdict still belongs to the caller: if it is still wide on the last
// read it is returned unchanged, exactly as before, and the caller refuses it.
// This makes the guard no weaker -- 1% is still 1% -- it only stops a single
// bad tick from being fatal.
//
// The pause is what makes the reread worth anything, since an immediate refetch
// tends to return the same tick. It is charged against SYSTEM_MAX_AGE_MS (10s),
// which starts before the account reads in snapshot(), so it is kept small.
const RETRY_PAUSE_MS=250,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Refresh a temporarily old or crossed feed response before expensive
// account/journal work. Only GET data is reread; spread and order checks
// remain with callers.
export async function readCurrentQuotes(getLatestQuotes,symbols,now=Date.now,{wait=pause}={}){
 let quotes,stale;
 for(let attempt=0;attempt<3;attempt++){
  quotes=await getLatestQuotes(symbols);stale=null;let wide=false;
  for(const symbol of symbols){
   try{validateLiveQuote(quotes?.[symbol],now());}
   catch(error){
    if(error?.code==='STALE_DATA')stale=error;
    else if(error?.code==='WIDE_QUOTE')wide=true;
    else throw error;
   }
  }
  if(!stale&&!wide)return quotes;
  if(attempt===2)break;
  await wait(RETRY_PAUSE_MS);
 }
 if(stale)throw stale;
 return quotes;
}
