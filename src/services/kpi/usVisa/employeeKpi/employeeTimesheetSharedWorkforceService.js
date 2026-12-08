// Phase 8F.2: adapt existing WoW/Attendance Sheet reads to the Phase 3 contract.
// Only selected scalar duration evidence is passed to the existing calculator.
import {uid,dateOnly,normalizeMode,aggregateEmployeeTimesheet,wallSeconds} from './employeeTimesheetCalculationService.js';
import {resolveWorkforceDurations,summarizeDurationEvidence} from './employeeTimesheetDurationResolver.js';
import {validateTimesheetManifest, classifyTimesheetLeave} from './employeeTimesheetKronosService.js';

const safeCode=(e,fallback)=>typeof e?.code==='string'&&/^[A-Z0-9_]{1,100}$/.test(e.code)?e.code:fallback;
const fail=code=>Object.assign(Error(code),{code});
const positiveId=v=>/^\d+$/.test(String(v??''))&&Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const nonblank=v=>v!=null&&String(v).trim()!=='';
const field=(r,paths)=>paths.map(p=>p.split('.').reduce((o,k)=>o?.[k],r)).filter(nonblank);
const accountId=20;
const validIdentity=(e, evidence, requireAccount=false)=>{
  if(!evidence||!Array.isArray(evidence.identityCodes)||!Array.isArray(evidence.identityIds)||!Array.isArray(evidence.accountIds))return false;
  const codes=evidence.identityCodes.map(uid).filter(Boolean), ids=evidence.identityIds.map(positiveId);
  return (codes.length>0||ids.length>0)&&codes.every(c=>c===e.sibsId)&&ids.every(id=>id===e.kronosEmployeeId)&&(!requireAccount||evidence.accountIds.length>0)&&evidence.accountIds.every(id=>positiveId(id)===accountId);
};
const paths=(m,keys)=>[...new Set(keys.map(k=>m[k]?.path).filter(Boolean))].sort();
const within=(e,d)=>Boolean(d&&d>=e.from&&d<=e.to);
const exactDate=v=>dateOnly(v)===v?v:null;
const normalizeKey=v=>uid(v);
const groupBy=(rows,key)=>{const out=new Map();for(const r of rows){const k=key(r);if(!out.has(k))out.set(k,[]);out.get(k).push(r);}return out;};
const coverage=(status,rows,extra={})=>({status,rows,...extra});
const shiftDate=(d,delta)=>new Date(Date.parse(d+'T00:00:00Z')+delta*86400000).toISOString().slice(0,10);
const interval=(a)=>{const start=wallSeconds(a?.loginAt),end=wallSeconds(a?.logoutAt);return start!==null&&end!==null&&end>start&&end-start<=86400?{start,end}:null;};
const sameTracker=records=>records.length>0&&positiveId(records[0].trackerId)&&records.every(r=>JSON.stringify(r)===JSON.stringify(records[0]));
const settle=async (f,code)=>{try{return {data:await f()};}catch(e){return {error:safeCode(e,code)};}};

// Highest positive schedule revision wins, as in Attendance Sheet. An unversioned
// conflicting row or two different values for the winning ID cannot be ordered.
function scheduleFor(e,rows){
  if(!rows.length)return {code:'MISSING_SCHEDULE_ROW'};
  if(rows.some(r=>!validIdentity(e,r.employeeKpiEvidence)))return {code:'SCHEDULE_IDENTITY_UNVERIFIED'};
  if(rows.length===1)return {row:rows[0]};
  if(rows.some(r=>!positiveId(r.scheduleId)))return {code:'SCHEDULE_REVISION_UNVERIFIED'};
  const id=Math.max(...rows.map(r=>Number(r.scheduleId))), latest=rows.filter(r=>Number(r.scheduleId)===id);
  const fingerprint=r=>JSON.stringify([r.schedLogin,r.schedLogout,r.employeeKpiEvidence.rawMode,r.employeeKpiEvidence.mappedValues]);
  if(latest.some(r=>fingerprint(r)!==fingerprint(latest[0])))return {code:'CONFLICTING_SCHEDULE_REVISION'};
  return {row:latest[0]};
}

export function createSharedEmployeeTimesheetCollector({attendancePartitions,fetchAttendance,fetchSchedules,fetchLeave}={}){
  if([attendancePartitions,fetchAttendance,fetchSchedules,fetchLeave].some(f=>typeof f!=='function'))throw fail('SHARED_WORKFORCE_DEPENDENCIES_REQUIRED');
  return async function collect({month,employees,employeeNames={},fieldMappings={},forceRefresh=false,asOfManilaDate=null,functional=false,dailyContext=false,asOfWallSeconds=null}){
    const cfg=validateTimesheetManifest({employees,fieldMappings},month);
    const roster=cfg.employees.map(e=>{const raw=employees.find(r=>uid(r.sibsId)===e.sibsId);return {...e,kronosEmployeeId:positiveId(raw?.kronosEmployeeId),historicalAccountCoverageUnverified:raw?.historicalAccountCoverageUnverified===true};});
    if(roster.some(e=>!e.kronosEmployeeId)||new Set(roster.map(e=>e.kronosEmployeeId)).size!==roster.length)throw fail('UNVERIFIED_SHARED_WORKFORCE_IDENTITIES');
    const byUid=new Map(roster.map(e=>[e.sibsId,e])),byId=new Map(roster.map(e=>[e.kronosEmployeeId,e]));
    const dateFrom=roster.reduce((min,e)=>e.from<min?e.from:min,roster[0].from),dateTo=roster.reduce((max,e)=>e.to>max?e.to:max,roster[0].to);
    const employeeUids=roster.map(e=>e.sibsId), identityIds=Object.fromEntries(roster.map(e=>[e.sibsId,e.kronosEmployeeId]));
    const m=cfg.fieldMappings;
    // The provided roster is authoritative for candidate scope, including historical
    // employees. Never call the current-roster resolver inside the schedule adapter.
    const retrievalStarted=performance.now();
    const schedulePromise=settle(()=>fetchSchedules({kronosAccountId:accountId,accountName:'US Visa',employeeUids,includeAccountPopulation:false,verifiedRosterUids:employeeUids,verifiedRosterNamedUids:employeeUids,seedEmployees:roster.map(e=>({employeeUid:e.sibsId,gyEmpCode:e.sibsId,gyEmpId:e.kronosEmployeeId,employeeName:employeeNames[e.sibsId]??'',kronosAccountId:accountId})),dateFrom,dateTo,forceRefresh,employeeKpiEvidence:true,evidencePaths:paths(m,['scheduledHours','scheduledBreakHours'])}),'SHARED_SCHEDULE_FETCH_FAILED').then(result=>({...result,receivedAt:performance.now()}));
    const leavePromise=settle(()=>fetchLeave({dateFrom,dateTo,forceRefresh}),'SHARED_LEAVE_FETCH_FAILED');
    // Reuse the exact Sunday-Saturday partitions, newest first. Preserve successful
    // partitions when a different partition fails; failure is never treated as absence.
    const attendancePromise=(async()=>{const parts=[];for(const part of attendancePartitions(dateFrom,dateTo)){
      const result=await settle(()=>fetchAttendance({kronosAccountId:accountId,employeeUids,employeeIdentityIds:identityIds,...part,forceRefresh,employeeKpiEvidence:true,evidencePaths:paths(m,['breakHours','sourceActualHours','referenceOtHours'])}),'SHARED_ATTENDANCE_FETCH_FAILED');
      if(!result.error&&!Array.isArray(result.data?.rows))result.error='SHARED_ATTENDANCE_RESPONSE_INVALID';
      parts.push({...part,...result});
    }return parts;})();
    const [schedule,leave,partitions]=await Promise.all([schedulePromise,leavePromise,attendancePromise]);
    const retrievalElapsedMs=Math.round(performance.now()-retrievalStarted);
    if(!schedule.error&&(!Array.isArray(schedule.data?.schedules)||!Array.isArray(schedule.data?.coveredEmployeeUids)||!Array.isArray(schedule.data?.scheduleFailures)||!Array.isArray(schedule.data?.unresolvedEmployeeUids)))schedule.error='SHARED_SCHEDULE_RESPONSE_INVALID';
    if(!leave.error&&!Array.isArray(leave.data?.rows))leave.error='SHARED_LEAVE_RESPONSE_INVALID';
    const scheduleBy=groupBy(schedule.error?[]:schedule.data.schedules,r=>normalizeKey(r.employeeUid));
    const covered=new Set((schedule.data?.coveredEmployeeUids??[]).map(normalizeKey)),unresolved=new Set((schedule.data?.unresolvedEmployeeUids??[]).map(normalizeKey));
    const scheduleFailures=new Map((schedule.data?.scheduleFailures??[]).map(r=>[normalizeKey(r.employeeUid),safeCode(r,'SHARED_SCHEDULE_FETCH_FAILED')]));
    const trackerBy=groupBy(partitions.filter(p=>!p.error).flatMap(p=>p.data.rows.filter(r=>exactDate(r.workDate)&&r.workDate>=p.dateFrom&&r.workDate<=p.dateTo)),r=>normalizeKey(r.employeeUid));
    // Bulk leave results can contain non-candidate employees. Match verified public
    // and/or internal identity, isolate candidate conflicts, and flag unattributable rows.
    const leaveBy=new Map(),leaveProblems=new Set();let unknownLeaveIdentity=false;
    for(const r of leave.error?[]:leave.data.rows){
      const codes=field(r,['gy_emp_code','employee_code','employee.gy_emp_code','user_code']).map(uid);
      const ids=field(r,['gy_emp_id','employee_id','employee.gy_emp_id']).map(String);
      const accounts=field(r,['gy_acc_id','gy_account_id','account_id','account.gy_acc_id']).map(String);
      const matches=new Set([...codes.map(c=>byUid.get(c)),...ids.map(i=>byId.get(positiveId(i)))].filter(Boolean));
      if(!matches.size){if(!codes.length&&!ids.length)unknownLeaveIdentity=true;continue;}
      for(const e of matches){
        const from=dateOnly(r.leave_date_from),to=dateOnly(r.leave_date_to);
        if(matches.size!==1||!validIdentity(e,{identityCodes:codes,identityIds:ids,accountIds:accounts})||!from||!to||from>to){leaveProblems.add(e.sibsId);continue;}
        if(from>e.to||to<e.from)continue;
        if(!leaveBy.has(e.sibsId))leaveBy.set(e.sibsId,[]);
        leaveBy.get(e.sibsId).push(r);
      }
    }
    const output=[];
    for(const e of roster){
      const schedules=(scheduleBy.get(e.sibsId)??[]).filter(r=>within(e,exactDate(r.schedDay)));
      const trackers=(trackerBy.get(e.sibsId)??[]).filter(r=>within(e,exactDate(r.workDate)));
      const scheduleError=schedule.error??scheduleFailures.get(e.sibsId)??(!covered.has(e.sibsId)||unresolved.has(e.sibsId)?'SCHEDULE_CANDIDATE_UNRESOLVED':null);
      const partitionError=p=>p.error??(p.data?.employeeKpiUnresolvedEmployeeUids?.includes(e.sibsId)?'ATTENDANCE_DATE_UNVERIFIED':null);
      const failedParts=partitions.filter(p=>partitionError(p)&&p.dateFrom<=e.to&&p.dateTo>=e.from);
      const leaveRows=leaveBy.get(e.sibsId)??[];
      const leaveError=leave.error??(unknownLeaveIdentity||leaveProblems.has(e.sibsId)?'LEAVE_IDENTITY_OR_DATE_UNVERIFIED':e.historicalAccountCoverageUnverified?'HISTORICAL_LEAVE_ACCOUNT_COVERAGE_UNVERIFIED':null);
      const scheduleDays=groupBy(schedules,r=>r.schedDay),trackerDays=groupBy(trackers,r=>r.workDate);
      const trackerIdDates=new Map();for(const t of trackers)for(const p of t.employeeKpiEvidence??[]){if(nonblank(p.trackerId)){const k=String(p.trackerId);if(!trackerIdDates.has(k))trackerIdDates.set(k,[]);trackerIdDates.get(k).push(t.workDate);}}
      const duplicateDates=new Set([...trackerIdDates.values()].filter(ds=>new Set(ds).size>1).flat());
      const days=[];let scheduleConflicts=0,attendanceConflicts=0;
      for(let t=Date.parse(e.from+'T00:00:00Z');t<=Date.parse(e.to+'T00:00:00Z');t+=86400000){
        const d=new Date(t).toISOString().slice(0,10),ss=scheduleDays.get(d)??[],aa=trackerDays.get(d)??[];
        const sr=scheduleError?{code:scheduleError}:scheduleFor(e,ss),s=sr.row;
        const p=aa[0],records=p?.employeeKpiEvidence??[],a=records[0];
        const statusConflict=String(a?.status??'').trim().toLowerCase()==='absent'&&(nonblank(a?.loginAt)||nonblank(a?.logoutAt));
        const conflict=statusConflict||aa.length>1||Boolean(p&&(p.employeeKpiConflict||(p.trackerRowCount!==records.length||records.length!==1&&!sameTracker(records))||!validIdentity(e,a,true)))||duplicateDates.has(d);
        const partition=partitions.find(x=>d>=x.dateFrom&&d<=x.dateTo),attendanceComplete=Boolean(partition&&!partitionError(partition));
        if(conflict)attendanceConflicts++;if(!s&&ss.length)scheduleConflicts++;
        const mode=s?normalizeMode(s.employeeKpiEvidence.rawMode):null;
        const leaveState=classifyTimesheetLeave(leaveRows,d,!leaveError);
        const attendanceEvidence=attendanceComplete&&!conflict?a:null;
        const durations=resolveWorkforceDurations({schedule:s,attendance:attendanceEvidence,day:d,mappings:m,functional});
        // Use the existing WoW principle: a verified positive interval must
        // overlap a completed schedule; no-show requires complete coverage.
        const start=wallSeconds(s?.schedLogin,d),end=start!==null&&durations.span!==null?start+durations.span:null;
        const cutoff=dailyContext&&Number.isFinite(asOfWallSeconds)?asOfWallSeconds:asOfManilaDate&&dateOnly(asOfManilaDate)===asOfManilaDate?wallSeconds('00:00:00',asOfManilaDate):null;
        const completed=mode==='Working'&&end!==null&&cutoff!==null&&end<=cutoff;
        const actual=interval(attendanceEvidence);
        const verifiedPositiveInterval=Boolean(completed&&actual&&Math.min(end,actual.end)>Math.max(start,actual.start));
        const durationConflict=durations.actualBreak.basis==='EXPLICIT_FIELD_UNAVAILABLE'||durations.scheduled.basis.startsWith('EXPLICIT_')&&durations.scheduled.seconds===null||!functional&&durations.scheduledBreak.basis==='SCHEDULE_BREAK_INTERVAL_INVALID_OR_CONFLICTING'||durations.scheduledBreak.basis==='EXPLICIT_FIELD_UNAVAILABLE';
        // Account-scoped no-row inference is reference-only. Do not infer at
        // eligibility boundaries or for overnight shifts without boundary evidence.
        const neighbors=[shiftDate(d,-1),shiftDate(d,1)];
        const verifiedNoShow=Boolean(completed&&attendanceComplete&&!conflict&&!aa.length&&!e.historicalAccountCoverageUnverified&&leaveState==='NO_APPROVED_LEAVE'&&end<wallSeconds('00:00:00',shiftDate(d,1))&&neighbors.every(n=>within(e,n)&&partitions.some(x=>n>=x.dateFrom&&n<=x.dateTo&&!partitionError(x))&&(trackerDays.get(n)??[]).every(t=>!duplicateDates.has(n)&&!t.employeeKpiConflict&&t.trackerRowCount===1&&t.employeeKpiEvidence?.length===1&&t.employeeKpiEvidence.every(r=>{const i=interval(r);return validIdentity(e,r,true)&&i&&(i.end<=start||i.start>=end);}))));
        const effectiveMode=functional&&mode==='Working'&&leaveState==='APPROVED_FULL_DAY'&&attendanceComplete&&!conflict&&!aa.length?'Leave':mode;
        days.push({workDate:d,mode:effectiveMode,functional,attendanceClassification:{verifiedPositiveInterval,verifiedNoShow,durationConflict},scheduledSeconds:durations.scheduled.seconds,loginAt:attendanceEvidence?.loginAt??null,logoutAt:attendanceEvidence?.logoutAt??null,breakSeconds:durations.actualBreak.seconds,sourceActualSeconds:durations.sourceActual.seconds,referenceOtSeconds:durations.referenceOt.seconds,attendanceComplete,attendanceConflict:conflict,explicitAbsent:Boolean(attendanceEvidence&&String(attendanceEvidence.status??'').trim().toLowerCase()==='absent'),leaveState,source:{...(dailyContext?{scheduledEndWallSeconds:end}:{}),originalScheduleMode:mode,scheduleRows:ss.length,attendanceRows:aa.reduce((n,r)=>n+Number(r.trackerRowCount??0),0),scheduleRevisionId:s?.scheduleId??null,scheduleResolution:sr.code??(ss.length>1?'LATEST_VERIFIED_SCHEDULE_ID':'SINGLE_VERIFIED_SCHEDULE'),scheduledSpanSeconds:durations.span,scheduledHoursBasis:durations.scheduled.basis,attendanceSource:'SHARED_WOW_ATTENDANCE',attendancePartitionStatus:attendanceComplete?'FETCHED':'UNAVAILABLE',attendanceConflict:conflict,shiftSpanSeconds:!conflict&&Number.isFinite(p?.shiftSeconds)?p.shiftSeconds:null,leaveState,durationResolution:durations}});
      }
      const result=aggregateEmployeeTimesheet({month,employee:e,days,functional});
      // Keep the existing coverage contract. Include precise codes without raw payloads.
      const c={schedule:coverage(scheduleError||scheduleConflicts?'UNAVAILABLE':'FETCHED',schedules.length,{...(scheduleError||scheduleConflicts?{code:scheduleError??'SCHEDULE_DAY_CONFLICT'}:{})}),attendance:coverage(failedParts.length||attendanceConflicts?'UNAVAILABLE':'FETCHED',trackers.length,{...(failedParts.length||attendanceConflicts?{code:failedParts.length?partitionError(failedParts[0]):'ATTENDANCE_DAY_CONFLICT'}:{})}),leave:coverage(leaveError?'UNAVAILABLE':'FETCHED',leaveRows.length,{...(leaveError?{code:leaveError}:{})})};
      output.push({...result,coverage:c,unmatchedAttendanceDays:[...trackerDays.keys()].filter(d=>!scheduleDays.has(d))});
    }
    return {status:'PROVISIONAL_TIMESHEET_EVIDENCE_ONLY',period:cfg.period,fieldMappings:m,limitations:['Shared account/date attendance partitions and bulk leave retrieval use only the selected employee candidates. Historical account coverage may be incomplete.','Schedule revisions use the highest verified schedule ID; unresolved conflicts remain unavailable. Exact repeated copies of the same verified tracker ID are collapsed; distinct or conflicting trackers are not combined. Reference-only no-show classification requires completed same-day shifts, verified neighboring attendance coverage, and no approved leave.',functional?'Live reference policy: standard 8h schedule for an 8–9h span without usable break evidence; bounded Kronos decimal-hour candidates; observed-day totals and effective full-day leave. Unknown values are not zero.':'Scheduled paid hours may use validated schedule break timestamps; numeric tracker duration candidates require verified mappings and units. Shift span is not paid working hours. Reference OT is not assumed zero.'],employees:output,diagnostics:{durationEvidence:summarizeDurationEvidence(output),attendanceClassification:output.reduce((a,e)=>{for(const [k,v] of Object.entries(e.attendanceClassification))a[k]=(a[k]??0)+v;return a;},{}),attendancePartitions:partitions.map(p=>({dateFrom:p.dateFrom,dateTo:p.dateTo,status:p.error?'UNAVAILABLE':'FETCHED',requestCount:p.data?.requestCount??null,cacheStatus:p.data?.attendancePartitions?.[0]?.cacheStatus??null,elapsedMs:p.data?.attendancePartitions?.[0]?.elapsedMs??null})),retrievalElapsedMs,scheduleRequests:schedule.data?.diagnostics?.scheduleRequests??null,scheduleCacheHits:schedule.data?.diagnostics?.scheduleCacheHits??null,scheduleCacheMisses:schedule.data?.diagnostics?.scheduleCacheMisses??null,scheduleRetries:schedule.data?.diagnostics?.scheduleRetries??null,scheduleFailures:schedule.data?.diagnostics?.scheduleFailures??null,scheduleRemainingTtlMs:Number.isFinite(schedule.data?.diagnostics?.scheduleRemainingTtlMs)?Math.max(0,schedule.data.diagnostics.scheduleRemainingTtlMs-Math.ceil(performance.now()-schedule.receivedAt)):null,leaveRequests:leave.data?.requestCount??null,leaveCacheStatus:leave.data?.cacheStatus??null}};
  };
}
