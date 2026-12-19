import { PAIR_WATCHLIST } from './pair-watchlist.mjs';
import { readPairBars } from './pair-bars.mjs';
import { evaluatePair, sizePair } from './pairs.mjs';

// Scores every watched pair from cached daily closes plus today's live IEX trade.
// Subrequests: one D1 read per 90 symbols plus one snapshots call per SNAPSHOT_CHUNK symbols
// (about 90 symbols -> 3 total). `request(path,params)` is the read-only data transport.
const SNAPSHOT_CHUNK=50;
const nyFmt=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const nyDate=ms=>nyFmt.format(ms);
const validPrice=v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=1e12;
const isEntry=s=>s==='ENTER_SHORT_A_LONG_B'||s==='ENTER_LONG_A_SHORT_B';

async function fetchSnapshots(request,symbols){
 const out=new Map();
 for(let i=0;i<symbols.length;i+=SNAPSHOT_CHUNK){
  const part=symbols.slice(i,i+SNAPSHOT_CHUNK);
  try{
   const data=await request('/v2/stocks/snapshots',{symbols:part.join(','),feed:'iex',currency:'USD'});
   const map=data&&typeof data==='object'&&!Array.isArray(data)?(data.snapshots&&typeof data.snapshots==='object'?data.snapshots:data):{};
   for(const s of part){
    const t=map[s]?.latestTrade,ms=Date.parse(t?.t);
    if(t&&validPrice(t.p))out.set(s,{price:t.p,date:Number.isFinite(ms)?nyDate(ms):null});
   }
  }catch{/* this chunk's symbols fall through to no_price */}
 }
 return out;
}

// Align two cached series on shared dates, then optionally append today's price to both.
function align(a,b){
 const bi=new Map(b.dates.map((d,i)=>[d,b.closes[i]])),dates=[],ca=[],cb=[];
 a.dates.forEach((d,i)=>{if(bi.has(d)){dates.push(d);ca.push(a.closes[i]);cb.push(bi.get(d));}});
 return {dates,ca,cb};
}

// evaluatePair's own status is exposed as `eligibility`; `status` is the data-quality state.
function withEval(ev,extra){const {status:eligibility,...rest}=ev;return {...rest,eligibility,...extra};}
function insufficient(){return withEval(evaluatePair([],[]),{status:'insufficient_data',stale:true,provisional:false,prices:{a:null,b:null},legs:null});}
function scorePair(entry,bars,snaps,today,grossBudget){
 const {id,a,b,sector}=entry,A=bars[a],B=bars[b];
 const base={id,a,b,sector};
 const blank=insufficient();
 if(!A?.closes?.length||!B?.closes?.length||!Array.isArray(A.dates)||!Array.isArray(B.dates)||A.closes.length!==A.dates.length||B.closes.length!==B.dates.length)
  return {...base,...blank};
 const stale=Boolean(A.stale||B.stale);
 const {dates,ca,cb}=align(A,B);
 const sa=snaps.get(a),sb=snaps.get(b);
 // Provisional close only when both legs traded today and today is after the last cached date.
 const provisional=Boolean(sa&&sb&&sa.date===today&&sb.date===today&&(dates.at(-1)??'')<today);
 if(provisional){ca.push(sa.price);cb.push(sb.price);}
 const ev=evaluatePair(ca,cb);
 const pa=sa?.price??(ca.at(-1)??null),pb=sb?.price??(cb.at(-1)??null);
 let status='ok';
 if(ev.status==='INSUFFICIENT_DATA')status='insufficient_data';
 else if(stale)status='stale_data';
 else if(!sa||!sb)status='no_price';
 const res={...base,...withEval(ev,{status,stale,provisional,prices:{a:pa,b:pb},legs:null})};
 if(status==='ok'&&ev.status==='ELIGIBLE'&&isEntry(ev.signal)&&typeof grossBudget==='number'&&grossBudget>0){
  const shortA=ev.signal==='ENTER_SHORT_A_LONG_B';
  const sz=sizePair({priceShort:shortA?pa:pb,priceLong:shortA?pb:pa,beta:ev.beta,grossBudget,shortLeg:shortA?'A':'B'});
  if(sz.status==='OK'){
   const s=shortA?a:b,l=shortA?b:a;
   res.legs={short:{symbol:s,qty:sz.shortQty,priceHint:shortA?pa:pb},long:{symbol:l,qty:sz.longQty,priceHint:shortA?pb:pa},imbalancePercent:sz.netImbalancePercent};
  }else res.sizingStatus=sz.status;
 }
 return res;
}

export async function computePairSignals({db,request,now=Date.now(),grossBudget=null,watchlist=PAIR_WATCHLIST}){
 const at=typeof now==='function'?now():now,today=nyDate(at);
 const symbols=[...new Set(watchlist.flatMap(e=>[e.a,e.b]))].sort();
 const bars=await readPairBars({db,symbols,now:at});
 const snaps=await fetchSnapshots(request,symbols);
 const pairs=watchlist.map(e=>{
  try{return scorePair(e,bars,snaps,today,grossBudget);}
  catch{return {id:e.id,a:e.a,b:e.b,sector:e.sector,...insufficient()};}
 });
 const rank=p=>p.status==='ok'&&p.reasons.length===0&&isEntry(p.signal)?0:1;
 const mag=p=>Number.isFinite(p.z)?Math.abs(p.z):-1;
 pairs.sort((x,y)=>rank(x)-rank(y)||mag(y)-mag(x));
 return {asOf:new Date(at).toISOString(),pairs};
}
