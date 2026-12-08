import {
  toDateValue,
  toDecimalValue,
  toIntegerValue,
  toStringValue,
} from "../../shared/valueConversionService.js";
import {
  normalizeOccupancyIntervalStart,
  toOccupancyDurationSeconds,
} from "./agentOccupancyTimeService.js";

import { deriveHeroDashProductionDate } from "./heroDashOccupancyImportPolicy.js";

export const AGENT_OCCUPANCY_PROFILE_CODES = Object.freeze({
  FUSECOM: "FUSECOM_AGENT_OCCUPANCY",
  FUSENET: "FUSENET_AGENT_OCCUPANCY",
  HERODASH: "HERODASH_AGENT_OCCUPANCY",
});

export const AGENT_OCCUPANCY_GRAINS = Object.freeze({
  DAY: "AGENT_OCCUPANCY_DAY",
  PERIOD: "AGENT_OCCUPANCY_PERIOD",
  FIFTEEN_MINUTE: "AGENT_OCCUPANCY_15_MINUTE",
  THIRTY_MINUTE: "AGENT_OCCUPANCY_30_MINUTE",
});

const SOURCE_SYSTEM_BY_PROFILE = Object.freeze({
  [AGENT_OCCUPANCY_PROFILE_CODES.FUSECOM]: "FUSECOM",
  [AGENT_OCCUPANCY_PROFILE_CODES.FUSENET]: "FUSENET",
  [AGENT_OCCUPANCY_PROFILE_CODES.HERODASH]: "HERODASH",
});

const FUSE_DURATION_FIELDS = Object.freeze({
  "Logged Time": "logged_seconds",
  "Productive Login": "productive_login_seconds",
  "Talking Time": "talking_seconds",
  "Hold Time": "hold_seconds",
  "After Call Time": "after_call_seconds",
  "Available / Idle Time": "available_idle_seconds",
  "Wrapup Time": "wrapup_seconds",
  "Chatting Time": "chatting_seconds",
  "Ringing Time": "ringing_seconds",
  "Email Time": "email_seconds",
  "Break Time": "break_seconds",
  "Lunch Time": "lunch_seconds",
  "Pre-Op Time": "pre_op_seconds",
  "Personal Time": "personal_seconds",
  "HR Meeting Time": "hr_meeting_seconds",
  "Mandatory Training Time": "mandatory_training_seconds",
  "Discretionary Training Time": "discretionary_training_seconds",
  "Training Support SME Time": "training_support_sme_seconds",
  "In Training Time": "in_training_seconds",
  "Project Time": "project_seconds",
  "Ticket Work Time": "ticket_work_seconds",
  "One on One Time": "one_on_one_seconds",
  "Team Meeting Time": "team_meeting_seconds",
  "Outbound Time": "outbound_seconds",
  "Inbound Time": "inbound_seconds",
  "Floor Support-SME Time": "floor_support_sme_seconds",
  "Paused By System Time": "paused_by_system_seconds",
  "Auto-Pause: Extension Offline Time": "auto_pause_extension_offline_seconds",
  "Auto-Pause: Ringing Timeout Time": "auto_pause_ringing_timeout_seconds",
  "Auto-Pause: Rejecting Calls Time": "auto_pause_rejecting_calls_seconds",
  "Auto-Pause: Client Offline Time": "auto_pause_client_offline_seconds",
  "Auto-Pause: Extension Busy Time": "auto_pause_extension_busy_seconds",
  "DID Inbound Call Time": "did_inbound_call_seconds",
  "Standby Time": "standby_seconds",
  "In a call": "in_call_seconds",
});

const HERO_DURATION_FIELDS = Object.freeze({
  "Work Time(Phone)": "work_time_phone_seconds",
  "Avail Time(Phone)": "avail_time_phone_seconds",
  "True Talk Time": "true_talk_seconds",
  "Shrink Hrs": "shrink_seconds",
  "Productive login": "productive_login_seconds",
  "Available / Idle time": "available_idle_seconds",
  "Lunch time": "lunch_seconds",
  "In Training time": "in_training_seconds",
  "Break time": "break_seconds",
  "Wrap-up time": "wrapup_seconds",
  "Ringing time": "ringing_seconds",
  "Talking time": "talking_seconds",
  "Hold time": "hold_seconds",
  "Inbound time": "inbound_seconds",
});

const COUNT_FIELDS = Object.freeze({
  "Answered Sessions": "answered_sessions",
  "Outbound Calls": "outbound_calls",
  "Outbound Calls w/o Skill": "outbound_calls_without_skill",
  "Internal Outbound Calls": "internal_outbound_calls",
});

function normalizeHeader(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function buildHeaderMap(rowJson = {}) {
  const map = new Map();
  for (const [key, value] of Object.entries(rowJson || {})) {
    map.set(normalizeHeader(key), value);
  }
  return map;
}

function getValue(sourceRow, headerName) {
  const map = buildHeaderMap(sourceRow?.rowJson || {});
  return map.get(normalizeHeader(headerName));
}

// The workbook validator accepts alternative source labels for the same
// employee identity. Read them consistently here as well: an accepted
// `Agent` header must not silently become a NULL canonical Agent Name.
function getFirstNonBlankValue(sourceRow, headers = []) {
  for (const header of headers) {
    const value = getValue(sourceRow, header);
    if (value !== null && value !== undefined && String(value).trim() !== "") {
      return value;
    }
  }
  return null;
}

function mapSourceIdentity(sourceRow) {
  const agentName = toStringValue(getFirstNonBlankValue(sourceRow, [
    "Agent Name", "Agent", "Agent name",
  ])).value;
  return {
    agentName,
    // Keep these as original source identifiers, not as employee lookup keys.
    agentLogin: toStringValue(getFirstNonBlankValue(sourceRow, [
      "Agent Login", "Agent login", "Login",
    ])).value,
    personalId: toStringValue(getFirstNonBlankValue(sourceRow, [
      "Personal ID", "Personal Id", "Agent ID",
    ])).value,
  };
}

function sourceSystemForProfile(profileCode) {
  return SOURCE_SYSTEM_BY_PROFILE[profileCode] || null;
}

function addConvertedValue({ mappedRow, conversionErrors, targetField, sourceHeader, rawValue, converter }) {
  const result = converter(rawValue);
  mappedRow[targetField] = result.value;
  if (!result.ok) {
    conversionErrors.push({
      fieldName: targetField,
      targetField,
      sourceHeader,
      rawValue,
      errorCode: result.errorCode,
      message: result.message,
    });
  }
}

function baseRow(sourceRow, sourceSystem, grain, options = {}) {
  return {
    source_system: sourceSystem,
    source_row_number: sourceRow.excelRowNumber ?? sourceRow.rowNumber ?? null,
    data_grain: grain,
    production_date: null,
    interval_start_utc: null,
    source_timezone: null,
    report_date_from: null,
    report_date_to: null,
    agent_name_raw: null,
    agent_login: null,
    personal_id: null,
    source_agent_key: null,
    sibs_id: null,
    mapping_status: "UNMATCHED",
    mapping_method: null,
    source_task_order: ["FUSECOM", "FUSENET", "HERODASH"].includes(sourceSystem)
      ? null
      : options.taskOrderId || null,
    task_order_id: ["FUSECOM", "FUSENET", "HERODASH"].includes(sourceSystem)
      ? null
      : options.taskOrderId || null,
  };
}

function mapFuseRow(sourceRow, profileCode, options) {
  const sourceSystem = sourceSystemForProfile(profileCode);
  const grain = options.dataGrain || AGENT_OCCUPANCY_GRAINS.FIFTEEN_MINUTE;
  const mappedRow = baseRow(sourceRow, sourceSystem, grain, options);
  const conversionErrors = [];
  mappedRow.source_timezone = options.sourceTimezone || null;

  if (grain === AGENT_OCCUPANCY_GRAINS.DAY) {
    const rawDate = getValue(sourceRow, "Date");
    const date = toDateValue(rawDate);
    mappedRow.production_date = date.value;
    mappedRow.interval_start_utc = null;
    if (!date.ok) {
      conversionErrors.push({
        fieldName: "production_date",
        targetField: "production_date",
        sourceHeader: "Date",
        rawValue: rawDate,
        errorCode: date.errorCode,
        message: date.message,
      });
    }
  } else {
    const rawDateTime = getValue(sourceRow, "Date/Time");
    const interval = normalizeOccupancyIntervalStart(
      rawDateTime,
      mappedRow.source_timezone,
    );
    mappedRow.production_date = interval.productionDate || null;
    mappedRow.interval_start_utc = interval.intervalStartUtc || null;
    if (!interval.ok) {
      conversionErrors.push({
        fieldName: "interval_start_utc",
        targetField: "interval_start_utc",
        sourceHeader: "Date/Time",
        rawValue: rawDateTime,
        errorCode: interval.errorCode,
        message: interval.message,
      });
    }
  }

  const sourceIdentity = mapSourceIdentity(sourceRow);
  mappedRow.agent_name_raw = sourceIdentity.agentName;
  mappedRow.agent_login = sourceIdentity.agentLogin;
  mappedRow.personal_id = sourceIdentity.personalId;
  // Occupancy employee identity is name-based. Keep login/personal ID only for audit.
  mappedRow.source_agent_key = sourceIdentity.agentName;

  for (const [sourceHeader, targetField] of Object.entries(COUNT_FIELDS)) {
    addConvertedValue({ mappedRow, conversionErrors, targetField, sourceHeader, rawValue: getValue(sourceRow, sourceHeader), converter: toIntegerValue });
  }
  addConvertedValue({ mappedRow, conversionErrors, targetField: "avg_calls_per_hour", sourceHeader: "AVG Calls/Hour", rawValue: getValue(sourceRow, "AVG Calls/Hour"), converter: toDecimalValue });
  addConvertedValue({ mappedRow, conversionErrors, targetField: "avg_talking_seconds", sourceHeader: "AVG Talking Time(sec)", rawValue: getValue(sourceRow, "AVG Talking Time(sec)"), converter: toDecimalValue });

  for (const [sourceHeader, targetField] of Object.entries(FUSE_DURATION_FIELDS)) {
    addConvertedValue({ mappedRow, conversionErrors, targetField, sourceHeader, rawValue: getValue(sourceRow, sourceHeader), converter: toOccupancyDurationSeconds });
  }

  return { mappedRow, rowJson: { ...(sourceRow.rowJson || {}) }, conversionErrors };
}

function mapHeroDashRow(sourceRow, headers, options) {
  const mappedRow = baseRow(sourceRow, "HERODASH", AGENT_OCCUPANCY_GRAINS.PERIOD, options);
  const conversionErrors = [];
  mappedRow.source_file_hash = options.fileHash || null;
  mappedRow.report_date_from = options.reportDateFrom || null;
  mappedRow.report_date_to = options.reportDateTo || null;
  mappedRow.production_date = deriveHeroDashProductionDate(mappedRow.report_date_from, mappedRow.report_date_to);

  const sourceIdentity = mapSourceIdentity(sourceRow);
  // HeroDash's new export labels its sole name column "Agent login".
  // Only permit this alias when the worksheet has no Agent Name/Agent header.
  // The actual import passes validated worksheet headers in both passes.
  // Direct mapper callers without headers can use the source row's full keys.
  const sourceHeaders = new Set((headers.length ? headers : Object.keys(sourceRow.rowJson || {}))
    .map((header) => normalizeHeader(typeof header === "string" ? header : header?.sourceHeader)));
  const hasNameHeader = sourceHeaders.has("agent name") || sourceHeaders.has("agent");
  const usesLoginNameHeader = !hasNameHeader && sourceHeaders.has("agent login");
  const nameCandidate = usesLoginNameHeader
    ? toStringValue(getValue(sourceRow, "Agent login")).value
    : sourceIdentity.agentName;
  mappedRow.agent_name_raw = nameCandidate;
  mappedRow.agent_login = sourceIdentity.agentLogin;
  mappedRow.personal_id = sourceIdentity.personalId;
  mappedRow.source_agent_key = nameCandidate;

  addConvertedValue({ mappedRow, conversionErrors, targetField: "answered_sessions", sourceHeader: "Answered call", rawValue: getValue(sourceRow, "Answered call"), converter: toIntegerValue });
  addConvertedValue({ mappedRow, conversionErrors, targetField: "avg_calls_per_hour", sourceHeader: "AVG calls/hour", rawValue: getValue(sourceRow, "AVG calls/hour"), converter: toDecimalValue });
  addConvertedValue({ mappedRow, conversionErrors, targetField: "avg_talking_seconds", sourceHeader: "AVG talking time (sec)", rawValue: getValue(sourceRow, "AVG talking time (sec)"), converter: toDecimalValue });

  for (const [sourceHeader, targetField] of Object.entries(HERO_DURATION_FIELDS)) {
    addConvertedValue({ mappedRow, conversionErrors, targetField, sourceHeader, rawValue: getValue(sourceRow, sourceHeader), converter: toOccupancyDurationSeconds });
  }

  return { mappedRow, rowJson: { ...(sourceRow.rowJson || {}) }, conversionErrors };
}

export function mapAgentOccupancyRow(sourceRow = {}, headers = [], options = {}) {
  const profileCode = options.profileCode;
  if ([AGENT_OCCUPANCY_PROFILE_CODES.FUSECOM, AGENT_OCCUPANCY_PROFILE_CODES.FUSENET].includes(profileCode)) {
    return mapFuseRow(sourceRow, profileCode, options);
  }
  if (profileCode === AGENT_OCCUPANCY_PROFILE_CODES.HERODASH) {
    return mapHeroDashRow(sourceRow, headers, options);
  }
  throw new Error(`Unsupported Agent Occupancy profile "${profileCode || ""}".`);
}

export function mapAgentOccupancyIdentity(sourceRow = {}, headers = [], options = {}) {
  const result = mapAgentOccupancyRow(sourceRow, headers, options).mappedRow;

  // Occupancy Personal ID and Agent Login are source-system identifiers, not
  // SiBS employee identities. Preserve them on the canonical/audit row, but
  // do not use them for employee resolution. Occupancy identity resolution is
  // intentionally name-based against the source-specific employee-ledger
  // column (FuseCom/FuseNet/HeroDash). Only the login-only HeroDash export
  // normalizes Agent login to a candidate name; no login-key lookup is enabled.
  return {
    sourceSystem: result.source_system,
    personalId: null,
    agentLogin: null,
    agentName: result.agent_name_raw,
    sourceAgentKey: result.agent_name_raw,
  };
}

export function getAgentOccupancySourceSystem(profileCode) {
  return sourceSystemForProfile(profileCode);
}
