import { manilaDateKey } from "./heroDashOccupancyImportPolicy.js";

function normalizeUid(value) {
  return String(value || "").trim();
}

function normalizeTaskOrder(value) {
  const text = String(value || "").trim().toUpperCase();
  if (!text) return null;
  const match = text.match(/\bTO\s*([0-9]+)\b/);
  return match ? `TO${Number(match[1])}` : text;
}

const NON_AGENT_ADMIN_ACCESS_VALUES = new Set([
  "1", // TA
  "2", // HR
  "3", // HR Admin
  "4", // Finance
  "5", // Manager
  "6", // Executive
  "7", // Super Admin
  "8", // Team Leader
  "9", // WFM
  "10", // SOM
]);

function normalizeAccount(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

function isExpectedNonAgent(metadata = {}) {
  const adminAccessValues = Array.isArray(metadata.adminAccessValues)
    ? metadata.adminAccessValues.map((value) => String(value || "").trim())
    : [];

  if (adminAccessValues.some((value) => NON_AGENT_ADMIN_ACCESS_VALUES.has(value))) {
    return true;
  }

  const employeeAccount = normalizeAccount(metadata.employeeAccount);
  return Boolean(employeeAccount && employeeAccount !== "US VISA");
}

function validDateKey(value) {
  const key = String(value || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(Date.parse(key + "T00:00:00Z")) && new Date(key + "T00:00:00Z").toISOString().slice(0, 10) === key ? key : null;
}

function heroDashAssignmentApplies(row, assignment, today) {
  const from = validDateKey(assignment.actualEffectiveFrom);
  const to = validDateKey(assignment.effectiveTo);
  if ((assignment.actualEffectiveFrom && !from) || (assignment.effectiveTo && !to) || (from && to && to < from)) return false;
  const status = String(assignment.rosterStatus || "").trim().toUpperCase();
  const userStatus = assignment.kronosUserStatus;
  const knownInactive = status === "INACTIVE" || (userStatus != null && String(userStatus).trim() !== "0");
  if (row.report_date_from || row.report_date_to) {
    const start = validDateKey(row.report_date_from);
    const end = validDateKey(row.report_date_to);
    // A historical period needs actual employment dates, not the 1900 fallback.
    if (!start || !end || start > end || !from || (knownInactive && !to)) return false;
    return from <= end && (!to || to >= start);
  }
  // Undated totals are current-roster evidence only. Never treat isActive:true
  // from the bulk historical scope query as proof of current employment.
  return status === "ACTIVE" && !knownInactive &&
    (!from || from <= today) && (!to || to >= today);
}

function assignmentApplies(row, assignment, today) {
  if (!assignment?.isActive) return false;
  if (row.source_system === "HERODASH" && row.data_grain === "AGENT_OCCUPANCY_PERIOD") return heroDashAssignmentApplies(row, assignment, today);
  const from = String(assignment.effectiveFrom || "").slice(0, 10);
  const to = assignment.effectiveTo ? String(assignment.effectiveTo).slice(0, 10) : null;

  if (row.data_grain === "AGENT_OCCUPANCY_PERIOD") {
    const rangeFrom = row.report_date_from;
    const rangeTo = row.report_date_to;
    if (!rangeFrom && !rangeTo) {
      // Preserve existing non-HeroDash behavior.
      return true;
    }
    if (!rangeFrom || !rangeTo || !from) return false;
    return from <= rangeTo && (!to || to >= rangeFrom);
  }

  const date = row.production_date;
  if (!date || !from) return false;
  return from <= date && (!to || to >= date);
}

export function buildOccupancyScopeIndex(assignments = []) {
  const byEmployeeUid = new Map();

  for (const assignment of assignments) {
    const uid = normalizeUid(assignment.employeeUid);
    if (!uid) continue;
    const list = byEmployeeUid.get(uid) || [];
    list.push(assignment);
    byEmployeeUid.set(uid, list);
  }

  for (const list of byEmployeeUid.values()) {
    list.sort((a, b) => {
      const dateCompare = String(b.effectiveFrom || "").localeCompare(String(a.effectiveFrom || ""));
      return dateCompare || Number(b.id || 0) - Number(a.id || 0);
    });
  }

  return byEmployeeUid;
}

export function buildOccupancyEmployeeMetadataIndex(metadataRows = []) {
  const byEmployeeUid = new Map();

  for (const metadata of metadataRows) {
    const uid = normalizeUid(metadata?.employeeUid);
    if (!uid) continue;
    byEmployeeUid.set(uid, {
      employeeUid: uid,
      employeeName: metadata.employeeName || null,
      employeeAccount: String(metadata.employeeAccount || "").trim() || null,
      adminAccessValues: Array.isArray(metadata.adminAccessValues)
        ? [...metadata.adminAccessValues]
        : [],
    });
  }

  return byEmployeeUid;
}

export function applyOccupancyIdentityAndScope(
  row = {},
  identityResult = {},
  scopeIndex = new Map(),
  employeeMetadataIndex = new Map(),
  scopeDate = manilaDateKey(),
) {
  const result = { ...row };
  const isHeroDash = result.source_system === "HERODASH" && result.data_grain === "AGENT_OCCUPANCY_PERIOD";
  if (isHeroDash) {
    result.source_task_order = null;
    result.task_order_id = null;
  }
  const matchStatus = identityResult.matchStatus || "UNMATCHED";
  result.mapping_status = matchStatus;
  result.mapping_method = identityResult.matchMethod || null;
  result.sibs_id = identityResult.employee?.employeeUid || null;

  if (matchStatus !== "MATCHED" || !result.sibs_id) {
    // Never attribute unresolved identity to a canonical Task Order.
    result.task_order_id = null;
    return result;
  }

  const assignments = (scopeIndex.get(normalizeUid(result.sibs_id)) || []).filter((assignment) =>
    assignmentApplies(result, assignment, scopeDate),
  );
  const metadata = employeeMetadataIndex.get(normalizeUid(result.sibs_id)) || null;
  if (isHeroDash) {
    const roles = assignments.map(a => String(a.employeeRole || "").trim().toUpperCase()).filter(Boolean);
    const knownNonAgent = roles.some(role => ["TEAM_LEADER", "MANAGER", "SENIOR_MANAGER"].includes(role));
    const knownAgent = roles.includes("AGENT");
    const currentMetadataNonAgent = (!result.report_date_from || result.report_date_to >= scopeDate) && metadata && isExpectedNonAgent(metadata);
    if (knownNonAgent || currentMetadataNonAgent) {
      result.mapping_status = knownNonAgent && knownAgent ? "OUT_OF_SCOPE" : "EXCLUDED_NON_AGENT";
      if (result.mapping_status === "EXCLUDED_NON_AGENT") result.occupancy_exclusion = { employeeName: metadata?.employeeName || null, employeeAccount: metadata?.employeeAccount || null };
      return result;
    }
    // An explicitly unresolved organizational role cannot prove agent scope.
    if (roles.some(role => role !== "AGENT")) {
      result.mapping_status = "OUT_OF_SCOPE";
      return result;
    }
  }
  const sourceTaskOrder = normalizeTaskOrder(result.task_order_id || result.source_task_order);
  const matchingTaskOrderAssignments = sourceTaskOrder
    ? assignments.filter((assignment) => normalizeTaskOrder(assignment.taskOrderId) === sourceTaskOrder)
    : assignments;
  // When no TO was selected, do not arbitrarily choose the
  // first assignment if a person has multiple active Task Orders on this date.
  const uniqueTaskOrders = [...new Set(matchingTaskOrderAssignments
    .map((assignment) => normalizeTaskOrder(assignment.taskOrderId))
    .filter(Boolean))];
  const selectedAssignment = uniqueTaskOrders.length === 1
    ? matchingTaskOrderAssignments.find((assignment) => normalizeTaskOrder(assignment.taskOrderId) === uniqueTaskOrders[0])
    : null;

  if (!selectedAssignment) {
    // Both ordinary out-of-scope and expected non-agent records are retained
    // without a Task Order. Do this before the early return for non-agents.
    result.task_order_id = null;
    if (assignments.length === 0 && metadata && isExpectedNonAgent(metadata)) {
      result.mapping_status = "EXCLUDED_NON_AGENT";
      result.occupancy_exclusion = {
        employeeName: metadata.employeeName || null,
        employeeAccount: metadata.employeeAccount || null,
      };
      return result;
    }

    result.mapping_status = "OUT_OF_SCOPE";
    return result;
  }

  result.task_order_id = normalizeTaskOrder(selectedAssignment.taskOrderId);
  return result;
}
