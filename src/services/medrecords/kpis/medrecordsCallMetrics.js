import {
  MEDRECORDS_APPROVAL_STATUS,
  MEDRECORDS_DATA_AVAILABILITY,
  MEDRECORDS_FORMULA_VERSION,
} from './medrecordsKpiDefinitions.js';
import { buildMetricResult } from './medrecordsKpiResultFactory.js';

function num(v) {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function roundPresentation(value, decimals = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Pure count-metric builder: returns NO_DATA (value: null) when no source coverage exists.
 */
function buildCountMetric(metricKey, countValue, context, extraWarnings = [], diagnostics = null) {
  const hasCoverage = context.hasSourceRows;
  return buildMetricResult({
    metricKey,
    value: hasCoverage ? countValue : null,
    numerator: hasCoverage ? countValue : null,
    denominator: null,
    accountId: context.accountId,
    sibsId: context.sibsId ?? null,
    reportingPeriod: context.reportingPeriod,
    sourceCoverage: context.sourceCoverage,
    dataAvailabilityStatus: hasCoverage
      ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
      : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
    warnings: [
      ...context.contextWarnings,
      ...extraWarnings,
    ],
    diagnostics,
  });
}

/**
 * Pure AHT Formula A quotient evaluator:
 * - Never adds hold_seconds to call_seconds (hold is already included in call_seconds).
 * - Never substitutes 0 for missing durations or zero denominators.
 * - Preserves exact unrounded quotient in `exact_value` and rounds only for `value`.
 */
function buildAhtFormulaAMetric(metricKey, {
  sumSeconds,
  answeredCount,
  missingDurationCount = 0,
  zeroDurationCount = 0,
  context,
  extraWarnings = [],
}) {
  if (!context.hasSourceRows || answeredCount <= 0) {
    return buildMetricResult({
      metricKey,
      value: null,
      exactValue: null,
      numerator: context.hasSourceRows ? sumSeconds : null,
      denominator: context.hasSourceRows ? answeredCount : 0,
      accountId: context.accountId,
      sibsId: context.sibsId ?? null,
      reportingPeriod: context.reportingPeriod,
      sourceCoverage: context.sourceCoverage,
      dataAvailabilityStatus: MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
      warnings: [
        ...context.contextWarnings,
        ...extraWarnings,
        ...(context.hasSourceRows && answeredCount <= 0 ? ['ZERO_DENOMINATOR'] : []),
      ],
    });
  }

  const eligibleCount = answeredCount - missingDurationCount;
  if (eligibleCount <= 0) {
    return buildMetricResult({
      metricKey,
      value: null,
      exactValue: null,
      numerator: null,
      denominator: 0,
      accountId: context.accountId,
      sibsId: context.sibsId ?? null,
      reportingPeriod: context.reportingPeriod,
      sourceCoverage: context.sourceCoverage,
      dataAvailabilityStatus: MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
      warnings: [
        ...context.contextWarnings,
        ...extraWarnings,
        'MISSING_CALL_DURATION_EVIDENCE',
      ],
      diagnostics: {
        answered_count: answeredCount,
        missing_duration_count: missingDurationCount,
        zero_duration_count: zeroDurationCount,
      },
    });
  }

  const exact = sumSeconds / eligibleCount;
  const availability = missingDurationCount > 0
    ? MEDRECORDS_DATA_AVAILABILITY.DATA_INCOMPLETE
    : MEDRECORDS_DATA_AVAILABILITY.AVAILABLE;

  return buildMetricResult({
    metricKey,
    value: roundPresentation(exact, 2),
    exactValue: exact,
    numerator: sumSeconds,
    denominator: eligibleCount,
    accountId: context.accountId,
    sibsId: context.sibsId ?? null,
    reportingPeriod: context.reportingPeriod,
    sourceCoverage: context.sourceCoverage,
    dataAvailabilityStatus: availability,
    warnings: [
      ...context.contextWarnings,
      ...extraWarnings,
      ...(missingDurationCount > 0 ? ['MISSING_CALL_DURATION_EVIDENCE'] : []),
      ...(zeroDurationCount > 0 ? ['INCLUDES_ZERO_DURATION_ANSWERED_CALLS'] : []),
    ],
    diagnostics: {
      hold_time_policy: 'INCLUDED_IN_CALL_SECONDS_NOT_ADDED',
      answered_count: answeredCount,
      eligible_duration_count: eligibleCount,
      missing_duration_count: missingDurationCount,
      zero_duration_count: zeroDurationCount,
    },
  });
}

export function computeCallVolumeMetrics(row, context) {
  return {
    total: buildCountMetric('medrecords.call_volume.total', num(row?.total_calls), context),
    inbound: buildCountMetric('medrecords.call_volume.inbound', num(row?.inbound_calls), context),
    outbound: buildCountMetric('medrecords.call_volume.outbound', num(row?.outbound_calls), context),
    inbound_queued: buildCountMetric('medrecords.call_volume.inbound_queued', num(row?.inbound_queued_calls), context),
    all_queued: buildCountMetric('medrecords.call_volume.all_queued', num(row?.all_queued_calls), context),
    inbound_non_queued: buildCountMetric('medrecords.call_volume.inbound_non_queued', num(row?.inbound_non_queued_calls), context),
  };
}

export function computeHandledCallMetrics(row, context) {
  const assignedCalls = num(row?.assigned_calls);
  const assignedUnanswered = num(row?.assigned_unanswered_calls);
  const assignedDiagnostics = {
    assigned_calls: assignedCalls,
    assigned_unanswered_calls: assignedUnanswered,
  };

  return {
    all_answered: buildCountMetric(
      'medrecords.handled_calls.all_answered',
      num(row?.answered_calls),
      context,
      [],
      assignedDiagnostics,
    ),
    inbound_answered: buildCountMetric(
      'medrecords.handled_calls.inbound_answered',
      num(row?.inbound_answered_calls),
      context,
    ),
    outbound_answered: buildCountMetric(
      'medrecords.handled_calls.outbound_answered',
      num(row?.outbound_answered_calls),
      context,
      assignedUnanswered > 0 ? ['OUTBOUND_ASSIGNED_UNANSWERED_EXCLUDED'] : [],
      assignedDiagnostics,
    ),
    positive_duration_answered: buildCountMetric(
      'medrecords.handled_calls.positive_duration_answered',
      num(row?.positive_duration_answered_calls),
      context,
    ),
    zero_duration_answered: buildCountMetric(
      'medrecords.handled_calls.zero_duration_answered',
      num(row?.zero_duration_answered_calls),
      context,
    ),
  };
}

export function computeAbandonedCallMetrics(row, context) {
  return {
    all_flagged: buildCountMetric('medrecords.abandoned_calls.all_flagged', num(row?.abandoned_calls), context),
    queued_with_voicemail: buildCountMetric(
      'medrecords.abandoned_calls.queued_with_voicemail',
      num(row?.queued_abandoned_voicemail_calls),
      context,
    ),
    queued_without_voicemail: buildCountMetric(
      'medrecords.abandoned_calls.queued_without_voicemail',
      num(row?.queued_abandoned_no_voicemail_calls),
      context,
      ['VOICEMAIL_NULL_PRESERVED_AS_NON_VOICEMAIL'],
    ),
    short_abandoned: buildCountMetric(
      'medrecords.abandoned_calls.short_abandoned',
      num(row?.short_abandoned_calls),
      context,
    ),
    excluding_voicemail_and_short: buildCountMetric(
      'medrecords.abandoned_calls.excluding_voicemail_and_short',
      num(row?.queued_abandoned_no_vm_no_short_calls),
      context,
      ['VOICEMAIL_NULL_PRESERVED_AS_NON_VOICEMAIL'],
    ),
  };
}

export function computeVoicemailMetrics(row, context) {
  return {
    total: buildCountMetric('medrecords.voicemail.total', num(row?.voicemail_calls), context),
    queued_abandoned: buildCountMetric(
      'medrecords.abandoned_calls.queued_with_voicemail',
      num(row?.queued_abandoned_voicemail_calls),
      context,
    ),
    non_queued_inbound: buildCountMetric(
      'medrecords.voicemail.non_queued_inbound',
      num(row?.non_queued_voicemail_calls),
      context,
    ),
  };
}

export function computeProvisionalAhtMetrics(row, context) {
  const missingAnsweredDur = num(row?.missing_duration_answered_calls);
  const zeroAnsweredDur = num(row?.zero_duration_answered_calls);

  return {
    call_duration: buildAhtFormulaAMetric('medrecords.aht.call_duration', {
      sumSeconds: num(row?.sum_call_seconds_answered),
      answeredCount: num(row?.answered_calls),
      missingDurationCount: missingAnsweredDur,
      zeroDurationCount: zeroAnsweredDur,
      context,
    }),
    call_duration_inbound: buildAhtFormulaAMetric('medrecords.aht.call_duration_inbound', {
      sumSeconds: num(row?.sum_call_seconds_inbound_answered),
      answeredCount: num(row?.inbound_answered_calls),
      missingDurationCount: num(row?.missing_duration_inbound_answered_calls),
      zeroDurationCount: num(row?.zero_duration_inbound_answered_calls),
      context,
    }),
    call_duration_outbound: buildAhtFormulaAMetric('medrecords.aht.call_duration_outbound', {
      sumSeconds: num(row?.sum_call_seconds_outbound_answered),
      answeredCount: num(row?.outbound_answered_calls),
      missingDurationCount: num(row?.missing_duration_outbound_answered_calls),
      zeroDurationCount: num(row?.zero_duration_outbound_answered_calls),
      context,
    }),
    call_duration_positive: buildAhtFormulaAMetric('medrecords.aht.call_duration_positive', {
      sumSeconds: num(row?.sum_call_seconds_positive_answered),
      answeredCount: num(row?.positive_duration_answered_calls),
      missingDurationCount: 0,
      zeroDurationCount: 0,
      context,
    }),
  };
}

/**
 * Controlled analytical comparison for Formula B, C, and D (account-level diagnostic only).
 * Never exposed as default production methodology or verified employee performance.
 */
export function computeDiagnosticAhtComparison(callRow, actRow, context) {
  const answered = num(callRow?.answered_calls);
  const callSec = num(callRow?.sum_call_seconds_answered);
  const allAcw = num(actRow?.all_acw_seconds);
  const allWrap = num(actRow?.all_wrapup_seconds);
  const allTalk = num(actRow?.all_talking_seconds);
  const allHold = num(actRow?.all_hold_seconds);
  const linkedAnsAcw = num(actRow?.linked_answered_acw_seconds);
  const linkedAnsWrap = num(actRow?.linked_answered_wrapup_seconds);
  const linkedAnsTalk = num(actRow?.linked_answered_talking_seconds);
  const linkedAnsHold = num(actRow?.linked_answered_hold_seconds);
  const sameAgentAnsAcw = num(actRow?.same_agent_linked_answered_acw_seconds);
  const sameAgentAnsWrap = num(actRow?.same_agent_linked_answered_wrapup_seconds);

  const calc = (key, label, numerator, denominator, warnings = []) => {
    const exact = denominator > 0 ? numerator / denominator : null;
    return {
      diagnostic_key: key,
      label,
      value: roundPresentation(exact, 2),
      exact_value: exact,
      unit: 'seconds',
      numerator,
      denominator,
      formula_version: MEDRECORDS_FORMULA_VERSION,
      approval_status: MEDRECORDS_APPROVAL_STATUS.PROVISIONAL_DIAGNOSTIC,
      diagnostic_only: true,
      data_availability_status: denominator > 0 && context.hasSourceRows
        ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
        : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
      warnings,
    };
  };

  return {
    excluded_duplicate_activity_rows: num(actRow?.excluded_duplicate_rows),
    cross_agent_linked_rows: num(actRow?.cross_agent_linked_rows),
    formula_b_all_acw: calc(
      'medrecords.aht.diagnostic_formula_b_all_acw',
      'Formula B — Call Duration + All Non-Duplicate ACW',
      callSec + allAcw,
      answered,
      ['INCLUDES_UNLINKED_AND_UNANSWERED_ACW', 'DIAGNOSTIC_ONLY'],
    ),
    formula_b_linked_answered_acw: calc(
      'medrecords.aht.diagnostic_formula_b_linked_answered_acw',
      'Formula B — Call Duration + Linked Answered-Call ACW',
      callSec + linkedAnsAcw,
      answered,
      ['INCLUDES_CROSS_AGENT_LINKED_SEGMENTS', 'DIAGNOSTIC_ONLY'],
    ),
    formula_b_same_agent_linked_acw: calc(
      'medrecords.aht.diagnostic_formula_b_same_agent_acw',
      'Formula B — Call Duration + Same-Agent Linked Answered-Call ACW',
      callSec + sameAgentAnsAcw,
      answered,
      ['EXCLUDES_CROSS_AGENT_REASSIGNED_SEGMENTS', 'DIAGNOSTIC_ONLY'],
    ),
    formula_c_all_acw_wrapup: calc(
      'medrecords.aht.diagnostic_formula_c_all',
      'Formula C — Call Duration + All Non-Duplicate ACW + Wrap-up',
      callSec + allAcw + allWrap,
      answered,
      ['INCLUDES_UNLINKED_ACW_AND_WRAPUP', 'WRAPUP_ACW_OVERLAP_UNVERIFIED', 'DIAGNOSTIC_ONLY'],
    ),
    formula_c_linked_answered: calc(
      'medrecords.aht.diagnostic_formula_c_linked_answered',
      'Formula C — Call Duration + Linked Answered-Call ACW + Wrap-up',
      callSec + linkedAnsAcw + linkedAnsWrap,
      answered,
      ['WRAPUP_ACW_OVERLAP_UNVERIFIED', 'DIAGNOSTIC_ONLY'],
    ),
    formula_c_same_agent_linked: calc(
      'medrecords.aht.diagnostic_formula_c_same_agent',
      'Formula C — Call Duration + Same-Agent Linked Answered-Call ACW + Wrap-up',
      callSec + sameAgentAnsAcw + sameAgentAnsWrap,
      answered,
      ['WRAPUP_ACW_OVERLAP_UNVERIFIED', 'DIAGNOSTIC_ONLY'],
    ),
    formula_d_all_activity: calc(
      'medrecords.aht.diagnostic_formula_d_all',
      'Formula D — Activity Talking + Hold + ACW / Answered Calls',
      allTalk + allHold + allAcw,
      answered,
      ['MIXES_ACTIVITY_NUMERATOR_WITH_CALL_DENOMINATOR', 'DIAGNOSTIC_ONLY'],
    ),
    formula_d_linked_answered: calc(
      'medrecords.aht.diagnostic_formula_d_linked_answered',
      'Formula D — Linked Answered Talking + Hold + ACW / Answered Calls',
      linkedAnsTalk + linkedAnsHold + linkedAnsAcw,
      answered,
      ['MIXES_ACTIVITY_NUMERATOR_WITH_CALL_DENOMINATOR', 'DIAGNOSTIC_ONLY'],
    ),
  };
}
