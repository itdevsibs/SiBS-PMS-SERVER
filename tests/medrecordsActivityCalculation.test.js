import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLiloMetricResults,
  computeActivityStateMetrics,
  reconstructLiloSessions,
} from '../src/services/medrecords/kpis/medrecordsActivityMetrics.js';
import { createMedRecordsActivityCalculationService } from '../src/services/medrecords/kpis/medrecordsActivityCalculationService.js';
import { resolveMedRecordsPeriod } from '../src/services/medrecords/kpis/medrecordsKpiPeriodService.js';
import { MEDRECORDS_APPROVAL_STATUS, MEDRECORDS_DATA_AVAILABILITY } from '../src/services/medrecords/kpis/medrecordsKpiDefinitions.js';

function makeContext(overrides = {}) {
  return {
    accountId: 68,
    sourceTenant: 'sibs-medrecords.callcenterstudio.com',
    sibsId: null,
    reportingPeriod: resolveMedRecordsPeriod({ granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' }),
    hasSourceRows: true,
    sourceCoverage: { batches: 10, accepted_non_dup_rows: 100, excluded_duplicate_rows: 0 },
    contextWarnings: ['SOURCE_TIMEZONE_UNVERIFIED'],
    ...overrides,
  };
}

test('LILO reconstruction handles multi-session days, cross-midnight, unpaired markers, and overlapping logins', () => {
  const events = [
    // Normal session + same-day second session
    { id: 1, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-05 09:00:00', status_raw: 'login', duration_seconds: 0 },
    { id: 2, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-05 12:00:00', status_raw: 'logoffstart', duration_seconds: 0 },
    { id: 3, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-05 12:00:05', status_raw: 'logoff', duration_seconds: 3600 },
    { id: 4, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-05 13:00:05', status_raw: 'login', duration_seconds: 0 },
    { id: 5, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-05 17:00:05', status_raw: 'logoff', duration_seconds: 57600 },
    // Cross-midnight session
    { id: 6, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-06 23:00:00', status_raw: 'login', duration_seconds: 0 },
    { id: 7, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-07 01:00:00', status_raw: 'logoff', duration_seconds: 28800 },
    // Unpaired logoff, overlapping login, unpaired trailing login
    { id: 8, sibs_id: '6629', agent_name_raw: 'Bea Luz Reyes', activity_at: '2026-01-05 08:00:00', status_raw: 'logoff', duration_seconds: 100 },
    { id: 9, sibs_id: '6629', agent_name_raw: 'Bea Luz Reyes', activity_at: '2026-01-05 09:00:00', status_raw: 'login', duration_seconds: 0 },
    { id: 10, sibs_id: '6629', agent_name_raw: 'Bea Luz Reyes', activity_at: '2026-01-05 09:05:00', status_raw: 'login', duration_seconds: 0 },
    { id: 11, sibs_id: '6629', agent_name_raw: 'Bea Luz Reyes', activity_at: '2026-01-05 10:05:00', status_raw: 'logoff', duration_seconds: 500 },
    { id: 12, sibs_id: '6629', agent_name_raw: 'Bea Luz Reyes', activity_at: '2026-01-06 09:00:00', status_raw: 'login', duration_seconds: 0 },
  ];

  const lilo = reconstructLiloSessions(events);
  assert.equal(lilo.summary.session_count, 4);
  assert.equal(lilo.summary.reconstructed_session_seconds, 10805 + 14400 + 7200 + 3600);
  assert.equal(lilo.summary.cross_midnight_sessions, 1);
  assert.equal(lilo.summary.multi_session_days, 1);
  assert.equal(lilo.summary.unpaired_logoff_count, 1);
  assert.equal(lilo.summary.superseded_login_count, 1);
  assert.equal(lilo.summary.unpaired_login_count, 1);

  const liloMetrics = buildLiloMetricResults(lilo.summary, { login_count: 6, logoffstart_count: 1, logoff_count: 5, active_state_seconds: 36000, logoff_offline_gap_seconds: 90600 }, makeContext());
  assert.equal(liloMetrics.active_state_seconds.value, 36000);
  assert.equal(liloMetrics.offline_gap_seconds_diagnostic.value, 90600);
  assert.equal(liloMetrics.offline_gap_seconds_diagnostic.approval_status, MEDRECORDS_APPROVAL_STATUS.PROVISIONAL_DIAGNOSTIC);
  assert.ok(liloMetrics.session_count.warnings.includes('CCS_LILO_NOT_KRONOS_ATTENDANCE'));
  assert.ok(liloMetrics.session_count.warnings.includes('UNPAIRED_LILO_MARKERS_PRESENT'));
  assert.ok(liloMetrics.session_count.warnings.includes('OVERLAPPING_LOGIN_MARKERS_DETECTED'));
});

test('Break, AUX candidates, 10 active states, and lunch outlier detection work deterministically', () => {
  const row = {
    available_seconds: 1000, available_count: 10,
    talking_seconds: 500, talking_count: 5,
    ringing_seconds: 25, ringing_count: 5,
    dialing_seconds: 15, dialing_count: 2,
    hold_seconds: 10, hold_count: 1,
    wrapup_seconds: 50, wrapup_count: 5,
    aftercallwork_seconds: 200, aftercallwork_count: 4,
    shortbreak_seconds: 900, shortbreak_count: 2,
    lunch_seconds: 20000, lunch_count: 2, max_lunch_seconds: 18000,
    notanswering_seconds: 30, notanswering_count: 1,
    meeting_seconds: 600, meeting_count: 1,
    training_seconds: 1200, training_count: 1,
  };
  const metrics = computeActivityStateMetrics(row, makeContext());
  assert.equal(metrics.breaks.short_break_seconds.value, 900);
  assert.equal(metrics.breaks.lunch_seconds.value, 20000);
  assert.ok(metrics.breaks.lunch_seconds.warnings.includes('LUNCH_OUTLIER_DETECTED'));
  assert.equal(metrics.breaks.total_break_seconds.value, 20900);
  assert.equal(metrics.aux_candidates.productive_approved_candidate_seconds.value, 900 + 600 + 1200);
  assert.equal(metrics.aux_candidates.all_non_call_candidate_seconds.value, 900 + 20000 + 600 + 1200 + 30);
  assert.equal(metrics.aux_candidates.non_break_aux_candidate_seconds.value, 600 + 1200 + 30);
  assert.equal(metrics.states.available_seconds.value, 1000);
  assert.equal(metrics.states.aftercallwork_seconds.value, 200);
});

test('Activity service enforces scope authorization and NO_DATA for roster-only employees', async () => {
  const mockRepo = {
    async getActivityStateAggregate() { return { accepted_non_dup_rows: 0 }; },
    async getLiloMarkerEvents() { return []; },
    async getActivityCoverageMetadata() { return { completed_batches: 0, unverified_timezone_batches: 0 }; },
    async getEmployeeActivityStateBreakdown() { return []; },
  };
  const svc = createMedRecordsActivityCalculationService({
    pool: {},
    policy: { enabled: true, accountId: 68, sourceTenant: 'sibs-medrecords.callcenterstudio.com' },
    activityRepo: mockRepo,
  });

  await assert.rejects(() =>
    svc.calculateAccountActivityKpis({
      scope: { accountId: 64, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'WFM-1' },
      period: { granularity: 'monthly', month: '2026-01' },
    }),
  );

  const empRes = await svc.calculateEmployeeActivityKpis({
    scope: { accountId: 68, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'WFM-1' },
    period: { granularity: 'monthly', month: '2026-11' },
    rosterOnlyEmployees: [{ sibsId: '4816', kronosEmployeeId: 1453, agentName: 'PAULYN MAE PANGGO', status: 'Active' }],
  });
  assert.equal(empRes.employees.length, 1);
  assert.equal(empRes.employees[0].data_availability_status, MEDRECORDS_DATA_AVAILABILITY.NO_DATA);
  assert.equal(empRes.employees[0].lilo.session_count.value, null);
  assert.equal(empRes.employees[0].breaks.short_break_seconds.value, null);
});
