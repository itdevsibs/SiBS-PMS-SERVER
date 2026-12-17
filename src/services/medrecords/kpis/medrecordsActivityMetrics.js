import { MEDRECORDS_DATA_AVAILABILITY } from './medrecordsKpiDefinitions.js';
import { buildMetricResult } from './medrecordsKpiResultFactory.js';

const DEFAULT_LUNCH_OUTLIER_THRESHOLD_SECONDS = 4 * 3600; // 4 hours

function num(v) {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function parseUtcDateMs(datetimeStr) {
  if (typeof datetimeStr !== 'string' || !datetimeStr.trim()) return NaN;
  const iso = `${datetimeStr.trim().replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

function buildActivityMetric(metricKey, value, context, extraWarnings = [], diagnostics = null) {
  const hasCoverage = context.hasSourceRows;
  return buildMetricResult({
    metricKey,
    value: hasCoverage ? value : null,
    numerator: hasCoverage ? value : null,
    denominator: null,
    accountId: context.accountId,
    sibsId: context.sibsId ?? null,
    reportingPeriod: context.reportingPeriod,
    sourceCoverage: context.sourceCoverage,
    dataAvailabilityStatus: hasCoverage
      ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
      : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
    warnings: [...context.contextWarnings, ...extraWarnings],
    diagnostics,
  });
}

/**
 * Pure chronological LILO session reconstruction from ('login', 'logoffstart', 'logoff') events.
 * When windowBounds = { startInclusive, endExclusive } is supplied, allocates only the overlapping
 * portion of each complete session without fabricating missing logout timestamps.
 */
export function reconstructLiloSessions(events = [], windowBounds = null) {
  const winStartMs = windowBounds?.startInclusive ? parseUtcDateMs(windowBounds.startInclusive) : null;
  const winEndMs = windowBounds?.endExclusive ? parseUtcDateMs(windowBounds.endExclusive) : null;
  const hasWindow = Number.isFinite(winStartMs) && Number.isFinite(winEndMs);

  const inWindow = (ms) => (!hasWindow ? true : ms >= winStartMs && ms < winEndMs);

  const byEmpEvents = new Map();
  for (const ev of events) {
    const key = String(ev?.sibs_id || ev?.agent_name_raw || '').trim();
    if (!key) continue;
    if (!byEmpEvents.has(key)) byEmpEvents.set(key, []);
    byEmpEvents.get(key).push(ev);
  }

  const sessions = [];
  const byEmployee = {};
  let totalSessionSeconds = 0;
  let crossMidnightSessions = 0;
  let totalMultiSessionDays = 0;
  let totalUnpairedLogins = 0;
  let totalUnpairedLogoffs = 0;
  let totalSupersededLogins = 0;

  for (const [empKey, empEvents] of byEmpEvents.entries()) {
    const sorted = [...empEvents].sort((a, b) => {
      const ta = parseUtcDateMs(a.activity_at);
      const tb = parseUtcDateMs(b.activity_at);
      if (ta !== tb) return ta - tb;
      return Number(a.id || 0) - Number(b.id || 0);
    });

    let openLogin = null;
    let lastLogoffStart = null;
    let empSessionSec = 0;
    let empSessionCount = 0;
    let empCrossMidnight = 0;
    let empUnpairedLogoffs = 0;
    let empSupersededLogins = 0;
    const empSessions = [];
    const sessionsPerDay = new Map();

    for (const ev of sorted) {
      const evMs = parseUtcDateMs(ev.activity_at);
      if (ev.status_raw === 'login') {
        if (openLogin) {
          const openMs = parseUtcDateMs(openLogin.activity_at);
          if (inWindow(openMs)) {
            empSupersededLogins += 1;
            totalSupersededLogins += 1;
          }
        }
        openLogin = ev;
        lastLogoffStart = null;
      } else if (ev.status_raw === 'logoffstart') {
        if (openLogin) {
          lastLogoffStart = ev;
        }
      } else if (ev.status_raw === 'logoff') {
        if (!openLogin) {
          if (inWindow(evMs)) {
            empUnpairedLogoffs += 1;
            totalUnpairedLogoffs += 1;
          }
          continue;
        }
        const loginMs = parseUtcDateMs(openLogin.activity_at);
        const logoffMs = evMs;
        if (!Number.isFinite(loginMs) || !Number.isFinite(logoffMs) || logoffMs < loginMs) {
          if (inWindow(evMs)) {
            empUnpairedLogoffs += 1;
            totalUnpairedLogoffs += 1;
          }
          openLogin = null;
          lastLogoffStart = null;
          continue;
        }

        const fullDurationSec = (logoffMs - loginMs) / 1000;
        const allocatedSec = hasWindow
          ? Math.max(0, Math.min(logoffMs, winEndMs) - Math.max(loginMs, winStartMs)) / 1000
          : fullDurationSec;

        const overlapsWindow = !hasWindow || allocatedSec > 0 || inWindow(loginMs);
        if (overlapsWindow) {
          const startDay = openLogin.activity_at.slice(0, 10);
          const endDay = ev.activity_at.slice(0, 10);
          const isCrossMidnight = startDay !== endDay;

          if (isCrossMidnight) {
            crossMidnightSessions += 1;
            empCrossMidnight += 1;
          }
          sessionsPerDay.set(startDay, (sessionsPerDay.get(startDay) || 0) + 1);

          const sessionObj = {
            sibs_id: ev.sibs_id ?? null,
            agent_name_raw: ev.agent_name_raw ?? null,
            login_at: openLogin.activity_at,
            logoffstart_at: lastLogoffStart?.activity_at ?? null,
            logoff_at: ev.activity_at,
            duration_seconds: fullDurationSec,
            allocated_seconds: allocatedSec,
            cross_midnight: isCrossMidnight,
            offline_gap_after_seconds: ev.duration_seconds != null ? Number(ev.duration_seconds) : null,
          };
          sessions.push(sessionObj);
          empSessions.push(sessionObj);
          empSessionSec += allocatedSec;
          totalSessionSeconds += allocatedSec;
          empSessionCount += 1;
        }

        openLogin = null;
        lastLogoffStart = null;
      }
    }

    const empUnpairedLogins = openLogin && inWindow(parseUtcDateMs(openLogin.activity_at)) ? 1 : 0;
    totalUnpairedLogins += empUnpairedLogins;

    let empMultiSessionDays = 0;
    for (const cnt of sessionsPerDay.values()) {
      if (cnt > 1) empMultiSessionDays += 1;
    }
    totalMultiSessionDays += empMultiSessionDays;

    byEmployee[empKey] = {
      session_count: empSessionCount,
      reconstructed_session_seconds: empSessionSec,
      cross_midnight_sessions: empCrossMidnight,
      multi_session_days: empMultiSessionDays,
      unpaired_login_count: empUnpairedLogins,
      unpaired_logoff_count: empUnpairedLogoffs,
      superseded_login_count: empSupersededLogins,
      sessions: empSessions,
    };
  }

  return {
    sessions,
    byEmployee,
    summary: {
      session_count: sessions.length,
      reconstructed_session_seconds: totalSessionSeconds,
      cross_midnight_sessions: crossMidnightSessions,
      multi_session_days: totalMultiSessionDays,
      unpaired_login_count: totalUnpairedLogins,
      unpaired_logoff_count: totalUnpairedLogoffs,
      superseded_login_count: totalSupersededLogins,
    },
  };
}

export function buildLiloMetricResults(liloSummary, row, context) {
  const hasCoverage = context.hasSourceRows || liloSummary.session_count > 0;
  const sessionWarnings = [
    ...(liloSummary.unpaired_login_count > 0 || liloSummary.unpaired_logoff_count > 0
      ? ['UNPAIRED_LILO_MARKERS_PRESENT']
      : []),
    ...(liloSummary.superseded_login_count > 0 ? ['OVERLAPPING_LOGIN_MARKERS_DETECTED'] : []),
  ];

  const diagnostics = {
    cross_midnight_sessions: liloSummary.cross_midnight_sessions,
    multi_session_days: liloSummary.multi_session_days,
    unpaired_login_count: liloSummary.unpaired_login_count,
    unpaired_logoff_count: liloSummary.unpaired_logoff_count,
    superseded_login_count: liloSummary.superseded_login_count,
    login_marker_count: num(row?.login_count),
    logoffstart_marker_count: num(row?.logoffstart_count),
    logoff_marker_count: num(row?.logoff_count),
  };

  return {
    session_count: buildActivityMetric(
      'medrecords.lilo.session_count',
      hasCoverage ? liloSummary.session_count : null,
      context,
      sessionWarnings,
      diagnostics,
    ),
    reconstructed_session_seconds: buildActivityMetric(
      'medrecords.lilo.reconstructed_session_seconds',
      hasCoverage ? liloSummary.reconstructed_session_seconds : null,
      context,
      sessionWarnings,
      diagnostics,
    ),
    active_state_seconds: buildActivityMetric(
      'medrecords.lilo.active_state_seconds',
      num(row?.active_state_seconds),
      context,
      ['LOGOFF_OFFLINE_GAP_EXCLUDED'],
    ),
    offline_gap_seconds_diagnostic: buildActivityMetric(
      'medrecords.lilo.offline_gap_seconds',
      num(row?.logoff_offline_gap_seconds),
      context,
      ['DIAGNOSTIC_ONLY_NEVER_PRODUCTIVE_HOURS'],
    ),
  };
}

export function computeConfiguredClassificationTotals(row, activeConfig) {
  const classifications = activeConfig?.activity_classifications;
  if (!classifications || typeof classifications !== 'object') return null;

  const stateValues = {
    available: num(row?.available_seconds),
    talking: num(row?.talking_seconds),
    ringing: num(row?.ringing_seconds),
    wrapup: num(row?.wrapup_seconds),
    aftercallwork: num(row?.aftercallwork_seconds),
    dialing: num(row?.dialing_seconds),
    shortbreak: num(row?.shortbreak_seconds),
    lunch: num(row?.lunch_seconds),
    notanswering: num(row?.notanswering_seconds),
    hold: num(row?.hold_seconds),
    meeting: num(row?.meeting_seconds),
    training: num(row?.training_seconds),
    // login, logoffstart, logoff never contribute to active/AUX totals
  };

  let configuredAuxSeconds = 0;
  let configuredBreakSeconds = 0;
  let configuredProductiveSeconds = 0;

  for (const [status, sec] of Object.entries(stateValues)) {
    const rule = classifications[status];
    if (!rule || rule.productivity === 'OFFLINE_EXCLUDED' || rule.productivity === 'MARKER') continue;
    if (rule.aux_category) configuredAuxSeconds += sec;
    if (rule.break_category) configuredBreakSeconds += sec;
    if (rule.productivity === 'PRODUCTIVE') configuredProductiveSeconds += sec;
  }

  return {
    configured_aux_seconds: configuredAuxSeconds,
    configured_break_seconds: configuredBreakSeconds,
    configured_productive_seconds: configuredProductiveSeconds,
    logoff_always_excluded: true,
  };
}

export function computeActivityStateMetrics(row, context, activeConfig = null) {
  const shortBreakSec = num(row?.shortbreak_seconds);
  const shortBreakCnt = num(row?.shortbreak_count);
  const lunchSec = num(row?.lunch_seconds);
  const lunchCnt = num(row?.lunch_count);
  const maxLunchSec = row?.max_lunch_seconds != null ? Number(row.max_lunch_seconds) : 0;
  const lunchThreshold = Number(activeConfig?.anomaly_policy?.lunch_diagnostic_threshold_seconds ?? DEFAULT_LUNCH_OUTLIER_THRESHOLD_SECONDS);
  const lunchWarnings = maxLunchSec > lunchThreshold ? ['LUNCH_OUTLIER_DETECTED'] : [];

  const maxAcwSec = row?.max_acw_seconds != null ? Number(row.max_acw_seconds) : 0;
  const acwThreshold = activeConfig?.anomaly_policy?.acw_diagnostic_threshold_seconds;
  const acwWarnings = acwThreshold != null && maxAcwSec > Number(acwThreshold) ? ['ACW_OUTLIER_DETECTED'] : [];

  const meetingSec = num(row?.meeting_seconds);
  const trainingSec = num(row?.training_seconds);
  const notAnsweringSec = num(row?.notanswering_seconds);

  return {
    configured_classifications: computeConfiguredClassificationTotals(row, activeConfig),
    breaks: {
      short_break_seconds: buildActivityMetric('medrecords.break.short_break_seconds', shortBreakSec, context),
      short_break_count: buildActivityMetric('medrecords.break.short_break_count', shortBreakCnt, context),
      lunch_seconds: buildActivityMetric(
        'medrecords.break.lunch_seconds',
        lunchSec,
        context,
        lunchWarnings,
        { max_single_lunch_seconds: maxLunchSec, threshold_seconds: lunchThreshold },
      ),
      lunch_count: buildActivityMetric('medrecords.break.lunch_count', lunchCnt, context),
      total_break_seconds: buildActivityMetric(
        'medrecords.break.total_break_seconds',
        shortBreakSec + lunchSec,
        context,
        lunchWarnings,
      ),
    },
    aux_candidates: {
      productive_approved_candidate_seconds: buildActivityMetric(
        'medrecords.aux.productive_approved_candidate_seconds',
        shortBreakSec + meetingSec + trainingSec,
        context,
      ),
      all_non_call_candidate_seconds: buildActivityMetric(
        'medrecords.aux.all_non_call_candidate_seconds',
        shortBreakSec + lunchSec + meetingSec + trainingSec + notAnsweringSec,
        context,
        lunchWarnings,
      ),
      non_break_aux_candidate_seconds: buildActivityMetric(
        'medrecords.aux.non_break_aux_candidate_seconds',
        meetingSec + trainingSec + notAnsweringSec,
        context,
      ),
    },
    states: {
      available_seconds: buildActivityMetric('medrecords.state.available_seconds', num(row?.available_seconds), context, [], { count: num(row?.available_count) }),
      talking_seconds: buildActivityMetric('medrecords.state.talking_seconds', num(row?.talking_seconds), context, [], { count: num(row?.talking_count) }),
      ringing_seconds: buildActivityMetric('medrecords.state.ringing_seconds', num(row?.ringing_seconds), context, [], { count: num(row?.ringing_count) }),
      dialing_seconds: buildActivityMetric('medrecords.state.dialing_seconds', num(row?.dialing_seconds), context, [], { count: num(row?.dialing_count) }),
      hold_seconds: buildActivityMetric('medrecords.state.hold_seconds', num(row?.hold_seconds), context, [], { count: num(row?.hold_count) }),
      wrapup_seconds: buildActivityMetric('medrecords.state.wrapup_seconds', num(row?.wrapup_seconds), context, [], { count: num(row?.wrapup_count) }),
      aftercallwork_seconds: buildActivityMetric('medrecords.state.aftercallwork_seconds', num(row?.aftercallwork_seconds), context, acwWarnings, { count: num(row?.aftercallwork_count), max_single_acw_seconds: maxAcwSec }),
      notanswering_seconds: buildActivityMetric('medrecords.state.notanswering_seconds', notAnsweringSec, context, [], { count: num(row?.notanswering_count) }),
      meeting_seconds: buildActivityMetric('medrecords.state.meeting_seconds', meetingSec, context, [], { count: num(row?.meeting_count) }),
      training_seconds: buildActivityMetric('medrecords.state.training_seconds', trainingSec, context, [], { count: num(row?.training_count) }),
    },
  };
}
