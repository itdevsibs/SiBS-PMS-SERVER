// Phase 4: pure October WFM employee Summary2 candidates. No database writes,
// API calls, scoring, implicit zero fill, or publication authority.
import { normalizeEmployeeKpiTaskOrder } from './employeeKpiTaskOrder.js';
import { monthlyPeriod, employeeSourceWindow } from './employeeSourceAggregationService.js';
import { uid, dateOnly } from './employeeTimesheetCalculationService.js';
import { evaluateEfficiencyCoverage, compatibleHeroDashActivityPerformance } from './employeeEfficiencyCoverage.js';

const SOURCES = ['FUSECOM', 'FUSENET', 'HERODASH'];
const ZERO_DOMAINS = new Set([
  ...SOURCES.flatMap(s => [`occupancy.${s}`, `chats.${s}`]),
  'heroDashPerformance', 'heroDashActivity.available', 'heroDashActivity.onTask',
  'heroDashActivity.bioBreak', 'heroDashActivity.training', 'documentedCalls', 'emails'
]);
export const DEFAULT_SUMMARY_CONFIG = Object.freeze({ emailTargetSeconds: 240, productiveShiftFactor: 0.85, finalOccupancyTarget: 0.70 });
const finite = v => typeof v === 'number' && Number.isFinite(v);
const nonnegative = v => finite(v) && v >= 0;
const count = v => Number.isSafeInteger(v) && v >= 0;
const sum = a => a.reduce((s,v)=>s+v,0);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o,k) => Object.hasOwn(o,k);
const validId = id => /^\d{1,15}$/.test(id);
const periodMatches = (p, expected) => object(p) && ['month','from','end','last'].every(k=>p[k]===expected[k]);

export function validateSummaryConfig(config={}) {
  if (!object(config) || Object.keys(config).some(k=>!own(DEFAULT_SUMMARY_CONFIG,k))) throw Error('INVALID_SUMMARY_CONFIG');
  const c={...DEFAULT_SUMMARY_CONFIG,...config};
  if (!finite(c.emailTargetSeconds)||c.emailTargetSeconds<=0||c.emailTargetSeconds>86400||
      !finite(c.productiveShiftFactor)||c.productiveShiftFactor<=0||c.productiveShiftFactor>1||
      !finite(c.finalOccupancyTarget)||c.finalOccupancyTarget<0||c.finalOccupancyTarget>1) throw Error('INVALID_SUMMARY_CONFIG');
  return c;
}
function employeeIndex(rows) {
  if (!Array.isArray(rows)) throw Error('EMPLOYEE_ARRAY_REQUIRED');
  const m=new Map();
  for(const r of rows){const id=uid(r?.sibsId);if(!validId(id)||m.has(id))throw Error('INVALID_OR_DUPLICATE_EMPLOYEE_ID');m.set(id,r);}
  return m;
}
// Explicit no-activity assertions are review inputs, NOT proof that the live
// source is complete. A conflicting or invalid observation always wins.
function zeroIndex(entries, employees, period) {
  if (!Array.isArray(entries)||entries.length>5000) throw Error('INVALID_ZERO_EVIDENCE');
  const map=new Map();
  for (const e of entries) {
    const id=uid(e?.sibsId), key=e?.domain;
    if(!employees.has(id)||!ZERO_DOMAINS.has(key)||e.month!==period.month||
       typeof e.reason!=='string'||!e.reason.trim()||e.reason.length>500||
       typeof e.evidenceRef!=='string'||!e.evidenceRef.trim()||e.evidenceRef.length>200) throw Error('INVALID_ZERO_EVIDENCE');
    if(!map.has(id))map.set(id,new Map());
    if(map.get(id).has(key))throw Error('DUPLICATE_ZERO_EVIDENCE');
    map.get(id).set(key,{reason:e.reason.trim(),evidenceRef:e.evidenceRef.trim(),month:e.month});
  }
  return map;
}

function summarizeEmployee(id, source, timesheet, period, config, reviewedZeros, emailDiagnostics, partial=false,windowed=false,functional=false) {
  const metrics={}, metricEvidence={}, issues=[];
  const issue=(code,metric,detail)=>issues.push({code,metric,...(detail?{detail}: {})});
  const put=(name,value,basis,extra={})=>{
    const usable=finite(value);
    metrics[name]=usable?value:null;
    metricEvidence[name]={status:usable?'PROVISIONAL_CANDIDATE':'UNAVAILABLE',basis,...extra};
    if(usable&&extra.status==='OBSERVED_PARTIAL')issue('OBSERVED_PARTIAL_COVERAGE',name,extra.coverageReason??'Source applicability or completeness not verified.');
    return metrics[name];
  };
  const read=(name,value,basis,valid=nonnegative)=>{
    if(!valid(value)){issue('MISSING_OR_INVALID_INPUT',name,basis);return put(name,null,basis);}
    return put(name,value,basis);
  };
  const derived=(name,deps,formula,fn,{allowNegative=false,ratio=false}={})=>{
    const vals=deps.map(k=>metrics[k]);
    if(vals.some(v=>!finite(v))){issue('UNRESOLVED_DEPENDENCY',name,deps.filter(k=>!finite(metrics[k])).join(', '));return put(name,null,formula,{dependencies:deps});}
    const value=fn(...vals);
    if(!finite(value)){issue('UNDEFINED_CALCULATION',name);return put(name,null,formula,{dependencies:deps});}
    if(value<0&&!allowNegative){issue('NEGATIVE_CALCULATION',name);return put(name,null,formula,{dependencies:deps,rejectedCandidate:value});}
    const result=put(name,value,formula,{dependencies:deps,...(deps.some(k=>metricEvidence[k]?.status==='OBSERVED_PARTIAL')?{status:'OBSERVED_PARTIAL'}:{})});
    if(value<0)issue('NEGATIVE_REFERENCE_INTERMEDIATE',name);
    if(ratio&&(value<0||value>1))issue('RATIO_OUTSIDE_UNIT_INTERVAL',name);
    return result;
  };
  const usedZeros=new Set();
  const fullMonth=timesheet.eligibility?.from===period.from&&timesheet.eligibility?.to===period.last;
  const effective=employeeSourceWindow(period.month,timesheet.eligibility.from,timesheet.eligibility.to);
  const aligned=windowed?periodMatches(source?.sourceWindow,effective):fullMonth;
  if(windowed&&aligned)period=effective;
  const hasSource=!!source;
  if(!hasSource)issue('NO_PHASE2_EMPLOYEE_EVIDENCE','operational');
  if(!aligned)issue('PARTIAL_ELIGIBILITY_SOURCE_WINDOW_UNVERIFIED','operational','Source reporting dates do not match employee eligibility.');
  if(windowed&&aligned&&!fullMonth)issue('EFFECTIVE_REPORTING_WINDOW','operational',`${effective.from} through ${effective.last}; reference only.`);
  const operationalAllowed=hasSource&&aligned;
  const roster=source?.rosterCandidates??[];
  if(!Array.isArray(roster)||roster.length!==1)issue('ROSTER_CANDIDATE_UNVERIFIED','employee');
  else {
    const rosterOrder=normalizeEmployeeKpiTaskOrder(roster[0].task_order_raw);
    const timesheetOrder=normalizeEmployeeKpiTaskOrder(timesheet.taskOrder);
    if(!rosterOrder||!timesheetOrder||rosterOrder!==timesheetOrder)issue('TASK_ORDER_ROSTER_MISMATCH_OR_MISSING','employee');
  }
  // A reviewed zero is only applicable to explicitly observed NO_ROWS (or a
  // missing activity status/count in an otherwise returned Phase 2 employee).
  function evidence(name,domain,record,value,{valid=nonnegative,zeroAllowed=false,accepted=false}={}){
    if(!operationalAllowed)return read(name,null,domain,valid);
    if(accepted&&valid(value)){
      const platform=/^(occupancy\.|chats\.|heroDash)/.test(domain);
      return partial&&platform?put(name,value,domain,{status:'OBSERVED_PARTIAL',coverageReason:'Observed source values; complete coverage not independently verified.'}):read(name,value,domain,valid);
    }
    const review=fullMonth?reviewedZeros.get(domain):undefined;
    if(zeroAllowed&&review&&value===null){usedZeros.add(domain);return put(name,0,domain,{zeroBasis:'REVIEWED_NO_ACTIVITY_ASSERTION',review});}
    if(review)issue('ZERO_ASSERTION_NOT_APPLICABLE',name,domain);
    return read(name,null,domain,valid);
  }
  for(const s of SOURCES){
    const r=source?.occupancy?.[s], domain=`occupancy.${s}`, accepted=(r?.status==='OBSERVED'&&Array.isArray(r.issues)&&r.issues.length===0)||(partial&&r?.status==='INCOMPLETE');
    const zeroAllowed=r?.status==='NO_ROWS';
    for(const [suffix,key,valid] of [['HandledCalls','handledCalls',count],['RingingSeconds','ringingSeconds',nonnegative],...(s==='HERODASH'?[]:[['HandlingSeconds','handlingSeconds',nonnegative],['IdleSeconds','idleSeconds',nonnegative],['ShrinkageSeconds','shrinkageSeconds',nonnegative]])]){
      evidence(`${s.toLowerCase()}${suffix}`,domain,r,r?.[key],{accepted,zeroAllowed,valid});
    }
    const chat=source?.chats?.[s],chatDomain=`chats.${s}`,chatOk=chat?.status==='OBSERVED'||(partial&&chat?.status==='INCOMPLETE');
    evidence(`${s.toLowerCase()}HandledChats`,chatDomain,chat,chat?.handledChats,{valid:count,accepted:chatOk,zeroAllowed:chat?.status==='NO_ROWS'});
    evidence(`${s.toLowerCase()}ChatHandlingSeconds`,chatDomain,chat,chat?.adjustedSecondsCandidate,{accepted:chatOk,zeroAllowed:chat?.status==='NO_ROWS'});
  }
  const perf=source?.heroDashPerformance;
  evidence('herodashHandlingSeconds','heroDashPerformance',perf,perf?.handlingSeconds,{accepted:(perf?.status==='OBSERVED'&&Array.isArray(perf.issues)&&!perf.issues.length)||(partial&&perf?.status==='INCOMPLETE'),zeroAllowed:perf?.status==='NO_ROWS'});
  for(const [key,name] of [['available','herodashAvailableSeconds'],['onTask','herodashOnTaskSeconds'],['bioBreak','herodashBioBreakSeconds'],['training','herodashTrainingSeconds']]){
    const activity=source?.heroDashActivity,r=activity?.[key];
    const ok=(activity?.status==='OBSERVED'||(partial&&activity?.status==='INCOMPLETE'))&&count(r?.rows)&&r.rows>0&&Array.isArray(r.qualityFlags)&&r.qualityFlags.every(flag=>partial&&flag==='TIMEZONE_UNVERIFIED');
    const noRows=(activity?.status==='OBSERVED'||activity?.status==='NO_ROWS')&&r?.rows===0&&r.seconds===null&&Array.isArray(r.qualityFlags)&&!r.qualityFlags.length;
    evidence(name,`heroDashActivity.${key}`,r,r?.seconds,{accepted:ok,zeroAllowed:noRows});
  }
  const rawDoc=source?.documentedCalls;
  const created=rawDoc?.byDateBasis?.CREATED_ON;
  const doc=functional&&created?{...rawDoc,...created,dateBases:['CREATED_ON'],issues:[]}:rawDoc;
  const docOk=doc?.status==='OBSERVED'&&Array.isArray(doc.issues)&&!doc.issues.length&&Array.isArray(doc.dateBases)&&doc.dateBases.length===1&&doc.dateBases[0]==='CREATED_ON';
  if(doc?.status==='OBSERVED'&&!docOk)issue('DOCUMENTED_CALL_EVIDENCE_REQUIRES_REVIEW','documentedCalls','Date basis or CRM identity counts unresolved.');
  evidence('documentedCalls','documentedCalls',doc,doc?.eligibleCalls,{accepted:docOk,zeroAllowed:doc?.status==='NO_ROWS',valid:count});
  // Eligible count of zero with observed eligible-filter result means the sum of
  // the empty eligible set is zero, not a missing duration for a positive count.
  const docDuration=docOk&&doc.eligibleCalls===0&&doc.handlingSeconds===null?0:doc?.handlingSeconds;
  evidence('documentedHandlingSeconds','documentedCalls',doc,docDuration,{accepted:docOk,zeroAllowed:doc?.status==='NO_ROWS'});
  if(metrics.documentedCalls>0&&metrics.documentedHandlingSeconds===0){issue('INVALID_DOCUMENTED_HANDLING_TOTAL','documentedHandlingSeconds');put('documentedHandlingSeconds',null,'documentedCalls');}
  const emails=source?.emails;
  // Email conflicts/invalid observations cannot be assigned reliably to individual employees.
  if(windowed)emailDiagnostics=source?.emailDiagnostics;
  const emailOk=object(emailDiagnostics)&&emailDiagnostics.observedConflicts===0&&emailDiagnostics.invalidRows===0;
  if(!emailOk)issue('EMAIL_GLOBAL_CONFLICT_OR_INVALID_EVIDENCE','handledEmails');
  evidence('handledEmails','emails',emails,emails?.observedHistoricalCandidateCount,{accepted:emailOk||functional,zeroAllowed:emailOk&&emails?.observedHistoricalCandidateCount===null,valid:count});
  if(metrics.handledEmails!==null){issue('EMAIL_HISTORICAL_CANDIDATE_NOT_WFM_EXPORT','handledEmails');if(functional&&!emailOk){Object.assign(metricEvidence.handledEmails,{status:'OBSERVED_PARTIAL',referenceOnly:true});issue('OBSERVED_PARTIAL_COVERAGE','handledEmails');}}
  const q=source?.quality;
  if(functional&&operationalAllowed&&q?.status==='INCOMPLETE'&&q.dateBasis==='TRANSACTION_DATE'&&q.validScores>0){put('qaAuditCount',q.validScores,'QA valid scored audits',{status:'OBSERVED_PARTIAL',referenceOnly:true});put('qaScoreRatio',q.averageScore,'QA valid scored audits',{status:'OBSERVED_PARTIAL',referenceOnly:true});issue('QA_PARTIAL_VALID_AUDITS','qaScoreRatio');}else{
  read('qaAuditCount',operationalAllowed&&['OBSERVED','INCOMPLETE'].includes(q?.status)&&q.dateBasis==='TRANSACTION_DATE'?q.auditCount:null,'QA.Transaction Date',count);
  read('qaScoreRatio',operationalAllowed&&q?.status==='OBSERVED'&&q.dateBasis==='TRANSACTION_DATE'?q.averageScore:null,'QA.Total Audit Score (%)',v=>nonnegative(v)&&v<=1);
  }
  for(const [k,v] of reviewedZeros)if(!usedZeros.has(k))issue('UNUSED_ZERO_ASSERTION',k,v.evidenceRef);
  const workforce=[['scheduledSeconds','scheduledSeconds',nonnegative],['regularActualSeconds','regularActualSeconds',nonnegative],['actualHoursLessTrainingSeconds','actualHoursLessTrainingSeconds',nonnegative],['calculatedOvertimeSeconds','calculatedOvertimeSeconds',nonnegative],['referenceOtSeconds','referenceOtSeconds',nonnegative],['actualIncludingCalculatedOtCandidateSeconds','actualIncludingCalculatedOtCandidateSeconds',nonnegative],['workingDays','workingDays',count],['presentDays','presentDays',count]];
  for(const [name,key,valid] of workforce)read(name,timesheet[key],`Phase3.${key}`,valid);
  put('actualHoursHeroDashSeconds',null,'WFM Actual Hrs HeroDash: broken reference');issue('WFM_BROKEN_REFERENCE','actualHoursHeroDashSeconds');
  if(functional&&timesheet.observedWorkforce){
    const o=timesheet.observedWorkforce;
    for(const [name] of workforce)if(finite(metrics[name])){Object.assign(metricEvidence[name],{status:'OBSERVED_PARTIAL',referenceOnly:true,observedWorkforce:o});issue('OBSERVED_PARTIAL_COVERAGE',name,'Observed workforce / reference policy; see daily evidence.');}
    if(finite(metrics.actualHoursLessTrainingSeconds))metricEvidence.actualHoursLessTrainingSeconds.basis='Observed regular hours plus available reference OT; missing OT not asserted zero';
    put('attendanceRatio',timesheet.attendanceRatio,'Present / classified working days',{...(finite(timesheet.attendanceRatio)?{status:'OBSERVED_PARTIAL'}:{}),referenceOnly:true,observedWorkforce:o});
    put('tardinessSeconds',timesheet.tardinessSeconds,'MAX(0, matched scheduled - matched regular hours)',{...(finite(timesheet.tardinessSeconds)?{status:'OBSERVED_PARTIAL'}:{}),referenceOnly:true,observedWorkforce:o});
    for(const k of ['attendanceRatio','tardinessSeconds'])if(finite(metrics[k]))issue('OBSERVED_PARTIAL_COVERAGE',k);
  }else{
  derived('attendanceRatio',['presentDays','workingDays'],'Present Days / Working Days',(p,w)=>w>0&&p<=w?p/w:null,{ratio:true});
  if(timesheet.attendanceReferenceOnly===true&&metrics.attendanceRatio!==null){
    for(const k of ['presentDays','attendanceRatio']){
      issue('ATTENDANCE_CLASSIFICATION_REFERENCE_ONLY',k);
      metricEvidence[k].referenceOnly=true;
    }
  }
  derived('tardinessSeconds',['scheduledSeconds','regularActualSeconds'],'MAX(0, Scheduled Hrs - Regular Actual Hrs)',(s,r)=>Math.max(0,s-r));
  }
  const platformKeys=suffix=>SOURCES.map(s=>`${s.toLowerCase()}${suffix}`);
  // Missing platform evidence is not an asserted zero. Preserve observed
  // additive contributions and mark the result as partial/reference evidence.
  const platformSum=(name,deps,formula)=>{
    if(!partial)return derived(name,deps,formula,(...v)=>sum(v));
    const observed=deps.filter(k=>finite(metrics[k])), missing=deps.filter(k=>!finite(metrics[k]));
    if(!observed.length){issue('UNRESOLVED_DEPENDENCY',name,missing.join(', '));return put(name,null,formula,{dependencies:deps});}
    if(!missing.length&&observed.every(k=>metricEvidence[k]?.status!=='OBSERVED_PARTIAL'))return derived(name,deps,formula,(...v)=>sum(v));
    return put(name,sum(observed.map(k=>metrics[k])),formula,{status:'OBSERVED_PARTIAL',dependencies:deps,contributingMetrics:observed,unresolvedMetrics:missing,coverageReason:'Observed subtotal only; unresolved platforms are not assumed zero.'});
  };
  // HeroDash Performance supplies both answered count and handling duration.
  // Prefer that internally aligned pair over incomplete daily Occupancy counts.
  if(functional&&operationalAllowed&&count(perf?.answeredCalls)&&nonnegative(perf?.handlingSeconds)&&['OBSERVED','INCOMPLETE'].includes(perf.status)){
    put('herodashHandledCalls',perf.answeredCalls,'HeroDash Performance by Skill answered calls',{status:'OBSERVED_PARTIAL',referenceOnly:true});
  }
  platformSum('handledCalls',platformKeys('HandledCalls'),'SUM platform handled calls');
  platformSum('callHandlingSeconds',platformKeys('HandlingSeconds'),'SUM platform call handling durations');
  const sameObservedPlatforms=(a,b)=>{
    const contributing=k=>(metricEvidence[k]?.contributingMetrics??[]).map(v=>SOURCES.find(s=>v.startsWith(s.toLowerCase()))).sort();
    const x=contributing(a),y=contributing(b);
    if(x.join(',')!==y.join(','))return false;
    // HeroDash counts and handling come from separate sources. A three-day
    // occupancy count cannot divide an entire month of performance duration.
    if(x.includes('HERODASH')&&!functional){
      const days=r=>{const out=new Set();for(const c of r?.coverage??[]){for(let d=Date.parse(c.from+'T00:00:00Z'),end=Date.parse(c.to+'T00:00:00Z');Number.isFinite(d)&&d<=end&&d-Date.parse(c.from+'T00:00:00Z')<31*86400000;d+=86400000)out.add(d);}return [...out].sort().join(',');};
      const counts=days(source?.occupancy?.HERODASH),handling=days(source?.heroDashPerformance);
      if(!counts||counts!==handling)return false;
    }
    // Missing fields within the included groups can also make the numerator
    // and denominator incomparable. Do not manufacture a per-call ratio.
    return x.every(s=>{const o=source?.occupancy?.[s];const h=s==='HERODASH'?source?.heroDashPerformance:o;
      const keys=s==='HERODASH'?['total_handling_seconds']:['talking_seconds','hold_seconds','after_call_seconds','wrapup_seconds'];
      if(functional&&s==='HERODASH')return metricEvidence.herodashHandledCalls?.basis==='HeroDash Performance by Skill answered calls'&&finite(h?.fields?.answered_calls?.completeValue)&&finite(h?.fields?.total_handling_seconds?.completeValue);
      return o?.fields?.answered_sessions?.completeValue!==null&&o?.fields?.answered_sessions?.completeValue!==undefined&&keys.every(k=>finite(h?.fields?.[k]?.completeValue));});
  };
  if(partial&&finite(metrics.callHandlingSeconds)&&finite(metrics.handledCalls)&&!sameObservedPlatforms('callHandlingSeconds','handledCalls')){
    issue('INCONSISTENT_OBSERVED_PLATFORM_COVERAGE','generalAhtSeconds');put('generalAhtSeconds',null,'Call Handling Time / Handled Calls',{dependencies:['callHandlingSeconds','handledCalls']});
  }else derived('generalAhtSeconds',['callHandlingSeconds','handledCalls'],'Call Handling Time / Handled Calls',(h,c)=>c>0?h/c:null);
  derived('documentedAhtSeconds',['documentedHandlingSeconds','documentedCalls'],'Documented Handling Time / Documented Calls',(h,c)=>c>0?h/c:null);
  derived('emailHandlingSeconds',['handledEmails'],'Handled Emails * emailTargetSeconds',n=>n*config.emailTargetSeconds);
  platformSum('availableIdleSeconds',['fusecomIdleSeconds','fusenetIdleSeconds'],'FuseCom Idle + FuseNet Idle');
  const trueDeps=['availableIdleSeconds','herodashAvailableSeconds','herodashOnTaskSeconds','herodashHandlingSeconds'];
  const trueBasis='Idle + HeroDash Available + OnTask - HeroDash Handling';
  if(partial){
    const fuse=metrics.availableIdleSeconds, heroKeys=trueDeps.slice(1), hero=heroKeys.every(k=>finite(metrics[k]))?metrics.herodashAvailableSeconds+metrics.herodashOnTaskSeconds-metrics.herodashHandlingSeconds:null;
    const compatible=compatibleHeroDashActivityPerformance(source?.heroDashActivity,source?.heroDashPerformance,period);
    const usableHero=finite(hero)&&hero>=0&&(compatible||functional);
    if(finite(hero)&&!compatible)issue('HERODASH_ACTIVITY_PERFORMANCE_COVERAGE_INCOMPATIBLE','trueAvailableSeconds');
    if(finite(hero)&&hero<0)issue('NEGATIVE_CALCULATION','trueAvailableSeconds','Negative HeroDash contribution excluded from observed subtotal.');
    const contributions=[...(finite(fuse)?[trueDeps[0]]:[]),...(usableHero?heroKeys:[])];
    if(contributions.length)put('trueAvailableSeconds',(finite(fuse)?fuse:0)+(usableHero?hero:0),trueBasis,{status:'OBSERVED_PARTIAL',dependencies:trueDeps,contributingMetrics:contributions,unresolvedMetrics:trueDeps.filter(k=>!contributions.includes(k)),coverageReason:'Observed availability subtotal; unavailable HeroDash terms are never individually substituted with zero.'});
    else {issue('UNRESOLVED_DEPENDENCY','trueAvailableSeconds');put('trueAvailableSeconds',null,trueBasis,{dependencies:trueDeps});}
  }else derived('trueAvailableSeconds',trueDeps,trueBasis,(i,a,o,h)=>i+a+o-h);
  platformSum('handledChats',platformKeys('HandledChats'),'SUM platform handled chats');
  platformSum('chatHandlingSeconds',platformKeys('ChatHandlingSeconds'),'SUM platform concurrency-adjusted chat time');
  platformSum('shrinkageSeconds',['fusecomShrinkageSeconds','fusenetShrinkageSeconds','herodashBioBreakSeconds','herodashTrainingSeconds'],'SUM source-specific shrinkage');
  if(functional)platformSum('totalWorkSeconds',['emailHandlingSeconds','callHandlingSeconds','chatHandlingSeconds'],'Observed Email + Call + Chat Handling');
  else derived('totalWorkSeconds',['emailHandlingSeconds','callHandlingSeconds','chatHandlingSeconds'],'Email + Call + Chat Handling',(...v)=>sum(v));
  derived('occupancyRatio',['totalWorkSeconds','trueAvailableSeconds'],'Work / (Work + True Available)',(w,a)=>w/(w+a),{ratio:true});
  derived('utilizationRatio',['totalWorkSeconds','trueAvailableSeconds','shrinkageSeconds'],'(Work + True Available) / (Work + True Available + Shrinkage)',(w,a,s)=>(w+a)/(w+a+s),{ratio:true});
  derived('phoneOccupancyRatio',['callHandlingSeconds','trueAvailableSeconds'],'Call Handling / (Call Handling + True Available)',(h,a)=>h/(h+a),{ratio:true});
  derived('availableShiftSeconds',['scheduledSeconds','regularActualSeconds'],'MAX(Scheduled, Regular Actual) * productiveShiftFactor',(s,r)=>Math.max(s,r)*config.productiveShiftFactor);
  derived('remainingAvailableSeconds',['availableShiftSeconds','phoneOccupancyRatio'],'Available Shift * (1 - Phone Occupancy)',(s,p)=>s*(1-p));
  derived('emailOccupancyRatio',['emailHandlingSeconds','remainingAvailableSeconds'],'Email Handling / Remaining Available',(h,a)=>h/a,{ratio:true});
  derived('finalOccupancyRatio',['phoneOccupancyRatio','emailOccupancyRatio'],'Phone Occupancy + Email Occupancy * (1 - Phone Occupancy)',(p,e)=>p+e*(1-p),{ratio:true});
  platformSum('ringingSeconds',platformKeys('RingingSeconds'),'SUM platform ringing durations');
  derived('phoneSeconds',['callHandlingSeconds','trueAvailableSeconds','ringingSeconds'],'Call Handling + True Available + identity-mapped Ringing',(...v)=>sum(v));
  derived('productiveShiftSeconds',['actualHoursLessTrainingSeconds'],'Actual Hrs(Less Training) * productiveShiftFactor',a=>a*config.productiveShiftFactor);
  derived('remainingShiftSeconds',['productiveShiftSeconds','phoneSeconds'],'Productive Shift - Phone Hours',(p,h)=>p-h,{allowNegative:true});
  derived('expectedEmails',['remainingShiftSeconds'],'Remaining Shift / emailTargetSeconds',r=>r/config.emailTargetSeconds,{allowNegative:true});
  // Exact observed WFM IFERROR(...,1) only for a KNOWN zero denominator.
  // An absent input is not an Excel division error and must stay null.
  derived('actualEmailOccupancyRatio',['handledEmails','expectedEmails'],'Handled Emails / Expected Emails; known zero denominator -> WFM 1',(h,e)=>e===0?1:h/e,{allowNegative:true,ratio:true});
  if(metrics.expectedEmails===0&&metrics.actualEmailOccupancyRatio===1)issue('WFM_EMAIL_ZERO_DENOMINATOR_FALLBACK','actualEmailOccupancyRatio');
  const efficiencyDeps=['phoneOccupancyRatio','phoneSeconds','actualEmailOccupancyRatio','remainingShiftSeconds'];
  const efficiencyFormula='MIN(1, (Phone Occupancy * Phone Hours + Email Occupancy * Remaining Shift) / (Phone Hours + Remaining Shift))';
  let efficiencyCoverage=partial?evaluateEfficiencyCoverage({source,timesheet,period,metrics}):null;
  // Reference calculations may use observed totals despite reporting-date or
  // source completeness warnings. Actual numeric inputs are still required.
  if(functional&&partial&&finite(metrics.productiveShiftSeconds)&&metrics.productiveShiftSeconds>0&&efficiencyDeps.every(k=>finite(metrics[k]))&&(metrics.expectedEmails!==0||metrics.remainingShiftSeconds===0&&metrics.handledEmails===0)){
    const warnings=efficiencyCoverage?.reasons??[];
    efficiencyCoverage={...efficiencyCoverage,status:'REFERENCE_ONLY',basis:'OBSERVED_AVAILABLE_INPUTS',warnings,reasons:[]};
    for(const warning of warnings)issue(warning,'efficiencyRatio');
  }
  if(efficiencyCoverage?.status==='UNAVAILABLE'){
    put('efficiencyRatio',null,efficiencyFormula,{dependencies:efficiencyDeps,efficiencyCoverage});
    for(const reason of efficiencyCoverage.reasons)issue(reason,'efficiencyRatio');
  }else{
    derived('efficiencyRatio',efficiencyDeps,efficiencyFormula,(p,h,e,r)=>Math.min(1,(p*h+e*r)/(h+r)),{allowNegative:true,ratio:true});
    if(efficiencyCoverage){
      if(!finite(metrics.efficiencyRatio)||metrics.efficiencyRatio<0||metrics.efficiencyRatio>1){
        efficiencyCoverage.status='UNAVAILABLE';efficiencyCoverage.reasons.push('EFFICIENCY_RATIO_INVALID');
        put('efficiencyRatio',null,efficiencyFormula,{dependencies:efficiencyDeps,efficiencyCoverage});issue('EFFICIENCY_RATIO_INVALID','efficiencyRatio');
      }else{
        Object.assign(metricEvidence.efficiencyRatio,{status:'OBSERVED_PARTIAL',referenceOnly:true,efficiencyCoverage});
        issue('EFFICIENCY_OBSERVED_COVERAGE_REFERENCE_ONLY','efficiencyRatio');
      }
    }
  }
  if(metrics.remainingShiftSeconds<0&&metrics.efficiencyRatio!==null)issue('EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY','efficiencyRatio');
  if(metrics.ringingSeconds>0)issue('RINGING_MATCHED_BY_ID_NOT_WFM_NAME_MISMATCH','phoneSeconds');
  if(metrics.referenceOtSeconds===null)issue('REFERENCE_OT_UNVERIFIED','actualHoursLessTrainingSeconds');
  if(timesheet.issues?.length)issue('PHASE3_TIMESHEET_ISSUES','workforce');
  return {sibsId:id,taskOrder:timesheet.taskOrder,eligibility:timesheet.eligibility,...(windowed?{reportWindow:effective}:{}),status:'PROVISIONAL_EMPLOYEE_SUMMARY_ONLY',metrics,metricEvidence,issues,sourceEvidence:source??null,timesheetEvidence:timesheet};
}

export function calculateEmployeeSummary({sourceReport,timesheetReport,config={},zeroEvidence=[],functional=false}) {
  const c=validateSummaryConfig(config);
  if(sourceReport?.status!=='PROVISIONAL_SOURCE_EVIDENCE_ONLY'||timesheetReport?.status!=='PROVISIONAL_TIMESHEET_EVIDENCE_ONLY')throw Error('PHASE2_AND_PHASE3_REPORTS_REQUIRED');
  const period=monthlyPeriod(sourceReport.period?.month);
  if(!periodMatches(sourceReport.period,period)||!periodMatches(timesheetReport.period,period))throw Error('REPORT_PERIOD_MISMATCH');
  const sources=employeeIndex(sourceReport.employees), timesheets=employeeIndex(timesheetReport.employees);
  if(!timesheets.size)throw Error('REVIEWED_TIMESHEET_POPULATION_REQUIRED');
  for(const t of timesheets.values()){
    if(t.status!=='PROVISIONAL_TIMESHEET_EVIDENCE_ONLY'||!periodMatches(t.period,period)||typeof t.taskOrder!=='string'||!t.taskOrder.trim()||
       !object(t.eligibility)||t.eligibility.basis!=='REVIEWED_MANIFEST_NOT_HISTORICAL_ROSTER_PROOF'||
       dateOnly(t.eligibility.from)!==t.eligibility.from||dateOnly(t.eligibility.to)!==t.eligibility.to||!t.eligibility.from||!t.eligibility.to||
       t.eligibility.from<period.from||t.eligibility.to>period.last||t.eligibility.from>t.eligibility.to)throw Error('INVALID_TIMESHEET_EMPLOYEE_SCOPE');
  }
  const zeros=zeroIndex(zeroEvidence,timesheets,period);
  const employees=[...timesheets.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([id,t])=>summarizeEmployee(id,sources.get(id),t,period,c,zeros.get(id)??new Map(),sourceReport.emailDiagnostics,sourceReport.coverageMode==='OBSERVED_PARTIAL',sourceReport.windowedSources===true,functional));
  return {status:'PROVISIONAL_EMPLOYEE_SUMMARY_ONLY',methodology:'WFM_OCTOBER_2026_PHASE4_CANDIDATE_V1',period,config:c,
    units:{duration:'seconds',ratio:'fraction_0_to_1_when_valid',count:'number'},
    sourceSelection:sourceReport.selection??null,emailDiagnostics:sourceReport.emailDiagnostics??null,fieldMappings:timesheetReport.fieldMappings??null,
    population:{basis:'REVIEWED_PHASE3_MANIFEST_NOT_HISTORICAL_ROSTER_PROOF',employees:employees.length,sourceOnlyEmployeeCount:[...sources.keys()].filter(id=>!timesheets.has(id)).length},
    limitations:['Observed source totals are not verified full-month coverage; runtime partial platform subtotals are not complete totals. Absent sources are not assumed zero. Review assertions are not independently validated.','Only selected timesheet employees are included. Partial eligibility windows require matching operational source windows; indivisible straddling aggregates are not allocated. Historical Task Order scope remains unverified.','Email uses latest observed monthly case attribution, not exact WFM export row-count parity. Chat uses Phase 2 normalized timestamp concurrency.','Ringing uses mapped employee ID, not the WFM ID/name mismatch. Reference OT must be supplied; blank workbook OT is not silently zero.','Undefined ratios remain null instead of WFM spreadsheet error-to-zero fallbacks. Known zero expected emails uses the WFM email occupancy fallback and is flagged. Negative remaining hours/expected emails are retained as diagnostic reference values.','No Task Order aggregation, scoring, ranking, incentives, persistence, API or publication in this phase.',...(sourceReport.limitations??[]),...(timesheetReport.limitations??[])],employees};
}
