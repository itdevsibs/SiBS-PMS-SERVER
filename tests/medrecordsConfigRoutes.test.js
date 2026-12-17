import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import 'dotenv/config';
import { validateMedRecordsPolicy } from '../src/services/imports/medrecords/medrecordsPolicy.js';
import { MedRecordsError } from '../src/services/imports/medrecords/medrecordsErrors.js';
import { createMedRecordsConfigRepository } from '../src/repositories/medrecords/medrecordsConfigRepository.js';
import { createMedRecordsConfigService } from '../src/services/medrecords/kpis/medrecordsConfigService.js';
import { createMedRecordsConfigRouter } from '../src/routes/medrecords/medrecordsConfigs.js';
import { createMedRecordsReportingRouter } from '../src/routes/medrecords/medrecordsReporting.js';
import { createMedRecordsRouter } from '../src/routes/medrecords/medrecordsImports.js';
import { pmsDb, kronosDb, PMS_DB_NAME } from '../src/config/db.js';

const secret = 'phase4c-config-http-test-secret';
process.env.JWT_ADMIN_SECRET = secret;
const bearer = (username = 'wfm-drafter', role = 'wfm', adminAccess = 9, accessibleInterfaces = ['MedRecords Account']) =>
  'Bearer ' + jwt.sign({ username, role, adminAccess, accessibleInterfaces }, secret);

test.after(async () => {
  await Promise.allSettled([pmsDb?.end?.(), kronosDb?.end?.()]);
});

function buildUnitConfigApp({ enabled = true } = {}) {
  const policy = validateMedRecordsPolicy({
    enabled,
    accountId: 68,
    sourceTenant: 'sibs-medrecords.callcenterstudio.com',
    privateStorageRoot: 'C:\\temp\\mr-unused',
  });
  const configs = [];
  const audits = [];
  const configService = {
    async listConfigs({ status }) {
      return status ? configs.filter((c) => c.status === status) : configs;
    },
    async resolveConfigurationForPeriod({ reportingPeriod }) {
      return { mode: 'DEFAULT_PROVISIONAL_FALLBACK', is_provisional_fallback: true, reportingPeriod };
    },
    async listAudits({ configId }) {
      return configId ? audits.filter((a) => a.config_id === configId) : audits;
    },
    async createDraft({ scope, payload, actorRole }) {
      if (![7, 9, 11, 5].includes(actorRole)) throw new MedRecordsError('CONFIG_ROLE_DENIED', 403);
      const row = { id: configs.length + 1, account_id: scope.accountId, status: 'DRAFT', created_by: scope.actorId, ...payload };
      configs.push(row);
      audits.push({ config_id: row.id, action: 'CREATE_DRAFT', actor_id: scope.actorId });
      return row;
    },
    async updateDraft({ scope, id, payload }) {
      const row = configs.find((c) => c.id === id);
      if (!row) throw new MedRecordsError('CONFIG_NOT_FOUND', 404);
      Object.assign(row, payload);
      audits.push({ config_id: id, action: 'UPDATE_DRAFT', actor_id: scope.actorId });
      return row;
    },
    async approveConfig({ scope, id, actorRole, approvalEvidenceRef }) {
      if (![7, 6].includes(actorRole)) throw new MedRecordsError('CONFIG_ROLE_DENIED', 403);
      const row = configs.find((c) => c.id === id);
      if (!row) throw new MedRecordsError('CONFIG_NOT_FOUND', 404);
      if (row.created_by === scope.actorId) throw new MedRecordsError('CONFIG_APPROVAL_SEPARATION_OF_DUTIES', 403);
      if (!approvalEvidenceRef) throw new MedRecordsError('CONFIG_VALIDATION_FAILED', 400);
      row.status = 'APPROVED';
      row.approval_status = 'APPROVED';
      audits.push({ config_id: id, action: 'APPROVE', actor_id: scope.actorId });
      return row;
    },
    async activateConfig({ scope, id, actorRole }) {
      if (![7, 6].includes(actorRole)) throw new MedRecordsError('CONFIG_ROLE_DENIED', 403);
      const row = configs.find((c) => c.id === id);
      if (!row) throw new MedRecordsError('CONFIG_NOT_FOUND', 404);
      if (row.status !== 'APPROVED') throw new MedRecordsError('CONFIG_STATE_INVALID', 409);
      row.status = 'ACTIVE';
      audits.push({ config_id: id, action: 'ACTIVATE', actor_id: scope.actorId });
      return row;
    },
  };

  const interfaceUsers = new Set(['wfm-drafter', 'bod-approver', 'om-viewer', 'super-admin']);
  const interfaceDb = {
    async execute(_sql, [employeeId]) {
      return [interfaceUsers.has(String(employeeId).trim()) ? [{ allowed: 1 }] : []];
    },
  };

  const configRouter = createMedRecordsConfigRouter({ policy, configService, interfaceDb });
  const app = express();
  app.use(express.json());
  app.use('/api/medrecords', configRouter);
  return app;
}

test('4C/4D HTTP: config RBAC, SoD, validation, lifecycle, and disabled guard', async () => {
  const app = buildUnitConfigApp({ enabled: true });

  // Unauthenticated -> 401
  const unauth = await request(app).get('/api/medrecords/accounts/68/reporting-configs');
  assert.equal(unauth.status, 401);

  // Disabled -> 503
  const disApp = buildUnitConfigApp({ enabled: false });
  const disRes = await request(disApp)
    .get('/api/medrecords/accounts/68/reporting-configs')
    .set('Authorization', bearer());
  assert.equal(disRes.status, 503);
  assert.equal(disRes.body.code, 'INGESTION_DISABLED');

  // Viewer role (10) cannot create draft -> 403
  const viewerDenied = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/drafts')
    .set('Authorization', bearer('om-viewer', 'viewer', 10))
    .send({});
  assert.equal(viewerDenied.status, 403);

  // WFM (9) creates draft -> 201
  const createRes = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/drafts')
    .set('Authorization', bearer('wfm-drafter', 'wfm', 9))
    .send({ effective_from: '2026-11-01', week_start: 'SUNDAY' });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.body.data.status, 'DRAFT');

  // WFM updates draft -> 200
  const updRes = await request(app)
    .put('/api/medrecords/accounts/68/reporting-configs/drafts/1')
    .set('Authorization', bearer('wfm-drafter', 'wfm', 9))
    .send({ week_start: 'MONDAY' });
  assert.equal(updRes.status, 200);
  assert.equal(updRes.body.data.week_start, 'MONDAY');

  // WFM cannot approve -> 403
  const wfmApprove = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/1/approve')
    .set('Authorization', bearer('wfm-drafter', 'wfm', 9))
    .send({ approval_evidence_ref: 'WFM-TICKET-1' });
  assert.equal(wfmApprove.status, 403);

  // Super Admin (7) who created a draft cannot approve own draft -> 403 SoD
  const saCreate = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/drafts')
    .set('Authorization', bearer('super-admin', 'superadmin', 7))
    .send({ effective_from: '2026-12-01' });
  assert.equal(saCreate.status, 201);
  const selfApprove = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/2/approve')
    .set('Authorization', bearer('super-admin', 'superadmin', 7))
    .send({ approval_evidence_ref: 'SELF-REF' });
  assert.equal(selfApprove.status, 403);
  assert.equal(selfApprove.body.code, 'CONFIG_APPROVAL_SEPARATION_OF_DUTIES');

  // BOD (6) approves & activates draft #1 -> 200
  const appRes = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/1/approve')
    .set('Authorization', bearer('bod-approver', 'bod', 6))
    .send({ approval_evidence_ref: 'BOD-SIGNOFF-2026-12' });
  assert.equal(appRes.status, 200);
  assert.equal(appRes.body.data.status, 'APPROVED');

  const actRes = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/1/activate')
    .set('Authorization', bearer('bod-approver', 'bod', 6))
    .send({ change_reason: 'Initial activation' });
  assert.equal(actRes.status, 200);
  assert.equal(actRes.body.data.status, 'ACTIVE');

  // List configs, effective preview, audits
  const listRes = await request(app)
    .get('/api/medrecords/accounts/68/reporting-configs?status=ACTIVE')
    .set('Authorization', bearer('om-viewer', 'om', 5));
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.data.length, 1);

  const effRes = await request(app)
    .get('/api/medrecords/accounts/68/reporting-configs/effective?granularity=monthly&month=2026-11')
    .set('Authorization', bearer('om-viewer', 'om', 5));
  assert.equal(effRes.status, 200);
  assert.equal(effRes.body.data.mode, 'DEFAULT_PROVISIONAL_FALLBACK');

  const audRes = await request(app)
    .get('/api/medrecords/accounts/68/reporting-configs/audits?configId=1')
    .set('Authorization', bearer('om-viewer', 'om', 5));
  assert.equal(audRes.status, 200);
  assert.equal(audRes.body.data.length, 4);

  // Invalid limit > 100 -> 400
  const badLimit = await request(app)
    .get('/api/medrecords/accounts/68/reporting-configs?limit=500')
    .set('Authorization', bearer('om-viewer', 'om', 5));
  assert.equal(badLimit.status, 400);
});

test(
  '4D Live HTTP Server + pms_db: end-to-end config lifecycle over real HTTP fetch + clean synthetic teardown',
  { skip: process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED !== 'true' },
  async () => {
    const SYN_ACC = 999995;
    const TENANT = 'sibs-medrecords.callcenterstudio.com';
    const policy = validateMedRecordsPolicy({
      enabled: true,
      accountId: SYN_ACC,
      sourceTenant: TENANT,
      privateStorageRoot: 'C:\\temp\\mr-unused',
    });
    const configService = createMedRecordsConfigService({
      pool: pmsDb,
      policy,
      configRepo: createMedRecordsConfigRepository({ databaseName: PMS_DB_NAME }),
    });
    const interfaceDb = { async execute() { return [[{ allowed: 1 }]]; } };
    const configRouter = createMedRecordsConfigRouter({ policy, configService, interfaceDb });
    const reportingRouter = createMedRecordsReportingRouter({
      policy,
      kpiCalculationService: { async calculateAccountCallKpis() { return {}; }, async calculateEmployeeCallKpis() { return {}; } },
      activityCalculationService: { async calculateAccountActivityKpis() { return {}; }, async calculateEmployeeActivityKpis() { return {}; } },
      interfaceDb,
    });
    const service = { async archive() { return {}; }, async listBatches() { return []; } };
    const app = express();
    app.use(express.json());
    app.use('/api/medrecords', createMedRecordsRouter({ policy, service, reportingRouter, configRouter, interfaceDb }));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/api/medrecords`;

    try {
      const wfmTok = bearer('wfm-4d', 'wfm', 9);
      const bodTok = bearer('bod-4d', 'bod', 6);

      // 1. Live HTTP GET /status
      const st = await fetch(`${baseUrl}/status`, { headers: { Authorization: wfmTok } }).then((r) => r.json());
      assert.equal(st.success, true);
      assert.equal(st.data.reportReady, true);
      assert.equal(st.data.registeredMetricsCount, 44);

      // 2. Live HTTP POST draft
      const created = await fetch(`${baseUrl}/accounts/${SYN_ACC}/reporting-configs/drafts`, {
        method: 'POST',
        headers: { Authorization: wfmTok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ effective_from: '2026-10-01', week_start: 'SUNDAY', change_reason: '4D live HTTP test' }),
      });
      assert.equal(created.status, 201);
      const createdJson = await created.json();
      const cfgId = createdJson.data.id;
      assert.equal(createdJson.data.status, 'DRAFT');

      // 3. Live HTTP POST approve as BOD
      const approved = await fetch(`${baseUrl}/accounts/${SYN_ACC}/reporting-configs/${cfgId}/approve`, {
        method: 'POST',
        headers: { Authorization: bodTok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ approval_evidence_ref: 'LIVE-4D-EVIDENCE' }),
      });
      assert.equal(approved.status, 200);
      assert.equal((await approved.json()).data.status, 'APPROVED');

      // 4. Live HTTP POST activate as BOD
      const activated = await fetch(`${baseUrl}/accounts/${SYN_ACC}/reporting-configs/${cfgId}/activate`, {
        method: 'POST',
        headers: { Authorization: bodTok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ change_reason: '4D live activation' }),
      });
      assert.equal(activated.status, 200);
      assert.equal((await activated.json()).data.activated.status, 'ACTIVE');

      // 5. Live HTTP GET /effective
      const eff = await fetch(`${baseUrl}/accounts/${SYN_ACC}/reporting-configs/effective?granularity=monthly&month=2026-10`, {
        headers: { Authorization: wfmTok },
      }).then((r) => r.json());
      assert.equal(eff.data.mode, 'SINGLE_ACTIVE_CONFIG');
      assert.equal(eff.data.active_config.week_start, 'SUNDAY');

      // 6. Live HTTP GET /audits
      const aud = await fetch(`${baseUrl}/accounts/${SYN_ACC}/reporting-configs/audits?configId=${cfgId}`, {
        headers: { Authorization: wfmTok },
      }).then((r) => r.json());
      assert.equal(aud.data.length, 3);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await pmsDb.query('DELETE FROM medrecords_reporting_config_audits WHERE account_id = ?', [SYN_ACC]);
      await pmsDb.query('DELETE FROM medrecords_reporting_configs WHERE account_id = ?', [SYN_ACC]);
      const [[cfgCnt]] = await pmsDb.query('SELECT COUNT(*) AS cnt FROM medrecords_reporting_configs');
      const [[audCnt]] = await pmsDb.query('SELECT COUNT(*) AS cnt FROM medrecords_reporting_config_audits');
      assert.equal(cfgCnt.cnt, 0);
      assert.equal(audCnt.cnt, 0);
    }
  },
);
