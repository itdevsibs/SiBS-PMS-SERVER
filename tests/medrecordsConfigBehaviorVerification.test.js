import test from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { createMedRecordsConfigRepository } from '../src/repositories/medrecords/medrecordsConfigRepository.js';
import {
  computeConfigFingerprint,
  createMedRecordsConfigService,
  resolveEffectiveSegments,
  validateMedRecordsConfigPayload,
} from '../src/services/medrecords/kpis/medrecordsConfigService.js';
import { createMedRecordsKpiRepository } from '../src/repositories/medrecords/medrecordsKpiRepository.js';
import { createMedRecordsActivityRepository } from '../src/repositories/medrecords/medrecordsActivityRepository.js';
import { createMedRecordsKpiCalculationService } from '../src/services/medrecords/kpis/medrecordsKpiCalculationService.js';
import { createMedRecordsActivityCalculationService } from '../src/services/medrecords/kpis/medrecordsActivityCalculationService.js';
import { resolveMedRecordsPeriod } from '../src/services/medrecords/kpis/medrecordsKpiPeriodService.js';
import { reconstructLiloSessions } from '../src/services/medrecords/kpis/medrecordsActivityMetrics.js';

const ENABLED = process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED === 'true';

const SYNTH_POLICY = {
  enabled: true,
  accountId: 999998,
  sourceTenant: 'synthetic.phase3b3b.verify',
};
const DEV68_POLICY = {
  enabled: true,
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
};
const WFM_SCOPE = { accountId: 999998, sourceTenant: 'synthetic.phase3b3b.verify', actorId: 'SYNTH-WFM' };
const WFM2_SCOPE = { accountId: 999998, sourceTenant: 'synthetic.phase3b3b.verify', actorId: 'SYNTH-WFM2' };
const BOD_SCOPE = { accountId: 999998, sourceTenant: 'synthetic.phase3b3b.verify', actorId: 'SYNTH-BOD' };
const DEV68_SCOPE = { accountId: 68, sourceTenant: 'sibs-medrecords.callcenterstudio.com', actorId: 'PHASE3B3C-VERIFY' };

let dbModule = null;

test.after(async () => {
  if (!dbModule) return;
  await Promise.allSettled([
    dbModule.pmsDb?.end?.(),
    dbModule.kronosDb?.end?.(),
    dbModule.hrisDb?.end?.(),
  ]);
});

test('1. Verified timezone (UTC-05:00 & America/New_York DST) and cross-midnight LILO boundary allocation', () => {
  // Fixed UTC-05:00 vs America/New_York DST spring-forward (2026-03-08)
  const fixedBounds = resolveMedRecordsPeriod({
    granularity: 'daily',
    date: '2026-03-08',
    verifiedTimezone: 'UTC-05:00',
    sourceTimezone: 'UTC',
  });
  assert.equal(fixedBounds.start_inclusive, '2026-03-08 05:00:00');
  assert.equal(fixedBounds.end_exclusive, '2026-03-09 05:00:00');
  assert.equal(fixedBounds.date_basis, 'VERIFIED_REPORTING_TIMEZONE');

  const dstBounds = resolveMedRecordsPeriod({
    granularity: 'daily',
    date: '2026-03-08',
    verifiedTimezone: 'America/New_York',
    sourceTimezone: 'UTC',
  });
  assert.equal(dstBounds.start_inclusive, '2026-03-08 05:00:00'); // EST
  assert.equal(dstBounds.end_exclusive, '2026-03-09 04:00:00');   // EDT (23-hour day)

  // Cross-midnight LILO session split across 2026-01-05 and 2026-01-06 without fabricating missing logouts
  const events = [
    { id: 1, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-05 22:00:00', status_raw: 'login', duration_seconds: 0 },
    { id: 2, sibs_id: '5643', agent_name_raw: 'Marjorie Lobo', activity_at: '2026-01-06 02:00:00', status_raw: 'logoff', duration_seconds: 100 },
  ];
  const day1 = reconstructLiloSessions(events, { startInclusive: '2026-01-05 00:00:00', endExclusive: '2026-01-06 00:00:00' });
  const day2 = reconstructLiloSessions(events, { startInclusive: '2026-01-06 00:00:00', endExclusive: '2026-01-07 00:00:00' });
  assert.equal(day1.summary.reconstructed_session_seconds, 7200); // 2h on Jan 5
  assert.equal(day2.summary.reconstructed_session_seconds, 7200); // 2h on Jan 6
  assert.equal(day1.summary.reconstructed_session_seconds + day2.summary.reconstructed_session_seconds, 14400);
});

test('2. Effective-dated interval resolution detects overlaps, fills gaps, and preserves superseded history', () => {
  const rows = [
    { id: 1, config_version: 1, status: 'SUPERSEDED', is_active: 0, effective_from: '2026-02-01', effective_to: '2026-04-01', config_json: { selected_aht_formula: 'medrecords.aht.call_duration' } },
    { id: 2, config_version: 2, status: 'ACTIVE', is_active: 1, effective_from: '2026-03-01', effective_to: null, config_json: { selected_aht_formula: 'medrecords.aht.call_duration_inbound' } },
  ];
  const segs = resolveEffectiveSegments({ rows, startDate: '2026-01-01', endDateExclusive: '2026-05-01' });
  assert.equal(segs.length, 3);
  assert.equal(segs[0].is_provisional_fallback, true); // Jan gap
  assert.equal(segs[1].config.configuration_version, 1); // Feb superseded v1
  assert.equal(segs[2].config.configuration_version, 2); // Mar-Apr active v2

  // Overlapping ACTIVE configs throw 409
  const badRows = [
    { id: 1, config_version: 1, status: 'ACTIVE', is_active: 1, effective_from: '2026-01-01', effective_to: null, config_json: {} },
    { id: 2, config_version: 2, status: 'ACTIVE', is_active: 1, effective_from: '2026-02-01', effective_to: null, config_json: {} },
  ];
  assert.throws(() => resolveEffectiveSegments({ rows: badRows, startDate: '2026-01-01', endDateExclusive: '2026-03-01' }));
});

test('3. Live pms_db config-driven calculation behavior on real account 68 read-only data (using in-memory config resolver)', { skip: !ENABLED, timeout: 30000 }, async () => {
  dbModule = await import('../src/config/db.js');
  const { pmsDb } = dbModule;
  const kpiRepo = createMedRecordsKpiRepository({ databaseName: process.env.DB2_NAME || 'pms_db' });
  const actRepo = createMedRecordsActivityRepository({ databaseName: process.env.DB2_NAME || 'pms_db' });

  const makeMockCfgSvc = (cfgOverrides) => ({
    async resolveConfigurationForPeriod() {
      return {
        mode: 'SINGLE_ACTIVE_CONFIG',
        is_provisional_fallback: false,
        mixed_methodology: false,
        active_config: {
          configuration_version: 99,
          status: 'ACTIVE',
          approval_status: 'APPROVED',
          effective_from: '2026-01-01',
          effective_to: null,
          source_timezone: null,
          source_timezone_status: 'UNVERIFIED',
          reporting_timezone: null,
          week_start: 'MONDAY',
          selected_call_volume_metric: 'medrecords.call_volume.total',
          selected_handled_calls_metric: 'medrecords.handled_calls.all_answered',
          include_zero_duration_answered_calls: true,
          selected_abandoned_calls_metric: 'medrecords.abandoned_calls.all_flagged',
          selected_aht_formula: 'medrecords.aht.call_duration',
          ...cfgOverrides,
        },
        segments: [],
      };
    },
  });

  // Config A: defaults (Total 19,055 / All Answered 11,527 / All Abandoned 1,788 / Formula A 250.25)
  const svcA = createMedRecordsKpiCalculationService({ pool: pmsDb, policy: DEV68_POLICY, kpiRepo, configService: makeMockCfgSvc({}) });
  const resA = await svcA.calculateAccountCallKpis({ scope: DEV68_SCOPE, period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' } });
  assert.equal(resA.primary_metrics.call_volume.value, 19055);
  assert.equal(resA.primary_metrics.handled_calls.value, 11527);
  assert.equal(resA.primary_metrics.abandoned_calls.value, 1788);
  assert.equal(resA.primary_metrics.aht.value, 250.25);

  // Config B: Inbound Queued (12,501) / Inbound Answered (10,713) / Excl. VM Abandoned (903) / Positive-only AHT (250.65)
  const svcB = createMedRecordsKpiCalculationService({
    pool: pmsDb,
    policy: DEV68_POLICY,
    kpiRepo,
    configService: makeMockCfgSvc({
      selected_call_volume_metric: 'medrecords.call_volume.inbound_queued',
      selected_handled_calls_metric: 'medrecords.handled_calls.inbound_answered',
      selected_abandoned_calls_metric: 'medrecords.abandoned_calls.queued_without_voicemail',
      include_zero_duration_answered_calls: false,
      week_start: 'SUNDAY',
    }),
  });
  const resB = await svcB.calculateAccountCallKpis({ scope: DEV68_SCOPE, period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' } });
  assert.equal(resB.primary_metrics.call_volume.value, 12501);
  assert.equal(resB.primary_metrics.handled_calls.value, 10713);
  assert.equal(resB.primary_metrics.abandoned_calls.value, 903);
  assert.equal(resB.primary_metrics.aht.value, 250.65);
  assert.ok(resB.primary_metrics.aht.warnings.includes('ZERO_DURATION_EXCLUDED_BY_CONFIG'));

  // Activity classification change: mark 'talking' PRODUCTIVE and 'meeting' AUX
  const actSvc = createMedRecordsActivityCalculationService({
    pool: pmsDb,
    policy: DEV68_POLICY,
    activityRepo: actRepo,
    configService: makeMockCfgSvc({
      activity_classifications: {
        talking: { normalized_category: 'TALKING', aux_category: null, break_category: null, productivity: 'PRODUCTIVE' },
        meeting: { normalized_category: 'MEETING', aux_category: 'NON_BREAK_AUX', break_category: null, productivity: 'NON_PRODUCTIVE' },
        logoff: { normalized_category: 'LOGOUT', aux_category: null, break_category: null, productivity: 'OFFLINE_EXCLUDED' },
      },
    }),
  });
  const actRes = await actSvc.calculateAccountActivityKpis({ scope: DEV68_SCOPE, period: { granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' } });
  assert.equal(actRes.configured_classifications.configured_productive_seconds, 2893319);
  assert.equal(actRes.configured_classifications.configured_aux_seconds, 1522);
  assert.equal(actRes.configured_classifications.logoff_always_excluded, true);
});

test('4. Live pms_db governance hardening: v3 resolution, material editor block, fingerprint check, and first-time concurrent activation', { skip: !ENABLED, timeout: 30000 }, async () => {
  dbModule = await import('../src/config/db.js');
  const { pmsDb } = dbModule;
  const configRepo = createMedRecordsConfigRepository({ databaseName: process.env.DB2_NAME || 'pms_db' });
  const cfgSvc = createMedRecordsConfigService({ pool: pmsDb, policy: SYNTH_POLICY, configRepo });

  try {
    // A. First-time concurrent activation when ZERO ACTIVE rows exist
    const c1 = await cfgSvc.createDraft({ scope: WFM_SCOPE, actorRole: 9, payload: { effective_from: '2026-02-01', effective_to: '2026-04-01' } });
    const c2 = await cfgSvc.createDraft({ scope: WFM_SCOPE, actorRole: 9, payload: { effective_from: '2026-02-01', effective_to: '2026-04-01', week_start: 'SUNDAY' } });
    await cfgSvc.approveConfig({ scope: BOD_SCOPE, id: c1.id, actorRole: 6, approvalEvidenceRef: 'BOD-1' });
    await cfgSvc.approveConfig({ scope: BOD_SCOPE, id: c2.id, actorRole: 6, approvalEvidenceRef: 'BOD-2' });

    await Promise.all([
      cfgSvc.activateConfig({ scope: BOD_SCOPE, id: c1.id, actorRole: 6 }),
      cfgSvc.activateConfig({ scope: BOD_SCOPE, id: c2.id, actorRole: 6 }),
    ]);
    const activeAfterFirst = await cfgSvc.listConfigs({ scope: WFM_SCOPE, status: 'ACTIVE' });
    assert.equal(activeAfterFirst.length, 1);

    // B. v3 supersedes active -> resolveConfigurationForPeriod MUST return v3 (original failing case!)
    const c3 = await cfgSvc.createDraft({
      scope: WFM_SCOPE,
      actorRole: 9,
      payload: { effective_from: '2026-02-01', effective_to: '2026-04-01', selected_aht_formula: 'medrecords.aht.call_duration_inbound' },
    });
    // Material editor (SYNTH-WFM2) edits c3 -> cannot approve c3!
    await cfgSvc.updateDraft({
      scope: WFM2_SCOPE,
      id: c3.id,
      actorRole: 9,
      payload: { effective_from: '2026-02-01', effective_to: '2026-04-01', selected_aht_formula: 'medrecords.aht.call_duration_inbound', week_start: 'SUNDAY' },
    });
    await assert.rejects(() => cfgSvc.approveConfig({ scope: WFM2_SCOPE, id: c3.id, actorRole: 7, approvalEvidenceRef: 'SELF-EDIT' }));

    await cfgSvc.approveConfig({ scope: BOD_SCOPE, id: c3.id, actorRole: 6, approvalEvidenceRef: 'BOD-3' });
    await cfgSvc.activateConfig({ scope: BOD_SCOPE, id: c3.id, actorRole: 6 });

    const febPeriod = resolveMedRecordsPeriod({ granularity: 'monthly', month: '2026-02' });
    const febResolved = await cfgSvc.resolveConfigurationForPeriod({ scope: WFM_SCOPE, reportingPeriod: febPeriod });
    assert.equal(febResolved.mode, 'SINGLE_ACTIVE_CONFIG');
    assert.equal(febResolved.active_config.configuration_version, 3); // Previously failed returning 1!

    // C. Fingerprint tampering rejection before activation
    const c4 = await cfgSvc.createDraft({ scope: WFM_SCOPE, actorRole: 9, payload: { effective_from: '2026-04-01' } });
    await cfgSvc.approveConfig({ scope: BOD_SCOPE, id: c4.id, actorRole: 6, approvalEvidenceRef: 'BOD-4' });
    await pmsDb.query(`UPDATE medrecords_reporting_configs SET week_start = 'SUNDAY' WHERE id = ?`, [c4.id]);
    await assert.rejects(
      () => cfgSvc.activateConfig({ scope: BOD_SCOPE, id: c4.id, actorRole: 6 }),
      (err) => err.code === 'CONFIG_FINGERPRINT_MISMATCH' && err.status === 409,
    );
  } finally {
    await pmsDb.query('DELETE FROM medrecords_reporting_config_audits WHERE account_id = ? AND source_tenant = ?', [999998, 'synthetic.phase3b3b.verify']);
    await pmsDb.query('DELETE FROM medrecords_reporting_configs WHERE account_id = ? AND source_tenant = ?', [999998, 'synthetic.phase3b3b.verify']);
  }
});
