import { medRecordsTable, scopeParams } from './medrecordsSql.js';
import {
  validateActor,
  validateDate,
  validateId,
  normalizeAgentIdentity,
  pagination,
} from '../../services/imports/medrecords/medrecordsValidation.js';
import { MedRecordsError } from '../../services/imports/medrecords/medrecordsErrors.js';

const LEDGER_PROJECTION = [
  'CAST(id AS CHAR) AS id',
  'agent_name',
  'agent_name_key',
  'normalization_version',
  'effective_from',
  'effective_to',
  'mapping_status',
  'kronos_employee_id',
  'sibs_id',
  'kronos_name',
  'site',
  'status',
  'account_join_date',
  'account_departure_date',
  'organizational_role',
  'supervisor_user_id',
  'supervisor_sibs_id',
  'team_leader',
  'team_leader_sibs_id',
  'manager',
  'manager_sibs_id',
  'senior_manager',
  'senior_manager_sibs_id',
  'kronos_membership_status',
  'hierarchy_sync_status',
  'kronos_user_status',
  'kronos_last_synced_at',
  'evidence_ref',
  'decision_note',
  'verified_by',
  'verified_at',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
].join(',');

const ALLOWED_REVIEW_STATUSES = new Set([
  'MATCHED',
  'UNMAPPED',
  'AMBIGUOUS',
  'OUT_OF_SCOPE',
  'NOT_APPLICABLE',
]);

export function createMedRecordsEmployeeLedgerRepository({ databaseName }) {
  const table = medRecordsTable(databaseName, 'medrecords_employee_ledger');

  return {
    // Caller must own the account/tenant lock and transaction.
    async createUnmapped(conn, scope, decision) {
      const s = scopeParams(scope);
      const actor = validateActor(scope.actorId);
      if (
        (decision.mappingStatus && decision.mappingStatus !== 'UNMAPPED') ||
        decision.kronosEmployeeId != null
      ) {
        throw new MedRecordsError('VERIFIED_MAPPING_NOT_IMPLEMENTED');
      }
      const key = normalizeAgentIdentity(decision.sourceAgentIdentity);
      validateDate(decision.effectiveFrom, true);
      const end = decision.effectiveTo ?? null;
      if (end !== null) {
        validateDate(end, true);
        if (end <= decision.effectiveFrom) throw new MedRecordsError('INVALID_MAPPING_DATES');
      }
      const [overlap] = await conn.query(
        `SELECT id FROM ${table} WHERE account_id=? AND source_tenant=? AND agent_name_key=? AND (? IS NULL OR effective_from<?) AND (effective_to IS NULL OR effective_to>?) LIMIT 1`,
        [...s, key, end, end, decision.effectiveFrom],
      );
      if (overlap.length) throw new MedRecordsError('MAPPING_WINDOW_OVERLAP', 409);
      const [result] = await conn.query(
        `INSERT INTO ${table} (account_id,source_tenant,agent_name,agent_name_key,effective_from,effective_to,mapping_status,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?,?)`,
        [...s, decision.sourceAgentIdentity, key, decision.effectiveFrom, end, 'UNMAPPED', actor, actor],
      );
      return String(result.insertId);
    },

    async findApplicable(conn, scope, sourceIdentity, date) {
      validateDate(date, true);
      const key = normalizeAgentIdentity(sourceIdentity);
      const [rows] = await conn.query(
        `SELECT CAST(id AS CHAR) AS id,mapping_status,kronos_employee_id,sibs_id,effective_from,effective_to FROM ${table} WHERE account_id=? AND source_tenant=? AND agent_name_key=? AND effective_from<=? AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from LIMIT 2`,
        [...scopeParams(scope), key, date, date],
      );
      if (rows.length > 1) throw new MedRecordsError('AMBIGUOUS_MAPPING_WINDOW', 409);
      return rows[0] ?? null;
    },

    async list(conn, scope, options) {
      const p = pagination(options);
      const [rows] = await conn.query(
        `SELECT ${LEDGER_PROJECTION} FROM ${table} WHERE account_id=? AND source_tenant=? AND id>? ORDER BY id LIMIT ?`,
        [...scopeParams(scope), p.afterId, p.limit],
      );
      return rows;
    },

    async listAllForScope(conn, scope, { forUpdate = false } = {}) {
      const lockClause = forUpdate ? ' FOR UPDATE' : '';
      const [rows] = await conn.query(
        `SELECT ${LEDGER_PROJECTION} FROM ${table} WHERE account_id=? AND source_tenant=? ORDER BY id ASC${lockClause}`,
        scopeParams(scope),
      );
      return rows;
    },

    async summarizeScope(conn, scope) {
      const [[summary]] = await conn.query(
        `SELECT
           COUNT(*) AS total_mapping_rows,
           COUNT(DISTINCT CASE WHEN mapping_status = 'MATCHED' THEN COALESCE(CAST(kronos_employee_id AS CHAR), sibs_id, CONCAT('ROW:', id)) END) AS distinct_matched_employees,
           SUM(CASE WHEN mapping_status = 'UNMAPPED' THEN 1 ELSE 0 END) AS unmapped_rows,
           SUM(CASE WHEN mapping_status = 'AMBIGUOUS' THEN 1 ELSE 0 END) AS ambiguous_rows,
           SUM(CASE WHEN mapping_status = 'NOT_APPLICABLE' THEN 1 ELSE 0 END) AS not_applicable_rows
         FROM ${table}
         WHERE account_id=? AND source_tenant=?`,
        scopeParams(scope),
      );
      return {
        totalMappingRows: Number(summary?.total_mapping_rows || 0),
        distinctMatchedEmployees: Number(summary?.distinct_matched_employees || 0),
        unmappedRows: Number(summary?.unmapped_rows || 0),
        ambiguousRows: Number(summary?.ambiguous_rows || 0),
        notApplicableRows: Number(summary?.not_applicable_rows || 0),
      };
    },

    async reviewMapping(conn, scope, id, decision) {
      const actor = validateActor(scope.actorId);
      const rowId = validateId(id);
      const status = String(decision?.mappingStatus || '').trim();
      if (!ALLOWED_REVIEW_STATUSES.has(status)) {
        throw new MedRecordsError('INVALID_MAPPING_STATUS');
      }

      const requiresKronos = status === 'MATCHED' || status === 'OUT_OF_SCOPE';
      const evidenceRef = decision?.evidenceRef != null ? String(decision.evidenceRef).trim() : null;
      const decisionNote = decision?.decisionNote != null ? String(decision.decisionNote).trim() : null;

      if (requiresKronos) {
        if (!Number.isSafeInteger(Number(decision?.kronosEmployeeId)) || Number(decision.kronosEmployeeId) <= 0) {
          throw new MedRecordsError('KRONOS_EMPLOYEE_ID_REQUIRED');
        }
        if (!evidenceRef) {
          throw new MedRecordsError('EVIDENCE_REF_REQUIRED');
        }
      } else if (decision?.kronosEmployeeId != null) {
        throw new MedRecordsError('INVALID_MAPPING_STATUS');
      }

      const [result] = await conn.query(
        `UPDATE ${table}
         SET mapping_status=?,
             kronos_employee_id=?,
             sibs_id=?,
             evidence_ref=?,
             decision_note=?,
             verified_by=?,
             verified_at=${requiresKronos ? 'CURRENT_TIMESTAMP(6)' : 'NULL'},
             updated_by=?
         WHERE account_id=? AND source_tenant=? AND id=?`,
        [
          status,
          requiresKronos ? Number(decision.kronosEmployeeId) : null,
          requiresKronos && decision?.sibsId ? String(decision.sibsId).trim() : null,
          evidenceRef,
          decisionNote,
          requiresKronos ? actor : null,
          actor,
          ...scopeParams(scope),
          rowId,
        ],
      );
      if (result.affectedRows === 0) {
        throw new MedRecordsError('LEDGER_ROW_NOT_FOUND', 404);
      }
      const [rows] = await conn.query(
        `SELECT ${LEDGER_PROJECTION} FROM ${table} WHERE account_id=? AND source_tenant=? AND id=? LIMIT 1`,
        [...scopeParams(scope), rowId],
      );
      return rows[0] ?? null;
    },

    async applySyncUpdates(conn, scope, updates) {
      const actor = validateActor(scope.actorId);
      let updatedCount = 0;
      for (const u of updates) {
        // Never overwrite agent_name, effective_from, effective_to, mapping_status, or evidence_ref.
        const [result] = await conn.query(
          `UPDATE ${table}
           SET sibs_id=?,
               kronos_name=?,
               site=?,
               status=?,
               account_join_date=COALESCE(account_join_date, ?),
               organizational_role=?,
               supervisor_user_id=?,
               supervisor_sibs_id=?,
               team_leader=?,
               team_leader_sibs_id=?,
               manager=?,
               manager_sibs_id=?,
               senior_manager=?,
               senior_manager_sibs_id=?,
               kronos_membership_status=?,
               hierarchy_sync_status=?,
               kronos_user_status=?,
               kronos_last_synced_at=CURRENT_TIMESTAMP(6),
               updated_by=?
           WHERE account_id=? AND source_tenant=? AND id=? AND mapping_status='MATCHED'`,
          [
            u.sibsId ?? null,
            u.kronosName ?? null,
            u.site ?? null,
            u.status ?? null,
            u.accountJoinDate ?? null,
            u.organizationalRole ?? null,
            u.supervisorUserId ?? null,
            u.supervisorSibsId ?? null,
            u.teamLeader ?? null,
            u.teamLeaderSibsId ?? null,
            u.manager ?? null,
            u.managerSibsId ?? null,
            u.seniorManager ?? null,
            u.seniorManagerSibsId ?? null,
            u.kronosMembershipStatus ?? null,
            u.hierarchySyncStatus ?? null,
            u.kronosUserStatus ?? null,
            actor,
            ...scopeParams(scope),
            validateId(u.id),
          ],
        );
        updatedCount += Number(result.affectedRows || 0);
      }
      return updatedCount;
    },
  };
}
