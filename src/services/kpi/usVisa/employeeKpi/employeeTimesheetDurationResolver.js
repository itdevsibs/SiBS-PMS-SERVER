// Phase 8F.3A. Use existing WFM formulas; only resolve their input evidence.
import {durationSeconds,wallSeconds,scheduleSpan} from './employeeTimesheetCalculationService.js';
import {scheduleDurationCandidatePaths,trackerDurationCandidatePaths} from '../../../kronos/kronosEmployeeKpiDurationEvidence.js';
const DAY=86400;
const blank=v=>v==null||String(v).trim()==='';
const clockOnly=v=>/^\d{1,2}:[0-5]\d(?::[0-5]\d)?$/.test(String(v??'').trim());
const read=(record,m)=>m?durationSeconds(record?.mappedValues?.[m.path],m.unit):null;
const result=(seconds,basis)=>({seconds,basis});
const mapped=(record,m)=>{const n=read(record,m);return result(n,n===null?'EXPLICIT_FIELD_UNAVAILABLE':'EXPLICIT_FIELD');};
const unverified=()=>result(null,'UNVERIFIED');
function pairBreak(schedule,day,span){
  if(span===null)return result(null,'SCHEDULE_INTERVAL_UNAVAILABLE');
  const start=wallSeconds(schedule.schedLogin,day),end=start+span;
  const values=schedule.employeeKpiEvidence?.mappedValues??{};
  const one=(name)=>{
    const present=[values[name],values['schedule.'+name]].filter(v=>!blank(v));
    if(!present.length)return {state:'MISSING'};
    const times=present.map(v=>{let t=wallSeconds(v,day);if(t!==null&&clockOnly(v)&&t<start)t+=DAY;return t;});
    if(times.some(t=>t===null||t<start||t>end)||times.some(t=>t!==times[0]))return {state:'INVALID'};
    return {state:'VALID',time:times[0]};
  };
  const a=one('gy_sched_breakout'),b=one('gy_sched_breakin');
  if(a.state==='INVALID'||b.state==='INVALID')return result(null,'SCHEDULE_BREAK_INTERVAL_INVALID_OR_CONFLICTING');
  if(a.state!=='VALID'||b.state!=='VALID')return result(null,'SCHEDULE_BREAK_INTERVAL_UNAVAILABLE');
  // Identical timestamps (including zero-clock placeholders) are not proof of no break.
  if(b.time<=a.time||b.time-a.time>=span)return result(null,'SCHEDULE_BREAK_INTERVAL_INVALID_OR_CONFLICTING');
  return result(b.time-a.time,'SCHEDULE_BREAK_TIMESTAMPS');
}
// Fixed known candidate paths only. Do not expose raw API records, arbitrary text,
// or convert numeric candidates without a verified unit. Diagnostics distinguish
// a real zero from a missing scalar and identify clock-shaped duration values.
function candidateValues(record,paths){
  const values=record?.mappedValues??{};
  return Object.fromEntries(paths.flatMap(path=>{
    const v=values[path];if(blank(v))return [];
    const s=String(v).trim();
    if(/^\d+(?:\.\d+)?$/.test(s)&&Number.isFinite(Number(s)))return [[path,{format:'NUMERIC_UNIT_UNVERIFIED',value:Number(s)}]];
    if(/^\d{1,3}:[0-5]\d(?::[0-5]\d)?$/.test(s))return [[path,{format:'CLOCK',value:s}]];
    // Schedule timestamp evidence is already represented by validated span/break
    // seconds. Never return other raw strings (including unexpected sensitive data).
    return [[path,{format:'OTHER_OR_INVALID'}]];
  }));
}
// Attendance Sheet already treats WH and OT as decimal hours. Use a bounded
// reference interpretation for the live report, never for strict WFM audits.
function trackerHours(record,key,max){
  const values=record?.mappedValues??{};
  const raw=[values[key],values['tracker.'+key]].filter(v=>!blank(v));
  if(!raw.length)return unverified();
  const ns=raw.map(v=>durationSeconds(v,'hours'));
  return ns.every(n=>n!==null&&n<=max&&n===ns[0])?result(ns[0],'KRONOS_DECIMAL_HOURS_REFERENCE'):result(null,'KRONOS_DURATION_RANGE_OR_CONFLICT');
}
export function resolveWorkforceDurations({schedule,attendance,day,mappings={},functional=false}){
  const span=schedule?scheduleSpan(schedule.schedLogin,schedule.schedLogout,day):null;
  const s=schedule?.employeeKpiEvidence;
  const scheduleBreak=mappings.scheduledBreakHours?mapped(s,mappings.scheduledBreakHours):schedule?pairBreak(schedule,day,span):unverified();
  let scheduled=unverified();
  if(mappings.scheduledHours){
    scheduled=mapped(s,mappings.scheduledHours);
    if(scheduled.seconds!==null&&(scheduled.seconds<=0||span!==null&&scheduled.seconds>span))scheduled=result(null,'EXPLICIT_SCHEDULED_HOURS_OUT_OF_RANGE');
  }else if(span!==null&&scheduleBreak.seconds!==null&&span>scheduleBreak.seconds){
    scheduled=result(span-scheduleBreak.seconds,mappings.scheduledBreakHours?'SPAN_MINUS_EXPLICIT_SCHEDULED_BREAK':'SPAN_MINUS_SCHEDULE_BREAK_TIMESTAMPS');
  }
  // Standard WFM workday candidate only for an 8–9h schedule without a
  // usable break pair. Explicit mapping failures never trigger this policy.
  if(functional&&!mappings.scheduledHours&&!mappings.scheduledBreakHours&&scheduled.seconds===null&&span>=28800&&span<=32400)
    scheduled=result(28800,'STANDARD_8H_SCHEDULE_REFERENCE');
  const login=wallSeconds(attendance?.loginAt),logout=wallSeconds(attendance?.logoutAt);
  const elapsed=login!==null&&logout!==null&&logout>login&&logout-login<=DAY?logout-login:null;
  const actualBreak=mappings.breakHours?mapped(attendance,mappings.breakHours):functional&&elapsed!==null?trackerHours(attendance,'gy_tracker_bh',Math.min(elapsed,14400)):unverified();
  const sourceActual=mappings.sourceActualHours?mapped(attendance,mappings.sourceActualHours):functional&&elapsed!==null?trackerHours(attendance,'gy_tracker_wh',elapsed+60):unverified();
  const referenceOt=mappings.referenceOtHours?mapped(attendance,mappings.referenceOtHours):functional&&elapsed!==null?trackerHours(attendance,'gy_tracker_ot',elapsed):unverified();
  return {span,scheduled,scheduledBreak:scheduleBreak,actualBreak,sourceActual,referenceOt,candidates:{schedule:candidateValues(s,scheduleDurationCandidatePaths),attendance:candidateValues(attendance,trackerDurationCandidatePaths)}};
}
export function summarizeDurationEvidence(employees){
  const result={workingDays:0,scheduledPaidResolved:0,scheduledFromBreakTimestamps:0,scheduledFromStandardReference:0,actualBreakResolved:0,sourceActualResolved:0,referenceOtResolved:0,scheduleCandidateDays:{},attendanceCandidateDays:{}};
  for(const e of employees)for(const d of e.days??[]){
    if(d.mode!=='Working')continue;
    result.workingDays++;const r=d.source?.durationResolution;if(!r)continue;
    if(Number.isFinite(d.scheduledSeconds))result.scheduledPaidResolved++;
    if(r.scheduled.basis==='SPAN_MINUS_SCHEDULE_BREAK_TIMESTAMPS'&&Number.isFinite(d.scheduledSeconds))result.scheduledFromBreakTimestamps++;
    if(r.scheduled.basis==='STANDARD_8H_SCHEDULE_REFERENCE'&&Number.isFinite(d.scheduledSeconds))result.scheduledFromStandardReference++;
    if(Number.isFinite(r.actualBreak.seconds))result.actualBreakResolved++;
    if(Number.isFinite(r.sourceActual.seconds))result.sourceActualResolved++;
    if(Number.isFinite(d.referenceOtSeconds))result.referenceOtResolved++;
    for(const [kind,counts] of [['schedule',result.scheduleCandidateDays],['attendance',result.attendanceCandidateDays]])for(const [path,c] of Object.entries(r.candidates[kind])){
      counts[path]??={numeric:0,clock:0,other:0};counts[path][c.format==='NUMERIC_UNIT_UNVERIFIED'?'numeric':c.format==='CLOCK'?'clock':'other']++;
    }
  }
  return result;
}
