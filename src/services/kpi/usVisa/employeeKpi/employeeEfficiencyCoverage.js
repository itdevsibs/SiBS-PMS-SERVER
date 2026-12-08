// Runtime-only guard for the existing WFM efficiency formula. Observed data
// cannot prove a platform was not used; compatible results remain reference-only.
import {dateOnly} from './employeeTimesheetCalculationService.js';
const SOURCES=['FUSECOM','FUSENET','HERODASH'];
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const nonnegative=v=>finite(v)&&v>=0;
const observed=r=>r&&r.status!=='NO_ROWS';
// An unrelated field warning (e.g. shrinkage) does not invalidate complete
// efficiency inputs. Actual coverage conflicts or exclusions still fail.
const clean=r=>['OBSERVED','INCOMPLETE'].includes(r?.status)&&Array.isArray(r.issues)&&r.issues.length===0&&!(r.coverageResolution?.excludedGroups>0)&&!(r.coverageResolution?.excludedRows>0);
const completeFields=(r,keys)=>keys.every(k=>nonnegative(r?.fields?.[k]?.completeValue));
const dateSet=(rows,period)=>{
  if(!Array.isArray(rows)||!rows.length)return null;
  const days=new Set();
  for(const r of rows){
    if(dateOnly(r.from)!==r.from||dateOnly(r.to)!==r.to||r.from<period.from||r.to>period.last||r.from>r.to)return null;
    for(let t=Date.parse(r.from+'T00:00:00Z');t<=Date.parse(r.to+'T00:00:00Z');t+=86400000)days.add(new Date(t).toISOString().slice(0,10));
  }
  return days;
};
const sameDates=(a,b)=>a&&b&&a.size===b.size&&[...a].every(d=>b.has(d));
export function compatibleHeroDashActivityPerformance(activity,perf,period){
  return activity?.status==='OBSERVED'&&Array.isArray(activity.issues)&&activity.issues.length===0&&activity.dateBasis==='SOURCE_PRODUCTION_DATE'&&activity.excludedInvalidStateRows===0&&clean(perf)&&completeFields(perf,['total_handling_seconds'])&&sameDates(dateSet(activity.coverage,period),dateSet(perf.coverage,period));
}
export function evaluateEfficiencyCoverage({source,timesheet,period,metrics}){
  const reasons=new Set(), platforms=[], covered=new Set();
  if(!nonnegative(metrics.regularActualSeconds))reasons.add('REGULAR_ACTUAL_HOURS_UNAVAILABLE');
  if(!nonnegative(metrics.referenceOtSeconds))reasons.add('REFERENCE_OVERTIME_UNAVAILABLE');
  if(!nonnegative(metrics.actualHoursLessTrainingSeconds)||metrics.actualHoursLessTrainingSeconds<=0)reasons.add('PRODUCTIVE_HOURS_UNAVAILABLE_OR_ZERO');
  if(nonnegative(metrics.regularActualSeconds)&&nonnegative(metrics.referenceOtSeconds)&&nonnegative(metrics.actualHoursLessTrainingSeconds)&&Math.abs(metrics.regularActualSeconds+metrics.referenceOtSeconds-metrics.actualHoursLessTrainingSeconds)>1e-6)reasons.add('WORKFORCE_DURATION_INCONSISTENT');
  if(!nonnegative(metrics.handledEmails))reasons.add('HANDLED_EMAIL_EVIDENCE_UNAVAILABLE');
  const dates=timesheet?.days;
  const expected=[];
  if(!Array.isArray(dates)||dates.length!==Math.round((Date.parse(period.last)-Date.parse(period.from))/86400000)+1||new Set(dates.map(d=>d.workDate)).size!==dates.length||dates.some(d=>dateOnly(d.workDate)!==d.workDate||d.workDate<period.from||d.workDate>period.last||!nonnegative(d.regularSeconds)||!nonnegative(d.referenceOtSeconds)))reasons.add('WORKFORCE_DAILY_COVERAGE_UNVERIFIED');
  else {
    if((nonnegative(metrics.regularActualSeconds)&&Math.abs(dates.reduce((n,d)=>n+d.regularSeconds,0)-metrics.regularActualSeconds)>1e-6)||(nonnegative(metrics.referenceOtSeconds)&&Math.abs(dates.reduce((n,d)=>n+d.referenceOtSeconds,0)-metrics.referenceOtSeconds)>1e-6))reasons.add('WORKFORCE_DURATION_INCONSISTENT');
    for(const d of dates)if(d.regularSeconds>0||d.referenceOtSeconds>0)expected.push(d.workDate);
    if(!expected.length)reasons.add('NO_VERIFIED_WORKED_DAYS');
  }
  for(const p of SOURCES){
    const occ=source?.occupancy?.[p],chat=source?.chats?.[p],hero=p==='HERODASH',perf=source?.heroDashPerformance,activity=source?.heroDashActivity;
    if(!observed(occ)&&!observed(chat)&&!(hero&&(observed(perf)||observed(activity))))continue;
    platforms.push(p);
    const days=dateSet(occ?.coverage,period);
    const keys=hero?['ringing_seconds']:['talking_seconds','hold_seconds','after_call_seconds','wrapup_seconds','available_idle_seconds','ringing_seconds'];
    if(!clean(occ)||!completeFields(occ,keys)||!days)reasons.add(`${p}_PHONE_EVIDENCE_INCOMPLETE`);
    if(days)for(const d of days)covered.add(d);
    if(hero){
      const performanceDates=dateSet(perf?.coverage,period),activityDates=dateSet(activity?.coverage,period);
      if(!clean(perf)||!completeFields(perf,['total_handling_seconds'])||!sameDates(days,performanceDates))reasons.add('HERODASH_PERFORMANCE_COVERAGE_INCOMPATIBLE');
      // Require independent validated state coverage, not an inferred batch span.
      if(!compatibleHeroDashActivityPerformance(activity,perf,period)||!sameDates(days,activityDates)||!['available','onTask'].every(k=>nonnegative(activity?.[k]?.seconds)&&activity[k].rows>0&&Array.isArray(activity[k].qualityFlags)&&activity[k].qualityFlags.length===0))reasons.add('HERODASH_ACTIVITY_COVERAGE_UNVERIFIED');
    }
  }
  if(!platforms.length)reasons.add('NO_OBSERVED_PHONE_PLATFORM');
  const uncovered=expected.filter(d=>!covered.has(d));
  if(uncovered.length)reasons.add('WORKED_DAYS_MISSING_PHONE_COVERAGE');
  if(!['phoneOccupancyRatio','phoneSeconds','remainingShiftSeconds','expectedEmails','actualEmailOccupancyRatio'].every(k=>finite(metrics[k])))reasons.add('EFFICIENCY_DEPENDENCIES_UNAVAILABLE');
  if(metrics.expectedEmails===0)reasons.add('PARTIAL_ZERO_EMAIL_DENOMINATOR_UNVERIFIED');
  return {status:reasons.size?'UNAVAILABLE':'REFERENCE_ONLY',basis:'COMPATIBLE_OBSERVED_PLATFORM_COVERAGE',platforms,workedDays:expected.length,coveredWorkedDays:expected.length-uncovered.length,reasons:[...reasons]};
}
