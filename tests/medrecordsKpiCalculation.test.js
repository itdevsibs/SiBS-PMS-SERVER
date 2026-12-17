import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAbandonedCallMetrics,
  computeCallVolumeMetrics,
  computeDiagnosticAhtComparison,
  computeHandledCallMetrics,
  computeProvisionalAhtMetrics,
  computeVoicemailMetrics,
} from '../src/services/medrecords/kpis/medrecordsCallMetrics.js';
import {
  MEDRECORDS_APPROVAL_STATUS,
  MEDRECORDS_DATA_AVAILABILITY,
  MEDRECORDS_FORMULA_VERSION,
  MEDRECORDS_KPI_DEFINITIONS,
  getMedRecordsFormulaDefinition,
} from '../src/services/medrecords/kpis/medrecordsKpiDefinitions.js';
import { resolveMedRecordsPeriod, zonedDateTimeToUtcDate } from '../src/services/medrecords/kpis/medrecordsKpiPeriodService.js';

function makeContext(overrides = {}) {
  return {
    accountId: 68,
    sourceTenant: 'sibs-medrecords.callcenterstudio.com',
    sibsId: null,
    reportingPeriod: resolveMedRecordsPeriod({ granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' }),
    hasSourceRows: true,
    sourceCoverage: { batches: 10, accepted_rows: 100 },
    contextWarnings: ['SOURCE_TIMEZONE_UNVERIFIED', 'HISTORICAL_ELIGIBILITY_UNVERIFIED'],
    ...overrides,
  };
}

test('1-3. Call Volume metrics keep total, inbound, outbound, queued, and non-queued separate', () => {
  const row = {
    total_calls: 100,
    inbound_calls: 90,
    outbound_calls: 10,
    inbound_queued_calls: 70,
    all_queued_calls: 80,
    inbound_non_queued_calls: 20,
  };
  const res = computeCallVolumeMetrics(row, makeContext());
  assert.equal(res.total.value, 100);
  assert.equal(res.inbound.value, 90);
  assert.equal(res.outbound.value, 10);
  assert.equal(res.inbound_queued.value, 70);
  assert.equal(res.all_queued.value, 80);
  assert.equal(res.inbound_non_queued.value, 20);
  assert.equal(res.total.approval_status, MEDRECORDS_APPROVAL_STATUS.PROVISIONAL);
});

test('4-7. Handled Calls distinguish answered, assigned-unanswered, zero-duration, and missing-duration', () => {
  const row = {
    answered_calls: 50,
    inbound_answered_calls: 45,
    outbound_answered_calls: 5,
    assigned_calls: 58,
    assigned_unanswered_calls: 8,
    positive_duration_answered_calls: 48,
    zero_duration_answered_calls: 2,
    missing_duration_answered_calls: 1,
    sum_call_seconds_answered: 4900,
    sum_call_seconds_inbound_answered: 4500,
    sum_call_seconds_outbound_answered: 400,
    sum_call_seconds_positive_answered: 4900,
  };
  const handled = computeHandledCallMetrics(row, makeContext());
  assert.equal(handled.all_answered.value, 50);
  assert.equal(handled.all_answered.diagnostics.assigned_calls, 58);
  assert.equal(handled.all_answered.diagnostics.assigned_unanswered_calls, 8);
  assert.equal(handled.inbound_answered.value, 45);
  assert.equal(handled.outbound_answered.value, 5);
  assert.ok(handled.outbound_answered.warnings.includes('OUTBOUND_ASSIGNED_UNANSWERED_EXCLUDED'));
  assert.equal(handled.positive_duration_answered.value, 48);
  assert.equal(handled.zero_duration_answered.value, 2);

  // Missing duration marks AHT as DATA_INCOMPLETE and adjusts eligible denominator
  const aht = computeProvisionalAhtMetrics(row, makeContext());
  assert.equal(aht.call_duration.data_availability_status, MEDRECORDS_DATA_AVAILABILITY.DATA_INCOMPLETE);
  assert.equal(aht.call_duration.numerator, 4900);
  assert.equal(aht.call_duration.denominator, 49);
  assert.equal(aht.call_duration.value, 100);
  assert.ok(aht.call_duration.warnings.includes('MISSING_CALL_DURATION_EVIDENCE'));
  assert.ok(aht.call_duration.warnings.includes('INCLUDES_ZERO_DURATION_ANSWERED_CALLS'));
});

test('8-10. Abandoned & Voicemail metrics preserve voicemail NULL semantics and short-call intersection', () => {
  const row = {
    abandoned_calls: 30,
    queued_abandoned_voicemail_calls: 12,
    queued_abandoned_no_voicemail_calls: 18,
    short_abandoned_calls: 5,
    queued_abandoned_no_vm_no_short_calls: 13,
    voicemail_calls: 20,
    non_queued_voicemail_calls: 8,
  };
  const ctx = makeContext();
  const abn = computeAbandonedCallMetrics(row, ctx);
  assert.equal(abn.all_flagged.value, 30);
  assert.equal(abn.queued_with_voicemail.value, 12);
  assert.equal(abn.queued_without_voicemail.value, 18);
  assert.ok(abn.queued_without_voicemail.warnings.includes('VOICEMAIL_NULL_PRESERVED_AS_NON_VOICEMAIL'));
  assert.equal(abn.short_abandoned.value, 5);
  assert.equal(abn.excluding_voicemail_and_short.value, 13);

  const vm = computeVoicemailMetrics(row, ctx);
  assert.equal(vm.total.value, 20);
  assert.equal(vm.queued_abandoned.value, 12);
  assert.equal(vm.non_queued_inbound.value, 8);
});

test('11-15. AHT Formula A prevents hold double-counting, handles zero denominator and missing/partial coverage', () => {
  const row = {
    answered_calls: 4,
    inbound_answered_calls: 4,
    outbound_answered_calls: 0,
    positive_duration_answered_calls: 4,
    zero_duration_answered_calls: 0,
    missing_duration_answered_calls: 0,
    sum_call_seconds_answered: 1001, // already includes hold_seconds
    sum_call_seconds_inbound_answered: 1001,
    sum_call_seconds_outbound_answered: 0,
    sum_call_seconds_positive_answered: 1001,
  };
  const aht = computeProvisionalAhtMetrics(row, makeContext());
  assert.equal(aht.call_duration.diagnostics.hold_time_policy, 'INCLUDED_IN_CALL_SECONDS_NOT_ADDED');
  assert.equal(aht.call_duration.exact_value, 250.25);
  assert.equal(aht.call_duration.value, 250.25);
  // Zero denominator outbound
  assert.equal(aht.call_duration_outbound.value, null);
  assert.equal(aht.call_duration_outbound.data_availability_status, MEDRECORDS_DATA_AVAILABILITY.NO_DATA);
  assert.ok(aht.call_duration_outbound.warnings.includes('ZERO_DENOMINATOR'));

  // Missing source coverage
  const emptyCtx = makeContext({ hasSourceRows: false, sourceCoverage: { batches: 0, accepted_rows: 0 } });
  const emptyAht = computeProvisionalAhtMetrics(null, emptyCtx);
  assert.equal(emptyAht.call_duration.value, null);
  assert.equal(emptyAht.call_duration.data_availability_status, MEDRECORDS_DATA_AVAILABILITY.NO_DATA);
});

test('18-22. Period service enforces half-open bounds, SOURCE_LOCAL_UNVERIFIED, and explicit weekly basis', () => {
  const daily = resolveMedRecordsPeriod({ granularity: 'daily', date: '2026-01-05' });
  assert.equal(daily.start_inclusive, '2026-01-05 00:00:00');
  assert.equal(daily.end_exclusive, '2026-01-06 00:00:00');
  assert.equal(daily.date_basis, 'SOURCE_LOCAL_UNVERIFIED');
  assert.equal(daily.timezone, null);

  const monthly = resolveMedRecordsPeriod({ granularity: 'monthly', month: '2026-02' });
  assert.equal(monthly.start_inclusive, '2026-02-01 00:00:00');
  assert.equal(monthly.end_exclusive, '2026-03-01 00:00:00');

  const weeklyMon = resolveMedRecordsPeriod({ granularity: 'weekly', weekStartDate: '2026-01-05', weekStartConvention: 'EXPLICIT_MONDAY' });
  assert.equal(weeklyMon.end_exclusive, '2026-01-12 00:00:00');
  assert.equal(weeklyMon.week_start_basis, 'EXPLICIT_MONDAY');

  assert.throws(() => resolveMedRecordsPeriod({ granularity: 'weekly', weekStartDate: '2026-01-04', weekStartConvention: 'EXPLICIT_MONDAY' }));

  const weeklySun = resolveMedRecordsPeriod({ granularity: 'weekly', weekStartDate: '2026-01-04', weekStartConvention: 'EXPLICIT_SUNDAY' });
  assert.equal(weeklySun.end_exclusive, '2026-01-11 00:00:00');

  // Technical DST helper check (America/New_York spring forward 2026-03-08 00:00 EST -> 05:00Z, 2026-03-09 00:00 EDT -> 04:00Z)
  const mar8 = zonedDateTimeToUtcDate({ year: 2026, month: 3, day: 8 }, 'America/New_York');
  const mar9 = zonedDateTimeToUtcDate({ year: 2026, month: 3, day: 9 }, 'America/New_York');
  assert.equal(mar8.toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(mar9.toISOString(), '2026-03-09T04:00:00.000Z');
});

test('28-30. Formula registry versioning, diagnostic AHT B/C/D, and weighted aggregation correctness', () => {
  const def = getMedRecordsFormulaDefinition('medrecords.aht.call_duration');
  assert.equal(def.formula_version, MEDRECORDS_FORMULA_VERSION);
  assert.equal(def.approval_status, MEDRECORDS_APPROVAL_STATUS.PROVISIONAL);
  assert.ok(Object.keys(MEDRECORDS_KPI_DEFINITIONS).length >= 20);
  assert.throws(() => getMedRecordsFormulaDefinition('medrecords.nonexistent'));

  // Weighted aggregation check: two days with different volumes
  const day1 = { answered_calls: 10, sum_call_seconds_answered: 1000 }; // 100s
  const day2 = { answered_calls: 30, sum_call_seconds_answered: 6000 }; // 200s
  const combined = {
    answered_calls: 40,
    sum_call_seconds_answered: 7000,
    inbound_answered_calls: 40,
    sum_call_seconds_inbound_answered: 7000,
    outbound_answered_calls: 0,
    sum_call_seconds_outbound_answered: 0,
    positive_duration_answered_calls: 40,
    sum_call_seconds_positive_answered: 7000,
  };
  const ahtCombined = computeProvisionalAhtMetrics(combined, makeContext());
  assert.equal(ahtCombined.call_duration.value, 175); // NOT unweighted (100+200)/2 = 150
  assert.notEqual(ahtCombined.call_duration.value, (100 + 200) / 2);

  // Diagnostic Formula B/C/D comparison
  const diag = computeDiagnosticAhtComparison(
    { answered_calls: 100, sum_call_seconds_answered: 20000 },
    {
      all_acw_seconds: 10000,
      all_wrapup_seconds: 2000,
      all_talking_seconds: 20500,
      all_hold_seconds: 500,
      linked_answered_acw_seconds: 9000,
      linked_answered_wrapup_seconds: 1800,
      linked_answered_talking_seconds: 20000,
      linked_answered_hold_seconds: 500,
      same_agent_linked_answered_acw_seconds: 7000,
      same_agent_linked_answered_wrapup_seconds: 1500,
      excluded_duplicate_rows: 3,
      cross_agent_linked_rows: 50,
    },
    makeContext(),
  );
  assert.equal(diag.excluded_duplicate_activity_rows, 3);
  assert.equal(diag.formula_b_all_acw.diagnostic_only, true);
  assert.equal(diag.formula_b_all_acw.value, 300);
  assert.equal(diag.formula_b_linked_answered_acw.value, 290);
  assert.equal(diag.formula_b_same_agent_linked_acw.value, 270);
  assert.equal(diag.formula_c_all_acw_wrapup.value, 320);
  assert.equal(diag.formula_d_all_activity.value, 310);
});
