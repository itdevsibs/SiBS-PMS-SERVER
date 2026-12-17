import test from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { createMedRecordsActivityRepository } from '../src/repositories/medrecords/medrecordsActivityRepository.js';
import { createMedRecordsActivityCalculationService } from '../src/services/medrecords/kpis/medrecordsActivityCalculationService.js';

const ENABLED = process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED === 'true';

const DEV_POLICY = {
  enabled: true,
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
};

const DEV_SCOPE = {
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
  actorId: 'PHASE3B2-TEST',
};

let dbModule = null;

test.after(async () => {
  if (!dbModule) return;
  await Promise.allSettled([
    dbModule.pmsDb?.end?.(),
    dbModule.kronosDb?.end?.(),
    dbModule.hrisDb?.end?.(),
  ]);
});

test('Live pms_db Phase 3B.2 integration: LILO sessions, offline exclusion, Break/AUX, states, and duplicates', { skip: !ENABLED, timeout: 30000 }, async () => {
  dbModule = await import('../src/config/db.js');
  const { pmsDb } = dbModule;
  const activityRepo = createMedRecordsActivityRepository({ databaseName: process.env.DB2_NAME || 'pms_db' });
  const service = createMedRecordsActivityCalculationService({ pool: pmsDb, policy: DEV_POLICY, activityRepo });

  // 1. Full historical range (2026-01-01 to 2026-10-31 inclusive)
  const full = await service.calculateAccountActivityKpis({
    scope: DEV_SCOPE,
    period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' },
    includeDailyBreakdown: true,
  });

  assert.equal(full.source_coverage.accepted_non_dup_rows, 56832);
  assert.equal(full.source_coverage.excluded_duplicate_rows, 3);
  assert.equal(full.source_coverage.excluded_duplicate_seconds, 136);

  assert.equal(full.lilo.session_count.value, 651);
  assert.equal(full.lilo.reconstructed_session_seconds.value, 17346798);
  assert.equal(full.lilo.session_count.diagnostics.cross_midnight_sessions, 5);
  assert.equal(full.lilo.session_count.diagnostics.multi_session_days, 36);
  assert.equal(full.lilo.active_state_seconds.value, 17403753);
  assert.equal(full.lilo.offline_gap_seconds_diagnostic.value, 60776650); // boundary-allocated within [2026-01-01, 2026-11-01)

  assert.equal(full.breaks.short_break_seconds.value, 415210);
  assert.equal(full.breaks.short_break_count.value, 967);
  assert.equal(full.breaks.lunch_seconds.value, 2184766);
  assert.equal(full.breaks.lunch_count.value, 618);
  assert.ok(full.breaks.lunch_seconds.warnings.includes('LUNCH_OUTLIER_DETECTED'));
  assert.equal(full.breaks.total_break_seconds.value, 2599976);

  assert.equal(full.aux_candidates.productive_approved_candidate_seconds.value, 419141);
  assert.equal(full.aux_candidates.all_non_call_candidate_seconds.value, 2772324);
  assert.equal(full.aux_candidates.non_break_aux_candidate_seconds.value, 172348);

  assert.equal(full.states.available_seconds.value, 9591453);
  assert.equal(full.states.talking_seconds.value, 2893319);
  assert.equal(full.states.ringing_seconds.value, 60936);
  assert.equal(full.states.wrapup_seconds.value, 199800);
  assert.equal(full.states.aftercallwork_seconds.value, 1867895);
  assert.equal(full.states.dialing_seconds.value, 16798);
  assert.equal(full.states.notanswering_seconds.value, 168417);
  assert.equal(full.states.hold_seconds.value, 1228);
  assert.equal(full.states.meeting_seconds.value, 1522);
  assert.equal(full.states.training_seconds.value, 2409);

  // Daily breakdown sum === full active_state_seconds
  const dailySumActive = full.daily_breakdown.reduce((acc, d) => acc + d.active_state_seconds, 0);
  assert.equal(dailySumActive, full.lilo.active_state_seconds.value);

  // 2. Duplicate-row day (2026-09-03)
  const sep3 = await service.calculateAccountActivityKpis({
    scope: DEV_SCOPE,
    period: { granularity: 'daily', date: '2026-09-03' },
  });
  assert.equal(sep3.source_coverage.excluded_duplicate_rows, 3);
  assert.equal(sep3.source_coverage.excluded_duplicate_seconds, 136);

  // 3. Employee-level breakdown (all 6 matched + roster-only 4816)
  const empRes = await service.calculateEmployeeActivityKpis({
    scope: DEV_SCOPE,
    period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' },
    rosterOnlyEmployees: [{ sibsId: '4816', kronosEmployeeId: 1453, agentName: 'PAULYN MAE PANGGO', status: 'Active' }],
  });
  const byId = Object.fromEntries(empRes.employees.map((e) => [e.sibs_id, e]));
  assert.equal(byId['5643'].states.talking_seconds.value, 837810);
  assert.equal(byId['6607'].source_coverage.excluded_duplicate_rows, 2);
  assert.equal(byId['5643'].source_coverage.excluded_duplicate_rows, 1);
  assert.equal(byId['6524'].states.talking_seconds.value, 446874);
  assert.equal(byId['6320'].states.talking_seconds.value, 225020);
  assert.equal(byId['6636'].states.talking_seconds.value, 318023);
  assert.equal(byId['4816'].data_availability_status, 'NO_DATA');
  assert.equal(byId['4816'].lilo.session_count.value, null);

  // 4. Missing coverage (November 2026)
  const nov = await service.calculateAccountActivityKpis({
    scope: DEV_SCOPE,
    period: { granularity: 'monthly', month: '2026-11' },
  });
  assert.equal(nov.data_availability_status, 'NO_DATA');
  assert.equal(nov.lilo.active_state_seconds.value, null);
});
