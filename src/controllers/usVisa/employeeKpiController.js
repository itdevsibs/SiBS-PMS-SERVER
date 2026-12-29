import {isManagementViewer, managementAccess, managementDateAllowed, managementMonthAllowed} from '../../services/usVisa/usVisaManagementAuthorization.js';
// Phase 7D: privileged employee-level reporting, never expose the internal cache wholesale.
import {createRuntimeCachedEmployeeKpiReportService} from '../../services/kpi/usVisa/employeeKpi/employeeKpiCachedReportService.js';
import {employeeKpiManilaDate} from '../../services/cache/employeeKpiCacheService.js';

import {calculateEmployeeIncentives,readIncentiveEvidence} from '../../services/kpi/usVisa/employeeKpi/employeeIncentiveService.js';

import {monthlyPeriod,employeeSourceWindow} from '../../services/kpi/usVisa/employeeKpi/employeeSourceAggregationService.js';
import {validateDailyDate} from '../../services/kpi/usVisa/employeeKpi/employeeDailyReportService.js';

const failure=(code,status=400)=>Object.assign(new Error(code),{code,status});
const own=(o,k)=>Object.hasOwn(o,k);
const allowedRoles=new Set([6,7,9]);
const refreshRoles=new Set([7,9]);
const incentiveRoles=new Set([6,7,9]);
const scopedRoles=new Set([5,6,7,8,9]);
const managementRoles=new Set([5,8]);
const managementOperationalMetrics=Object.freeze({
  calls:['handledCalls','callHandlingSeconds','generalAhtSeconds','documentedCalls','documentedHandlingSeconds','documentedAhtSeconds'],
  emails:['handledEmails','emailHandlingSeconds'],
  chats:['handledChats','chatHandlingSeconds'],
  occupancy:['totalWorkSeconds','availableIdleSeconds','trueAvailableSeconds','shrinkageSeconds','occupancyRatio','utilizationRatio','finalOccupancyRatio'],
});
const teamOptions=scope=>(scope.teamLeaderUids??[]).map(uid=>({uid,name:scope.teamLeaderOptions?.find(t=>t.uid===uid)?.name??null}));
const publicErrors={FUTURE_REPORT_DATE:[400,'The reporting date cannot be in the future.'],FUTURE_REPORT_MONTH:[400,'The reporting month cannot be in the future.'],EMPLOYEE_KPI_CACHE_INVALIDATED:[409,'Source data changed during calculation. Retry the report.'],INVALID_OR_STALE_EMPLOYEE_KPI_CACHE_KEY:[409,'Reporting date changed. Retry the report.'],EMPLOYEE_KPI_CACHE_BUSY:[503,'Report calculation capacity is busy. Retry shortly.'],EMPLOYEE_POPULATION_LIMIT_EXCEEDED:[503,'The report population exceeds the configured calculation limit.'],BATCH_SELECTION_LIMIT_EXCEEDED:[503,'The report source selection exceeds the configured limit.'],INVALID_REQUEST:[400,'Invalid report parameters.'],EMPLOYEE_NOT_FOUND:[404,'Employee not found in the report population.'],JSON_REQUIRED:[415,'Send refresh parameters as application/json.'],ACCESS_DENIED:[403,'Employee KPI access denied.']};
// Current verified hierarchy authorizes coaching history within verified employment dates.
function managementReportScope(req,p,sibsId=null){
  if(!isManagementViewer(req.user)){if(p.teamLeader)invalid();return null;}
  const scope=req.usVisaManagementScope;
  if(!scope||scope.accessValue!==managementAccess(req.user)||!Array.isArray(scope.agentUids)||!Array.isArray(scope.taskOrderIds)||!Array.isArray(scope.assignments))throw failure('ACCESS_DENIED',403);
  if(sibsId!==null&&!scope.assignments.some(a=>a.employeeUid===sibsId&&(p.date?managementDateAllowed(scope,a,p.date):managementMonthAllowed(scope,a,p.month))))throw failure('ACCESS_DENIED',403);
  if(p.taskOrder&&!scope.taskOrderIds.includes(p.taskOrder))throw failure('ACCESS_DENIED',403);
  if(p.teamLeader&&(scope.accessValue!==5||!scope.teamLeaderUids?.includes(p.teamLeader)))throw failure('ACCESS_DENIED',403);
  const assignments=scope.assignments.filter(a=>(!p.taskOrder||a.taskOrderId===p.taskOrder)&&(!p.teamLeader||a.teamLeaderUid===p.teamLeader)&&(p.date?managementDateAllowed(scope,a,p.date):managementMonthAllowed(scope,a,p.month)));
  return {...scope,assignments,agentUids:assignments.map(a=>a.employeeUid)};
}
const allowedScopedRow=(scope,row,p)=>!scope||(scope.agentUids.includes(row.sibsId)&&scope.taskOrderIds.includes(row.taskOrder)&&scope.assignments.some(a=>a.employeeUid===row.sibsId&&a.taskOrderId===row.taskOrder&&(p.date?managementDateAllowed(scope,a,p.date):managementMonthAllowed(scope,a,p.month))));
// Monthly calculation already clips eligible windows. Require cached summary's dates to agree with current authorization before disclosure.
const allowedScopedSummary=(scope,row,p)=>allowedScopedRow(scope,row,p)&&(!scope||(p.date?row.eligibility?.from===p.date&&row.eligibility?.to===p.date:scope.assignments.some(a=>a.employeeUid===row.sibsId&&row.eligibility?.from>=a.joinDate&&row.eligibility?.from>=p.month+'-01'&&row.eligibility?.to<=scope.today&&row.eligibility?.to?.slice(0,7)===p.month&&row.eligibility?.from<=row.eligibility?.to&&(!a.departureDate||row.eligibility.to<=a.departureDate))));
// A management response must never combine a score with a different eligibility window.
const sameEligibility=(k,s)=>Boolean(s&&k.sibsId===s.sibsId&&k.taskOrder===s.taskOrder&&k.eligibility?.from===s.eligibility?.from&&k.eligibility?.to===s.eligibility?.to);
function assertScopedSnapshot(result,p,history=false){
  const d=result?.data;
  if(d?.period?.month!==p.month||(history?d.reportMode!=='DAILY_HISTORY'||d.reportDate!==null:p.date?d.reportMode!=='DAILY'||d.reportDate!==p.date:['DAILY','DAILY_HISTORY'].includes(d.reportMode)))throw failure('INVALID_OR_STALE_EMPLOYEE_KPI_CACHE_KEY',409);
}
function emptyScopedList(scope,p,kind){
  const period=monthlyPeriod(p.month),last=p.date??(period.last<scope.today?period.last:scope.today);
  return {period,reportWindow:employeeSourceWindow(p.month,p.date??period.from,last),...(p.date?{reportMode:'DAILY',reportDate:p.date}:{}),asOfManilaDate:scope.today,status:'NO_ELIGIBLE_CANDIDATES',officialPublicationAllowed:false,storage:'NONE',cache:{calculatedAt:null},data:{...pageRows([],p,kind),...(!p.date?{rankingBasis:'AUTHORIZED_POPULATION_NO_RANK'}:{}),...(scope.accessValue===5?{teamLeaders:scope.teamLeaderUids??[],teamLeaderOptions:teamOptions(scope)}:{}),units:null,configuration:null,limitations:['No eligible employees in the verified management scope.']}};
}
const managedScore=(scope,e,s)=>({...scoreRow(e,s),...(scope?{provisionalRank:null}:{})});
const scopedMeta=(r,scope)=>scope?{...meta(r),status:'PROVISIONAL_DYNAMIC_REPORT',cache:{calculatedAt:r.cache?.calculatedAt??null}}:meta(r);
// Keep the existing numeric values, but omit raw source/attendance evidence and account-wide metadata.
function managementDetail(s,k){
  const metricEvidence=Object.fromEntries(Object.entries(s.metricEvidence??{}).map(([key,e])=>[key,{status:e.status,basis:e.basis,...(e.referenceOnly===true?{referenceOnly:true}:{})}]));
  const timesheetEvidence=null; // explicitly withheld, not an empty timesheet
  const components=Object.fromEntries(Object.entries(k.components??{}).map(([key,c])=>[key,{points:c.points,maxPoints:c.maxPoints,status:c.status,reason:c.reason,formula:c.formula,inputs:Object.fromEntries(Object.entries(c.inputs??{}).map(([name,input])=>[name,{value:input.value}]))}]));
  return {evidenceRestricted:true,summary:{...summaryRow(s),metricEvidence,timesheetEvidence,sourceEvidence:null},kpi:{...scoreRow(k,s),provisionalRank:null,components}};
}
const noStore=res=>{res.set('Cache-Control','private, no-store');res.set('Vary','Cookie, Authorization, Origin');};
// Existing WFM/Super Admin configuration policy; no generic performance viewer access.
function requirePrivilegedEmployeeReport(req,res,next,roles){
  noStore(res);
  const u=req.user;
  const claim=u?.adminAccess??u?.admin_access;
  const role=typeof claim==='number'||typeof claim==='string'&&/^\d+$/.test(claim)?Number(claim):0;
  if(!u||u.tokenType!=='admin'||!['admin','bearer'].includes(u.tokenSource)||!roles.has(role)){return res.status(403).json({success:false,code:'ACCESS_DENIED',message:publicErrors.ACCESS_DENIED[1]});}
  return next();
}
export function requireEmployeeKpiRefreshAccess(req,res,next){return requirePrivilegedEmployeeReport(req,res,next,refreshRoles);}
export function requireEmployeeKpiAccess(req,res,next){return requirePrivilegedEmployeeReport(req,res,next,allowedRoles);}
export function requireScopedEmployeeKpiAccess(req,res,next){return requirePrivilegedEmployeeReport(req,res,next,scopedRoles);}
export function requireManagementOperationalAccess(req,res,next){return requirePrivilegedEmployeeReport(req,res,next,managementRoles);}
export function requireEmployeeIncentiveAccess(req,res,next){return requirePrivilegedEmployeeReport(req,res,next,incentiveRoles);}
const invalid=()=>{throw failure('INVALID_REQUEST');};
function scalar(v){if(typeof v!=='string'&&typeof v!=='number')invalid();return String(v);}
function integer(v,min,max){const s=scalar(v);if(!/^\d+$/.test(s)||s.length>10)invalid();const n=Number(s);if(!Number.isSafeInteger(n)||n<min||n>max)invalid();return n;}
function only(input,keys){if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!keys.includes(k)))invalid();}
const sorts={summary:new Set(['sibsId','employeeName','taskOrder','handledCalls','handledEmails','handledChats','occupancyRatio','utilizationRatio','attendanceRatio','efficiencyRatio','documentedAhtSeconds']),kpi:new Set(['sibsId','employeeName','taskOrder','totalPoints','provisionalRank','classification']),incentives:new Set(['sibsId','employeeName','taskOrder','totalPoints','tierAmount','estimatedAmount','eligibility'])};
function parameters(input,kind,now){
  const list=kind==='summary'||kind==='kpi'||kind==='incentives';
  const dailyAllowed=kind!=='incentives'&&kind!=='history';
  const dailyKeys=dailyAllowed?['date']:[];
  const dailyFilters=['dailyStatus','calculationStatus','classification'];
  only(input,list?['year','month',...dailyKeys,...(dailyAllowed?dailyFilters:[]),'taskOrder','search','page','pageSize','sortBy','sortDir',...(kind==='incentives'?['eligibility']:[]),...(['kpi','summary'].includes(kind)?['teamLeader']:[])]:['year','month',...dailyKeys]);
  const today=employeeKpiManilaDate(now());
  const date=own(input,'date')?validateDailyDate(input.date,today):null;
  if(date&&(own(input,'year')||own(input,'month')))invalid();
  const y=date?Number(date.slice(0,4)):own(input,'year')?integer(input.year,2000,2099):Number(today.slice(0,4));
  const m=date?Number(date.slice(5,7)):own(input,'month')?integer(input.month,1,12):Number(today.slice(5,7));
  if(own(input,'year')!==own(input,'month'))invalid();
  const month=`${y}-${String(m).padStart(2,'0')}`;
  if(month>today.slice(0,7))throw failure('FUTURE_REPORT_MONTH');
  if(!list)return {month,...(date?{date}:{})};
  if(!date&&(own(input,'dailyStatus')||(kind!=='kpi'&&dailyFilters.some(k=>own(input,k)))))invalid();
  const filters={};
  for(const [key,values] of Object.entries({dailyStatus:['PRESENT','ABSENT','LEAVE','REST_DAY','RDOT','IN_PROGRESS','UNRESOLVED'],calculationStatus:['COMPLETE','INCOMPLETE','IN_PROGRESS','NOT_APPLICABLE'],classification:['VS','S','U']}))if(own(input,key)){
    const v=scalar(input[key]);if(!['ALL',...values].includes(v)||kind==='summary'&&key!=='dailyStatus')invalid();if(!date&&key==='calculationStatus'&&!['ALL','COMPLETE','INCOMPLETE'].includes(v))invalid();if(v!=='ALL')filters[key]=v;
  }
  let taskOrder=null,search='';
  if(own(input,'taskOrder')){const s=scalar(input.taskOrder).trim().toUpperCase();if(s!=='ALL'){const match=s.match(/^TO\s*(\d{1,9})$/);if(!match||Number(match[1])<1)invalid();taskOrder=`TO${Number(match[1])}`;}}
  if(own(input,'search')){if(typeof input.search!=='string'||input.search.length>100||/[\x00-\x1f\x7f]/.test(input.search))invalid();search=input.search.trim().toLowerCase();}
  const eligibility=kind==='incentives'&&own(input,'eligibility')?scalar(input.eligibility):'ALL';
  if(!['ALL','QUALIFIED','NOT_QUALIFIED','PENDING_VERIFICATION'].includes(eligibility))invalid();
  const sortBy=own(input,'sortBy')?scalar(input.sortBy):(kind==='summary'?'employeeName':'totalPoints');
  const sortDir=own(input,'sortDir')?scalar(input.sortDir):(kind==='summary'?'asc':'desc');
  if(!sorts[kind].has(sortBy)||!['asc','desc'].includes(sortDir))invalid();
  const teamLeader=own(input,'teamLeader')?scalar(input.teamLeader):null;
  if(teamLeader!==null&&!/^\d{1,15}$/.test(teamLeader))invalid();
  return {month,...(date?{date}:{}),...filters,taskOrder,search,eligibility,teamLeader,page:own(input,'page')?integer(input.page,1,10000):1,pageSize:own(input,'pageSize')?integer(input.pageSize,1,100):25,sortBy,sortDir};
}
const id=v=>{if(typeof v!=='string'||! /^(?:SIB-)?\d{1,15}$/i.test(v))invalid();return v.replace(/^SIB-/i,'');};
const countOrNull=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const safeCoverageCode=v=>typeof v==='string'&&/^[A-Z0-9_]{1,100}$/.test(v)?v:null;
const issueList=issues=>(issues??[]).map(i=>typeof i==='string'?i:{code:i.code,metric:i.metric});
const summaryRow=e=>({sibsId:e.sibsId,employeeName:e.employeeName??null,taskOrder:e.taskOrder,eligibility:e.eligibility,status:e.status,...(e.dailyStatus?{dailyStatus:e.dailyStatus,dailyScheduleMode:e.dailyScheduleMode}:{}),metrics:e.metrics,issues:issueList(e.issues)});
const scoreCoverage=e=>{const available=Object.values(e.components??{}).filter(c=>Number.isFinite(c.points));return {availableComponents:available.length,availableWeight:available.reduce((n,c)=>n+c.maxPoints,0),subtotalPoints:available.length?available.reduce((n,c)=>n+c.points,0):null};};
const scoreRow=(e,summary)=>({sibsId:e.sibsId,employeeName:summary?.employeeName??null,actuals:Object.fromEntries(['qaScoreRatio','documentedAhtSeconds','efficiencyRatio','attendanceRatio','tardinessSeconds','scheduledSeconds','handledCalls','qaAuditCount'].map(k=>[k,summary?.metrics?.[k]??null])),taskOrder:e.taskOrder,eligibility:e.eligibility,status:e.status,...scoreCoverage(e),...(e.dailyStatus?{dailyStatus:e.dailyStatus,dailyScheduleMode:e.dailyScheduleMode,availableComponents:e.availableComponents,availableWeight:e.availableWeight,subtotalPoints:e.subtotalPoints}:{}),totalPoints:e.totalPoints,classification:e.classification,referenceClassification:e.referenceClassification,provisionalRank:e.provisionalRank,officialScore:null,components:Object.fromEntries(Object.entries(e.components??{}).map(([k,v])=>[k,{points:v.points,maxPoints:v.maxPoints,status:v.status,reason:v.reason}])),issues:issueList([...(e.issues??[]),...(summary?.issues??[]).filter(i=>i?.code==='EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY'&&!(e.issues??[]).some(x=>x?.code===i.code))])});
const meta=({data,cache})=>({period:data.period,...(data.reportMode?{reportMode:data.reportMode,reportDate:data.reportDate}:{}),...(data.reportWindow?{reportWindow:data.reportWindow}:{}),asOfManilaDate:data.asOfManilaDate,status:data.status,methodology:data.methodology,storage:data.storage,officialPublicationAllowed:false,cache});
function pageRows(rows,p,kind=null){
  const calcStatus=r=>Number.isFinite(r.totalPoints)?'COMPLETE':r.status;
  const classificationLabel={VS:'Very Satisfactory',S:'Satisfactory',U:'Unsatisfactory'}[p.classification];
  const filtered=rows.filter(r=>(!p.dailyStatus||r.dailyStatus===p.dailyStatus)&&(!p.calculationStatus||calcStatus(r)===p.calculationStatus)&&(!p.classification||r.referenceClassification===classificationLabel||r.classification===classificationLabel)&&(!p.eligibility||p.eligibility==='ALL'||r.eligibility===p.eligibility)&&(!p.taskOrder||r.taskOrder===p.taskOrder)&&(!p.search||[r.sibsId,`SIB-${r.sibsId}`,r.employeeName??''].some(v=>v.toLowerCase().includes(p.search))));
  const value=r=>own(r,p.sortBy)?r[p.sortBy]:r.metrics?.[p.sortBy];
  filtered.sort((a,b)=>{const x=value(a),y=value(b);if(x==null||y==null){if(x==null&&y!=null)return 1;if(y==null&&x!=null)return -1;}else{const c=typeof x==='number'&&typeof y==='number'?x-y:String(x).localeCompare(String(y),'en',{sensitivity:'base'});if(c)return p.sortDir==='asc'?c:-c;}return a.sibsId.localeCompare(b.sibsId);});
  const dailyCounts=p.date?{evaluated:filtered.length,scheduled:filtered.filter(r=>r.dailyScheduleMode==='Working').length,workforceStatuses:Object.fromEntries([...new Set(filtered.map(r=>r.dailyStatus))].map(k=>[k,filtered.filter(r=>r.dailyStatus===k).length])),...(kind==='kpi'?{complete:filtered.filter(r=>Number.isFinite(r.totalPoints)).length,tiers:Object.fromEntries(Object.entries({VS:'Very Satisfactory',S:'Satisfactory',U:'Unsatisfactory'}).map(([key,label])=>[key,filtered.filter(r=>Number.isFinite(r.totalPoints)&&(r.referenceClassification===label||r.classification===label)).length])),incomplete:filtered.filter(r=>r.status==='INCOMPLETE').length,inProgress:filtered.filter(r=>r.status==='IN_PROGRESS').length,notApplicable:filtered.filter(r=>r.status==='NOT_APPLICABLE').length,averageKpi:filtered.some(r=>Number.isFinite(r.totalPoints))?filtered.filter(r=>Number.isFinite(r.totalPoints)).reduce((n,r)=>n+r.totalPoints,0)/filtered.filter(r=>Number.isFinite(r.totalPoints)).length:null}: {})}:null;
  const scoreCounts=kind==='kpi'?{total:filtered.length,tiers:Object.fromEntries(Object.entries({VS:'Very Satisfactory',S:'Satisfactory',U:'Unsatisfactory'}).map(([key,label])=>[key,filtered.filter(r=>Number.isFinite(r.totalPoints)&&r.referenceClassification===label).length])),incomplete:filtered.filter(r=>r.status==='INCOMPLETE').length,referenceOnly:filtered.filter(r=>r.status==='REFERENCE_ONLY').length}:null;
  return {...(scoreCounts?{scoreCounts}:{}),...(dailyCounts?{dailyCounts}:{}),employees:filtered.slice((p.page-1)*p.pageSize,p.page*p.pageSize),pagination:{page:p.page,pageSize:p.pageSize,total:filtered.length,totalPages:Math.ceil(filtered.length/p.pageSize)},taskOrders:[...new Set(rows.map(r=>r.taskOrder))].sort(),rankingBasis:p.date?'DAILY_REFERENCE_MONITORING_NO_RANK':'FULL_CALCULATED_POPULATION_NOT_FILTERED'};
}
// Aggregate-only diagnostics: no excluded employee identities or raw Kronos fields.
const exclusionReasons=new Set(['INVALID_EMPLOYEE_ID','DUPLICATE_LEDGER_IDENTITY','UNVERIFIED_AGENT_IDENTITY_OR_ROLE','CONFLICTING_KRONOS_EMPLOYEE_ID','UNVERIFIED_TASK_ORDER','UNVERIFIED_EMPLOYMENT_DATES','UNVERIFIED_ACCOUNT_MEMBERSHIP_FOR_PERIOD','OUTSIDE_ELIGIBILITY_WINDOW']);
function coverageDiagnostics(d){
  const exclusions=new Map();
  for(const row of d.population.excluded??[]){const reason=exclusionReasons.has(row.reason)?row.reason:'OTHER';exclusions.set(reason,(exclusions.get(reason)??0)+1);}
  const rows=d.summary?.employees??[], scores=d.kpi?.employees??[];
  const sourceReaders={
    fusecomOccupancy:s=>s.occupancy?.FUSECOM, fusenetOccupancy:s=>s.occupancy?.FUSENET, herodashOccupancy:s=>s.occupancy?.HERODASH,
    herodashPerformance:s=>s.heroDashPerformance, herodashActivity:s=>s.heroDashActivity, documentedCalls:s=>s.documentedCalls,
    fusecomChats:s=>s.chats?.FUSECOM, fusenetChats:s=>s.chats?.FUSENET, herodashChats:s=>s.chats?.HERODASH, quality:s=>s.quality,
    emails:s=>s.emails?{status:Number.isFinite(s.emails.observedHistoricalCandidateCount)?'OBSERVED':'NO_ROWS'}:null
  };
  const operationalCoverage=Object.fromEntries(Object.entries(sourceReaders).map(([key,read])=>{
    const counts={observed:0,noRows:0,reviewRequired:0,unreported:0};
    for(const row of rows){const status=row.sourceEvidence?read(row.sourceEvidence)?.status:null;
      if(status==='OBSERVED')counts.observed++;else if(status==='NO_ROWS')counts.noRows++;else if(['INCOMPLETE','AMBIGUOUS_COVERAGE'].includes(status))counts.reviewRequired++;else counts.unreported++;
    }
    return [key,counts];
  }));
  const heroDashActivityDiagnostics={evaluated:rows.length,observedStateRows:0,excludedStateRows:0,excludedNonStateRows:0,employeesWithObservedStateRows:0,qualityCounts:{},exclusionReasons:{},issues:{},possibleTruncationBatchIds:[]};
  const truncation=new Set();
  for(const row of rows){const a=row.sourceEvidence?.heroDashActivity;if(!a)continue;
    heroDashActivityDiagnostics.observedStateRows+=a.stateRows??0;
    heroDashActivityDiagnostics.excludedStateRows+=a.excludedInvalidStateRows??0;
    heroDashActivityDiagnostics.excludedNonStateRows+=a.excludedNonStateRows??0;
    if(a.stateRows>0)heroDashActivityDiagnostics.employeesWithObservedStateRows++;
    for(const k of ['qualityCounts','exclusionReasons'])for(const [reason,n] of Object.entries(a[k]??{}))heroDashActivityDiagnostics[k][reason]=(heroDashActivityDiagnostics[k][reason]??0)+n;
    for(const reason of a.issues??[])heroDashActivityDiagnostics.issues[reason]=(heroDashActivityDiagnostics.issues[reason]??0)+1;
    for(const id of a.possibleTruncationBatchIds??[])truncation.add(id);
  }
  heroDashActivityDiagnostics.possibleTruncationBatchIds=[...truncation].sort();
  const efficiencyCoverage={evaluated:rows.length,referenceOnly:0,unavailable:0,unreported:0,reasons:{},warnings:{}};
  for(const row of rows){const evidence=row.metricEvidence?.efficiencyRatio?.efficiencyCoverage;
    if(evidence?.status==='REFERENCE_ONLY'){efficiencyCoverage.referenceOnly++;for(const warning of evidence.warnings??[])efficiencyCoverage.warnings[warning]=(efficiencyCoverage.warnings[warning]??0)+1;}
    else if(evidence?.status==='UNAVAILABLE'){efficiencyCoverage.unavailable++;for(const reason of evidence.reasons)efficiencyCoverage.reasons[reason]=(efficiencyCoverage.reasons[reason]??0)+1;}
    else efficiencyCoverage.unreported++;
  }
  if(!Object.keys(efficiencyCoverage.warnings).length)delete efficiencyCoverage.warnings;
  return {heroDashActivityDiagnostics,efficiencyCoverage,exclusionReasons:[...exclusions].sort(([a],[b])=>a.localeCompare(b)).map(([reason,count])=>({reason,count})),
    operationalCoverage, evaluatedEmployeeCount:rows.length,
    scoreCoverage:{evaluated:scores.length,numerical:scores.filter(s=>Number.isFinite(s.totalPoints)).length,provisional:scores.filter(s=>s.status==='PROVISIONAL_CANDIDATE').length,referenceOnly:scores.filter(s=>s.status==='REFERENCE_ONLY').length,incomplete:scores.filter(s=>s.status==='INCOMPLETE').length},
    configuredWorkforceFields:Object.keys(d.configuration?.fieldMappings??{})};
}
let runtimePromise;
function runtime(){
  // Only server-side configuration; never allow a client to choose mappings/weights.
  if(!runtimePromise)runtimePromise=Promise.resolve().then(()=>createRuntimeCachedEmployeeKpiReportService(process.env.EMPLOYEE_KPI_RUNTIME_CONFIG_JSON?JSON.parse(process.env.EMPLOYEE_KPI_RUNTIME_CONFIG_JSON):{})).catch(e=>{runtimePromise=undefined;throw e;});
  return runtimePromise;
}
export function createEmployeeKpiHandlers({getService=runtime,now=Date.now,getIncentiveEvidence=readIncentiveEvidence,getIncentiveAmounts=()=>process.env.EMPLOYEE_INCENTIVE_AMOUNTS_JSON?JSON.parse(process.env.EMPLOYEE_INCENTIVE_AMOUNTS_JSON):{}}={}){
  const wrap=fn=>async(req,res)=>{noStore(res);try{return res.json({success:true,...await fn(req)});}catch(e){const found=own(publicErrors,e?.code)?publicErrors[e.code]:null;const status=found?.[0]??500;if(status===503)res.set('Retry-After','5');return res.status(status).json({success:false,code:found?e.code:'EMPLOYEE_KPI_REPORT_FAILED',message:found?.[1]??'Unable to retrieve the employee KPI report.'});}};
  const read=async (month,date=null)=>{const svc=await getService();return date?svc.readDaily(month,{date}):svc.read(month);};
  const list=kind=>wrap(async req=>{const p=parameters(req.query,kind,now),scope=managementReportScope(req,p);if(scope&&!scope.agentUids.length)return emptyScopedList(scope,p,kind);const result=await read(p.month,p.date),d=result.data;if(scope)assertScopedSnapshot(result,p);const summaries=(d.summary?.employees??[]).filter(e=>allowedScopedSummary(scope,e,p));const names=new Map(summaries.map(e=>[e.sibsId,e]));const rows=kind==='summary'?summaries.map(summaryRow):(d.kpi?.employees??[]).filter(e=>allowedScopedRow(scope,e,p)&&(!scope||sameEligibility(e,names.get(e.sibsId)))).map(e=>managedScore(scope,e,names.get(e.sibsId)));return {...scopedMeta(result,scope),data:{...pageRows(rows,p,kind),...(scope&&!p.date?{rankingBasis:"AUTHORIZED_POPULATION_NO_RANK"}:{}),...(scope?.accessValue===5?{teamLeaders:scope.teamLeaderUids??[],teamLeaderOptions:teamOptions(scope)}:{}),units:d[kind]?.units??null,configuration:d[kind]?.config??null,limitations:scope?['Current management scope; verified US Visa employment dates only.']:d.limitations??[]}};});
  // Coalesce concurrent refresh requests, avoid repeatedly invalidating in-flight work.
  const refreshing=new Map();
  return {
    summary:list('summary'),kpi:list('kpi'),
    managementOperational:wrap(async req=>{
      const kind=req.params.kind;
      if(!Object.hasOwn(managementOperationalMetrics,kind))invalid();
      // Do not accept period, source, employee or queue overrides; EOD is a single production day.
      const p=parameters(req.query,'summary',now);
      if(!p.date && kind!=='occupancy')invalid();
      if(p.dailyStatus||p.classification||p.calculationStatus)invalid();
      const keys=managementOperationalMetrics[kind];
      if(!['employeeName','sibsId','taskOrder',...keys].includes(p.sortBy))invalid();
      const scope=managementReportScope(req,p);
      if(!scope)throw failure('ACCESS_DENIED',403);
      // Empty scope: no report calculation and no global metadata.
      const result=scope.agentUids.length?await read(p.month,p.date):null;
      if(result)assertScopedSnapshot(result,p);
      const rows=(result?.data.summary?.employees??[]).filter(e=>allowedScopedSummary(scope,e,p)).map(e=>({
        sibsId:e.sibsId,employeeName:e.employeeName??null,taskOrder:e.taskOrder,
        metrics:Object.fromEntries(keys.map(k=>[k,typeof e.metrics?.[k]==='number'&&Number.isFinite(e.metrics[k])?e.metrics[k]:null])),
        // Only numeric evidence state; never raw imports, timestamps of other agents, batch ids or issues.
        reviewMetrics:keys.filter(k=>Number.isFinite(e.metrics?.[k])&&(e.metricEvidence?.[k]?.referenceOnly===true||['OBSERVED_PARTIAL','REFERENCE_ONLY','INCOMPLETE'].includes(e.metricEvidence?.[k]?.status))),
      }));
      const page=pageRows(rows,p);
      return {reportKind:kind,reportMonth:p.month,reportDate:p.date??null,data:{employees:page.employees,pagination:page.pagination,taskOrders:page.taskOrders,...(scope.accessValue===5?{teamLeaderOptions:teamOptions(scope)}:{})}};
    }),
    incentives:wrap(async req=>{const p=parameters(req.query,'incentives',now),r=await read(p.month,p.date);const a=calculateEmployeeIncentives(r.data,await getIncentiveEvidence(p.month),getIncentiveAmounts());return {...meta(r),payoutAllowed:false,data:{...pageRows(a.employees,p),counts:a.counts,taskOrderCoverage:a.taskOrderCoverage,qualificationCoverage:a.qualificationCoverage,policy:a.policy,evidenceStatus:a.evidenceStatus,limitations:['Reference estimates only; no payout or official publication.','Qualification evidence is reviewed externally; missing evidence is never treated as zero.','Account-level SLA, ERR and uptime gatekeepers are not evaluated.']}};}),
    employee:wrap(async req=>{const p=parameters(req.query,'detail',now),sibsId=id(req.params.sibsId),scope=managementReportScope(req,p,sibsId),r=await read(p.month,p.date);if(scope)assertScopedSnapshot(r,p);const s=r.data.summary?.employees.find(e=>e.sibsId===sibsId),k=r.data.kpi?.employees.find(e=>e.sibsId===sibsId);if(!s||!k||!allowedScopedSummary(scope,s,p)||!allowedScopedRow(scope,k,p)||(scope&&!sameEligibility(k,s)))throw failure('EMPLOYEE_NOT_FOUND');if(scope)return {...scopedMeta(r,scope),data:{configuration:r.data.kpi.config??null,...managementDetail(s,k)}};return {...meta(r),data:{configuration:r.data.kpi.config??null,summary:{...summaryRow(s),metricEvidence:s.metricEvidence,timesheetEvidence:s.timesheetEvidence,sourceEvidence:s.sourceEvidence},kpi:{...scoreRow(k,s),components:k.components}}};}),
    history:wrap(async req=>{const p=parameters(req.query,'history',now),sibsId=id(req.params.sibsId),scope=managementReportScope(req,p,sibsId),r=await (await getService()).readDaily(p.month,{sibsId});if(scope)assertScopedSnapshot(r,p,true);return {...scopedMeta(r,scope),data:{sibsId,days:r.data.history.map(d=>{const dp={...p,date:d.date};if(scope&&(!d.summary||!d.kpi||d.summary.sibsId!==sibsId||d.kpi.sibsId!==sibsId||!allowedScopedRow(scope,d.summary,dp)||!allowedScopedRow(scope,d.kpi,dp)||!sameEligibility(d.kpi,d.summary)||d.summary.eligibility?.from!==d.date||d.summary.eligibility?.to!==d.date))return {date:d.date,dailyStatus:'OUTSIDE_ELIGIBILITY_WINDOW',summary:null,kpi:null};return {date:d.date,dailyStatus:d.dailyStatus,summary:d.summary?summaryRow(d.summary):null,kpi:d.kpi?managedScore(scope,d.kpi,d.summary):null};}),limitations:scope?['Current management scope; verified US Visa employment dates only.']:r.data.limitations}};}),
    configuration:wrap(async req=>{only(req.query,[]);const c=(await getService()).getConfiguration();return {data:{summary:c.summaryConfig,scoring:c.scoringConfig,configuredWorkforceFields:Object.keys(c.fieldMappings),officialPublicationAllowed:false}};}),
    coverage:wrap(async req=>{const p=parameters(req.query,'coverage',now),r=await read(p.month,p.date),d=r.data;return {...meta(r),data:{...coverageDiagnostics(d),...(p.date?{workforceContext:'MONTHLY_ELIGIBILITY_CONTEXT',dailyStatuses:Object.fromEntries([...new Set((d.summary?.employees??[]).map(e=>e.dailyStatus))].map(k=>[k,d.summary.employees.filter(e=>e.dailyStatus===k).length]))}:{}),windowDiagnostics:d.windowDiagnostics??null,population:{candidateCount:d.population.employees,excludedCount:d.population.excluded?.length??0,reviewRequired:d.population.reviewRequired,basis:d.population.basis},batchDiscovery:d.batchDiscovery,workforce:(d.workforceCoverage??[]).map(e=>({sibsId:e.sibsId,coverage:Object.fromEntries(Object.entries(e.coverage).map(([k,v])=>[k,{status:v.status,rows:v.rows??null,...(safeCoverageCode(v.code)?{code:v.code}:{})}])),issues:issueList(e.issues)})),workforceRetrieval:d.workforceDiagnostics?{mode:'SHARED_KRONOS_WORKFORCE',attendancePartitions:(d.workforceDiagnostics.attendancePartitions??[]).map(p=>({dateFrom:p.dateFrom,dateTo:p.dateTo,status:p.status,requestCount:countOrNull(p.requestCount),cacheStatus:safeCoverageCode(p.cacheStatus)?p.cacheStatus:null,elapsedMs:countOrNull(p.elapsedMs)})),retrievalElapsedMs:countOrNull(d.workforceDiagnostics.retrievalElapsedMs),scheduleRequests:countOrNull(d.workforceDiagnostics.scheduleRequests),scheduleCacheHits:countOrNull(d.workforceDiagnostics.scheduleCacheHits),scheduleCacheMisses:countOrNull(d.workforceDiagnostics.scheduleCacheMisses),scheduleRetries:countOrNull(d.workforceDiagnostics.scheduleRetries),scheduleFailures:countOrNull(d.workforceDiagnostics.scheduleFailures),scheduleRemainingTtlMs:countOrNull(d.workforceDiagnostics.scheduleRemainingTtlMs),leaveCacheStatus:safeCoverageCode(d.workforceDiagnostics.leaveCacheStatus)?d.workforceDiagnostics.leaveCacheStatus:null,leaveRequests:countOrNull(d.workforceDiagnostics.leaveRequests),durationEvidence:d.workforceDiagnostics.durationEvidence??null,attendanceClassification:d.workforceDiagnostics.attendanceClassification??null}:null,metricCoverage:Object.fromEntries([...new Set((d.summary?.employees??[]).flatMap(e=>Object.keys(e.metrics)))].map(k=>{const rows=d.summary.employees;const available=rows.filter(e=>typeof e.metrics[k]==='number'&&Number.isFinite(e.metrics[k])).length;return [k,{available,unavailable:rows.length-available,observedPartial:rows.filter(e=>e.metricEvidence?.[k]?.status==='OBSERVED_PARTIAL').length}];})),emailDiagnostics:d.summary?.emailDiagnostics??null,sourceFreshness:d.cacheSourceFreshness??{},limitations:d.limitations??[]}};}),
    refresh:wrap(async req=>{only(req.query,[]);if(!req.is('application/json'))throw failure('JSON_REQUIRED',415);const p=parameters(req.body,'refresh',now);const key=p.date??p.month;let pending=refreshing.get(key);if(!pending){if(refreshing.size>=2)throw failure('EMPLOYEE_KPI_CACHE_BUSY',503);pending=Promise.resolve().then(async()=>{const svc=await getService();return p.date?svc.refreshDaily(p.month,p.date):svc.refresh(p.month);}).finally(()=>refreshing.delete(key));refreshing.set(key,pending);}const r=await pending;return {...meta(r),data:{employeeCount:r.data.summary?.employees.length??0}};})
  };
}
export const employeeKpiHandlers=createEmployeeKpiHandlers();
