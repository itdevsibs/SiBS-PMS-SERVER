import crypto from "node:crypto";

const CONTENT_FIELDS = [
  "source_system",
  "data_grain",
  "production_date",
  "interval_start_utc",
  "source_timezone",
  "report_date_from",
  "report_date_to",
  "agent_name_raw",
  "agent_login",
  "personal_id",
  "source_agent_key",
  "source_task_order",
  "task_order_id",
  "logged_seconds",
  "productive_login_seconds",
  "answered_sessions",
  "outbound_calls",
  "outbound_calls_without_skill",
  "internal_outbound_calls",
  "avg_calls_per_hour",
  "avg_talking_seconds",
  "talking_seconds",
  "hold_seconds",
  "after_call_seconds",
  "available_idle_seconds",
  "wrapup_seconds",
  "chatting_seconds",
  "ringing_seconds",
  "email_seconds",
  "break_seconds",
  "lunch_seconds",
  "pre_op_seconds",
  "personal_seconds",
  "hr_meeting_seconds",
  "mandatory_training_seconds",
  "discretionary_training_seconds",
  "training_support_sme_seconds",
  "in_training_seconds",
  "project_seconds",
  "ticket_work_seconds",
  "one_on_one_seconds",
  "team_meeting_seconds",
  "outbound_seconds",
  "inbound_seconds",
  "floor_support_sme_seconds",
  "paused_by_system_seconds",
  "auto_pause_extension_offline_seconds",
  "auto_pause_ringing_timeout_seconds",
  "auto_pause_rejecting_calls_seconds",
  "auto_pause_client_offline_seconds",
  "auto_pause_extension_busy_seconds",
  "did_inbound_call_seconds",
  "standby_seconds",
  "in_call_seconds",
  "work_time_phone_seconds",
  "avail_time_phone_seconds",
  "true_talk_seconds",
  "shrink_seconds",
];

function normalize(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim().replace(/\s+/g, " ").toUpperCase();
}

function hash(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function buildAgentOccupancyIdentityParts(row = {}) {
  // Occupancy business identity is name-based. Agent Login and Personal ID
  // are audit-only fields and must not become the employee identity fallback.
  const sourceAgentKey = row.source_agent_key || row.agent_name_raw;
  const taskOrderId = row.task_order_id || row.source_task_order;

  if (row.data_grain === "AGENT_OCCUPANCY_PERIOD") {
    return [
      normalize(row.source_system),
      // HeroDash period business identity must not change with roster corrections.
      normalize(row.source_system === "HERODASH" ? null : taskOrderId),
      normalize(row.data_grain),
      normalize(row.source_file_hash),
      normalize(sourceAgentKey),
    ];
  }

  if (["AGENT_OCCUPANCY_15_MINUTE", "AGENT_OCCUPANCY_30_MINUTE"].includes(row.data_grain)) {
    return [
      normalize(row.source_system),
      normalize(taskOrderId),
      normalize(row.data_grain),
      normalize(row.interval_start_utc),
      normalize(sourceAgentKey),
    ];
  }

  return [
    normalize(row.source_system),
    normalize(row.data_grain),
    normalize(row.production_date),
    normalize(sourceAgentKey),
    normalize(taskOrderId),
  ];
}

export function createAgentOccupancyIdentityHash(row = {}) {
  return hash(buildAgentOccupancyIdentityParts(row));
}

export function createAgentOccupancyContentHash(row = {}) {
  return hash(CONTENT_FIELDS.map((fieldName) => {
    // Older FuseNet imports stored the manually selected TO in source_task_order.
    // Preserve the hash of an otherwise identical historical row without
    // fabricating a source value in the newly imported canonical record.
    const value = fieldName === "source_task_order" && row.source_system === "FUSENET"
      ? (row.source_task_order || row.task_order_id)
      : row[fieldName];
    return [fieldName, normalize(value)];
  }));
}

export function getAgentOccupancyContentFields() {
  return [...CONTENT_FIELDS];
}

// Preserve historical hashes after manual attribution. Older occupancy hashes
// contain a derived Task Order, so a corrected assignment changes the incoming
// hash even when the original source evidence is unchanged.
export function originalUnmappedOccupancyHash(row) {
  return createAgentOccupancyIdentityHash({ ...row, task_order_id: null });
}

export function reconcileResolvedOccupancyHashes(existingByHash, preparedRows) {
  const index = new Map(existingByHash);
  for (const row of preparedRows) {
    if (!row.isValid) continue;
    const direct = index.get(row.rowHash);
    const candidate = direct || index.get(originalUnmappedOccupancyHash(row.mappedRow));
    if (!candidate?.manualResolution) continue;
    const originalContent = createAgentOccupancyContentHash({
      ...row.mappedRow, task_order_id: candidate.previousTaskOrder,
    });
    // Equal source evidence is a duplicate; different evidence is a conflict.
    // Neither becomes a second canonical row solely due to a corrected TO.
    index.set(row.rowHash, {
      ...candidate,
      contentHash: originalContent === candidate.contentHash ? row.contentHash : candidate.contentHash,
    });
  }
  return index;
}
