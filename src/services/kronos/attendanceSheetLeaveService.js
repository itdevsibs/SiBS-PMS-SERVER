// Attendance Sheet only: reuse the approved Absenteeism filing rule, not its roster or KPI aggregation.
import { approvedLeaveClassification } from '../kpi/usVisa/absenteeism/absenteeismLeaveRules.js';
import { attendanceSheetUid } from './attendanceSheetSummaryService.js';

export const LEAVE_ENDPOINT = '/api/v1/leave-management';
const unavailable = row => ({ ...row, attendanceState: 'LEAVE_UNAVAILABLE', status: 'Leave Verification Unavailable', leaveUnavailable: true });
const review = row => ({ ...row, attendanceState: 'LEAVE_COVERAGE_REVIEW', status: 'Leave Coverage Requires Review', leaveUnavailable: false });

function calendarDate(value) {
  const match = String(value ?? '').trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T].*)?$/);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === match[1] ? match[1] : null;
}

function fullDayCoverage(leave) {
  const duration = Number(leave.leave_day);
  const flags = [leave.leave_period_one, leave.leave_period_two];
  // Retain the existing full-day coverage contract (calendar ranges can include rest days).
  return Number.isInteger(duration) && duration >= 1 &&
    flags.every(flag => flag != null && String(flag).trim() !== '' && Number(flag) === 0);
}

function approvalState(leave) {
  const status = String(leave.leave_status ?? '').trim();
  const remark = String(leave.leave_remarks ?? '').trim().toLowerCase();
  const approval = String(leave.leave_date_approved ?? '').trim();
  const noApproval = !approval || /^0000-00-00(?:[ T]00:00:00)?$/.test(approval);
  const pending = ['pending', 'pending approval', 'pending leave approval', 'awaiting approval'].includes(remark);
  const closed = ['rejected', 'disapproved', 'denied', 'cancelled', 'canceled'].includes(remark);
  // Only status 1 (approved) and status 0 with explicit pending evidence are
  // established by the supplied record and existing fixtures. Do not invent codes.
  if (status === '1' && !pending && !closed) return 'APPROVED';
  if (status === '0' && pending && noApproval) return 'PENDING';
  if (status && status !== '1' && closed) return 'CLOSED';
  return 'UNVERIFIED';
}

export function needsAttendanceSheetLeave(row, today) {
  return row.workDate <= today && row.scheduleState === 'WORKING' && !row.attendanceUnavailable && !row.scheduleUnavailable && ['ABSENT', 'PENDING'].includes(row.attendanceState);
}
export function leaveRowUid(leave) {
  const codes = [leave.employee_code, leave.gy_emp_code, leave.user_code].map(attendanceSheetUid).filter(Boolean);
  if (!codes.length || codes.some(code => code !== codes[0])) throw new Error('Unverified leave identity');
  return codes[0];
}
export function applyAttendanceSheetLeave(row, leaves, { failed = false } = {}) {
  // Keep attendance, rest days and failed schedule/attendance lookups authoritative.
  if (row.scheduleState !== 'WORKING' || row.attendanceUnavailable || row.scheduleUnavailable || !['ABSENT', 'PENDING'].includes(row.attendanceState)) return row;
  if (failed) return unavailable(row);
  try {
    const uid = attendanceSheetUid(row.employeeUid);
    const matches = [];
    let pending = false;
    let coverageReview = false;
    let unverified = false;
    for (const leave of leaves) {
      if (leaveRowUid(leave) !== uid) continue;
      const from = calendarDate(leave.leave_date_from);
      const to = calendarDate(leave.leave_date_to);
      if (!from || !to || from > to) { unverified = true; continue; }
      if (row.workDate < from || row.workDate > to) continue;
      const state = approvalState(leave);
      if (state === 'CLOSED') continue;
      if (state === 'UNVERIFIED' || !calendarDate(leave.leave_filed)) { unverified = true; continue; }
      if (state === 'APPROVED') {
        let entry;
        try { entry = approvedLeaveClassification({ ...leave, employee_code: uid }); }
        catch { unverified = true; continue; }
        if (!entry) { unverified = true; continue; }
        if (!fullDayCoverage(leave)) { coverageReview = true; continue; }
        // Retrospective approvals are valid unplanned leaves (negative notice).
        matches.push(entry);
      } else if (fullDayCoverage(leave)) {
        pending = true;
      } else {
        coverageReview = true;
      }
    }
    if (matches.length) {
      const planned = matches.some(entry => entry.planned);
      return { ...row, status: planned ? 'Planned Leave' : 'Unplanned Leave', attendanceState: planned ? 'PLANNED_LEAVE' : 'UNPLANNED_LEAVE', leaveClassification: planned ? 'PLANNED' : 'UNPLANNED', leaveUnavailable: false };
    }
    if (unverified) return unavailable(row);
    if (pending) return { ...row, status: 'Pending Leave Approval', attendanceState: 'PENDING_LEAVE_APPROVAL', leaveUnavailable: false };
    if (coverageReview) return review(row);
    return { ...row, leaveUnavailable: false };
  } catch { return unavailable(row); }
}
