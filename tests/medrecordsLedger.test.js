import assert from 'node:assert/strict';
import test from 'node:test';
import { createMedRecordsEmployeeLedgerRepository } from '../src/repositories/medrecords/medrecordsEmployeeLedgerRepository.js';
import {
  buildMedRecordsSyncPlan,
  createMedRecordsKronosLedgerSyncService,
} from '../src/services/imports/medrecords/medrecordsKronosLedgerSyncService.js';

const scope = { accountId: 999, sourceTenant: 'unit.example.test', actorId: 'test-importer' };
const decision = { sourceAgentIdentity: '  Synthetic Agent  ', effectiveFrom: '2026-01-01', effectiveTo: '2026-02-01' };

test('ledger only creates unresolved decisions, preserves source identity and enforces dates', async () => {
  let inserted;
  const conn = {
    async query(sql, args) {
      if (sql.startsWith('SELECT')) return [[]];
      inserted = args;
      return [{ insertId: 42 }];
    },
  };
  const repo = createMedRecordsEmployeeLedgerRepository({ databaseName: 'isolated_test' });
  assert.equal(await repo.createUnmapped(conn, scope, decision), '42');
  assert.ok(inserted.includes('  Synthetic Agent  '));
  assert.ok(inserted.includes('SYNTHETIC AGENT'));
  assert.ok(inserted.includes('UNMAPPED'));
  for (const change of [
    { mappingStatus: 'MATCHED' },
    { kronosEmployeeId: 123 },
    { effectiveTo: '2025-12-31' },
    { effectiveFrom: '2026-02-30' },
    { sourceAgentIdentity: ' ' },
  ]) {
    await assert.rejects(repo.createUnmapped(conn, scope, { ...decision, ...change }));
  }
});

test('overlapping decisions and ambiguous temporal lookup do not silently pick an employee', async () => {
  const repo = createMedRecordsEmployeeLedgerRepository({ databaseName: 'isolated_test' });
  const conn = { async query() { return [[{ id: '1' }, { id: '2' }]]; } };
  await assert.rejects(repo.createUnmapped(conn, scope, decision), (e) => e.code === 'MAPPING_WINDOW_OVERLAP');
  await assert.rejects(repo.findApplicable(conn, scope, 'Synthetic Agent', '2026-01-10'), (e) => e.code === 'AMBIGUOUS_MAPPING_WINDOW');
});

test('reviewMapping allows NOT_APPLICABLE without kronosEmployeeId and requires evidence for MATCHED', async () => {
  const repo = createMedRecordsEmployeeLedgerRepository({ databaseName: 'isolated_test' });
  const conn = {
    async query(sql) {
      if (sql.startsWith('UPDATE')) return [{ affectedRows: 1 }];
      return [[{ id: '7', mapping_status: 'NOT_APPLICABLE', kronos_employee_id: null }]];
    },
  };
  const na = await repo.reviewMapping(conn, scope, '7', {
    mappingStatus: 'NOT_APPLICABLE',
    decisionNote: 'Blank agent IVR calls',
  });
  assert.equal(na.mapping_status, 'NOT_APPLICABLE');
  assert.equal(na.kronos_employee_id, null);

  await assert.rejects(
    repo.reviewMapping(conn, scope, '7', { mappingStatus: 'MATCHED', kronosEmployeeId: 2656 }),
    (e) => e.code === 'EVIDENCE_REF_REQUIRED',
  );
  await assert.rejects(
    repo.reviewMapping(conn, scope, '7', { mappingStatus: 'NOT_APPLICABLE', kronosEmployeeId: 2656 }),
    (e) => e.code === 'INVALID_MAPPING_STATUS',
  );
});

test('Kronos sync plan resolves hierarchy, preserves historical fields, and keeps roster-only employees read-only', () => {
  const employees = [
    { gy_emp_id: 10, gy_emp_code: '1000', gy_emp_fullname: 'BOD ROOT', gy_acc_id: 29, gy_emp_account: 'BOD', gy_emp_supervisor: null, gy_emp_type: 2 },
    { gy_emp_id: 20, gy_emp_code: '2000', gy_emp_fullname: 'TL PERSON', gy_acc_id: 78, gy_emp_account: 'TEAM LEADERS', gy_emp_supervisor: 1010, gy_emp_type: 3 },
    { gy_emp_id: 30, gy_emp_code: '6629', gy_emp_fullname: 'SYNTHETIC AGENT', gy_acc_id: 68, gy_emp_account: 'MedRecords', gy_emp_supervisor: 1020, gy_emp_type: 1, gy_assignedloc: 0, gy_accjoin: '2026-03-31', gy_last_working_day: '2026-10-01' },
    { gy_emp_id: 31, gy_emp_code: '6630', gy_emp_fullname: 'ROSTER ONLY AGENT', gy_acc_id: 68, gy_emp_account: 'MedRecords', gy_emp_supervisor: 1020, gy_emp_type: 1, gy_assignedloc: 0, gy_accjoin: '2026-04-01', gy_last_working_day: '1899-11-30' },
  ];
  const users = [
    { gy_user_id: 1010, gy_user_code: '1000', gy_user_status: 0 },
    { gy_user_id: 1020, gy_user_code: '2000', gy_user_status: 0 },
    { gy_user_id: 1030, gy_user_code: '6629', gy_user_status: 0 },
    { gy_user_id: 1031, gy_user_code: '6630', gy_user_status: 0 },
  ];
  const existingRows = [
    {
      id: '1',
      agent_name: 'Synthetic Agent',
      mapping_status: 'MATCHED',
      kronos_employee_id: 30,
      effective_from: '2026-01-01',
      effective_to: null,
      evidence_ref: 'verified-1',
    },
    {
      id: '2',
      agent_name: 'Ambiguous Agent',
      mapping_status: 'AMBIGUOUS',
      kronos_employee_id: null,
      effective_from: '2026-01-01',
      effective_to: null,
    },
  ];

  const plan = buildMedRecordsSyncPlan({ accountId: 68, employees, users, existingRows });
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].sibsId, '6629');
  assert.equal(plan.updates[0].teamLeader, 'TL PERSON');
  assert.equal(plan.updates[0].kronosMembershipStatus, 'CURRENT_MEDRECORDS');
  // Never infer account_departure_date from gy_last_working_day
  assert.equal('accountDepartureDate' in plan.updates[0], false);
  // Roster-only employee is returned separately without inventing agent_name
  assert.equal(plan.rosterOnlyEmployees.length, 1);
  assert.equal(plan.rosterOnlyEmployees[0].mappingStatus, 'UNLINKED_ROSTER_ONLY');
  assert.equal(plan.unmappedRows.length, 1);
});

test('Kronos sync preview/apply checks fingerprint and handles Kronos connection failure safely', async () => {
  const rows = [
    { id: '1', agent_name: 'Synthetic Agent', mapping_status: 'MATCHED', kronos_employee_id: 30, sibs_id: null, effective_from: '2026-01-01', effective_to: null },
  ];
  const ledgerRepo = {
    async listAllForScope() { return rows; },
    async summarizeScope() { return { totalMappingRows: 1, distinctMatchedEmployees: 1, unmappedRows: 0, ambiguousRows: 0, notApplicableRows: 0 }; },
    async applySyncUpdates() { return 1; },
  };
  const conn = { async beginTransaction() {}, async commit() {}, async rollback() {} };

  const failingSync = createMedRecordsKronosLedgerSyncService({
    ledgerRepo,
    async fetchCollections() { throw new Error('ENOTFOUND'); },
  });
  await assert.rejects(failingSync.previewSync(conn, { ...scope, accountId: 68 }), (e) => e.code === 'KRONOS_UNAVAILABLE');
  const roster = await failingSync.getRoster(conn, { ...scope, accountId: 68 });
  assert.equal(roster.kronosStatus, 'UNAVAILABLE');
  assert.equal(roster.mappingRows.length, 1);

  const okSync = createMedRecordsKronosLedgerSyncService({
    ledgerRepo,
    async fetchCollections() {
      return {
        employees: [{ gy_emp_id: 30, gy_emp_code: '6629', gy_emp_fullname: 'SYNTHETIC AGENT', gy_acc_id: 68, gy_emp_type: 1 }],
        users: [{ gy_user_id: 1030, gy_user_code: '6629', gy_user_status: 0 }],
      };
    },
  });
  const preview = await okSync.previewSync(conn, { ...scope, accountId: 68 });
  assert.equal(preview.updatesCount, 1);
  const applied = await okSync.applySync(conn, { ...scope, accountId: 68 }, preview.previewToken);
  assert.equal(applied.appliedCount, 1);
});
