import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createSharedEmployeeTimesheetCollector} from '../src/services/kpi/usVisa/employeeKpi/employeeTimesheetSharedWorkforceService.js';
import {createEmployeeKpiReportService} from '../src/services/kpi/usVisa/employeeKpi/employeeKpiReportService.js';
import {createCachedEmployeeKpiReportService} from '../src/services/kpi/usVisa/employeeKpi/employeeKpiCachedReportService.js';
import {createEmployeeKpiCache} from '../src/services/cache/employeeKpiCacheService.js';
import {createEmployeeKpiHandlers} from '../src/controllers/usVisa/employeeKpiController.js';

const month='2026-10', dateFrom='2026-10-01',dateTo='2026-10-31';
const employees=[{sibsId:'1001',kronosEmployeeId:71,taskOrder:'TO10',from:dateFrom,to:dateTo},{sibsId:'1002',kronosEmployeeId:72,taskOrder:'TO4',from:dateFrom,to:dateTo}];
const employeeNames={'1001':'Test Agent A','1002':'Test Agent B'};
const mappings={scheduledHours:{path:'scheduled_hours',unit:'hours'},breakHours:{path:'break_hours',unit:'hours'},sourceActualHours:{path:'gy_tracker_wh',unit:'hours'},referenceOtHours:{path:'reference_ot',unit:'hours'}};
const dates=(from,to)=>{const out=[];for(let t=Date.parse(from);t<=Date.parse(to);t+=86400000)out.push(new Date(t).toISOString().slice(0,10));return out;};
const payload=data=>({success:true,data,pagination:{currentPage:1,totalPages:data.length?1:0,totalRecords:data.length}});
function fixture(){
  const calls=[];let forbiddenRoster=0,transportFailure=null,mutate=(_endpoint,rows)=>rows,mutatePayload=(_endpoint,p)=>p;
  const request=async(endpoint,{params})=>{calls.push({endpoint,params});if(transportFailure?.(endpoint,params))throw Object.assign(Error('private network error'),{code:'KRONOS_TEST_FAILURE'});
    const ds=dates(params.date_from,params.date_to);let rows;
    if(endpoint.endsWith('employee-schedules')){const e=employees.find(e=>e.sibsId===params.gy_emp_code);assert.ok(e);rows=ds.map(d=>({gy_emp_id:e.kronosEmployeeId,gy_sched_id:Number(d.slice(-2)),gy_sched_day:d,gy_sched_mode:1,gy_sched_login:'08:00:00',gy_sched_logout:'17:00:00',scheduled_hours:8}));}
    else if(endpoint.endsWith('employee-attendance')){assert.equal(Number(params.account_id),20);assert.equal(params.gy_emp_code,undefined);rows=employees.flatMap(e=>ds.map(d=>({gy_emp_code:e.sibsId,gy_emp_id:e.kronosEmployeeId,gy_acc_id:20,gy_tracker_id:e.kronosEmployeeId*100+Number(d.slice(-2)),gy_tracker_date:d,gy_tracker_login:`${d}T00:00:00Z`,gy_tracker_logout:`${d}T09:00:00Z`,gy_tracker_wh:8,break_hours:1,reference_ot:0})));}
    else if(endpoint.endsWith('leave-management')){assert.equal(Number(params.account_id),20);rows=[];}
    else throw Error('Unexpected endpoint '+endpoint);
    return mutatePayload(endpoint,payload(mutate(endpoint,rows,params)),params);
  };
  return {calls,request,mutate:f=>{mutate=f;},failure:f=>{transportFailure=f;},mutatePayload:f=>{mutatePayload=f;},rosterLookup:()=>{forbiddenRoster++;throw Error('Current roster lookup forbidden');},rosterCalls:()=>forbiddenRoster};
}
async function loadActualRepositories(f){
  // Real repository source; only the external API and current roster lookup mocked.
  const src=rel=>readFileSync(new URL('../../../../'+rel,import.meta.url),'utf8');
  const api=new vm.SyntheticModule(['getKronosApiResponse'],function(){this.setExport('getKronosApiResponse',f.request);});
  const roster=new vm.SyntheticModule(['findUsVisaRosterEmployeeUids'],function(){this.setExport('findUsVisaRosterEmployeeUids',f.rosterLookup);});
  const names=new vm.SourceTextModule(src('services/kronos/kronosAttendanceEmployeeNames.js'));
  const durations=new vm.SourceTextModule(src('services/kronos/kronosEmployeeKpiDurationEvidence.js'));
  const repo=async file=>{const mod=new vm.SourceTextModule(src('repositories/kronos/'+file));await mod.link(spec=>{if(spec.includes('kronosApiClient.js'))return api;if(spec.includes('usVisaEmployeeScopeRepository.js'))return roster;if(spec.includes('kronosAttendanceEmployeeNames.js'))return names;if(spec.includes('kronosEmployeeKpiDurationEvidence.js'))return durations;throw Error('Unexpected import '+spec);});await mod.evaluate();return mod.namespace;};
  const tracker=await repo('kronosTrackerRepository.js'),schedule=await repo('kronosAttendanceRepository.js'),leave=await repo('kronosLeaveManagementRepository.js');
  const collect=createSharedEmployeeTimesheetCollector({attendancePartitions:tracker.attendanceDatePartitions,fetchAttendance:tracker.getKronosOptimizedAttendanceEmployeeDayRows,fetchSchedules:schedule.getKronosAttendanceSheetScheduleData,fetchLeave:leave.getKronosUsVisaLeaveRows});
  return {collect,tracker,schedule,leave};
}
const run=(collect,options={})=>collect({month,employees,employeeNames,fieldMappings:mappings,asOfManilaDate:'2026-12-03',...options});
const byEndpoint=(f,name)=>f.calls.filter(c=>c.endpoint.endsWith(name)).length;
const vmTest=(name,fn)=>test(name,{skip:!vm.SourceTextModule&&'Run with --experimental-vm-modules'},fn);

vmTest('actual shared repositories: account-wide weekly attendance, bulk leave, verified internal-ID schedules and explicit durations',async()=>{
 const f=fixture(),{collect}=await loadActualRepositories(f);const r=await run(collect);
 assert.equal(r.employees.length,2);assert.equal(f.rosterCalls(),0);assert.equal(byEndpoint(f,'employee-schedules'),2);assert.equal(byEndpoint(f,'employee-attendance'),5);assert.equal(byEndpoint(f,'leave-management'),1);
 for(const e of r.employees){assert.equal(e.scheduledSeconds,31*8*3600);assert.equal(e.regularActualSeconds,31*8*3600);assert.equal(e.attendanceRatio,1);assert.equal(e.tardinessSeconds,0);assert.equal(e.referenceOtSeconds,0);assert.equal(e.coverage.attendance.status,'FETCHED');assert.equal(e.days[0].source.shiftSpanSeconds,9*3600);}
 assert.equal(r.diagnostics.attendancePartitions.length,5);
});
vmTest('unconfigured duration mappings preserve unknown paid hours; cached WoW reads are reused without leaking private evidence',async()=>{
 const f=fixture(),{collect,tracker,schedule,leave}=await loadActualRepositories(f);
 const args={kronosAccountId:20,employeeUids:employees.map(e=>e.sibsId),dateFrom,dateTo};
 const wow=await tracker.getKronosOptimizedAttendanceEmployeeDayRows(args);assert.equal(wow.rows.length,62);assert.ok(wow.rows.every(r=>!Object.hasOwn(r,'employeeKpiEvidence')));
 const schedules=await schedule.getKronosAttendanceSheetScheduleData({...args,accountName:'US Visa',verifiedRosterUids:args.employeeUids,verifiedRosterNamedUids:args.employeeUids,seedEmployees:employees.map(e=>({employeeUid:e.sibsId,gyEmpId:e.kronosEmployeeId,kronosAccountId:20}))});assert.ok(schedules.schedules.every(r=>!Object.hasOwn(r,'employeeKpiEvidence')));
 await leave.getKronosUsVisaLeaveRows({dateFrom,dateTo});const count=f.calls.length;
 const r=await run(collect,{fieldMappings:{}});assert.equal(f.calls.length,count);
 for(const e of r.employees){assert.equal(e.coverage.attendance.status,'FETCHED');assert.equal(e.scheduledSeconds,null);assert.equal(e.regularActualSeconds,null);assert.equal(e.referenceOtSeconds,null);assert.equal(e.days[0].source.scheduledSpanSeconds,32400);assert.ok(e.issues.includes('BREAK_DURATION_UNVERIFIED'));}
 assert.equal(r.diagnostics.attendancePartitions.reduce((n,p)=>n+p.requestCount,0),0);assert.equal(r.diagnostics.scheduleCacheHits,2);assert.equal(r.diagnostics.scheduleRequests,0);assert.equal(r.diagnostics.leaveRequests,0);
});
vmTest('configured path cache is separate; explicit refresh fetches again and default consumers retain legacy projection',async()=>{
 const f=fixture(),{collect,tracker}=await loadActualRepositories(f);await run(collect,{fieldMappings:{}});let count=f.calls.length;
 await run(collect);assert.equal(f.calls.length-count,7);count=f.calls.length;await run(collect);assert.equal(f.calls.length,count);await run(collect,{forceRefresh:true});assert.equal(f.calls.length-count,8);
 const normal=await tracker.getKronosOptimizedAttendanceEmployeeDayRows({kronosAccountId:20,employeeUids:['1001'],dateFrom,dateTo});assert.ok(normal.rows.every(r=>!Object.hasOwn(r,'employeeKpiEvidence')));
});
vmTest('schedule revisions select highest verified ID; conflicting equal IDs invalidate only that employee day',async()=>{
 const f=fixture();f.mutate((ep,rows,params)=>ep.endsWith('employee-schedules')&&params.gy_emp_code==='1001'?[...rows,{...rows[0],gy_sched_id:101,scheduled_hours:7},{...rows[1],scheduled_hours:7}]:rows);
 const {collect}=await loadActualRepositories(f),r=await run(collect),a=r.employees[0],b=r.employees[1];
 assert.equal(a.days[0].source.scheduleRevisionId,101);assert.equal(a.days[0].scheduledSeconds,7*3600);assert.equal(a.days[1].source.scheduleResolution,'CONFLICTING_SCHEDULE_REVISION');assert.equal(a.days[1].scheduledSeconds,null);assert.equal(a.days[2].scheduledSeconds,8*3600);assert.equal(b.scheduledSeconds,31*8*3600);
});
vmTest('internal-only trackers resolve through ledger identity; mismatched identity and multi-trackers fail closed',async()=>{
 const f=fixture();f.mutate((ep,rows)=>{if(!ep.endsWith('employee-attendance'))return rows;const out=rows.map(r=>{if(r.gy_emp_code==='1001'&&r.gy_tracker_date===dateFrom){const {gy_emp_code,...rest}=r;return rest;}if(r.gy_emp_code==='1001'&&r.gy_tracker_date==='2026-10-02')return {...r,gy_emp_id:72};return r;});const third=out.find(r=>r.gy_emp_code==='1001'&&r.gy_tracker_date==='2026-10-03');return third?[...out,{...third,gy_tracker_id:9000}]:out;});
 const {collect}=await loadActualRepositories(f),r=await run(collect),a=r.employees[0];assert.equal(a.days[0].regularSeconds,28800);assert.equal(a.days[1].regularSeconds,null);assert.equal(a.days[2].regularSeconds,null);assert.equal(a.days[3].regularSeconds,28800);assert.equal(r.employees[1].days[1].regularSeconds,null);assert.equal(a.coverage.attendance.status,'UNAVAILABLE');
});
vmTest('failed partition retains other daily evidence; no tracker is not verified absence; failure message sanitized',async()=>{
 const f=fixture();f.failure((ep,p)=>ep.endsWith('employee-attendance')&&p.date_from==='2026-10-11');const {collect}=await loadActualRepositories(f),r=await run(collect);const a=r.employees[0];assert.equal(a.days[0].regularSeconds,28800);assert.equal(a.days[10].regularSeconds,null);assert.equal(a.days[10].source.attendancePartitionStatus,'UNAVAILABLE');assert.equal(a.days[17].regularSeconds,28800);assert.equal(a.regularActualSeconds,null);assert.equal(a.coverage.attendance.code,'KRONOS_TEST_FAILURE');assert.ok(!JSON.stringify(r).includes('private network error'));
});
vmTest('bulk leave verified against candidate identity; approved leave differs from unverified absence',async()=>{
 const f=fixture();f.mutate((ep,rows)=>ep.endsWith('employee-attendance')?rows.filter(r=>r.gy_tracker_date!==dateFrom):ep.endsWith('leave-management')?[{employee_code:'1001',gy_emp_id:71,leave_id:1,leave_status:1,leave_remarks:'approved',leave_filed:'2026-09-01',leave_date_from:dateFrom,leave_date_to:dateFrom,leave_day:1,leave_period_one:0,leave_period_two:0}]:rows);
 const {collect}=await loadActualRepositories(f),r=await run(collect);assert.equal(r.employees[0].days[0].finalTag,'Leave');assert.equal(r.employees[1].days[0].finalTag,null);assert.equal(r.employees[0].days[0].regularSeconds,0);
 const historical=await run(collect,{employees:[{...employees[0],historicalAccountCoverageUnverified:true}]});assert.equal(historical.employees[0].coverage.leave.code,'HISTORICAL_LEAVE_ACCOUNT_COVERAGE_UNVERIFIED');assert.equal(historical.employees[0].days[0].finalTag,null);
});
vmTest('runtime shared collector composes with source aggregation, summary, scoring and report cache',async()=>{
 const f=fixture(),{collect}=await loadActualRepositories(f);let snapshots=0;
 const ledger=employees.map(e=>({sibs_id:e.sibsId,task_order_raw:e.taskOrder,organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:e.kronosEmployeeId,kronos_user_status:0,us_visa_join_date:'2026-01-01',us_visa_departure_date:null,kronos_name:employeeNames[e.sibsId]}));
 const repo={populationCandidates:async()=>ledger,candidates:async()=>[],roster:async()=>ledger.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw})),occupancy:async()=>[],performance:async()=>[],activity:async()=>[],documented:async()=>[],emails:async()=>({current:[],observed:[]}),chats:async()=>[],quality:async()=>ledger.map(r=>({employee_uid:r.sibs_id,batch_id:1,row_count:1,valid_scores:1,score_sum:.95,missing_call_case_id:0}))};
 const now=()=>new Date('2026-12-03T13:00:00Z'),service=createCachedEmployeeKpiReportService({reportService:createEmployeeKpiReportService({withSnapshot:async w=>{snapshots++;return w(repo);},collectSharedWorkforce:collect,options:{fieldMappings:mappings},now}),cache:createEmployeeKpiCache({now:()=>+now(),ttlMs:{operational:60000,workforce:60000,report:60000}})});
 const first=await service.read(month);assert.equal(first.data.methodology,'US_VISA_EMPLOYEE_KPI_PHASE8F5_DYNAMIC_V1');assert.equal(first.data.kpi.employees[0].components.attendance.points,20);assert.equal(first.data.kpi.employees[0].components.tardiness.points,20);assert.equal(first.data.kpi.employees[0].totalPoints,null);assert.equal(first.data.officialPublicationAllowed,false);assert.equal(first.cache.degraded,false);assert.equal(f.calls.length,8);
 const h=createEmployeeKpiHandlers({getService:async()=>service,now:()=>+now()});const res={statusCode:200,set(){},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};await h.coverage({query:{year:2026,month:10}},res);assert.equal(res.statusCode,200);assert.equal(res.body.data.workforceRetrieval.mode,'SHARED_KRONOS_WORKFORCE');assert.equal(res.body.data.workforceRetrieval.scheduleRequests,2);assert.equal(res.body.data.workforceRetrieval.attendancePartitions.length,5);assert.equal(res.body.data.workforceRetrieval.durationEvidence.scheduledPaidResolved,62);assert.equal(res.body.data.workforceRetrieval.durationEvidence.actualBreakResolved,62);assert.ok(!JSON.stringify(res.body).includes('mappedValues'));assert.equal((await service.read(month)).cache.status,'HIT');assert.equal(f.calls.length,8);assert.equal(snapshots,1);await service.refresh(month);assert.equal(f.calls.length,16);assert.equal(snapshots,2);
});

vmTest('incomplete pagination accepted by legacy normalizer is not accepted as KPI evidence',async()=>{
 const f=fixture();f.mutatePayload((ep,p,params)=>{if(ep.endsWith('employee-attendance')&&params.date_from==='2026-10-11'||ep.endsWith('employee-schedules')&&params.gy_emp_code==='1002')delete p.pagination.totalRecords;return p;});
 const {collect}=await loadActualRepositories(f),r=await run(collect);assert.equal(r.employees[0].days[0].regularSeconds,28800);assert.equal(r.employees[0].days[10].regularSeconds,null);assert.equal(r.employees[0].coverage.attendance.code,'KRONOS_ATTENDANCE_PAGINATION_INVALID');assert.equal(r.employees[1].coverage.schedule.status,'UNAVAILABLE');assert.equal(r.employees[1].scheduledSeconds,null);
});

vmTest('default shared caches retain candidate fields; valid schedule break timestamps unlock scheduled hours without mapping guesses',async()=>{
 const f=fixture();f.mutate((ep,rows)=>ep.endsWith('employee-schedules')?rows.map(r=>({...r,gy_sched_breakout:'12:00:00',gy_sched_breakin:'13:00:00'})):ep.endsWith('employee-attendance')?rows.map(r=>({...r,gy_tracker_bh:1,gy_tracker_ot:0,gy_tracker_ath:'08:00:00'})):rows);
 const {collect,tracker,schedule,leave}=await loadActualRepositories(f);const args={kronosAccountId:20,employeeUids:employees.map(e=>e.sibsId),dateFrom,dateTo};
 const wow=await tracker.getKronosOptimizedAttendanceEmployeeDayRows(args);assert.ok(!JSON.stringify(wow).includes('kpiMappedValues'));assert.ok(!JSON.stringify(wow).includes('employeeKpiEvidence'));
 const normal=await schedule.getKronosAttendanceSheetScheduleData({...args,accountName:'US Visa',verifiedRosterUids:args.employeeUids,verifiedRosterNamedUids:args.employeeUids,seedEmployees:employees.map(e=>({employeeUid:e.sibsId,gyEmpId:e.kronosEmployeeId,kronosAccountId:20}))});assert.ok(!JSON.stringify(normal).includes('mappedValues'));
 await leave.getKronosUsVisaLeaveRows({dateFrom,dateTo});const count=f.calls.length;
 const observed=await run(collect,{fieldMappings:{}});assert.equal(f.calls.length,count);assert.equal(observed.employees[0].scheduledSeconds,31*28800);assert.equal(observed.employees[0].regularActualSeconds,null);assert.equal(observed.employees[0].referenceOtSeconds,null);
 const d=observed.employees[0].days[0].source.durationResolution;assert.equal(d.scheduled.basis,'SPAN_MINUS_SCHEDULE_BREAK_TIMESTAMPS');assert.equal(d.candidates.attendance.gy_tracker_wh.value,8);assert.equal(d.candidates.attendance.gy_tracker_bh.value,1);assert.equal(d.candidates.attendance.gy_tracker_ot.value,0);
 assert.equal(observed.diagnostics.durationEvidence.workingDays,62);assert.equal(observed.diagnostics.durationEvidence.scheduledFromBreakTimestamps,62);assert.equal(observed.diagnostics.durationEvidence.attendanceCandidateDays.gy_tracker_bh.numeric,62);
 const verified=await run(collect,{fieldMappings:{breakHours:{path:'gy_tracker_bh',unit:'hours'},sourceActualHours:{path:'gy_tracker_wh',unit:'hours'},referenceOtHours:{path:'gy_tracker_ot',unit:'hours'}}});assert.equal(verified.employees[0].regularActualSeconds,31*28800);assert.equal(verified.employees[0].referenceOtSeconds,0);assert.equal(verified.employees[0].attendanceRatio,1);assert.equal(verified.employees[0].tardinessSeconds,0);
});

vmTest('reference attendance is independent of unmapped paid durations and reaches scoring and coverage API',async()=>{
 const f=fixture();
 f.mutate((ep,rows)=>ep.endsWith('employee-attendance')?rows.filter(r=>r.gy_emp_code!=='1001'||r.gy_tracker_date!=='2026-10-12'):ep.endsWith('leave-management')?[{employee_code:'1001',gy_emp_id:71,leave_id:1,leave_status:1,leave_remarks:'approved',leave_filed:'2026-09-01',leave_date_from:'2026-10-12',leave_date_to:'2026-10-12',leave_day:1,leave_period_one:0,leave_period_two:0}]:rows);
 const {collect}=await loadActualRepositories(f);
 const ledger=employees.map(e=>({sibs_id:e.sibsId,task_order_raw:e.taskOrder,organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:e.kronosEmployeeId,kronos_user_status:0,us_visa_join_date:'2026-01-01',us_visa_departure_date:null,kronos_name:employeeNames[e.sibsId]}));
 const repo={populationCandidates:async()=>ledger,candidates:async()=>[],roster:async()=>ledger.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw})),occupancy:async()=>[],performance:async()=>[],activity:async()=>[],documented:async()=>[],emails:async()=>({current:[],observed:[]}),chats:async()=>[],quality:async()=>[]};
 const now=()=>new Date('2026-12-03T13:00:00Z');const service=createCachedEmployeeKpiReportService({reportService:createEmployeeKpiReportService({withSnapshot:async w=>w(repo),collectSharedWorkforce:collect,now}),cache:createEmployeeKpiCache({now:()=>+now()})});
 const r=await service.read(month),a=r.data.summary.employees.find(e=>e.sibsId==='1001'),k=r.data.kpi.employees.find(e=>e.sibsId==='1001');
 assert.equal(a.metrics.presentDays,30);assert.equal(a.metrics.workingDays,31);assert.equal(a.metrics.attendanceRatio,30/31);assert.equal(a.metrics.regularActualSeconds,null);assert.equal(a.metrics.tardinessSeconds,null);assert.equal(a.metrics.efficiencyRatio,null);assert.equal(a.metricEvidence.attendanceRatio.referenceOnly,true);assert.equal(k.components.attendance.status,'REFERENCE_ONLY');assert.equal(k.components.attendance.points,30/31/.97*20);assert.equal(k.totalPoints,null);assert.equal(k.provisionalRank,null);assert.equal(f.calls.length,8);
 const h=createEmployeeKpiHandlers({getService:async()=>service,now:()=>+now()});const res={statusCode:200,set(){},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};await h.coverage({query:{year:2026,month:10}},res);assert.equal(res.body.data.workforceRetrieval.attendanceClassification.referencePresent,61);assert.equal(res.body.data.workforceRetrieval.attendanceClassification.leave,1);assert.equal(res.body.data.workforceRetrieval.attendanceClassification.unresolved,0);assert.equal(f.calls.length,8);
});
vmTest('reference no-show requires completed day, adjacent coverage and no approved leave; never asserts paid hours',async()=>{
 const f=fixture();f.mutate((ep,rows)=>ep.endsWith('employee-attendance')?rows.filter(r=>r.gy_emp_code!=='1001'||!['2026-10-01','2026-10-12','2026-10-31'].includes(r.gy_tracker_date)):rows);
 const {collect}=await loadActualRepositories(f);const r=await run(collect,{fieldMappings:{}}),a=r.employees[0];assert.equal(a.days[0].finalTag,null);assert.equal(a.days[11].finalTag,'Absent');assert.equal(a.days[11].attendanceBasis,'REFERENCE_COMPLETED_SHIFT_NO_TRACKER');assert.equal(a.days[11].regularSeconds,null);assert.equal(a.days[30].finalTag,null);assert.equal(a.presentDays,null);assert.equal(a.attendanceClassification.referenceAbsent,1);
 const current=await run(collect,{fieldMappings:{},asOfManilaDate:'2026-10-12'});assert.equal(current.employees[0].days[11].finalTag,null);
 const historic=await run(collect,{fieldMappings:{},employees:[{...employees[0],historicalAccountCoverageUnverified:true}]});assert.equal(historic.employees[0].days[11].finalTag,null);
});
vmTest('partial leave, overnight no-show, adjacent open tracker, out-of-shift and incomplete intervals remain unresolved',async()=>{
 const f=fixture();f.mutate((ep,rows)=>{
 if(ep.endsWith('employee-schedules'))return rows.map(r=>r.gy_emp_id===71&&r.gy_sched_day==='2026-10-08'?{...r,gy_sched_login:'20:00:00',gy_sched_logout:'05:00:00'}:r);
 if(ep.endsWith('leave-management'))return [{employee_code:'1001',gy_emp_id:71,leave_id:1,leave_status:1,leave_remarks:'approved',leave_filed:'2026-09-01',leave_date_from:'2026-10-06',leave_date_to:'2026-10-06',leave_day:1,leave_period_one:1,leave_period_two:0}];
 if(!ep.endsWith('employee-attendance'))return rows;
 return rows.filter(r=>r.gy_emp_code!=='1001'||!['2026-10-06','2026-10-08','2026-10-12'].includes(r.gy_tracker_date)).map(r=>r.gy_emp_code!=='1001'?r:r.gy_tracker_date==='2026-10-11'?{...r,gy_tracker_logout:null}:r.gy_tracker_date==='2026-10-15'?{...r,gy_tracker_login:'2026-10-15T10:00:00Z',gy_tracker_logout:'2026-10-15T11:00:00Z'}:r);
 });const {collect}=await loadActualRepositories(f);const a=(await run(collect,{fieldMappings:{}})).employees[0];for(const d of [6,8,11,12,15])assert.equal(a.days[d-1].finalTag,null,`day ${d}`);assert.equal(a.days[9].finalTag,'Present');assert.equal(a.attendanceRatio,null);
});
vmTest('exact same-ID tracker copies may be reused but conflicting copies stay unresolved',async()=>{
 const f=fixture();f.mutate((ep,rows)=>{if(!ep.endsWith('employee-attendance'))return rows;const a=rows.find(r=>r.gy_emp_code==='1001'&&r.gy_tracker_date==='2026-10-01'),b=rows.find(r=>r.gy_emp_code==='1001'&&r.gy_tracker_date==='2026-10-02');return [...rows,...(a?[{...a}]:[]),...(b?[{...b,gy_tracker_logout:'2026-10-02T08:00:00Z'}]:[])];});
 const {collect}=await loadActualRepositories(f);const a=(await run(collect,{fieldMappings:{}})).employees[0];assert.equal(a.days[0].finalTag,'Present');assert.equal(a.days[0].source.attendanceConflict,false);assert.equal(a.days[1].finalTag,null);assert.equal(a.days[1].source.attendanceConflict,true);
});
vmTest('reference tags fail closed on failed partitions and invalid explicitly configured durations',async()=>{
 const f=fixture();f.failure((ep,p)=>ep.endsWith('employee-attendance')&&p.date_from==='2026-10-11');const {collect}=await loadActualRepositories(f);
 const r=await run(collect,{fieldMappings:{}});assert.equal(r.employees[0].days[0].finalTag,'Present');assert.equal(r.employees[0].days[11].finalTag,null);assert.equal(r.employees[0].attendanceRatio,null);
 const bad=await run(collect,{fieldMappings:{breakHours:{path:'missing_actual_break',unit:'hours'}}});assert.equal(bad.employees[0].days[0].finalTag,null);assert.equal(bad.employees[0].days[0].regularSeconds,null);
});

vmTest('shared Kronos verified hours and compatible canonical phone evidence yield reference efficiency through cached API',async()=>{
 const f=fixture(),{collect}=await loadActualRepositories(f);
 const ledger=employees.map(e=>({sibs_id:e.sibsId,task_order_raw:e.taskOrder,organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:e.kronosEmployeeId,kronos_user_status:0,us_visa_join_date:'2026-01-01',us_visa_departure_date:null,kronos_name:employeeNames[e.sibsId]}));
 const values={answered_sessions:100,talking_seconds:36000,hold_seconds:0,after_call_seconds:0,wrapup_seconds:0,available_idle_seconds:36000,ringing_seconds:0};
 const occupancy={employee_uid:'1001',source_system:'FUSECOM',batch_id:1,data_grain:'AGENT_OCCUPANCY_PERIOD',task_order_id:'TO10',coverage_from:dateFrom,coverage_to:dateTo,row_count:1,...values,...Object.fromEntries(Object.keys(values).map(k=>[k+'_valid',1]))};
 const email={source_case_id:'case-1',source_modified_on:'2026-10-01 12:00:00',modified_by_sibs_id:'1001',modified_by_mapping_status:'MATCHED'};
 const repo={populationCandidates:async()=>ledger,candidates:async()=>[{id:1,profile_code:'FUSECOM_AGENT_OCCUPANCY',source_system:'FUSECOM',status:'COMPLETED',report_date_from:dateFrom,report_date_to:dateTo,valid_rows:1,invalid_rows:0,duplicate_rows:0}],roster:async()=>ledger.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw})),occupancy:async()=>[occupancy],performance:async()=>[],activity:async()=>[],documented:async()=>[],emails:async()=>({current:[email],observed:[email]}),chats:async()=>[],quality:async()=>[]};
 const now=()=>new Date('2026-12-03T13:00:00Z');const service=createCachedEmployeeKpiReportService({reportService:createEmployeeKpiReportService({withSnapshot:async w=>w(repo),collectSharedWorkforce:collect,options:{fieldMappings:mappings},now}),cache:createEmployeeKpiCache({now:()=>+now()})});
 const r=await service.read(month),a=r.data.summary.employees.find(e=>e.sibsId==='1001'),b=r.data.summary.employees.find(e=>e.sibsId==='1002'),k=r.data.kpi.employees.find(e=>e.sibsId==='1001');
 assert.ok(Math.abs(a.metrics.efficiencyRatio-(36000+240)/(248*3600*.85))<1e-10);assert.equal(a.metricEvidence.efficiencyRatio.efficiencyCoverage.coveredWorkedDays,31);assert.equal(k.components.efficiency.status,'REFERENCE_ONLY');assert.equal(k.officialScore,null);assert.equal(b.metrics.efficiencyRatio,null);
 const h=createEmployeeKpiHandlers({getService:async()=>service,now:()=>+now()});const response={statusCode:200,set(){},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};await h.coverage({query:{year:2026,month:10}},response);assert.equal(response.statusCode,200);assert.equal(response.body.data.efficiencyCoverage.referenceOnly,1);assert.equal(response.body.data.efficiencyCoverage.unavailable,1);assert.equal(f.calls.length,8);
});

vmTest('shared runtime and coverage API agree on MTD and employee-specific eligibility dates',async()=>{
 const f=fixture(),{collect}=await loadActualRepositories(f);
 const ledger=employees.map((e,i)=>({sibs_id:e.sibsId,task_order_raw:e.taskOrder,organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:e.kronosEmployeeId,kronos_user_status:0,us_visa_join_date:i?'2026-10-02':'2026-01-01',us_visa_departure_date:null,kronos_name:employeeNames[e.sibsId]}));
 const repo={populationCandidates:async()=>ledger,candidates:async()=>[],roster:async()=>ledger.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw})),occupancy:async()=>[],performance:async()=>[],activity:async()=>[],documented:async()=>[],emails:async()=>({current:[],observed:[]}),chats:async()=>[],quality:async p=>p.employeeIds.map(id=>({employee_uid:id,batch_id:1,row_count:1,valid_scores:1,score_sum:.95,missing_call_case_id:0}))};
 const now=()=>new Date('2026-10-03T16:01:00Z'),service=createCachedEmployeeKpiReportService({reportService:createEmployeeKpiReportService({withSnapshot:async w=>w(repo),collectSharedWorkforce:collect,options:{fieldMappings:mappings},now}),cache:createEmployeeKpiCache({now:()=>+now()})});
 const first=await service.read(month);assert.equal(first.data.reportWindow.last,'2026-10-04');assert.equal(first.data.summary.employees[0].metrics.scheduledSeconds,4*28800);assert.equal(first.data.summary.employees[1].metrics.scheduledSeconds,3*28800);assert.equal(first.data.summary.employees[1].timesheetEvidence.days[0].workDate,'2026-10-02');assert.equal(first.data.summary.employees[1].sourceEvidence.sourceWindow.from,'2026-10-02');assert.ok(f.calls.every(c=>c.params.date_to<='2026-10-04'));assert.equal(first.data.officialPublicationAllowed,false);
 const h=createEmployeeKpiHandlers({getService:async()=>service,now:()=>+now()});const res={statusCode:200,set(){},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};await h.coverage({query:{year:2026,month:10}},res);assert.equal(res.statusCode,200);assert.equal(res.body.reportWindow.last,'2026-10-04');assert.deepEqual(res.body.data.windowDiagnostics,{groups:2,fullMonthEmployees:0,partialWindowEmployees:2});assert.equal(res.body.data.metricCoverage.qaScoreRatio.available,2);assert.equal((await service.read(month)).cache.status,'HIT');assert.equal(f.rosterCalls(),0);
});

function performanceFixture(collect,now){
 const ledger=employees.map(e=>({sibs_id:e.sibsId,task_order_raw:e.taskOrder,organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:e.kronosEmployeeId,kronos_user_status:0,us_visa_join_date:'2026-01-01',us_visa_departure_date:null}));
 const repo={populationCandidates:async()=>ledger,candidates:async()=>[],roster:async()=>ledger.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw})),occupancy:async()=>[],performance:async()=>[],activity:async()=>[],documented:async()=>[],emails:async()=>({current:[],observed:[]}),chats:async()=>[],quality:async()=>[]};
 let snapshots=0;
 const service=createCachedEmployeeKpiReportService({reportService:createEmployeeKpiReportService({withSnapshot:async w=>{snapshots++;return w(repo);},collectSharedWorkforce:collect,options:{fieldMappings:mappings},now:()=>new Date(now())}),cache:createEmployeeKpiCache({now,ttlMs:{operational:1800000,workforce:300000,report:300000}})});
 return {service,snapshots:()=>snapshots};
}
vmTest('stable attendance conflict remains degraded but uses normal TTL; refresh still refetches',async()=>{
 const f=fixture();f.mutate((ep,rows)=>{const a=ep.endsWith('employee-attendance')&&rows.find(r=>r.gy_emp_code==='1001'&&r.gy_tracker_date===dateFrom);return a?[...rows,{...a,gy_tracker_id:99999}]:rows;});
 const {collect}=await loadActualRepositories(f);let time=Date.parse('2026-12-03T13:00:00Z');const {service,snapshots}=performanceFixture(collect,()=>time);
 const first=await service.read(month);assert.equal(first.cache.degraded,true);assert.equal(first.cache.retryRecommended,false);assert.ok(first.cache.expiresInMs>30000);assert.equal(first.data.workforceCoverage[0].coverage.attendance.code,'ATTENDANCE_DAY_CONFLICT');assert.equal(first.data.summary.employees[0].metrics.regularActualSeconds,null);
 time+=31000;const next=await service.read(month);assert.equal(next.cache.status,'HIT');assert.equal(f.calls.length,8);assert.equal(snapshots(),1);assert.deepEqual(next.data.summary,first.data.summary);
 f.mutate((_,rows)=>rows);const fresh=await service.refresh(month);assert.equal(fresh.cache.degraded,false);assert.equal(f.calls.length,16);assert.equal(snapshots(),2);
});
vmTest('retryable partition failure retries only failed source after original 60s schedule TTL',async()=>{
 const f=fixture();f.failure((ep,p)=>ep.endsWith('employee-attendance')&&p.date_from==='2026-10-11');const {collect}=await loadActualRepositories(f);
 const realNow=Date.now;let time=Date.parse('2026-12-03T13:00:00Z');Date.now=()=>time;
 try{const {service,snapshots}=performanceFixture(collect,()=>time);const first=await service.read(month);assert.equal(first.cache.retryRecommended,true);assert.ok(first.cache.expiresInMs<=30000);assert.equal(first.data.summary.employees[0].metrics.regularActualSeconds,null);assert.equal(f.calls.length,8);
 time+=61000;f.failure(null);const next=await service.read(month);assert.equal(next.cache.degraded,false);assert.equal(next.cache.retryRecommended,false);assert.equal(next.cache.status,'MISS');assert.equal(next.data.cacheSourceFreshness.operational.statusAtBuild,'HIT');assert.equal(next.data.workforceDiagnostics.scheduleRequests,0);assert.equal(next.data.workforceDiagnostics.scheduleCacheHits,2);assert.equal(next.data.workforceDiagnostics.leaveRequests,0);assert.equal(next.data.workforceDiagnostics.attendancePartitions.reduce((n,p)=>n+p.requestCount,0),1);assert.equal(f.calls.length,9);assert.equal(snapshots(),1);assert.ok(next.cache.expiresInMs<=239000);assert.equal(next.data.summary.employees[0].metrics.regularActualSeconds,31*28800);
 }finally{Date.now=realNow;}
});
vmTest('ordinary schedule freshness is unchanged and KPI cache rejects changed internal employee identity',async()=>{
 const f=fixture(),{collect,schedule}=await loadActualRepositories(f);const realNow=Date.now;let time=Date.parse('2026-12-03T13:00:00Z');Date.now=()=>time;
 try{await run(collect,{fieldMappings:{}});time+=61000;const cached=await run(collect,{fieldMappings:{}});assert.equal(cached.diagnostics.scheduleRequests,0);assert.equal(cached.diagnostics.scheduleCacheHits,2);
 const plain=await schedule.getKronosAttendanceSheetScheduleData({kronosAccountId:20,accountName:'US Visa',employeeUids:employees.map(e=>e.sibsId),verifiedRosterUids:employees.map(e=>e.sibsId),verifiedRosterNamedUids:employees.map(e=>e.sibsId),seedEmployees:employees.map(e=>({employeeUid:e.sibsId,gyEmpId:e.kronosEmployeeId,kronosAccountId:20})),dateFrom,dateTo});assert.equal(plain.diagnostics.scheduleRequests,2);assert.ok(plain.schedules.every(r=>!Object.hasOwn(r,'employeeKpiEvidence')));
 const changed=await run(collect,{fieldMappings:{},employees:[{...employees[0],kronosEmployeeId:999}]});assert.ok(changed.diagnostics.scheduleRequests>=1);assert.equal(changed.employees[0].coverage.schedule.status,'UNAVAILABLE');assert.equal(changed.employees[0].scheduledSeconds,null);
 }finally{Date.now=realNow;}
});

vmTest('functional consolidated live pipeline: placeholder schedule breaks, observed tracker hours, leave, incomplete days and complete reference score',async()=>{
 const f=fixture();f.mutate((ep,rows)=>ep.endsWith('employee-schedules')?rows.map(r=>({...r,gy_sched_breakout:'00:00:00',gy_sched_breakin:'00:00:00'})):ep.endsWith('employee-attendance')?rows.filter(r=>r.gy_emp_code!=='1001'||!['2026-10-01','2026-10-12','2026-10-13'].includes(r.gy_tracker_date)).map(r=>({...r,gy_tracker_bh:1,gy_tracker_ot:0,gy_tracker_ath:8})):ep.endsWith('leave-management')?[{employee_code:'1001',gy_emp_id:71,leave_id:1,leave_status:1,leave_remarks:'approved',leave_filed:'2026-09-01',leave_date_from:'2026-10-12',leave_date_to:'2026-10-12',leave_day:1,leave_period_one:0,leave_period_two:0}]:rows);
 const {collect}=await loadActualRepositories(f);
 const ledger=employees.map(e=>({sibs_id:e.sibsId,task_order_raw:e.taskOrder,organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:e.kronosEmployeeId,kronos_user_status:0,us_visa_join_date:'2026-01-01',us_visa_departure_date:null}));
 const values={answered_sessions:100,talking_seconds:36000,hold_seconds:0,after_call_seconds:0,wrapup_seconds:0,available_idle_seconds:36000,ringing_seconds:0};
 const occupancy={employee_uid:'1001',source_system:'FUSECOM',batch_id:1,data_grain:'AGENT_OCCUPANCY_DAY',task_order_id:'TO10',coverage_from:'2026-10-02',coverage_to:'2026-10-02',row_count:1,...values,...Object.fromEntries(Object.keys(values).map(k=>[k+'_valid',1]))};
 const email={source_case_id:'case-1',source_modified_on:'2026-10-02 12:00:00',modified_by_sibs_id:'1001',modified_by_mapping_status:'MATCHED'};
 const repo={populationCandidates:async()=>ledger,candidates:async()=>[{id:1,profile_code:'FUSECOM_AGENT_OCCUPANCY',source_system:'FUSECOM',status:'COMPLETED',report_date_from:dateFrom,report_date_to:dateTo,valid_rows:1,invalid_rows:0,duplicate_rows:0}],roster:async()=>ledger.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw})),occupancy:async()=>[occupancy],performance:async()=>[],activity:async()=>[],documented:async()=>employees.map(e=>({employee_uid:e.sibsId,batch_id:2,source_date_basis:'CREATED_ON',row_count:10,eligible_calls:10,handling_seconds:3000,distinct_crm_ids:9})),emails:async()=>({current:[email],observed:[email]}),chats:async()=>[],quality:async()=>employees.map(e=>({employee_uid:e.sibsId,batch_id:3,row_count:2,valid_scores:1,score_sum:.95}))};
 const now=()=>new Date('2026-12-03T13:00:00Z'),service=createCachedEmployeeKpiReportService({reportService:createEmployeeKpiReportService({withSnapshot:async w=>w(repo),collectSharedWorkforce:collect,now,functional:true}),cache:createEmployeeKpiCache({now:()=>+now()})});
 const r=await service.read(month),a=r.data.summary.employees.find(e=>e.sibsId==='1001'),b=r.data.summary.employees.find(e=>e.sibsId==='1002'),k=r.data.kpi.employees.find(e=>e.sibsId==='1001'),kb=r.data.kpi.employees.find(e=>e.sibsId==='1002');
 assert.equal(r.data.methodology,'US_VISA_EMPLOYEE_KPI_FUNCTIONAL_V2');assert.equal(a.metrics.workingDays,30);assert.equal(a.timesheetEvidence.days[11].mode,'Leave');assert.equal(a.timesheetEvidence.days[11].source.originalScheduleMode,'Working');assert.equal(a.metrics.scheduledSeconds,30*28800);assert.equal(a.metrics.presentDays,28);assert.equal(a.timesheetEvidence.days[0].finalTag,null);assert.equal(a.timesheetEvidence.observedWorkforce.classifiedWorkingDays,29);assert.equal(a.metrics.attendanceRatio,28/29);assert.equal(a.metrics.regularActualSeconds,28*28800);assert.equal(a.metrics.referenceOtSeconds,0);assert.equal(a.metrics.tardinessSeconds,28800);assert.equal(a.metricEvidence.attendanceRatio.status,'OBSERVED_PARTIAL');assert.equal(a.metrics.qaAuditCount,1);assert.equal(a.metrics.documentedAhtSeconds,300);assert.equal(a.metricEvidence.efficiencyRatio.efficiencyCoverage.status,'REFERENCE_ONLY');assert.ok(a.metricEvidence.efficiencyRatio.efficiencyCoverage.warnings.includes('WORKED_DAYS_MISSING_PHONE_COVERAGE')||a.metricEvidence.efficiencyRatio.efficiencyCoverage.warnings.includes('WORKFORCE_DAILY_COVERAGE_UNVERIFIED'));assert.ok(Number.isFinite(k.totalPoints));assert.equal(k.status,'REFERENCE_ONLY');assert.equal(k.officialScore,null);assert.equal(k.provisionalRank,null);assert.equal(k.components.tardiness.points,(1-1/29)*20);assert.equal(k.components.attendance.status,'REFERENCE_ONLY');assert.equal(b.metrics.handledCalls,null);assert.equal(kb.components.documentedAht.points,15);assert.equal(kb.components.documentedAht.reason,'DOCUMENTED_AHT_DIRECT_REFERENCE');assert.equal(kb.components.efficiency.points,null);assert.equal(kb.totalPoints,null);assert.equal(r.data.officialPublicationAllowed,false);
 const h=createEmployeeKpiHandlers({getService:async()=>service,now:()=>+now()}),res={statusCode:200,set(){},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};await h.coverage({query:{year:2026,month:10}},res);assert.equal(res.statusCode,200);assert.equal(res.body.data.scoreCoverage.numerical,1);assert.equal(res.body.data.workforceRetrieval.durationEvidence.scheduledFromStandardReference,61);assert.equal(res.body.data.metricCoverage.attendanceRatio.observedPartial,2);assert.ok(Object.keys(res.body.data.efficiencyCoverage.warnings).length>0);assert.equal(f.calls.length,8);
});

vmTest('daily context captures scheduled overnight end and preserves original monthly evidence',async()=>{
 const f=fixture();f.mutate((ep,rows)=>ep.endsWith('employee-schedules')?rows.map(r=>r.gy_sched_day==='2026-10-19'?{...r,gy_sched_login:'21:00:00',gy_sched_logout:'05:00:00'}:r):ep.endsWith('employee-attendance')?rows.map(r=>r.gy_tracker_date==='2026-10-19'?{...r,gy_tracker_login:'2026-10-19T13:00:00Z',gy_tracker_logout:'2026-10-19T21:00:00Z'}:r):rows);
 const {collect}=await loadActualRepositories(f),args={employees:employees.map(e=>({...e,to:'2026-10-20'})),asOfManilaDate:'2026-10-20',functional:true};
 const monthly=await run(collect,args),daily=await run(collect,{...args,dailyContext:true,asOfWallSeconds:Date.parse('2026-10-20T06:00:00Z')/1000});
 const a=monthly.employees[0].days.find(d=>d.workDate==='2026-10-19'),b=daily.employees[0].days.find(d=>d.workDate==='2026-10-19');
 assert.equal(Object.hasOwn(a.source,'scheduledEndWallSeconds'),false);assert.equal(b.source.scheduledEndWallSeconds,Date.parse('2026-10-20T05:00:00Z')/1000);assert.equal(b.finalTag,'Present');
});
