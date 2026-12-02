// Shared, display-only ranges. 1D runs from the PREVIOUS regular close to the
// cutoff, which is what "today's profit" means everywhere else: Alpaca's own
// change_today and unrealized_intraday_pl are both measured from lastday_price,
// and the account curve used to start at this session's open instead, so the
// desk reported two different day changes and agreed with neither convention.
// The overnight gap is part of the day's result, not something to skip.
// Hour/week are elapsed durations;
// month/year ranges subtract calendar months in New York and clamp month ends.
export {HISTORY_RANGES} from '../public/review-contract.js';
import {HISTORY_RANGES} from '../public/review-contract.js';
const HOUR=3600000,DAY=24*HOUR;
const specs=Object.freeze({'1H':{duration:HOUR,label:'Last hour'},'1D':{session:true,label:'Since the previous close'},
 '1W':{duration:7*DAY,label:'Last 7 days'},'1M':{months:1,label:'Last month'},'3M':{months:3,label:'Last 3 months'},
 '1Y':{months:12,label:'Last year'},'5Y':{months:60,label:'Last 5 years'}});
const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const parts=at=>Object.fromEntries(formatter.formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
const wallEpoch=at=>{const p=parts(at);return Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second,new Date(at).getUTCMilliseconds());};
function newYorkInstant(wall){
 // At a fall-back fold choose the earlier occurrence; at a spring gap advance
 // by the gap (02:30 becomes 03:30), preserving minutes/seconds/milliseconds.
 const offsets=new Set([-36*HOUR,0,36*HOUR].map(delta=>wallEpoch(wall+delta)-(wall+delta)));
 const candidates=[...offsets].map(offset=>wall-offset),exact=candidates.filter(at=>wallEpoch(at)===wall);
 if(exact.length)return Math.min(...exact);
 const later=candidates.map(at=>({at,gap:wallEpoch(at)-wall})).filter(v=>v.gap>0).sort((a,b)=>a.gap-b.gap||a.at-b.at);
 if(!later.length)throw new RangeError('History window could not be resolved.');
 return later[0].at;
}
export function historyWindow(range,nowMilliseconds,sessionStartMilliseconds){
 if(typeof range!=='string'||!Object.hasOwn(specs,range)||!Number.isSafeInteger(nowMilliseconds)||nowMilliseconds<6*366*DAY||nowMilliseconds>Date.parse('9998-12-31T00:00:00Z'))throw new RangeError('Request a supported history range and valid clock.');
 const spec=specs[range];let start=spec.session?sessionStartMilliseconds:nowMilliseconds-spec.duration;
 // A session window is only meaningful with a real prior observation behind the
 // cutoff. The bound is five days, not one: a Monday reads back to Friday's
 // close, and a long weekend or holiday stretches that further still.
 // At the opening instant a session window is legitimately empty, so equality
 // is allowed; only a start after the cutoff is an error.
 if(spec.session&&(!Number.isSafeInteger(start)||start>nowMilliseconds||nowMilliseconds-start>5*DAY))throw new RangeError('Request a supported history range and valid clock.');
 if(spec.months){
  const p=parts(nowMilliseconds),month=new Date(Date.UTC(p.year,p.month-1-spec.months,1));
  const last=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth()+1,0)).getUTCDate();
  start=newYorkInstant(Date.UTC(month.getUTCFullYear(),month.getUTCMonth(),Math.min(p.day,last),p.hour,p.minute,p.second,new Date(nowMilliseconds).getUTCMilliseconds()));
 }
 return {range,start:new Date(start).toISOString(),end:new Date(nowMilliseconds).toISOString(),timeZone:'America/New_York',label:spec.label};
}
