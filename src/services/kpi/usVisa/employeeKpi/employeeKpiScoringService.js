// Phase 5: pure provisional scoring of Phase 4 employee summaries.
// No DB/API access, official publication, call-out or incentive decisions.
import { monthlyPeriod } from './employeeSourceAggregationService.js';
import { uid, dateOnly } from './employeeTimesheetCalculationService.js';

const COMPONENTS = ['quality','documentedAht','efficiency','attendance','tardiness'];
export const DEFAULT_KPI_CONFIG = Object.freeze({
  weights: Object.freeze({quality:25,documentedAht:15,efficiency:20,attendance:20,tardiness:20}),
  targets: Object.freeze({qualityRatio:.85,documentedAhtSeconds:360,efficiencyRatio:.85,attendanceRatio:.97}),
  thresholds: Object.freeze({verySatisfactory:90,satisfactory:85})
});
const object = v => v!==null && typeof v==='object' && !Array.isArray(v);
const finite = v => typeof v==='number' && Number.isFinite(v);
const nonnegative = v => finite(v)&&v>=0;
const ratio = v => nonnegative(v)&&v<=1;
const count = v => Number.isSafeInteger(v)&&v>=0;
const close = (a,b) => Math.abs(a-b)<=1e-9*Math.max(1,Math.abs(a),Math.abs(b));
const own = (o,k) => Object.hasOwn(o,k);
const samePeriod = (a,b) => object(a)&&['month','from','end','last'].every(k=>a[k]===b[k]);
function merge(defaults, overrides){
  if(!object(overrides)||Object.keys(overrides).some(k=>!own(defaults,k)))throw Error('INVALID_KPI_CONFIG');
  return {...defaults,...overrides};
}
export function validateKpiConfig(config={}){
  if(!object(config)||Object.keys(config).some(k=>!own(DEFAULT_KPI_CONFIG,k)))throw Error('INVALID_KPI_CONFIG');
  const weights=merge(DEFAULT_KPI_CONFIG.weights,own(config,'weights')?config.weights:{});
  const targets=merge(DEFAULT_KPI_CONFIG.targets,own(config,'targets')?config.targets:{});
  const thresholds=merge(DEFAULT_KPI_CONFIG.thresholds,own(config,'thresholds')?config.thresholds:{});
  if(Object.values(weights).some(v=>!finite(v)||v<=0||v>100)||Math.abs(Object.values(weights).reduce((a,b)=>a+b,0)-100)>1e-9||
     ![targets.qualityRatio,targets.efficiencyRatio,targets.attendanceRatio].every(v=>ratio(v)&&v>0)||
     !finite(targets.documentedAhtSeconds)||targets.documentedAhtSeconds<=0||targets.documentedAhtSeconds>86400||
     !finite(thresholds.satisfactory)||!finite(thresholds.verySatisfactory)||thresholds.satisfactory<0||thresholds.verySatisfactory>100||thresholds.satisfactory>=thresholds.verySatisfactory)throw Error('INVALID_KPI_CONFIG');
  return {weights,targets,thresholds};
}
function classification(points,t){return points>=t.verySatisfactory?'Very Satisfactory':points>=t.satisfactory?'Satisfactory':'Unsatisfactory';}
function scoreEmployee(e,period,config,functional=false){
  const {weights:w,targets:t,thresholds}=config, m=e.metrics, ev=e.metricEvidence;
  const components={}, issues=[];
  const issue=(code,component)=>issues.push({code,component});
  const has=code=>e.issues.some(i=>i?.code===code);
  const valid=(k,fn)=>(ev[k]?.status==='PROVISIONAL_CANDIDATE'||functional&&ev[k]?.status==='OBSERVED_PARTIAL'&&ev[k]?.referenceOnly===true&&['qaAuditCount','qaScoreRatio','attendanceRatio','presentDays','workingDays','scheduledSeconds','regularActualSeconds','tardinessSeconds'].includes(k))&&fn(m[k]);
  function put(key,points,formula,deps,reason=null,referenceOnly=false){
    const status=points===null?'UNAVAILABLE':referenceOnly?'REFERENCE_ONLY':'PROVISIONAL_CANDIDATE';
    if(reason)issue(reason,key);
    components[key]={points,maxPoints:w[key],status,formula,inputs:Object.fromEntries(deps.map(k=>[k,{value:m[k]??null,evidence:ev[k]??null}])),reason};
  }
  const qa=['qaScoreRatio','qaAuditCount'];
  const qaOk=valid(qa[0],ratio)&&valid(qa[1],v=>count(v)&&v>0);
  put('quality',qaOk?Math.min(w.quality,m.qaScoreRatio/t.qualityRatio*w.quality):null,'MIN(weight, QA / target * weight)',qa,qaOk?null:'QA_EVIDENCE_UNAVAILABLE',functional&&qaOk&&qa.some(k=>ev[k]?.referenceOnly===true));
  const calls=['handledCalls','documentedCalls','documentedHandlingSeconds','documentedAhtSeconds'];
  const ahtFormula='Zero telephony calls: full weight; positive telephony and zero documented calls: zero; otherwise MIN(weight, target seconds / documented AHT * weight)';
  const observedPositiveCalls=ev.handledCalls?.status==='OBSERVED_PARTIAL'&&count(m.handledCalls)&&m.handledCalls>0;
  // Positive observed volume proves the positive-call branch, but not monthly
  // coverage. Preserve reference points only; partial zero cannot award points.
  if(functional&&valid('documentedCalls',v=>count(v)&&v>0)&&valid('documentedHandlingSeconds',v=>nonnegative(v)&&v>0)&&valid('documentedAhtSeconds',v=>finite(v)&&v>0)&&close(m.documentedAhtSeconds,m.documentedHandlingSeconds/m.documentedCalls)&&!valid('handledCalls',count)){
    put('documentedAht',Math.min(w.documentedAht,t.documentedAhtSeconds/m.documentedAhtSeconds*w.documentedAht),'MIN(weight, target / observed documented AHT * weight)',calls,'DOCUMENTED_AHT_DIRECT_REFERENCE',true);
  }else if(observedPositiveCalls){
    if(valid('documentedCalls',v=>count(v)&&v>0)&&valid('documentedHandlingSeconds',v=>nonnegative(v)&&v>0)&&valid('documentedAhtSeconds',v=>finite(v)&&v>0)&&close(m.documentedAhtSeconds,m.documentedHandlingSeconds/m.documentedCalls))
      put('documentedAht',Math.min(w.documentedAht,t.documentedAhtSeconds/m.documentedAhtSeconds*w.documentedAht),ahtFormula,calls,'PARTIAL_TELEPHONY_COVERAGE_REFERENCE_ONLY',true);
    else put('documentedAht',null,ahtFormula,calls,'DOCUMENTED_CALL_EVIDENCE_UNAVAILABLE');
  }else if(!valid('handledCalls',count))put('documentedAht',null,ahtFormula,calls,ev.handledCalls?.status==='OBSERVED_PARTIAL'?'PARTIAL_ZERO_TELEPHONY_UNVERIFIED':'TELEPHONY_VOLUME_UNAVAILABLE');
  else if(m.handledCalls===0){
    // The WFM zero-call branch takes precedence. A positive documented count
    // contradicts zero telephony and is retained for reference only.
    const contradictory=valid('documentedCalls',count)&&m.documentedCalls>0;
    put('documentedAht',w.documentedAht,ahtFormula,calls,contradictory?'ZERO_TELEPHONY_POSITIVE_DOCUMENTED_CALLS':null,contradictory);
  }else if(!valid('documentedCalls',count)||!valid('documentedHandlingSeconds',nonnegative))put('documentedAht',null,ahtFormula,calls,'DOCUMENTED_CALL_EVIDENCE_UNAVAILABLE');
  else if(m.documentedCalls===0&&m.documentedHandlingSeconds===0&&m.documentedAhtSeconds===null)put('documentedAht',0,ahtFormula,calls);
  else if(m.documentedCalls>0&&m.documentedHandlingSeconds>0&&valid('documentedAhtSeconds',v=>finite(v)&&v>0)&&close(m.documentedAhtSeconds,m.documentedHandlingSeconds/m.documentedCalls))put('documentedAht',Math.min(w.documentedAht,t.documentedAhtSeconds/m.documentedAhtSeconds*w.documentedAht),ahtFormula,calls);
  else put('documentedAht',null,ahtFormula,calls,'DOCUMENTED_AHT_INCONSISTENT');
  const eff=['efficiencyRatio','remainingShiftSeconds','expectedEmails','actualEmailOccupancyRatio'];
  const effObserved=ev.efficiencyRatio?.status==='OBSERVED_PARTIAL'&&ev.efficiencyRatio?.referenceOnly===true&&ev.efficiencyRatio?.efficiencyCoverage?.status==='REFERENCE_ONLY'&&(ev.efficiencyRatio.efficiencyCoverage.basis==='COMPATIBLE_OBSERVED_PLATFORM_COVERAGE'||functional&&ev.efficiencyRatio.efficiencyCoverage.basis==='OBSERVED_AVAILABLE_INPUTS')&&Array.isArray(ev.efficiencyRatio.efficiencyCoverage.reasons)&&ev.efficiencyRatio.efficiencyCoverage.reasons.length===0&&ratio(m.efficiencyRatio)&&eff.slice(1).every(k=>['PROVISIONAL_CANDIDATE','OBSERVED_PARTIAL'].includes(ev[k]?.status)&&finite(m[k]))&&(m.expectedEmails!==0||functional&&m.remainingShiftSeconds===0&&m.handledEmails===0);
  const effOk=effObserved||valid('efficiencyRatio',ratio)&&eff.slice(1).every(k=>valid(k,finite));
  const effReference=effOk&&(effObserved||m.remainingShiftSeconds<0||m.expectedEmails<=0||m.actualEmailOccupancyRatio<0||has('EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY')||has('WFM_EMAIL_ZERO_DENOMINATOR_FALLBACK'));
  put('efficiency',effOk?Math.min(w.efficiency,m.efficiencyRatio/t.efficiencyRatio*w.efficiency):null,'MIN(weight, Efficiency / target * weight)',eff,!effOk?'EFFICIENCY_EVIDENCE_UNAVAILABLE':effObserved?'EFFICIENCY_OBSERVED_COVERAGE_REFERENCE_ONLY':effReference?'EFFICIENCY_REFERENCE_ONLY':null,effReference);
  const att=['attendanceRatio','presentDays','workingDays'];
  const observedAtt=functional?ev.attendanceRatio?.observedWorkforce:null;
  const attDenom=observedAtt?.classifiedWorkingDays??m.workingDays;
  const attOk=valid('attendanceRatio',ratio)&&valid('presentDays',count)&&valid('workingDays',v=>count(v)&&v>0)&&count(attDenom)&&attDenom>0&&m.presentDays<=attDenom&&attDenom<=m.workingDays&&close(m.attendanceRatio,m.presentDays/attDenom);
  const attReference=attOk&&(has('ATTENDANCE_CLASSIFICATION_REFERENCE_ONLY')||att.some(k=>ev[k]?.referenceOnly===true));
  put('attendance',attOk?Math.min(w.attendance,m.attendanceRatio/t.attendanceRatio*w.attendance):null,'MIN(weight, Attendance / target * weight)',att,!attOk?'ATTENDANCE_EVIDENCE_UNAVAILABLE_OR_INCONSISTENT':attReference?'ATTENDANCE_CLASSIFICATION_REFERENCE_ONLY':null,attReference);
  const tard=['tardinessSeconds','scheduledSeconds','regularActualSeconds'];
  const observedTard=functional?ev.tardinessSeconds?.observedWorkforce:null;
  const tardScheduled=observedTard?.pairedScheduledSeconds??m.scheduledSeconds,tardRegular=observedTard?.pairedRegularSeconds??m.regularActualSeconds;
  const tardOk=valid('scheduledSeconds',v=>finite(v)&&v>0)&&valid('regularActualSeconds',nonnegative)&&valid('tardinessSeconds',nonnegative)&&finite(tardScheduled)&&tardScheduled>0&&nonnegative(tardRegular)&&m.tardinessSeconds<=tardScheduled&&close(m.tardinessSeconds,Math.max(0,tardScheduled-tardRegular));
  put('tardiness',tardOk?(1-m.tardinessSeconds/tardScheduled)*w.tardiness:null,'(1 - Tardiness / matched Scheduled Hours) * weight',tard,tardOk?(observedTard?'OBSERVED_WORKFORCE_REFERENCE_ONLY':null):'TARDINESS_EVIDENCE_UNAVAILABLE_OR_INCONSISTENT',tardOk&&Boolean(observedTard));
  if(observedAtt)components.attendance.observedWorkforce=observedAtt;
  if(observedTard)components.tardiness.observedWorkforce=observedTard;
  const scopeReview=['ROSTER_CANDIDATE_UNVERIFIED','TASK_ORDER_ROSTER_MISMATCH_OR_MISSING','PARTIAL_ELIGIBILITY_SOURCE_WINDOW_UNVERIFIED'].some(has)||e.eligibility.from!==period.from||e.eligibility.to!==period.last;
  if(scopeReview)issue('EMPLOYEE_SCOPE_REQUIRES_REVIEW','population');
  const complete=COMPONENTS.every(k=>components[k].points!==null);
  const referenceOnly=scopeReview||COMPONENTS.some(k=>components[k].status==='REFERENCE_ONLY');
  const totalPoints=complete?Math.min(100,COMPONENTS.reduce((sum,k)=>sum+components[k].points,0)):null;
  const status=!complete?'INCOMPLETE':referenceOnly?'REFERENCE_ONLY':'PROVISIONAL_CANDIDATE';
  return {sibsId:uid(e.sibsId),taskOrder:e.taskOrder,eligibility:e.eligibility,status,components,totalPoints,
    classification:status==='PROVISIONAL_CANDIDATE'?classification(totalPoints,thresholds):'Unverified',
    referenceClassification:complete?classification(totalPoints,thresholds):null,provisionalRank:null,
    issues,summaryIssues:e.issues,officialScore:null};
}
export function calculateEmployeeKpi({summaryReport,config={},functional=false}){
  const c=validateKpiConfig(config);
  if(summaryReport?.status!=='PROVISIONAL_EMPLOYEE_SUMMARY_ONLY'||summaryReport.methodology!=='WFM_OCTOBER_2026_PHASE4_CANDIDATE_V1'||summaryReport.units?.duration!=='seconds'||summaryReport.units?.ratio!=='fraction_0_to_1_when_valid')throw Error('PHASE4_SUMMARY_REQUIRED');
  const period=monthlyPeriod(summaryReport.period?.month);
  if(!samePeriod(summaryReport.period,period))throw Error('REPORT_PERIOD_MISMATCH');
  const rows=summaryReport.employees, population=summaryReport.population;
  if(!Array.isArray(rows)||!rows.length||population?.basis!=='REVIEWED_PHASE3_MANIFEST_NOT_HISTORICAL_ROSTER_PROOF'||population.employees!==rows.length)throw Error('REVIEWED_SUMMARY_POPULATION_REQUIRED');
  const ids=new Set();
  for(const e of rows){
    const id=uid(e?.sibsId),el=e?.eligibility;
    if(!/^\d{1,15}$/.test(id)||ids.has(id))throw Error('INVALID_OR_DUPLICATE_EMPLOYEE_ID');
    ids.add(id);
    if(e.status!=='PROVISIONAL_EMPLOYEE_SUMMARY_ONLY'||typeof e.taskOrder!=='string'||!e.taskOrder.trim()||!object(e.metrics)||!object(e.metricEvidence)||!Array.isArray(e.issues)||
      el?.basis!=='REVIEWED_MANIFEST_NOT_HISTORICAL_ROSTER_PROOF'||!el.from||!el.to||dateOnly(el.from)!==el.from||dateOnly(el.to)!==el.to||el.from<period.from||el.to>period.last||el.from>el.to||
      (e.timesheetEvidence&&!samePeriod(e.timesheetEvidence.period,period)))throw Error('INVALID_SUMMARY_EMPLOYEE_SCOPE');
  }
  const compareId=(a,b)=>a.sibsId<b.sibsId?-1:a.sibsId>b.sibsId?1:0;
  const employees=rows.map(e=>scoreEmployee(e,period,c,functional));
  const ranked=employees.filter(e=>e.status==='PROVISIONAL_CANDIDATE').sort((a,b)=>b.totalPoints-a.totalPoints||compareId(a,b));
  ranked.forEach((e,i)=>{e.provisionalRank=i+1;});
  const unranked=employees.filter(e=>e.provisionalRank===null).sort(compareId);
  return {status:'PROVISIONAL_EMPLOYEE_KPI_ONLY',methodology:'WFM_OCTOBER_2026_PHASE5_CANDIDATE_V1',period,config:c,summaryMethodology:summaryReport.methodology,summaryConfig:summaryReport.config??null,
    units:{score:'points_out_of_100',duration:'seconds',ratio:'fraction'},population:{...population,rankedEmployees:ranked.length,referenceOnlyEmployees:employees.filter(e=>e.status==='REFERENCE_ONLY').length,incompleteEmployees:employees.filter(e=>e.status==='INCOMPLETE').length},
    rankingBasis:'ALL_RANKABLE_REVIEWED_EMPLOYEES_UNROUNDED_SCORE_DESC_THEN_SIBS_ID_ASC_LEXICAL',officialPublicationAllowed:false,
    limitations:['Provisional scores are not official or approved. Observed source coverage and roster are not independently verified.','Missing QA does not grant full points. Verified positive telephony with observed zero eligible documented calls receives zero AHT points; missing documented evidence remains unavailable. Zero telephony receives configured AHT weight, with contradictory positive documented volume reference-only.','Zero scheduled hours are unscored rather than awarding full tardiness points. Negative remaining shift or zero expected email fallback yields reference-only efficiency.','Rank is among complete non-reference-only employees in the reviewed input population, not necessarily the entire account. Ties use normalized SiBS ID lexical order.','No incentive, escalation, training, Task Order aggregate, persistence or API exposure.',...(Array.isArray(summaryReport.limitations)?summaryReport.limitations:[])],employees:[...ranked,...unranked]};
}
