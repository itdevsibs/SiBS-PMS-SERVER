import { medRecordsTable, scopeParams } from './medrecordsSql.js';
import { validateScope } from '../../services/imports/medrecords/medrecordsValidation.js';

/**
 * Read-only MySQL repository for MedRecords structured KPI aggregations.
 * All queries enforce (account_id, source_tenant), validation_status = 'ACCEPTED',
 * and COMPLETED import batch membership via parameterized SQL.
 */
export function createMedRecordsKpiRepository({ databaseName = 'pms_db' } = {}) {
  const callsTable = medRecordsTable(databaseName, 'medrecords_raw_calls');
  const activityTable = medRecordsTable(databaseName, 'medrecords_raw_agent_activity');
  const batchesTable = medRecordsTable(databaseName, 'medrecords_import_batches');
  const ledgerTable = medRecordsTable(databaseName, 'medrecords_employee_ledger');

  function buildCallScopeWhere(scope, { startInclusive, endExclusive, sibsId = null }) {
    const validated = validateScope(scope);
    const params = [
      ...scopeParams(validated),
      startInclusive,
      endExclusive,
    ];
    let where = `
      c.account_id = ?
      AND c.source_tenant = ?
      AND c.validation_status = 'ACCEPTED'
      AND b.status = 'COMPLETED'
      AND c.call_at >= ?
      AND c.call_at < ?
    `;
    if (sibsId !== null && sibsId !== undefined && String(sibsId).trim() !== '') {
      where += ' AND c.sibs_id = ? ';
      params.push(String(sibsId).trim());
    }
    return { where, params };
  }

  const CALL_AGGREGATE_SELECT = `
    COUNT(*) AS total_calls,
    SUM(CASE WHEN c.call_direction = 'inbound' THEN 1 ELSE 0 END) AS inbound_calls,
    SUM(CASE WHEN c.call_direction = 'outbound' THEN 1 ELSE 0 END) AS outbound_calls,
    SUM(CASE WHEN c.call_direction = 'inbound' AND c.is_queued = 1 THEN 1 ELSE 0 END) AS inbound_queued_calls,
    SUM(CASE WHEN c.is_queued = 1 THEN 1 ELSE 0 END) AS all_queued_calls,
    SUM(CASE WHEN c.call_direction = 'inbound' AND c.is_queued = 0 THEN 1 ELSE 0 END) AS inbound_non_queued_calls,

    SUM(CASE WHEN c.is_answered = 1 THEN 1 ELSE 0 END) AS answered_calls,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'inbound' THEN 1 ELSE 0 END) AS inbound_answered_calls,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'outbound' THEN 1 ELSE 0 END) AS outbound_answered_calls,
    SUM(CASE WHEN c.is_assigned = 1 THEN 1 ELSE 0 END) AS assigned_calls,
    SUM(CASE WHEN c.is_assigned = 1 AND COALESCE(c.is_answered, 0) = 0 THEN 1 ELSE 0 END) AS assigned_unanswered_calls,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds > 0 THEN 1 ELSE 0 END) AS positive_duration_answered_calls,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds = 0 THEN 1 ELSE 0 END) AS zero_duration_answered_calls,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds IS NULL THEN 1 ELSE 0 END) AS missing_duration_answered_calls,

    SUM(CASE WHEN c.is_abandoned = 1 THEN 1 ELSE 0 END) AS abandoned_calls,
    SUM(CASE WHEN c.is_abandoned = 1 AND c.is_voicemail = 1 THEN 1 ELSE 0 END) AS queued_abandoned_voicemail_calls,
    SUM(CASE WHEN c.is_abandoned = 1 AND (c.is_voicemail IS NULL OR c.is_voicemail = 0) THEN 1 ELSE 0 END) AS queued_abandoned_no_voicemail_calls,
    SUM(CASE WHEN c.is_abandoned = 1 AND c.is_short_call = 1 THEN 1 ELSE 0 END) AS short_abandoned_calls,
    SUM(CASE WHEN c.is_abandoned = 1 AND (c.is_voicemail IS NULL OR c.is_voicemail = 0) AND (c.is_short_call IS NULL OR c.is_short_call = 0) THEN 1 ELSE 0 END) AS queued_abandoned_no_vm_no_short_calls,

    SUM(CASE WHEN c.is_voicemail = 1 THEN 1 ELSE 0 END) AS voicemail_calls,
    SUM(CASE WHEN c.call_direction = 'inbound' AND c.is_queued = 0 AND c.is_voicemail = 1 THEN 1 ELSE 0 END) AS non_queued_voicemail_calls,

    SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds IS NOT NULL THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_answered,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'inbound' AND c.call_seconds IS NOT NULL THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_inbound_answered,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'outbound' AND c.call_seconds IS NOT NULL THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_outbound_answered,
    SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds > 0 THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_positive_answered,

    COUNT(DISTINCT c.batch_id) AS completed_batches_in_calls,
    SUM(CASE WHEN c.historical_eligibility_status = 'UNVERIFIED' THEN 1 ELSE 0 END) AS unverified_eligibility_rows,
    SUM(CASE WHEN c.agent_name_raw IS NULL THEN 1 ELSE 0 END) AS blank_agent_calls,
    SUM(CASE WHEN c.agent_name_raw IS NOT NULL AND c.mapping_status <> 'MATCHED' THEN 1 ELSE 0 END) AS unmatched_agent_calls,
    MIN(c.call_at) AS min_call_at,
    MAX(c.call_at) AS max_call_at
  `;

  return {
    async getCallMetricsAggregate(conn, scope, periodBounds) {
      const { where, params } = buildCallScopeWhere(scope, periodBounds);
      const [rows] = await conn.query(
        `
        SELECT ${CALL_AGGREGATE_SELECT}
        FROM ${callsTable} c
        INNER JOIN ${batchesTable} b
          ON b.account_id = c.account_id
         AND b.source_tenant = c.source_tenant
         AND b.id = c.batch_id
        WHERE ${where}
        `,
        params,
      );
      return rows[0] || null;
    },

    async getDailyCallMetricsBreakdown(conn, scope, periodBounds) {
      const { where, params } = buildCallScopeWhere(scope, periodBounds);
      const [rows] = await conn.query(
        `
        SELECT
          DATE_FORMAT(c.call_at, '%Y-%m-%d') AS source_date,
          ${CALL_AGGREGATE_SELECT}
        FROM ${callsTable} c
        INNER JOIN ${batchesTable} b
          ON b.account_id = c.account_id
         AND b.source_tenant = c.source_tenant
         AND b.id = c.batch_id
        WHERE ${where}
        GROUP BY DATE_FORMAT(c.call_at, '%Y-%m-%d')
        ORDER BY source_date ASC
        `,
        params,
      );
      return rows;
    },

    async getEmployeeCallMetricsBreakdown(conn, scope, { startInclusive, endExclusive }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      const [rows] = await conn.query(
        `
        SELECT
          l.id AS employee_mapping_id,
          l.kronos_employee_id,
          l.sibs_id,
          l.agent_name,
          l.mapping_status,
          l.status AS current_employment_status,
          l.kronos_membership_status,
          l.account_join_date,
          l.effective_from,
          l.effective_to,
          COALESCE(calls_agg.total_calls, 0) AS total_calls,
          COALESCE(calls_agg.inbound_calls, 0) AS inbound_calls,
          COALESCE(calls_agg.outbound_calls, 0) AS outbound_calls,
          COALESCE(calls_agg.answered_calls, 0) AS answered_calls,
          COALESCE(calls_agg.inbound_answered_calls, 0) AS inbound_answered_calls,
          COALESCE(calls_agg.outbound_answered_calls, 0) AS outbound_answered_calls,
          COALESCE(calls_agg.assigned_calls, 0) AS assigned_calls,
          COALESCE(calls_agg.assigned_unanswered_calls, 0) AS assigned_unanswered_calls,
          COALESCE(calls_agg.positive_duration_answered_calls, 0) AS positive_duration_answered_calls,
          COALESCE(calls_agg.zero_duration_answered_calls, 0) AS zero_duration_answered_calls,
          COALESCE(calls_agg.missing_duration_answered_calls, 0) AS missing_duration_answered_calls,
          COALESCE(calls_agg.sum_call_seconds_answered, 0) AS sum_call_seconds_answered,
          COALESCE(calls_agg.sum_call_seconds_inbound_answered, 0) AS sum_call_seconds_inbound_answered,
          COALESCE(calls_agg.sum_call_seconds_outbound_answered, 0) AS sum_call_seconds_outbound_answered,
          COALESCE(calls_agg.sum_call_seconds_positive_answered, 0) AS sum_call_seconds_positive_answered,
          COALESCE(calls_agg.unverified_eligibility_rows, 0) AS unverified_eligibility_rows,
          COALESCE(calls_agg.pre_join_calls, 0) AS pre_join_calls,
          COALESCE(act_agg.activity_rows, 0) AS activity_rows,
          COALESCE(act_agg.talking_activity_rows, 0) AS talking_activity_rows
        FROM ${ledgerTable} l
        LEFT JOIN (
          SELECT
            c.employee_mapping_id,
            COUNT(*) AS total_calls,
            SUM(CASE WHEN c.call_direction = 'inbound' THEN 1 ELSE 0 END) AS inbound_calls,
            SUM(CASE WHEN c.call_direction = 'outbound' THEN 1 ELSE 0 END) AS outbound_calls,
            SUM(CASE WHEN c.is_answered = 1 THEN 1 ELSE 0 END) AS answered_calls,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'inbound' THEN 1 ELSE 0 END) AS inbound_answered_calls,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'outbound' THEN 1 ELSE 0 END) AS outbound_answered_calls,
            SUM(CASE WHEN c.is_assigned = 1 THEN 1 ELSE 0 END) AS assigned_calls,
            SUM(CASE WHEN c.is_assigned = 1 AND COALESCE(c.is_answered, 0) = 0 THEN 1 ELSE 0 END) AS assigned_unanswered_calls,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds > 0 THEN 1 ELSE 0 END) AS positive_duration_answered_calls,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds = 0 THEN 1 ELSE 0 END) AS zero_duration_answered_calls,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds IS NULL THEN 1 ELSE 0 END) AS missing_duration_answered_calls,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds IS NOT NULL THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_answered,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'inbound' AND c.call_seconds IS NOT NULL THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_inbound_answered,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_direction = 'outbound' AND c.call_seconds IS NOT NULL THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_outbound_answered,
            SUM(CASE WHEN c.is_answered = 1 AND c.call_seconds > 0 THEN c.call_seconds ELSE 0 END) AS sum_call_seconds_positive_answered,
            SUM(CASE WHEN c.historical_eligibility_status = 'UNVERIFIED' THEN 1 ELSE 0 END) AS unverified_eligibility_rows,
            SUM(CASE WHEN l2.account_join_date IS NOT NULL AND DATE(c.call_at) < l2.account_join_date THEN 1 ELSE 0 END) AS pre_join_calls
          FROM ${callsTable} c
          INNER JOIN ${batchesTable} b
            ON b.account_id = c.account_id
           AND b.source_tenant = c.source_tenant
           AND b.id = c.batch_id
          LEFT JOIN ${ledgerTable} l2
            ON l2.account_id = c.account_id
           AND l2.source_tenant = c.source_tenant
           AND l2.id = c.employee_mapping_id
          WHERE c.account_id = ?
            AND c.source_tenant = ?
            AND c.validation_status = 'ACCEPTED'
            AND b.status = 'COMPLETED'
            AND c.call_at >= ?
            AND c.call_at < ?
            AND c.employee_mapping_id IS NOT NULL
          GROUP BY c.employee_mapping_id
        ) calls_agg ON calls_agg.employee_mapping_id = l.id
        LEFT JOIN (
          SELECT
            a.employee_mapping_id,
            COUNT(*) AS activity_rows,
            SUM(CASE WHEN a.status_raw = 'talking' THEN 1 ELSE 0 END) AS talking_activity_rows
          FROM ${activityTable} a
          INNER JOIN ${batchesTable} b
            ON b.account_id = a.account_id
           AND b.source_tenant = a.source_tenant
           AND b.id = a.batch_id
          WHERE a.account_id = ?
            AND a.source_tenant = ?
            AND a.validation_status = 'ACCEPTED'
            AND a.is_duplicate_source_row = 0
            AND b.status = 'COMPLETED'
            AND a.activity_at >= ?
            AND a.activity_at < ?
            AND a.employee_mapping_id IS NOT NULL
          GROUP BY a.employee_mapping_id
        ) act_agg ON act_agg.employee_mapping_id = l.id
        WHERE l.account_id = ?
          AND l.source_tenant = ?
        ORDER BY l.id ASC
        `,
        [sAcc, sTenant, startInclusive, endExclusive, sAcc, sTenant, startInclusive, endExclusive, sAcc, sTenant],
      );
      return rows;
    },

    async getDiagnosticAhtActivityAggregate(conn, scope, { startInclusive, endExclusive }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);

      const [allRows] = await conn.query(
        `
        SELECT
          SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'talking' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS all_talking_seconds,
          SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'hold' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS all_hold_seconds,
          SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'aftercallwork' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS all_acw_seconds,
          SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'wrapup' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS all_wrapup_seconds,
          SUM(CASE WHEN a.is_duplicate_source_row = 1 THEN 1 ELSE 0 END) AS excluded_duplicate_rows
        FROM ${activityTable} a
        INNER JOIN ${batchesTable} b
          ON b.account_id = a.account_id
         AND b.source_tenant = a.source_tenant
         AND b.id = a.batch_id
        WHERE a.account_id = ?
          AND a.source_tenant = ?
          AND a.validation_status = 'ACCEPTED'
          AND b.status = 'COMPLETED'
          AND a.activity_at >= ?
          AND a.activity_at < ?
        `,
        [sAcc, sTenant, startInclusive, endExclusive],
      );

      const [linkedRows] = await conn.query(
        `
        SELECT
          SUM(CASE WHEN c.is_answered = 1 THEN pre.talking_sec ELSE 0 END) AS linked_answered_talking_seconds,
          SUM(CASE WHEN c.is_answered = 1 THEN pre.hold_sec ELSE 0 END) AS linked_answered_hold_seconds,
          SUM(CASE WHEN c.is_answered = 1 THEN pre.acw_sec ELSE 0 END) AS linked_answered_acw_seconds,
          SUM(CASE WHEN c.is_answered = 1 THEN pre.wrapup_sec ELSE 0 END) AS linked_answered_wrapup_seconds,
          SUM(CASE WHEN c.is_answered = 1 THEN pre.same_agent_acw_sec ELSE 0 END) AS same_agent_linked_answered_acw_seconds,
          SUM(CASE WHEN c.is_answered = 1 THEN pre.same_agent_wrapup_sec ELSE 0 END) AS same_agent_linked_answered_wrapup_seconds,
          SUM(pre.cross_agent_rows) AS cross_agent_linked_rows
        FROM ${callsTable} c
        INNER JOIN ${batchesTable} cb
          ON cb.account_id = c.account_id
         AND cb.source_tenant = c.source_tenant
         AND cb.id = c.batch_id
        INNER JOIN (
          SELECT
            a.active_call_key,
            SUM(CASE WHEN a.status_raw = 'talking' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS talking_sec,
            SUM(CASE WHEN a.status_raw = 'hold' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS hold_sec,
            SUM(CASE WHEN a.status_raw = 'aftercallwork' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS acw_sec,
            SUM(CASE WHEN a.status_raw = 'wrapup' THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS wrapup_sec,
            SUM(CASE WHEN a.status_raw = 'aftercallwork' AND c2.agent_name_key = a.agent_name_key THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS same_agent_acw_sec,
            SUM(CASE WHEN a.status_raw = 'wrapup' AND c2.agent_name_key = a.agent_name_key THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS same_agent_wrapup_sec,
            SUM(CASE WHEN c2.agent_name_raw IS NOT NULL AND c2.agent_name_key <> a.agent_name_key THEN 1 ELSE 0 END) AS cross_agent_rows
          FROM ${activityTable} a
          INNER JOIN ${batchesTable} ab
            ON ab.account_id = a.account_id
           AND ab.source_tenant = a.source_tenant
           AND ab.id = a.batch_id
          INNER JOIN ${callsTable} c2
            ON c2.account_id = a.account_id
           AND c2.source_tenant = a.source_tenant
           AND c2.call_id = a.active_call_key
          WHERE a.account_id = ?
            AND a.source_tenant = ?
            AND a.validation_status = 'ACCEPTED'
            AND a.is_duplicate_source_row = 0
            AND ab.status = 'COMPLETED'
            AND a.active_call_key IS NOT NULL
          GROUP BY a.active_call_key
        ) pre ON pre.active_call_key = c.call_id
        WHERE c.account_id = ?
          AND c.source_tenant = ?
          AND c.validation_status = 'ACCEPTED'
          AND cb.status = 'COMPLETED'
          AND c.call_at >= ?
          AND c.call_at < ?
        `,
        [sAcc, sTenant, sAcc, sTenant, startInclusive, endExclusive],
      );

      return {
        ...(allRows[0] || {}),
        ...(linkedRows[0] || {}),
      };
    },

    async getCoverageMetadata(conn, scope, { startInclusive, endExclusive }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      const [rows] = await conn.query(
        `
        SELECT
          COUNT(*) AS completed_batches,
          COALESCE(SUM(expected_row_count), 0) AS expected_rows,
          SUM(CASE WHEN timezone_status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_timezone_batches,
          SUM(CASE WHEN timezone_status = 'UNVERIFIED' THEN 1 ELSE 0 END) AS unverified_timezone_batches,
          MIN(coverage_start_at) AS min_coverage_start,
          MAX(coverage_end_at) AS max_coverage_end
        FROM ${batchesTable}
        WHERE account_id = ?
          AND source_tenant = ?
          AND source_type = 'CALLS'
          AND status = 'COMPLETED'
          AND coverage_end_at > ?
          AND coverage_start_at < ?
        `,
        [sAcc, sTenant, startInclusive, endExclusive],
      );
      return rows[0] || null;
    },
  };
}
