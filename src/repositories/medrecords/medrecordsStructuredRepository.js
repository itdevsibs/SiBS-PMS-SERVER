import { medRecordsTable, scopeParams } from './medrecordsSql.js';
import { validateId } from '../../services/imports/medrecords/medrecordsValidation.js';

const CALL_COLUMNS = [
  'account_id', 'source_tenant', 'batch_id', 'raw_import_row_id', 'source_row_number',
  'call_id', 'call_unique_id', 'call_at', 'queue_at', 'acd_at', 'connection_at', 'hangup_at',
  'source_interval', 'call_direction', 'queue_name', 'acd_first_queue', 'last_attendant_step',
  'agent_name_raw', 'agent_name_key', 'employee_mapping_id', 'kronos_employee_id', 'sibs_id',
  'mapping_status', 'historical_eligibility_status',
  'is_queued', 'is_answered', 'is_assigned', 'is_abandoned', 'is_dequeued',
  'is_short_call', 'is_within_sla', 'is_voicemail', 'is_local_release',
  'hold_count', 'wait_seconds', 'call_seconds', 'hold_seconds', 'ivr_seconds', 'voicemail_seconds',
  'disposition', 'hangup_cause', 'row_content_hash', 'validation_status',
];

const ACTIVITY_COLUMNS = [
  'account_id', 'source_tenant', 'batch_id', 'raw_import_row_id', 'source_row_number',
  'activity_at', 'end_at', 'source_interval', 'agent_name_raw', 'agent_name_key',
  'employee_mapping_id', 'kronos_employee_id', 'sibs_id', 'mapping_status',
  'historical_eligibility_status', 'status_raw', 'normalized_category', 'duration_seconds',
  'active_call_key', 'is_duplicate_source_row', 'row_content_hash', 'validation_status',
];

export function createMedRecordsStructuredRepository({ databaseName }) {
  const callsTable = medRecordsTable(databaseName, 'medrecords_raw_calls');
  const activityTable = medRecordsTable(databaseName, 'medrecords_raw_agent_activity');
  const batchesTable = medRecordsTable(databaseName, 'medrecords_import_batches');
  const rawRowsTable = medRecordsTable(databaseName, 'medrecords_raw_import_rows');

  async function listExistingRawRowIds(conn, targetTable, scope, batchId) {
    const [rows] = await conn.query(
      `SELECT raw_import_row_id FROM ${targetTable} WHERE account_id=? AND source_tenant=? AND batch_id=?`,
      [...scopeParams(scope), validateId(batchId)],
    );
    return new Set(rows.map((r) => Number(r.raw_import_row_id)));
  }

  async function insertChunked(conn, targetTable, columns, rows, chunkSize = 500) {
    let inserted = 0;
    const colList = columns.join(',');
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const values = chunk.map((row) => columns.map((col) => row[col]));
      const [res] = await conn.query(`INSERT INTO ${targetTable} (${colList}) VALUES ?`, [values]);
      inserted += Number(res.affectedRows || chunk.length);
    }
    return inserted;
  }

  return {
    async listBatchesForScope(conn, scope) {
      const [rows] = await conn.query(
        `SELECT CAST(id AS CHAR) AS id, source_type, expected_row_count, status
         FROM ${batchesTable}
         WHERE account_id=? AND source_tenant=?
         ORDER BY id ASC`,
        scopeParams(scope),
      );
      return rows;
    },

    async listRawRowsBatch(conn, scope, batchId, afterId = 0, limit = 1000) {
      const [rows] = await conn.query(
        `SELECT id, batch_id, source_row_number, row_json, row_sha256
         FROM ${rawRowsTable}
         WHERE account_id=? AND source_tenant=? AND batch_id=? AND id>?
         ORDER BY id ASC
         LIMIT ?`,
        [...scopeParams(scope), validateId(batchId), Number(afterId), Number(limit)],
      );
      return rows;
    },

    listExistingCallRawRowIds(conn, scope, batchId) {
      return listExistingRawRowIds(conn, callsTable, scope, batchId);
    },

    listExistingActivityRawRowIds(conn, scope, batchId) {
      return listExistingRawRowIds(conn, activityTable, scope, batchId);
    },

    insertCalls(conn, rows, chunkSize = 500) {
      return insertChunked(conn, callsTable, CALL_COLUMNS, rows, chunkSize);
    },

    insertAgentActivities(conn, rows, chunkSize = 500) {
      return insertChunked(conn, activityTable, ACTIVITY_COLUMNS, rows, chunkSize);
    },

    async countCallsForBatch(conn, scope, batchId) {
      const [[row]] = await conn.query(
        `SELECT COUNT(*) AS n FROM ${callsTable} WHERE account_id=? AND source_tenant=? AND batch_id=?`,
        [...scopeParams(scope), validateId(batchId)],
      );
      return Number(row.n);
    },

    async countActivitiesForBatch(conn, scope, batchId) {
      const [[row]] = await conn.query(
        `SELECT COUNT(*) AS n FROM ${activityTable} WHERE account_id=? AND source_tenant=? AND batch_id=?`,
        [...scopeParams(scope), validateId(batchId)],
      );
      return Number(row.n);
    },

    async markBatchCompleted(conn, scope, batchId) {
      await conn.query(
        `UPDATE ${batchesTable}
         SET status='COMPLETED', completed_at=CURRENT_TIMESTAMP(6)
         WHERE account_id=? AND source_tenant=? AND id=? AND status IN ('RAW_SAVED','PROCESSING')`,
        [...scopeParams(scope), validateId(batchId)],
      );
    },
  };
}
