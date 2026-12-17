import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMedRecordsMysqlDouble } from './helpers/medrecordsMysqlDouble.js';
import { createMedRecordsRawIngestionService } from '../src/services/imports/medrecords/medrecordsRawIngestionService.js';
import {
  validateMedRecordsPolicy,
  loadMedRecordsConfig,
  resolveMedRecordsStorageRoot,
} from '../src/services/imports/medrecords/medrecordsPolicy.js';
import { createMedRecordsImportBatchRepository } from '../src/repositories/medrecords/medrecordsImportBatchRepository.js';
import { createMedRecordsRawImportRowRepository } from '../src/repositories/medrecords/medrecordsRawImportRowRepository.js';
import { createMedRecordsEmployeeLedgerRepository } from '../src/repositories/medrecords/medrecordsEmployeeLedgerRepository.js';
import { createMedRecordsPrivateFileStore } from '../src/services/imports/medrecords/medrecordsPrivateFileStore.js';
import { createMedRecordsRouter } from '../src/routes/medrecords/medrecordsImports.js';

const secret = 'phase1-synthetic-http-test-secret';
process.env.JWT_ADMIN_SECRET = secret;
const bearer = (username = 'importer', role = 'wfm', adminAccess = 9, accessibleInterfaces = ['MedRecords Account']) =>
  'Bearer ' + jwt.sign({ username, role, adminAccess, accessibleInterfaces }, secret);

const bytes = Buffer.from('Agent;Agent_Custom_Id;Status;Date;Duration;Interval;Location;Active_Call_Key\nSynthetic;;login;2026-01-01 00:00:00;0;00;;');

async function setup(t, { enabled = true, interfaceUsers = new Set(['importer', 'om-viewer']) } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mr-http-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const db = createMedRecordsMysqlDouble();
  const policy = validateMedRecordsPolicy({
    enabled,
    accountId: 999,
    sourceTenant: 'unit.example.test',
    privateStorageRoot: root,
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
    fileStore: createMedRecordsPrivateFileStore({ root, publicRoots: [] }),
  });
  const interfaceDb = {
    async execute(_sql, [employeeId]) {
      return [interfaceUsers.has(String(employeeId).trim()) ? [{ allowed: 1 }] : []];
    },
  };
  const app = express();
  app.use('/api/medrecords', createMedRecordsRouter({ policy, service, interfaceDb }));
  return { app, db, interfaceUsers };
}

const upload = (app, token = bearer(), url = '/api/medrecords/accounts/999/imports', buffer = bytes, filename = 'synthetic.csv') =>
  request(app)
    .post(url)
    .set('Authorization', token)
    .field('sourceType', 'AGENT_ACTIVITY')
    .field('coverageStart', '2026-01-01 00:00:00')
    .field('coverageEnd', '2026-02-01 00:00:00')
    .attach('file', buffer, filename);

test('real JWT authentication and disabled configuration reject requests before storage/SQL', async (t) => {
  const { app, db } = await setup(t, { enabled: false });
  assert.equal((await request(app).get('/api/medrecords/status')).status, 401);
  const status = await request(app).get('/api/medrecords/status').set('Authorization', bearer());
  assert.equal(status.body.data.enabled, false);
  assert.equal(status.body.data.reportReady, false);
  assert.equal((await upload(app)).status, 503);
  assert.equal(db.connections.length, 0);
});

test('PMS role + interface authorization denies ungranted users, wrong account/tenant, and revoked interfaces', async (t) => {
  const { app, db, interfaceUsers } = await setup(t);
  // No MedRecords interface grant in DB -> 403 even with adminAccess=7
  assert.equal((await upload(app, bearer('other-admin', 'admin', 7))).status, 403);
  // Wrong accountId or tenant -> 403
  assert.equal((await upload(app, bearer(), '/api/medrecords/accounts/998/imports')).status, 403);
  assert.equal((await upload(app, bearer(), '/api/medrecords/accounts/999/imports?tenant=another.example.test')).status, 403);
  // Interface permission revocation takes effect immediately
  interfaceUsers.delete('importer');
  assert.equal((await upload(app, bearer())).status, 403);
  assert.equal(db.connections.length, 0);
});

test('authorized upload archives once; sensitive raw-rows and ledger require restricted roles', async (t) => {
  const { app, db } = await setup(t);
  const r = await upload(app);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.status, 'RAW_SAVED');
  assert.equal(r.body.data.reportReady, false);
  assert.equal(db.rows.length, 1);

  const id = r.body.data.batchId;
  const prefix = '/api/medrecords/accounts/999/imports/' + id;
  // OM (role 5) with MedRecords interface can view batch metadata, but NOT raw-rows, ledger, or imports
  const omToken = bearer('om-viewer', 'om', 5);
  assert.equal((await request(app).get(prefix).set('Authorization', omToken)).status, 200);
  assert.equal((await request(app).get(prefix + '/raw-rows').set('Authorization', omToken)).status, 403);
  assert.equal((await request(app).get('/api/medrecords/accounts/999/employee-ledger').set('Authorization', omToken)).status, 403);

  const raw = await request(app).get(prefix + '/raw-rows').set('Authorization', bearer());
  assert.equal(raw.status, 200);
  assert.equal(raw.body.data[0].row_json.Agent, 'Synthetic');
  assert.equal(Object.keys(raw.body.data[0].row_json).length, 8);

  const info = await request(app).get(prefix).set('Authorization', bearer());
  assert.equal(info.status, 200);
  assert.equal(JSON.stringify(info.body).includes('original_file_ref'), false);
  assert.equal((await upload(app)).status, 200);
  assert.equal(db.rows.length, 1);
});

test('file type, parsing and upload limits return safe errors with no persistence', async (t) => {
  const { app, db } = await setup(t);
  assert.equal((await upload(app, bearer(), undefined, bytes, 'synthetic.zip')).status, 400);
  const bad = await upload(app, bearer(), undefined, Buffer.from('private source must not echo'), 'synthetic.csv');
  assert.equal(bad.status, 400);
  assert.equal(JSON.stringify(bad.body).includes('private source'), false);
  assert.equal((await upload(app, bearer(), undefined, Buffer.alloc(10 * 1024 * 1024 + 1), 'large.csv')).status, 413);
  assert.equal(db.batches.length, 0);
});

test('SMB Windows/Linux path resolution reuses PMS env vars without doubling SiBS PMS and supports explicit local override', () => {
  const baseEnv = {
    SMB_HOST: '172.18.7.120',
    SMB_SHARE: 'web-dev',
    SMB_WINDOWS_SERVER_PATH: '//172.18.7.120/web-dev',
    SMB_LINUX_SERVER_PATH: '/mnt/smb_files/web-dev',
    SMB_PMS_ROOT_FOLDER: 'SiBS PMS',
    SMB_PMS_FILES_PATH: 'pms-files',
    FILE_UPLOAD_DIR_WINDOWS: '//172.18.7.120/web-dev/SiBS PMS',
    FILE_UPLOAD_DIR_LINUX: '/mnt/smb_files/web-dev/SiBS PMS',
    SMB_FORCE_OS: 'auto',
    SMB_ALLOW_CROSS_OS_FORCE: 'false',
  };

  const win = resolveMedRecordsStorageRoot(baseEnv, { platform: 'win32' });
  assert.equal(win.mode, 'SMB');
  assert.equal(win.root.replace(/\\/g, '/'), '//172.18.7.120/web-dev/SiBS PMS/pms-files/medrecords-raw-archives');

  const linux = resolveMedRecordsStorageRoot(baseEnv, { platform: 'linux' });
  assert.equal(linux.mode, 'SMB');
  assert.equal(linux.root, '/mnt/smb_files/web-dev/SiBS PMS/pms-files/medrecords-raw-archives');

  // Cross-OS force rejected unless explicitly allowed
  assert.throws(() => resolveMedRecordsStorageRoot({ ...baseEnv, SMB_FORCE_OS: 'linux' }, { platform: 'win32' }), (e) => e.code === 'UNSAFE_PRIVATE_STORAGE');

  // Explicit local override
  const overridePath = path.resolve('tmp-mr-override');
  const override = resolveMedRecordsStorageRoot({ ...baseEnv, MEDRECORDS_PRIVATE_STORAGE_DIR: overridePath }, { platform: 'win32' });
  assert.equal(override.mode, 'LOCAL_OVERRIDE');
  assert.equal(override.root, overridePath);

  // Disabled when MEDRECORDS_ENABLED !== 'true' or SMB config missing
  assert.deepEqual(loadMedRecordsConfig({}), { enabled: false });
  assert.deepEqual(loadMedRecordsConfig({ MEDRECORDS_ENABLED: 'true' }), { enabled: false });
});
