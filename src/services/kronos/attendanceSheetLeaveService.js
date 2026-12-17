// Attendance Sheet only: reuse the approved filing rule, not KPI aggregation.
import { approvedLeaveClassification } from '../kpi/usVisa/absenteeism/absenteeismLeaveRules.js';
import { attendanceSheetUid } from './attendanceSheetSummaryService.js';

export const LEAVE_ENDPOINT = '/api/v1/leave-management';
const unavailable = row => ({ ...row, attendanceState: 'LEAVE_UNAVAILABLE', status: 'Leave Verification Unavailable', leaveUnavailable: true });
const review = row => ({ ...row, attendanceState: 'LEAVE_COVERAGE_REVIEW', status: 'Leave Coverage Requires Review', leaveUnavailable: false });
const text = value => String(value ?? '').trim();
function dateOnly(value) {
  const date = text(value).match(/^(\d{4}-\d{2}-\d{2})(?:[ T].*)?$/)?.[1];
  if (!date) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? date : null;
}
export function needsAttendanceSheetLeave(row, today) {
  return row.workDate <= today && row.scheduleState === 'WORKING' && !row.attendanceUnavailable && !row.scheduleUnavailable && ['ABSENT', 'PENDING'].includes(row.attendanceState);
}
export function leaveRowUid(leave) {
  const codes = [leave.employee_code, leave.gy_emp_code, leave.user_code].map(attendanceSheetUid).filter(Boolean);
  if (!codes.length || codes.some(code => code !== codes[0])) throw new Error('Unverified leave identity');
  return codes[0];
}
function classifyDecision(leave, uid) {
  const status = text(leave.leave_status);
  const remark = text(leave.leave_remarks).toLowerCase();
  const rejected = ['rejected', 'disapproved', 'denied'].includes(remark);
  const approvalDate = dateOnly(leave.leave_date_approved);
  const rawDate = text(leave.leave_date_approved);
  const emptyDate = !rawDate || /^0000-00-00(?:[ T]00:00:00)?$/.test(rawDate);
  if (status === '1') {
    // Contradictory evidence is never treated as an approved leave.
    if (rejected) return null;
    return approvedLeaveClassification({ ...leave, employee_code: uid }).planned ? 'PLANNED_LEAVE' : 'UNPLANNED_LEAVE';
  }
  // The supplied contract confirms 0=pending and 1=approved. A numeric
  // rejection code has NOT been confirmed. Require explicit decision wording
  // plus an identified approver or decision timestamp; never guess a code.
  if (rejected && /^\d+$/.test(status) && (approvalDate || (text(leave.approver_user_code) && text(leave.approver_user_code) !== '0'))) return 'UNAPPROVED_LEAVE';
  if (status === '0' && emptyDate && ['', 'pending', 'pending approval', 'pending leave approval'].includes(remark)) return 'PENDING_LEAVE_APPROVAL';
  return null;
}
const labels = { PLANNED_LEAVE: 'Planned Leave', UNPLANNED_LEAVE: 'Unplanned Leave', PENDING_LEAVE_APPROVAL: 'Pending Leave Approval', UNAPPROVED_LEAVE: 'Unapproved Leave' };
export function applyAttendanceSheetLeave(row, leaves, { failed = false } = {}) {
  // Do not override attendance, rest days or unverified schedules.
  if (row.scheduleState !== 'WORKING' || row.attendanceUnavailable || row.scheduleUnavailable || !['ABSENT', 'PENDING'].includes(row.attendanceState)) return row;
  if (failed || !Array.isArray(leaves)) return unavailable(row);
  try {
    const uid = attendanceSheetUid(row.employeeUid);
    const matches = new Set();
    let ambiguous = false;
    for (const leave of leaves) {
      if (leaveRowUid(leave) !== uid) continue;
      const from = dateOnly(leave.leave_date_from), to = dateOnly(leave.leave_date_to);
      if (!from || !to || from > to) { ambiguous = true; continue; }
      if (row.workDate < from || row.workDate > to) continue;
      const filed = dateOnly(leave.leave_filed);
      const duration = Number(leave.leave_day);
      const flags = [leave.leave_period_one, leave.leave_period_two];
      if (!filed || filed > from || !Number.isInteger(duration) || duration < 1 || flags.some(flag => flag == null || text(flag) === '' || Number(flag) !== 0)) {
        ambiguous = true; continue;
      }
      const decision = classifyDecision(leave, uid);
      if (!decision) { ambiguous = true; continue; }
      matches.add(decision);
    }
    // A verified approved full-day leave takes priority over separate applications.
    // Otherwise unresolved or competing decisions require review, not absence.
    const state = matches.has('PLANNED_LEAVE') ? 'PLANNED_LEAVE' : matches.has('UNPLANNED_LEAVE') ? 'UNPLANNED_LEAVE' :
      ambiguous || matches.size > 1 ? null : [...matches][0];
    if (state) return { ...row, status: labels[state], attendanceState: state, leaveClassification: {PLANNED_LEAVE:'PLANNED',UNPLANNED_LEAVE:'UNPLANNED',PENDING_LEAVE_APPROVAL:'PENDING_APPROVAL',UNAPPROVED_LEAVE:'UNAPPROVED'}[state], leaveUnavailable: false };
    if (ambiguous || matches.size > 1) return review(row);
    return { ...row, leaveUnavailable: false };
  } catch { return unavailable(row); }
}
