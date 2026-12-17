import test from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { createMedRecordsKpiRepository } from '../src/repositories/medrecords/medrecordsKpiRepository.js';
import { createMedRecordsKpiCalculationService } from '../src/services/medrecords/kpis/medrecordsKpiCalculationService.js';

const ENABLED = process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED === 'true';

const DEV_POLICY = {
  enabled: true,
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
  allowedActors: ['PHASE3B1-TEST'],
  sourceTimezone: null,
  timezoneStatus: 'UNVERIFIED',
};

const DEV_SCOPE = {
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
  actorId: 'PHASE3B1-TEST',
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

test('Live pms_db Phase 3B.1 integration: full historical, monthly, daily, employee, and aggregation checks', { skip: !ENABLED, timeout: 30000 }, async () => {
  dbModule = await import('../src/config/db.js');
  const { pmsDb } = dbModule;
  const kpiRepo = createMedRecordsKpiRepository({ databaseName: process.env.DB2_NAME || 'pms_db' });
  const service = createMedRecordsKpiCalculationService({ pool: pmsDb, policy: DEV_POLICY, kpiRepo });

  // 1. Full historical range (2026-01-01 to 2026-10-31 inclusive => [2026-01-01, 2026-11-01))
  const t0 = performance.now();
  const full = await service.calculateAccountCallKpis({
    scope: DEV_SCOPE,
    period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' },
    includeDailyBreakdown: true,
    includeDiagnosticAht: true,
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 5000, `Expected full calculation < 5000ms, got ${elapsedMs}ms`);

  assert.equal(full.call_volume.total.value, 19055);
  assert.equal(full.call_volume.inbound.value, 18040);
  assert.equal(full.call_volume.outbound.value, 1015);
  assert.equal(full.call_volume.inbound_queued.value, 12501);
  assert.equal(full.call_volume.all_queued.value, 13516);
  assert.equal(full.call_volume.inbound_non_queued.value, 5539);

  assert.equal(full.handled_calls.all_answered.value, 11527);
  assert.equal(full.handled_calls.inbound_answered.value, 10713);
  assert.equal(full.handled_calls.outbound_answered.value, 814);
  assert.equal(full.handled_calls.positive_duration_answered.value, 11509);
  assert.equal(full.handled_calls.zero_duration_answered.value, 18);

  assert.equal(full.abandoned_calls.all_flagged.value, 1788);
  assert.equal(full.abandoned_calls.queued_with_voicemail.value, 885);
  assert.equal(full.abandoned_calls.queued_without_voicemail.value, 903);
  assert.equal(full.abandoned_calls.short_abandoned.value, 193);
  assert.equal(full.abandoned_calls.excluding_voicemail_and_short.value, 710);

  assert.equal(full.voicemail.total.value, 1673);
  assert.equal(full.voicemail.non_queued_inbound.value, 788);

  // Exact Formula A & Diagnostic AHT Arithmetic
  assert.equal(full.aht.call_duration.numerator, 2884685);
  assert.equal(full.aht.call_duration.denominator, 11527);
  assert.equal(full.aht.call_duration.value, 250.25);
  assert.equal(full.aht.call_duration_inbound.numerator, 2783516);
  assert.equal(full.aht.call_duration_inbound.denominator, 10713);
  assert.equal(full.aht.call_duration_inbound.value, 259.83);

  assert.equal(full.diagnostic_aht.excluded_duplicate_activity_rows, 3);
  assert.equal(full.diagnostic_aht.formula_b_all_acw.numerator, 4752580);
  assert.equal(full.diagnostic_aht.formula_b_all_acw.value, 412.3);
  assert.equal(full.diagnostic_aht.formula_b_linked_answered_acw.numerator, 4562171);
  assert.equal(full.diagnostic_aht.formula_b_linked_answered_acw.value, 395.78);
  assert.equal(full.diagnostic_aht.formula_c_all_acw_wrapup.numerator, 4952380);
  assert.equal(full.diagnostic_aht.formula_c_all_acw_wrapup.value, 429.63);
  assert.equal(full.diagnostic_aht.formula_d_all_activity.numerator, 4762442);
  assert.equal(full.diagnostic_aht.formula_d_all_activity.value, 413.16);

  // 2. Monthly reports & Aggregation correctness (sum of monthly == full, sum of daily == monthly, weighted AHT)
  const months = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
  let monthlyCallSum = 0;
  let monthlyAnsSum = 0;
  let monthlyAhtValues = [];
  for (const ym of months) {
    const mRes = await service.calculateAccountCallKpis({
      scope: DEV_SCOPE,
      period: { granularity: 'monthly', month: ym },
      includeDailyBreakdown: true,
    });
    monthlyCallSum += mRes.call_volume.total.value;
    monthlyAnsSum += mRes.handled_calls.all_answered.value;
    monthlyAhtValues.push(mRes.aht.call_duration.exact_value);

    const dailySum = mRes.daily_breakdown.reduce((acc, d) => acc + d.call_volume.total.value, 0);
    assert.equal(dailySum, mRes.call_volume.total.value, `Daily sum mismatch for ${ym}`);
  }
  assert.equal(monthlyCallSum, full.call_volume.total.value);
  assert.equal(monthlyAnsSum, full.handled_calls.all_answered.value);
  const unweightedAvgMonthlyAht = monthlyAhtValues.reduce((a, b) => a + b, 0) / monthlyAhtValues.length;
  assert.notEqual(
    Math.round(unweightedAvgMonthlyAht * 100),
    Math.round(full.aht.call_duration.exact_value * 100),
  );

  // 3. Representative days
  for (const [dt, expTotal, expAns, expAbn] of [
    ['2026-01-05', 204, 80, 69],
    ['2026-06-15', 70, 47, 1],
    ['2026-09-03', 193, 119, 7],
  ]) {
    const dRes = await service.calculateAccountCallKpis({ scope: DEV_SCOPE, period: { granularity: 'daily', date: dt } });
    assert.equal(dRes.call_volume.total.value, expTotal);
    assert.equal(dRes.handled_calls.all_answered.value, expAns);
    assert.equal(dRes.abandoned_calls.all_flagged.value, expAbn);
  }

  // 4. Employee reports & attribution safeguards
  const empRes = await service.calculateEmployeeCallKpis({
    scope: DEV_SCOPE,
    period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' },
    rosterOnlyEmployees: [{ sibsId: '4816', kronosEmployeeId: 1453, agentName: 'PAULYN MAE PANGGO', status: 'Active' }],
  });
  const byId = Object.fromEntries(empRes.employees.map((e) => [e.sibs_id, e]));
  assert.equal(byId['5643'].handled_calls.all_answered.value, 4008);
  assert.equal(byId['6607'].handled_calls.all_answered.value, 4119);
  assert.ok(byId['6607'].warnings.includes('PRE_ACCOUNT_JOIN_RECORDS_INCLUDED'));
  assert.equal(byId['6629'].handled_calls.all_answered.value, 3400);
  assert.ok(byId['6629'].warnings.includes('PRE_ACCOUNT_JOIN_RECORDS_INCLUDED'));

  for (const actOnlyId of ['6524', '6320', '6636']) {
    assert.equal(byId[actOnlyId].data_availability_status, 'NO_DATA');
    assert.equal(byId[actOnlyId].handled_calls.all_answered.value, null);
    assert.ok(byId[actOnlyId].warnings.includes('SOURCE_CALL_ATTRIBUTION_UNAVAILABLE'));
  }
  assert.equal(byId['4816'].data_availability_status, 'NO_DATA');
  assert.ok(byId['4816'].warnings.includes('ROSTER_ONLY_NO_SOURCE_DATA'));

  // 5. Missing coverage (November 2026)
  const nov = await service.calculateAccountCallKpis({ scope: DEV_SCOPE, period: { granularity: 'monthly', month: '2026-11' } });
  assert.equal(nov.data_availability_status, 'NO_DATA');
  assert.equal(nov.call_volume.total.value, null);
  assert.equal(nov.aht.call_duration.value, null);
});
