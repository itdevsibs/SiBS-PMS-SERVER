// Date-specific reference monitoring. Monthly scores are never averaged or prorated.
import {monthlyPeriod,employeeSourceWindow,aggregateEmployeeSources} from './employeeSourceAggregationService.js';
import {dateOnly,aggregateCalculatedTimesheet} from './employeeTimesheetCalculationService.js';
import {calculateEmployeeSummary} from './employeeSummaryCalculationService.js';
import {calculateEmployeeKpi} from './employeeKpiScoringService.js';
const err=code=>Object.assign(Error(code),{code});
const iso=v=>dateOnly(v);
export function validateDailyDate(date,today){
  if(typeof date!=='string'||iso(date)!==date)throw err('INVALID_REQUEST');
  if(date>today)throw err('FUTURE_REPORT_DATE');
  return date;
}
const dateList=(from,to)=>{const ds=[];for(let t=Date.parse(from);t<=Date.parse(to);t+=86400000)ds.push(new Date(t).toISOString().slice(0,10));return ds;};
// History reads each source once, retaining the date of canonical records. No
// monthly call-count, distinct-count, QA or chat aggregate is allocated to days.
async function loadHistorySources(repo,window,employeeIds,selection){
  const q={...window,employeeIds,byDay:true}, data={};
  for(const [key,ids] of [['occupancy',selection.occupancyBatchIds],['performance',selection.performanceBatchIds],['activity'],['documented'],['chats'],['quality']])data[key]=await repo[key](q,ids);
  return Object.fromEntries(Object.entries(data).map(([key,rows])=>[key,async p=>rows.filter(r=>{
    if(key==='occupancy'||key==='performance'){
      const a=iso(r.coverage_from),b=iso(r.coverage_to);
      return !a||!b||(a<p.end&&b>=p.from); // straddlers retained for rejection by existing resolver
    }
    const d=iso(r.production_date);return d&&d>=p.from&&d<p.end;
  })]));
}
export function dailyWorkforceStatus(day,date,today,now){
  if(day?.mode==='Leave'||day?.finalTag==='Leave')return 'LEAVE';
  if(day?.mode==='Rest Day')return 'REST_DAY';
  if(day?.mode==='RDOT')return 'RDOT';
  if(day?.mode!=='Working')return 'UNRESOLVED';
  // Current production date is provisional. A completed shift can be scored;
  // previous overnight shifts may still be open. Manila wall clock is encoded as UTC.
  const wall=now.getTime()/1000+8*3600;
  const end=day?.source?.scheduledEndWallSeconds;
  if(Number.isFinite(end)?end>wall:date===today)return 'IN_PROGRESS';
  return day.finalTag==='Present'?'PRESENT':day.finalTag==='Absent'?'ABSENT':'UNRESOLVED';
}
function dailyCoverage(t,d){
  const s=d.source??{},knownLeave=['APPROVED_FULL_DAY','NO_APPROVED_LEAVE'].includes(s.leaveState);
  const scheduleFetched=Boolean(d.mode)&&!['MISSING_SCHEDULE_ROW','CONFLICTING_SCHEDULE_REVISION','SCHEDULE_REVISION_UNVERIFIED','SCHEDULE_IDENTITY_UNVERIFIED'].includes(s.scheduleResolution);
  const attendanceFetched=s.attendancePartitionStatus==='FETCHED'&&!s.attendanceConflict;
  return {
    schedule:{status:scheduleFetched?'FETCHED':'UNAVAILABLE',rows:s.scheduleRows??null,...(!scheduleFetched?{code:t.coverage?.schedule?.code??'DAILY_SCHEDULE_UNRESOLVED'}:{})},
    attendance:{status:attendanceFetched?'FETCHED':'UNAVAILABLE',rows:s.attendanceRows??null,...(!attendanceFetched?{code:s.attendanceConflict?'ATTENDANCE_DAY_CONFLICT':t.coverage?.attendance?.code??'DAILY_ATTENDANCE_UNRESOLVED'}:{})},
    leave:{status:knownLeave?'FETCHED':'UNAVAILABLE',rows:null,...(!knownLeave?{code:t.coverage?.leave?.code??'LEAVE_IDENTITY_OR_DATE_UNVERIFIED'}:{})}
  };
}
const unavailable=(component,reason)=>({...component,points:null,status:'UNAVAILABLE',reason});
export function projectDailyScore(score,status){
  const nonworking=['LEAVE','REST_DAY','RDOT'].includes(status),open=status==='IN_PROGRESS';
  const components=Object.fromEntries(Object.entries(score.components).map(([key,value])=>[key,nonworking?unavailable(value,'DAILY_NON_WORKING_DAY'):open&&['attendance','tardiness','efficiency'].includes(key)?unavailable(value,'DAILY_SHIFT_IN_PROGRESS'):value]));
  const available=Object.values(components).filter(c=>Number.isFinite(c.points));
  // Preserve the specific efficiency anomaly in the daily list projection.
  const issues=[...score.issues];
  if(!nonworking&&!open&&score.summaryIssues?.some(i=>i.code==='EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY'))issues.push({code:'EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY',metric:'efficiencyRatio'});
  return {...score,issues,components,dailyStatus:status,status:nonworking?'NOT_APPLICABLE':open?'IN_PROGRESS':score.status,totalPoints:nonworking||open?null:score.totalPoints,classification:nonworking||open?'Unverified':score.classification,referenceClassification:nonworking||open?null:score.referenceClassification,provisionalRank:null,availableComponents:available.length,availableWeight:available.reduce((n,c)=>n+c.maxPoints,0),subtotalPoints:available.length?available.reduce((n,c)=>n+c.points,0):null};
}
export async function calculateDailyReport({month,date=null,sibsId=null,today,started,config,withSnapshot,resolvePopulation,selectBatches,collectWorkforce,forceRefresh=false}){
  const period=monthlyPeriod(month),history=sibsId!==null;
  if((history&&date!==null)||(!history&&date===null)||history&&!/^\d{1,15}$/.test(sibsId))throw err('INVALID_REQUEST');
  if(date!==null){validateDailyDate(date,today);if(date.slice(0,7)!==month)throw err('INVALID_REQUEST');}
  if(period.from>today)throw err('FUTURE_REPORT_MONTH');
  const cutoff=period.last<today?period.last:today,reportWindow=employeeSourceWindow(month,date??period.from,date??cutoff);
  const dates=history?dateList(period.from,cutoff):[date];
  const captured=await withSnapshot(async repo=>{
    const population=resolvePopulation(await repo.populationCandidates(period),period,today);
    // Scope to eligible dates without narrowing the workforce context needed by
    // verified no-show and duplicate tracker checks. History is one employee only.
    if(!history)for(const e of population.employees)if(e.from>date||e.to<date)population.excluded.push({sibsId:e.sibsId,reason:'OUTSIDE_ELIGIBILITY_WINDOW'});
    population.employees=population.employees.filter(e=>history?e.sibsId===sibsId:e.from<=date&&e.to>=date);
    if(history&&!population.employees.length)throw err('EMPLOYEE_NOT_FOUND');
    if(population.employees.length>150)throw err('EMPLOYEE_POPULATION_LIMIT_EXCEEDED');
    const candidateRows=await repo.candidates(reportWindow),batches=selectBatches(candidateRows,reportWindow,reportWindow.last,{daily:true});
    if(!population.employees.length)return {population,batches,reports:[]};
    const rosterRows=await repo.roster(reportWindow),emailData=await repo.emails(reportWindow);
    const reader=history?await loadHistorySources(repo,reportWindow,[sibsId],batches.selection):repo;
    const reports=[];
    const byDate={current:new Map(),observed:new Map()},invalidEmail={current:[],observed:[]};
    if(history)for(const key of ['current','observed'])for(const row of emailData[key]){
      const d=String(row.source_modified_on??'').slice(0,10);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(d)){invalidEmail[key].push(row);continue;}
      if(!byDate[key].has(d))byDate[key].set(d,[]);byDate[key].get(d).push(row);
    }
    for(const day of dates){
      const ids=population.employees.filter(e=>e.from<=day&&e.to>=day).map(e=>e.sibsId);
      if(!ids.length){reports.push({date:day,sourceReport:null});continue;}
      const window=employeeSourceWindow(month,day,day);
      const r=await aggregateEmployeeSources(reader,{month,...batches.selection,coverageMode:'OBSERVED_PARTIAL',window,employeeIds:ids,candidateRows,rosterRows,emailData:history?Object.fromEntries(['current','observed'].map(k=>[k,[...(byDate[k].get(day)??[]),...invalidEmail[k]]])):emailData});
      reports.push({date:day,sourceReport:{...r,period,reportWindow:window,windowedSources:true,windowDiagnostics:{groups:1,fullMonthEmployees:0,partialWindowEmployees:ids.length}}});
    }
    return {population,batches,reports};
  });
  const {population,batches,reports}=captured;
  const meta={methodology:'US_VISA_EMPLOYEE_KPI_DAILY_V1',reportMode:history?'DAILY_HISTORY':'DAILY',reportDate:date,period,reportWindow,asOfManilaDate:today,startedAt:started.toISOString(),officialPublicationAllowed:false,storage:'NONE',population:{basis:population.basis,reviewRequired:true,employees:population.employees.length,excluded:population.excluded},batchDiscovery:batches,configuration:{summary:config.summaryConfig,scoring:config.scoringConfig,fieldMappings:config.fieldMappings},limitations:['Daily monitoring only. Monthly incentives and monthly calculations are independent.','Calendar-day operational dates and scheduled production-day workforce evidence; monthly-only source rows are not allocated. Missing QA and other evidence are not zero.','Unfinished shifts are in progress. Current-date completed shifts may have reference scores but source imports may still change. Rest days, approved leave and RDOT are excluded from daily scoring.','Workforce retrieval retains monthly context for neighboring-day and duplicate tracker checks. Historical roster and source coverage remain reference-only.']};
  if(!population.employees.length)return {...meta,status:'NO_ELIGIBLE_CANDIDATES',summary:null,kpi:null};
  const workforce=await collectWorkforce({month,employees:population.employees,employeeNames:population.employeeNames,fieldMappings:config.fieldMappings,forceRefresh,asOfManilaDate:today,functional:true,dailyContext:true,asOfWallSeconds:started.getTime()/1000+8*3600});
  const byId=new Map(workforce.employees.map(e=>[e.sibsId,e]));
  const results=reports.map(({date:day,sourceReport})=>{
    if(!sourceReport)return {date:day,dailyStatus:'OUTSIDE_ELIGIBILITY_WINDOW',summary:null,kpi:null};
    const statuses=new Map();
    const employees=sourceReport.employees.map(e=>{
      const t=byId.get(e.sibsId),d=t?.days.find(x=>x.workDate===day);
      if(!d)throw err('DAILY_WORKFORCE_EVIDENCE_MISSING');
      statuses.set(e.sibsId,dailyWorkforceStatus(d,day,today,started));
      return {...aggregateCalculatedTimesheet({month,employee:{sibsId:e.sibsId,taskOrder:t.taskOrder,from:day,to:day},daily:[d],functional:true}),coverage:dailyCoverage(t,d),unmatchedAttendanceDays:(t.unmatchedAttendanceDays??[]).filter(x=>x===day)};
    });
    const summary=calculateEmployeeSummary({sourceReport,timesheetReport:{...workforce,employees},config:config.summaryConfig,functional:true});
    for(const e of summary.employees){
      e.employeeName=population.employeeNames[e.sibsId]??null;e.dailyStatus=statuses.get(e.sibsId);e.dailyScheduleMode=e.timesheetEvidence.days[0].mode;
      e.issues.push({code:'ROSTER_CANDIDATE_UNVERIFIED',metric:'employee'});
      if(e.dailyStatus==='IN_PROGRESS')for(const key of ['attendanceRatio','tardinessSeconds','efficiencyRatio']){e.metrics[key]=null;e.metricEvidence[key]={status:'UNAVAILABLE',basis:'DAILY_SHIFT_IN_PROGRESS'};}
    }
    const kpi=calculateEmployeeKpi({summaryReport:summary,config:config.scoringConfig,functional:true});
    kpi.employees=kpi.employees.map(e=>({...projectDailyScore(e,statuses.get(e.sibsId)),dailyScheduleMode:byId.get(e.sibsId).days.find(d=>d.workDate===day).mode}));
    kpi.population={...kpi.population,rankedEmployees:0,referenceOnlyEmployees:kpi.employees.filter(e=>e.status==='REFERENCE_ONLY').length,incompleteEmployees:kpi.employees.filter(e=>e.status==='INCOMPLETE').length};
    return {date:day,summary,kpi,windowDiagnostics:sourceReport.windowDiagnostics,workforceCoverage:employees.map(e=>({sibsId:e.sibsId,coverage:e.coverage,issues:e.issues}))};
  });
  const diagnostics={...workforce.diagnostics}; // contextual retrieval, not daily totals
  delete diagnostics.durationEvidence;delete diagnostics.attendanceClassification;
  if(history)return {...meta,status:'PROVISIONAL_DYNAMIC_REPORT',history:results.map(r=>({date:r.date,dailyStatus:r.dailyStatus??r.kpi.employees[0].dailyStatus,summary:r.summary?.employees[0]??null,kpi:r.kpi?.employees[0]??null})),workforceDiagnostics:diagnostics};
  return {...meta,status:'PROVISIONAL_DYNAMIC_REPORT',...results[0],workforceDiagnostics:diagnostics};
}
