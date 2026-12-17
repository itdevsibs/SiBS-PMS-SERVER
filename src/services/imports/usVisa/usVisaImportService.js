import {buildImportHistoryEntry} from "../../../repositories/shared/importHistoryRepository.js";
// Orchestrates US VISA raw XLSX/CSV imports from upload through canonical storage.
import { resolveHeroDashOccupancyPeriod } from "./agentOccupancy/heroDashOccupancyImportPolicy.js";
import { findHeroDashOccupancyStoredFileBatch } from "../../../repositories/usVisa/occupancy/usVisaAgentOccupancyRepository.js";
import { classifyPeriod } from "./agentActivity/activitySourceValues.js";
import path from "node:path";
import { pmsDb, pmsTables } from "../../../config/db.js";
import {
  createBatch,
  findCompletedBatchByFileHash,
  markBatchCompleted,
  markBatchCompletedWithErrors,
  markBatchFailed,
  US_VISA_BATCH_STATUSES,
} from "../../../repositories/usVisa/imports/usVisaImportBatchRepository.js";
import {
  insertImportErrors,
} from "../../../repositories/usVisa/imports/usVisaImportErrorRepository.js";
import { calculateFileSha256 } from "../shared/fileHashService.js";
import {
  getWorksheetNames,
  openWorkbook,
  WorkbookReaderError,
} from "../shared/workbookReaderService.js";
import { toDateValue } from "../shared/valueConversionService.js";
import { validateWorkbookProfile } from "./workbookValidator.js";
import { getUsVisaImportProcessor } from "./importProfileDispatcher.js";
import { extractAgentOccupancyWorkbookMetadata } from "./agentOccupancy/agentOccupancyWorkbookMetadata.js";
import { validateEmailTaskOrderWorkbookStructure } from "./emailRawData/emailRawDataWorkbookValidator.js";
import { updateImportProgress } from "./importProgressTracker.js";
import { getImportIssueSummaryByBatchId } from "../../../repositories/usVisa/imports/usVisaImportErrorRepository.js";
import { normalizeBatchIssueSummary } from "./importIssueClassification.js";
import { readVersionSnapshot } from "../../taskOrderManagement/taskOrderVersionService.js";
import { saveEmailImportMetrics } from "../../../repositories/usVisa/email/usVisaEmailCaseRepository.js";
import { assertPublishedImportTaskOrder } from "../../taskOrderManagement/taskOrderFilterResolver.js";

const DEFAULT_ROW_CHUNK_SIZE = 1000;
const US_VISA_IMPORT_LOCK_NAME = "sibs:pms:us-visa:raw-import";
const US_VISA_IMPORT_LOCK_TIMEOUT_SECONDS = 120;

/**
 * Return only safe SQL diagnostics. mysql2's error.sql can contain interpolated
 * workbook values and employee identifiers, so NEVER log or return it verbatim.
 * This identifies which table/statement failed during an import and whether
 * the application's SQL header itself still names employee_uid.
 */
export function getSafeImportSqlErrorContext(error = {}) {
  const sql = typeof error.sql === "string" ? error.sql : "";
  const operation = sql.match(/^\s*(INSERT|REPLACE|SELECT|UPDATE|DELETE)\b/i)?.[1]?.toUpperCase() || null;
  const tableMatch = operation === "INSERT" || operation === "REPLACE"
    ? sql.match(/\bINTO\s+((?:`?[A-Za-z0-9_]+`?\.)?`?[A-Za-z0-9_]+`?)/i)
    : operation === "UPDATE"
      ? sql.match(/\bUPDATE\s+((?:`?[A-Za-z0-9_]+`?\.)?`?[A-Za-z0-9_]+`?)/i)
      : sql.match(/\bFROM\s+((?:`?[A-Za-z0-9_]+`?\.)?`?[A-Za-z0-9_]+`?)/i);
  const table = tableMatch?.[1]?.replace(/`/g, "") || null;
  // For INSERT/REPLACE inspect only column names, not interpolated row values.
  const fieldList = (operation === "INSERT" || operation === "REPLACE")
    ? sql.match(/\bINTO\s+(?:`?[A-Za-z0-9_]+`?\.)?`?[A-Za-z0-9_]+`?\s*\(([^)]*)\)\s*VALUES\b/i)?.[1] || ""
    : "";
  const hasLegacyInsertColumn = /(?:^|[,\s`])employee_uid(?:[,\s`]|$)/i.test(fieldList);
  return {
    code: String(error.code || "").slice(0, 64) || null,
    errno: Number.isInteger(error.errno) ? error.errno : null,
    sqlState: String(error.sqlState || "").slice(0, 12) || null,
    operation,
    table,
    hasLegacyInsertColumn,
  };
}

function reportImportProgress(progressToken, patch = {}) {
  if (!progressToken) return null;
  return updateImportProgress(progressToken, patch);
}

async function acquireUsVisaImportLock() {
  const connection = await pmsDb.getConnection();

  try {
    const [[row]] = await connection.query(
      "SELECT GET_LOCK(?, ?) AS acquired",
      [US_VISA_IMPORT_LOCK_NAME, US_VISA_IMPORT_LOCK_TIMEOUT_SECONDS],
    );

    if (Number(row?.acquired) !== 1) {
      const error = new Error(
        "Another US Visa raw import is still processing. Please retry after it completes.",
      );
      error.code = "US_VISA_IMPORT_LOCK_TIMEOUT";
      throw error;
    }

    return connection;
  } catch (error) {
    connection.release();
    throw error;
  }
}

async function releaseUsVisaImportLock(connection) {
  if (!connection) return;

  try {
    await connection.query("SELECT RELEASE_LOCK(?)", [US_VISA_IMPORT_LOCK_NAME]);
  } finally {
    connection.release();
  }
}

function bytesToMegabytes(value) {
  const bytes = Number(value);

  if (!Number.isFinite(bytes)) return null;

  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function createAgentImportPerformanceSummary({
  batchId,
  profileCode,
  fileHashMs = 0,
  workbookLoadMs = 0,
  workbookValidationMs = 0,
  totalImportMs = 0,
  heapBeforeWorkbookBytes = null,
  heapAfterWorkbookBytes = null,
  heapAfterImportBytes = null,
  processorMetrics = {},
} = {}) {
  const heapBeforeWorkbookMb = bytesToMegabytes(heapBeforeWorkbookBytes);
  const heapAfterWorkbookMb = bytesToMegabytes(heapAfterWorkbookBytes);
  const heapAfterImportMb = bytesToMegabytes(heapAfterImportBytes);

  return {
    batchId: batchId || null,
    profileCode: profileCode || null,
    fileHashMs,
    workbookLoadMs,
    workbookValidationMs,
    identityCollectionMs: processorMetrics.identityCollectionMs || 0,
    identityResolutionMs: processorMetrics.identityResolutionMs || 0,
    rowProcessingMs: processorMetrics.rowProcessingMs || 0,
    processorTotalMs: processorMetrics.processorTotalMs || 0,
    totalImportMs,
    identityRowsScanned: processorMetrics.identityRowsScanned || 0,
    uniqueIdentities: processorMetrics.uniqueIdentities || 0,
    aliasLookupCount: processorMetrics.aliasLookupCount || 0,
    aliasCandidateRows: processorMetrics.aliasCandidateRows || 0,
    kronosNameLookupCount: processorMetrics.kronosNameLookupCount || 0,
    kronosCandidateRows: processorMetrics.kronosCandidateRows || 0,
    processedChunks: processorMetrics.processedChunks || 0,
    heapBeforeWorkbookMb,
    heapAfterWorkbookMb,
    heapAfterImportMb,
    heapGrowthDuringWorkbookMb:
      heapBeforeWorkbookMb === null || heapAfterWorkbookMb === null
        ? null
        : Math.round((heapAfterWorkbookMb - heapBeforeWorkbookMb) * 100) / 100,
  };
}

export class UsVisaImportError extends Error {
  constructor(message, options = {}) {
    super(message);

    this.name = "UsVisaImportError";
    this.code = options.code || "US_VISA_IMPORT_ERROR";
    this.cause = options.cause;
  }
}

function getChunkSize() {
  const configuredValue = Number(process.env.US_VISA_IMPORT_ROW_CHUNK_SIZE);

  return Number.isInteger(configuredValue) && configuredValue > 0
    ? configuredValue
    : DEFAULT_ROW_CHUNK_SIZE;
}

function mapProfileRow(row) {
  if (!row) return null;

  return {
    id: row.id,
    profileCode: row.profile_code,
    profileName: row.profile_name,
    sourceSystem: row.source_system,
    reportType: row.report_type,
    isActive: Boolean(row.is_active),
  };
}

export async function loadImportProfile(importProfileIdOrCode) {
  const profileId = Number(importProfileIdOrCode);
  const lookupById =
    Number.isInteger(profileId) &&
    profileId > 0 &&
    String(importProfileIdOrCode).trim() === String(profileId);
  const [rows] = await pmsDb.query(
    `
      SELECT *
      FROM ${pmsTables.usVisaImportProfiles}
      WHERE ${lookupById ? "id" : "profile_code"} = ?
        AND is_active = 1
      LIMIT 1
    `,
    [lookupById ? profileId : importProfileIdOrCode],
  );

  const profile = mapProfileRow(rows[0]);

  if (!profile) {
    throw new UsVisaImportError("Import profile was not found or inactive.", {
      code: "IMPORT_PROFILE_NOT_FOUND",
    });
  }

  return profile;
}

function getUploadedBy(options = {}) {
  return (
    options.uploadedBy ||
    options.user?.username ||
    options.user?.sibs_id ||
    options.user?.gy_emp_id ||
    options.user?.id ||
    null
  );
}

function createCounters() {
  return {
    totalRows: 0,
    validRows: 0,
    invalidRows: 0,
    duplicateRows: 0,
    warningRows: 0,
    infoRows: 0,
  };
}

function mapWorkbookIssueToImportError(issue, batchId) {
  return {
    batchId,
    rawRowId: null,
    sheetName: issue.sheetName,
    excelRowNumber: null,
    severity: issue.severity || "ERROR",
    errorType: issue.errorType || "WORKBOOK_STRUCTURE",
    errorCode: issue.errorCode,
    columnName: issue.columnName,
    rawValue: null,
    errorMessage: issue.message,
    existingRowId: null,
  };
}

function hasCompletedWithErrors(counters, issueSummary) {
  return counters.invalidRows > 0 || counters.duplicateRows > 0 || issueSummary.warningRows > 0 ||
    (counters.unmappedCountries || 0) > 0 || (counters.mappingConflicts || 0) > 0;
}

function getCellSourceValue(cell) {
  const value = cell?.value;

  if (
    value &&
    typeof value === "object" &&
    Object.prototype.hasOwnProperty.call(value, "result")
  ) {
    return value.result;
  }

  if (
    value &&
    typeof value === "object" &&
    Object.prototype.hasOwnProperty.call(value, "text")
  ) {
    return value.text;
  }

  return value;
}

function getWorkbookReportDateRange(workbook, sheetName = null) {
  const range = {
    reportDateFrom: null,
    reportDateTo: null,
  };

  const worksheets = sheetName ? [workbook.getWorksheet(sheetName)].filter(Boolean) : workbook.worksheets;
  for (const worksheet of worksheets) {
    for (
      let rowNumber = 1;
      rowNumber <= Math.min(worksheet.rowCount, 12);
      rowNumber += 1
    ) {
      const row = worksheet.getRow(rowNumber);

      row.eachCell((cell, columnNumber) => {
        const label = String(getCellSourceValue(cell) || "")
          .trim()
          .toLowerCase();

        if (label === "start date:") {
          range.reportDateFrom =
            toDateValue(getCellSourceValue(row.getCell(columnNumber + 1))).value;
        }

        if (label === "end date:") {
          range.reportDateTo =
            toDateValue(getCellSourceValue(row.getCell(columnNumber + 1))).value;
        }
      });
    }
  }

  return range;
}

function getUploadedFileExtension(temporaryFile = {}, filePath = "") {
  const sourceName = temporaryFile.originalname || temporaryFile.filename || filePath;
  return path.extname(String(sourceName || "")).toLowerCase();
}

function assertProfileFileType(processor = {}, temporaryFile = {}, filePath = "") {
  const supportedExtensions = Array.isArray(processor.supportedExtensions)
    ? processor.supportedExtensions.map((value) => String(value || "").toLowerCase())
    : [processor.fileType === "CSV" ? ".csv" : ".xlsx"];
  const actualExtension = getUploadedFileExtension(temporaryFile, filePath);

  if (!supportedExtensions.includes(actualExtension)) {
    throw new UsVisaImportError(
      `This import profile supports only ${supportedExtensions.join(" or ")} files.`,
      { code: "INVALID_FILE_TYPE" },
    );
  }
}

export function getBatchCreateInput({
  profile,
  profileCode,
  temporaryFile,
  options,
  filePath,
  fileHash,
  reportDateFrom,
  reportDateTo,
  taskOrderId,
}) {
  return {
    importProfileId: profile.id,
    sourceSystem: profile.sourceSystem,
    taskOrderId: taskOrderId || null,
    sourceFilename:
      temporaryFile.originalname || options.sourceFilename || temporaryFile.filename,
    storedFilename:
      temporaryFile.filename || options.storedFilename || temporaryFile.originalname,
    storedPath: filePath,
    fileHash,
    fileSize: temporaryFile.size || options.fileSize,
    reportDateFrom,
    reportDateTo,
    importNote: options.importNote || null,
    uploadedBy: getUploadedBy(options),
    status: US_VISA_BATCH_STATUSES.IMPORTING,
    processingStartedAt: new Date(),
  };
}

export async function importUsVisaRawWorkbook(options = {}) {
  const importStartedAt = Date.now();
  const importProfileIdOrCode = options.importProfileId || options.profileCode;
  // Import notes are optional batch metadata; they do not change row processing.
  if (options.importNote !== undefined && options.importNote !== null && typeof options.importNote !== "string") {
    throw new UsVisaImportError("Import note must be plain text.", { code: "IMPORT_NOTE_INVALID" });
  }
  const importNote = String(options.importNote || "").trim();
  if (Array.from(importNote).length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(importNote)) {
    throw new UsVisaImportError("Import note must be plain text with no more than 500 characters.", { code: "IMPORT_NOTE_INVALID" });
  }
  const temporaryFile = options.file || {};
  const filePath = temporaryFile.path || options.filePath;
  let batch = null;
  const counters = createCounters();
  const progressToken = String(options.progressToken || "").trim();
  let agentPerformance = null;
  let importLockConnection = null;

  if (!filePath) {
    throw new UsVisaImportError("Temporary upload file path is required.", {
      code: "TEMP_FILE_REQUIRED",
    });
  }

  try {
    reportImportProgress(progressToken, {
      stage: "reading",
      percent: 24,
      message: "Preparing the uploaded file.",
    });

    const fileHashStartedAt = Date.now();
    const fileHash = await calculateFileSha256(filePath);
    const fileHashMs = Date.now() - fileHashStartedAt;
    const profile = await loadImportProfile(importProfileIdOrCode);
    const profileCode = profile.profileCode;
    const processor = getUsVisaImportProcessor(profile);

    importLockConnection = await acquireUsVisaImportLock();
    assertProfileFileType(processor, temporaryFile, filePath);
    const isAgentLevel =
      String(profile.reportType || "").trim().toUpperCase() === "AGENT_LEVEL";
    const isAgentOccupancy = processor.domain === "AGENT_OCCUPANCY";
    const isEmailRawData = processor.domain === "EMAIL_RAW_DATA";
    let occupancyTaskOrder = null;

    if (isAgentOccupancy) {
      const occupancySourceSystem = String(
        profile.sourceSystem || "",
      )
        .trim()
        .toUpperCase();

      // All three Occupancy sources resolve TO per row from employee scope.
      // Ignore legacy client-supplied selections for these sources.
      if (!["FUSECOM", "FUSENET", "HERODASH"].includes(occupancySourceSystem)) {
        try {
          occupancyTaskOrder = assertPublishedImportTaskOrder(
            await readVersionSnapshot('current'), options.taskOrderId, occupancySourceSystem,
          );
        } catch (error) {
          return {
            batch: null,
            rejected: true,
            code: error.code || "TASK_ORDER_MISMATCH",
            message: error.message,
            profile,
            profileCode,
            fileHash,
            worksheetNames: [],
            workbookValidation: null,
            counters,
          };
        }
      }
    }


    // Calls EOD and Chat imports no longer require a Task Order selection.
    // Their country is parsed independently; ownership is report-time metadata.

    if (isAgentLevel) {
      agentPerformance = {
        fileHashMs,
        workbookLoadMs: 0,
        workbookValidationMs: 0,
        heapBeforeWorkbookBytes: null,
        heapAfterWorkbookBytes: null,
        heapAfterImportBytes: null,
        processorMetrics: {},
      };
    }
    const exactDuplicateBatch = await findCompletedBatchByFileHash(
      fileHash,
      profile.id,
    );

    // Email imports are idempotent by CRM Case ID. Allow a repeat upload so
    // previously staged/unmapped records can be recovered after parser fixes.
    if (exactDuplicateBatch && !isEmailRawData) {
      return {
        batch: null,
        duplicate: true,
        code: "DUPLICATE_FILE",
        message: `Duplicate file. Matching completed batch ID: ${exactDuplicateBatch.id}.`,
        profile,
        profileCode,
        fileHash,
        exactDuplicateBatch,
        worksheetNames: [],
        workbookValidation: null,
        counters,
      };
    }

    // A failed historical upload may have committed canonical rows before failure.
    // The file-level guard also protects legacy TO-dependent hashes from re-attribution.
    if (profileCode === "HERODASH_AGENT_OCCUPANCY") {
      const partialBatch = await findHeroDashOccupancyStoredFileBatch(fileHash, profile.id);
      if (partialBatch) {
        return {
          batch: null, rejected: true, code: "HERODASH_PARTIAL_IMPORT_EXISTS",
          message: `HeroDash file already has stored rows in batch ${partialBatch.id}. Review/delete that batch through Import Management before retrying.`,
          profile, profileCode, fileHash, worksheetNames: [], workbookValidation: null, counters,
        };
      }
    }

    const heapBeforeWorkbookBytes = isAgentLevel
      ? process.memoryUsage().heapUsed
      : null;
    reportImportProgress(progressToken, {
      stage: "reading",
      percent: 26,
      message: "Reading source rows and headers.",
    });
    const workbookLoadStartedAt = Date.now();
    const workbook = await openWorkbook(filePath, { allowEmptyCsv: true });
    reportImportProgress(progressToken, {
      stage: "reading",
      percent: 30,
      message: "Source file loaded successfully.",
    });

    if (agentPerformance) {
      agentPerformance.workbookLoadMs = Date.now() - workbookLoadStartedAt;
      agentPerformance.heapBeforeWorkbookBytes = heapBeforeWorkbookBytes;
      agentPerformance.heapAfterWorkbookBytes = process.memoryUsage().heapUsed;
    }

    reportImportProgress(progressToken, {
      stage: "validating",
      percent: 34,
      message: "Validating file structure and required fields.",
    });
    const workbookValidationStartedAt = Date.now();
    const workbookValidation = validateWorkbookProfile(workbook, profileCode);

    if (agentPerformance) {
      agentPerformance.workbookValidationMs =
        Date.now() - workbookValidationStartedAt;
    }

    if (!workbookValidation.isValid) {
      return {
        batch: null,
        rejected: true,
        code:
          workbookValidation.errors[0]?.errorCode ||
          "WORKBOOK_STRUCTURE_VALIDATION_FAILED",
        message:
          workbookValidation.errors[0]?.message ||
          "Workbook structure validation failed.",
        profile,
        profileCode,
        fileHash,
        worksheetNames: getWorksheetNames(workbook),
        workbookValidation,
        counters,
      };
    }

    const workbookDateRange = getWorkbookReportDateRange(workbook,
      profileCode === "HERODASH_AGENT_OCCUPANCY" ? "Sheet1" : null);
    let reportDateFrom = options.reportDateFrom || workbookDateRange.reportDateFrom;
    let reportDateTo = options.reportDateTo || workbookDateRange.reportDateTo;
    if (profileCode === "HERODASH_AGENT_OCCUPANCY") {
      const period = resolveHeroDashOccupancyPeriod(options, workbookDateRange);
      if (!period.ok) {
        return { batch: null, rejected: true, code: period.code, message: period.message,
          profile, profileCode, fileHash, worksheetNames: getWorksheetNames(workbook), workbookValidation: null, counters };
      }
      ({ reportDateFrom, reportDateTo } = period);
    }

    if (profile.reportType === "AGENT_PERFORMANCE_BY_SKILL" && !classifyPeriod(options.reportDateFrom,options.reportDateTo)) {
      throw new UsVisaImportError("Confirm both reporting dates for Agent Performance By Skill.", {code:"REPORTING_PERIOD_REQUIRED"});
    }
    if (isEmailRawData) {
      const emailStructure = validateEmailTaskOrderWorkbookStructure(
        workbookValidation,
      );

      if (!emailStructure.isValid) {
        return {
          batch: null,
          rejected: true,
          code: emailStructure.errors[0]?.errorCode || "EMAIL_HEADER_STRUCTURE_MISMATCH",
          message: emailStructure.errors[0]?.message || "Email workbook does not match the selected Task Order structure.",
          profile,
          profileCode,
          fileHash,
          worksheetNames: getWorksheetNames(workbook),
          workbookValidation,
          emailStructureValidation: emailStructure,
          counters,
        };
      }
    }

    reportImportProgress(progressToken, {
      stage: "validating",
      percent: 40,
      message: "File structure validated.",
    });

    let occupancyMetadata = null;
    if (isAgentOccupancy) {
      const canonicalSheetName = workbookValidation.sheets[0]?.sheetName || null;
      occupancyMetadata = extractAgentOccupancyWorkbookMetadata(
        workbook,
        canonicalSheetName,
      );

      if (
        occupancyTaskOrder &&
        occupancyMetadata.declaredTaskOrderId &&
        occupancyMetadata.declaredTaskOrderId !== occupancyTaskOrder.id
      ) {
        return {
          batch: null,
          rejected: true,
          code: "TASK_ORDER_MISMATCH",
          message: `Selected ${occupancyTaskOrder.id} does not match workbook ${occupancyMetadata.declaredTaskOrderId}.`,
          profile,
          profileCode,
          fileHash,
          worksheetNames: getWorksheetNames(workbook),
          workbookValidation,
          occupancyMetadata,
          counters,
        };
      }

      const selectedOccupancyGrain =
        workbookValidation.sheets[0]?.dataGrain || null;
      const occupancyRequiresSourceTimezone = [
        "AGENT_OCCUPANCY_15_MINUTE",
        "AGENT_OCCUPANCY_30_MINUTE",
      ].includes(selectedOccupancyGrain);

      if (
        ["FUSECOM", "FUSENET"].includes(String(profile.sourceSystem || "").toUpperCase()) &&
        occupancyRequiresSourceTimezone &&
        !occupancyMetadata.sourceTimezone
      ) {
        return {
          batch: null,
          rejected: true,
          code: "SOURCE_TIMEZONE_MISSING",
          message: "The interval Occupancy workbook is missing its source timezone metadata.",
          profile,
          profileCode,
          fileHash,
          worksheetNames: getWorksheetNames(workbook),
          workbookValidation,
          occupancyMetadata,
          counters,
        };
      }
    }

    reportImportProgress(progressToken, {
      stage: "processing",
      percent: 44,
      message: "Preparing normalized import records.",
      processedRows: null,
      totalRows: null,
    });

    batch = await createBatch(
      getBatchCreateInput({
        profile,
        profileCode,
        temporaryFile,
        options: { ...options, importNote },
        filePath,
        fileHash,
        reportDateFrom,
        reportDateTo,
        taskOrderId:
          occupancyTaskOrder?.id ||
          null,
      }),
    );

    if (workbookValidation.warnings.length > 0) {
      await insertImportErrors(
        workbookValidation.warnings.map((issue) =>
          mapWorkbookIssueToImportError(issue, batch.id),
        ),
      );
    }

    const processorMetrics = await processor.processWorkbook({
      workbook,
      batch,
      profile,
      profileCode,
      workbookValidation,
      counters,
      chunkSize: getChunkSize(),
      taskOrderId:
        occupancyTaskOrder?.id ||
        batch.taskOrderId ||
        null,
      fileHash,
      reportDateFrom,
      reportDateTo,
      sourceTimezone: occupancyMetadata?.sourceTimezone || null,
      onProgress: (progress) => reportImportProgress(progressToken, progress),
    });

    // Defensive last gate: a processor that unexpectedly consumes no records
    // is a processing failure, never a successful empty import. Keep its failed
    // batch for investigation rather than deleting potentially committed rows.
    if (!(counters.totalRows > 0)) {
      throw new UsVisaImportError("No records were processed from the selected report.", { code: "NO_READABLE_IMPORT_ROWS" });
    }

    if (agentPerformance) {
      agentPerformance.processorMetrics = processorMetrics || {};
    }
    if (isEmailRawData) {
      await saveEmailImportMetrics(batch.id, null, processorMetrics?.emailMetrics || {});
    }

    reportImportProgress(progressToken, {
      stage: "finalizing",
      percent: 94,
      processedRows: counters.totalRows,
      totalRows: counters.totalRows,
      message: "Finalizing batch totals and import status.",
    });

    const issueSummary = normalizeBatchIssueSummary(counters, await getImportIssueSummaryByBatchId(batch.id));
    const historyEntry = options.historyActor ? buildImportHistoryEntry("imported", {...batch,importProfileName:profile.profileName || batch.importProfileName,importProfileCode:profileCode,sourceFilename:batch.sourceFilename || temporaryFile.originalname}, options.historyActor) : null;
    const finalBatch = hasCompletedWithErrors(counters, issueSummary)
      ? await markBatchCompletedWithErrors(
          batch.id,
          counters,
          "Import processed with validation issues.",
          historyEntry,
        )
      : await markBatchCompleted(batch.id, counters, historyEntry);

    if (agentPerformance) {
      agentPerformance.heapAfterImportBytes = process.memoryUsage().heapUsed;

      console.info(
        "US VISA Agent Level import performance:",
        createAgentImportPerformanceSummary({
          batchId: batch.id,
          profileCode,
          fileHashMs: agentPerformance.fileHashMs,
          workbookLoadMs: agentPerformance.workbookLoadMs,
          workbookValidationMs: agentPerformance.workbookValidationMs,
          totalImportMs: Date.now() - importStartedAt,
          heapBeforeWorkbookBytes: agentPerformance.heapBeforeWorkbookBytes,
          heapAfterWorkbookBytes: agentPerformance.heapAfterWorkbookBytes,
          heapAfterImportBytes: agentPerformance.heapAfterImportBytes,
          processorMetrics: agentPerformance.processorMetrics,
        }),
      );
    }

    return {
      batch: finalBatch,
      fileHash,
      worksheetNames: workbookValidation.worksheetNames,
      workbookValidation,
      counters,
      emailMetrics: isEmailRawData ? processorMetrics?.emailMetrics || null : null,
    };
  } catch (error) {
    if (error?.code === "ER_BAD_FIELD_ERROR") {
      console.error("US VISA import SQL column mismatch (safe diagnostics):", {
        batchId: batch?.id || null,
        importProfileIdOrCode,
        ...getSafeImportSqlErrorContext(error),
      });
    }
    if (batch?.id) {
      if (error instanceof WorkbookReaderError) {
        console.error("US VISA workbook reader error:", {
          batchId: batch.id,
          message: error.message,
          code: error.code,
          cause: error.cause?.message,
          stack: error.cause?.stack || error.stack,
        });

        try {
          await insertImportErrors([
            {
              batchId: batch.id,
              rawRowId: null,
              sheetName: null,
              excelRowNumber: null,
              severity: "FATAL",
              errorType: "WORKBOOK_READER",
              errorCode: error.code,
              columnName: null,
              rawValue: null,
              errorMessage: error.message,
              existingRowId: null,
            },
          ]);
        } catch (auditError) {
          console.error("Unable to record US VISA workbook reader error:", {
            batchId: batch.id,
            message: auditError.message,
            code: auditError.code,
          });
        }
      }

      const failedBatch = await markBatchFailed(batch.id, error.message);

      return {
        batch: failedBatch,
        error,
        counters,
      };
    }

    throw error;
  } finally {
    await releaseUsVisaImportLock(importLockConnection);
  }
}

export default importUsVisaRawWorkbook;
