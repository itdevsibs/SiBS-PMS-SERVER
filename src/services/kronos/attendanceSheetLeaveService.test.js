import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAttendanceSheetLeave, needsAttendanceSheetLeave } from './attendanceSheetLeaveService.js';
import { classifyAttendanceSheetRow, summarizeAttendanceSheet, matchesAttendanceSheetFilter, ATTENDANCE_SHEET_FILTERS } from './attendanceSheetSummaryService.js';
import { createAttendanceSheetFetcher } from './attendanceSheetFetchService.js';
import { createProgressiveAttendanceSheet } from './attendanceSheetProgressiveService.js';

const workDate = '2026-12-04', today = '2026-12-08';
// Synthetic, minimal reproduction of the supplied retrospective approval; no personal fields.
const leave = (overrides = {}) => ({ employee_code: '9001', user_code: '9001', leave_id: 1,
  leave_filed: '2026-12-07 08:06:28', leave_date_from: workDate, leave_date_to: workDate,
  leave_status: '1', leave_remarks: 'approved', leave_date_approved: '2026-12-07 10:59:11',
  leave_day: 1, leave_period_one: 0, leave_period_two: 0, leave_paid: 0, ...overrides });
const pendingLeave = (overrides = {}) => leave({ leave_status: '0', leave_remarks: 'pending', leave_date_approved: null, ...overrides });
const row = (overrides = {}, opts = {}) => classifyAttendanceSheetRow({ employeeUid: '9001', workDate, scheduleMode: 1, scheduleIn: '08:00:00', scheduleOut: '17:00:00', ...overrides }, { today, ...opts });
const apply = (leaves, opts) => applyAttendanceSheetLeave(row(), leaves, opts);

for (const [filed, state] of [['2026-12-07','UNPLANNED_LEAVE'], ['2026-11-27','PLANNED_LEAVE'], ['2026-11-28','UNPLANNED_LEAVE'], [workDate,'UNPLANNED_LEAVE']]) {
  test(`approved filing ${filed} => ${state}`, () => {
    const result = apply([leave({ leave_filed: filed })]);
    assert.equal(result.attendanceState, state);
    assert.equal(result.leaveUnavailable, false);
  });
}
test('verified pending leave, retrospective or advance filing, is not absent or unavailable', () => {
  for (const filed of ['2026-11-25','2026-12-07']) {
    const result = apply([pendingLeave({ leave_filed: filed })]);
    assert.equal(result.attendanceState, 'PENDING_LEAVE_APPROVAL');
    assert.equal(result.status, 'Pending Leave Approval');
    assert.equal(result.leaveUnavailable, false);
  }
});
test('pending approval accepts numeric status and zero-date sentinel', () => {
  assert.equal(apply([pendingLeave({ leave_status: 0, leave_date_approved: '0000-00-00 00:00:00' })]).attendanceState, 'PENDING_LEAVE_APPROVAL');
});
test('pending approval transitions to approved or explicitly closed outcomes', () => {
  assert.equal(apply([leave()]).attendanceState, 'UNPLANNED_LEAVE');
  for (const remark of ['rejected','cancelled']) {
    assert.equal(apply([pendingLeave({ leave_remarks: remark })]).attendanceState, 'ABSENT');
  }
});
test('unknown or conflicting approval evidence is unavailable, never guessed as pending or absent', () => {
  for (const entry of [pendingLeave({ leave_remarks: '' }), pendingLeave({ leave_status: '99' }), pendingLeave({ leave_date_approved: '2026-12-07' }), leave({ leave_remarks: 'pending' }), leave({ leave_remarks: '', leave_date_approved: null })]) {
    const result = apply([entry]);
    assert.equal(result.attendanceState, 'LEAVE_UNAVAILABLE');
    assert.equal(result.leaveUnavailable, true);
  }
});
test('valid attendance, rest day, incomplete and unavailable attendance/schedule stay authoritative', () => {
  for (const r of [row({firstLoginAt: '08:00:00'}), row({scheduleMode:0}), row({lastLogoffAt:'17:00:00'}), row({}, {scheduleFailed:true}), row({}, {attendanceFailed:true}), row({scheduleIn:null})]) {
    assert.equal(needsAttendanceSheetLeave(r,today), false);
    assert.deepEqual(applyAttendanceSheetLeave(r,[leave()]),r);
    assert.deepEqual(applyAttendanceSheetLeave(r,[],{failed:true}),r);
  }
});
test('different employee or coverage date does not apply; malformed dates and identity fail closed', () => {
  assert.equal(apply([leave({employee_code:'9002',user_code:'9002'})]).attendanceState,'ABSENT');
  assert.equal(apply([leave({leave_date_from:'2026-12-05',leave_date_to:'2026-12-05'})]).attendanceState,'ABSENT');
  assert.equal(apply([leave({leave_date_from:'2026-02-30'})]).attendanceState,'LEAVE_UNAVAILABLE');
  assert.equal(apply([leave({user_code:'9002'})]).attendanceState,'LEAVE_UNAVAILABLE');
  assert.equal(apply([leave({leave_filed:null})]).attendanceState,'LEAVE_UNAVAILABLE');
});
test('approved and pending partial-day coverage are reviewable, not technical errors', () => {
  for (const entry of [leave({leave_day:0.5}), leave({leave_period_one:1}), leave({leave_period_two:null}), pendingLeave({leave_period_two:1})]) {
    const result = apply([entry]);
    assert.equal(result.attendanceState,'LEAVE_COVERAGE_REVIEW');
    assert.equal(result.leaveUnavailable,false);
  }
});
test('applicable approved full-day leave takes priority over pending; duplicates count once', () => {
  const result = apply([pendingLeave({leave_id:2}),leave(),leave()]);
  assert.equal(result.attendanceState,'UNPLANNED_LEAVE');
  assert.equal(summarizeAttendanceSheet([result]).unplannedLeave,1);
});
test('no qualifying leave preserves absent or current-day pending; failed lookup is unavailable', () => {
  assert.equal(apply([]).attendanceState,'ABSENT');
  assert.equal(applyAttendanceSheetLeave(row({}, {today:workDate}),[]).attendanceState,'PENDING');
  assert.equal(apply([],{failed:true}).attendanceState,'LEAVE_UNAVAILABLE');
});
test('pending and review counts remain unconfirmed and separately filterable, preserving existing absence rates', () => {
  const rows = [apply([pendingLeave()]),apply([leave({leave_day:0.5})]),apply([leave()]),apply([]),apply([],{failed:true}),row({firstLoginAt:'08:00:00'})];
  const summary = summarizeAttendanceSheet(rows);
  assert.equal(summary.totalEmployees,6);
  assert.equal(summary.scheduledToWork,6);
  assert.equal(summary.pendingLeaveApproval,1);
  assert.equal(summary.leaveCoverageReview,1);
  assert.equal(summary.leaveUnavailable,1);
  assert.equal(summary.scheduledUnconfirmed,3);
  assert.equal(summary.absent,1);
  assert.equal(summary.unplannedLeave,1);
  assert.equal(summary.absenceIncludingUnplannedLeave,2);
  assert.equal(summary.absenceRate,100/6);
  for (const [filter,index] of [['pendingLeaveApproval',0],['leaveCoverageReview',1],['leaveUnavailable',4]]) {
    assert.ok(ATTENDANCE_SHEET_FILTERS.has(filter));
    assert.deepEqual(rows.filter(r=>matchesAttendanceSheetFilter(r,filter)),[rows[index]]);
  }
});

const scope = {accountId:20,accountName:'US Visa',kronosMapping:{kronosAccountId:20}};
const roster = ['9001','9002','9003'].map(employeeUid=>({employeeUid,kronosName:`Synthetic ${employeeUid}`,organizationalRole:'AGENT',kronosAccountId:20}));
const payload = (data, page=1, totalPages=1, totalRecords=data.length) => ({success:true,data,pagination:{currentPage:page,totalPages,totalRecords}});
function fixture() {
  let records = [pendingLeave(),pendingLeave({employee_code:'9002',user_code:'9002',leave_id:2})];
  let failure = null;
  let leaveRequests = 0;
  const request = async (endpoint,{params}) => {
    if (endpoint.endsWith('employee-attendance')) return payload([]);
    if (endpoint.endsWith('employee-schedules')) return payload([{gy_sched_id:Number(params.gy_emp_code),gy_emp_code:params.gy_emp_code,gy_sched_day:workDate,gy_sched_mode:1,gy_sched_login:'08:00:00',gy_sched_logout:'17:00:00'}]);
    if (!endpoint.endsWith('leave-management')) throw Error('Unexpected endpoint');
    leaveRequests++;
    if (failure === 'request') throw Object.assign(Error('Synthetic error'),{status:403});
    if (failure === 'pagination') return payload([],1,2,2);
    return payload(records.filter(l=>!params.gy_emp_code || l.employee_code===params.gy_emp_code));
  };
  const fetcher = createAttendanceSheetFetcher({request,log:()=>{},wait:async()=>{}});
  const progressive = createProgressiveAttendanceSheet({fetcher,log:()=>{}});
  const args = {scope,roster,workDate,today};
  return {fetcher,progressive,args,setRecords:r=>{records=r;},failWith:f=>{failure=f;},requests:()=>leaveRequests};
}
test('historical fetch and current-day bulk fetch preserve pending as normal status, no error diagnostic', async () => {
  for (const date of [today,workDate]) {
    const f=fixture();
    const result=await f.fetcher.build({...f.args,today:date});
    assert.equal(result.summary.pendingLeaveApproval,2);
    assert.equal(result.performance.leaveFailures,0);
    assert.equal(result.performance.incomplete,false);
    assert.equal(result.summary.absent,date===today?1:0);
  }
});
for (const mode of ['request','pagination']) {
  test(`real ${mode} failure remains unavailable in fetch and progressive diagnostics`,async()=>{
    const f=fixture(); f.failWith(mode);
    const result=await f.progressive.read({...f.args,limit:3});
    assert.equal(result.summary.leaveUnavailable,3);
    assert.equal(result.summary.absent,0);
    assert.equal(result.performance.roleLeaveFailures,3);
    assert.equal(result.performance.incomplete,true);
  });
}
test('progressive summary, status filter pagination and force refresh reflect updated approval',async()=>{
  const f=fixture();
  const first=await f.progressive.read({...f.args,limit:1});
  assert.equal(first.progressive.complete,false);
  assert.equal(first.summary.pendingLeaveApproval,undefined);
  const prefetched=await f.progressive.read({...f.args,prefetch:true,sessionId:first.progressive.sessionId});
  assert.equal(prefetched.progressive.complete,true);
  assert.equal(prefetched.summary.pendingLeaveApproval,2);
  const page=await f.progressive.read({...f.args,attendanceStatus:'pendingLeaveApproval',limit:1,page:2});
  assert.equal(page.pagination.total,2);
  assert.equal(page.pagination.totalPages,2);
  assert.equal(page.data[0].employeeUid,'9002');
  assert.equal(page.performance.incomplete,false);
  const before=f.requests();
  f.setRecords([leave(),pendingLeave({employee_code:'9002',user_code:'9002',leave_id:2,leave_remarks:'rejected'})]);
  const cached=await f.progressive.read({...f.args,attendanceStatus:'pendingLeaveApproval'});
  assert.equal(cached.pagination.total,2);
  assert.equal(f.requests(),before);
  const refreshed=await f.progressive.read({...f.args,forceRefresh:true,limit:3});
  assert.notEqual(refreshed.progressive.sessionId,first.progressive.sessionId);
  assert.equal(refreshed.summary.pendingLeaveApproval,0);
  assert.equal(refreshed.summary.unplannedLeave,1);
  assert.equal(refreshed.summary.absent,2);
  assert.equal(refreshed.performance.incomplete,false);
  assert.ok(f.requests()>before);
});
