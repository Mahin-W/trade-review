// The Status tab's two history grids: research slots by day, and one row per
// service by day. Aggregated here from records the desk already keeps, with
// small date-bounded reads, because D1's daily rows-read budget is the limit.
const MINUTE=60000,HOUR=3600000,DAY=86400000;
export const SLOT_HOURS=Object.freeze([9,10,11,12,13,14,15]);
export const GRID_DAYS=10;
export const GRID_TTL=5*MINUTE;
// Resolved incidents were pruned after seven days before retention grew to
// sixteen, so a quiet day earlier than this proves nothing and stays grey.
export const INCIDENT_HISTORY_FLOOR='2026-12-16';
const INCIDENT_DAYS=16;
// The protective monitor used to restamp its one incident on every healthy
// pass, which erased its earlier episodes.
export const PROTECTION_HISTORY_FLOOR='2026-12-23';
// Mirrors RESEARCH_LIMITS.minSources.
const MIN_SOURCES=4;
const RANK={none:0,ok:1,warn:2,bad:3};
export const worst=cells=>cells.reduce((out,cell)=>RANK[cell.level]>RANK[out]?cell.level:out,'none');

const eastern=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
function easternParts(at){
  const p=Object.fromEntries(eastern.formatToParts(at).filter(part=>part.type!=='literal').map(part=>[part.type,part.value]));
  return {date:`${p.year}-${p.month}-${p.day}`,hour:Number(p.hour)};
}
function slotInstant(date,hour){
  const utc=Date.parse(`${date}T${String(hour).padStart(2,'0')}:00:00Z`);
  return [4,5].map(offset=>utc+offset*HOUR).find(at=>easternParts(at).hour===hour)??utc+5*HOUR;
}
export function gridDays(at){
  const days=[];
  for(let back=0;days.length<GRID_DAYS&&back<30;back++){
    const {date}=easternParts(at-back*DAY);
    if(![0,6].includes(new Date(date+'T12:00:00Z').getUTCDay())&&!days.includes(date))days.push(date);
  }
  return days;
}
const cell=(level,note)=>({level,note});
const plural=(n,word)=>`${n} ${word}${n===1?'':'s'}`;
const reasonText=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{0,48}$/.test(value)?value.toLowerCase().replaceAll('_',' '):'no reason recorded';

// One receipt's verdict, before the slot's other receipts are considered.
export function runVerdict(run,at){
  const manual=String(run.run_key).startsWith('manual-');
  if(run.status==='COMPLETED'&&run.outcome==='market_closed')return cell('none','Market closed.');
  if(run.status==='COMPLETED'&&['report_created','no_material_change'].includes(run.outcome)){
    const sources=Number(run.sources??0),unavailable=Number(run.unavailable??0),issues=[];
    const hour=easternParts(run.slot_at??run.started_at).hour;
    if(sources<MIN_SOURCES)issues.push(`fewer than ${MIN_SOURCES} sources`);
    if(unavailable>0)issues.push(plural(unavailable,'unavailable source'));
    if(!manual&&run.slot_at!=null&&run.finished_at>run.slot_at+(hour===9?25:15)*MINUTE)issues.push('finished late');
    if(manual||run.attempt_count>1)issues.push(manual?'recovered by a manual re-run':'recovered by a retry');
    const what=run.outcome==='report_created'?'Report saved':'No material change';
    return cell(issues.length?'warn':'ok',`${what} · ${plural(sources,'source')}${issues.length?' · '+issues.join(', '):''}.`);
  }
  if(run.status==='STARTED'&&run.lease_expires_at>at)return cell('none','Running now.');
  if(run.status==='FAILED')return cell('bad',`Run failed: ${reasonText(run.failure_reason)}.`);
  return cell('bad','Started, but no completion was recorded.');
}

export function runCells({date,runs,at,session,monitoringStart}){
  return SLOT_HOURS.map(hour=>{
    const start=slotInstant(date,hour);
    const found=runs.filter(run=>{const slot=easternParts(run.slot);return slot.date===date&&slot.hour===hour;});
    if(found.length){
      const verdicts=found.map(run=>runVerdict(run,at));
      const good=verdicts.filter(v=>v.level==='ok'||v.level==='warn');
      // A later success for the same slot recovers a failure, never hides it.
      if(good.length&&verdicts.some(v=>v.level==='bad'))return cell('warn',`Recovered after a failure. ${good[0].note}`);
      return good.find(v=>v.level==='ok')??good[0]??verdicts.find(v=>v.level==='bad')??verdicts[0];
    }
    if(session===null)return cell('none','Market closed.');
    if(session?.close&&hour>=Number(session.close.slice(0,2)))return cell('none','Market closed early.');
    if(at<start+(hour===9?25:15)*MINUTE)return cell('none','Not due yet.');
    if(monitoringStart!=null&&start<monitoringStart)return cell('none','Before monitoring began.');
    // With no calendar record there is no telling a holiday from an outage,
    // unless another slot that day did reach the server.
    if(session===undefined&&!runs.some(run=>easternParts(run.slot).date===date))return cell('none','No calendar or run record for this day.');
    return cell('bad','Never reached the server.');
  });
}

const SERVICES=Object.freeze([
  ['research','Research runs',[]],['orders','Buys and orders',['order','reconciliation']],['stops','Stops and protection',['protection']],
  ['pairs','Pairs',['pair_bars']],['cron','Scheduler',['cron']],['broker','Broker',['broker']],['market','Market data',['quotes','calendar']],
  ['push','Notifications',['push']],['backup','Backup monitor',['backup']],['requests','App and connector',['requests']],
]);
const COMPONENT_NAMES={order:'Order status',reconciliation:'Order reconciliation',protection:'Protective stops',pair_bars:'Pair price history',cron:'Scheduled checks',broker:'Broker',quotes:'Market quotes',calendar:'Trading calendar',push:'Notifications',backup:'Backup monitor',requests:'Service request'};
const pairSubject=subject=>/pair/i.test(subject??'');
const serviceOf=row=>row.component==='requests'&&pairSubject(row.subject)?'pairs':row.component==='research'?null
  :SERVICES.find(([,,components])=>components.includes(row.component))?.[0]??'other';
// Short self-recovered faults and unverifiable leftovers are minor. Anything
// still open, or open for half an hour, was an outage.
export function incidentLevel(row){
  if(row.code==='UNVERIFIED'||row.code==='CONNECTOR_INPUT_REJECTED')return 'warn';
  return row.resolved_at==null||row.resolved_at-row.first_seen>=30*MINUTE?'bad':'warn';
}
function incidentCell(row){
  const name=COMPONENT_NAMES[row.component]??'Unrecognised check';
  return cell(incidentLevel(row),`${name}: ${reasonText(row.code)}${row.resolved_at==null?', still open':', recovered'}.`);
}
// A refusal before dispatch is the desk working; a failure after it, or an
// unknown outcome, is not.
export function intentCell(intent){
  if(intent.state==='UNKNOWN')return cell('bad','An order outcome is unknown.');
  if(intent.state==='REJECTED')return intent.dispatch_started_at
    ?cell('bad',`Order failed at the broker: ${reasonText(intent.reason)}.`)
    :cell('warn',`Order blocked: ${reasonText(intent.reason)}.`);
  return cell('ok','');
}
function summarize(cells,fallback){
  const level=worst(cells);
  if(level==='none')return fallback;
  const notes=[...new Set(cells.filter(c=>c.level===level&&c.note).map(c=>c.note))];
  return cell(level,notes.slice(0,3).join(' ')+(notes.length>3?` And ${notes.length-3} more.`:''));
}

export function buildGrid({at,runs=[],incidents:recorded=[],components=[],intents=[],stops=[],sessions=new Map(),monitoringStart=null}){
  // A resolved row reading OK is that restamped heartbeat, not an episode.
  const incidents=recorded.filter(row=>!(row.code==='OK'&&row.resolved_at!=null));
  const days=gridDays(at),seen=new Set([...components,...recorded.map(row=>row.component)]);
  const normal=runs.map(run=>({...run,slot:run.slot_at??Date.parse(String(run.run_key).replace(/^(?:research|manual)-(\d{4})(\d{2})(\d{2})T(\d{2}).*$/,'$1-$2-$3T$4:00:00Z'))})).filter(run=>Number.isFinite(run.slot));
  const research=days.map(date=>({date,cells:runCells({date,runs:normal,at,session:sessions.get(date),monitoringStart})}));
  const rows=[...SERVICES.map(([key,label])=>[key,label])];
  if(incidents.some(row=>serviceOf(row)==='other'))rows.push(['other','Other checks']);
  const services=rows.map(([key,label])=>({key,label,cells:days.map((date,index)=>{
    if(key==='research'){
      const slots=research[index].cells,bad=slots.filter(c=>c.level==='bad').length,warn=slots.filter(c=>c.level==='warn').length,ok=slots.filter(c=>c.level==='ok').length;
      const level=worst(slots);
      return cell(level,level==='none'?'No run due or recorded.':`${ok} full, ${warn} with minor issues, ${bad} missed or failed.`);
    }
    if(sessions.get(date)===null)return cell('none','Market closed.');
    const issues=incidents.filter(row=>serviceOf(row)===key&&easternParts(row.first_seen).date<=date
      &&easternParts(row.resolved_at??at).date>=date).map(incidentCell);
    const covered=date>=INCIDENT_HISTORY_FLOOR&&monitoringStart!=null&&date>=easternParts(monitoringStart).date;
    if(key==='orders'){
      const own=intents.filter(i=>easternParts(Date.parse(i.created_at)).date===date),found=own.map(intentCell);
      return summarize([...issues,...found.map(c=>c.level==='ok'?cell('ok',`${plural(own.length,'proposal')} created, none failed.`):c)],cell('none','No proposals this day.'));
    }
    if(key==='stops')issues.push(...stops.filter(s=>easternParts(Date.parse(s.updated_at)).date===date)
      .map(s=>cell('bad',`Protective stop ${s.state==='UNKNOWN'?'outcome unknown':'rejected'}: ${reasonText(s.reason)}.`)));
    if(issues.length)return summarize(issues);
    const configured=SERVICES.find(([name])=>name===key)?.[2].some(component=>seen.has(component))||(key==='pairs'&&seen.has('pair_bars'));
    if(!configured)return cell('none','No check recorded for this service.');
    if(key==='stops'&&date<PROTECTION_HISTORY_FLOOR)return cell('none','Stop monitor history for this day was not kept.');
    return covered?cell('ok','No incident recorded.'):cell('none','Incident history is no longer kept for this day.');
  })}));
  return {generatedAt:new Date(at).toISOString(),days,slots:[...SLOT_HOURS],runs:research,services};
}

export async function readStatusGrid(db,{at,accountId=''}){
  const days=gridDays(at),from=days.at(-1),fromAt=slotInstant(from,0),fromIso=new Date(fromAt).toISOString();
  const [runs,incidents,components,intents,stops,calendar,monitoring]=await db.batch([
    // research_runs_owner_started index.
    db.prepare("SELECT run_key,status,outcome,failure_reason,slot_at,started_at,finished_at,lease_expires_at,attempt_count,json_array_length(coverage,'$.sources') AS sources,json_extract(coverage,'$.unavailableSources') AS unavailable FROM research_runs WHERE owner='owner' AND started_at>=? ORDER BY started_at DESC LIMIT 150").bind(fromAt),
    // At most 255 rows by the table's own cap.
    db.prepare('SELECT component,subject,code,first_seen,resolved_at FROM health_incidents WHERE resolved_at IS NULL OR resolved_at>=? LIMIT 256').bind(at-INCIDENT_DAYS*DAY),
    // Covered by the primary key; bounded by two-day observation retention.
    db.prepare('SELECT DISTINCT component FROM health_observations LIMIT 32'),
    // trade_intents_owner_scope index.
    db.prepare("SELECT state,reason,created_at,dispatch_started_at FROM trade_intents WHERE owner='owner' AND account_id=? AND mode='live' AND created_at>=? LIMIT 300").bind(accountId,fromIso),
    // trade_protection_scope index.
    db.prepare("SELECT state,reason,updated_at FROM trade_protective_orders WHERE account_id=? AND state IN('REJECTED','UNKNOWN') AND last_checked_at>=? LIMIT 100").bind(accountId,fromIso),
    db.prepare('SELECT trading_date,session FROM health_calendar WHERE trading_date>=? LIMIT 40').bind(from),
    db.prepare('SELECT started_at FROM health_monitoring WHERE singleton=1'),
  ]);
  return buildGrid({at,runs:runs.results,incidents:incidents.results,components:components.results.map(r=>r.component),
    intents:intents.results,stops:stops.results,monitoringStart:monitoring.results[0]?.started_at??null,
    sessions:new Map(calendar.results.map(row=>[row.trading_date,JSON.parse(row.session)]))});
}
