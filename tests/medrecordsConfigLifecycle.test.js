import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PROVISIONAL_CONFIG,
  createMedRecordsConfigService,
  validateMedRecordsConfigPayload,
} from '../src/services/medrecords/kpis/medrecordsConfigService.js';
import { createMedRecordsKpiCalculationService } from '../src/services/medrecords/kpis/medrecordsKpiCalculationService.js';
import { createMedRecordsActivityCalculationService } from '../src/services/medrecords/kpis/medrecordsActivityCalculationService.js';
import { resolveMedRecordsPeriod } from '../src/services/medrecords/kpis/medrecordsKpiPeriodService.js';
import { computeProvisionalAhtMetrics } from '../src/services/medrecords/kpis/medrecordsCallMetrics.js';

const POLICY = {
  enabled: true,
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
};

const SCOPE_WFM = { accountId: 68, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'WFM-REGINE' };
const SCOPE_BOD = { accountId: 68, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'BOD-AIMEE' };

test('Config payload validator enforces allowlisted metrics, timezone invariants, and offline logoff safeguard', () => {
  const valid = validateMedRecordsConfigPayload({
    effective_from: '2026-01-01',
    source_timezone_status: 'UNVERIFIED',
    source_timezone: null,
    selected_aht_formula: 'medrecords.aht.call_duration',
  });
  assert.equal(valid.week_start, 'MONDAY');
  assert.match(valid.config_fingerprint, /^[a-f0-9]{64}$/);

  // Reject unverified timezone with non-null string
  assert.throws(() => validateMedRecordsConfigPayload({
    effective_from: '2026-01-01',
    source_timezone_status: 'UNVERIFIED',
    source_timezone: 'America/New_York',
  }));

  // Reject invalid metric key / eval injection
  assert.throws(() => validateMedRecordsConfigPayload({
    effective_from: '2026-01-01',
    selected_aht_formula: 'process.exit(1)',
  }));

  // Reject logoff included in productive hours
  assert.throws(() => validateMedRecordsConfigPayload({
    effective_from: '2026-01-01',
    activity_classifications: {
      logoff: { normalized_category: 'LOGOUT', aux_category: null, break_category: null, productivity: 'PRODUCTIVE' },
    },
  }));

  // Reject source mutation / call reassignment
  assert.throws(() => validateMedRecordsConfigPayload({
    effective_from: '2026-01-01',
    anomaly_policy: { auto_mutate_source_durations: true },
  }));
  assert.throws(() => validateMedRecordsConfigPayload({
    effective_from: '2026-01-01',
    historical_eligibility_policy: { reassign_historical_calls: true },
  }));
});

test('Config service enforces draft roles, approval roles, and separation of duties', async () => {
  const calls = [];
  const mockRepo = {
    async createDraftTransaction(_pool, _scope, payload, meta) {
      calls.push({ op: 'createDraft', meta });
      return { id: 1, config_version: 1, status: 'DRAFT', created_by: meta.actorId, ...payload };
    },
    async approveConfigTransaction(_pool, _scope, id, meta) {
      if (meta.approvedBy === 'WFM-REGINE') {
        const err = new Error('SEPARATION_OF_DUTIES_VIOLATION');
        err.status = 403;
        throw err;
      }
      return { id, config_version: 1, status: 'APPROVED', approved_by: meta.approvedBy, approval_evidence_ref: meta.approvalEvidenceRef };
    },
    async activateConfigTransaction(_pool, _scope, id, meta) {
      return { activated: { id, config_version: 1, status: 'ACTIVE', activated_by: meta.activatedBy }, supersededIds: [] };
    },
    async findEffectiveConfigsInRange() {
      return [];
    },
  };

  const svc = createMedRecordsConfigService({ pool: {}, policy: POLICY, configRepo: mockRepo });

  // Unauthorized role (Agent=0, TL=8) cannot create draft
  await assert.rejects(() => svc.createDraft({ scope: SCOPE_WFM, payload: { effective_from: '2026-01-01' }, actorRole: 0 }));
  await assert.rejects(() => svc.createDraft({ scope: SCOPE_WFM, payload: { effective_from: '2026-01-01' }, actorRole: 8 }));

  // WFM=9 can create draft
  const draft = await svc.createDraft({ scope: SCOPE_WFM, payload: { effective_from: '2026-01-01' }, actorRole: 9 });
  assert.equal(draft.status, 'DRAFT');

  // WFM=9 cannot approve or activate (only [7, 6])
  await assert.rejects(() => svc.approveConfig({ scope: SCOPE_WFM, id: 1, actorRole: 9, approvalEvidenceRef: 'WFM-SIGN-01' }));
  await assert.rejects(() => svc.activateConfig({ scope: SCOPE_WFM, id: 1, actorRole: 9 }));

  // Missing approvalEvidenceRef rejected
  await assert.rejects(() => svc.approveConfig({ scope: SCOPE_BOD, id: 1, actorRole: 6, approvalEvidenceRef: '' }));

  // Separation of duties: same actor cannot self-approve even with role 7
  await assert.rejects(() => svc.approveConfig({ scope: SCOPE_WFM, id: 1, actorRole: 7, approvalEvidenceRef: 'SELF-01' }));

  // BOD=6 can approve and activate
  const approved = await svc.approveConfig({ scope: SCOPE_BOD, id: 1, actorRole: 6, approvalEvidenceRef: 'BOD-2026-01' });
  assert.equal(approved.status, 'APPROVED');
  const activated = await svc.activateConfig({ scope: SCOPE_BOD, id: 1, actorRole: 6 });
  assert.equal(activated.activated.status, 'ACTIVE');
});

test('Provisional fallback, segmented historical reproducibility, and Phase 3B.1 polish fixes work', async () => {
  // 1. Provisional fallback (0 active configs)
  const emptyConfigSvc = createMedRecordsConfigService({
    pool: {},
    policy: POLICY,
    configRepo: { async findEffectiveConfigsInRange() { return []; } },
  });
  const period = resolveMedRecordsPeriod({ granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' });
  const fallback = await emptyConfigSvc.resolveConfigurationForPeriod({ scope: SCOPE_WFM, reportingPeriod: period });
  assert.equal(fallback.mode, 'DEFAULT_PROVISIONAL_FALLBACK');
  assert.equal(fallback.is_provisional_fallback, true);
  assert.equal(fallback.active_config.configuration_version, DEFAULT_PROVISIONAL_CONFIG.configuration_version);

  // 2. Segmented effective-dated mixed methodology detection
  const segmentedSvc = createMedRecordsConfigService({
    pool: {},
    policy: POLICY,
    configRepo: {
      async findEffectiveConfigsInRange() {
        return [
          { config_version: 1, status: 'SUPERSEDED', effective_from: '2026-01-01', effective_to: '2026-03-01', config_json: { selected_aht_formula: 'medrecords.aht.call_duration' } },
          { config_version: 2, status: 'ACTIVE', effective_from: '2026-03-01', effective_to: null, config_json: { selected_aht_formula: 'medrecords.aht.call_duration_inbound' } },
        ];
      },
    },
  });
  const seg = await segmentedSvc.resolveConfigurationForPeriod({ scope: SCOPE_WFM, reportingPeriod: period });
  assert.equal(seg.mode, 'SEGMENTED_EFFECTIVE_DATED');
  assert.equal(seg.mixed_methodology, true);
  assert.equal(seg.segments.length, 2);

  // 3. Direction-specific AHT diagnostics & roster-only top-level SOURCE_TIMEZONE_UNVERIFIED warning
  const aht = computeProvisionalAhtMetrics(
    {
      answered_calls: 10, sum_call_seconds_answered: 2000,
      inbound_answered_calls: 8, sum_call_seconds_inbound_answered: 1600,
      missing_duration_inbound_answered_calls: 1, zero_duration_inbound_answered_calls: 1,
      outbound_answered_calls: 2, sum_call_seconds_outbound_answered: 400,
      positive_duration_answered_calls: 9, sum_call_seconds_positive_answered: 2000,
    },
    { accountId: 68, reportingPeriod: period, hasSourceRows: true, sourceCoverage: {}, contextWarnings: [] },
  );
  assert.equal(aht.call_duration_inbound.diagnostics.missing_duration_count, 1);
  assert.equal(aht.call_duration_inbound.diagnostics.zero_duration_count, 1);

  const callSvc = createMedRecordsKpiCalculationService({
    pool: {},
    policy: POLICY,
    configService: emptyConfigSvc,
    kpiRepo: {
      async getCallMetricsAggregate() { return { total_calls: 0 }; },
      async getCoverageMetadata() { return { completed_batches: 0, unverified_timezone_batches: 0 }; },
      async getEmployeeCallMetricsBreakdown() { return []; },
    },
  });
  const acctCalls = await callSvc.calculateAccountCallKpis({ scope: SCOPE_WFM, period: { granularity: 'monthly', month: '2026-11' } });
  assert.equal(acctCalls.configuration.mode, 'DEFAULT_PROVISIONAL_FALLBACK');

  const empCalls = await callSvc.calculateEmployeeCallKpis({
    scope: SCOPE_WFM,
    period: { granularity: 'monthly', month: '2026-11' },
    rosterOnlyEmployees: [{ sibsId: '4816', kronosEmployeeId: 1453, agentName: 'PAULYN MAE PANGGO', status: 'Active' }],
  });
  assert.ok(empCalls.employees[0].warnings.includes('ROSTER_ONLY_NO_SOURCE_DATA'));
  assert.ok(empCalls.employees[0].warnings.includes('SOURCE_TIMEZONE_UNVERIFIED'));

  const actSvc = createMedRecordsActivityCalculationService({
    pool: {},
    policy: POLICY,
    configService: emptyConfigSvc,
    activityRepo: {
      async getActivityStateAggregate() { return { accepted_non_dup_rows: 0 }; },
      async getLiloMarkerEvents() { return []; },
      async getActivityCoverageMetadata() { return { completed_batches: 0, unverified_timezone_batches: 0 }; },
    },
  });
  const acctAct = await actSvc.calculateAccountActivityKpis({ scope: SCOPE_WFM, period: { granularity: 'monthly', month: '2026-11' } });
  assert.equal(acctAct.configuration.mode, 'DEFAULT_PROVISIONAL_FALLBACK');
});
