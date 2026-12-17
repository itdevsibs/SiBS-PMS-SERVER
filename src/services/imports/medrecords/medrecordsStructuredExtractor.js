import { normalizeAgentIdentity, validateDate } from './medrecordsValidation.js';

function optionalTrimmedString(value, maxLength) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return maxLength ? s.slice(0, maxLength) : s;
}

export function parseOptionalBooleanFlag(value) {
  if (value == null) return { valid: true, value: null };
  const s = String(value).trim();
  if (!s) return { valid: true, value: null };
  const lower = s.toLowerCase();
  if (lower === '0' || lower === 'false') return { valid: true, value: 0 };
  if (lower === '1' || lower === 'true') return { valid: true, value: 1 };
  return { valid: false, value: null };
}

export function parseOptionalNonNegativeInt(value) {
  if (value == null) return { valid: true, value: null };
  const s = String(value).trim();
  if (!s) return { valid: true, value: null };
  if (!/^\d+$/.test(s)) return { valid: false, value: null };
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n < 0) return { valid: false, value: null };
  return { valid: true, value: n };
}

export function parseOptionalNonNegativeDecimal(value) {
  if (value == null) return { valid: true, value: null };
  const s = String(value).trim();
  if (!s) return { valid: true, value: null };

  const hmsMatch = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d+))?$/.exec(s);
  if (hmsMatch) {
    const [, h, m, sec, frac = ''] = hmsMatch;
    const totalSeconds = Number(h) * 3600 + Number(m) * 60 + Number(sec);
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return { valid: false, value: null };
    return {
      valid: true,
      value: frac ? `${totalSeconds}.${frac.slice(0, 4)}` : String(totalSeconds),
    };
  }

  if (!/^\d+(\.\d+)?$/.test(s)) return { valid: false, value: null };
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return { valid: false, value: null };
  const [intPart, fracPart = ''] = s.split('.');
  return {
    valid: true,
    value: fracPart ? `${intPart}.${fracPart.slice(0, 4)}` : intPart,
  };
}

export function parseOptionalDateTime(value) {
  if (value == null) return { valid: true, value: null };
  const s = String(value).trim();
  if (!s) return { valid: true, value: null };
  try {
    validateDate(s, false);
    return { valid: true, value: s };
  } catch {
    return { valid: false, value: null };
  }
}

function toDateOnly(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * Resolves an agent's identity against time-bounded ledger entries.
 * Never guesses across overlapping windows or missing entries.
 */
export function resolveEmployeeMapping(agentNameRaw, eventAt, ledgerEntries = []) {
  const raw = agentNameRaw == null ? '' : String(agentNameRaw).trim();
  if (!raw) {
    return {
      agentNameRaw: null,
      agentNameKey: null,
      employeeMappingId: null,
      kronosEmployeeId: null,
      sibsId: null,
      mappingStatus: 'NOT_APPLICABLE',
    };
  }

  const key = normalizeAgentIdentity(raw);
  const eventDate = String(eventAt).slice(0, 10);

  const matches = ledgerEntries.filter((entry) => {
    if (entry.agent_name_key !== key) return false;
    const from = toDateOnly(entry.effective_from);
    const to = toDateOnly(entry.effective_to);
    return from <= eventDate && (to === null || to > eventDate);
  });

  if (matches.length > 1) {
    return {
      agentNameRaw: raw.slice(0, 255),
      agentNameKey: key,
      employeeMappingId: null,
      kronosEmployeeId: null,
      sibsId: null,
      mappingStatus: 'AMBIGUOUS',
    };
  }

  if (matches.length === 0) {
    return {
      agentNameRaw: raw.slice(0, 255),
      agentNameKey: key,
      employeeMappingId: null,
      kronosEmployeeId: null,
      sibsId: null,
      mappingStatus: 'UNMAPPED',
    };
  }

  const match = matches[0];
  return {
    agentNameRaw: raw.slice(0, 255),
    agentNameKey: key,
    employeeMappingId: Number(match.id),
    kronosEmployeeId: match.kronos_employee_id != null ? Number(match.kronos_employee_id) : null,
    sibsId: match.sibs_id != null ? String(match.sibs_id) : null,
    mappingStatus: match.mapping_status,
  };
}

function toRowHashBuffer(rowSha256) {
  if (Buffer.isBuffer(rowSha256)) return rowSha256;
  if (typeof rowSha256 === 'string') return Buffer.from(rowSha256, 'hex');
  return Buffer.from(rowSha256);
}

/**
 * Extracts a single raw CALLS JSON row into a structured medrecords_raw_calls record.
 * Excludes caller/callee PII (Caller ID, Called Number, Client Name, Client Email, Phone Number, Voice Recording).
 */
export function extractCallRow({ rawRow, scope, ledgerEntries }) {
  const json = typeof rawRow.row_json === 'string' ? JSON.parse(rawRow.row_json) : rawRow.row_json;
  let invalid = false;

  const callId = json['Call ID'] == null ? '' : String(json['Call ID']);
  if (!callId) invalid = true;

  const callAt = parseOptionalDateTime(json['Call Date']);
  const hangupAt = parseOptionalDateTime(json['Hang Up Date']);
  const queueAt = parseOptionalDateTime(json['Queue Date']);
  const acdAt = parseOptionalDateTime(json['ACD Date']);
  const connectionAt = parseOptionalDateTime(json['Connection Date']);

  if (!callAt.valid || !callAt.value || !hangupAt.valid || !hangupAt.value) invalid = true;
  if (!queueAt.valid || !acdAt.valid || !connectionAt.valid) invalid = true;
  if (callAt.value && hangupAt.value && hangupAt.value < callAt.value) invalid = true;

  const callDirection = optionalTrimmedString(json['Call Direction'], 16);
  if (!callDirection) invalid = true;

  const isQueued = parseOptionalBooleanFlag(json['Queued']);
  const isAnswered = parseOptionalBooleanFlag(json['Answered']);
  const isAssigned = parseOptionalBooleanFlag(json['Assigned']);
  const isAbandoned = parseOptionalBooleanFlag(json['Abandoned']);
  const isDequeued = parseOptionalBooleanFlag(json['Dequeue']);
  const isShortCall = parseOptionalBooleanFlag(json['Short Call']);
  const isWithinSla = parseOptionalBooleanFlag(json['Service Level']);
  const isVoicemail = parseOptionalBooleanFlag(json['Voicemail']);
  const isLocalRelease = parseOptionalBooleanFlag(json['Local Release']);

  for (const b of [isQueued, isAnswered, isAssigned, isAbandoned, isDequeued, isShortCall, isWithinSla, isVoicemail, isLocalRelease]) {
    if (!b.valid) invalid = true;
  }

  const holdCount = parseOptionalNonNegativeInt(json['Hold']);
  const waitSeconds = parseOptionalNonNegativeDecimal(json['Wait Duration']);
  const callSeconds = parseOptionalNonNegativeDecimal(json['Call Duration']);
  const holdSeconds = parseOptionalNonNegativeDecimal(json['Hold Duration']);
  const ivrSeconds = parseOptionalNonNegativeDecimal(json['IVR Elapsed Time']);
  const voicemailSeconds = parseOptionalNonNegativeDecimal(json['Voicemail Duration']);

  for (const d of [holdCount, waitSeconds, callSeconds, holdSeconds, ivrSeconds, voicemailSeconds]) {
    if (!d.valid) invalid = true;
  }

  const mapping = resolveEmployeeMapping(json['Agent'], callAt.value || '1970-01-01', ledgerEntries);

  return {
    account_id: scope.accountId,
    source_tenant: scope.sourceTenant,
    batch_id: Number(rawRow.batch_id),
    raw_import_row_id: Number(rawRow.id),
    source_row_number: Number(rawRow.source_row_number),
    call_id: callId.slice(0, 255),
    call_unique_id: optionalTrimmedString(json['Call Unique ID'], 64),
    call_at: callAt.value,
    queue_at: queueAt.value,
    acd_at: acdAt.value,
    connection_at: connectionAt.value,
    hangup_at: hangupAt.value,
    source_interval: optionalTrimmedString(json['Interval'], 8),
    call_direction: callDirection,
    queue_name: optionalTrimmedString(json['Queue'], 100),
    acd_first_queue: optionalTrimmedString(json['ACD First Queue'], 100),
    last_attendant_step: optionalTrimmedString(json['Last Attendant Step'], 64),
    agent_name_raw: mapping.agentNameRaw,
    agent_name_key: mapping.agentNameKey,
    employee_mapping_id: mapping.employeeMappingId,
    kronos_employee_id: mapping.kronosEmployeeId,
    sibs_id: mapping.sibsId,
    mapping_status: mapping.mappingStatus,
    historical_eligibility_status: 'UNVERIFIED',
    is_queued: isQueued.value,
    is_answered: isAnswered.value,
    is_assigned: isAssigned.value,
    is_abandoned: isAbandoned.value,
    is_dequeued: isDequeued.value,
    is_short_call: isShortCall.value,
    is_within_sla: isWithinSla.value,
    is_voicemail: isVoicemail.value,
    is_local_release: isLocalRelease.value,
    hold_count: holdCount.value,
    wait_seconds: waitSeconds.value,
    call_seconds: callSeconds.value,
    hold_seconds: holdSeconds.value,
    ivr_seconds: ivrSeconds.value,
    voicemail_seconds: voicemailSeconds.value,
    disposition: optionalTrimmedString(json['Disposition'], 32),
    hangup_cause: optionalTrimmedString(json['Hangup Cause'], 16),
    row_content_hash: toRowHashBuffer(rawRow.row_sha256),
    validation_status: invalid ? 'INVALID' : 'ACCEPTED',
  };
}

/**
 * Extracts a single raw AGENT_ACTIVITY JSON row into a structured medrecords_raw_agent_activity record.
 * Keeps normalized_category NULL until WFM approves the activity dictionary.
 */
export function extractAgentActivityRow({ rawRow, scope, ledgerEntries, seenBatchHashes }) {
  const json = typeof rawRow.row_json === 'string' ? JSON.parse(rawRow.row_json) : rawRow.row_json;
  let invalid = false;

  const activityAt = parseOptionalDateTime(json['Date']);
  if (!activityAt.valid || !activityAt.value) invalid = true;

  const agentRaw = json['Agent'] == null ? '' : String(json['Agent']).trim();
  if (!agentRaw) invalid = true;

  const statusRaw = optionalTrimmedString(json['Status'], 64);
  if (!statusRaw) invalid = true;

  const durationSeconds = parseOptionalNonNegativeDecimal(json['Duration']);
  if (!durationSeconds.valid) invalid = true;

  const activeCallKey = json['Active_Call_Key'] == null ? null : (String(json['Active_Call_Key']) === '' ? null : String(json['Active_Call_Key']).slice(0, 255));

  const hashBuf = toRowHashBuffer(rawRow.row_sha256);
  const hashHex = hashBuf.toString('hex');
  const isDuplicateSourceRow = seenBatchHashes && seenBatchHashes.has(hashHex) ? 1 : 0;
  if (seenBatchHashes) seenBatchHashes.add(hashHex);

  const mapping = resolveEmployeeMapping(agentRaw, activityAt.value || '1970-01-01', ledgerEntries);

  return {
    account_id: scope.accountId,
    source_tenant: scope.sourceTenant,
    batch_id: Number(rawRow.batch_id),
    raw_import_row_id: Number(rawRow.id),
    source_row_number: Number(rawRow.source_row_number),
    activity_at: activityAt.value,
    end_at: null,
    source_interval: optionalTrimmedString(json['Interval'], 8),
    agent_name_raw: agentRaw.slice(0, 255),
    agent_name_key: mapping.agentNameKey || '',
    employee_mapping_id: mapping.employeeMappingId,
    kronos_employee_id: mapping.kronosEmployeeId,
    sibs_id: mapping.sibsId,
    mapping_status: mapping.mappingStatus,
    historical_eligibility_status: 'UNVERIFIED',
    status_raw: statusRaw || '',
    normalized_category: null,
    duration_seconds: durationSeconds.value,
    active_call_key: activeCallKey,
    is_duplicate_source_row: isDuplicateSourceRow,
    row_content_hash: hashBuf,
    validation_status: invalid ? 'INVALID' : 'ACCEPTED',
  };
}
