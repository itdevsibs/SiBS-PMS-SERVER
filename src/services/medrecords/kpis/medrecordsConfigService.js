import crypto from 'node:crypto';
import { authorizeMedRecordsScope } from '../../imports/medrecords/medrecordsPolicy.js';
import { validateDate, validateScope } from '../../imports/medrecords/medrecordsValidation.js';
import { MedRecordsError } from '../../imports/medrecords/medrecordsErrors.js';
import {
  MEDRECORDS_APPROVAL_STATUS,
  MEDRECORDS_KPI_DEFINITIONS,
} from './medrecordsKpiDefinitions.js';

export const MEDRECORDS_DRAFT_ROLES = Object.freeze([7, 9, 11, 5]);
export const MEDRECORDS_APPROVAL_ROLES = Object.freeze([7, 6]);

export const DEFAULT_ACTIVITY_CLASSIFICATIONS = Object.freeze({
  available: { normalized_category: 'AVAILABLE', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  talking: { normalized_category: 'TALKING', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  ringing: { normalized_category: 'RINGING', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  wrapup: { normalized_category: 'WRAPUP', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  aftercallwork: { normalized_category: 'AFTER_CALL_WORK', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  dialing: { normalized_category: 'DIALING', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  shortbreak: { normalized_category: 'BREAK', aux_category: 'BREAK_AUX', break_category: 'SHORT_BREAK', productivity: 'UNVERIFIED' },
  login: { normalized_category: 'LOGIN', aux_category: null, break_category: null, productivity: 'MARKER' },
  logoffstart: { normalized_category: 'LOGOUT_START', aux_category: null, break_category: null, productivity: 'MARKER' },
  logoff: { normalized_category: 'LOGOUT', aux_category: null, break_category: null, productivity: 'OFFLINE_EXCLUDED' },
  lunch: { normalized_category: 'LUNCH', aux_category: 'LUNCH_AUX', break_category: 'LUNCH', productivity: 'UNVERIFIED' },
  notanswering: { normalized_category: 'RONA', aux_category: 'NON_BREAK_AUX', break_category: null, productivity: 'UNVERIFIED' },
  hold: { normalized_category: 'HOLD', aux_category: null, break_category: null, productivity: 'UNVERIFIED' },
  meeting: { normalized_category: 'MEETING', aux_category: 'NON_BREAK_AUX', break_category: null, productivity: 'UNVERIFIED' },
  training: { normalized_category: 'TRAINING', aux_category: 'NON_BREAK_AUX', break_category: null, productivity: 'UNVERIFIED' },
});

export const DEFAULT_PROVISIONAL_CONFIG = Object.freeze({
  configuration_version: 0,
  status: 'PROVISIONAL_DEFAULT',
  approval_status: MEDRECORDS_APPROVAL_STATUS.PROVISIONAL,
  effective_from: '2026-01-01',
  effective_to: null,
  source_timezone: null,
  source_timezone_status: 'UNVERIFIED',
  reporting_timezone: null,
  reporting_cutoff_hour: 0,
  reporting_cutoff_minute: 0,
  week_start: 'MONDAY',
  selected_call_volume_metric: 'medrecords.call_volume.total',
  selected_handled_calls_metric: 'medrecords.handled_calls.all_answered',
  include_zero_duration_answered_calls: true,
  selected_abandoned_calls_metric: 'medrecords.abandoned_calls.all_flagged',
  voicemail_treatment: 'UNVERIFIED',
  short_abandoned_treatment: 'UNVERIFIED',
  selected_aht_formula: 'medrecords.aht.call_duration',
  activity_classifications: DEFAULT_ACTIVITY_CLASSIFICATIONS,
  anomaly_policy: Object.freeze({
    lunch_diagnostic_threshold_seconds: 14400,
    acw_diagnostic_threshold_seconds: null,
    unpaired_lilo_policy: 'FLAG_AND_EXCLUDE_FROM_SESSION_SUM',
    overlapping_session_policy: 'FLAG_SUPERSEDED_LOGIN',
    cross_midnight_allocation: 'ORIGIN_TIMESTAMP_PROVISIONAL',
    auto_mutate_source_durations: false,
  }),
  historical_eligibility_policy: Object.freeze({
    include_pre_account_join: true,
    include_inactive_employees: true,
    historical_hierarchy_mode: 'PRESERVE_HISTORICAL_UNVERIFIED',
    reassign_historical_calls: false,
  }),
  duplicate_reporting_policy: Object.freeze({
    exclude_flagged_duplicates: true,
  }),
});

function assertValidIanaTimezone(tz, code = 'INVALID_TIMEZONE') {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new MedRecordsError(code, 400);
  }
}

function assertMetricAllowed(metricKey, expectedPrefix) {
  if (typeof metricKey !== 'string' || !metricKey.startsWith(expectedPrefix) || !MEDRECORDS_KPI_DEFINITIONS[metricKey]) {
    throw new MedRecordsError('INVALID_METRIC_SELECTION', 400);
  }
}

function canonicalSort(value) {
  if (Array.isArray(value)) return value.map(canonicalSort);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = canonicalSort(value[k]);
    }
    return out;
  }
  return value;
}

export function computeConfigFingerprint(normalizedPayload) {
  const stable = JSON.stringify(canonicalSort(normalizedPayload));
  return crypto.createHash('sha256').update(stable).digest('hex');
}

export function recomputeStoredConfigFingerprint(row) {
  if (!row) return null;
  const payload = {
    effective_from: row.effective_from,
    effective_to: row.effective_to ?? null,
    source_timezone: row.source_timezone ?? null,
    source_timezone_status: row.source_timezone_status,
    reporting_timezone: row.reporting_timezone ?? null,
    reporting_cutoff_hour: Number(row.reporting_cutoff_hour ?? 0),
    reporting_cutoff_minute: Number(row.reporting_cutoff_minute ?? 0),
    week_start: row.week_start,
    ...(row.config_json || {}),
  };
  return computeConfigFingerprint(payload);
}

function hydrateEffectiveConfig(cfg) {
  return {
    configuration_version: cfg.config_version,
    status: cfg.status,
    approval_status: MEDRECORDS_APPROVAL_STATUS.APPROVED,
    effective_from: cfg.effective_from,
    effective_to: cfg.effective_to ?? null,
    source_timezone: cfg.source_timezone ?? null,
    source_timezone_status: cfg.source_timezone_status,
    reporting_timezone: cfg.reporting_timezone ?? null,
    reporting_cutoff_hour: Number(cfg.reporting_cutoff_hour ?? 0),
    reporting_cutoff_minute: Number(cfg.reporting_cutoff_minute ?? 0),
    week_start: cfg.week_start,
    config_fingerprint: cfg.config_fingerprint,
    ...cfg.config_json,
  };
}

/**
 * Deterministic half-open [start_date, end_date_exclusive) interval resolution.
 * - Prefers ACTIVE over SUPERSEDED for overlapping windows.
 * - Rejects overlapping ACTIVE configs (409 OVERLAPPING_ACTIVE_CONFIGURATIONS).
 * - Fills uncovered gaps with DEFAULT_PROVISIONAL_CONFIG.
 */
export function resolveEffectiveSegments({ rows = [], startDate, endDateExclusive }) {
  const boundaries = new Set([startDate, endDateExclusive]);
  for (const r of rows) {
    if (r.effective_from > startDate && r.effective_from < endDateExclusive) {
      boundaries.add(r.effective_from);
    }
    if (r.effective_to && r.effective_to > startDate && r.effective_to < endDateExclusive) {
      boundaries.add(r.effective_to);
    }
  }
  const sortedBounds = [...boundaries].sort();
  const elementary = [];

  for (let i = 0; i < sortedBounds.length - 1; i += 1) {
    const segStart = sortedBounds[i];
    const segEnd = sortedBounds[i + 1];
    const covering = rows.filter(
      (r) => r.effective_from <= segStart && (!r.effective_to || r.effective_to >= segEnd),
    );
    if (covering.length === 0) {
      elementary.push({
        start_date: segStart,
        end_date_exclusive: segEnd,
        is_provisional_fallback: true,
        config: DEFAULT_PROVISIONAL_CONFIG,
      });
      continue;
    }

    const activeCovering = covering.filter((r) => r.status === 'ACTIVE' && Number(r.is_active) === 1);
    if (activeCovering.length > 1) {
      throw new MedRecordsError('OVERLAPPING_ACTIVE_CONFIGURATIONS', 409);
    }
    const chosen = activeCovering.length === 1
      ? activeCovering[0]
      : [...covering].sort((a, b) => {
          if (a.effective_from !== b.effective_from) return b.effective_from.localeCompare(a.effective_from);
          if (a.config_version !== b.config_version) return b.config_version - a.config_version;
          return Number(b.id) - Number(a.id);
        })[0];

    elementary.push({
      start_date: segStart,
      end_date_exclusive: segEnd,
      is_provisional_fallback: false,
      config: hydrateEffectiveConfig(chosen),
    });
  }

  // Merge adjacent segments with identical configuration_version
  const merged = [];
  for (const seg of elementary) {
    const prev = merged[merged.length - 1];
    if (prev && prev.config.configuration_version === seg.config.configuration_version) {
      prev.end_date_exclusive = seg.end_date_exclusive;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

/**
 * Validates and normalizes a MedRecords reporting configuration payload.
 * Enforces allowlisted metric keys, offline logoff exclusion, and no source mutation invariants.
 */
export function validateMedRecordsConfigPayload(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MedRecordsError('INVALID_CONFIG_PAYLOAD', 400);
  }

  const effectiveFrom = input.effective_from;
  validateDate(effectiveFrom, true);
  const effectiveTo = input.effective_to ?? null;
  if (effectiveTo !== null) {
    validateDate(effectiveTo, true);
    if (effectiveTo <= effectiveFrom) {
      throw new MedRecordsError('INVALID_EFFECTIVE_DATE_RANGE', 400);
    }
  }

  const sourceTzStatus = String(input.source_timezone_status || 'UNVERIFIED').toUpperCase().trim();
  if (!['UNVERIFIED', 'VERIFIED'].includes(sourceTzStatus)) {
    throw new MedRecordsError('INVALID_TIMEZONE_STATUS', 400);
  }
  const sourceTz = input.source_timezone ? String(input.source_timezone).trim() : null;
  if (sourceTzStatus === 'UNVERIFIED' && sourceTz !== null) {
    throw new MedRecordsError('UNVERIFIED_TIMEZONE_MUST_BE_NULL', 400);
  }
  if (sourceTzStatus === 'VERIFIED') {
    if (!sourceTz) throw new MedRecordsError('VERIFIED_TIMEZONE_REQUIRED', 400);
    assertValidIanaTimezone(sourceTz, 'INVALID_SOURCE_TIMEZONE');
  }

  const reportingTz = input.reporting_timezone ? String(input.reporting_timezone).trim() : null;
  if (reportingTz !== null) {
    assertValidIanaTimezone(reportingTz, 'INVALID_REPORTING_TIMEZONE');
  }

  const cutoffHour = Number(input.reporting_cutoff_hour ?? 0);
  const cutoffMinute = Number(input.reporting_cutoff_minute ?? 0);
  if (!Number.isInteger(cutoffHour) || cutoffHour < 0 || cutoffHour > 23 || !Number.isInteger(cutoffMinute) || cutoffMinute < 0 || cutoffMinute > 59) {
    throw new MedRecordsError('INVALID_CUTOFF_TIME', 400);
  }

  const weekStart = String(input.week_start || 'MONDAY').toUpperCase().trim();
  if (!['MONDAY', 'SUNDAY'].includes(weekStart)) {
    throw new MedRecordsError('INVALID_WEEK_START', 400);
  }

  const callVol = input.selected_call_volume_metric || DEFAULT_PROVISIONAL_CONFIG.selected_call_volume_metric;
  const handled = input.selected_handled_calls_metric || DEFAULT_PROVISIONAL_CONFIG.selected_handled_calls_metric;
  const abandoned = input.selected_abandoned_calls_metric || DEFAULT_PROVISIONAL_CONFIG.selected_abandoned_calls_metric;
  const aht = input.selected_aht_formula || DEFAULT_PROVISIONAL_CONFIG.selected_aht_formula;

  assertMetricAllowed(callVol, 'medrecords.call_volume.');
  assertMetricAllowed(handled, 'medrecords.handled_calls.');
  assertMetricAllowed(abandoned, 'medrecords.abandoned_calls.');
  assertMetricAllowed(aht, 'medrecords.aht.');

  const activityClassifications = {
    ...DEFAULT_ACTIVITY_CLASSIFICATIONS,
    ...(input.activity_classifications || {}),
  };
  if (activityClassifications.logoff?.productivity !== 'OFFLINE_EXCLUDED') {
    throw new MedRecordsError('OFFLINE_LOGOFF_EXCLUSION_REQUIRED', 400);
  }

  const anomalyPolicy = {
    ...DEFAULT_PROVISIONAL_CONFIG.anomaly_policy,
    ...(input.anomaly_policy || {}),
  };
  if (anomalyPolicy.auto_mutate_source_durations === true) {
    throw new MedRecordsError('SOURCE_DURATION_MUTATION_FORBIDDEN', 400);
  }

  const eligibilityPolicy = {
    ...DEFAULT_PROVISIONAL_CONFIG.historical_eligibility_policy,
    ...(input.historical_eligibility_policy || {}),
  };
  if (eligibilityPolicy.reassign_historical_calls === true) {
    throw new MedRecordsError('HISTORICAL_CALL_REASSIGNMENT_FORBIDDEN', 400);
  }

  const duplicatePolicy = {
    ...DEFAULT_PROVISIONAL_CONFIG.duplicate_reporting_policy,
    ...(input.duplicate_reporting_policy || {}),
  };

  const configJson = {
    selected_call_volume_metric: callVol,
    selected_handled_calls_metric: handled,
    include_zero_duration_answered_calls: input.include_zero_duration_answered_calls !== false,
    selected_abandoned_calls_metric: abandoned,
    voicemail_treatment: input.voicemail_treatment || 'UNVERIFIED',
    short_abandoned_treatment: input.short_abandoned_treatment || 'UNVERIFIED',
    selected_aht_formula: aht,
    activity_classifications: activityClassifications,
    anomaly_policy: anomalyPolicy,
    historical_eligibility_policy: eligibilityPolicy,
    duplicate_reporting_policy: duplicatePolicy,
  };

  const normalizedForFingerprint = {
    effective_from: effectiveFrom,
    effective_to: effectiveTo,
    source_timezone: sourceTz,
    source_timezone_status: sourceTzStatus,
    reporting_timezone: reportingTz,
    reporting_cutoff_hour: cutoffHour,
    reporting_cutoff_minute: cutoffMinute,
    week_start: weekStart,
    ...configJson,
  };

  return {
    effective_from: effectiveFrom,
    effective_to: effectiveTo,
    source_timezone: sourceTz,
    source_timezone_status: sourceTzStatus,
    reporting_timezone: reportingTz,
    reporting_cutoff_hour: cutoffHour,
    reporting_cutoff_minute: cutoffMinute,
    week_start: weekStart,
    config_json: configJson,
    config_fingerprint: computeConfigFingerprint(normalizedForFingerprint),
    change_reason: input.change_reason ? String(input.change_reason).trim() : null,
  };
}

function validateKpiPolicy(inputPolicy) {
  if (inputPolicy?.enabled !== true) {
    throw new MedRecordsError('INGESTION_DISABLED', 503);
  }
  const scope = validateScope(inputPolicy);
  return Object.freeze({ ...scope, enabled: true });
}

function assertRole(roleAccess, allowedRoles, code = 'INSUFFICIENT_ROLE_PERMISSIONS') {
  const num = Number(roleAccess);
  if (!Number.isInteger(num) || !allowedRoles.includes(num)) {
    throw new MedRecordsError(code, 403);
  }
  return num;
}

/**
 * Governance lifecycle and period resolution service for MedRecords reporting configs.
 */
export function createMedRecordsConfigService({ pool, policy: inputPolicy, configRepo }) {
  const policy = validateKpiPolicy(inputPolicy);

  return {
    async createDraft({ scope: inputScope, payload, actorRole }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const role = assertRole(actorRole, MEDRECORDS_DRAFT_ROLES);
      const validatedPayload = validateMedRecordsConfigPayload(payload);
      return configRepo.createDraftTransaction(pool, scope, validatedPayload, {
        actorId: scope.actorId,
        actorRole: role,
      });
    },

    async updateDraft({ scope: inputScope, id, payload, actorRole }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const role = assertRole(actorRole, MEDRECORDS_DRAFT_ROLES);
      const validatedPayload = validateMedRecordsConfigPayload(payload);
      return configRepo.updateDraftTransaction(pool, scope, id, validatedPayload, {
        actorId: scope.actorId,
        actorRole: role,
      });
    },

    async approveConfig({ scope: inputScope, id, actorRole, approvalEvidenceRef, changeReason = null }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const role = assertRole(actorRole, MEDRECORDS_APPROVAL_ROLES, 'APPROVAL_ROLE_REQUIRED');
      const evidence = String(approvalEvidenceRef || '').trim();
      if (!evidence) {
        throw new MedRecordsError('APPROVAL_EVIDENCE_REQUIRED', 400);
      }
      return configRepo.approveConfigTransaction(pool, scope, id, {
        approvedBy: scope.actorId,
        approverRole: role,
        approvalEvidenceRef: evidence,
        changeReason,
      });
    },

    async activateConfig({ scope: inputScope, id, actorRole, changeReason = null }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const role = assertRole(actorRole, MEDRECORDS_APPROVAL_ROLES, 'ACTIVATION_ROLE_REQUIRED');
      return configRepo.activateConfigTransaction(pool, scope, id, {
        activatedBy: scope.actorId,
        activatorRole: role,
        changeReason,
        verifyFingerprint: (row) => recomputeStoredConfigFingerprint(row) === row.config_fingerprint,
      });
    },

    async listConfigs({ scope: inputScope, status = null, limit = 50 }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      return configRepo.listConfigs(pool, scope, { status, limit });
    },

    async listAudits({ scope: inputScope, configId = null }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      return configRepo.listAudits(pool, scope, configId);
    },

    async resolveConfigurationForPeriod({ scope: inputScope, reportingPeriod }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const rows = await configRepo.findEffectiveConfigsInRange(pool, scope, {
        startDate: reportingPeriod.start_date,
        endDateExclusive: reportingPeriod.end_date_exclusive,
      });

      const segments = resolveEffectiveSegments({
        rows: rows || [],
        startDate: reportingPeriod.start_date,
        endDateExclusive: reportingPeriod.end_date_exclusive,
      });

      if (segments.length === 1 && segments[0].is_provisional_fallback) {
        return {
          mode: 'DEFAULT_PROVISIONAL_FALLBACK',
          is_provisional_fallback: true,
          mixed_methodology: false,
          active_config: DEFAULT_PROVISIONAL_CONFIG,
          segments,
        };
      }

      if (segments.length === 1) {
        return {
          mode: 'SINGLE_ACTIVE_CONFIG',
          is_provisional_fallback: false,
          mixed_methodology: false,
          active_config: segments[0].config,
          segments,
        };
      }

      const distinctAht = new Set(segments.map((s) => s.config.selected_aht_formula));
      const distinctFallback = new Set(segments.map((s) => s.is_provisional_fallback));
      return {
        mode: 'SEGMENTED_EFFECTIVE_DATED',
        is_provisional_fallback: segments.some((s) => s.is_provisional_fallback),
        mixed_methodology: distinctAht.size > 1 || distinctFallback.size > 1,
        active_config: segments[segments.length - 1].config,
        segments,
      };
    },
  };
}
