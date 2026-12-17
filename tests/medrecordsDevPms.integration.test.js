// Controlled non-destructive integration runner for MedRecords Phase 1 tables in dev pms_db.
// Opt-in only via MEDRECORDS_DEV_PMS_TEST_ENABLED=true; never drops/truncates tables or touches unrelated data.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

import { MEDRECORDS_HEADERS } from '../src/services/imports/medrecords/medrecordsCsvParser.js';
import { validateMedRecordsPolicy } from '../src/services/imports/medrecords/medrecordsPolicy.js';
import { createMedRecordsPrivateFileStore } from '../src/services/imports/medrecords/medrecordsPrivateFileStore.js';
import { createMedRecordsRawIngestionService } from '../src/services/imports/medrecords/medrecordsRawIngestionService.js';
import { createMedRecordsImportBatchRepository } from '../src/repositories/medrecords/medrecordsImportBatchRepository.js';
import { createMedRecordsRawImportRowRepository } from '../src/repositories/medrecords/medrecordsRawImportRowRepository.js';
import { createMedRecordsEmployeeLedgerRepository } from '../src/repositories/medrecords/medrecordsEmployeeLedgerRepository.js';

dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });

const ENABLED = process.env.MEDRECORDS_DEV_PMS_TEST_ENABLED === 'true';
const ALLOWED_TABLES = ['medrecords_import_batches', 'medrecords_employee_ledger', 'medrecords_raw_import_rows'];

test('controlled dev pms_db MedRecords Phase 1 integration (synthetic scope + exact cleanup)', {
  skip: ENABLED ? false : 'Set MEDRECORDS_DEV_PMS_TEST_ENABLED=true after all 3 MedRecords tables exist in dev pms_db',
}, async (t) => {
  const dbName = process.env.DB2_NAME || 'pms_db';
  assert.equal(dbName, 'pms_db', 'Controlled dev runner targets authorized dev pms_db only');

  const pool = mysql.createPool({
    host: process.env.DB2_HOST,
    port: Number(process.env.DB2_PORT || 3306),
    user: process.env.DB2_USER,
    password: process.env.DB2_PASSWORD,
    database: dbName,
    waitForConnections: true,
    connectionLimit: 4,
    timezone: '+00:00',
    dateStrings: true,
  });

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mr-dev-pms-'));
  const runId = crypto.randomUUID();
  const testScope = { accountId: 999001, sourceTenant: `phase1c-${runId.slice(0, 8)}.invalid`, actorId: `phase1c-tester` };
  const createdBatchIds = [];
  const createdLedgerIds = [];

  t.after(async () => {
    try {
      const conn = await pool.getConnection();
      try {
        for (const batchId of createdBatchIds) {
          await conn.query('DELETE FROM `pms_db`.`medrecords_raw_import_rows` WHERE account_id=? AND source_tenant=? AND batch_id=?', [testScope.accountId, testScope.sourceTenant, batchId]);
          await conn.query('DELETE FROM `pms_db`.`medrecords_import_batches` WHERE account_id=? AND source_tenant=? AND id=?', [testScope.accountId, testScope.sourceTenant, batchId]);
        }
        for (const ledgerId of createdLedgerIds) {
          await conn.query('DELETE FROM `pms_db`.`medrecords_employee_ledger` WHERE account_id=? AND source_tenant=? AND id=?', [testScope.accountId, testScope.sourceTenant, ledgerId]);
        }
      } finally {
        conn.release();
      }
    } finally {
      await pool.end();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  // 1. Verify exact 3 MedRecords tables exist
  const [mrTables] = await pool.query("SHOW TABLES LIKE 'medrecords_%'");
  const present = mrTables.map((r) => Object.values(r)[0]);
  for (const name of ALLOWED_TABLES) {
    assert.ok(present.includes(name), `Missing required table ${name} in ${dbName}`);
  }

  // 2. Verify metadata constraints
  const [[fk]] = await pool.query(
    "SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=? AND TABLE_NAME='medrecords_raw_import_rows' AND CONSTRAINT_NAME='fk_mr_raw_batch'",
    [dbName],
  );
  assert.equal(Number(fk.n), 1);

  // 3. Test real MySQL ingestion + concurrency + JSON preservation + RESTRICT FK
  const policy = validateMedRecordsPolicy({
    enabled: true,
    accountId: testScope.accountId,
    sourceTenant: testScope.sourceTenant,
    privateStorageRoot: tmpRoot,
  });
  const repos = {
    batches: createMedRecordsImportBatchRepository({ databaseName: dbName }),
    rawRows: createMedRecordsRawImportRowRepository({ databaseName: dbName }),
    ledger: createMedRecordsEmployeeLedgerRepository({ databaseName: dbName }),
  };
  const service = createMedRecordsRawIngestionService({
    pool,
    policy,
    repositories: repos,
    fileStore: createMedRecordsPrivateFileStore({ root: tmpRoot, publicRoots: [] }),
  });

  const callsRow = MEDRECORDS_HEADERS.CALLS.map((h) => (h === 'Source Tenant' ? testScope.sourceTenant : h === 'Call ID' ? `SYNTH-${runId}` : ''));
  const callsCsv = Buffer.from([MEDRECORDS_HEADERS.CALLS, callsRow].map((r) => r.join(';')).join('\r\n'));

  const [a, b] = await Promise.all([
    service.archive({ scope: testScope, buffer: callsCsv, filename: `calls-${runId}.csv`, sourceType: 'CALLS', coverageStart: '2026-01-01 00:00:00', coverageEnd: '2026-02-01 00:00:00' }),
    service.archive({ scope: testScope, buffer: callsCsv, filename: `calls-${runId}.csv`, sourceType: 'CALLS', coverageStart: '2026-01-01 00:00:00', coverageEnd: '2026-02-01 00:00:00' }),
  ]);
  createdBatchIds.push(a.batchId);
  assert.equal(a.batchId, b.batchId);
  assert.equal([a, b].filter((x) => x.duplicate).length, 1);
  assert.equal(a.status, 'RAW_SAVED');
  assert.equal(a.reportReady, false);

  const rawRows = await service.getRawRows(testScope, a.batchId, { limit: 10 });
  assert.equal(rawRows.length, 1);
  assert.equal(Object.keys(rawRows[0].row_json).length, 54);
  assert.equal(rawRows[0].row_json['Call ID'], `SYNTH-${runId}`);

  // Verify FK RESTRICT blocks deleting parent while raw rows exist
  await assert.rejects(
    pool.query('DELETE FROM `pms_db`.`medrecords_import_batches` WHERE account_id=? AND source_tenant=? AND id=?', [testScope.accountId, testScope.sourceTenant, a.batchId]),
    (e) => e.code === 'ER_ROW_IS_REFERENCED_2' || e.errno === 1451 || /foreign key constraint fails/i.test(e.message),
  );

  // 4. Verify employee ledger UNMAPPED creation & overlap rejection
  const conn = await pool.getConnection();
  try {
    const ledgerId = await repos.ledger.createUnmapped(conn, testScope, {
      sourceAgentIdentity: `  Synthetic Agent ${runId}  `,
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-02-01',
    });
    createdLedgerIds.push(ledgerId);
    await assert.rejects(
      repos.ledger.createUnmapped(conn, testScope, {
        sourceAgentIdentity: `Synthetic Agent ${runId}`,
        effectiveFrom: '2026-01-15',
        effectiveTo: '2026-02-15',
      }),
      (e) => e.code === 'MAPPING_WINDOW_OVERLAP',
    );
  } finally {
    conn.release();
  }
});
