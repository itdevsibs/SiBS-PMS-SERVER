// Production-date raw data coverage repository for the Import Repository.
// Groups coverage strictly by row-level production dates inside committed batches
// (never by file upload timestamp) using bounded, indexed date-range queries.
import { pmsDb, pmsTables } from "../../../config/db.js";
import { getAuthoritativeManilaSqlDateTime } from "../../../services/shared/manilaTimeService.js";

const TIME_ZONE = "+08:00";
const ACCOUNT = "US VISA";
const MAX_RANGE_DAYS = 93;
const VALID_BATCH_STATUSES = Object.freeze(["COMPLETED", "COMPLETED_WITH_ERRORS"]);

const TOOL_NAMES = Object.freeze({
  Fusecom: "FUSECOM",
  FuseNet: "FUSENET",
  HeroDash: "HERO",
  "MS Dynamics": "EMAIL",
  "Quality Audit": "QUALITY",
});

export const PRODUCTION_COVERAGE_TYPES = Object.freeze([
  {
    key: "calls",
    label: "Call Details",
    level: "CALL DETAILS",
    cadence: "daily",
    aliases: ["calls", "call", "call_details", "call details", "call_report", "call_eod", "agent_level"],
    tools: ["Fusecom", "FuseNet", "HeroDash"],
    profileCodes: ["CALL_DETAILS", "CALL_REPORT", "CALL_EOD", "AGENT_LEVEL"],
    sources: [
      {
        tableKey: "usVisaRawCalls",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: false,
        hasIngestionStatus: false,
      },
    ],
  },
  {
    key: "skill_statistics",
    label: "Skill Statistics",
    level: "SKILL STATISTICS",
    cadence: "daily",
    aliases: ["skill_statistics", "skill statistics", "skill_stats", "queue"],
    tools: ["Fusecom", "FuseNet", "HeroDash"],
    profileCodes: ["SKILL_STATISTICS"],
    sources: [
      {
        tableKey: "usVisaRawSkillStatistics",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: false,
        hasIngestionStatus: false,
      },
    ],
  },
  {
    key: "documented_calls",
    label: "Documented Calls (AHT)",
    level: "DOCUMENTED CALLS",
    cadence: "daily",
    aliases: ["documented_calls", "documented calls", "documented_calls_aht", "aht"],
    tools: ["MS Dynamics"],
    profileCodes: ["DOCUMENTED_CALLS"],
    sources: [
      {
        tableKey: "usVisaRawDocumentedCalls",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: false,
        hasIngestionStatus: false,
      },
    ],
  },
  {
    key: "chats",
    label: "Chat Details",
    level: "CHAT DETAILS",
    cadence: "daily",
    aliases: ["chats", "chat", "chat_details", "chat details", "chat_report", "chat_eod"],
    tools: ["Fusecom", "FuseNet", "HeroDash"],
    profileCodes: ["CHAT_DETAILS", "CHAT_REPORT", "CHAT_EOD"],
    sources: [
      {
        tableKey: "usVisaRawChats",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: false,
        hasIngestionStatus: false,
      },
    ],
  },
  {
    key: "occupancy",
    label: "Agent Occupancy",
    level: "AGENT OCCUPANCY",
    cadence: "daily",
    aliases: ["occupancy", "agent_occupancy", "agent occupancy"],
    tools: ["Fusecom", "FuseNet", "HeroDash"],
    profileCodes: ["AGENT_OCCUPANCY"],
    sources: [
      {
        tableKey: "usVisaRawAgentOccupancy",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: true,
        hasIngestionStatus: false,
      },
    ],
  },
  {
    key: "agent_activity",
    label: "Agent Activity & Breaks",
    level: "AGENT ACTIVITY & BREAKS",
    cadence: "daily",
    aliases: [
      "agent_activity",
      "agent activity",
      "agent_activity_breaks",
      "agent activity & breaks",
      "agent_activity_productive_breaks",
      "agent activity - productive breaks",
    ],
    tools: ["Fusecom", "FuseNet", "HeroDash"],
    profileCodes: [
      "FUSECOM_AGENT_ACTIVITY",
      "FUSENET_AGENT_ACTIVITY",
      "HERODASH_AGENT_ACTIVITY_PRODUCTIVE_BREAKS",
    ],
    exactProfileCodes: true,
    sources: [
      {
        tableKey: "usVisaRawAgentActivity",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: true,
        hasIngestionStatus: true,
      },
      {
        tableKey: "usVisaRawAgentSystemAutoPauses",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: false,
        hasIngestionStatus: true,
      },
    ],
  },
  {
    key: "agent_login_logout",
    label: "Agent Login & Logout",
    level: "AGENT LOGIN & LOGOUT",
    cadence: "daily",
    aliases: ["agent_login_logout", "agent login & logout", "login_logout", "herodash_agent_login_logout"],
    tools: ["HeroDash"],
    profileCodes: ["HERODASH_AGENT_LOGIN_LOGOUT"],
    exactProfileCodes: true,
    sources: [
      {
        tableKey: "usVisaRawAgentLoginSessions",
        dateColumn: "production_date",
        isDateTime: false,
        hasTaskOrderCol: false,
        hasIngestionStatus: true,
      },
    ],
  },
  {
    key: "agent_performance_by_skill",
    label: "Agent Performance By Skill",
    level: "AGENT PERFORMANCE BY SKILL",
    cadence: "daily",
    aliases: [
      "agent_performance_by_skill",
      "agent performance by skill",
      "performance_by_skill",
      "herodash_agent_performance_by_skill",
    ],
    tools: ["HeroDash"],
    profileCodes: ["PERFORMANCE_BY_SKILL"],
    sources: [
      {
        tableKey: "usVisaRawAgentPerformanceBySkill",
        dateColumn: "report_date",
        isDateTime: false,
        hasTaskOrderCol: true,
        hasIngestionStatus: true,
      },
    ],
  },
  {
    key: "emails",
    label: "Email Raw Data",
    level: "EMAIL LEVEL",
    cadence: "daily",
    aliases: ["emails", "email", "email_level", "email level", "email_raw_data", "email raw data"],
    tools: ["MS Dynamics"],
    profileCodes: ["EMAIL"],
    sources: [
      {
        tableKey: "usVisaRawEmailCases",
        dateColumn: "created_on",
        isDateTime: true,
        hasTaskOrderCol: false,
        hasIngestionStatus: false,
      },
    ],
  },
  {
    key: "quality_audit",
    label: "Quality Audit",
    level: "QUALITY AUDIT",
    cadence: "weekly",
    aliases: ["quality_audit", "quality audit", "qa"],
    tools: ["Quality Audit"],
    profileCodes: ["QUALITY_AUDIT"],
    sources: [
      {
        tableKey: "usVisaQualityAudits",
        dateColumn: "audit_date",
        isDateTime: false,
        hasTaskOrderCol: true,
        hasIngestionStatus: false,
      },
    ],
  },
]);

const TYPE_LOOKUP = new Map();
for (const entry of PRODUCTION_COVERAGE_TYPES) {
  TYPE_LOOKUP.set(entry.key.toLowerCase(), entry);
  TYPE_LOOKUP.set(entry.level.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    TYPE_LOOKUP.set(alias.toLowerCase(), entry);
  }
}

function parseYmdDate(value, fieldName) {
  const text = String(value || "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) {
    throw Object.assign(new Error(`${fieldName} must be in YYYY-MM-DD format.`), { status: 400 });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day, 12));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw Object.assign(new Error(`${fieldName} is not a valid calendar date.`), { status: 400 });
  }
  return { text, date: parsed };
}

export function enumerateDateKeys(startDate, endDate) {
  const start = parseYmdDate(startDate, "startDate").date;
  const end = parseYmdDate(endDate, "endDate").date;
  const keys = [];
  for (let cursor = new Date(start.getTime()); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const y = cursor.getUTCFullYear();
    const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    const d = String(cursor.getUTCDate()).padStart(2, "0");
    keys.push(`${y}-${m}-${d}`);
  }
  return keys;
}

export function resolveReportTypeDefinition(rawValue) {
  const normalized = String(rawValue || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized || normalized === "all" || normalized === "all level") return null;
  return TYPE_LOOKUP.get(normalized) || TYPE_LOOKUP.get(normalized.replace(/[^a-z0-9]+/g, "_")) || null;
}

export function parseProductionCoverageRequest(query = {}) {
  const start = parseYmdDate(query.startDate, "startDate");
  const end = parseYmdDate(query.endDate, "endDate");

  if (start.date > end.date) {
    throw Object.assign(new Error("startDate must be on or before endDate."), { status: 400 });
  }

  const spanDays = Math.floor((end.date - start.date) / 86_400_000) + 1;
  if (spanDays > MAX_RANGE_DAYS) {
    throw Object.assign(
      new Error(`Date range cannot exceed ${MAX_RANGE_DAYS} days.`),
      { status: 400 },
    );
  }

  const rawTool = String(query.tool || "ALL").trim();
  let canonicalTool = "ALL";
  if (rawTool && rawTool.toUpperCase() !== "ALL") {
    const matchedTool = Object.keys(TOOL_NAMES).find(
      (key) => key.toLowerCase() === rawTool.toLowerCase(),
    );
    if (!matchedTool) {
      throw Object.assign(new Error("Unknown source system."), { status: 400 });
    }
    canonicalTool = matchedTool;
  }

  const rawReportType = String(query.reportType || query.level || "ALL").trim();
  let selectedTypes = [...PRODUCTION_COVERAGE_TYPES];

  if (rawReportType && rawReportType.toUpperCase() !== "ALL" && rawReportType.toUpperCase() !== "ALL LEVEL") {
    const tokens = rawReportType
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    const resolved = [];
    const seen = new Set();
    for (const token of tokens) {
      if (token.toUpperCase() === "ALL") {
        selectedTypes = [...PRODUCTION_COVERAGE_TYPES];
        resolved.length = 0;
        break;
      }
      const match = resolveReportTypeDefinition(token);
      if (!match) {
        throw Object.assign(new Error(`Unknown reportType "${token}".`), { status: 400 });
      }
      if (!seen.has(match.key)) {
        seen.add(match.key);
        resolved.push(match);
      }
    }
    if (resolved.length) {
      selectedTypes = resolved;
    }
  }

  if (canonicalTool !== "ALL") {
    selectedTypes = selectedTypes.filter((type) => type.tools.includes(canonicalTool));
  }

  const account = String(query.account || "All Accounts").trim().toUpperCase();
  const taskOrder = String(query.taskOrder || "").trim().slice(0, 50);

  return {
    startDate: start.text,
    endDate: end.text,
    reportTypes: selectedTypes,
    reportTypeKeys: selectedTypes.map((item) => item.key),
    tool: canonicalTool,
    account,
    taskOrder: taskOrder && taskOrder.toUpperCase() !== "ALL" ? taskOrder : "",
  };
}

function buildToolSqlClause(tool, params) {
  if (!tool || tool === "ALL") return "";
  if (tool === "MS Dynamics") {
    return ` AND (UPPER(COALESCE(p.profile_code, '')) IN ('US_VISA_EMAIL_RAW_DATA', 'US_VISA_DOCUMENTED_CALLS')
      OR UPPER(COALESCE(p.report_type, '')) IN ('EMAIL', 'EMAIL_RAW_DATA', 'DOCUMENTED_CALLS')
      OR UPPER(COALESCE(b.source_system, '')) IN ('EMAIL', 'MS DYNAMICS', 'MS_DYNAMICS', 'DYNAMICS', 'MICROSOFT DYNAMICS'))`;
  }
  const term = TOOL_NAMES[tool];
  params.push(`%${term}%`, `%${term}%`);
  return " AND (UPPER(COALESCE(b.source_system, '')) LIKE ? OR UPPER(COALESCE(p.profile_code, '')) LIKE ?)";
}

function buildProfileFilterClause(typeDef, params) {
  if (!typeDef.profileCodes?.length) return "";
  if (typeDef.exactProfileCodes) {
    params.push(...typeDef.profileCodes);
    return ` AND UPPER(COALESCE(p.profile_code, '')) IN (${typeDef.profileCodes.map(() => "?").join(", ")})`;
  }
  params.push(...typeDef.profileCodes.map((code) => `%${code}%`));
  return ` AND (${typeDef.profileCodes.map(() => "UPPER(COALESCE(p.profile_code, '')) LIKE ?").join(" OR ")})`;
}

async function queryWithTimezone(sql, values) {
  const connection = await pmsDb.getConnection();
  try {
    await connection.query("SET time_zone = ?", [TIME_ZONE]);
    const [rows] = await connection.query(sql, values);
    return rows;
  } finally {
    connection.release();
  }
}

async function queryCoverageRowsForType(typeDef, filters) {
  const allRows = [];

  for (const source of typeDef.sources) {
    const tableName = pmsTables[source.tableKey];
    if (!tableName) continue;

    const params = [];
    const dateExpr = source.isDateTime
      ? `DATE_FORMAT(t.${source.dateColumn}, '%Y-%m-%d')`
      : `DATE_FORMAT(t.${source.dateColumn}, '%Y-%m-%d')`;

    let datePredicate;
    if (source.isDateTime) {
      datePredicate = `t.${source.dateColumn} >= ? AND t.${source.dateColumn} < DATE_ADD(?, INTERVAL 1 DAY)`;
      params.push(`${filters.startDate} 00:00:00`, `${filters.endDate} 00:00:00`);
    } else {
      datePredicate = `t.${source.dateColumn} >= ? AND t.${source.dateColumn} <= ?`;
      params.push(filters.startDate, filters.endDate);
    }

    const statusPlaceholders = VALID_BATCH_STATUSES.map(() => "?").join(", ");
    params.push(...VALID_BATCH_STATUSES);

    let extraSql = "";
    if (source.hasIngestionStatus) {
      extraSql += " AND (t.ingestion_status IS NULL OR t.ingestion_status = 'ACCEPTED')";
    }
    if (filters.taskOrder) {
      if (source.hasTaskOrderCol) {
        extraSql += " AND (t.task_order_id = ? OR b.task_order_id = ?)";
        params.push(filters.taskOrder, filters.taskOrder);
      } else {
        extraSql += " AND b.task_order_id = ?";
        params.push(filters.taskOrder);
      }
    }
    extraSql += buildToolSqlClause(filters.tool, params);

    const sql = `
      SELECT
        ${dateExpr} AS production_date,
        b.id AS batch_id,
        b.batch_code,
        b.source_filename,
        b.source_system,
        b.status,
        b.completed_at,
        b.created_at,
        COUNT(*) AS row_count
      FROM ${tableName} t
      INNER JOIN ${pmsTables.usVisaImportBatches} b ON b.id = t.batch_id
      LEFT JOIN ${pmsTables.usVisaImportProfiles} p ON p.id = b.import_profile_id
      WHERE ${datePredicate}
        AND b.status IN (${statusPlaceholders})
        AND COALESCE(b.valid_rows, 0) > 0
        ${extraSql}
      GROUP BY ${dateExpr}, b.id, b.batch_code, b.source_filename, b.source_system, b.status, b.completed_at, b.created_at
    `;

    try {
      const rows = await queryWithTimezone(sql, params);
      for (const row of rows) {
        if (!row.production_date || Number(row.row_count) <= 0) continue;
        allRows.push({
          reportType: typeDef.key,
          productionDate: row.production_date,
          batchId: Number(row.batch_id),
          batchCode: row.batch_code || null,
          fileName: row.source_filename || "Unnamed import",
          sourceSystem: row.source_system || null,
          status: row.status,
          importedAt: row.completed_at || row.created_at || null,
          rowCount: Number(row.row_count) || 0,
        });
      }
    } catch (error) {
      // Optional tables may not exist in older environments.
      if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
    }
  }

  return allRows;
}

async function queryFailedAttempts(filters) {
  if (!filters.reportTypes.length) return [];

  const results = await Promise.all(
    filters.reportTypes.map(async (typeDef) => {
      const params = [filters.endDate, filters.startDate];
      let extraSql = buildProfileFilterClause(typeDef, params);
      if (filters.taskOrder) {
        extraSql += " AND b.task_order_id = ?";
        params.push(filters.taskOrder);
      }
      extraSql += buildToolSqlClause(filters.tool, params);

      const sql = `
        SELECT
          b.id AS batch_id,
          b.batch_code,
          b.source_filename,
          b.source_system,
          b.status,
          DATE_FORMAT(b.report_date_from, '%Y-%m-%d') AS report_date_from,
          DATE_FORMAT(b.report_date_to, '%Y-%m-%d') AS report_date_to,
          b.error_message,
          b.created_at
        FROM ${pmsTables.usVisaImportBatches} b
        LEFT JOIN ${pmsTables.usVisaImportProfiles} p ON p.id = b.import_profile_id
        WHERE b.status = 'FAILED'
          AND b.report_date_from IS NOT NULL
          AND b.report_date_to IS NOT NULL
          AND b.report_date_from <= ?
          AND b.report_date_to >= ?
          ${extraSql}
        ORDER BY b.created_at DESC
        LIMIT 200
      `;

      const rows = await queryWithTimezone(sql, params);
      return rows.map((row) => ({
        reportType: typeDef.key,
        batchId: Number(row.batch_id),
        batchCode: row.batch_code || null,
        fileName: row.source_filename || "Unnamed import",
        sourceSystem: row.source_system || null,
        status: row.status,
        reportDateFrom: row.report_date_from,
        reportDateTo: row.report_date_to,
        errorMessage: row.error_message || null,
        createdAt: row.created_at || null,
      }));
    }),
  );

  return results.flat();
}

function toIsoStringManila(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.includes("Z") || raw.includes("+") ? raw : `${raw.replace(" ", "T")}+08:00`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Pure aggregation builder for production-date coverage.
 * Exported separately so unit tests can verify every coverage rule deterministically.
 */
export function buildProductionCoveragePayload({
  startDate,
  endDate,
  today,
  expectedReportTypes,
  coverageRows = [],
  failedBatches = [],
}) {
  const dateKeys = enumerateDateKeys(startDate, endDate);
  const expectedMeta = expectedReportTypes.map((type) => ({
    key: type.key,
    label: type.label,
    level: type.level,
    cadence: type.cadence,
  }));
  const expectedKeys = expectedMeta.map((item) => item.key);
  const labelByKey = new Map(expectedMeta.map((item) => [item.key, item.label]));

  // Map<dateKey, Map<reportType, { rowCount, latestImportedAt, batches: Map<batchId, batch> }>>
  const dayTypeMap = new Map();
  for (const row of coverageRows) {
    if (!row.productionDate || !row.reportType || Number(row.rowCount) <= 0) continue;
    if (!dayTypeMap.has(row.productionDate)) {
      dayTypeMap.set(row.productionDate, new Map());
    }
    const perType = dayTypeMap.get(row.productionDate);
    if (!perType.has(row.reportType)) {
      perType.set(row.reportType, {
        rowCount: 0,
        latestImportedAt: null,
        batches: new Map(),
      });
    }
    const bucket = perType.get(row.reportType);
    const count = Number(row.rowCount) || 0;
    bucket.rowCount += count;

    const importedIso = toIsoStringManila(row.importedAt);
    if (importedIso && (!bucket.latestImportedAt || importedIso > bucket.latestImportedAt)) {
      bucket.latestImportedAt = importedIso;
    }

    const existingBatch = bucket.batches.get(row.batchId);
    if (existingBatch) {
      existingBatch.rowCount += count;
    } else {
      bucket.batches.set(row.batchId, {
        batchId: row.batchId,
        batchCode: row.batchCode || null,
        fileName: row.fileName,
        sourceSystem: row.sourceSystem || null,
        status: String(row.status || "COMPLETED").toLowerCase(),
        rowCount: count,
      });
    }
  }

  // Map<dateKey, Array<failedAttempt>>
  const failedByDate = new Map();
  for (const failed of failedBatches) {
    if (!failed.reportDateFrom || !failed.reportDateTo) continue;
    const clampedStart = failed.reportDateFrom < startDate ? startDate : failed.reportDateFrom;
    const clampedEnd = failed.reportDateTo > endDate ? endDate : failed.reportDateTo;
    if (clampedStart > clampedEnd) continue;
    for (const key of enumerateDateKeys(clampedStart, clampedEnd)) {
      if (!failedByDate.has(key)) failedByDate.set(key, []);
      failedByDate.get(key).push({
        reportType: failed.reportType,
        label: labelByKey.get(failed.reportType) || failed.reportType,
        batchId: failed.batchId,
        batchCode: failed.batchCode,
        fileName: failed.fileName,
        status: "failed",
      });
    }
  }

  const missingCountByType = Object.fromEntries(expectedKeys.map((key) => [key, 0]));
  let elapsedDays = 0;
  let completeDays = 0;
  let partialDays = 0;
  let missingDays = 0;

  const days = {};
  for (const dateKey of dateKeys) {
    const isFuture = dateKey > today;
    const perType = dayTypeMap.get(dateKey) || new Map();

    const coveredTypes = [];
    const missingTypes = [];

    for (const key of expectedKeys) {
      const bucket = perType.get(key);
      if (bucket && bucket.rowCount > 0) {
        const batches = [...bucket.batches.values()].sort((a, b) => b.batchId - a.batchId);
        coveredTypes.push({
          reportType: key,
          label: labelByKey.get(key) || key,
          rowCount: bucket.rowCount,
          batchCount: batches.length,
          latestImportedAt: bucket.latestImportedAt,
          batches,
        });
      } else {
        missingTypes.push(key);
        if (!isFuture) {
          missingCountByType[key] = (missingCountByType[key] || 0) + 1;
        }
      }
    }

    const expectedCount = expectedKeys.length;
    const coveredCount = coveredTypes.length;

    let status;
    if (isFuture) {
      status = "future";
    } else if (expectedCount === 0) {
      status = "complete";
    } else if (coveredCount >= expectedCount) {
      status = "complete";
      completeDays += 1;
    } else if (coveredCount > 0) {
      status = "partial";
      partialDays += 1;
    } else {
      status = "missing";
      missingDays += 1;
    }

    if (!isFuture) {
      elapsedDays += 1;
    }

    const failedAttempts = failedByDate.get(dateKey) || [];

    days[dateKey] = {
      date: dateKey,
      status,
      coveredCount,
      expectedCount,
      coveredTypes,
      missingTypes,
      ...(failedAttempts.length ? { failedAttempts } : {}),
    };
  }

  return {
    range: {
      startDate,
      endDate,
      today,
    },
    expectedReportTypes: expectedMeta,
    summary: {
      elapsedDays,
      completeDays,
      partialDays,
      missingDays,
      missingCountByType,
    },
    days,
  };
}

export async function getProductionCoverage(filters) {
  const today = getAuthoritativeManilaSqlDateTime().slice(0, 10);

  // Import Repository currently scopes to US VISA; return empty coverage cleanly for other accounts.
  if (filters.account !== "ALL ACCOUNTS" && filters.account !== ACCOUNT) {
    return buildProductionCoveragePayload({
      startDate: filters.startDate,
      endDate: filters.endDate,
      today,
      expectedReportTypes: filters.reportTypes,
      coverageRows: [],
      failedBatches: [],
    });
  }

  const [perTypeRows, failedBatches] = await Promise.all([
    Promise.all(filters.reportTypes.map((typeDef) => queryCoverageRowsForType(typeDef, filters))),
    queryFailedAttempts(filters),
  ]);

  return buildProductionCoveragePayload({
    startDate: filters.startDate,
    endDate: filters.endDate,
    today,
    expectedReportTypes: filters.reportTypes,
    coverageRows: perTypeRows.flat(),
    failedBatches,
  });
}
