// Phase 3: read-only WFM October reference candidates. Not official KPI scores.
import { monthlyPeriod } from './employeeSourceAggregationService.js';
export const uid = v => String(v ?? '').trim().replace(/^SIB-\s*/i,'').toUpperCase();
export const dateOnly = v => {const m=String(v??'').match(/^(20\d{2}-\d{2}-\d{2})(?:$|[ T])/);if(!m)return null;const t=Date.parse(m[1]+'T00:00:00Z');return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===m[1]?m[1]:null;};
const H=3600, DAY=86400;
const blank=v=>v==null||String(v).trim()==='';
const sumKnown=a=>a.every(x=>Number.isFinite(x))?a.reduce((s,x)=>s+x,0):null;
export function durationSeconds(v,unit='hours'){
  if(blank(v))return null;
  if(unit==='clock'){const m=String(v).match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/);const n=m?+m[1]*H + +m[2]*60 + +(m[3]||0):NaN;return Number.isFinite(n)&&n<=DAY?n:null;}
  if(!['hours','seconds','minutes'].includes(unit)||!/^\d+(?:\.\d+)?$/.test(String(v).trim()))return null;
  const n=Number(v)*({hours:H,seconds:1,minutes:60}[unit]);return Number.isFinite(n)&&n>=0&&n<=DAY?n:null;
}
// Manila wall-clock seconds. Explicit offset timestamps are converted to Manila;
// timezone-less SQL timestamps are interpreted as Manila, independent of host TZ.
export function wallSeconds(v,day=null){
  if(blank(v))return null;
  const s=String(v).trim();
  const clock=s.match(/^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/);
  if(clock){if(!dateOnly(day)||+clock[1]>23)return null;return Date.parse(day+'T00:00:00Z')/1000 + +clock[1]*H + +clock[2]*60 + +(clock[3]||0);}
  const m=s.match(/^(20\d{2}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if(!m||!dateOnly(m[1])||m[1]==='1970-01-01')return null;
  const base=`${m[1]}T${m[2]}:${m[3]}:${m[4]||'00'}`;
  const t=Date.parse(base+(m[5]||'Z'))/1000;
  return Number.isFinite(t)?t+(m[5]?8*H:0):null;
}
export function normalizeMode(v){const s=String(v??'').trim().toUpperCase().replace(/[ _-]+/g,'');return ({'0':'Rest Day','1':'Working',WORKING:'Working',LEAVE:'Leave',RESTDAY:'Rest Day',RDOT:'RDOT'})[s]??null;}
export function scheduleSpan(start,end,day){const a=wallSeconds(start,day),b=wallSeconds(end,day);if(a===null||b===null)return null;const timeOnly=/^\d{1,2}:\d{2}(?::\d{2})?$/.test(String(end));const last=b<a&&timeOnly?b+DAY:b;return last>a&&last-a<=DAY?last-a:null;}
export function calculateDailyTimesheet(row){
  const issues=[];const mode=normalizeMode(row.mode);const work=mode==='Working';
  let scheduledSeconds=work?row.scheduledSeconds:mode?0:null;
  if(work&&(!Number.isFinite(scheduledSeconds)||scheduledSeconds<=0||scheduledSeconds>DAY)){scheduledSeconds=null;issues.push('SCHEDULED_HOURS_UNVERIFIED');}
  if(!mode)issues.push(row.source?.scheduleRows>1?'MULTIPLE_SCHEDULE_ROWS':row.source?.scheduleRows===1?'SCHEDULE_MODE_UNVERIFIED':'MISSING_SCHEDULE_ROW');
  let regularSeconds=null, calculatedOvertimeSeconds=null, referenceOtSeconds=null, renderedSeconds=null, finalTag=null, attendanceBasis=null;
  if(mode&&!work){regularSeconds=0; finalTag=mode;}
  else if(work){
    if(row.attendanceComplete!==true){issues.push('ATTENDANCE_SOURCE_UNAVAILABLE');}
    else if(row.attendanceConflict){issues.push('MULTIPLE_OR_CONFLICTING_TRACKERS');}
    else if(blank(row.loginAt)&&blank(row.logoutAt)){
      // Blank hours in WFM lead to the Final TS leave lookup. No row is not proof
      // of absence; only a completed API read with a verified explicit absence qualifies.
      if(row.leaveState==='APPROVED_FULL_DAY'){finalTag='Leave';regularSeconds=0;}
      else if(row.explicitAbsent===true&&row.leaveState==='NO_APPROVED_LEAVE'){finalTag='Absent';regularSeconds=0;}
      else if(row.attendanceClassification?.verifiedNoShow===true&&row.leaveState==='NO_APPROVED_LEAVE'){finalTag='Absent';if(row.functional)regularSeconds=0;attendanceBasis='REFERENCE_COMPLETED_SHIFT_NO_TRACKER';issues.push('ATTENDANCE_NO_SHOW_REFERENCE_ONLY');}
      else issues.push('BLANK_ATTENDANCE_OR_LEAVE_UNVERIFIED');
    }else{
      // Full attendance timestamps required; do not guess a date from time-only values.
      const a=wallSeconds(row.loginAt),b=wallSeconds(row.logoutAt);
      const rounded=b===null?null:Math.floor(b/1800)*1800;
      if(a===null||b===null||b<a||b-a>DAY||dateOnly(new Date(a*1000).toISOString())!==row.workDate){issues.push('INVALID_OR_INCOMPLETE_ATTENDANCE_INTERVAL');}
      else if(rounded<a){issues.push('ROUNDED_LOGOUT_PRECEDES_LOGIN');}
      else{
        renderedSeconds=rounded-a;
        if(!Number.isFinite(row.breakSeconds)||row.breakSeconds<0||row.breakSeconds>renderedSeconds){issues.push('BREAK_DURATION_UNVERIFIED');}
        else if(scheduledSeconds!==null||row.functional){regularSeconds=Math.min(8*H,renderedSeconds-row.breakSeconds<=6*H?renderedSeconds:renderedSeconds-row.breakSeconds);finalTag=regularSeconds>0?'Present':'Absent';}
      }
    }
  }
  if(row.functional&&work&&regularSeconds===null&&renderedSeconds>0&&row.attendanceClassification?.verifiedPositiveInterval===true&&row.explicitAbsent!==true&&row.attendanceClassification?.durationConflict!==true&&Number.isFinite(row.sourceActualSeconds)&&row.sourceActualSeconds>0&&row.sourceActualSeconds<=renderedSeconds+1800){
    regularSeconds=Math.min(8*H,row.sourceActualSeconds);finalTag='Present';attendanceBasis='REFERENCE_TRACKER_WORK_HOURS';issues.push('REGULAR_HOURS_TRACKER_REFERENCE_ONLY');
  }
  // The WFM regular-hours formula is positive for any positive rendered
  // duration and admissible break (0 <= break <= rendered). A verified
  // overlapping interval therefore supports a reference Present tag, not
  // a numerical paid-hour assertion. Do not bypass invalid configured fields.
  if(work&&finalTag===null&&renderedSeconds>0&&row.attendanceClassification?.verifiedPositiveInterval===true&&
     row.explicitAbsent!==true&&row.attendanceClassification?.durationConflict!==true&&
     (row.breakSeconds==null||Number.isFinite(row.breakSeconds)&&row.breakSeconds>=0&&row.breakSeconds<=renderedSeconds)){
    finalTag='Present';attendanceBasis='REFERENCE_POSITIVE_RENDERED_INTERVAL';issues.push('ATTENDANCE_INTERVAL_REFERENCE_ONLY');
  }
  if(finalTag!==null&&!attendanceBasis)attendanceBasis=work?(finalTag==='Present'?'WFM_REGULAR_HOURS':finalTag==='Leave'?'APPROVED_FULL_DAY_LEAVE':'VERIFIED_ABSENCE_OR_ZERO_REGULAR_HOURS'):'SCHEDULE_MODE';
  if(work&&Number.isFinite(row.sourceActualSeconds)&&row.sourceActualSeconds>=0&&row.sourceActualSeconds<=DAY&&scheduledSeconds!==null){
    if(row.sourceActualSeconds<=8*H)calculatedOvertimeSeconds=0;
    else if(row.sourceActualSeconds>=scheduledSeconds)calculatedOvertimeSeconds=Math.floor((row.sourceActualSeconds-scheduledSeconds)/1800)*1800;
    else issues.push('NEGATIVE_OVERTIME_CANDIDATE');
  }else if(mode&&!work)calculatedOvertimeSeconds=0; // Working-day OT candidate deliberately excludes non-working modes.
  else if(work)issues.push('SOURCE_ACTUAL_HOURS_OR_SCHEDULE_UNVERIFIED');
  // This is the distinct OT Hrs field referenced in Summary2, NOT TSGen calculated OT hrs.
  if(Number.isFinite(row.referenceOtSeconds)&&row.referenceOtSeconds>=0&&row.referenceOtSeconds<=DAY)referenceOtSeconds=row.referenceOtSeconds;
  if(work&&referenceOtSeconds===null)issues.push('SUMMARY_OT_HRS_UNVERIFIED');
  return {workDate:row.workDate,mode,scheduledSeconds,renderedSeconds,regularSeconds,calculatedOvertimeSeconds,referenceOtSeconds,finalTag,attendanceBasis,issues,source:row.source??null};
}
export function aggregateEmployeeTimesheet({month,employee,days,functional=false}){
  const period=monthlyPeriod(month),from=employee.from??period.from,to=employee.to??period.last;
  if(!uid(employee.sibsId)||!dateOnly(from)||!dateOnly(to)||from<period.from||to>period.last||from>to)throw Error('Invalid employee eligibility period');
  const map=new Map();for(const r of days){if(!dateOnly(r.workDate)||r.workDate<from||r.workDate>to||map.has(r.workDate))throw Error('Invalid or duplicate daily evidence');map.set(r.workDate,r);}
  const daily=[];for(let t=Date.parse(from+'T00:00:00Z');t<=Date.parse(to+'T00:00:00Z');t+=DAY*1000){const d=new Date(t).toISOString().slice(0,10);daily.push(calculateDailyTimesheet(map.get(d)??{workDate:d}));}
  return aggregateCalculatedTimesheet({month,employee:{...employee,from,to},daily,functional});
}
// Reuse already classified days; never reconstruct attendance from monthly totals.
export function aggregateCalculatedTimesheet({month,employee,daily,functional=false}){
  const period=monthlyPeriod(month),{from,to}=employee;
  if(!dateOnly(from)||!dateOnly(to)||from<period.from||to>period.last||from>to||daily.length!==(Date.parse(to)-Date.parse(from))/86400000+1||daily.some((d,i)=>d.workDate!==new Date(Date.parse(from)+i*86400000).toISOString().slice(0,10)))throw Error('INVALID_CALCULATED_DAY_SCOPE');
  const working=daily.filter(r=>r.mode==='Working'),allModes=daily.every(r=>r.mode!==null);
  let scheduledSeconds=sumKnown(daily.map(r=>r.scheduledSeconds));let regularActualSeconds=sumKnown(daily.map(r=>r.regularSeconds));
  let presentDays=daily.every(r=>r.finalTag!==null)?daily.filter(r=>r.finalTag==='Present').length:null;
  const workingDays=allModes?working.length:null;
  const attendanceClassification={workingDays:working.length,present:working.filter(r=>r.finalTag==='Present').length,absent:working.filter(r=>r.finalTag==='Absent').length,leave:working.filter(r=>r.finalTag==='Leave').length,unresolved:daily.filter(r=>r.finalTag===null).length,referencePresent:working.filter(r=>['REFERENCE_POSITIVE_RENDERED_INTERVAL','REFERENCE_TRACKER_WORK_HOURS'].includes(r.attendanceBasis)).length,referenceAbsent:working.filter(r=>r.attendanceBasis==='REFERENCE_COMPLETED_SHIFT_NO_TRACKER').length};
  const attendanceReferenceOnly=attendanceClassification.referencePresent+attendanceClassification.referenceAbsent>0;
  const calculatedOvertimeSeconds=sumKnown(daily.map(r=>r.calculatedOvertimeSeconds));
  // Preserve unknown OT for working dates. Non-working dates may have OT too;
  // do not assert an exact Summary2 result unless all reference values are provided.
  let referenceOtSeconds=sumKnown(daily.map(r=>r.referenceOtSeconds));
  // Partial results have explicit denominators. Unknown dates are not absent,
  // and tardiness uses only days with BOTH scheduled and regular hours.
  let observed=null;
  if(functional){
    const known=(key)=>daily.filter(d=>Number.isFinite(d[key])&&(d.mode==='Working'||d[key]>0));
    const subtotal=(key)=>{const ds=known(key);return ds.length?ds.reduce((n,d)=>n+d[key],0):null;};
    const classified=working.filter(d=>['Present','Absent','Leave'].includes(d.finalTag));
    const paired=working.filter(d=>Number.isFinite(d.scheduledSeconds)&&Number.isFinite(d.regularSeconds));
    const pairedScheduled=paired.reduce((n,d)=>n+d.scheduledSeconds,0),pairedRegular=paired.reduce((n,d)=>n+d.regularSeconds,0);
    if(scheduledSeconds===null)scheduledSeconds=subtotal('scheduledSeconds');
    if(regularActualSeconds===null)regularActualSeconds=subtotal('regularSeconds');
    if(referenceOtSeconds===null)referenceOtSeconds=subtotal('referenceOtSeconds');
    if(presentDays===null&&classified.length)presentDays=classified.filter(d=>d.finalTag==='Present').length;
    observed={workingDays:working.length,classifiedWorkingDays:classified.length,scheduledWorkingDays:known('scheduledSeconds').length,regularWorkingDays:known('regularSeconds').length,referenceOtDays:known('referenceOtSeconds').length,pairedWorkingDays:paired.length,pairedScheduledSeconds:paired.length?pairedScheduled:null,pairedRegularSeconds:paired.length?pairedRegular:null};
  }
  const actualObserved=regularActualSeconds!==null&&(referenceOtSeconds!==null||functional)?regularActualSeconds+(referenceOtSeconds??0):null;
  return {sibsId:uid(employee.sibsId),taskOrder:employee.taskOrder??null,period,eligibility:{from,to,basis:'REVIEWED_MANIFEST_NOT_HISTORICAL_ROSTER_PROOF'},status:'PROVISIONAL_TIMESHEET_EVIDENCE_ONLY',scheduledSeconds,regularActualSeconds,calculatedOvertimeSeconds,referenceOtSeconds,actualHoursLessTrainingSeconds:actualObserved,actualIncludingCalculatedOtCandidateSeconds:regularActualSeconds!==null&&calculatedOvertimeSeconds!==null?regularActualSeconds+calculatedOvertimeSeconds:null,workingDays,presentDays,attendanceClassification,attendanceReferenceOnly,attendanceRatio:functional?(observed.classifiedWorkingDays>0?presentDays/observed.classifiedWorkingDays:null):workingDays>0&&presentDays!==null?presentDays/workingDays:null,tardinessSeconds:functional?(observed.pairedScheduledSeconds>0?Math.max(0,observed.pairedScheduledSeconds-observed.pairedRegularSeconds):null):scheduledSeconds!==null&&regularActualSeconds!==null?Math.max(0,scheduledSeconds-regularActualSeconds):null,...(functional?{observedWorkforce:observed}: {}),issues:[...new Set(daily.flatMap(r=>r.issues))],days:daily};
}
