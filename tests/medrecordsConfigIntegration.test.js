import test from 'node:test';
import assert from 'node:assert/strict';
import 'dotenv/config';
import { createMedRecordsConfigRepository } from '../src/repositories/medrecords/medrecordsConfigRepository.js';
import { createMedRecordsConfigService } from '../src/services/medrecords/kpis/medrecordsConfigService.js';
import { resolveMedRecordsPeriod } from '../src/services/medrecords/kpis/medrecordsKpiPeriodService.js';

const ENABLED = process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED === 'true';

const SYNTH_POLICY = {
  enabled: true,
  accountId: 999998,
  sourceTenant: 'synthetic.phase3b3b.test',
};

const WFM_SCOPE = { accountId: 999998, sourceTenant: 'synthetic.phase3b3b.test', actorId: 'SYNTH-WFM' };
const BOD_SCOPE = { accountId: 999998, sourceTenant: 'synthetic.phase3b3b.test', actorId: 'SYNTH-BOD' };

let dbModule = null;

test.after(async () => {
  if (!dbModule) return;
  await Promise.allSettled([
    dbModule.pmsDb?.end?.(),
    dbModule.kronosDb?.end?.(),
    dbModule.hrisDb?.end?.(),
  ]);
});

test('Live pms_db Phase 3B.3B config lifecycle: draft, update, approve, activate, supersede, and cleanup', { skip: !ENABLED, timeout: 30000 }, async () => {
  dbModule = await import('../src/config/db.js');
  const { pmsDb } = dbModule;
  const configRepo = createMedRecordsConfigRepository({ databaseName: process.env.DB2_NAME || 'pms_db' });
  const svc = createMedRecordsConfigService({ pool: pmsDb, policy: SYNTH_POLICY, configRepo });

  try {
    // 1. Provisional fallback when empty
    const period = resolveMedRecordsPeriod({ granularity: 'custom', startDate: '2026-01-01', endDate: '2026-10-31' });
    const fb = await svc.resolveConfigurationForPeriod({ scope: WFM_SCOPE, reportingPeriod: period });
    assert.equal(fb.mode, 'DEFAULT_PROVISIONAL_FALLBACK');

    // 2. Create v1 draft -> update -> approve (BOD) -> activate
    const d1 = await svc.createDraft({
      scope: WFM_SCOPE,
      actorRole: 9,
      payload: { effective_from: '2026-01-01', change_reason: 'Initial draft' },
    });
    assert.equal(d1.config_version, 1);
    assert.equal(d1.status, 'DRAFT');

    const u1 = await svc.updateDraft({
      scope: WFM_SCOPE,
      id: d1.id,
      actorRole: 9,
      payload: { effective_from: '2026-01-01', week_start: 'SUNDAY', change_reason: 'Updated week start' },
    });
    assert.equal(u1.week_start, 'SUNDAY');

    // Self-approval rejected
    await assert.rejects(() => svc.approveConfig({ scope: WFM_SCOPE, id: d1.id, actorRole: 7, approvalEvidenceRef: 'SELF-01' }));

    const a1 = await svc.approveConfig({ scope: BOD_SCOPE, id: d1.id, actorRole: 6, approvalEvidenceRef: 'BOD-SYNTH-01' });
    assert.equal(a1.status, 'APPROVED');

    const act1 = await svc.activateConfig({ scope: BOD_SCOPE, id: d1.id, actorRole: 6 });
    assert.equal(act1.activated.status, 'ACTIVE');
    assert.equal(act1.activated.is_active, 1);

    // 3. Create v2 draft effective 2026-03-01 -> approve -> activate (supersedes v1)
    const d2 = await svc.createDraft({
      scope: WFM_SCOPE,
      actorRole: 9,
      payload: { effective_from: '2026-03-01', selected_aht_formula: 'medrecords.aht.call_duration_inbound' },
    });
    await svc.approveConfig({ scope: BOD_SCOPE, id: d2.id, actorRole: 6, approvalEvidenceRef: 'BOD-SYNTH-02' });
    const act2 = await svc.activateConfig({ scope: BOD_SCOPE, id: d2.id, actorRole: 6 });
    assert.equal(act2.activated.status, 'ACTIVE');
    assert.deepEqual(act2.supersededIds, [d1.id]);

    // 4. Verify audit trail recorded CREATE_DRAFT, UPDATE_DRAFT, APPROVE, ACTIVATE, SUPERSEDE
    const audits = await svc.listAudits({ scope: WFM_SCOPE });
    const actions = audits.map((a) => a.action);
    for (const expected of ['CREATE_DRAFT', 'UPDATE_DRAFT', 'APPROVE', 'ACTIVATE', 'SUPERSEDE']) {
      assert.ok(actions.includes(expected), `Missing audit action: ${expected}`);
    }

    // 5. Verify segmented resolution across Jan-Oct
    const seg = await svc.resolveConfigurationForPeriod({ scope: WFM_SCOPE, reportingPeriod: period });
    assert.equal(seg.mode, 'SEGMENTED_EFFECTIVE_DATED');
    assert.equal(seg.mixed_methodology, true);
  } finally {
    // Cleanup synthetic rows in reverse FK order so pms_db remains clean (0 rows)
    await pmsDb.query('DELETE FROM medrecords_reporting_config_audits WHERE account_id = ? AND source_tenant = ?', [999998, 'synthetic.phase3b3b.test']);
    await pmsDb.query('DELETE FROM medrecords_reporting_configs WHERE account_id = ? AND source_tenant = ?', [999998, 'synthetic.phase3b3b.test']);
  }
});
