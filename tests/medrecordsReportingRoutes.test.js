import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import 'dotenv/config';
import { createMedRecordsMysqlDouble } from './helpers/medrecordsMysqlDouble.js';
import { createMedRecordsRawIngestionService } from '../src/services/imports/medrecords/medrecordsRawIngestionService.js';
import { validateMedRecordsPolicy } from '../src/services/imports/medrecords/medrecordsPolicy.js';
import { createMedRecordsImportBatchRepository } from '../src/repositories/medrecords/medrecordsImportBatchRepository.js';
import { createMedRecordsRawImportRowRepository } from '../src/repositories/medrecords/medrecordsRawImportRowRepository.js';
import { createMedRecordsEmployeeLedgerRepository } from '../src/repositories/medrecords/medrecordsEmployeeLedgerRepository.js';
import { createMedRecordsPrivateFileStore } from '../src/services/imports/medrecords/medrecordsPrivateFileStore.js';
import { createMedRecordsRouter } from '../src/routes/medrecords/medrecordsImports.js';
import { createMedRecordsReportingRouter } from '../src/routes/medrecords/medrecordsReporting.js';
import { createMedRecordsKpiRepository } from '../src/repositories/medrecords/medrecordsKpiRepository.js';
import { createMedRecordsActivityRepository } from '../src/repositories/medrecords/medrecordsActivityRepository.js';
import { createMedRecordsConfigRepository } from '../src/repositories/medrecords/medrecordsConfigRepository.js';
import { createMedRecordsConfigService } from '../src/services/medrecords/kpis/medrecordsConfigService.js';
import { createMedRecordsKpiCalculationService } from '../src/services/medrecords/kpis/medrecordsKpiCalculationService.js';
import { createMedRecordsActivityCalculationService } from '../src/services/medrecords/kpis/medrecordsActivityCalculationService.js';
import { pmsDb, kronosDb, PMS_DB_NAME } from '../src/config/db.js';

const secret = 'phase4b-reporting-http-test-secret';
process.env.JWT_ADMIN_SECRET = secret;
const bearer = (username = 'om-viewer', role = 'om', adminAccess = 5, accessibleInterfaces = ['MedRecords Account']) =>
  'Bearer ' + jwt.sign({ username, role, adminAccess, accessibleInterfaces }, secret);

test.after(async () => {
  await Promise.allSettled([pmsDb?.end?.(), kronosDb?.end?.()]);
});

function buildUnitApp({ enabled = true, throwInternal = false } = {}) {
  const db = createMedRecordsMysqlDouble();
  const policy = validateMedRecordsPolicy({
    enabled,
    accountId: 68,
    sourceTenant: 'sibs-medrecords.callcenterstudio.com',
    privateStorageRoot: 'C:\\temp\\mr-unused',
  });
  const repositories = {
    batches: createMedRecordsImportBatchRepository({ databaseName: 'isolated_test' }),
    rawRows: createMedRecordsRawImportRowRepository({ databaseName: 'isolated_test' }),
    ledger: createMedRecordsEmployeeLedgerRepository({ databaseName: 'isolated_test' }),
  };
  const service = createMedRecordsRawIngestionService({
    pool: db,
    policy,
    repositories,
    fileStore: createMedRecordsPrivateFileStore({ root: 'C:\\temp\\mr-unused', publicRoots: [] }),
  });

  const kpiCalculationService = {
    async calculateAccountCallKpis({ scope, period, includeDailyBreakdown, includeDiagnosticAht }) {
      if (throwInternal) throw new Error('ER_ACCESS_DENIED_ERROR: secret_db_password');
      return {
        account_id: scope.accountId,
        source_tenant: scope.sourceTenant,
        reporting_period: period,
        includeDailyBreakdown,
        includeDiagnosticAht,
        call_volume: { total: { metric_key: 'medrecords.call_volume.total', value: 42 } },
      };
    },
    async calculateEmployeeCallKpis({ scope, period, rosterOnlyEmployees }) {
      return { account_id: scope.accountId, reporting_period: period, rosterOnlyCount: rosterOnlyEmployees.length, employees: [] };
    },
  };

  const activityCalculationService = {
    async calculateAccountActivityKpis({ scope, period, includeDailyBreakdown, includeLiloSessions }) {
      return {
        account_id: scope.accountId,
        source_tenant: scope.sourceTenant,
        reporting_period: period,
        includeDailyBreakdown,
        includeLiloSessions,
        lilo: { active_state_seconds: { metric_key: 'medrecords.lilo.active_state_seconds', value: 3600 } },
      };
    },
    async calculateEmployeeActivityKpis({ scope, period, rosterOnlyEmployees, includeSessions }) {
      return { account_id: scope.accountId, reporting_period: period, includeSessions, rosterOnlyCount: rosterOnlyEmployees.length, employees: [] };
    },
  };

  const interfaceUsers = new Set(['om-viewer', 'wfm-user', 'bod-user']);
  const interfaceDb = {
    async execute(_sql, [employeeId]) {
      return [interfaceUsers.has(String(employeeId).trim()) ? [{ allowed: 1 }] : []];
    },
  };

  const reportingRouter = createMedRecordsReportingRouter({
    policy,
    kpiCalculationService,
    activityCalculationService,
    getRosterOnlyEmployees: async () => [{ sibsId: '4816', agentName: 'ROSTER ONLY', status: 'Active' }],
    interfaceDb,
  });

  const app = express();
  app.use('/api/medrecords', createMedRecordsRouter({ policy, service, reportingRouter, interfaceDb }));
  return app;
}

test('4B HTTP: status, metric definitions, RBAC, scope, validation, and sanitized errors', async () => {
  const app = buildUnitApp({ enabled: true });

  // Unauthenticated -> 401
  const unauth = await request(app).get('/api/medrecords/metrics/definitions');
  assert.equal(unauth.status, 401);

  // Status reflects reportReady=true and 44 metrics
  const statusRes = await request(app).get('/api/medrecords/status').set('Authorization', bearer());
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.data.reportReady, true);
  assert.equal(statusRes.body.data.registeredMetricsCount, 44);

  // Metric definitions returns 44 keys
  const defsRes = await request(app).get('/api/medrecords/metrics/definitions').set('Authorization', bearer());
  assert.equal(defsRes.status, 200);
  assert.equal(defsRes.body.data.count, 44);

  // Employee role (1) denied -> 403
  const empDenied = await request(app)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=monthly&month=2026-10')
    .set('Authorization', bearer('om-viewer', 'employee', 1));
  assert.equal(empDenied.status, 403);

  // Missing user_accessible_interfaces grant -> 403
  const noGrant = await request(app)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=monthly&month=2026-10')
    .set('Authorization', bearer('ungranted-user', 'wfm', 9));
  assert.equal(noGrant.status, 403);

  // Wrong accountId -> 403
  const wrongAcc = await request(app)
    .get('/api/medrecords/accounts/64/reports/calls?granularity=monthly&month=2026-10')
    .set('Authorization', bearer());
  assert.equal(wrongAcc.status, 403);

  // Wrong tenant query param -> 403
  const wrongTenant = await request(app)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=monthly&month=2026-10&tenant=other.example.com')
    .set('Authorization', bearer());
  assert.equal(wrongTenant.status, 403);

  // Invalid custom range > 366 days -> 400 INVALID_COVERAGE
  const tooLong = await request(app)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=custom&startDate=2025-01-01&endDate=2026-12-31')
    .set('Authorization', bearer());
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, 'INVALID_COVERAGE');

  // Valid calls, employee calls, activity, employee activity
  const callsRes = await request(app)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=monthly&month=2026-10&includeDailyBreakdown=true&includeDiagnosticAht=true')
    .set('Authorization', bearer('bod-user', 'bod', 6));
  assert.equal(callsRes.status, 200);
  assert.equal(callsRes.body.data.call_volume.total.value, 42);
  assert.equal(callsRes.body.data.includeDailyBreakdown, true);
  assert.equal(callsRes.body.data.includeDiagnosticAht, true);

  const empCallsRes = await request(app)
    .get('/api/medrecords/accounts/68/reports/calls/employees?granularity=monthly&month=2026-10')
    .set('Authorization', bearer());
  assert.equal(empCallsRes.status, 200);
  assert.equal(empCallsRes.body.data.rosterOnlyCount, 1);

  const actRes = await request(app)
    .get('/api/medrecords/accounts/68/reports/activity?granularity=daily&date=2026-10-15&includeDailyBreakdown=true&includeLiloSessions=true')
    .set('Authorization', bearer());
  assert.equal(actRes.status, 200);
  assert.equal(actRes.body.data.lilo.active_state_seconds.value, 3600);

  const empActRes = await request(app)
    .get('/api/medrecords/accounts/68/reports/activity/employees?granularity=daily&date=2026-10-15&includeSessions=true')
    .set('Authorization', bearer());
  assert.equal(empActRes.status, 200);
  assert.equal(empActRes.body.data.includeSessions, true);
  assert.equal(empActRes.body.data.rosterOnlyCount, 1);

  // Configuration management endpoints are NOT exposed in Phase 4B
  const cfgNotMounted = await request(app)
    .post('/api/medrecords/accounts/68/reporting-configs/drafts')
    .set('Authorization', bearer('wfm-user', 'wfm', 9))
    .send({});
  assert.equal(cfgNotMounted.status, 404);

  // Internal DB error is sanitized (zero secret leakage)
  const errApp = buildUnitApp({ enabled: true, throwInternal: true });
  const errRes = await request(errApp)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=monthly&month=2026-10')
    .set('Authorization', bearer());
  assert.equal(errRes.status, 503);
  assert.equal(errRes.body.code, 'MEDRECORDS_UNAVAILABLE');
  assert.ok(!JSON.stringify(errRes.body).includes('secret_db_password'));

  // Disabled policy -> 503 INGESTION_DISABLED
  const disabledApp = buildUnitApp({ enabled: false });
  const disRes = await request(disabledApp)
    .get('/api/medrecords/accounts/68/reports/calls?granularity=monthly&month=2026-10')
    .set('Authorization', bearer());
  assert.equal(disRes.status, 503);
  assert.equal(disRes.body.code, 'INGESTION_DISABLED');
});

test(
  '4B Live pms_db HTTP: reporting endpoints return verified Jan-Oct 2026 Call & Activity KPIs',
  { skip: process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED !== 'true' },
  async () => {
    const policy = validateMedRecordsPolicy({
      enabled: true,
      accountId: 68,
      sourceTenant: 'sibs-medrecords.callcenterstudio.com',
      privateStorageRoot: 'C:\\temp\\mr-unused',
    });
    const configService = createMedRecordsConfigService({
      pool: pmsDb,
      policy,
      configRepo: createMedRecordsConfigRepository({ databaseName: PMS_DB_NAME }),
    });
    const kpiCalculationService = createMedRecordsKpiCalculationService({
      pool: pmsDb,
      policy,
      kpiRepo: createMedRecordsKpiRepository({ databaseName: PMS_DB_NAME }),
      configService,
    });
    const activityCalculationService = createMedRecordsActivityCalculationService({
      pool: pmsDb,
      policy,
      activityRepo: createMedRecordsActivityRepository({ databaseName: PMS_DB_NAME }),
      configService,
    });

    const reportingRouter = createMedRecordsReportingRouter({
      policy,
      kpiCalculationService,
      activityCalculationService,
      interfaceDb: { async execute() { return [[{ allowed: 1 }]]; } },
    });

    const app = express();
    app.use('/api/medrecords', reportingRouter);

    const callRes = await request(app)
      .get('/api/medrecords/accounts/68/reports/calls?granularity=custom&startDate=2026-01-01&endDate=2026-10-31&includeDailyBreakdown=true')
      .set('Authorization', bearer('om-viewer', 'om', 5));
    assert.equal(callRes.status, 200);
    assert.equal(callRes.body.data.call_volume.total.value, 19055);
    assert.equal(callRes.body.data.configuration.is_provisional_fallback, true);
    assert.equal(callRes.body.data.daily_breakdown.length, 300);

    const actRes = await request(app)
      .get('/api/medrecords/accounts/68/reports/activity?granularity=custom&startDate=2026-01-01&endDate=2026-10-31&includeDailyBreakdown=true')
      .set('Authorization', bearer('om-viewer', 'om', 5));
    assert.equal(actRes.status, 200);
    assert.equal(actRes.body.data.lilo.active_state_seconds.value, 17403753);
    assert.equal(actRes.body.data.daily_breakdown.length, 303);

    const empCallRes = await request(app)
      .get('/api/medrecords/accounts/68/reports/calls/employees?granularity=custom&startDate=2026-01-01&endDate=2026-10-31')
      .set('Authorization', bearer('om-viewer', 'om', 5));
    assert.equal(empCallRes.status, 200);
    assert.equal(empCallRes.body.data.employees.length, 6);

    const empActRes = await request(app)
      .get('/api/medrecords/accounts/68/reports/activity/employees?granularity=custom&startDate=2026-01-01&endDate=2026-10-31')
      .set('Authorization', bearer('om-viewer', 'om', 5));
    assert.equal(empActRes.status, 200);
    assert.equal(empActRes.body.data.employees.length, 6);
  },
);
