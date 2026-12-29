import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAttendanceSheetLeave, needsAttendanceSheetLeave } from '../src/services/kronos/attendanceSheetLeaveService.js';
import { classifyAttendanceSheetRow, summarizeAttendanceSheet, matchesAttendanceSheetFilter, ATTENDANCE_SHEET_FILTERS } from '../src/services/kronos/attendanceSheetSummaryService.js';
import { createAttendanceSheetFetcher } from '../src/services/kronos/attendanceSheetFetchService.js';
import { createProgressiveAttendanceSheet } from '../src/services/kronos/attendanceSheetProgressiveService.js';
import { approvedLeaveClassification } from '../src/services/kpi/usVisa/absenteeism/absenteeismLeaveRules.js';
const date = '2026-12-16';
const base = classifyAttendanceSheetRow({employeeUid:'6539',workDate:date,scheduleMode:1,scheduleIn:'14:00:00',scheduleOut:'23:00:00'},{today:date});
const pending = {leave_id:13861,employee_code:'6539',user_code:'6539',employee_id:2565,account_id:20,leave_status:'0',leave_filed:`${date} 06:06:05`,leave_date_from:date,leave_date_to:date,leave_day:1,leave_period_one:0,leave_period_two:0,leave_date_approved:'0000-00-00 00:00:00',leave_remarks:'',approver_user_code:null};
const approved={...pending,leave_status:'1',leave_remarks:'approved',leave_date_approved:`${date} 10:00:00`};
// Synthetic final rejection, not a claim about the Kronos numeric status contract.
const rejected={...pending,leave_remarks:'disapproved',approver_user_code:'100'};
const apply=(leave,row=base)=>applyAttendanceSheetLeave(row,[leave]);
test('supplied full-day status 0 record becomes Pending Leave Approval on current and historical days',()=>{
  for (const row of [base,{...base,attendanceState:'ABSENT',status:'Absent'}]) {
    assert.equal(apply(pending,row).attendanceState,'PENDING_LEAVE_APPROVAL');
    assert.equal(apply(pending,row).status,'Pending Leave Approval');
    assert.equal(apply({...pending,leave_status:0},row).leaveUnavailable,false);
  }
  assert.equal(approvedLeaveClassification(pending),null);
});
test('approved filing rules preserved; explicit rejected decision never becomes approved',()=>{
  assert.equal(apply(approved).attendanceState,'UNPLANNED_LEAVE');
  assert.equal(apply({...approved,leave_filed:'2026-12-09 00:00:00'}).attendanceState,'PLANNED_LEAVE');
  assert.equal(apply(rejected).attendanceState,'UNAPPROVED_LEAVE');
  assert.equal(approvedLeaveClassification(rejected),null);
  assert.equal(apply({...approved,leave_remarks:'rejected'}).attendanceState,'LEAVE_COVERAGE_REVIEW');
});
test('unknown numeric status, unverified rejection, partial leave and competing decisions require review',()=>{
  for(const leave of [{...pending,leave_status:'2'}, {...pending,leave_remarks:'rejected'}, {...pending,leave_period_one:1}, {...pending,leave_day:.5}, {...pending,leave_date_approved:'2026-12-16 09:00:00'}, {...pending,leave_date_to:'2026-02-30'}]) {
    const result=apply(leave);assert.equal(result.attendanceState,'LEAVE_COVERAGE_REVIEW');assert.equal(result.leaveUnavailable,false);
  }
  assert.equal(applyAttendanceSheetLeave(base,[pending,{...rejected,leave_id:13862}]).attendanceState,'LEAVE_COVERAGE_REVIEW');
  assert.equal(applyAttendanceSheetLeave(base,[pending,approved]).attendanceState,'UNPLANNED_LEAVE');
});
test('source failure and inconsistent identity remain verification failures, no record preserves original state',()=>{
  assert.equal(applyAttendanceSheetLeave(base,[],{failed:true}).attendanceState,'LEAVE_UNAVAILABLE');
  assert.equal(apply({...pending,user_code:'other'}).attendanceState,'LEAVE_UNAVAILABLE');
  assert.equal(applyAttendanceSheetLeave(base,[]).attendanceState,'PENDING');
  assert.equal(apply({...pending,leave_date_from:'2026-12-15',leave_date_to:'2026-12-15'}).attendanceState,'PENDING');
  const absent={...base,attendanceState:'ABSENT',status:'Absent'};
  assert.equal(applyAttendanceSheetLeave(absent,[]).attendanceState,'ABSENT');
  for(const state of ['PRESENT','REST_DAY','INCOMPLETE','ATTENDANCE_UNAVAILABLE']) {
    const row={...base,attendanceState:state};assert.equal(apply(pending,row),row);assert.equal(needsAttendanceSheetLeave(row,date),false);
  }
});
test('new statuses have distinct display counts, filters and no approved leave credit',()=>{
  const rows=[apply(pending),apply(rejected),apply({...pending,leave_day:.5}),apply(approved),applyAttendanceSheetLeave(base,[],{failed:true}),{...base,attendanceState:'ABSENT'}];
  const summary=summarizeAttendanceSheet(rows);
  assert.equal(summary.pendingLeaveApproval,1);assert.equal(summary.unapprovedLeave,1);assert.equal(summary.leaveCoverageReview,1);assert.equal(summary.leaveUnavailable,1);assert.equal(summary.unplannedLeave,1);assert.equal(summary.absent,1);assert.equal(summary.plannedLeave,0);
  assert.equal(summary.absenceIncludingUnplannedLeave,2);
  for(const key of ['pendingLeaveApproval','unapprovedLeave','leaveCoverageReview','leaveUnavailable']) {
    assert.ok(ATTENDANCE_SHEET_FILTERS.has(key));assert.equal(rows.filter(r=>matchesAttendanceSheetFilter(r,key)).length,1);
  }
});
const scope={accountId:20,accountName:'US Visa',kronosMapping:{kronosAccountId:20}};
const roster=[{employeeUid:'6539',kronosName:'Test Agent',organizationalRole:'AGENT',kronosAccountId:20,kronosEmployeeId:2565}];
const payload=data=>({success:true,data,pagination:{currentPage:1,totalPages:data.length?1:0,totalRecords:data.length}});
function fixture(){let leave=pending, malformed=false;const calls=[];
  const fetcher=createAttendanceSheetFetcher({request:async(endpoint,{params})=>{calls.push({endpoint,params});if(endpoint.endsWith('employee-schedules'))return payload([{gy_emp_code:'6539',gy_emp_id:2565,gy_sched_id:1,gy_sched_day:date,gy_sched_mode:1,gy_sched_login:'14:00:00',gy_sched_logout:'23:00:00'}]);if(endpoint.endsWith('employee-attendance'))return payload([]);if(endpoint.endsWith('leave-management'))return malformed?{success:true,data:[leave]}:payload([leave]);throw Error('unexpected');},log:()=>{}});
  return {fetcher,calls,setLeave:v=>{leave=v;},malform:()=>{malformed=true;}};
}
test('actual fetcher/progressive filter honors pending, approval change and management-only refresh',async()=>{
  const f=fixture(), read=createProgressiveAttendanceSheet({fetcher:f.fetcher,log:()=>{}}).read;
  const args={scope,roster,workDate:date,today:date};
  const wfm=await read(args);assert.equal(wfm.data[0].attendanceState,'PENDING_LEAVE_APPROVAL');
  const tl=await read({...args,managementKey:'8:101',attendanceStatus:'pendingLeaveApproval'});assert.equal(tl.pagination.total,1);assert.equal(tl.summary.pendingLeaveApproval,1);
  f.setLeave(approved);
  const updated=await read({...args,managementKey:'8:101',forceRefresh:true,attendanceStatus:'unplannedLeave'});
  assert.equal(updated.pagination.total,1);assert.equal(updated.summary.pendingLeaveApproval,0);assert.equal(updated.summary.unplannedLeave,1);
  const latest=f.calls.filter(c=>c.endpoint.endsWith('leave-management')).at(-1);assert.equal(latest.params.gy_emp_code,'6539');assert.equal(latest.params.account_id,undefined);
  const unchanged=await read(args);assert.equal(unchanged.data[0].attendanceState,'PENDING_LEAVE_APPROVAL');assert.equal(unchanged.progressive.sessionId,wfm.progressive.sessionId);
  const wfmRefreshed=await read({...args,forceRefresh:true});assert.equal(wfmRefreshed.data[0].attendanceState,'UNPLANNED_LEAVE');
});
test('actual fetcher rejects incomplete pagination rather than inferring pending or absence',async()=>{
  const f=fixture();f.malform();const r=await f.fetcher.build({scope,roster,workDate:date,today:date});assert.equal(r.rows[0].attendanceState,'LEAVE_UNAVAILABLE');assert.equal(r.summary.leaveUnavailable,1);assert.equal(r.performance.incomplete,true);
});
