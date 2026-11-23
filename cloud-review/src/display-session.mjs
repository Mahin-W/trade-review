// Display-only exchange-calendar cutoffs. Never use these frozen observations
// for order sizing, execution quotes, eligibility or model trading context.
const DAY=86400000;
const iso=at=>new Date(at).toISOString();
const format=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const parts=at=>Object.fromEntries(format.formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
const dateOf=at=>{const p=parts(at);return `${p.year}-${p.month}-${p.day}`;};
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T12:00:00Z'))&&iso(Date.parse(v+'T12:00:00Z')).slice(0,10)===v;
const time=v=>typeof v==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
const fail=()=>{throw new RangeError('Official regular-session calendar is unavailable.');};
function validNow(at){if(!Number.isSafeInteger(at)||at<6*366*DAY||at>Date.parse('9998-12-31T00:00:00Z'))fail();}
const shift=(date,n)=>iso(Date.parse(date+'T12:00:00Z')+n*DAY).slice(0,10);
function instant(date,clock){
 const wall=Date.parse(`${date}T${clock}:00Z`);let at=wall+5*3600000;
 for(let i=0;i<3;i++){const p=parts(at);at+=wall-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);}
 const p=parts(at);if(`${p.year}-${p.month}-${p.day}`!==date||`${p.hour}:${p.minute}`!==clock||p.second!=='00')fail();return at;
}
export function displayCalendarQuery(nowMs){validNow(nowMs);const date=dateOf(nowMs);return {start:shift(date,-20),end:shift(date,7)};}
export function displayCalendarSessions(calendarRows,nowMs){
 const query=displayCalendarQuery(nowMs);if(!Array.isArray(calendarRows)||!calendarRows.length||calendarRows.length>28)fail();
 const seen=new Set(),rows=[];
 for(const row of calendarRows){
  if(!row||typeof row!=='object'||!validDate(row.date)||row.date<query.start||row.date>query.end||seen.has(row.date)||!time(row.open)||!time(row.close)||row.open>=row.close)fail();
  seen.add(row.date);rows.push({date:row.date,open:instant(row.date,row.open),close:instant(row.date,row.close)});
 }
 return rows.sort((a,b)=>a.open-b.open);
}
export function resolveDisplaySession(calendarRows,nowMs){
 const rows=displayCalendarSessions(calendarRows,nowMs);
 const current=rows.find(r=>r.open<=nowMs&&nowMs<r.close),completed=rows.filter(r=>r.close<=nowMs),last=completed.at(-1);
 if(!last)fail();
 const next=rows.find(r=>r.open>nowMs);
 // sessionOpenMs is the regular open of the session the cutoff belongs to, so a
 // one-day view can start at that open instead of a rolling 24 hours.
 return {isOpen:Boolean(current),cutoffMs:current?nowMs:last.close,sessionOpenMs:(current??last).open,lastCloseMs:last.close,previousCloseMs:completed.at(-2)?.close??null,nextOpenMs:next?.open??null,sessionDate:(current??last).date};
}
export function displaySessionMetadata(session){
 if(!session||typeof session.isOpen!=='boolean'||!Number.isSafeInteger(session.cutoffMs)||(session.nextOpenMs!==null&&!Number.isSafeInteger(session.nextOpenMs)))fail();
 return {isOpen:session.isOpen,asOf:iso(session.cutoffMs),nextOpen:session.nextOpenMs===null?null:iso(session.nextOpenMs),basis:session.isOpen?'regular_session':'regular_close'};
}
