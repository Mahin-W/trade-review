import { ALLOWED_ASSETS } from './allowed-assets.mjs';

const RAW=[
 ['TSM','ASML','technology'],['XLU','VPU','utilities'],['SLB','HAL','energy'],['XOM','CVX','energy'],
 ['GS','MS','financials'],['IEF','TLT','government_bonds'],['DUK','SO','utilities'],['WMT','COST','staples'],
 ['COP','XOM','energy'],['QCOM','TXN','technology'],['LIN','APD','materials'],['AMAT','LRCX','technology'],
 ['KO','PEP','staples'],['V','MA','financials'],['HD','LOW','discretionary'],['RTX','LMT','industrials'],
 ['UPS','FDX','industrials'],['COP','EOG','energy'],['XLE','XOP','energy'],['MO','PM','staples'],
 ['C','WFC','financials'],['NEE','DUK','utilities'],
 ['MPC','VLO','energy'],['CVX','COP','energy'],['XLP','VDC','staples'],['AMAT','KLAC','technology'],['UNP','CSX','industrials'],['AEE','DUK','utilities'],['KLAC','LRCX','technology'],['UNP','NSC','industrials'],['CSX','NSC','industrials'],['CB','TRV','financials'],
 ['XLRE','VNQ','real_estate'],['TFC','PNC','financials'],['XLY','VCR','discretionary'],['VLO','PSX','energy'],['MPC','PSX','energy'],['MET','PRU','financials'],['ADI','TXN','technology'],['XLI','VIS','industrials'],['XLB','VAW','materials'],['KMB','CL','staples'],
 ['EVRG','AEE','utilities'],['USB','PNC','financials'],['EOG','XOM','energy'],['XLK','VGT','technology'],['XLV','VHT','healthcare'],['XLC','VOX','communication'],['GIS','CPB','staples'],['CRM','NOW','technology'],['CRWD','PANW','technology'],['BAC','C','financials']
];

export function validateWatchlist(entries,allowedAssets=ALLOWED_ASSETS){
 const ids=new Set();
 for(const e of entries){
  if(e.a===e.b)throw new Error(`Pair ${e.id} has identical legs`);
  if(e.id!==`${e.a}-${e.b}`)throw new Error(`Pair id ${e.id} does not match its legs`);
  if(ids.has(e.id))throw new Error(`Duplicate pair id ${e.id}`);
  ids.add(e.id);
  for(const s of [e.a,e.b])if(!Object.hasOwn(allowedAssets,s))throw new Error(`Pair ${e.id}: ${s} is not in allowedAssets`);
 }
 return entries;
}

export const PAIR_WATCHLIST=Object.freeze(validateWatchlist(RAW.map(([a,b,sector])=>Object.freeze({id:`${a}-${b}`,a,b,sector}))));

export function pairSymbols(){return [...new Set(PAIR_WATCHLIST.flatMap(e=>[e.a,e.b]))].sort();}
export function watchlistEntry(id){return PAIR_WATCHLIST.find(e=>e.id===id)??null;}
