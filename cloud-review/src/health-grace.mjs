// A health problem is pushed only once it has lasted this long. Research runs
// start around the hour and usually save 8-12 minutes later, so alerting on the
// first observation fired just before most reports arrived.
export const HEALTH_ALERT_GRACE_MINUTES=25;
export const HEALTH_ALERT_GRACE_MS=HEALTH_ALERT_GRACE_MINUTES*60000;
const slotSubject=/^research-(\d{4})(\d{2})(\d{2})T(\d{2})(?:\.start)?$/;
// A research slot is judged from the slot itself, or from the start of a run
// that is still working. Everything else is judged from when it first failed.
export function alertDueAt({component,subject,firstSeen},run,graceMs=HEALTH_ALERT_GRACE_MS){
  const slot=component==='research'?slotSubject.exec(subject??''):null;
  if(!slot)return firstSeen+graceMs;
  const at=Date.UTC(Number(slot[1]),Number(slot[2])-1,Number(slot[3]),Number(slot[4]));
  return Math.max(at,run?.status==='STARTED'?run.started_at:at)+graceMs;
}
