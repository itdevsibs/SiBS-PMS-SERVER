import { medRecordsTable, scopeParams } from './medrecordsSql.js';
import { validateScope } from '../../services/imports/medrecords/medrecordsValidation.js';

/**
 * Read-only MySQL repository for MedRecords Agent Activity, LILO markers, Break/AUX,
 * and Agent State aggregations (Phase 3B.2 + Phase 3B.3C boundary-allocated durations).
 *
 * Cross-midnight boundary allocation:
 * - Event counts are attributed by origin timestamp (activity_at >= start AND activity_at < end).
 * - Duration totals allocate only the overlapping portion [MAX(activity_at, start), MIN(activity_at + duration, end))
 *   without mutating stored end_at values.
 * - status_raw = 'logoff' is ALWAYS excluded from active_state_seconds.
 */
export function createMedRecordsActivityRepository({ databaseName = 'pms_db' } = {}) {
  const activityTable = medRecordsTable(databaseName, 'medrecords_raw_agent_activity');
  const batchesTable = medRecordsTable(databaseName, 'medrecords_import_batches');
  const ledgerTable = medRecordsTable(databaseName, 'medrecords_employee_ledger');

  const ACT_END_EXPR = 'TIMESTAMPADD(MICROSECOND, ROUND(COALESCE(a.duration_seconds, 0) * 1000000), a.activity_at)';

  function buildAllocatedDurExpr(statusCondition = null) {
    const cond = statusCondition
      ? `a.is_duplicate_source_row = 0 AND ${statusCondition} AND a.duration_seconds > 0`
      : 'a.is_duplicate_source_row = 0 AND a.duration_seconds > 0';
    return `
      SUM(CASE
        WHEN ${cond} THEN
          GREATEST(0, TIMESTAMPDIFF(MICROSECOND, GREATEST(a.activity_at, ?), LEAST(${ACT_END_EXPR}, ?)) / 1000000)
        ELSE 0
      END)
    `;
  }

  function buildOverlapWhere(scope, { startInclusive, endExclusive, sibsId = null }) {
    const validated = validateScope(scope);
    const params = [
      ...scopeParams(validated),
      startInclusive,
      endExclusive,
      startInclusive,
    ];
    let where = `
      a.account_id = ?
      AND a.source_tenant = ?
      AND a.validation_status = 'ACCEPTED'
      AND b.status = 'COMPLETED'
      AND a.activity_at >= DATE_SUB(?, INTERVAL 14 DAY)
      AND a.activity_at < ?
      AND (
        a.activity_at >= ?
        OR ${ACT_END_EXPR} > ?
      )
    `;
    // Note: above uses startInclusive twice; push startInclusive again
    params.push(startInclusive);
    if (sibsId !== null && sibsId !== undefined && String(sibsId).trim() !== '') {
      where += ' AND a.sibs_id = ? ';
      params.push(String(sibsId).trim());
    }
    return { where, params };
  }

  function buildSelectAndParams(startInclusive, endExclusive) {
    // Each buildAllocatedDurExpr takes 2 params: [startInclusive, endExclusive]
    // Origin-window event counts take [startInclusive, endExclusive]
    const se = [startInclusive, endExclusive];
    const selectParams = [
      ...se, ...se, ...se, ...se, ...se, ...se, // non-dup, dup-cnt, dup-sec, active, logoff, avail-dur
      ...se, ...se, ...se, ...se, ...se, ...se, // avail-cnt, talk-dur, talk-cnt, ring-dur, ring-cnt, wrap-dur
      ...se, ...se, ...se, ...se, ...se, ...se, // wrap-cnt, acw-dur, acw-cnt, max-acw, dial-dur, dial-cnt
      ...se, ...se, ...se, ...se, ...se, ...se, // sb-dur, sb-cnt, lunch-dur, lunch-cnt, max-lunch, na-dur
      ...se, ...se, ...se, ...se, ...se, ...se, // na-cnt, hold-dur, hold-cnt, mtg-dur, mtg-cnt, trn-dur
      ...se, ...se, ...se, ...se, ...se,        // trn-cnt, login, logoffstart, logoff, unverified
    ];

    const sql = `
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS accepted_non_dup_rows,
      SUM(CASE WHEN a.is_duplicate_source_row = 1 AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS excluded_duplicate_rows,
      SUM(CASE WHEN a.is_duplicate_source_row = 1 AND a.activity_at >= ? AND a.activity_at < ? THEN COALESCE(a.duration_seconds, 0) ELSE 0 END) AS excluded_duplicate_seconds,

      ${buildAllocatedDurExpr("a.status_raw <> 'logoff'")} AS active_state_seconds,
      ${buildAllocatedDurExpr("a.status_raw = 'logoff'")} AS logoff_offline_gap_seconds,

      ${buildAllocatedDurExpr("a.status_raw = 'available'")} AS available_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'available' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS available_count,

      ${buildAllocatedDurExpr("a.status_raw = 'talking'")} AS talking_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'talking' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS talking_count,

      ${buildAllocatedDurExpr("a.status_raw = 'ringing'")} AS ringing_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'ringing' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS ringing_count,

      ${buildAllocatedDurExpr("a.status_raw = 'wrapup'")} AS wrapup_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'wrapup' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS wrapup_count,

      ${buildAllocatedDurExpr("a.status_raw = 'aftercallwork'")} AS aftercallwork_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'aftercallwork' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS aftercallwork_count,
      MAX(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'aftercallwork' AND a.activity_at >= ? AND a.activity_at < ? THEN a.duration_seconds ELSE NULL END) AS max_acw_seconds,

      ${buildAllocatedDurExpr("a.status_raw = 'dialing'")} AS dialing_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'dialing' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS dialing_count,

      ${buildAllocatedDurExpr("a.status_raw = 'shortbreak'")} AS shortbreak_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'shortbreak' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS shortbreak_count,

      ${buildAllocatedDurExpr("a.status_raw = 'lunch'")} AS lunch_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'lunch' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS lunch_count,
      MAX(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'lunch' AND a.activity_at >= ? AND a.activity_at < ? THEN a.duration_seconds ELSE NULL END) AS max_lunch_seconds,

      ${buildAllocatedDurExpr("a.status_raw = 'notanswering'")} AS notanswering_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'notanswering' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS notanswering_count,

      ${buildAllocatedDurExpr("a.status_raw = 'hold'")} AS hold_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'hold' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS hold_count,

      ${buildAllocatedDurExpr("a.status_raw = 'meeting'")} AS meeting_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'meeting' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS meeting_count,

      ${buildAllocatedDurExpr("a.status_raw = 'training'")} AS training_seconds,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'training' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS training_count,

      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'login' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS login_count,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'logoffstart' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS logoffstart_count,
      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.status_raw = 'logoff' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS logoff_count,

      SUM(CASE WHEN a.is_duplicate_source_row = 0 AND a.historical_eligibility_status = 'UNVERIFIED' AND a.activity_at >= ? AND a.activity_at < ? THEN 1 ELSE 0 END) AS unverified_eligibility_rows,
      MIN(a.activity_at) AS min_activity_at,
      MAX(a.activity_at) AS max_activity_at
    `;
    return { sql, selectParams };
  }

  return {
    async getActivityStateAggregate(conn, scope, periodBounds) {
      const { sql: selectSql, selectParams } = buildSelectAndParams(
        periodBounds.startInclusive,
        periodBounds.endExclusive,
      );
      const { where, params: whereParams } = buildOverlapWhere(scope, periodBounds);
      const [rows] = await conn.query(
        `
        SELECT ${selectSql}
        FROM ${activityTable} a
        INNER JOIN ${batchesTable} b
          ON b.account_id = a.account_id
         AND b.source_tenant = a.source_tenant
         AND b.id = a.batch_id
        WHERE ${where}
        `,
        [...selectParams, ...whereParams],
      );
      return rows[0] || null;
    },

    async getDailyActivityStateBreakdown(conn, scope, periodBounds) {
      const { where, params: whereParams } = buildOverlapWhere(scope, periodBounds);
      const [rows] = await conn.query(
        `
        SELECT
          a.activity_at,
          a.status_raw,
          a.duration_seconds,
          a.is_duplicate_source_row,
          a.historical_eligibility_status
        FROM ${activityTable} a
        INNER JOIN ${batchesTable} b
          ON b.account_id = a.account_id
         AND b.source_tenant = a.source_tenant
         AND b.id = a.batch_id
        WHERE ${where}
        ORDER BY a.activity_at ASC, a.id ASC
        `,
        whereParams,
      );

      const parseMs = (dt) => {
        if (dt instanceof Date) return dt.getTime();
        const s = String(dt || '').trim();
        if (!s) return NaN;
        return Date.parse(`${s.replace(' ', 'T')}Z`);
      };

      let slices = Array.isArray(periodBounds.daySlices) && periodBounds.daySlices.length > 0
        ? periodBounds.daySlices.map((s) => ({
            source_date: s.source_date,
            startMs: parseMs(s.startInclusive),
            endMs: parseMs(s.endExclusive),
          }))
        : null;

      if (!slices) {
        slices = [];
        const rangeStartMs = parseMs(periodBounds.startInclusive);
        const rangeEndMs = parseMs(periodBounds.endExclusive);
        if (Number.isFinite(rangeStartMs) && Number.isFinite(rangeEndMs) && rangeEndMs > rangeStartMs) {
          const cur = new Date(Date.UTC(
            new Date(rangeStartMs).getUTCFullYear(),
            new Date(rangeStartMs).getUTCMonth(),
            new Date(rangeStartMs).getUTCDate(),
          ));
          while (cur.getTime() < rangeEndMs) {
            const dayStr = cur.toISOString().slice(0, 10);
            const dayStartMs = Math.max(rangeStartMs, cur.getTime());
            cur.setUTCDate(cur.getUTCDate() + 1);
            const dayEndMs = Math.min(rangeEndMs, cur.getTime());
            if (dayEndMs > dayStartMs) {
              slices.push({ source_date: dayStr, startMs: dayStartMs, endMs: dayEndMs });
            }
          }
        }
      }

      const accByDay = slices.map((s) => ({
        source_date: s.source_date,
        startMs: s.startMs,
        endMs: s.endMs,
        accepted_non_dup_rows: 0,
        excluded_duplicate_rows: 0,
        excluded_duplicate_seconds: 0,
        active_state_seconds: 0,
        logoff_offline_gap_seconds: 0,
        available_seconds: 0,
        talking_seconds: 0,
        ringing_seconds: 0,
        wrapup_seconds: 0,
        aftercallwork_seconds: 0,
        max_acw_seconds: null,
        dialing_seconds: 0,
        shortbreak_seconds: 0,
        shortbreak_count: 0,
        lunch_seconds: 0,
        lunch_count: 0,
        max_lunch_seconds: null,
        notanswering_seconds: 0,
        hold_seconds: 0,
        meeting_seconds: 0,
        training_seconds: 0,
        unverified_eligibility_rows: 0,
        min_activity_at: null,
        max_activity_at: null,
      }));

      const STATE_FIELD_MAP = {
        available: 'available_seconds',
        talking: 'talking_seconds',
        ringing: 'ringing_seconds',
        wrapup: 'wrapup_seconds',
        aftercallwork: 'aftercallwork_seconds',
        dialing: 'dialing_seconds',
        shortbreak: 'shortbreak_seconds',
        lunch: 'lunch_seconds',
        notanswering: 'notanswering_seconds',
        hold: 'hold_seconds',
        meeting: 'meeting_seconds',
        training: 'training_seconds',
      };

      for (const row of rows) {
        const actStartMs = parseMs(row.activity_at);
        if (!Number.isFinite(actStartMs)) continue;
        const durSec = Number(row.duration_seconds ?? 0);
        const durMs = durSec > 0 ? Math.round(durSec * 1000) : 0;
        const actEndMs = actStartMs + durMs;
        const isDup = Number(row.is_duplicate_source_row) === 1;
        const status = row.status_raw;
        const actStr = row.activity_at instanceof Date
          ? row.activity_at.toISOString().slice(0, 19).replace('T', ' ')
          : String(row.activity_at);

        for (const day of accByDay) {
          const inOriginWindow = actStartMs >= day.startMs && actStartMs < day.endMs;
          const overlapMs = durMs > 0
            ? Math.max(0, Math.min(actEndMs, day.endMs) - Math.max(actStartMs, day.startMs))
            : 0;

          if (!inOriginWindow && overlapMs <= 0) continue;

          if (inOriginWindow) {
            if (!day.min_activity_at || actStr < day.min_activity_at) day.min_activity_at = actStr;
            if (!day.max_activity_at || actStr > day.max_activity_at) day.max_activity_at = actStr;

            if (isDup) {
              day.excluded_duplicate_rows += 1;
              day.excluded_duplicate_seconds += durSec;
            } else {
              day.accepted_non_dup_rows += 1;
              if (row.historical_eligibility_status === 'UNVERIFIED') {
                day.unverified_eligibility_rows += 1;
              }
              if (status === 'shortbreak') day.shortbreak_count += 1;
              if (status === 'lunch') {
                day.lunch_count += 1;
                if (row.duration_seconds !== null && row.duration_seconds !== undefined) {
                  day.max_lunch_seconds = day.max_lunch_seconds === null ? durSec : Math.max(day.max_lunch_seconds, durSec);
                }
              }
              if (status === 'aftercallwork' && row.duration_seconds !== null && row.duration_seconds !== undefined) {
                day.max_acw_seconds = day.max_acw_seconds === null ? durSec : Math.max(day.max_acw_seconds, durSec);
              }
            }
          }

          if (!isDup && overlapMs > 0) {
            const overlapSec = overlapMs / 1000;
            if (status === 'logoff') {
              day.logoff_offline_gap_seconds += overlapSec;
            } else {
              day.active_state_seconds += overlapSec;
            }
            const field = STATE_FIELD_MAP[status];
            if (field) {
              day[field] += overlapSec;
            }
          }
        }
      }

      return accByDay
        .filter((d) =>
          d.accepted_non_dup_rows > 0
          || d.excluded_duplicate_rows > 0
          || d.active_state_seconds > 0
          || d.logoff_offline_gap_seconds > 0,
        )
        .map(({ startMs: _s, endMs: _e, ...rest }) => rest);
    },

    async getEmployeeActivityStateBreakdown(conn, scope, { startInclusive, endExclusive }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      const { sql: selectSql, selectParams } = buildSelectAndParams(startInclusive, endExclusive);
      const { where, params: whereParams } = buildOverlapWhere(scope, { startInclusive, endExclusive });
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
          COALESCE(act_agg.accepted_non_dup_rows, 0) AS accepted_non_dup_rows,
          COALESCE(act_agg.excluded_duplicate_rows, 0) AS excluded_duplicate_rows,
          COALESCE(act_agg.excluded_duplicate_seconds, 0) AS excluded_duplicate_seconds,
          COALESCE(act_agg.active_state_seconds, 0) AS active_state_seconds,
          COALESCE(act_agg.logoff_offline_gap_seconds, 0) AS logoff_offline_gap_seconds,
          COALESCE(act_agg.available_seconds, 0) AS available_seconds,
          COALESCE(act_agg.available_count, 0) AS available_count,
          COALESCE(act_agg.talking_seconds, 0) AS talking_seconds,
          COALESCE(act_agg.talking_count, 0) AS talking_count,
          COALESCE(act_agg.ringing_seconds, 0) AS ringing_seconds,
          COALESCE(act_agg.ringing_count, 0) AS ringing_count,
          COALESCE(act_agg.wrapup_seconds, 0) AS wrapup_seconds,
          COALESCE(act_agg.wrapup_count, 0) AS wrapup_count,
          COALESCE(act_agg.aftercallwork_seconds, 0) AS aftercallwork_seconds,
          COALESCE(act_agg.aftercallwork_count, 0) AS aftercallwork_count,
          act_agg.max_acw_seconds,
          COALESCE(act_agg.dialing_seconds, 0) AS dialing_seconds,
          COALESCE(act_agg.dialing_count, 0) AS dialing_count,
          COALESCE(act_agg.shortbreak_seconds, 0) AS shortbreak_seconds,
          COALESCE(act_agg.shortbreak_count, 0) AS shortbreak_count,
          COALESCE(act_agg.lunch_seconds, 0) AS lunch_seconds,
          COALESCE(act_agg.lunch_count, 0) AS lunch_count,
          act_agg.max_lunch_seconds,
          COALESCE(act_agg.notanswering_seconds, 0) AS notanswering_seconds,
          COALESCE(act_agg.notanswering_count, 0) AS notanswering_count,
          COALESCE(act_agg.hold_seconds, 0) AS hold_seconds,
          COALESCE(act_agg.hold_count, 0) AS hold_count,
          COALESCE(act_agg.meeting_seconds, 0) AS meeting_seconds,
          COALESCE(act_agg.meeting_count, 0) AS meeting_count,
          COALESCE(act_agg.training_seconds, 0) AS training_seconds,
          COALESCE(act_agg.training_count, 0) AS training_count,
          COALESCE(act_agg.login_count, 0) AS login_count,
          COALESCE(act_agg.logoffstart_count, 0) AS logoffstart_count,
          COALESCE(act_agg.logoff_count, 0) AS logoff_count,
          COALESCE(act_agg.unverified_eligibility_rows, 0) AS unverified_eligibility_rows,
          COALESCE(act_agg.pre_join_activity_rows, 0) AS pre_join_activity_rows
        FROM ${ledgerTable} l
        LEFT JOIN (
          SELECT
            a.employee_mapping_id,
            ${selectSql},
            SUM(CASE WHEN l2.account_join_date IS NOT NULL AND DATE(a.activity_at) < l2.account_join_date THEN 1 ELSE 0 END) AS pre_join_activity_rows
          FROM ${activityTable} a
          INNER JOIN ${batchesTable} b
            ON b.account_id = a.account_id
           AND b.source_tenant = a.source_tenant
           AND b.id = a.batch_id
          LEFT JOIN ${ledgerTable} l2
            ON l2.account_id = a.account_id
           AND l2.source_tenant = a.source_tenant
           AND l2.id = a.employee_mapping_id
          WHERE ${where}
            AND a.employee_mapping_id IS NOT NULL
          GROUP BY a.employee_mapping_id
        ) act_agg ON act_agg.employee_mapping_id = l.id
        WHERE l.account_id = ?
          AND l.source_tenant = ?
        ORDER BY l.id ASC
        `,
        [...selectParams, ...whereParams, sAcc, sTenant],
      );
      return rows;
    },

    /**
     * Fetches LILO marker events with a 7-day boundary lookback/lookahead so cross-midnight
     * or period-spanning sessions can be reconstructed completely before allocating overlap.
     */
    async getLiloMarkerEvents(conn, scope, { startInclusive, endExclusive, sibsId = null }) {
      const validated = validateScope(scope);
      const params = [...scopeParams(validated), startInclusive, endExclusive];
      let where = `
        a.account_id = ?
        AND a.source_tenant = ?
        AND a.validation_status = 'ACCEPTED'
        AND b.status = 'COMPLETED'
        AND a.is_duplicate_source_row = 0
        AND a.status_raw IN ('login', 'logoffstart', 'logoff')
        AND a.activity_at >= DATE_SUB(?, INTERVAL 7 DAY)
        AND a.activity_at < DATE_ADD(?, INTERVAL 7 DAY)
      `;
      if (sibsId !== null && sibsId !== undefined && String(sibsId).trim() !== '') {
        where += ' AND a.sibs_id = ? ';
        params.push(String(sibsId).trim());
      }
      const [rows] = await conn.query(
        `
        SELECT
          a.id,
          a.sibs_id,
          a.employee_mapping_id,
          a.agent_name_raw,
          a.activity_at,
          a.status_raw,
          a.duration_seconds
        FROM ${activityTable} a
        INNER JOIN ${batchesTable} b
          ON b.account_id = a.account_id
         AND b.source_tenant = a.source_tenant
         AND b.id = a.batch_id
        WHERE ${where}
        ORDER BY a.sibs_id ASC, a.activity_at ASC, a.id ASC
        `,
        params,
      );
      return rows;
    },

    async getActivityCoverageMetadata(conn, scope, { startInclusive, endExclusive }) {
      const validated = validateScope(scope);
      const [sAcc, sTenant] = scopeParams(validated);
      const [rows] = await conn.query(
        `
        SELECT
          COUNT(*) AS completed_batches,
          COALESCE(SUM(expected_row_count), 0) AS expected_rows,
          SUM(CASE WHEN timezone_status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_timezone_batches,
          SUM(CASE WHEN timezone_status = 'UNVERIFIED' THEN 1 ELSE 0 END) AS unverified_timezone_batches
        FROM ${batchesTable}
        WHERE account_id = ?
          AND source_tenant = ?
          AND source_type = 'AGENT_ACTIVITY'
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
