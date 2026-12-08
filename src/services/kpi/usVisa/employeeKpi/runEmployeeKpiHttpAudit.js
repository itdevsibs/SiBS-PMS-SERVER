// Phase 7E: developer-only HTTP contract smoke test. Never prints tokens or employee data.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {monthlyPeriod} from './employeeSourceAggregationService.js';
import {employeeKpiManilaDate} from '../../../cache/employeeKpiCacheService.js';

const prefix='/api/kpis/us-visa/';
const requireCheck=(condition,code)=>{if(!condition)throw Object.assign(new Error(code),{auditCode:code});};
const finiteOrNull=v=>v===null||typeof v==='number'&&Number.isFinite(v);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const safeToken=t=>typeof t==='string'&&t.length>0&&t.length<=16384&&!/[\s\x00-\x1f\x7f]/.test(t);
export function validateHttpAuditOptions({baseUrl='http://127.0.0.1:5013',month,token,deniedToken,timeoutMs=180000,refresh=false}={}){
  let url;try{url=new URL(baseUrl);}catch{requireCheck(false,'INVALID_BASE_URL');}
  requireCheck(['http:','https:'].includes(url.protocol)&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash,'LOOPBACK_ORIGIN_REQUIRED');
  requireCheck(typeof month==='string'&&/^20\d{2}-(0[1-9]|1[0-2])$/.test(month),'INVALID_MONTH');
  const period=monthlyPeriod(month);requireCheck(period.from<=employeeKpiManilaDate(Date.now()),'FUTURE_MONTH');
  requireCheck(safeToken(token),'ADMIN_TOKEN_REQUIRED');
  requireCheck(deniedToken===undefined||safeToken(deniedToken)&&deniedToken!==token,'INVALID_DENIED_TOKEN');
  requireCheck(Number.isInteger(timeoutMs)&&timeoutMs>=1000&&timeoutMs<=600000,'INVALID_TIMEOUT');
  requireCheck(typeof refresh==='boolean','INVALID_REFRESH');
  return {origin:url.origin,month,token,deniedToken,timeoutMs,refresh};
}
export async function runEmployeeKpiHttpAudit(options){
  const o=validateHttpAuditOptions(options),checks=[];
  const [year,month]=o.month.split('-').map(Number),q=`?year=${year}&month=${month}`;
  const result=(name,status,details={})=>checks.push({name,status,...details});
  async function call(path,{token=o.token,method='GET',body,status=200}={}){
    const start=performance.now();let r,b;
    try{r=await fetch(o.origin+prefix+path,{method,headers:{Accept:'application/json',...(token?{Authorization:`Bearer ${token}`} :{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(o.timeoutMs)});}catch{requireCheck(false,'HTTP_REQUEST_FAILED_OR_TIMED_OUT');}
    requireCheck(r.status===status,`HTTP_STATUS_${r.status}_EXPECTED_${status}`);
    try{b=await r.json();}catch{requireCheck(false,'NON_JSON_RESPONSE');}
    requireCheck(b?.success===(status===200),'INVALID_SUCCESS_FLAG');
    if(status===200)requireCheck(/\bprivate\b/i.test(r.headers.get('cache-control')??'')&&/\bno-store\b/i.test(r.headers.get('cache-control')??''),'PRIVATE_NO_STORE_REQUIRED');
    return {b,ms:Math.round(performance.now()-start)};
  }
  function meta(b){requireCheck(b.period?.month===o.month&&b.officialPublicationAllowed===false&&b.storage==='MEMORY_CACHE_ONLY','INVALID_REPORT_METADATA');const c=b.cache;requireCheck(c&&['HIT','MISS','SHARED'].includes(c.status)&&typeof c.stored==='boolean'&&Number.isFinite(c.ageMs)&&c.ageMs>=0&&Number.isFinite(c.expiresInMs)&&c.expiresInMs>=0&&Number.isFinite(Date.parse(c.calculatedAt))&&Number.isFinite(Date.parse(c.expiresAt)),'INVALID_CACHE_METADATA');}
  function list(b,kind){meta(b);const d=b.data;requireCheck(Array.isArray(d?.employees)&&Array.isArray(d.taskOrders)&&d.pagination?.page===1&&d.pagination.pageSize===25&&Number.isInteger(d.pagination.total)&&d.pagination.total>=d.employees.length&&d.employees.length<=25,'INVALID_LIST_CONTRACT');const ids=new Set();for(const e of d.employees){requireCheck(typeof e.sibsId==='string'&&/^\d{1,15}$/.test(e.sibsId)&&!ids.has(e.sibsId),'INVALID_EMPLOYEE_IDENTITY');ids.add(e.sibsId);if(kind==='summary')requireCheck(object(e.metrics)&&Object.keys(e.metrics).length===64&&Object.values(e.metrics).every(finiteOrNull),'INVALID_SUMMARY_METRICS');else requireCheck(finiteOrNull(e.totalPoints)&&(e.totalPoints===null||e.totalPoints>=0&&e.totalPoints<=100+1e-8)&&e.officialScore===null&&object(e.components)&& (e.provisionalRank===null||Number.isInteger(e.provisionalRank)&&e.provisionalRank>0),'INVALID_SCORE_CONTRACT');}return d;}
  async function step(name,fn){try{return await fn();}catch(e){result(name,'FAIL',{code:e.auditCode??'AUDIT_CHECK_FAILED'});return undefined;}}
  await step('unauthenticated request denied',async()=>{await call('employee-kpi/configuration',{token:null,status:401});result('unauthenticated request denied','PASS');});
  await step('invalid token denied',async()=>{await call('employee-kpi/configuration',{token:'invalid.audit.token',status:401});result('invalid token denied','PASS');});
  if(o.deniedToken)await step('unauthorized role denied',async()=>{await call('employee-kpi/configuration',{token:o.deniedToken,status:403});result('unauthorized role denied','PASS');});else result('unauthorized role denied','NOT_VERIFIED',{reason:'NO_DENIED_ROLE_TOKEN'});
  const config=await step('configuration',async()=>{const {b,ms}=await call('employee-kpi/configuration');requireCheck(object(b.data?.summary)&&object(b.data?.scoring)&&Array.isArray(b.data?.configuredWorkforceFields)&&b.data.officialPublicationAllowed===false,'INVALID_CONFIGURATION');result('configuration','PASS',{ms,configuredWorkforceFieldCount:b.data.configuredWorkforceFields.length});return b;});
  // Stop expensive report calls if authentication or configuration failed.
  if(config){
    await step('invalid request rejected',async()=>{await call('employee-summary?year=2026&month=13',{status:400});result('invalid request rejected','PASS');});
    const summary=await step('summary',async()=>{const r=await call('employee-summary'+q);const d=list(r.b,'summary');result('summary','PASS',{ms:r.ms,cache:r.b.cache.status,employees:d.pagination.total});return r;});
    const kpi=await step('kpi',async()=>{const r=await call('employee-kpi'+q);const d=list(r.b,'kpi');result('kpi','PASS',{ms:r.ms,cache:r.b.cache.status,employees:d.pagination.total,pageScoresAvailable:d.employees.filter(e=>e.totalPoints!==null).length,pageScoresUnavailable:d.employees.filter(e=>e.totalPoints===null).length});return r;});
    if(summary&&kpi){const a=summary.b,b=kpi.b;const shared=a.cache.calculatedAt===b.cache.calculatedAt&&b.cache.status==='HIT';await step('shared report snapshot',async()=>{if(shared){requireCheck(a.data.pagination.total===b.data.pagination.total,'POPULATION_COUNT_MISMATCH');result('shared report snapshot','PASS',{firstMs:summary.ms,secondMs:kpi.ms});}else result('shared report snapshot','NOT_VERIFIED',{reason:'CACHE_NOT_REUSED_OR_CHANGED'});});}
    const first=summary?.b.data.employees[0];
    if(first)await step('employee detail',async()=>{const {b,ms}=await call(`employee-kpi/employees/${encodeURIComponent(first.sibsId)}${q}`);meta(b);requireCheck(b.data?.summary?.sibsId===first.sibsId&&b.data?.kpi?.sibsId===first.sibsId&&object(b.data.summary.metricEvidence)&&object(b.data.kpi.components),'INVALID_EMPLOYEE_DETAIL');result('employee detail','PASS',{ms});});else result('employee detail','NOT_VERIFIED',{reason:'NO_EMPLOYEE_RETURNED'});
    await step('data coverage',async()=>{const {b,ms}=await call('employee-kpi/data-coverage'+q);meta(b);requireCheck(Number.isInteger(b.data?.population?.candidateCount)&&object(b.data.metricCoverage)&&Array.isArray(b.data.workforce)&&object(b.data.batchDiscovery),'INVALID_COVERAGE');const workforce=b.data.workforce;const fetched=workforce.filter(e=>Object.values(e.coverage??{}).length>0&&Object.values(e.coverage).every(c=>c.status==='FETCHED')).length;result('data coverage','PASS',{ms,candidates:b.data.population.candidateCount,workforceFullyFetched:fetched,workforceTotal:workforce.length});result('workforce retrieval coverage',workforce.length>0&&fetched===workforce.length?'PASS':'NOT_VERIFIED',{fullyFetched:fetched,total:workforce.length});});
    if(o.refresh)await step('authorized refresh',async()=>{const {b,ms}=await call('employee-kpi/refresh',{method:'POST',body:{year,month}});meta(b);requireCheck(Number.isInteger(b.data?.employeeCount)&&b.data.employeeCount>=0,'INVALID_REFRESH_CONTRACT');result('authorized refresh','PASS',{ms,cache:b.cache.status});});else result('authorized refresh','NOT_VERIFIED',{reason:'OPT_IN_REQUIRED'});
  }
  return {month:o.month,status:checks.some(c=>c.status==='FAIL')?'FAIL':checks.some(c=>c.status==='NOT_VERIFIED')?'PARTIAL':'PASS',checks};
}
async function main(){
  try{requireCheck(process.env.NODE_ENV!=='production','PRODUCTION_DISABLED');const args=process.argv.slice(2);requireCheck(args.length>=1&&args.length<=2&&(args.length===1||args[1]==='--refresh'),'USAGE_MONTH_OPTIONAL_REFRESH');const out=await runEmployeeKpiHttpAudit({month:args[0],refresh:args[1]==='--refresh',baseUrl:process.env.EMPLOYEE_KPI_AUDIT_BASE_URL,token:process.env.EMPLOYEE_KPI_AUDIT_TOKEN,deniedToken:process.env.EMPLOYEE_KPI_AUDIT_DENIED_TOKEN,timeoutMs:process.env.EMPLOYEE_KPI_AUDIT_TIMEOUT_MS===undefined?180000:Number(process.env.EMPLOYEE_KPI_AUDIT_TIMEOUT_MS)});console.log(JSON.stringify(out,null,2));process.exitCode=out.status==='FAIL'?1:out.status==='PARTIAL'?2:0;}catch(e){console.error(JSON.stringify({status:'FAIL',code:e.auditCode??'AUDIT_SETUP_FAILED'}));process.exitCode=1;}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
