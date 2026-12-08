// Phase 7B: dynamic, uncached orchestration. Internal service, not an HTTP API.
import {calculateDailyReport} from './employeeDailyReportService.js';
import { normalizeEmployeeKpiTaskOrder } from './employeeKpiTaskOrder.js';
import { monthlyPeriod, aggregateEmployeeSources, employeeSourceWindow, aggregateEmailEvidence } from './employeeSourceAggregationService.js';
import { uid, dateOnly } from './employeeTimesheetCalculationService.js';
import { validateTimesheetManifest, collectEmployeeTimesheets } from './employeeTimesheetKronosService.js';
import { createSharedEmployeeTimesheetCollector } from './employeeTimesheetSharedWorkforceService.js';
import { calculateEmployeeSummary, validateSummaryConfig } from './employeeSummaryCalculationService.js';
import { calculateEmployeeKpi, validateKpiConfig } from './employeeKpiScoringService.js';
import { withEmployeeKpiReadSnapshot } from '../../../../repositories/usVisa/employeeKpi/employeeKpiReportRepository.js';

const profiles = Object.freeze({
  FUSECOM_AGENT_OCCUPANCY: ['FUSECOM', 'occupancyBatchIds'],
  FUSENET_AGENT_OCCUPANCY: ['FUSENET', 'occupancyBatchIds'],
  HERODASH_AGENT_OCCUPANCY: ['HERODASH', 'occupancyBatchIds'],
  HERODASH_AGENT_PERFORMANCE_BY_SKILL: ['HERODASH', 'performanceBatchIds']
});
const code = value => String(value ?? '').trim().toUpperCase();
const err = code => Object.assign(new Error(code), {code});
const integer = v => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v.trim()))) && Number.isSafeInteger(Number(v)) && Number(v) >= 0;
const manilaDate = now => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Manila', year:'numeric', month:'2-digit', day:'2-digit'}).formatToParts(now).map(p=>[p.type,p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// Admit finalized batches individually; employee-level coverage resolution is downstream.
export function selectEmployeeKpiBatches(rows, period, cutoff = period.last,{daily=false}={}) {
  if (!Array.isArray(rows)) throw err('INVALID_BATCH_DISCOVERY');
  const selection = {occupancyBatchIds:[], performanceBatchIds:[]};
  const groups = [], unknownProfiles = [], seen = new Set();
  for (const row of rows) {
    if (!integer(row.id) || Number(row.id) < 1 || seen.has(Number(row.id))) throw err('INVALID_OR_DUPLICATE_BATCH_ID');
    seen.add(Number(row.id));
    if (!Object.hasOwn(profiles, code(row.profile_code))) unknownProfiles.push(Number(row.id));
  }
  for (const [profile,[source,domain]] of Object.entries(profiles)) {
    const group = rows.filter(r => code(r.profile_code) === profile);
    const issues = new Set();
    const candidates = group.map(r => ({id:Number(r.id),from:dateOnly(r.report_date_from),to:dateOnly(r.report_date_to),status:code(r.status),validRows:integer(r.valid_rows)?Number(r.valid_rows):null,invalidRows:integer(r.invalid_rows)?Number(r.invalid_rows):null,duplicateRows:integer(r.duplicate_rows)?Number(r.duplicate_rows):null}));
    for (let i=0;i<candidates.length;i++) {
      const c=candidates[i], rejected=[], warnings=[];
      if (code(group[i].source_system)!==source) rejected.push('PROFILE_SOURCE_MISMATCH');
      if (!['COMPLETED','COMPLETED_WITH_ERRORS'].includes(c.status)) rejected.push('BATCH_NOT_FINALIZED');
      // Period metadata is diagnostic for daily occupancy; canonical row dates
      // are authoritative. Indivisible performance periods still need bounds.
      const unknown=!c.from||!c.to||c.from>c.to;
      const outside=!unknown&&(c.to<period.from||c.from>cutoff);
      if(outside) rejected.push('BATCH_OUTSIDE_REPORT_PERIOD');
      if(unknown||(!outside&&(c.from<period.from||c.to>cutoff))) {
        warnings.push('UNKNOWN_OR_PARTIAL_BATCH_PERIOD');
        if(domain==='performanceBatchIds'&&!unknown&&!daily) rejected.push('PARTIAL_PERIOD_NOT_ALLOCATABLE');
      }
      if(c.status!=='COMPLETED'||!c.validRows||c.invalidRows!==0||c.duplicateRows!==0) warnings.push('BATCH_QUALITY_REQUIRES_REVIEW');
      c.issues=[...rejected,...warnings];c.selected=!rejected.length;
      c.issues.forEach(i=>issues.add(i));
    }
    candidates.sort((a,b)=>(a.from??'').localeCompare(b.from??'')||a.id-b.id);
    let maxEnd='';
    for(const c of candidates.filter(c=>c.selected)){if(c.from&&c.from<=maxEnd)issues.add('OVERLAPPING_BATCH_PERIODS');if(c.to&&c.to>maxEnd)maxEnd=c.to;}
    const selected = candidates.filter(c=>c.selected).map(c=>c.id);
    selection[domain].push(...selected);
    groups.push({profile,source,status:!group.length?'NO_CANDIDATES':issues.size?'REVIEW_REQUIRED':'SELECTED_CANDIDATES',selectedBatchIds:selected,candidates,issues:[...issues]});
  }
  if(Object.values(selection).some(ids=>ids.length>500))throw err('BATCH_SELECTION_LIMIT_EXCEEDED');
  return {selection,groups,unknownProfileBatchIds:unknownProfiles};
}

// Current verified membership and dated historical evidence are candidates only.
// No use of a current Task Order as proof of its historical effective dates.
export function resolveEmployeeKpiPopulation(rows, period, today) {
  if(!Array.isArray(rows)||dateOnly(today)!==today||!today)throw err('INVALID_POPULATION_INPUT');
  if(period.from>today)throw err('FUTURE_REPORT_MONTH');
  const cutoff=period.last<today?period.last:today, historical=period.last<today;
  const groups=new Map(),kronosIds=new Map(),excluded=[],employees=[],employeeNames={};
  for(const r of rows){const id=uid(r.sibs_id);if(!/^\d{1,15}$/.test(id)){excluded.push({sibsId:null,reason:'INVALID_EMPLOYEE_ID'});continue;}if(!groups.has(id))groups.set(id,[]);groups.get(id).push(r);if(integer(r.kronos_employee_id)&&Number(r.kronos_employee_id)>0){const k=Number(r.kronos_employee_id);if(!kronosIds.has(k))kronosIds.set(k,new Set());kronosIds.get(k).add(id);}}
  for(const [sibsId,group] of groups){
    const skip=reason=>excluded.push({sibsId,reason});
    if(group.length!==1){skip('DUPLICATE_LEDGER_IDENTITY');continue;}
    const r=group[0],to=normalizeEmployeeKpiTaskOrder(r.task_order_raw),join=dateOnly(r.us_visa_join_date),departure=dateOnly(r.us_visa_departure_date);
    if(code(r.organizational_role)!=='AGENT'||code(r.role_review_status)!=='VERIFIED'||!integer(r.kronos_employee_id)||Number(r.kronos_employee_id)<1){skip('UNVERIFIED_AGENT_IDENTITY_OR_ROLE');continue;}
    if(kronosIds.get(Number(r.kronos_employee_id))?.size>1){skip('CONFLICTING_KRONOS_EMPLOYEE_ID');continue;}
    if(!to){skip('UNVERIFIED_TASK_ORDER');continue;}
    if(!join||(r.us_visa_departure_date!=null&&!departure)||(departure&&departure<join)){skip('UNVERIFIED_EMPLOYMENT_DATES');continue;}
    const current=code(r.kronos_membership_status)==='CURRENT_US_VISA'&&Number(r.kronos_account_id)===20;
    const active=integer(r.kronos_user_status)&&Number(r.kronos_user_status)===0;
    const datedHistorical=departure!==null&&departure<=cutoff&&(current||code(r.kronos_membership_status)==='US_VISA_NAME_MATCH');
    if(!(current&&active)&&!datedHistorical){skip('UNVERIFIED_ACCOUNT_MEMBERSHIP_FOR_PERIOD');continue;}
    const from=join>period.from?join:period.from, end=departure&&departure<cutoff?departure:cutoff;
    if(from>end){skip('OUTSIDE_ELIGIBILITY_WINDOW');continue;}
    employees.push({sibsId,taskOrder:to,from,to:end,kronosEmployeeId:Number(r.kronos_employee_id),...(!current?{historicalAccountCoverageUnverified:true}:{})});
    employeeNames[sibsId]=[r.kronos_name,r.agent_name].find(v=>typeof v==='string'&&v.trim())?.trim().slice(0,255)??null;
  }
  employees.sort((a,b)=>a.sibsId.localeCompare(b.sibsId));
  return {basis:'AUTOMATIC_LEDGER_CANDIDATE_NOT_REVIEWED',historical,cutoff,employees,employeeNames,excluded,reviewRequired:true};
}

function validateOptions(options){
  if(!object(options)||Object.keys(options).some(k=>!['fieldMappings','summaryConfig','scoringConfig','employeeConcurrency'].includes(k)))throw err('INVALID_REPORT_OPTIONS');
  const concurrency=options.employeeConcurrency??3;
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>4)throw err('INVALID_EMPLOYEE_CONCURRENCY');
  const mappings=options.fieldMappings??{};
  // Validate trusted server-side mapping configuration before any I/O.
  validateTimesheetManifest({employees:[{sibsId:'1',taskOrder:'TO1',from:'2026-01-01',to:'2026-01-01'}],fieldMappings:mappings},'2026-01');
  return {fieldMappings:structuredClone(mappings),summaryConfig:validateSummaryConfig(options.summaryConfig??{}),scoringConfig:validateKpiConfig(options.scoringConfig??{}),employeeConcurrency:concurrency};
}

async function collectWorkforce(month,employees,request,config){
  // Phase 3 handles one employee per worker, retaining its original paging,
  // evidence validation and shared Kronos request queue. Never fan out all agents.
  const reports=new Array(employees.length);let next=0;
  await Promise.all(Array.from({length:Math.min(config.employeeConcurrency,employees.length)},async()=>{
    while(next<employees.length){const index=next++;reports[index]=await collectEmployeeTimesheets({month,manifest:{employees:[employees[index]],fieldMappings:structuredClone(config.fieldMappings)},request});}
  }));
  return {...reports[0],employees:reports.flatMap(r=>r.employees)};
}

export function createEmployeeKpiReportService({withSnapshot,request,collectSharedWorkforce,options={},now=()=>new Date(),functional=false}={}){
  if(typeof withSnapshot!=='function'||(typeof request!=='function'&&typeof collectSharedWorkforce!=='function')||typeof now!=='function')throw err('REPORT_DEPENDENCIES_REQUIRED');
  const config=validateOptions(options);
  const daily=async(month,{date=null,sibsId=null,forceRefresh=false}={})=>{
    if(!collectSharedWorkforce)throw err('DAILY_SHARED_WORKFORCE_REQUIRED');
    const started=now();return calculateDailyReport({month,date,sibsId,forceRefresh,today:manilaDate(started),started,config,withSnapshot,resolvePopulation:resolveEmployeeKpiPopulation,selectBatches:selectEmployeeKpiBatches,collectWorkforce:collectSharedWorkforce});
  };
  return {getConfiguration:()=>structuredClone(config),calculateDaily:daily, async calculate(month,{loadOperational=loader=>loader(),loadWorkforce=(_employees,loader)=>loader(),forceRefresh=false}={}){
    const period=monthlyPeriod(month),started=now(),today=manilaDate(started);
    if(period.from>today)throw err('FUTURE_REPORT_MONTH');
    const captured=await loadOperational(()=>withSnapshot(async repo=>{
      const population=resolveEmployeeKpiPopulation(await repo.populationCandidates(period),period,today);
      const candidateRows=await repo.candidates(period);
      const batches=selectEmployeeKpiBatches(candidateRows,period,population.cutoff);
      if(population.employees.length>150)throw err('EMPLOYEE_POPULATION_LIMIT_EXCEEDED');
      if(!population.employees.length)return {population,batches,sourceReport:null};
      const reportWindow=employeeSourceWindow(month,period.from,population.cutoff);
      const groups=new Map();
      for(const e of population.employees){const key=`${e.from}:${e.to}`;if(!groups.has(key))groups.set(key,{window:employeeSourceWindow(month,e.from,e.to),employeeIds:[]});groups.get(key).employeeIds.push(e.sibsId);}
      const rosterRows=await repo.roster(reportWindow),emailData=await repo.emails(reportWindow);
      const globalEmail=aggregateEmailEvidence(emailData,reportWindow);
      // Reuse only when the existing group filter would not discard any rows.
      // Preserve window-specific invalid-row diagnostics even for malformed inputs.
      const canReuseEmail=[emailData.current,emailData.observed].every(rows=>rows.every(r=>{const d=String(r.source_modified_on??'').slice(0,10);return !/^\d{4}-\d{2}-\d{2}$/.test(d)||(d>=reportWindow.from&&d<reportWindow.end);}));
      const reports=[];
      for(const group of groups.values())reports.push(await aggregateEmployeeSources(repo,{month,...batches.selection,coverageMode:"OBSERVED_PARTIAL",...group,candidateRows,rosterRows,emailData,...(canReuseEmail&&group.window.from===reportWindow.from&&group.window.end===reportWindow.end?{emailEvidence:globalEmail}:{})}));
      const sourceReport={...reports[0],period,reportWindow,windowedSources:true,employees:reports.flatMap(r=>r.employees),candidateRosterCount:rosterRows.length,emailDiagnostics:{currentCases:globalEmail.current.total,observedCases:globalEmail.observed.total,currentConflicts:globalEmail.current.conflicts,observedConflicts:globalEmail.observed.conflicts,currentUnmapped:globalEmail.current.unmapped,observedUnmapped:globalEmail.observed.unmapped,invalidRows:globalEmail.invalid},windowDiagnostics:{groups:groups.size,fullMonthEmployees:population.employees.filter(e=>e.from===period.from&&e.to===period.last).length,partialWindowEmployees:population.employees.filter(e=>e.from!==period.from||e.to!==period.last).length}};
      return {population,batches,sourceReport};
    }));
    const {population,batches,sourceReport}=captured;
    const metadata={methodology:functional?'US_VISA_EMPLOYEE_KPI_FUNCTIONAL_V2':'US_VISA_EMPLOYEE_KPI_PHASE8F5_DYNAMIC_V1',period,reportWindow:employeeSourceWindow(month,period.from,population.cutoff),asOfManilaDate:today,startedAt:started.toISOString(),officialPublicationAllowed:false,storage:'NONE',population:{...population,employees:population.employees.length},batchDiscovery:batches,configuration:structuredClone({summary:config.summaryConfig,scoring:config.scoringConfig,fieldMappings:config.fieldMappings}),limitations:['Automatically selected ledger entries are unreviewed candidates, not historical roster or Task Order proof. All complete scores are reference-only pending review.','Finalized batches are evaluated individually. Invalid and conflicting employee coverage is isolated. Observed platform subtotals are reference-only when applicability or coverage is unverified; no automatic zero assertions.','Current month is limited to Manila today. Operational and workforce evidence use the same inclusive employee eligibility dates; indivisible straddling periods are withheld, not prorated.',functional?'Live available-evidence reference policy: standard 8-hour schedule candidate for 8–9h span without usable breaks; bounded Kronos decimal-hour candidates; classified-day attendance and paired-day tardiness. Observed incomplete operational inputs can produce reference-only scores; no official publication or incentives.':'Runtime uses shared WoW attendance and Attendance Sheet schedules with bulk leave retrieval. Scheduled paid duration can be derived from validated schedule break timestamps; numeric actual/break/OT candidates still require verified units and mappings. Completed verified intervals and strictly covered no-shows may support reference-only attendance independently of paid durations. Efficiency requires verified regular and reference OT totals, compatible observed phone coverage and worked-date coverage; eligible observed results are reference-only. HeroDash Activity retains valid observed elapsed durations with unverified timezone as partial evidence; interval conflicts and possible export truncation prevent compatible phone coverage. WFM reconciliation remains pending. No permanent results or publication.']};
    if(!sourceReport)return {...metadata,status:'NO_ELIGIBLE_CANDIDATES',completedAt:now().toISOString(),summary:null,kpi:null};
    const workforce=await loadWorkforce(population.employees,()=>collectSharedWorkforce?collectSharedWorkforce({month,employees:population.employees,employeeNames:population.employeeNames,fieldMappings:config.fieldMappings,forceRefresh,asOfManilaDate:today,functional}):collectWorkforce(month,population.employees,request,config));
    const summary=calculateEmployeeSummary({sourceReport,timesheetReport:workforce,config:config.summaryConfig,functional});
    // Preserve original calculation contracts; explicitly tell Phase 5 that
    // automatic candidates have not been independently reviewed.
    for(const e of summary.employees){e.employeeName=population.employeeNames[e.sibsId]??null;if(!e.issues.some(i=>i.code==='ROSTER_CANDIDATE_UNVERIFIED'))e.issues.push({code:'ROSTER_CANDIDATE_UNVERIFIED',metric:'employee',detail:'Automatic ledger candidate; historical eligibility and Task Order not independently reviewed.'});}
    const kpi=calculateEmployeeKpi({summaryReport:summary,config:config.scoringConfig,functional});
    const workforceCoverage=workforce.employees.map(e=>({sibsId:e.sibsId,coverage:e.coverage,issues:e.issues,unmatchedAttendanceDays:e.unmatchedAttendanceDays}));
    return {...metadata,status:'PROVISIONAL_DYNAMIC_REPORT',completedAt:now().toISOString(),workforceCoverage,workforceDiagnostics:workforce.diagnostics??null,windowDiagnostics:sourceReport.windowDiagnostics,summary,kpi};
  }};
}

// Runtime composition uses existing pools and shared authenticated API client.
// Lazy imports keep fixture-only tests independent from environment credentials.
export async function createRuntimeEmployeeKpiReportService(options={}){
  const config=validateOptions(options);
  const {pmsDb,pmsTables,PMS_DB_NAME,dbTable}=await import('../../../../config/db.js');
  const [{attendanceDatePartitions,getKronosOptimizedAttendanceEmployeeDayRows},{getKronosAttendanceSheetScheduleData},{getKronosUsVisaLeaveRows}]=await Promise.all([import('../../../../repositories/kronos/kronosTrackerRepository.js'),import('../../../../repositories/kronos/kronosAttendanceRepository.js'),import('../../../../repositories/kronos/kronosLeaveManagementRepository.js')]);
  const collectSharedWorkforce=createSharedEmployeeTimesheetCollector({attendancePartitions:attendanceDatePartitions,fetchAttendance:getKronosOptimizedAttendanceEmployeeDayRows,fetchSchedules:getKronosAttendanceSheetScheduleData,fetchLeave:getKronosUsVisaLeaveRows});
  return createEmployeeKpiReportService({options:config,collectSharedWorkforce,functional:true,withSnapshot:work=>withEmployeeKpiReadSnapshot(pmsDb,pmsTables,dbTable(PMS_DB_NAME,'us_visa_email_case_versions'),work)});
}
