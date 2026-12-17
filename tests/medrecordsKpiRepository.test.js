import test from 'node:test';
import assert from 'node:assert/strict';
import { createMedRecordsKpiRepository } from '../src/repositories/medrecords/medrecordsKpiRepository.js';
import { createMedRecordsKpiCalculationService } from '../src/services/medrecords/kpis/medrecordsKpiCalculationService.js';

const VALID_POLICY = {
  enabled: true,
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
  allowedActors: ['WFM-1'],
  sourceTimezone: null,
  timezoneStatus: 'UNVERIFIED',
};

const VALID_SCOPE = {
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
  actorId: 'WFM-1',
};

test('Repository enforces account_id, source_tenant, ACCEPTED, COMPLETED, and NULL voicemail semantics', async () => {
  const capturedQueries = [];
  const mockConn = {
    async query(sql, params) {
      capturedQueries.push({ sql, params });
      return [[{ total_calls: 0 }]];
    },
  };

  const repo = createMedRecordsKpiRepository({ databaseName: 'pms_db' });
  await repo.getCallMetricsAggregate(mockConn, VALID_SCOPE, {
    startInclusive: '2026-01-01 00:00:00',
    endExclusive: '2026-02-01 00:00:00',
  });

  assert.equal(capturedQueries.length, 1);
  const { sql, params } = capturedQueries[0];
  assert.match(sql, /c\.account_id = \?/);
  assert.match(sql, /c\.source_tenant = \?/);
  assert.match(sql, /c\.validation_status = 'ACCEPTED'/);
  assert.match(sql, /b\.status = 'COMPLETED'/);
  assert.match(sql, /c\.call_at >= \?/);
  assert.match(sql, /c\.call_at < \?/);
  assert.match(sql, /c\.is_voicemail IS NULL OR c\.is_voicemail = 0/);
  assert.deepEqual(params, [68, 'sibs-medrecords.callcenterstudio.com', '2026-01-01 00:00:00', '2026-02-01 00:00:00']);
});

test('Calculation service rejects unauthorized account/tenant scope and handles employee safeguards', async () => {
  const mockRepo = {
    async getCallMetricsAggregate() {
      return { total_calls: 0 };
    },
    async getCoverageMetadata() {
      return { completed_batches: 0, unverified_timezone_batches: 0 };
    },
    async getEmployeeCallMetricsBreakdown() {
      return [
        {
          employee_mapping_id: 4,
          kronos_employee_id: 2656,
          sibs_id: '6629',
          agent_name: 'Bea Luz Reyes',
          mapping_status: 'MATCHED',
          current_employment_status: 'Active',
          kronos_membership_status: 'CURRENT_MEDRECORDS',
          account_join_date: '2026-03-30',
          effective_from: '2026-01-01',
          effective_to: null,
          total_calls: 10,
          inbound_calls: 10,
          outbound_calls: 0,
          answered_calls: 10,
          inbound_answered_calls: 10,
          outbound_answered_calls: 0,
          assigned_calls: 10,
          assigned_unanswered_calls: 0,
          positive_duration_answered_calls: 10,
          zero_duration_answered_calls: 0,
          missing_duration_answered_calls: 0,
          sum_call_seconds_answered: 2500,
          sum_call_seconds_inbound_answered: 2500,
          sum_call_seconds_outbound_answered: 0,
          sum_call_seconds_positive_answered: 2500,
          unverified_eligibility_rows: 10,
          pre_join_calls: 3,
          activity_rows: 20,
          talking_activity_rows: 5,
        },
        {
          employee_mapping_id: 7,
          kronos_employee_id: 2550,
          sibs_id: '6524',
          agent_name: 'John Yron Cañedo',
          mapping_status: 'MATCHED',
          current_employment_status: 'Inactive',
          kronos_membership_status: 'OTHER_ACCOUNT',
          account_join_date: null,
          effective_from: '2026-01-01',
          effective_to: '2026-04-01',
          total_calls: 0,
          activity_rows: 150,
          talking_activity_rows: 40,
        },
      ];
    },
  };

  const service = createMedRecordsKpiCalculationService({
    pool: {},
    policy: VALID_POLICY,
    kpiRepo: mockRepo,
  });

  // Unauthorized account rejected
  await assert.rejects(() =>
    service.calculateAccountCallKpis({
      scope: { accountId: 64, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'WFM-1' },
      period: { granularity: 'monthly', month: '2026-01' },
    }),
  );

  // Employee safeguards: pre-join warning, activity-only NO_DATA, roster-only NO_DATA
  const empRes = await service.calculateEmployeeCallKpis({
    scope: VALID_SCOPE,
    period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' },
    rosterOnlyEmployees: [{ sibsId: '4816', kronosEmployeeId: 1453, agentName: 'PAULYN MAE PANGGO', status: 'Active' }],
  });

  const bea = empRes.employees.find((e) => e.sibs_id === '6629');
  assert.ok(bea.warnings.includes('PRE_ACCOUNT_JOIN_RECORDS_INCLUDED'));
  assert.equal(bea.aht.call_duration.value, 250);

  const john = empRes.employees.find((e) => e.sibs_id === '6524');
  assert.equal(john.data_availability_status, 'NO_DATA');
  assert.equal(john.handled_calls.all_answered.value, null);
  assert.ok(john.warnings.includes('SOURCE_CALL_ATTRIBUTION_UNAVAILABLE'));
  assert.ok(john.warnings.includes('HISTORICAL_INACTIVE_EMPLOYEE'));

  const paulyn = empRes.employees.find((e) => e.sibs_id === '4816');
  assert.equal(paulyn.data_availability_status, 'NO_DATA');
  assert.equal(paulyn.aht.call_duration.value, null);
  assert.ok(paulyn.warnings.includes('ROSTER_ONLY_NO_SOURCE_DATA'));
});
