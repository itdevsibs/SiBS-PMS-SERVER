// Reference incentive estimates only. Never authorize payroll or publish scores.
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { monthlyPeriod } from './employeeSourceAggregationService.js';
import { DEFAULT_KPI_CONFIG } from './employeeKpiScoringService.js';

const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,allowed)=>obj(v)&&Object.keys(v).every(k=>allowed.includes(k));
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const money=v=>Number.isSafeInteger(v)&&v>=0&&v<=1000000;
const date=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const identity=v=>typeof v==='string'&&/^(?:SIB-)?\d{1,15}$/i.test(v)?v.replace(/^SIB-/i,'').replace(/^0+(?=\d)/,''):null;
const trainingStates=['NOT_REQUIRED','PASSED','FAILED','UNKNOWN'];
const invalid=()=>{throw Error('INVALID_INCENTIVE_EVIDENCE');};
export const DEFAULT_INCENTIVE_AMOUNTS=Object.freeze({verySatisfactory:2000,satisfactory:1000});
export function validateIncentiveAmounts(input={}){
  if(!keys(input,['verySatisfactory','satisfactory']))throw Error('INVALID_INCENTIVE_POLICY');
  const amounts={...DEFAULT_INCENTIVE_AMOUNTS,...input};
  if(!Object.values(amounts).every(money)||amounts.verySatisfactory<amounts.satisfactory)throw Error('INVALID_INCENTIVE_POLICY');
  return amounts;
}
// A reviewed aggregate is not a raw escalation/training record. Exact employee/date/TO
// scope prevents applying last month's or another task order's clearance.
export function validateIncentiveEvidence(input,month){
  const period=monthlyPeriod(month);
  if(!keys(input,['version','month','sourceReference','employees'])||input.version!==1||input.month!==month||typeof input.sourceReference!=='string'||!input.sourceReference.trim()||input.sourceReference.length>200||!Array.isArray(input.employees)||input.employees.length>1000)invalid();
  const employees=new Map();
  for(const e of input.employees){
    if(!keys(e,['sibsId','taskOrder','from','to','callOutCount','trainingStatus'])||!identity(e.sibsId)||!/^TO[1-9]\d{0,8}$/.test(e.taskOrder??'')||!date(e.from)||!date(e.to)||e.from<period.from||e.to>period.last||e.from>e.to||!(e.callOutCount===null||Number.isSafeInteger(e.callOutCount)&&e.callOutCount>=0)||!trainingStates.includes(e.trainingStatus))invalid();
    const id=identity(e.sibsId);if(employees.has(id))invalid();employees.set(id,{...e,sibsId:id});
  }
  return {status:'AVAILABLE',employees};
}
// Bounded, read-only server-managed file. Never expose the file path or its source label.
export async function readIncentiveEvidence(month,{directory=process.env.EMPLOYEE_INCENTIVE_EVIDENCE_DIR}={}){
  monthlyPeriod(month);
  if(!directory)return {status:'NOT_CONFIGURED',employees:new Map()};
  if(!isAbsolute(directory))return {status:'INVALID',employees:new Map()};
  let handle;
  try{
    handle=await open(join(directory,`${month}.json`),'r');
    const stat=await handle.stat();if(!stat.isFile()||stat.size>512*1024)invalid();
    const buffer=Buffer.alloc(512*1024+1);let offset=0;
    while(offset<buffer.length){const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,null);if(!bytesRead)break;offset+=bytesRead;}
    if(offset>512*1024)invalid();
    return validateIncentiveEvidence(JSON.parse(buffer.subarray(0,offset).toString('utf8')),month);
  }catch(e){return {status:e?.code==='ENOENT'?'NOT_FOUND':'INVALID',employees:new Map()};}
  finally{if(handle)await handle.close().catch(()=>{});}
}
const components=['quality','documentedAht','efficiency','attendance','tardiness'];
function scoreValid(k){
  if(!['REFERENCE_ONLY','PROVISIONAL_CANDIDATE'].includes(k.status)||!finite(k.totalPoints)||k.totalPoints<0||k.totalPoints>100)return false;
  if(!components.every(c=>{const v=k.components?.[c];return v&&finite(v.points)&&finite(v.maxPoints)&&v.maxPoints>0&&v.points>=0&&v.points<=v.maxPoints&&['REFERENCE_ONLY','PROVISIONAL_CANDIDATE'].includes(v.status)&&(k.status!=='PROVISIONAL_CANDIDATE'||v.status==='PROVISIONAL_CANDIDATE');}))return false;
  return Math.abs(components.reduce((s,c)=>s+k.components[c].points,0)-k.totalPoints)<1e-7&&Math.abs(components.reduce((s,c)=>s+k.components[c].maxPoints,0)-100)<1e-7;
}
// Shared snapshot diagnostics: partial points are never normalized to 100,
// used for a tier, or interpreted as an approved score.
const safeCode=v=>typeof v==='string'&&/^[A-Z0-9_]{1,100}$/.test(v)?v:null;
function componentProgress(k,summary){
  const detail=Object.fromEntries(components.map(key=>{
    const c=k.components?.[key];
    const max=finite(c?.maxPoints)&&c.maxPoints>0&&c.maxPoints<=100?c.maxPoints:null;
    const usable=max!==null&&finite(c?.points)&&c.points>=0&&c.points<=max&&['REFERENCE_ONLY','PROVISIONAL_CANDIDATE'].includes(c.status);
    return [key,{points:usable?c.points:null,maxPoints:max,status:usable?c.status:'UNAVAILABLE',reason:safeCode(c?.reason),missingInputs:Object.entries(c?.inputs??{}).filter(([key,v])=>/^[a-zA-Z][a-zA-Z0-9]{0,80}$/.test(key)&&!finite(v?.value)).map(([key])=>key)}];
  }));
  const available=Object.values(detail).filter(c=>c.points!==null);
  const missingEfficiencyInputs=['callHandlingSeconds','trueAvailableSeconds','ringingSeconds','actualHoursLessTrainingSeconds','handledEmails'].filter(key=>!finite(summary?.metrics?.[key]));
  return {components:detail,availableComponents:available.length,subtotalPoints:available.length?available.reduce((n,c)=>n+c.points,0):null,availableWeight:available.reduce((n,c)=>n+c.maxPoints,0),missingEfficiencyInputs};
}
export function incentiveTaskOrderCoverage(employees){
  const groups=new Map();
  for(const e of employees){
    if(!groups.has(e.taskOrder))groups.set(e.taskOrder,{taskOrder:e.taskOrder,evaluated:0,complete:0,incomplete:0,positiveTier:0,missingComponents:Object.fromEntries(components.map(k=>[k,0])),missingEfficiencyInputs:{}});
    const g=groups.get(e.taskOrder);g.evaluated++;g[e.totalPoints===null?'incomplete':'complete']++;if(e.tierAmount>0)g.positiveTier++;
    for(const key of components)if(e.kpiProgress.components[key].points===null)g.missingComponents[key]++;
    if(e.kpiProgress.components.efficiency.points===null)for(const key of e.kpiProgress.missingEfficiencyInputs)g.missingEfficiencyInputs[key]=(g.missingEfficiencyInputs[key]??0)+1;
  }
  return [...groups.values()].sort((a,b)=>a.taskOrder.localeCompare(b.taskOrder,'en',{numeric:true}));
}
export function calculateEmployeeIncentives(report,evidence={status:'NOT_CONFIGURED',employees:new Map()},overrides={}){
  const amounts=validateIncentiveAmounts(overrides),period=monthlyPeriod(report.period.month);
  const thresholds=report.kpi?.config?.thresholds??report.configuration?.scoring?.thresholds??DEFAULT_KPI_CONFIG.thresholds;
  if(!finite(thresholds.satisfactory)||!finite(thresholds.verySatisfactory)||thresholds.satisfactory<0||thresholds.verySatisfactory>100||thresholds.satisfactory>=thresholds.verySatisfactory)throw Error('INVALID_INCENTIVE_POLICY');
  const monthClosed=typeof report.asOfManilaDate==='string'&&report.asOfManilaDate>period.last;
  const summaries=new Map((report.summary?.employees??[]).map(s=>[s.sibsId,s]));
  const employees=(report.kpi?.employees??[]).map(k=>{
    const reasons=[],valid=scoreValid(k),points=valid?k.totalPoints:null;
    const tier=points===null?null:points>=thresholds.verySatisfactory?'VS':points>=thresholds.satisfactory?'S':'U';
    const tierAmount=tier===null?null:tier==='VS'?amounts.verySatisfactory:tier==='S'?amounts.satisfactory:0;
    const raw=evidence.employees?.get(identity(k.sibsId));
    const matched=evidence.status==='AVAILABLE'&&raw&&raw.taskOrder===k.taskOrder&&raw.from===k.eligibility?.from&&raw.to===k.eligibility?.to;
    const callOutCount=matched?raw.callOutCount:null,trainingStatus=matched?raw.trainingStatus:'UNKNOWN';
    if(!valid)reasons.push('KPI_INCOMPLETE');else if(k.status==='REFERENCE_ONLY')reasons.push('KPI_REFERENCE_ONLY');
    if(!monthClosed)reasons.push('MONTH_NOT_CLOSED');
    if(!matched)reasons.push(raw?'EVIDENCE_SCOPE_MISMATCH':'ELIGIBILITY_EVIDENCE_UNAVAILABLE');
    if(callOutCount===null)reasons.push('CALL_OUTS_UNVERIFIED');else if(callOutCount>0)reasons.push('CALL_OUTS_RECORDED');
    if(trainingStatus==='UNKNOWN')reasons.push('TRAINING_UNVERIFIED');else if(trainingStatus==='FAILED')reasons.push('TRAINING_NOT_MET');
    if(tier==='U')reasons.push('KPI_BELOW_THRESHOLD');
    // Account gatekeeper notes are not wired to October AJ formula. Keep review visible.
    reasons.push('ACCOUNT_GATEKEEPERS_NOT_EVALUATED');
    const failed=callOutCount>0||trainingStatus==='FAILED',pass=callOutCount===0&&['PASSED','NOT_REQUIRED'].includes(trainingStatus);
    const referenceEligibility=failed||tier==='U'?'NOT_QUALIFIED':valid&&pass?'QUALIFIED':'PENDING_VERIFICATION';
    // A reference score (including U) is not a definitive employment/payroll outcome.
    const eligibility=failed?'NOT_QUALIFIED':monthClosed&&k.status==='PROVISIONAL_CANDIDATE'&&valid?referenceEligibility:'PENDING_VERIFICATION';
    const estimatedAmount=referenceEligibility==='NOT_QUALIFIED'?0:referenceEligibility==='QUALIFIED'?tierAmount:null;
    return {sibsId:k.sibsId,employeeName:summaries.get(k.sibsId)?.employeeName??null,kpiProgress:componentProgress(k,summaries.get(k.sibsId)),taskOrder:k.taskOrder,eligibilityWindow:k.eligibility,totalPoints:points,kpiStatus:k.status,tier,tierAmount,callOutCount,trainingStatus,referenceEligibility,eligibility,estimatedAmount,approvedAmount:null,reasons};
  });
  const counts={evaluated:employees.length,qualified:0,notQualified:0,pending:0,estimatedCount:0,estimatedTotal:0,potentialCount:0,potentialTotal:0};
  for(const e of employees){counts[e.eligibility==='QUALIFIED'?'qualified':e.eligibility==='NOT_QUALIFIED'?'notQualified':'pending']++;if(e.estimatedAmount!==null){counts.estimatedCount++;counts.estimatedTotal+=e.estimatedAmount;}if(e.tierAmount!==null){counts.potentialCount++;counts.potentialTotal+=e.tierAmount;}}
  return {employees,counts,taskOrderCoverage:incentiveTaskOrderCoverage(employees),qualificationCoverage:{reviewedCallOuts:employees.filter(e=>e.callOutCount!==null).length,reviewedTraining:employees.filter(e=>e.trainingStatus!=='UNKNOWN').length,positiveTier:employees.filter(e=>e.tierAmount>0).length,positiveEstimates:employees.filter(e=>e.estimatedAmount>0).length,unknownEstimates:employees.filter(e=>e.estimatedAmount===null).length},policy:{version:'US_VISA_INCENTIVE_REFERENCE_V1',currency:'PHP',amounts,thresholds,callOutRequirement:'ZERO_REVIEWED_CALL_OUTS',trainingRequirement:'REVIEWED_PASS_OR_NOT_REQUIRED',accountGatekeepers:'NOT_EVALUATED',monthClosed},evidenceStatus:evidence.status,officialPublicationAllowed:false,payoutAllowed:false};
}
