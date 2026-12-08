// Internal runtime wrapper; authorization and HTTP projection belong to Phase 7D.
import {employeeKpiCache,createEmployeeKpiCache,employeeKpiFingerprint,employeeKpiManilaDate} from '../../../cache/employeeKpiCacheService.js';
import {validateDailyDate} from './employeeDailyReportService.js';
import {monthlyPeriod} from './employeeSourceAggregationService.js';
import {createRuntimeEmployeeKpiReportService} from './employeeKpiReportService.js';
const version='US_VISA_EMPLOYEE_KPI_FUNCTIONAL_CACHE_V2';
// Only known deterministic evidence conflicts qualify for normal TTL. Unknown
// error codes, failed transport, pagination and unresolved candidates retry early.
const stableConflicts=new Set(['ATTENDANCE_DAY_CONFLICT','SCHEDULE_DAY_CONFLICT','HISTORICAL_LEAVE_ACCOUNT_COVERAGE_UNVERIFIED','LEAVE_IDENTITY_OR_DATE_UNVERIFIED']);
export function workforceCacheHealth(workforce){
  const missing=workforce.employees.flatMap(e=>Object.values(e.coverage).filter(c=>c.status!=='FETCHED'));
  return {degraded:missing.length>0,retryRecommended:missing.some(c=>!stableConflicts.has(c.code))};
}
const layerInfo=entry=>({loadedAt:entry.loadedAt,expiresAt:entry.expiresAt,statusAtBuild:entry.status,buildMs:entry.buildMs,degraded:entry.degraded,retryRecommended:entry.retryRecommended});
export function createCachedEmployeeKpiReportService({reportService,cache=createEmployeeKpiCache()}={}){
  if(typeof reportService?.calculate!=='function'||typeof reportService?.getConfiguration!=='function')throw Error('EMPLOYEE_KPI_REPORT_SERVICE_REQUIRED');
  const config=reportService.getConfiguration();
  const configId=employeeKpiFingerprint(config);
  const workforceConfigId=employeeKpiFingerprint(config.fieldMappings);
  async function read(month,forceRefresh=false){
    const period=monthlyPeriod(month),day=employeeKpiManilaDate(cache.now());
    if(period.from>day)throw Object.assign(Error('FUTURE_REPORT_MONTH'),{code:'FUTURE_REPORT_MONTH'});
    const base={month,day};
    const result=await cache.read('report',{...base,identity:`${version}:${configId}`},async assertCurrent=>{
      let deadline=Infinity,degraded=false,retryRecommended=false;const layers={};
      const report=await reportService.calculate(month,{
        forceRefresh,
        loadOperational:async loader=>{
          assertCurrent();const entry=await cache.read('operational',{...base,identity:version},async()=>{const data=await loader();return {data,degraded:!data.sourceReport};});assertCurrent();
          deadline=Math.min(deadline,entry.expiresAt);degraded ||= entry.degraded;retryRecommended ||= entry.retryRecommended;layers.operational=layerInfo(entry);return entry.data;
        },
        loadWorkforce:async(employees,loader)=>{
          assertCurrent();const identity=`${version}:${workforceConfigId}:${employeeKpiFingerprint(employees)}`;
          const entry=await cache.read('workforce',{...base,identity},async()=>{const data=await loader();const ttl=data.diagnostics?.scheduleRemainingTtlMs;return {data,...workforceCacheHealth(data),...(Number.isFinite(ttl)&&ttl>=0?{expiresAt:cache.now()+ttl}:{})};});assertCurrent();
          deadline=Math.min(deadline,entry.expiresAt);degraded ||= entry.degraded;retryRecommended ||= entry.retryRecommended;layers.workforce=layerInfo(entry);return entry.data;
        }
      });
      assertCurrent();if(report.asOfManilaDate!==day)throw Object.assign(Error('EMPLOYEE_KPI_CACHE_INVALIDATED'),{code:'EMPLOYEE_KPI_CACHE_INVALIDATED'});
      return {data:{...report,storage:'MEMORY_CACHE_ONLY',cacheSourceFreshness:layers},expiresAt:deadline,degraded:degraded||report.status==='NO_ELIGIBLE_CANDIDATES',retryRecommended:retryRecommended||report.status==='NO_ELIGIBLE_CANDIDATES'};
    });
    const time=cache.now();
    return {data:result.data,cache:{status:result.status,stored:result.stored,degraded:result.degraded,retryRecommended:result.retryRecommended,buildMs:result.buildMs,calculatedAt:new Date(result.loadedAt).toISOString(),expiresAt:new Date(result.expiresAt).toISOString(),ageMs:Math.max(0,time-result.loadedAt),expiresInMs:Math.max(0,result.expiresAt-time)}};
  }
  async function readDaily(month,{date=null,sibsId=null,forceRefresh=false}={}){
    const period=monthlyPeriod(month),day=employeeKpiManilaDate(cache.now());
    if(period.from>day)throw Object.assign(Error('FUTURE_REPORT_MONTH'),{code:'FUTURE_REPORT_MONTH'});
    if(date!==null)validateDailyDate(date,day);
    const result=await cache.read('report',{month,day,identity:`${version}:${configId}:daily:${date??'history'}:${sibsId??'all'}`},async assertCurrent=>{
      const start=cache.now();
      const report=await reportService.calculateDaily(month,{date,sibsId,forceRefresh});assertCurrent();
      if(report.asOfManilaDate!==day)throw Object.assign(Error('EMPLOYEE_KPI_CACHE_INVALIDATED'),{code:'EMPLOYEE_KPI_CACHE_INVALIDATED'});
      // Report-only daily cache: avoid retaining a second monthly workforce copy.
      // Use a short lifetime for current-day or potentially unfinished overnight work.
      const previous=new Date(Date.parse(day)-86400000).toISOString().slice(0,10);
      const recent=date!==null?date>=previous:month>=previous.slice(0,7);
      const rows=report.workforceCoverage??report.history?.flatMap(r=>r.summary?.timesheetEvidence?[r.summary.timesheetEvidence]:[])??[];
      const health=workforceCacheHealth({employees:rows});
      const ttl=report.workforceDiagnostics?.scheduleRemainingTtlMs;
      return {data:{...report,storage:'MEMORY_CACHE_ONLY'},...health,degraded:health.degraded||report.status==='NO_ELIGIBLE_CANDIDATES',retryRecommended:health.retryRecommended||report.status==='NO_ELIGIBLE_CANDIDATES',expiresAt:Math.min(start+(recent?30_000:300_000),Number.isFinite(ttl)?cache.now()+ttl:Infinity)};
    });
    const time=cache.now();return {data:result.data,cache:{status:result.status,stored:result.stored,degraded:result.degraded,retryRecommended:result.retryRecommended,buildMs:result.buildMs,calculatedAt:new Date(result.loadedAt).toISOString(),expiresAt:new Date(result.expiresAt).toISOString(),ageMs:Math.max(0,time-result.loadedAt),expiresInMs:Math.max(0,result.expiresAt-time)}};
  }
  return {read,readDaily,async refreshDaily(month,date){validateDailyDate(date,employeeKpiManilaDate(cache.now()));cache.invalidate('REFRESH',month);return readDaily(month,{date,forceRefresh:true});},getConfiguration:()=>structuredClone(config),async refresh(month){const p=monthlyPeriod(month);if(p.from>employeeKpiManilaDate(cache.now()))throw Object.assign(Error('FUTURE_REPORT_MONTH'),{code:'FUTURE_REPORT_MONTH'});cache.invalidate('REFRESH',month);return read(month,true);}};
}
export async function createRuntimeCachedEmployeeKpiReportService(options={}){
  return createCachedEmployeeKpiReportService({reportService:await createRuntimeEmployeeKpiReportService(options),cache:employeeKpiCache});
}
