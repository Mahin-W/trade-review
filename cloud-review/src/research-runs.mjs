import {ReviewError} from './errors.mjs';
import {researchRunKey,getResearchStatus,RESEARCH_LIMITS} from './research-store.mjs';
import {assertPortfolioReviewSource} from './portfolio-review.mjs';
const DAY=86400000,MINUTE=60000,LEASE=30*MINUTE;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail=(status,message)=>{throw new ReviewError(status,message);};
const iso=value=>value==null?null:new Date(value).toISOString();
const stamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===(value.includes('.')?value:value.replace('Z','.000Z'));
function clock(now){const at=now();if(!Number.isSafeInteger(at)||at<0||at>Date.parse('9998-12-31T00:00:00Z'))fail(503,'Research run clock is unavailable.');return at;}
function shape(value,keys,optional=[]){if(!value||Object.getPrototypeOf(value)!==Object.prototype||keys.some(k=>!Object.hasOwn(value,k))||Object.keys(value).some(k=>![...keys,...optional].includes(k)))fail(400,'Invalid research run fields.');}
const eastern=at=>Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
const dateOf=at=>{const p=eastern(at);return `${p.year}-${p.month}-${p.day}`;};
export function scheduledResearchSlot(at,scheduledHour){
 if(!Number.isInteger(scheduledHour)||scheduledHour<9||scheduledHour>15)fail(400,'Choose a scheduled Eastern hour from 9 through 15.');
 const date=dateOf(at),target=Date.parse(`${date}T${String(scheduledHour).padStart(2,'0')}:00:00Z`);let slot=target+5*3600000;
 for(let i=0;i<2;i++){const p=eastern(slot);slot+=target-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);}
 return {runKey:researchRunKey(slot),scheduledHour,slotAt:iso(slot)};
}
export function manualResearchRunKey(at){return `manual-${new Date(at).toISOString().replaceAll('-','').slice(0,11)}-${crypto.randomUUID()}`;}
export function validResearchRunKey(key){return typeof key==='string'&&(/^(?:research)-\d{8}T\d{2}$/.test(key)||/^manual-\d{8}T\d{2}-[a-f0-9-]{36}$/i.test(key));}
// The 9 AM run is a pre-open briefing and proposes nothing. Hourly runs carry
// five proposals and three market reads rather than three and two, so a single
// slot can act on more than one name; the money is still bounded by the daily
// turnover allowance and every card still needs its own approval.
// Measured on 2026-12-15 across nine runs: the hourly budget bound on SEARCHES,
// not opens. Five of nine spent all 5 searches and opened only 3-4 of 6, so the
// brief was thin on evidence it still had budget to read. The morning run bound
// elsewhere -- 3 of 6 searches but 5 of 5 sources -- so only its source cap moves.
// Raising these without raising the prompts would flag every run overBudget, and
// raising the prompts without these would do the same; they move together.
// Source caps leave room to replace pages that fail to load and still reach
// RESEARCH_LIMITS.minSources: on the 14 days to 2026-12-23, 36 of 66 runs ended
// below four loaded sources.
function limits(row){const {runSources:sources,runSourceOpens:sourceOpens}=RESEARCH_LIMITS;return row.kind==='scheduled'&&row.scheduled_hour===9?{webSearches:6,sourceOpens,market:3,context:2,proposal:0,reportWords:400,sources}:row.kind==='scheduled'?{webSearches:8,sourceOpens,market:3,context:3,proposal:5,reportWords:400,sources}:{webSearches:6,sourceOpens,market:3,context:3,proposal:5,reportWords:400,sources};}
function progress(row){
 const cap=limits(row),used={market:row.used_market,context:row.used_context,proposal:row.used_proposal};
 return {budget:{used,remaining:Object.fromEntries(Object.entries(used).map(([operation,count])=>[operation,Math.max(0,cap[operation]-count)]))},publicResearchSaved:Boolean(row.public_report_id&&row.coverage),privateStarted:row.private_started===1};
}
function read(db,key){if(!validResearchRunKey(key))return null;return db.prepare("SELECT * FROM research_runs WHERE owner='owner' AND run_key=?").bind(key).first();}
function leased(row,input,at){
 if(!input||!validResearchRunKey(input.runKey)||typeof input.runToken!=='string'||!uuid.test(input.runToken))fail(400,'Start a research run and supply its runKey and runToken.');
 if(!row||row.lease_token!==input.runToken||row.status!=='STARTED'||!Number.isSafeInteger(row.lease_expires_at)||row.lease_expires_at<=at||row.started_at>at)fail(409,'The research lease is missing, expired or already completed. Stop this attempt; do not bypass its budget.');
 return row;
}
function present(row){return row?{runKey:row.run_key,status:row.status,outcome:row.outcome,reportId:row.report_id,startedAt:iso(row.started_at),finishedAt:iso(row.finished_at),failureReason:row.failure_reason??null,coverage:row.coverage?publicCoverage(JSON.parse(row.coverage)):null}:null;}
function attemptReceipt(row){return {...present(row),attemptKey:row.attempt_key};}
function publicCoverage(c){return {windowStart:c.windowStart,windowEnd:c.windowEnd,sourceCount:c.sources.length,searches:c.searches,sourceOpens:c.sourceOpens,unavailableSources:c.unavailableSources,overBudget:c.overBudget??null,sourceVerification:'model_reported_unverified'};}
function coverage(value,row,at){
 if(!value)fail(409,'Record current research coverage before completing this run.');
 shape(value,['windowStart','windowEnd','searches','sourceOpens','sources','unavailableSources']);const cap=limits(row);
 const span=row.kind==='scheduled'&&row.scheduled_hour===9?3*DAY:row.kind==='scheduled'?3600000:DAY;
 if(!stamp(value.windowStart)||!stamp(value.windowEnd)||Date.parse(value.windowStart)>Date.parse(value.windowEnd)||Date.parse(value.windowStart)<row.slot_at-span||Date.parse(value.windowStart)>row.slot_at||Date.parse(value.windowEnd)<row.started_at-2000||Date.parse(value.windowEnd)>at+2000)fail(409,'Research coverage must use the intended window and current observations.');
 // searches and sourceOpens count a BUILT-IN tool this server cannot gate: the
 // model spends them and then declares the total. Refusing the report over that
 // number prevents nothing -- the searches are already gone -- and throws away
 // the research they bought. The 13:00 slot on 2026-12-01 died exactly that
 // way: 6 searches against a budget of 5, declared honestly, and the whole run
 // failed TOOL_LIMIT with no report, no holdings review and no cards. Worse, a
 // smaller number would have been accepted, so the rule paid better for
 // under-reporting than for the truth, in a system whose entire premise is
 // honest evidence. The budget stays an instruction in the prompts; here an
 // overrun is RECORDED, never punished. The admitted tool counts
 // (market/context/proposal) are gated before the spend and stay hard.
 for(const key of ['searches','sourceOpens','unavailableSources'])if(!Number.isInteger(value[key])||value[key]<0||value[key]>RESEARCH_LIMITS.coverageCount)fail(400,'Declared research coverage must be whole, non-negative and plausible counts.');
 const overBudget=Object.fromEntries([['searches',cap.webSearches],['sourceOpens',cap.sourceOpens],['sources',cap.sources]]
  .filter(([key,max])=>(key==='sources'?value.sources?.length??0:value[key])>max)
  .map(([key,max])=>[key,(key==='sources'?value.sources.length:value[key])-max]));
 // The per-run source budget is the same kind of instruction as the search
 // count, so listing one source too many records an overrun rather than binning
 // the hour. RESEARCH_LIMITS.sources is the real bound: it is what storage and
 // the browser's own report check already accept. The consistency rule stays
 // hard -- you cannot have accessed more sources than you opened.
 if(!Array.isArray(value.sources)||value.sources.length<1||value.sources.length>RESEARCH_LIMITS.sources||value.sourceOpens<value.sources.length+value.unavailableSources||value.searches<1)fail(409,'Record actual source observations before claiming research completion.');
 const seen=new Set();for(const source of value.sources){shape(source,['url','accessedAt']);let u;try{u=new URL(source.url);}catch{fail(400,'Invalid coverage source.');}
  if(u.protocol!=='https:'||u.username||u.password||u.port||!u.hostname.includes('.')||seen.has(source.url)||source.url.length>2048||!stamp(source.accessedAt)||Date.parse(source.accessedAt)<row.started_at-2000||Date.parse(source.accessedAt)>at+2000)fail(409,'Coverage source access times must belong to this run.');seen.add(source.url);}
 return {...structuredClone(value),...(Object.keys(overBudget).length?{overBudget}:{})};
}
async function officialCalendar(date,calendarForDate,at){
 if(typeof calendarForDate!=='function')fail(503,'The official research calendar is unavailable.');let rows;try{rows=await calendarForDate(date);}catch{fail(503,'The official research calendar is unavailable.');}
 if(!Array.isArray(rows)||rows.length>1)fail(503,'The official research calendar is unavailable.');
 const session=rows[0],time=v=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v??'');
 if(session&&(session.date!==date||!time(session.open)||!time(session.close)||session.open>=session.close))fail(503,'The official research calendar is unavailable.');
 return {date,isTradingDay:Boolean(session),open:session?.open??null,close:session?.close??null,checkedAt:iso(at),provider:'Alpaca calendar'};
}
function closedForRun(row){const c=JSON.parse(row.calendar_evidence),p=eastern(row.slot_at),time=`${p.hour}:${p.minute}`;
 if(!c.isTradingDay)return true;if(row.kind==='scheduled'&&row.scheduled_hour===9)return false;return time<c.open||time>=c.close;
}

export function createResearchRunGuard(db,{now=Date.now,portfolioEnv}={}){
 return async(input,{operation}={})=>{
  const fields={market:'used_market',context:'used_context',proposal:'used_proposal'},column=fields[operation];if(!column)fail(400,'Invalid research operation.');
  const at=clock(now),row=leased(await read(db,input?.runKey),input,at),cap=limits(row);
  if(operation==='market'&&(row.private_started||(row.kind==='scheduled'&&input.includeBars===true)||!Array.isArray(input.symbols)||input.symbols.length>3))fail(409,'Use compact public market data for at most three symbols before private drafting.');
  if(['context','proposal'].includes(operation)){
   if((operation==='proposal'||row.kind==='scheduled')&&(!row.public_report_id||!row.coverage))fail(409,'Save the current public research report and coverage before private account work.');
   if(operation==='proposal'){
    const report=await db.prepare('SELECT payload FROM research_reports WHERE id=?').bind(row.public_report_id).first();
    const urls=new Set(JSON.parse(report?.payload??'{}').sources?.map(s=>s.url)??[]);
    if(!input.payload?.sources?.length)fail(409,'Draft sources must come from the saved public research stage or an eligible private portfolio snapshot.');
    for(const source of input.payload.sources){
     const privateSource=portfolioEnv&&typeof source.url==='string'&&source.url.startsWith(`${portfolioEnv.APP_ORIGIN}/api/trading/portfolio-reviews/`);
     if(urls.has(source.url)&&!privateSource)continue;
     if(!portfolioEnv)fail(409,'Draft sources must come from the saved public research stage.');
     // A protect card is a decision about a position already held, exactly the
     // category private holdings evidence exists for, so it may cite the same
     // snapshot a sell may. The snapshot must still actually hold the symbol.
     await assertPortfolioReviewSource(portfolioEnv,{runKey:input.runKey,runToken:input.runToken,url:source.url,
      symbol:input.payload.order?.symbol??input.payload.protect?.symbol,
      side:input.payload.protect?'protect':input.payload.order?.side},{now});
    }
   }
  }
  // Failures remain charged. Hourly work has exactly one extra context
  // admission for a compact selected-symbol refresh, shared by both attempts.
  const reserved=operation==='context'&&row.kind==='scheduled'&&row.scheduled_hour!==9,
   compact=Array.isArray(input.symbols)&&input.symbols.length>=1&&input.symbols.length<=3,
   operationLimit=reserved&&!compact?cap.context-1:cap[operation];
  if(reserved&&!compact&&row.used_context===cap.context-1)fail(409,'The final hourly context call is reserved for a refresh of one to three selected symbols.');
  const changed=await db.prepare(`UPDATE research_runs SET ${column}=${column}+1${operation==='context'?',private_started=1':''} WHERE owner='owner' AND run_key=? AND lease_token=? AND status='STARTED' AND lease_expires_at>? AND ${column}<?${operation==='market'?' AND private_started=0':''} RETURNING run_key`).bind(input.runKey,input.runToken,at,operationLimit).first();
  if(!changed)fail(429,'The per-run tool budget is exhausted. Complete this attempt as failed with TOOL_LIMIT; do not omit its lease.');
  return {runKey:input.runKey,kind:row.kind,limits:cap,publicResearchSaved:Boolean(row.public_report_id&&row.coverage)};
 };
}

export function createResearchRuns(db,{now=Date.now,calendarForDate,portfolioEnv}={}){
 async function start(input){
  shape(input,['runKey','attemptKey'],['scheduledHour']);if(!validResearchRunKey(input.runKey)||typeof input.attemptKey!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(input.attemptKey))fail(400,'Use the policy run key and a unique stable attemptKey.');
  const at=clock(now),old=await read(db,input.runKey),prior=await db.prepare('SELECT * FROM research_run_attempts WHERE run_key=? AND attempt_key=?').bind(input.runKey,input.attemptKey).first();
  if(prior){
   if(prior.status==='STARTED'&&prior.expires_at<=at){await db.batch([
    db.prepare("UPDATE research_run_attempts SET status='FAILED',outcome='failed',failure_reason='TIMEOUT',finished_at=? WHERE run_key=? AND run_token=? AND status='STARTED'").bind(at,input.runKey,prior.run_token),
    db.prepare("UPDATE research_runs SET status='FAILED',outcome='failed',failure_reason='TIMEOUT',finished_at=? WHERE run_key=? AND lease_token=? AND status='STARTED'").bind(at,input.runKey,prior.run_token)]);
    return startReceipt(await read(db,input.runKey),await db.prepare('SELECT * FROM research_run_attempts WHERE run_key=? AND attempt_key=?').bind(input.runKey,input.attemptKey).first());
   }return startReceipt(old,prior);
  }
  if(old?.status==='COMPLETED')return {...present(old),alreadyComplete:true,runToken:null,limits:limits(old),...progress(old)};
  const kind=input.runKey.startsWith('manual-')?'manual':'scheduled';let slot=at;
  if(kind==='scheduled'){
   const expected=scheduledResearchSlot(at,input.scheduledHour);slot=Date.parse(expected.slotAt);
   if(input.runKey!==expected.runKey||at<slot||at>slot+75*MINUTE)fail(409,'This scheduled slot is not currently eligible. Do not relabel delayed work as another hour.');
  }else{
   if(input.scheduledHour!==undefined)fail(400,'Manual run keys cannot claim scheduled slots.');
   const hour=input.runKey.slice(7,18);if(![researchRunKey(at).slice(9),researchRunKey(Math.max(0,at-3600000)).slice(9)].includes(hour))fail(409,'Get a fresh manual policy run key.');
  }
  if(old?.lease_expires_at>at&&old.status==='STARTED')fail(409,'Another attempt already owns this slot. Stop duplicate work.');
  if((old?.attempt_count??0)>=2)fail(429,'This slot has exhausted its two attempts.');
  const hourStart=Math.floor(at/3600000)*3600000;
  if(kind==='manual'&&!old&&(await db.prepare("SELECT COUNT(*) AS n FROM research_runs WHERE kind='manual' AND started_at>=? AND started_at<?").bind(hourStart,hourStart+3600000).first()).n>=2)fail(429,'Manual research is limited to two new runs per UTC hour. Reuse an existing attempt receipt; do not mint another run key.');
  const cal=await officialCalendar(dateOf(slot),calendarForDate,at),token=crypto.randomUUID(),end=Math.min(at+LEASE,kind==='scheduled'?slot+90*MINUTE:at+LEASE);
  await db.prepare("DELETE FROM research_run_attempts WHERE started_at<?").bind(at-30*DAY).run();
  await db.prepare("DELETE FROM research_runs WHERE started_at<? AND (lease_expires_at IS NULL OR lease_expires_at<=?)").bind(at-30*DAY,at).run();
  await db.batch([
   db.prepare("INSERT INTO research_runs(owner,run_key,status,started_at,kind,scheduled_hour,slot_at,portfolio_required) SELECT 'owner',?,'STARTED',?,?,?,?,? WHERE (SELECT COUNT(*) FROM research_runs)<2048 AND (?!='manual' OR (SELECT COUNT(*) FROM research_runs WHERE kind='manual' AND started_at>=? AND started_at<?)<2) ON CONFLICT(owner,run_key) DO NOTHING").bind(input.runKey,at,kind,input.scheduledHour??null,slot,kind==='scheduled'&&input.scheduledHour>=9?1:0,kind,hourStart,hourStart+3600000),
   db.prepare("UPDATE research_run_attempts SET status='FAILED',outcome='failed',finished_at=?,failure_reason='TIMEOUT' WHERE run_key=? AND status='STARTED' AND expires_at<=?").bind(at,input.runKey,at),
   db.prepare("UPDATE research_runs SET status='STARTED',outcome=NULL,report_id=NULL,finished_at=NULL,failure_reason=NULL,lease_token=?,lease_expires_at=?,attempt_count=attempt_count+1,calendar_evidence=? WHERE run_key=? AND status!='COMPLETED' AND attempt_count<2 AND (lease_expires_at IS NULL OR lease_expires_at<=? OR status='FAILED')").bind(token,end,JSON.stringify(cal),input.runKey,at),
   db.prepare("INSERT INTO research_run_attempts(run_key,attempt_key,run_token,started_at,expires_at,status) SELECT run_key,?,?,?,?,'STARTED' FROM research_runs WHERE run_key=? AND lease_token=?").bind(input.attemptKey,token,at,end,input.runKey,token)
  ]);
  const attempt=await db.prepare('SELECT * FROM research_run_attempts WHERE run_key=? AND attempt_key=?').bind(input.runKey,input.attemptKey).first();
  if(!attempt)fail(kind==='manual'&&!await read(db,input.runKey)?429:409,'The slot is already claimed or its admission budget is exhausted. Stop duplicate work.');return startReceipt(await read(db,input.runKey),attempt);
 }
 function startReceipt(row,attempt){return {runKey:row.run_key,runToken:attempt.status==='STARTED'?attempt.run_token:null,status:attempt.status,outcome:attempt.outcome,attemptKey:attempt.attempt_key,alreadyComplete:attempt.status!=='STARTED',startedAt:iso(attempt.started_at),expiresAt:iso(attempt.expires_at),slotAt:iso(row.slot_at),scheduledHour:row.scheduled_hour,calendar:JSON.parse(row.calendar_evidence),limits:limits(row),...progress(row),portfolioDataRequired:row.portfolio_required===1,sourceVerification:'model_reported_unverified',coverageWindowStart:iso(row.slot_at-(row.kind==='scheduled'&&row.scheduled_hour===9?3*DAY:row.kind==='scheduled'?3600000:DAY))};}
 async function prepareReport(input){
  const at=clock(now),row=leased(await read(db,input.runKey),input,at);if(row.private_started)fail(409,'The public research stage closed before private account access.');
  const c=coverage(input.coverage,row,at),cap=limits(row);
  // A report may disclose peripheral source gaps while retaining supported
  // claims. No-change completion below still requires zero unavailable sources.
  if(!stamp(input.asOf)||Date.parse(input.asOf)<row.started_at-2000||Date.parse(input.asOf)>at+2000||input.report.trim().split(/\s+/).length>cap.reportWords||input.sources.length>cap.sources||input.sources.some(s=>!c.sources.some(observed=>observed.url===s.url)))fail(409,'The public report exceeds its budget or lacks current declared coverage.');
  return c;
 }
 async function recordReport(input,report){
  const row=await read(db,input.runKey);if(row?.public_report_id===report.id)return;
  const c=await prepareReport(input),at=clock(now);
  const saved=await db.prepare("UPDATE research_runs SET public_report_id=?,coverage=? WHERE run_key=? AND lease_token=? AND status='STARTED' AND lease_expires_at>? AND private_started=0 RETURNING run_key").bind(report.id,JSON.stringify(c),input.runKey,input.runToken,at).first();
  if(!saved)fail(409,'The research lease expired before its report was attached. Recover its saved receipt; do not create another report.');
 }
 async function recordMarket(input,output){
  const at=clock(now);leased(await read(db,input.runKey),input,at);
  const complete=row=>row?.quote?.isFresh===true&&row?.history?.status==='complete';
  const evidence={retrievedAt:output.retrievedAt,symbols:output.symbols.map(r=>r.symbol),complete:output.calendar.status==='available'&&output.symbols.every(complete)&&output.benchmark?.symbol==='SPY'&&complete(output.benchmark),provider:'Alpaca IEX',coverage:'single exchange'};
  const saved=await db.prepare("UPDATE research_runs SET market_evidence=? WHERE run_key=? AND lease_token=? AND status='STARTED' AND lease_expires_at>? RETURNING run_key").bind(JSON.stringify(evidence),input.runKey,input.runToken,at).first();
  if(!saved)fail(409,'The research lease expired before market evidence was recorded.');
 }
 async function complete(input){
  shape(input,['runKey','runToken','outcome'],['reportId','coverage','failureReason']);const at=clock(now);
  if(!['report_created','no_material_change','market_closed','failed'].includes(input.outcome)||(input.outcome==='report_created')!==Object.hasOwn(input,'reportId'))fail(400,'Invalid research completion.');
  const attempt=await db.prepare('SELECT * FROM research_run_attempts WHERE run_key=? AND run_token=?').bind(input.runKey,input.runToken).first(),row=await read(db,input.runKey);
  if(attempt&&attempt.status!=='STARTED'){
   if(attempt.outcome!==input.outcome||(input.reportId??null)!==(attempt.report_id??null)||(input.failureReason??null)!==(attempt.failure_reason??null))fail(409,'This attempt has a different immutable terminal receipt.');
   return attemptReceipt(attempt);
  }
  leased(row,input,at);if(!attempt)fail(409,'No matching research attempt exists.');let c=row.coverage?JSON.parse(row.coverage):null;
  if(input.outcome==='market_closed'&&!closedForRun(row))fail(409,'The official calendar requires research for this slot; premarket is not a holiday.');
  if(input.outcome==='report_created'){
   const receipt=await getResearchStatus(db,'owner',input.runKey,at);if(!receipt||receipt.id!==input.reportId||row.public_report_id!==input.reportId||!c)fail(409,'No matching report and coverage were saved for this lease.');
   if(row.portfolio_required===1){
    const account=portfolioEnv?.ALPACA_EXPECTED_ACCOUNT_ID;
    if(typeof account!=='string'||!account||account.length>128)fail(503,'The private portfolio completion account binding is unavailable.');
    if(!await db.prepare("SELECT id FROM portfolio_reviews WHERE owner='owner' AND account_id=? AND mode='live' AND run_key=? AND created_at<=? AND valid_until>? LIMIT 1").bind(account,input.runKey,at,at).first())fail(409,'This scheduled run requires its dated private portfolio data before report completion; complete failed if the review data are unavailable.');
   }
  }
  if(input.outcome==='no_material_change'){
   if(row.portfolio_required===1)fail(409,'This scheduled slot requires a public report and private portfolio data even when no trade card is supported.');
   if(await getResearchStatus(db,'owner',input.runKey,at))fail(409,'A saved report must complete report_created, not no_material_change.');
   if(row.kind==='scheduled'&&row.scheduled_hour===9)fail(409,'A trading-day morning slot requires its premarket report.');
   c=coverage(input.coverage,row,at);const market=row.market_evidence?JSON.parse(row.market_evidence):null;
   if(row.private_started||c.unavailableSources!==0||!market?.complete||!stamp(market.retrievedAt)||Date.parse(market.retrievedAt)<row.started_at||at-Date.parse(market.retrievedAt)>LEASE)fail(409,'No-change requires current server-observed market data and declared source coverage; otherwise complete failed.');
  }
  const reasons=['USAGE_LIMIT','TOOL_LIMIT','SOURCE_UNAVAILABLE','DATA_UNAVAILABLE','TIMEOUT','CANCELED','OTHER'];
  if(input.outcome==='failed'&&!reasons.includes(input.failureReason))fail(400,'Choose a bounded failureReason for an incomplete run.');
  const status=input.outcome==='failed'?'FAILED':'COMPLETED';
  await db.batch([
   db.prepare("UPDATE research_run_attempts SET status=?,outcome=?,finished_at=?,failure_reason=?,report_id=?,coverage=? WHERE run_key=? AND run_token=? AND status='STARTED' AND expires_at>? AND (?!='no_material_change' OR NOT EXISTS (SELECT 1 FROM research_reports WHERE owner='owner' AND run_key=research_run_attempts.run_key))").bind(status,input.outcome,at,input.failureReason??null,input.reportId??null,c?JSON.stringify(c):null,input.runKey,input.runToken,at,input.outcome),
   db.prepare("UPDATE research_runs SET status=?,outcome=?,report_id=?,finished_at=?,coverage=?,failure_reason=? WHERE run_key=? AND lease_token=? AND status='STARTED' AND lease_expires_at>? AND (?!='no_material_change' OR NOT EXISTS (SELECT 1 FROM research_reports WHERE owner='owner' AND run_key=research_runs.run_key))").bind(status,input.outcome,input.reportId??null,at,c?JSON.stringify(c):null,input.failureReason??null,input.runKey,input.runToken,at,input.outcome)
  ]);
  const saved=await db.prepare('SELECT * FROM research_run_attempts WHERE run_key=? AND run_token=?').bind(input.runKey,input.runToken).first();
  if(saved.status!==status||saved.outcome!==input.outcome||(saved.report_id??null)!==(input.reportId??null)||(saved.failure_reason??null)!==(input.failureReason??null))fail(409,'This attempt has a different immutable terminal receipt.');
  return attemptReceipt(saved);
 }
 async function baseline(){const rows=await db.prepare("SELECT run_key,outcome,finished_at,coverage FROM research_runs WHERE owner='owner' AND kind='scheduled' AND status='COMPLETED' AND finished_at>=? ORDER BY finished_at DESC LIMIT 1").bind(clock(now)-4*DAY).all();const row=rows.results[0];return row?{runKey:row.run_key,outcome:row.outcome,finishedAt:iso(row.finished_at),coverage:row.coverage?publicCoverage(JSON.parse(row.coverage)):null}:null;}
 async function list(){const rows=await db.prepare("SELECT * FROM research_runs WHERE owner='owner' AND started_at>=? ORDER BY started_at DESC LIMIT 100").bind(clock(now)-30*DAY).all();return rows.results.map(present);}
 return {start,complete,list,prepareReport,recordReport,recordMarket,baseline};
}
