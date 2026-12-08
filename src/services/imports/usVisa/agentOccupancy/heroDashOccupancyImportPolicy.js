import { classifyPeriod } from "../agentActivity/activitySourceValues.js";

export function resolveHeroDashOccupancyPeriod(explicit = {}, detected = {}) {
  const supplied = Boolean(explicit.reportDateFrom || explicit.reportDateTo);
  const from = explicit.reportDateFrom || null;
  const to = explicit.reportDateTo || null;
  const detectedFrom = detected.reportDateFrom || null;
  const detectedTo = detected.reportDateTo || null;
  const validDetected = Boolean(classifyPeriod(detectedFrom, detectedTo));
  if (supplied) {
    if (!classifyPeriod(from, to)) {
      return { ok: false, code: "HERODASH_INVALID_REPORTING_PERIOD", message: "Enter both valid HeroDash reporting dates in order, or leave both blank." };
    }
    if (validDetected && (from !== detectedFrom || to !== detectedTo)) {
      return { ok: false, code: "HERODASH_REPORTING_PERIOD_MISMATCH", message: "The entered HeroDash reporting dates differ from the workbook dates." };
    }
    return { ok: true, reportDateFrom: from, reportDateTo: to };
  }
  return { ok: true, reportDateFrom: validDetected ? detectedFrom : null, reportDateTo: validDetected ? detectedTo : null };
}

export function manilaDateKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const value = key => parts.find(part => part.type === key).value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

// A period total can represent a production day only when both validated dates agree.
export function deriveHeroDashProductionDate(from, to) {
  return classifyPeriod(from, to) === "DAILY" ? from : null;
}

function normalizeName(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

// Match the existing utilization join's SIB- prefix normalization. Names are
// also checked to protect older rows without a verified employee ID.
function dailyIdentityKeys(row) {
  const uid = String(row.sibs_id ?? "").trim().toUpperCase().replace(/^SIB-\s*/, "").trim();
  const name = normalizeName(row.source_agent_key || row.agent_name_raw);
  return [uid && `UID:${uid}`, name && `NAME:${name}`].filter(Boolean);
}

// Invoked under the serialized US Visa import lock. Existing daily records
// include legacy NULL production dates and partial/failed batches.
export function guardHeroDashDailyCoverage(rows, existingRows) {
  const seen = new Map();
  for (const existing of existingRows) {
    for (const key of dailyIdentityKeys(existing)) seen.set(key, existing.id ?? null);
  }
  return rows.map(row => {
    if (!row.isValid || row.mappedRow.source_system !== "HERODASH" || !row.mappedRow.production_date) return row;
    const keys = dailyIdentityKeys(row.mappedRow);
    const conflict = keys.find(key => seen.has(key));
    if (conflict) return {
      ...row,
      isValid: false,
      validationErrors: [...row.validationErrors, {
        errorType: "DUPLICATE_CHECK", errorCode: "HERODASH_DAILY_COVERAGE_CONFLICT",
        fieldName: "production_date", rawValue: row.mappedRow.production_date,
        existingRowId: seen.get(conflict),
        message: "HeroDash occupancy for this employee and day already exists. Review or replace the existing batch before importing overlapping activity.",
      }],
    };
    for (const key of keys) seen.set(key, null);
    return row;
  });
}
