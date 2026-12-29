import {createImportHistoryLog} from "../../shared/importHistoryRepository.js";
import { unresolvedIssue } from "./usVisaImportErrorRepository.js";
import { invalidateEmployeeKpiCache } from "../../../services/cache/employeeKpiCacheService.js";
import {emailCaseIdentityHash,reconstructEmailCaseFromSources} from "../../../services/imports/usVisa/emailRawData/emailCaseEvidence.js";
// Persists US VISA import batch lifecycle records in the PMS database.
import crypto from "crypto";

import { pmsDb, pmsTables, kronosTables, dbTable, PMS_DB_NAME } from "../../../config/db.js";

export const US_VISA_BATCH_STATUSES = {
  UPLOADED: "UPLOADED",
  VALIDATING: "VALIDATING",
  IMPORTING: "IMPORTING",
  COMPLETED: "COMPLETED",
  COMPLETED_WITH_ERRORS: "COMPLETED_WITH_ERRORS",
  FAILED: "FAILED",
  DUPLICATE: "DUPLICATE",
};

const SUCCESSFUL_IMPORT_STATUSES = [
  US_VISA_BATCH_STATUSES.COMPLETED,
  US_VISA_BATCH_STATUSES.COMPLETED_WITH_ERRORS,
];

const US_VISA_ACCOUNT_NAME = "US VISA";

const EMPTY_IMPORT_SUMMARY = Object.freeze({
  totalUploads: 0,
  uploadsWithIssues: 0,
  totalRows: 0,
  validRows: 0,
  invalidRows: 0,
  duplicateRows: 0,
  warningRows: 0,
  infoRows: 0,
  mappingRows: 0,
  unmappedRows: 0,
  unassignedTaskOrderRows: 0,
});

function normalizeAccountFilter(value) {
  const normalized = String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();

  if (!normalized || normalized === "ALL ACCOUNTS") {
    return null;
  }

  return normalized;
}

const BATCH_CODE_RETRY_LIMIT = 10;

function toNullableValue(value) {
  return value === undefined || value === "" ? null : value;
}

function toInteger(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function formatBatchDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const getPart = (type) => parts.find((part) => part.type === type)?.value;

  return `${getPart("year")}${getPart("month")}${getPart("day")}`;
}

export function generateUsVisaBatchCode(date = new Date()) {
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();

  return `USV-IMP-${formatBatchDate(date)}-${suffix}`;
}

const US_VISA_DB_TIMEZONE = "+08:00";

async function queryUsVisa(sql, params = []) {
  const connection = await pmsDb.getConnection();

  try {
    await connection.query("SET time_zone = ?", [US_VISA_DB_TIMEZONE]);

    return connection.query(sql, params);
  } finally {
    connection.release();
  }
}

const US_VISA_LOCALE_TIMEZONE = "Asia/Singapore";
const batchTimeFormatter = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: US_VISA_LOCALE_TIMEZONE,
});

function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "string") {
    const raw = value.trim();
    if (!raw) return null;
    const normalized =
      raw.includes("Z") || raw.includes("+")
        ? raw
        : `${raw.replace(" ", "T")}+08:00`;
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function mapBatchRow(row) {
  if (!row) return null;

  const createdAt = toDate(row.created_at);
  const updatedAt = toDate(row.updated_at);
  const completedAt = toDate(row.completed_at);
  const processingStartedAt = toDate(row.processing_started_at);

  return {
    id: row.id,
    batchCode: row.batch_code,
    importProfileId: row.import_profile_id,
    importProfileCode: row.import_profile_code,
    importProfileName: row.import_profile_name,
    sourceSystem: row.source_system,
    taskOrderId: row.task_order_id,
    sourceFilename: row.source_filename,
    storedFilename: row.stored_filename,
    storedPath: row.stored_path,
    fileHash: row.file_hash,
    fileSize: row.file_size,
    reportDateFrom: row.report_date_from,
    reportDateTo: row.report_date_to,
    importNote: row.import_note ?? null,
    uploadedBy: row.uploaded_by,
    uploaderName: row.uploader_name || null,
    uploaderEmpId: row.uploader_emp_id || row.uploaded_by || null,
    status: row.status,
    totalRows: row.total_rows,
    validRows: row.valid_rows,
    invalidRows: row.invalid_rows,
    duplicateRows: row.duplicate_rows,
    warningRows: row.warning_rows,
    infoRows: row.info_rows || 0,
    errorMessage: row.error_message,
    processingStartedAt: processingStartedAt
      ? processingStartedAt.toISOString()
      : null,
    completedAt: completedAt ? completedAt.toISOString() : null,
    createdAt: createdAt ? createdAt.toISOString() : null,
    updatedAt: updatedAt ? updatedAt.toISOString() : null,
    formattedTime: createdAt ? batchTimeFormatter.format(createdAt) : null,
  };
}

function isBatchCodeCollision(error) {
  return (
    error?.code === "ER_DUP_ENTRY" &&
    String(error?.message || "").includes(
      "uq_us_visa_import_batches_batch_code",
    )
  );
}

async function updateBatchFields(batchId, fields, historyEntry = null) {
  const entries = Object.entries(fields).filter(
    ([, value]) => value !== undefined,
  );

  if (!entries.length) {
    return getBatchById(batchId);
  }

  const setSql = entries.map(([column]) => `${column} = ?`).join(", ");
  const values = entries.map(([, value]) => value);

  const sql=`UPDATE ${pmsTables.usVisaImportBatches} SET ${setSql} WHERE id = ?`;
  if (historyEntry) {
    const connection=await pmsDb.getConnection();
    try {
      await connection.query("SET time_zone = '+08:00'");
      await connection.beginTransaction();
      const [result]=await connection.query(`${sql} AND status = ?`,[...values,batchId,US_VISA_BATCH_STATUSES.IMPORTING]);
      if(result.affectedRows!==1) throw new Error("Import batch completion was not applied.");
      await createImportHistoryLog(historyEntry,connection);
      const completedBatch=await getBatchById(batchId,connection);
      if(!completedBatch) throw new Error("Completed import batch could not be retrieved.");
      await connection.commit();
      return completedBatch;
    } catch(error){await connection.rollback();throw error;} finally{connection.release();}
  } else {
    await queryUsVisa(sql,[...values,batchId]);
  }

  return getBatchById(batchId);
}

export async function getBatchById(batchId, connection = null) {
  const query=connection ? connection.query.bind(connection) : queryUsVisa;
  const [rows] = await query(
    `
      SELECT
        b.*,
        p.profile_code AS import_profile_code,
        p.profile_name AS import_profile_name,
        COALESCE(e.gy_emp_fullname, u.gy_full_name) AS uploader_name,
        COALESCE(e.gy_emp_code, u.gy_user_code, b.uploaded_by) AS uploader_emp_id
      FROM ${pmsTables.usVisaImportBatches} b
      LEFT JOIN ${pmsTables.usVisaImportProfiles} p
        ON p.id = b.import_profile_id
      LEFT JOIN ${kronosTables.user} u
        ON (u.gy_user_code = b.uploaded_by OR CAST(u.gy_user_id AS CHAR) = CAST(b.uploaded_by AS CHAR))
      LEFT JOIN ${kronosTables.employee} e
        ON (e.gy_emp_code = b.uploaded_by OR e.gy_emp_code = u.gy_user_code OR CAST(e.gy_emp_id AS CHAR) = CAST(b.uploaded_by AS CHAR))
      WHERE b.id = ?
      LIMIT 1
    `,
    [batchId],
  );

  return mapBatchRow(rows[0]);
}

export async function findBatchByIdOrCode(identifier) {
  const cleanIdentifier =
    typeof identifier === "string" && identifier.startsWith("batch-")
      ? identifier.replace("batch-", "")
      : identifier;

  const [rows] = await queryUsVisa(
    `
      SELECT
        b.*,
        p.profile_code AS import_profile_code,
        p.profile_name AS import_profile_name,
        COALESCE(e.gy_emp_fullname, u.gy_full_name) AS uploader_name,
        COALESCE(e.gy_emp_code, u.gy_user_code, b.uploaded_by) AS uploader_emp_id
      FROM ${pmsTables.usVisaImportBatches} b
      LEFT JOIN ${pmsTables.usVisaImportProfiles} p
        ON p.id = b.import_profile_id
      LEFT JOIN ${kronosTables.user} u
        ON (u.gy_user_code = b.uploaded_by OR CAST(u.gy_user_id AS CHAR) = CAST(b.uploaded_by AS CHAR))
      LEFT JOIN ${kronosTables.employee} e
        ON (e.gy_emp_code = b.uploaded_by OR e.gy_emp_code = u.gy_user_code OR CAST(e.gy_emp_id AS CHAR) = CAST(b.uploaded_by AS CHAR))
      WHERE b.id = ? OR b.batch_code = ?
      LIMIT 1
    `,
    [cleanIdentifier, cleanIdentifier],
  );

  return mapBatchRow(rows[0]);
}

// Email canonical cases are reconstructible projections of surviving raw uploads.
// Changesets are evidence of updates, not the source of truth for restoration.
const EMAIL_REBUILD_COLUMNS = [
  'batch_id','raw_import_row_id','import_profile_id','source_row_number',
  'source_row_checksum','source_modified_on','status','case_age','resolution_date',
  'escalated_on','owner_raw','modified_by_raw','created_on','case_number',
  'description_json','country_region','source_content_hash',
];
const EMAIL_SOURCE_BATCH_STATUSES = [US_VISA_BATCH_STATUSES.COMPLETED,US_VISA_BATCH_STATUSES.COMPLETED_WITH_ERRORS];
const emailEvidenceKey = '"(Do Not Modify) Case"';
const emailJsonCase = alias => `LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(${alias}.row_json, '$.${emailEvidenceKey}'))))`;
function emailFieldValue(col,value) {
  return col==='description_json' && value != null && typeof value !== 'string'
    ? JSON.stringify(value) : value ?? null;
}
async function loadSurvivingEmailSources(connection,caseIds,batchId) {
  const found=new Map();
  const hashes=caseIds.map(emailCaseIdentityHash);
  const common=`SELECT r.id,r.batch_id,r.excel_row_number,r.row_json,b.import_profile_id
    FROM ${pmsTables.usVisaRawImportRows} r
    INNER JOIN ${pmsTables.usVisaImportBatches} b ON b.id=r.batch_id
    WHERE r.batch_id<>? AND b.status IN (?,?) AND r.data_grain='EMAIL_CASE'
    AND (r.validation_status IN ('PROCESSED','VALID','DUPLICATE')
      OR (r.validation_status='WARNING' AND EXISTS (SELECT 1 FROM ${pmsTables.usVisaImportErrors} e
        WHERE e.raw_row_id=r.id AND e.batch_id=r.batch_id AND e.error_code='EMAIL_CASE_STALE_VERSION')))`;
  const [indexed]=await connection.query(`${common} AND r.row_identity_hash IN (${hashes.map(()=>'?').join(',')})`,
    [batchId,...EMAIL_SOURCE_BATCH_STATUSES,...hashes]);
  // Pre-identity-hash imports wrote NULL. Read them without modifying original
  // JSON. Deploy the optional hash backfill before large historical deletions.
  const [legacy]=await connection.query(`${common} AND (r.row_identity_hash IS NULL OR r.row_identity_hash='') AND ${emailJsonCase('r')} IN (${caseIds.map(()=>'?').join(',')})`,
    [batchId,...EMAIL_SOURCE_BATCH_STATUSES,...caseIds]);
  for(const row of [...indexed,...legacy])found.set(Number(row.id),row);
  return [...found.values()];
}

async function deleteEmailBatchRows(connection, batchId) {
  const versions=dbTable(PMS_DB_NAME,'us_visa_email_case_versions');
  const metrics=dbTable(PMS_DB_NAME,'us_visa_email_import_metrics');
  const cases=pmsTables.usVisaRawEmailCases;
  const resolutions=pmsTables.usVisaEmployeeMappingResolutions;
  // Lock affected canonical records for the entire rebuild and deletion.
  const [touched]=await connection.query(`SELECT c.* FROM ${cases} c
    WHERE c.batch_id=? OR EXISTS (SELECT 1 FROM ${versions} v WHERE v.email_case_id=c.id AND v.batch_id=?)
    ORDER BY c.id FOR UPDATE`,[batchId,batchId]);
  // Capture prior attribution before removing a mapping resolution that
  // belongs exclusively to the deleted batch. A surviving resolution takes
  // precedence; otherwise we revert that deleted manual mapping.
  const [deletedMappings]=await connection.query(`SELECT canonical_record_id,previous_sibs_id,
    previous_mapping_status,previous_mapping_method FROM ${resolutions}
    WHERE batch_id=? AND canonical_domain='usVisaRawEmailCases' AND reversed_at IS NULL
    ORDER BY id DESC`,[batchId]);
  const priorMappings=new Map();
  for(const m of deletedMappings) if(!priorMappings.has(Number(m.canonical_record_id)))
    priorMappings.set(Number(m.canonical_record_id),m);
  // Explicitly delete mapping references first (including restrictive FKs
  // against email_version_id), without losing other batches' resolution data.
  await connection.query(`DELETE FROM ${resolutions} WHERE batch_id=?`,[batchId]);
  for(let offset=0;offset<touched.length;offset+=200) {
    const page=touched.slice(offset,offset+200);
    const sourceIds=page.map(c=>String(c.source_case_id).trim().toLowerCase());
    const rows=await loadSurvivingEmailSources(connection,sourceIds,batchId);
    const grouped=new Map(sourceIds.map(id=>[id,[]]));
    for(const row of rows) {
      // Source ID matching occurs on the validated raw row, not a free-text
      // version snapshot or a mutable canonical origin.
      const raw=typeof row.row_json==='string'?JSON.parse(row.row_json):row.row_json;
      const sourceId=String(raw?.['(Do Not Modify) Case']??'').trim().toLowerCase();
      if(grouped.has(sourceId))grouped.get(sourceId).push(row);
    }
    for(const existing of page) {
      const id=String(existing.source_case_id).trim().toLowerCase();
      const surviving=grouped.get(id)??[];
      const restored=reconstructEmailCaseFromSources(surviving,{sourceCaseId:id});
      if(surviving.length&&!restored) {
        const e=new Error('Surviving Email source evidence could not be validated. Deletion was rolled back.');
        e.code='EMAIL_RECONSTRUCTION_INVALID_SOURCE';throw e;
      }
      if(!restored) {
        const [[otherVersions]]=await connection.query(`SELECT COUNT(*) AS n FROM ${versions}
          WHERE email_case_id=? AND batch_id<>?`,[existing.id,batchId]);
        // A missing raw lookup is NOT evidence that another upload no longer
        // owns the case. Fail closed rather than erasing unrelated data.
        if(Number(existing.batch_id)!==Number(batchId) || Number(otherVersions?.n)>0) {
          const e=new Error('Email case has surviving ownership or updates but source evidence could not be recovered.');
          e.code='EMAIL_RECONSTRUCTION_EVIDENCE_MISSING';throw e;
        }
        // No source from another upload: the canonical case and every
        // associated mapping event are exclusively attributable to deletion.
        await connection.query(`DELETE FROM ${resolutions} WHERE canonical_domain='usVisaRawEmailCases' AND canonical_record_id=?`,[existing.id]);
        await connection.query(`DELETE FROM ${versions} WHERE email_case_id=?`,[existing.id]);
        await connection.query(`DELETE FROM ${cases} WHERE id=?`,[existing.id]);
        continue;
      }
      // Modified By is an immutable CRM identity. Preserve a verified
      // canonical employee mapping, except when a surviving resolution is
      // explicitly available for this source checksum and timestamp.
      const [[mapping]]=await connection.query(`SELECT resolved_sibs_id,resolved_mapping_status,resolved_mapping_method
        FROM ${resolutions} WHERE canonical_domain='usVisaRawEmailCases' AND canonical_record_id=?
        AND reversed_at IS NULL AND batch_id<>? AND email_checksum=?
        ORDER BY id DESC LIMIT 1`,[existing.id,batchId,restored.source_row_checksum]);
      const fields=[...EMAIL_REBUILD_COLUMNS];
      const vals=fields.map(col=>emailFieldValue(col,restored[col]));
      if(mapping) {
        fields.push('modified_by_sibs_id','modified_by_mapping_status','modified_by_mapping_method');
        vals.push(mapping.resolved_sibs_id,mapping.resolved_mapping_status,mapping.resolved_mapping_method);
      } else if(priorMappings.has(Number(existing.id))) {
        const p=priorMappings.get(Number(existing.id));
        fields.push('modified_by_sibs_id','modified_by_mapping_status','modified_by_mapping_method');
        vals.push(p.previous_sibs_id,p.previous_mapping_status,p.previous_mapping_method);
      }
      await connection.query(`UPDATE ${cases} SET ${fields.map(col=>`\`${col}\`=?`).join(',')} WHERE id=?`,[...vals,existing.id]);
    }
  }
  // Other uploaded cases may still have a version from this batch even if
  // the canonical origin was subsequently changed. Remove all such updates.
  await connection.query(`DELETE FROM ${versions} WHERE batch_id=?`,[batchId]);
  await connection.query(`DELETE FROM ${metrics} WHERE batch_id=?`,[batchId]);
}

export async function deleteBatchById(batchId, { isEmail = false, historyEntry = null } = {}) {
  const connection = await pmsDb.getConnection();
  let locked = false;
  try {
    const [[lock]]=await connection.query("SELECT GET_LOCK(?, ?) AS acquired",["sibs:pms:us-visa:raw-import",120]);
    if(Number(lock?.acquired)!==1) throw Object.assign(new Error("An import is running. Retry deletion after it completes."),{code:"US_VISA_IMPORT_LOCK_TIMEOUT"});
    locked=true;
    await connection.beginTransaction();
    if (isEmail) await deleteEmailBatchRows(connection, batchId);
    await connection.query(`DELETE FROM ${pmsTables.usVisaEmployeeMappingResolutions} WHERE batch_id = ?`,[batchId]);

    // Remove all structured records owned by this upload, before the raw rows.
    const structuredTables = [
      pmsTables.usVisaQualityAudits,
      pmsTables.usVisaRawDocumentedCalls,
      pmsTables.usVisaRawSkillStatistics,
      pmsTables.usVisaRawCalls,
      pmsTables.usVisaRawAgentInteractions,
      pmsTables.usVisaRawChats,
      pmsTables.usVisaRawAgentOccupancy,
      pmsTables.usVisaRawAgentLoginSessions,
      pmsTables.usVisaRawAgentSystemAutoPauses,
      pmsTables.usVisaRawAgentActivity,
      pmsTables.usVisaRawAgentPerformanceBySkill,
    ];
    for (const table of structuredTables) {
      try {
        if ([pmsTables.usVisaRawAgentActivity,pmsTables.usVisaRawAgentPerformanceBySkill,pmsTables.usVisaRawAgentLoginSessions,pmsTables.usVisaRawAgentSystemAutoPauses].includes(table)) {
          // Promote an equivalent surviving evidence copy before deleting its accepted representative.
          // Grouping materializes the derived table to avoid MySQL target-table restrictions.
          try {
            await connection.query(`UPDATE ${table} d JOIN (
              SELECT MIN(copy.id) AS keep_id
              FROM ${table} original
              JOIN ${pmsTables.usVisaImportBatches} owner ON owner.id=original.batch_id AND owner.status IN ('COMPLETED','COMPLETED_WITH_ERRORS')
              JOIN ${pmsTables.usVisaRawImportRows} r1 ON r1.id=original.raw_import_row_id
              JOIN ${pmsTables.usVisaRawImportRows} r2 ON r2.row_identity_hash=r1.row_identity_hash AND r2.batch_id<>?
              JOIN ${table} copy ON copy.raw_import_row_id=r2.id AND copy.row_content_hash=original.row_content_hash
              JOIN ${pmsTables.usVisaImportBatches} survivor ON survivor.id=copy.batch_id AND survivor.status IN ('COMPLETED','COMPLETED_WITH_ERRORS')
              WHERE original.batch_id=? AND original.ingestion_status='ACCEPTED' AND copy.ingestion_status='DUPLICATE'
              GROUP BY r1.row_identity_hash,original.row_content_hash
            ) chosen ON d.id=chosen.keep_id SET d.ingestion_status='ACCEPTED'`,[batchId,batchId]);
          } catch(error) {if(error?.code!=="ER_BAD_FIELD_ERROR") throw error; /* pre-migration schema */}
        }
        await connection.query(`DELETE FROM ${table} WHERE batch_id = ?`, [batchId]);
      } catch (error) {
        // Optional import tables may not exist in older installations.
        if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
      }
    }
    await connection.query(
      `DELETE FROM ${pmsTables.usVisaImportErrors} WHERE batch_id = ?`, [batchId],
    );
    await connection.query(
      `DELETE FROM ${pmsTables.usVisaRawImportRows} WHERE batch_id = ?`, [batchId],
    );
    const [result] = await connection.query(
      `DELETE FROM ${pmsTables.usVisaImportBatches} WHERE id = ?`, [batchId],
    );
    if (result.affectedRows > 0 && historyEntry) await createImportHistoryLog(historyEntry, connection);
    await connection.commit();
    invalidateEmployeeKpiCache("IMPORT");
    return result.affectedRows > 0;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    try { if(locked) await connection.query("SELECT RELEASE_LOCK(?)",["sibs:pms:us-visa:raw-import"]); } finally {connection.release();}
  }
}

export async function getImportSummary(options = {}) {
  const account = normalizeAccountFilter(options.account);
  if (account && account !== US_VISA_ACCOUNT_NAME) return { ...EMPTY_IMPORT_SUMMARY };

  // Compute historical display metrics from existing event rows. No data migration
  // and no mutation to the original batch warning counter or saved audit events.
  const [rows] = await queryUsVisa(`
    SELECT
      COUNT(CASE WHEN b.status IN ('COMPLETED','COMPLETED_WITH_ERRORS') AND b.total_rows > 0 THEN 1 END) AS total_uploads,
      COUNT(CASE WHEN b.status IN ('COMPLETED','COMPLETED_WITH_ERRORS') AND b.total_rows > 0
        AND (b.invalid_rows > 0 OR b.duplicate_rows > 0 OR
        GREATEST(b.warning_rows - COALESCE(e.mapping_warning_events, 0), COALESCE(e.genuine_warning_events, 0), 0) > 0)
        THEN 1 END) AS uploads_with_issues,
      COALESCE(SUM(b.total_rows),0) AS total_rows,
      COALESCE(SUM(b.valid_rows),0) AS valid_rows,
      COALESCE(SUM(b.invalid_rows),0) AS invalid_rows,
      COALESCE(SUM(b.duplicate_rows),0) AS duplicate_rows,
      COALESCE(SUM(GREATEST(b.warning_rows - COALESCE(e.mapping_warning_events,0),COALESCE(e.genuine_warning_events,0),0)),0) AS warning_rows,
      COALESCE(SUM(b.info_rows),0) AS info_rows,
      COALESCE(SUM(CASE WHEN p.profile_code = 'US_VISA_EMAIL_RAW_DATA' THEN e.unmapped_rows ELSE e.mapping_rows END),0) AS mapping_rows,
      COALESCE(SUM(e.unmapped_rows),0) AS unmapped_rows,
      COALESCE(SUM(e.unassigned_task_order_rows),0) AS unassigned_task_order_rows
    FROM ${pmsTables.usVisaImportBatches} b
    LEFT JOIN ${pmsTables.usVisaImportProfiles} p ON p.id = b.import_profile_id
    LEFT JOIN (
      SELECT batch_id,
        SUM(CASE WHEN error_type IN ('EMPLOYEE_MAPPING','TASK_ORDER_MAPPING') AND severity = 'WARNING' THEN 1 ELSE 0 END) AS mapping_warning_events,
        SUM(CASE WHEN error_type NOT IN ('EMPLOYEE_MAPPING','TASK_ORDER_MAPPING') AND severity = 'WARNING' THEN 1 ELSE 0 END) AS genuine_warning_events,
        COUNT(DISTINCT CASE WHEN error_type IN ('EMPLOYEE_MAPPING','TASK_ORDER_MAPPING') AND ${unresolvedIssue()} THEN
          CONCAT(COALESCE(sheet_name,''),':',COALESCE(CAST(excel_row_number AS CHAR),CONCAT('raw-',COALESCE(CAST(raw_row_id AS CHAR),CONCAT('issue-',id))))) END) AS mapping_rows,
        COUNT(DISTINCT CASE WHEN error_type = 'EMPLOYEE_MAPPING' AND error_code <> 'EMPLOYEE_OUT_OF_SCOPE' AND ${unresolvedIssue()} THEN
          CONCAT(COALESCE(sheet_name,''),':',COALESCE(CAST(excel_row_number AS CHAR),CONCAT('raw-',COALESCE(CAST(raw_row_id AS CHAR),CONCAT('issue-',id))))) END) AS unmapped_rows,
        COUNT(DISTINCT CASE WHEN error_type = 'TASK_ORDER_MAPPING' OR error_code = 'EMPLOYEE_OUT_OF_SCOPE' THEN
          CONCAT(COALESCE(sheet_name,''),':',COALESCE(CAST(excel_row_number AS CHAR),CONCAT('raw-',COALESCE(CAST(raw_row_id AS CHAR),CONCAT('issue-',id))))) END) AS unassigned_task_order_rows
      FROM ${pmsTables.usVisaImportErrors} e
      GROUP BY batch_id
    ) e ON e.batch_id = b.id
  `);
  const summary = rows[0] || {};
  return {
    totalUploads: toInteger(summary.total_uploads),
    uploadsWithIssues: toInteger(summary.uploads_with_issues),
    totalRows: toInteger(summary.total_rows),
    validRows: toInteger(summary.valid_rows),
    invalidRows: toInteger(summary.invalid_rows),
    duplicateRows: toInteger(summary.duplicate_rows),
    warningRows: toInteger(summary.warning_rows),
    infoRows: toInteger(summary.info_rows),
    mappingRows: toInteger(summary.mapping_rows),
    unmappedRows: toInteger(summary.unmapped_rows),
    unassignedTaskOrderRows: toInteger(summary.unassigned_task_order_rows),
  };
}

export async function listImportBatches(options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
  const offset = Math.max(Number(options.offset) || 0, 0);
  const statusFilter = options.status
    ? [options.status]
    : options.includeFailed
    ? null
    : SUCCESSFUL_IMPORT_STATUSES;

  let sql = `
    SELECT
      b.*,
      p.profile_code AS import_profile_code,
      p.profile_name AS import_profile_name,
      COALESCE(e.gy_emp_fullname, u.gy_full_name) AS uploader_name,
      COALESCE(e.gy_emp_code, u.gy_user_code, b.uploaded_by) AS uploader_emp_id
    FROM ${pmsTables.usVisaImportBatches} b
    LEFT JOIN ${pmsTables.usVisaImportProfiles} p
      ON p.id = b.import_profile_id
    LEFT JOIN ${kronosTables.user} u
      ON (u.gy_user_code = b.uploaded_by OR CAST(u.gy_user_id AS CHAR) = CAST(b.uploaded_by AS CHAR))
    LEFT JOIN ${kronosTables.employee} e
      ON (e.gy_emp_code = b.uploaded_by OR e.gy_emp_code = u.gy_user_code OR CAST(e.gy_emp_id AS CHAR) = CAST(b.uploaded_by AS CHAR))
  `;
  const params = [];

  if (statusFilter && statusFilter.length) {
    sql += ` WHERE b.status IN (${statusFilter.map(() => "?").join(", ")}) `;
    params.push(...statusFilter);
  }

  sql += `
    ORDER BY b.created_at DESC, b.id DESC
    LIMIT ? OFFSET ?
  `;
  params.push(limit, offset);

  const [rows] = await queryUsVisa(sql, params);

  return rows.map(mapBatchRow);
}

export async function createBatch(batch = {}) {
  for (let attempt = 0; attempt < BATCH_CODE_RETRY_LIMIT; attempt += 1) {
    const batchCode = batch.batchCode || generateUsVisaBatchCode();

    try {
      const [result] = await queryUsVisa(
        `
          INSERT INTO ${pmsTables.usVisaImportBatches} (
            batch_code,
            import_profile_id,
            source_system,
            task_order_id,
            source_filename,
            stored_filename,
            stored_path,
            file_hash,
            file_size,
            report_date_from,
            report_date_to,
            import_note,
            uploaded_by,
            status
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          batchCode,
          batch.importProfileId,
          batch.sourceSystem,
          toNullableValue(batch.taskOrderId),
          batch.sourceFilename,
          batch.storedFilename,
          batch.storedPath,
          batch.fileHash,
          toInteger(batch.fileSize),
          toNullableValue(batch.reportDateFrom),
          toNullableValue(batch.reportDateTo),
          toNullableValue(batch.importNote),
          toNullableValue(batch.uploadedBy),
          batch.status || US_VISA_BATCH_STATUSES.UPLOADED,
        ],
      );

      return getBatchById(result.insertId);
    } catch (error) {
      if (!batch.batchCode && isBatchCodeCollision(error)) {
        continue;
      }

      throw error;
    }
  }

  throw new Error("Unable to generate a unique US VISA import batch code.");
}

export async function findCompletedBatchByFileHash(fileHash, importProfileId = null) {
  let sql = `
    SELECT
      b.*,
      p.profile_code AS import_profile_code,
      p.profile_name AS import_profile_name
    FROM ${pmsTables.usVisaImportBatches} b
    LEFT JOIN ${pmsTables.usVisaImportProfiles} p
      ON p.id = b.import_profile_id
    WHERE b.file_hash = ?
      AND b.status IN (?, ?)
      AND b.total_rows > 0
  `;
  const params = [fileHash, ...SUCCESSFUL_IMPORT_STATUSES];

  if (importProfileId) {
    sql += ` AND b.import_profile_id = ? `;
    params.push(importProfileId);
  }

  sql += `
    ORDER BY b.completed_at DESC, b.id DESC
    LIMIT 1
  `;

  const [rows] = await queryUsVisa(sql, params);

  return mapBatchRow(rows[0]);
}

export function updateBatchStatus(
  batchId,
  status,
  options = {},
) {
  return updateBatchFields(batchId, {
    status,
    error_message: options.errorMessage,
    processing_started_at: options.processingStartedAt,
    completed_at: options.completedAt,
  });
}

export function updateBatchReportDates(
  batchId,
  reportDateFrom,
  reportDateTo,
) {
  return updateBatchFields(batchId, {
    report_date_from: toNullableValue(reportDateFrom),
    report_date_to: toNullableValue(reportDateTo),
  });
}

export function updateRowCounters(batchId, counters = {}) {
  return updateBatchFields(batchId, {
    total_rows: counters.totalRows,
    valid_rows: counters.validRows,
    invalid_rows: counters.invalidRows,
    duplicate_rows: counters.duplicateRows,
    warning_rows: counters.warningRows,
    info_rows: counters.infoRows,
  });
}

export function markBatchCompleted(batchId, counters = {}, historyEntry = null) {
  return updateBatchFields(batchId, {
    total_rows: counters.totalRows,
    valid_rows: counters.validRows,
    invalid_rows: counters.invalidRows,
    duplicate_rows: counters.duplicateRows,
    warning_rows: counters.warningRows,
    info_rows: counters.infoRows,
    status: US_VISA_BATCH_STATUSES.COMPLETED,
    error_message: null,
    completed_at: new Date(),
  }, historyEntry);
}

export function markBatchCompletedWithErrors(
  batchId,
  counters = {},
  errorMessage = null,
  historyEntry = null,
) {
  return updateBatchFields(batchId, {
    total_rows: counters.totalRows,
    valid_rows: counters.validRows,
    invalid_rows: counters.invalidRows,
    duplicate_rows: counters.duplicateRows,
    warning_rows: counters.warningRows,
    info_rows: counters.infoRows,
    status: US_VISA_BATCH_STATUSES.COMPLETED_WITH_ERRORS,
    error_message: errorMessage,
    completed_at: new Date(),
  }, historyEntry);
}

export function markBatchFailed(batchId, errorMessage) {
  return updateBatchFields(batchId, {
    status: US_VISA_BATCH_STATUSES.FAILED,
    error_message: errorMessage || "Import failed.",
    completed_at: new Date(),
  });
}

export function markDuplicate(batchId, existingBatchId, errorMessage = null) {
  const duplicateMessage =
    errorMessage ||
    `Duplicate file. Matching completed batch ID: ${existingBatchId}.`;

  return updateBatchFields(batchId, {
    status: US_VISA_BATCH_STATUSES.DUPLICATE,
    error_message: duplicateMessage,
    completed_at: new Date(),
  });
}
