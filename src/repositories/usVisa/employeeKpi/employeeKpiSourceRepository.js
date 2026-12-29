// Phase 2: read-only source evidence. No dashboard query or importer is changed.
// The caller supplies an existing read-only transaction and the trusted table map.
const completed = "b.status IN ('COMPLETED','COMPLETED_WITH_ERRORS')";
const matched = (alias, mapping = 'mapping_status', id = 'sibs_id') =>
  `UPPER(TRIM(${alias}.${mapping})) = 'MATCHED' AND NULLIF(TRIM(${alias}.${id}), '') IS NOT NULL`;
const uid = (col) => `CASE WHEN UPPER(LEFT(TRIM(${col}),4))='SIB-' THEN UPPER(TRIM(SUBSTRING(TRIM(${col}),5))) ELSE UPPER(TRIM(${col})) END`;
const fields = [ 'answered_sessions','talking_seconds','hold_seconds','after_call_seconds','wrapup_seconds','available_idle_seconds','ringing_seconds','break_seconds','mandatory_training_seconds','in_training_seconds','one_on_one_seconds','team_meeting_seconds' ];
const stats = (alias, cols) => cols.map(c => `SUM(CASE WHEN ${alias}.${c} >= 0 THEN ${alias}.${c} END) AS ${c}, COUNT(CASE WHEN ${alias}.${c} >= 0 THEN 1 END) AS ${c}_valid`).join(',\n');
const placeholders = ids => ids.map(() => '?').join(',');
// Trusted runtime population only; legacy audits omit the employee filter.
const employeeScope=(col,ids)=>ids?.length?` AND ${uid(col)} IN (${placeholders(ids)})`:'';


export function createEmployeeKpiSourceRepository(conn, t, emailVersionsTable) {
  const query = async (sql, args) => (await conn.query(sql, args))[0];
  return {
    async candidates({from, end}) {
      return query(`SELECT b.id, p.profile_code, b.source_system, b.status, b.report_date_from, b.report_date_to, b.valid_rows, b.invalid_rows, b.duplicate_rows
        FROM ${t.usVisaImportBatches} b JOIN ${t.usVisaImportProfiles} p ON p.id=b.import_profile_id
        WHERE ${completed} AND (UPPER(p.profile_code) LIKE '%AGENT_OCCUPANCY%' OR UPPER(p.profile_code) LIKE '%AGENT_PERFORMANCE%')
        AND ((b.report_date_from < ? AND b.report_date_to >= ?) OR b.report_date_from IS NULL OR b.report_date_to IS NULL)
        ORDER BY p.profile_code,b.id`, [end,from]);
    },
    async roster({from, last}) {
      return query(`SELECT ${uid('l.sibs_id')} AS employee_uid,l.task_order AS task_order_raw,l.organizational_role,l.status,l.kronos_membership_status,l.kronos_user_status,
        l.us_visa_join_date,l.us_visa_departure_date FROM ${t.usVisaEmployeeLedger} l
        WHERE NULLIF(TRIM(l.sibs_id),'') IS NOT NULL AND l.organizational_role='AGENT'
        AND (l.us_visa_join_date IS NULL OR l.us_visa_join_date <= ?) AND (l.us_visa_departure_date IS NULL OR l.us_visa_departure_date >= ?)
        ORDER BY employee_uid`, [last,from]);
    },
    async occupancy({from,end,employeeIds},ids) {
      if (!ids.length) return [];
      // Keep undated and partial period rows for diagnostics, not for totals.
      return query(`SELECT ${uid('a.sibs_id')} AS employee_uid,a.source_system,a.batch_id,a.data_grain,a.task_order_id,
        CASE WHEN a.data_grain='AGENT_OCCUPANCY_PERIOD' THEN a.report_date_from ELSE a.production_date END AS coverage_from,
        CASE WHEN a.data_grain='AGENT_OCCUPANCY_PERIOD' THEN a.report_date_to ELSE a.production_date END AS coverage_to,
        COUNT(*) AS row_count, ${stats('a',fields)}
        FROM ${t.usVisaRawAgentOccupancy} a JOIN ${t.usVisaImportBatches} b ON b.id=a.batch_id
        JOIN ${t.usVisaRawImportRows} r ON r.id=a.raw_import_row_id AND r.batch_id=a.batch_id
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID') AND ${matched('a')} AND a.source_system=b.source_system AND NULLIF(TRIM(a.task_order_id),'') IS NOT NULL AND a.batch_id IN (${placeholders(ids)})
        AND ((a.data_grain='AGENT_OCCUPANCY_PERIOD' AND ((a.report_date_from < ? AND a.report_date_to >= ?) OR a.report_date_from IS NULL OR a.report_date_to IS NULL)) OR (COALESCE(a.data_grain,'')<>'AGENT_OCCUPANCY_PERIOD' AND ((a.production_date >= ? AND a.production_date < ?) OR a.production_date IS NULL)))${employeeScope('a.sibs_id',employeeIds)}
        GROUP BY employee_uid,a.source_system,a.batch_id,a.data_grain,a.task_order_id,coverage_from,coverage_to`, [...ids,end,from,from,end,...(employeeIds??[])]);
    },
    async performance({from,end,employeeIds},ids) {
      if (!ids.length) return [];
      return query(`SELECT ${uid('a.sibs_id')} AS employee_uid,a.source_system,a.batch_id,a.reporting_grain AS data_grain,
        a.period_start AS coverage_from,a.period_end AS coverage_to,a.data_quality_status,
        COUNT(*) AS row_count,${stats('a',['answered_calls','total_handling_seconds'])}
        FROM ${t.usVisaRawAgentPerformanceBySkill} a JOIN ${t.usVisaImportBatches} b ON b.id=a.batch_id
        JOIN ${t.usVisaRawImportRows} r ON r.id=a.raw_import_row_id AND r.batch_id=a.batch_id
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID') AND ${matched('a')} AND a.source_system=b.source_system AND a.ingestion_status='ACCEPTED' AND a.batch_id IN (${placeholders(ids)})
        AND ((a.period_start < ? AND a.period_end >= ?) OR a.period_start IS NULL OR a.period_end IS NULL)${employeeScope('a.sibs_id',employeeIds)}
        GROUP BY employee_uid,a.source_system,a.batch_id,a.reporting_grain,a.period_start,a.period_end,a.data_quality_status`, [...ids,end,from,...(employeeIds??[])]);
    },
    async activity({from,end,employeeIds}) {
      // Keep interval-level evidence until overlap validation; grouping by status
      // first would hide duplicate/overlapping intervals and actual source dates.
      return query(`SELECT ${uid('a.sibs_id')} AS employee_uid,a.source_system,a.status_raw,a.interval_role,a.data_quality_status,
        a.id,a.batch_id,a.production_date,a.start_at,a.end_at,a.duration_seconds,a.source_timezone,b.total_rows AS batch_total_rows
        FROM ${t.usVisaRawAgentActivity} a JOIN ${t.usVisaImportBatches} b ON b.id=a.batch_id
        JOIN ${t.usVisaRawImportRows} r ON r.id=a.raw_import_row_id AND r.batch_id=a.batch_id
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID') AND ${matched('a')} AND a.source_system=b.source_system AND a.source_system='HERODASH' AND a.ingestion_status='ACCEPTED'
        AND a.production_date>=? AND a.production_date<?${employeeScope('a.sibs_id',employeeIds)}
        ORDER BY employee_uid,a.start_at,a.end_at,a.id`, [from,end,...(employeeIds??[])]);
    },
    async documented({from,end,employeeIds,byDay=false}) {
      return query(`SELECT ${uid('d.sibs_id')} AS employee_uid,d.batch_id,d.source_date_basis, ${byDay?"DATE_FORMAT(d.production_date, '%Y-%m-%d') AS production_date,":""} COUNT(*) AS row_count,
        SUM(CASE WHEN d.aht_eligible=1 AND d.call_duration_seconds>0 THEN 1 ELSE 0 END) AS eligible_calls,
        SUM(CASE WHEN d.aht_eligible=1 AND d.call_duration_seconds>0 THEN d.call_duration_seconds END) AS handling_seconds,
        COUNT(DISTINCT CASE WHEN d.aht_eligible=1 AND d.call_duration_seconds>0 THEN d.crm_call_log_id END) AS distinct_crm_ids
        FROM ${t.usVisaRawDocumentedCalls} d JOIN ${t.usVisaImportBatches} b ON b.id=d.batch_id
        JOIN ${t.usVisaRawImportRows} r ON r.id=d.raw_import_row_id AND r.batch_id=d.batch_id
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID') AND ${matched('d')} AND d.production_date>=? AND d.production_date<?${employeeScope('d.sibs_id',employeeIds)}
        GROUP BY employee_uid,d.batch_id,d.source_date_basis${byDay?",DATE_FORMAT(d.production_date, '%Y-%m-%d')":""}`, [from,end,...(employeeIds??[])]);
    },
    async emails({from,end}) {
      // Each CRM case has one canonical row. Historical observations come
      // from its original surviving raw evidence and accepted UPDATE events;
      // full previous/new snapshots are no longer written or required.
      const sourceModified=`JSON_UNQUOTE(JSON_EXTRACT(r.row_json,'$."(Do Not Modify) Modified On"'))`;
      const rawModified=`COALESCE(
        STR_TO_DATE(REPLACE(LEFT(${sourceModified},19),'T',' '),'%Y-%m-%d %H:%i:%s'),
        STR_TO_DATE(${sourceModified},'%m/%d/%Y %h:%i:%s %p'),
        STR_TO_DATE(${sourceModified},'%m/%d/%Y %H:%i:%s'))`;
      const jsonField=(field)=>`COALESCE(
        NULLIF(JSON_UNQUOTE(JSON_EXTRACT(v.new_state_json,'$.attribution.${field}')),'null'),
        NULLIF(JSON_UNQUOTE(JSON_EXTRACT(v.new_state_json,'$.${field}')),'null'),e.${field})`;
      const current=await query(`SELECT e.source_case_id,e.source_modified_on,e.modified_by_sibs_id,
        e.modified_by_mapping_status,e.batch_id FROM ${t.usVisaRawEmailCases} e
        JOIN ${t.usVisaImportBatches} b ON b.id=e.batch_id
        WHERE ${completed} AND e.source_modified_on>=? AND e.source_modified_on<?`,[from,end]);
      const observed=await query(`SELECT e.source_case_id,${rawModified} AS source_modified_on,
        COALESCE(mr.resolved_sibs_id,e.modified_by_sibs_id) AS modified_by_sibs_id,
        COALESCE(mr.resolved_mapping_status,e.modified_by_mapping_status) AS modified_by_mapping_status,
        r.batch_id
        FROM ${t.usVisaRawEmailCases} e
        JOIN ${t.usVisaRawImportRows} r ON r.id=e.raw_import_row_id AND r.batch_id=e.batch_id
        JOIN ${t.usVisaImportBatches} b ON b.id=r.batch_id
        LEFT JOIN ${t.usVisaEmployeeMappingResolutions} mr ON mr.batch_id=r.batch_id
          AND mr.raw_import_row_id=r.id AND mr.reversed_at IS NULL
          AND mr.canonical_domain='usVisaRawEmailCases' AND mr.email_version_id IS NULL
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID','DUPLICATE')
          AND ${rawModified}>=? AND ${rawModified}<?
        UNION ALL
        SELECT v.source_case_id,v.source_modified_on,
          COALESCE(mr.resolved_sibs_id,${jsonField('modified_by_sibs_id')}) AS modified_by_sibs_id,
          COALESCE(mr.resolved_mapping_status,${jsonField('modified_by_mapping_status')}) AS modified_by_mapping_status,
          v.batch_id
        FROM ${emailVersionsTable} v
        JOIN ${t.usVisaRawEmailCases} e ON e.id=v.email_case_id
        JOIN ${t.usVisaImportBatches} b ON b.id=v.batch_id
        LEFT JOIN ${t.usVisaEmployeeMappingResolutions} mr ON mr.email_version_id=v.id
          AND mr.reversed_at IS NULL AND mr.canonical_domain='usVisaRawEmailCases'
        WHERE ${completed} AND v.new_state_json IS NOT NULL
          AND v.source_modified_on>=? AND v.source_modified_on<?`,[from,end,from,end]);
      return {current,observed};
    },

    async chats({from,end,employeeIds,byDay=false}) {
      return query(`SELECT ${uid('c.sibs_id')} AS employee_uid,c.id,c.batch_id,c.source_system,c.source_chat_id,${byDay?"DATE_FORMAT(c.production_date, '%Y-%m-%d') AS production_date,":""}c.duration_seconds,c.start_at,c.end_at,c.adjusted_chat_seconds
        FROM ${t.usVisaRawChats} c JOIN ${t.usVisaImportBatches} b ON b.id=c.batch_id
        JOIN ${t.usVisaRawImportRows} r ON r.id=c.raw_import_row_id AND r.batch_id=c.batch_id
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID') AND ${matched('c')} AND c.production_date>=? AND c.production_date<?${employeeScope('c.sibs_id',employeeIds)}
        ORDER BY employee_uid,c.source_system,c.start_at,c.id`,[from,end,...(employeeIds??[])]);
    },
    async quality({from,end,employeeIds,byDay=false}) {
      return query(`SELECT ${uid('q.sibs_id')} AS employee_uid,q.batch_id,q.task_order_id,${byDay?"DATE_FORMAT(q.transaction_date, '%Y-%m-%d') AS production_date,":""}COUNT(*) AS row_count,
        COUNT(CASE WHEN q.total_audit_score BETWEEN 0 AND 1 THEN 1 END) AS valid_scores,
        SUM(CASE WHEN q.total_audit_score BETWEEN 0 AND 1 THEN q.total_audit_score END) AS score_sum,
        SUM(CASE WHEN NULLIF(TRIM(q.call_case_id),'') IS NULL THEN 1 ELSE 0 END) AS missing_call_case_id
        FROM ${t.usVisaQualityAudits} q JOIN ${t.usVisaImportBatches} b ON b.id=q.batch_id
        JOIN ${t.usVisaRawImportRows} r ON r.id=q.raw_import_row_id AND r.batch_id=q.batch_id
        WHERE ${completed} AND r.validation_status IN ('PROCESSED','VALID','WARNING') AND ${matched('q','employee_mapping_status')} AND q.transaction_date>=? AND q.transaction_date<?${employeeScope('q.sibs_id',employeeIds)}
        GROUP BY employee_uid,q.batch_id,q.task_order_id${byDay?",DATE_FORMAT(q.transaction_date, '%Y-%m-%d')":""}`,[from,end,...(employeeIds??[])]);
    },
  };
}
