// Phase 3 adapter: explicit reviewed employees, bounded paginated Kronos GETs.
import { monthlyPeriod } from './employeeSourceAggregationService.js';
import { uid,dateOnly,durationSeconds,normalizeMode,scheduleSpan,aggregateEmployeeTimesheet } from './employeeTimesheetCalculationService.js';
import { approvedLeaveClassification } from '../absenteeism/absenteeismLeaveRules.js';
const endpoints={schedule:'/api/v1/employee-schedules',attendance:'/api/v1/employee-attendance',leave:'/api/v1/leave-management'};
const value=(r,p)=>p?.split('.').reduce((o,k)=>o?.[k],r);
const field=(r,...paths)=>{for(const p of paths){const v=value(r,p);if(v!=null&&String(v).trim()!=='')return v;}return null;};
const identity=r=>{const codes=['gy_emp_code','employee_code','employee.gy_emp_code','schedule.gy_emp_code','gy_sched_emp_code','user_code','tracker.gy_emp_code'].map(p=>uid(value(r,p))).filter(Boolean);return codes.length&&codes.every(c=>c===codes[0])?codes[0]:null;};
const dateFor=(r,kind)=>dateOnly(kind==='schedule'?field(r,'gy_sched_day','schedule.gy_sched_day','sched_day','schedule_date','work_date'):field(r,'gy_tracker_date','tracker.gy_tracker_date','tracker_date','work_date','attendance_date'));
const safeError=code=>Object.assign(Error(code),{code});
const fieldsOf=(r,prefix='',depth=0)=>Object.entries(r??{}).flatMap(([k,v])=>{const p=prefix+k;return v&&typeof v==='object'&&!Array.isArray(v)&&depth<2?[p,...fieldsOf(v,p+'.',depth+1)]:[p];});
const mappingKeys=['scheduledHours','scheduledBreakHours','breakHours','sourceActualHours','referenceOtHours'];
export function validateTimesheetManifest(manifest,month){
  const period=monthlyPeriod(month);const employees=manifest?.employees;
  if(!Array.isArray(employees)||employees.length<1||employees.length>150)throw safeError('REVIEWED_EMPLOYEE_LIST_REQUIRED');
  const seen=new Set();const normalized=employees.map(e=>{const sibsId=uid(e.sibsId);if(!/^\d{1,15}$/.test(sibsId)||seen.has(sibsId)||typeof e.taskOrder!=='string'||!e.taskOrder.trim()||e.taskOrder.length>100||!dateOnly(e.from)||!dateOnly(e.to)||e.from<period.from||e.to>period.last||e.from>e.to||dateOnly(e.from)!==e.from||dateOnly(e.to)!==e.to)throw safeError('INVALID_OR_DUPLICATE_REVIEWED_EMPLOYEE');seen.add(sibsId);return {sibsId,taskOrder:e.taskOrder.trim(),from:e.from,to:e.to};});
  const mappings=manifest.fieldMappings??{};if(!mappings||typeof mappings!=='object'||Array.isArray(mappings)||Object.keys(mappings).some(k=>!mappingKeys.includes(k)))throw safeError('INVALID_FIELD_MAPPING');
  for(const m of Object.values(mappings)){if(!m||typeof m.path!=='string'||!/^\w+(\.\w+){0,3}$/.test(m.path)||m.path.split('.').some(k=>['__proto__','constructor','prototype'].includes(k))||!['hours','seconds','minutes','clock'].includes(m.unit))throw safeError('INVALID_FIELD_MAPPING');}
  return {period,employees:normalized,fieldMappings:mappings};
}
export async function fetchTimesheetPages(request,kind,employee){
  if(!Object.hasOwn(endpoints,kind))throw safeError('INVALID_ENDPOINT');
  const rows=[],seen=new Set();let pages=null,total=null;
  for(let page=1;page<=200;page++){
    const p=await request(endpoints[kind],{params:{gy_emp_code:employee.sibsId,date_from:employee.from,date_to:employee.to,page,limit:100},retryTransient:true,kpiShared:true,module:'EMPLOYEE_KPI_PHASE3'});
    const pg=p?.pagination;const current=Number(pg?.currentPage??pg?.current_page),count=Number(pg?.totalPages??pg?.total_pages),n=Number(pg?.totalRecords??pg?.total);
    if(p?.success===false||!Array.isArray(p?.data)||current!==page||!Number.isSafeInteger(count)||count<0||count>200||!Number.isSafeInteger(n)||n<0||(pages!==null&&pages!==count)||(total!==null&&total!==n)||(count===0&&(page!==1||n!==0||p.data.length))||(count>0&&page>count))throw safeError('INCOMPLETE_OR_CHANGED_PAGINATION');
    pages=count;total=n;
    for(const r of p.data){if(identity(r)!==employee.sibsId)throw safeError('UNVERIFIED_SOURCE_EMPLOYEE');
      if(kind!=='leave'){const d=dateFor(r,kind);if(!d||d<employee.from||d>employee.to)throw safeError('OUT_OF_PERIOD_SOURCE_ROW');}
      else {const f=dateOnly(r.leave_date_from),t=dateOnly(r.leave_date_to);if(!f||!t||f>t||f>employee.to||t<employee.from)throw safeError('UNVERIFIED_LEAVE_DATE_RANGE');}
      const id=kind==='schedule'?field(r,'gy_sched_id','schedule.gy_sched_id'):kind==='attendance'?field(r,'gy_tracker_id','tracker.gy_tracker_id'):field(r,'leave_id');
      if(id!==null){if(seen.has(String(id)))throw safeError('DUPLICATE_SOURCE_ROW');seen.add(String(id));}
      const account=field(r,'gy_account_id','gy_acc_id','account_id','tracker.gy_account_id');if(account!==null&&Number(account)!==20)throw safeError('NON_US_VISA_SOURCE_ACCOUNT');
      rows.push(r);
    }
    if(page>=count){if(rows.length!==n)throw safeError('INCOMPLETE_PAGE_TOTAL');return rows;}
    if(!p.data.length)throw safeError('EMPTY_INTERMEDIATE_PAGE');
  }throw safeError('PAGE_LIMIT_EXCEEDED');
}
export function classifyTimesheetLeave(rows,d,complete){if(!complete)return 'UNVERIFIED';let uncertain=false,approved=false;
  for(const r of rows){const f=dateOnly(r.leave_date_from),t=dateOnly(r.leave_date_to);if(!f||!t||d<f||d>t)continue;try{const a=approvedLeaveClassification(r);if(!a)continue;const flags=[r.leave_period_one,r.leave_period_two];const n=Number(r.leave_day);if(!Number.isInteger(n)||n<1||flags.some(x=>x==null||String(x).trim()===''||Number(x)!==0)){uncertain=true;continue;}approved=true;}catch{uncertain=true;}}
  return uncertain?'UNVERIFIED':approved?'APPROVED_FULL_DAY':'NO_APPROVED_LEAVE';
}
const readDuration=(r,m)=>m?durationSeconds(value(r,m.path),m.unit):null;
export async function collectEmployeeTimesheets({month,manifest,request}){
  const cfg=validateTimesheetManifest(manifest,month);if(typeof request!=='function')throw safeError('KRONOS_REQUEST_REQUIRED');
  const employees=[];
  // Sequential, bounded and intentionally dev-only; avoids flooding the shared API.
  for(const employee of cfg.employees){const results={};const coverage={};for(const kind of Object.keys(endpoints)){try{results[kind]=await fetchTimesheetPages(request,kind,employee);coverage[kind]={status:'FETCHED',rows:results[kind].length,discoveredFields:[...new Set(results[kind].flatMap(r=>fieldsOf(r)))].sort()};}catch(e){results[kind]=[];coverage[kind]={status:'UNAVAILABLE',code:e.code&&/^[A-Z0-9_]+$/.test(e.code)?e.code:'KRONOS_REQUEST_FAILED'};}}
    const days=[];for(const d of new Set(results.schedule.map(r=>dateFor(r,'schedule')))){
      const schedules=results.schedule.filter(r=>dateFor(r,'schedule')===d),trackers=results.attendance.filter(r=>dateFor(r,'attendance')===d);
      if(schedules.length!==1){days.push({workDate:d,source:{scheduleRows:schedules.length,attendanceRows:trackers.length}});continue;}
      const s=schedules[0],a=trackers.length===1?trackers[0]:{},m=cfg.fieldMappings;
      const mode=normalizeMode(field(s,'gy_sched_mode','schedule.gy_sched_mode','sched_mode','schedule_mode'));
      const span=scheduleSpan(field(s,'gy_sched_login','schedule.gy_sched_login','sched_login','schedule_in'),field(s,'gy_sched_logout','schedule.gy_sched_logout','sched_logout','schedule_out'),d);
      const scheduledBreak=readDuration(s,m.scheduledBreakHours);const direct=readDuration(s,m.scheduledHours);const scheduledSeconds=m.scheduledHours?direct:span!==null&&scheduledBreak!==null&&span>scheduledBreak?span-scheduledBreak:null;
      const status=String(field(a,'gy_tracker_status','tracker.gy_tracker_status','tracker_status','status')??'').trim().toLowerCase();
      days.push({workDate:d,mode,scheduledSeconds,loginAt:field(a,'gy_tracker_login','tracker.gy_tracker_login','tracker_login','login_at','first_login_at'),logoutAt:field(a,'gy_tracker_logout','tracker.gy_tracker_logout','tracker_logout','logout_at','last_logoff_at'),breakSeconds:readDuration(a,m.breakHours),sourceActualSeconds:readDuration(a,m.sourceActualHours),referenceOtSeconds:readDuration(a,m.referenceOtHours),attendanceComplete:coverage.attendance.status==='FETCHED',attendanceConflict:trackers.length>1,explicitAbsent:trackers.length===1&&status==='absent',leaveState:classifyTimesheetLeave(results.leave,d,coverage.leave.status==='FETCHED'),source:{scheduleRows:1,attendanceRows:trackers.length,scheduledSpanSeconds:span,scheduledHoursBasis:m.scheduledHours?'EXPLICIT_FIELD':m.scheduledBreakHours?'SPAN_MINUS_EXPLICIT_SCHEDULED_BREAK':'UNVERIFIED',leaveState:classifyTimesheetLeave(results.leave,d,coverage.leave.status==='FETCHED')}});
    }
    employees.push({...aggregateEmployeeTimesheet({month,employee,days}),coverage,unmatchedAttendanceDays:[...new Set(results.attendance.map(r=>dateFor(r,'attendance')))].filter(d=>!days.some(x=>x.workDate===d))});
  }
  return {status:'PROVISIONAL_TIMESHEET_EVIDENCE_ONLY',period:cfg.period,fieldMappings:cfg.fieldMappings,limitations:['Explicit employee manifest is a reviewed candidate, not a verified historical roster. Only one Task Order per employee window is supported.','Unknown numeric schedule modes, missing schedules, missing break/actual duration fields and conflicting trackers remain unverified.','No tracker is not verified absence; approved full-day Kronos leave is a candidate for WFM Final TS, not exact equivalence.','Reference OT Hrs is distinct from calculated OT hrs. No missing reference OT is silently filled with zero. Calculated OT candidate covers Working dates only; non-working dates are excluded from that candidate.','Manila timestamps; full attendance date/time required; WFM Excel time arithmetic defects are not reproduced. No official scoring or persistence.'],employees};
}
