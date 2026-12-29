import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createEmployeeKpiReportService} from '../src/services/kpi/usVisa/employeeKpi/employeeKpiReportService.js';
import {createCachedEmployeeKpiReportService} from '../src/services/kpi/usVisa/employeeKpi/employeeKpiCachedReportService.js';
import {createEmployeeKpiCache} from '../src/services/cache/employeeKpiCacheService.js';
import {aggregateEmployeeTimesheet} from '../src/services/kpi/usVisa/employeeKpi/employeeTimesheetCalculationService.js';
import {createEmployeeKpiHandlers,requireEmployeeKpiAccess} from '../src/controllers/usVisa/employeeKpiController.js';
import {dailyWorkforceStatus,validateDailyDate,projectDailyScore} from '../src/services/kpi/usVisa/employeeKpi/employeeDailyReportService.js';
import {createEmployeeKpiSourceRepository} from '../src/repositories/usVisa/employeeKpi/employeeKpiSourceRepository.js';
const month='2026-10',day='2026-10-05',now=()=>new Date('2026-10-20T02:00:00Z');
const rows=['1','2'].map(id=>({sibs_id:id,task_order_raw:'TO10',organizational_role:'AGENT',role_review_status:'VERIFIED',kronos_membership_status:'CURRENT_US_VISA',kronos_account_id:20,kronos_employee_id:Number(id),kronos_user_status:0,us_visa_join_date:id==='1'?'2026-10-03':'2026-10-01',us_visa_departure_date:null}));
const batch={id:7,profile_code:'FUSECOM_AGENT_OCCUPANCY',source_system:'FUSECOM',status:'COMPLETED',report_date_from:'2026-10-01',report_date_to:'2026-10-31',valid_rows:2,invalid_rows:0,duplicate_rows:0};
const hd={...batch,id:8,profile_code:'HERODASH_AGENT_PERFORMANCE_BY_SKILL',source_system:'HERODASH'};
const sourceDay=(d,id='1')=>({employee_uid:id,production_date:d});
const occ=(d,n)=>({...sourceDay(d),coverage_from:d,coverage_to:d,source_system:'FUSECOM',batch_id:7,data_grain:'AGENT_OCCUPANCY_DAY',task_order_id:'TO10',row_count:1,...Object.fromEntries(Object.entries({answered_sessions:n,talking_seconds:3600,hold_seconds:0,after_call_seconds:0,wrapup_seconds:0,available_idle_seconds:3600,ringing_seconds:0,break_seconds:0,mandatory_training_seconds:0,in_training_seconds:0,one_on_one_seconds:0,team_meeting_seconds:0}).flatMap(([k,v])=>[[k,v],[k+'_valid',1]]))});
function fixture(){let opened=false;const calls=[];const scope=(q,rs)=>rs.filter(r=>q.employeeIds?.includes(r.employee_uid)!==false&&r.production_date>=q.from&&r.production_date<q.end);const track=(key,fn)=>async(q,...args)=>{assert.ok(opened);calls.push({key,q});return fn(q,...args);};
 const repo={populationCandidates:track('population',()=>rows),candidates:track('candidates',()=>[batch,hd]),roster:track('roster',()=>rows.map(r=>({employee_uid:r.sibs_id,task_order_raw:r.task_order_raw}))),emails:track('emails',q=>({current:scope(q,[day,'2026-10-06'].map(d=>({...sourceDay(d),source_case_id:'case-'+d,source_modified_on:d+' 10:00:00',modified_by_sibs_id:'1',modified_by_mapping_status:'MATCHED'}))),observed:[]})),occupancy:track('occupancy',q=>scope(q,[occ(day,12),occ('2026-10-06',23)])),performance:track('performance',()=>[{employee_uid:'1',source_system:'HERODASH',batch_id:8,data_grain:'PERIOD',coverage_from:'2026-10-01',coverage_to:'2026-10-31',data_quality_status:'VALID',row_count:1,answered_calls:999,answered_calls_valid:1,total_handling_seconds:99999,total_handling_seconds_valid:1}]),activity:track('activity',()=>[]),documented:track('documented',q=>scope(q,[day,'2026-10-06'].map(d=>({...sourceDay(d),batch_id:1,source_date_basis:'CREATED_ON',row_count:10,eligible_calls:10,handling_seconds:3000,distinct_crm_ids:10})))),chats:track('chats',()=>[]),quality:track('quality',q=>scope(q,[{...sourceDay(day),batch_id:1,task_order_id:'TO10',row_count:1,valid_scores:1,score_sum:.9,missing_call_case_id:0}]))};
 const withSnapshot=async f=>{assert.equal(opened,false);opened=true;try{return await f(repo);}finally{opened=false;}};
 const collectSharedWorkforce=async({month,employees,dailyContext})=>{assert.equal(opened,false);calls.push({key:'workforce',employees,dailyContext});return {status:'PROVISIONAL_TIMESHEET_EVIDENCE_ONLY',period:{month,from:month+'-01',last:month+'-31',end:'2026-11-01'},employees:employees.map(e=>{const days=[];for(let t=Date.parse(e.from);t<=Date.parse(e.to);t+=86400000){const d=new Date(t).toISOString().slice(0,10),mode=d==='2026-10-07'?'Rest Day':d==='2026-10-08'?'Leave':'Working';days.push({workDate:d,mode,scheduledSeconds:28800,loginAt:d+' 08:00:00',logoutAt:d+' 17:00:00',breakSeconds:3600,sourceActualSeconds:28800,referenceOtSeconds:0,attendanceComplete:true,functional:true,source:{scheduledEndWallSeconds:Date.parse(d+'T17:00:00Z')/1000,scheduleRows:1,attendanceRows:1,attendancePartitionStatus:'FETCHED',leaveState:'NO_APPROVED_LEAVE'}});}return {...aggregateEmployeeTimesheet({month,employee:e,days,functional:true}),coverage:{schedule:{status:'FETCHED'},attendance:{status:'FETCHED'},leave:{status:'FETCHED'}}};}),diagnostics:{scheduleRemainingTtlMs:300000}};};
 const reportService=createEmployeeKpiReportService({withSnapshot,collectSharedWorkforce,now,functional:true});const cache=createEmployeeKpiCache({now:()=>now().getTime()});return {reportService,cache,service:createCachedEmployeeKpiReportService({reportService,cache}),calls};}
test('daily calculation uses exact dates, excludes monthly-only performance and retains workforce context',async()=>{const f=fixture(),r=await f.service.readDaily(month,{date:day});assert.equal(r.data.reportWindow.from,day);assert.equal(r.data.reportWindow.last,day);const s=r.data.summary.employees.find(e=>e.sibsId==='1');assert.equal(s.metrics.handledCalls,12);assert.equal(s.metrics.herodashHandlingSeconds,null);assert.equal(s.timesheetEvidence.days.length,1);assert.equal(s.metrics.attendanceRatio,1);const score=r.data.kpi.employees.find(e=>e.sibsId==='1');assert.equal(score.components.quality.points,25);assert.equal(score.availableComponents,5);assert.ok(Number.isFinite(score.totalPoints));assert.equal(score.totalPoints,score.subtotalPoints);assert.equal(score.provisionalRank,null);assert.equal(f.calls.find(c=>c.key==='workforce').employees[0].from,'2026-10-03');assert.equal((await f.service.readDaily(month,{date:day})).cache.status,'HIT');const second=await f.service.readDaily(month,{date:'2026-10-06'});assert.equal(second.data.summary.employees[0].metrics.handledCalls,23);assert.equal(second.data.kpi.employees[0].components.quality.points,null);});
test('history performs one bulk read per source and one scoped workforce retrieval, matches daily data',async()=>{const f=fixture(),r=await f.service.readDaily(month,{sibsId:'1'});assert.equal(r.data.history.length,20);assert.equal(r.data.history[0].dailyStatus,'OUTSIDE_ELIGIBILITY_WINDOW');assert.equal(r.data.history.find(d=>d.date===day).summary.metrics.handledCalls,12);assert.equal(r.data.history.find(d=>d.date==='2026-10-06').summary.metrics.handledCalls,23);assert.equal(r.data.history.find(d=>d.date==='2026-10-06').kpi.components.quality.points,null);for(const key of ['occupancy','performance','activity','documented','chats','quality','emails','workforce'])assert.equal(f.calls.filter(c=>c.key===key).length,1,key);assert.equal(f.calls.find(c=>c.key==='documented').q.byDay,true);assert.equal(f.calls.find(c=>c.key==='workforce').employees.length,1);for(const date of ['2026-10-07','2026-10-08']){const d=r.data.history.find(d=>d.date===date);assert.equal(d.kpi.status,'NOT_APPLICABLE');assert.equal(d.kpi.totalPoints,null);assert.equal(d.kpi.availableComponents,0);}const current=r.data.history.at(-1);assert.equal(current.kpi.status,'IN_PROGRESS');assert.equal(current.kpi.components.tardiness.points,null);assert.equal(current.kpi.totalPoints,null);});
test('daily date validation and overnight status are Manila aware',()=>{for(const d of ['2026-02-30','2026-10-5',null,['2026-10-05']])assert.throws(()=>validateDailyDate(d,'2026-10-20'));assert.throws(()=>validateDailyDate('2026-10-21','2026-10-20'),/FUTURE_REPORT_DATE/);const d={mode:'Working',finalTag:'Present',source:{scheduledEndWallSeconds:Date.parse('2026-10-20T11:00:00Z')/1000}};assert.equal(dailyWorkforceStatus(d,'2026-10-19','2026-10-20',now()),'IN_PROGRESS');assert.equal(dailyWorkforceStatus(d,'2026-10-19','2026-10-20',new Date('2026-10-20T04:00:00Z')),'PRESENT');});
test('daily and monthly cache identities separate, import invalidation evicts both daily and history',async()=>{const f=fixture();await f.service.readDaily(month,{date:day});await f.service.readDaily(month,{sibsId:'1'});const m=await f.service.read(month);assert.equal(m.data.methodology,'US_VISA_EMPLOYEE_KPI_FUNCTIONAL_V2');assert.equal(m.cache.status,'MISS');f.cache.invalidate('IMPORT',month);assert.equal((await f.service.readDaily(month,{date:day})).cache.status,'MISS');assert.equal((await f.service.readDaily(month,{sibsId:'1'})).cache.status,'MISS');});
test('daily APIs enforce date, authorization and monthly-only incentives',async()=>{const f=fixture(),h=createEmployeeKpiHandlers({getService:async()=>f.service,now:()=>now().getTime()});async function call(name,q,params={},body={},role=9){const res={statusCode:200,set(){},status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};const req={query:q,params,body,user:{tokenType:'admin',tokenSource:'bearer',adminAccess:role},is:()=>true};await requireEmployeeKpiAccess(req,res,()=>h[name](req,res));return res;}for(const q of [{date:'2026-10-21'},{date:day,year:2026,month:10},{date:[day]},{date:'2026-02-30'}])assert.equal((await call('kpi',q)).statusCode,400);assert.equal((await call('incentives',{date:day})).statusCode,400);assert.equal((await call('history',{year:2026,month:10},{sibsId:'1'}, {},5)).statusCode,403);assert.equal((await call('history',{year:2026,month:10},{sibsId:'999'})).statusCode,404);let r=await call('kpi',{date:day,pageSize:100});assert.equal(r.statusCode,200);assert.equal(r.body.reportMode,'DAILY');assert.equal(r.body.data.employees[0].dailyStatus,'PRESENT');const tier=Object.entries({VS:'Very Satisfactory',S:'Satisfactory',U:'Unsatisfactory'}).find(([,v])=>v===r.body.data.employees[0].referenceClassification)[0];assert.equal((await call('kpi',{date:day,classification:tier})).body.data.pagination.total,1);assert.equal((await call('kpi',{date:day,calculationStatus:'COMPLETE'})).body.data.pagination.total,1);assert.equal((await call('summary',{date:day,dailyStatus:'PRESENT'})).body.data.pagination.total,2);r=await call('summary',{date:day});assert.equal(r.body.cache.status,'HIT');r=await call('employee',{date:day},{sibsId:'1'});assert.equal(r.body.data.summary.timesheetEvidence.days.length,1);r=await call('coverage',{date:day});assert.equal(r.statusCode,200);r=await call('history',{year:2026,month:10},{sibsId:'1'});assert.equal(r.body.data.days.length,20);assert.equal((await call('refresh',{}, {},{date:day})).statusCode,200);assert.match(readFileSync(new URL('../../../../routes/performance.js',import.meta.url),'utf8'),/daily-history', \.\.\.scopedEmployeeKpiAccess, employeeKpiHandlers.history/);});
test('history SQL groups documented and QA by date; monthly queries retain original grouping',async()=>{const calls=[],repo=createEmployeeKpiSourceRepository({query:async(sql,args)=>{calls.push({sql,args});return [[]];}},{},'versions');const q={from:'2026-10-01',end:'2026-11-01',employeeIds:['1']};await repo.documented({...q,byDay:true});await repo.quality({...q,byDay:true});await repo.chats({...q,byDay:true});await repo.documented(q);await repo.quality(q);for(const i of [0,1,2])assert.match(calls[i].sql,/AS production_date/);for(const i of [0,1])assert.match(calls[i].sql,/GROUP BY[^`]+DATE_FORMAT/);for(const i of [3,4])assert.doesNotMatch(calls[i].sql,/AS production_date/);});

test('completed current-day shifts may return reference results; open shifts and unknown end remain in progress',()=>{
 const d={mode:'Working',finalTag:'Present',source:{scheduledEndWallSeconds:Date.parse('2026-10-20T09:00:00Z')/1000}};
 assert.equal(dailyWorkforceStatus(d,'2026-10-20','2026-10-20',now()),'PRESENT');
 assert.equal(dailyWorkforceStatus({...d,source:{}},'2026-10-20','2026-10-20',now()),'IN_PROGRESS');
});

test('unknown current-day schedule is unresolved, not a presumed ongoing shift',()=>{
 assert.equal(dailyWorkforceStatus({mode:null,source:{}},'2026-10-20','2026-10-20',now()),'UNRESOLVED');
 assert.equal(dailyWorkforceStatus({mode:'Working',source:{}},'2026-10-20','2026-10-20',now()),'IN_PROGRESS');
});
test('daily projection retains negative remaining-shift warning without changing points',()=>{
 const score={components:{efficiency:{points:12,maxPoints:20,status:'REFERENCE_ONLY'}},issues:[],summaryIssues:[{code:'EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY',metric:'efficiencyRatio'}],status:'INCOMPLETE',totalPoints:null};
 const r=projectDailyScore(score,'PRESENT');assert.equal(r.subtotalPoints,12);assert.equal(r.issues[0].code,'EFFICIENCY_NEGATIVE_REMAINING_SHIFT_REFERENCE_ONLY');assert.equal(projectDailyScore(score,'IN_PROGRESS').issues.length,0);assert.equal(projectDailyScore(score,'LEAVE').issues.length,0);assert.equal(score.issues.length,0);
});
test('recent daily report expires after 30 seconds, historical reports retain normal lifetime',async()=>{
 let clock=Date.parse('2026-10-20T02:00:00Z'),builds=0;const cache=createEmployeeKpiCache({now:()=>clock});
 const reportService={calculate(){throw Error('unexpected monthly build');},getConfiguration:()=>({fieldMappings:{}}),async calculateDaily(){builds++;return {asOfManilaDate:'2026-10-20',status:'PROVISIONAL_DYNAMIC_REPORT',workforceCoverage:[]};}};
 const svc=createCachedEmployeeKpiReportService({reportService,cache});
 assert.equal((await svc.readDaily(month,{date:'2026-10-20'})).cache.expiresInMs,30000);
 await svc.readDaily(month,{date:day});clock+=30001;assert.equal((await svc.readDaily(month,{date:day})).cache.status,'HIT');assert.equal((await svc.readDaily(month,{date:'2026-10-20'})).cache.status,'MISS');assert.equal(builds,3);
});

test('consolidated list and detail share a cached calculation; history is lazy and scoped; resolution invalidates all report views',async()=>{
  const f=fixture();
  const handlers=createEmployeeKpiHandlers({getService:async()=>f.service,now:()=>now().getTime()});
  async function call(name,query,params={}){
    const res={statusCode:200,set(){},status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};
    await handlers[name]({query,params},res);
    assert.equal(res.statusCode,200,name);return res.body;
  }
  const monthly={year:2026,month:10};
  for(const query of [monthly,{date:day}]){
    const list=await call('kpi',query),row=list.data.employees.find(e=>e.sibsId==='1'),calls=f.calls.length;
    assert.ok(row);assert.equal(list.cache.status,'MISS');
    const detail=await call('employee',query,{sibsId:'1'});
    assert.equal(detail.cache.status,'HIT');assert.equal(detail.cache.calculatedAt,list.cache.calculatedAt);
    assert.equal(detail.data.kpi.totalPoints,row.totalPoints);assert.equal(detail.data.kpi.subtotalPoints,row.subtotalPoints);
    for(const [key,component] of Object.entries(row.components))assert.equal(detail.data.kpi.components[key].points,component.points);
    assert.equal(f.calls.length,calls,'detail must not reread source data on a warm cache');
  }
  const history=await call('history',monthly,{sibsId:'1'}),calls=f.calls.length;
  assert.equal(history.cache.status,'MISS');
  assert.equal((await call('history',monthly,{sibsId:'1'})).cache.status,'HIT');assert.equal(f.calls.length,calls);
  assert.equal((await call('history',monthly,{sibsId:'2'})).cache.status,'MISS');
  // The real resolver's successful resolve/undo handlers use these same invalidation events.
  const controller=readFileSync(new URL('../../../../controllers/usVisa/usVisaImportController.js',import.meta.url),'utf8');
  assert.match(controller,/invalidateEmployeeKpiCache\(aliasSaved\?"LEDGER":"IMPORT"\)/);
  assert.match(controller,/await resolver\.resolve\([^;]+;\s*invalidateResolvedMapping\(data\.aliasSaved\)/);
  assert.match(controller,/await resolver\.undo\([^;]+;\s*invalidateResolvedMapping\(\)/);
  for(const event of ['IMPORT','LEDGER']){
    f.cache.invalidate(event);
    assert.equal((await call('kpi',monthly)).cache.status,'MISS');
    assert.equal((await call('kpi',{date:day})).cache.status,'MISS');
    assert.equal((await call('history',monthly,{sibsId:'1'})).cache.status,'MISS');
  }
});
