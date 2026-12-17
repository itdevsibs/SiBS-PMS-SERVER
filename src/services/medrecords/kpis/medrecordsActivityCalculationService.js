import { authorizeMedRecordsScope } from '../../imports/medrecords/medrecordsPolicy.js';
import { validateScope } from '../../imports/medrecords/medrecordsValidation.js';
import { MedRecordsError } from '../../imports/medrecords/medrecordsErrors.js';
import { resolveMedRecordsPeriod } from './medrecordsKpiPeriodService.js';
import {
  buildLiloMetricResults,
  computeActivityStateMetrics,
  reconstructLiloSessions,
} from './medrecordsActivityMetrics.js';
import { DEFAULT_PROVISIONAL_CONFIG } from './medrecordsConfigService.js';
import { MEDRECORDS_DATA_AVAILABILITY } from './medrecordsKpiDefinitions.js';

function validateActivityKpiPolicy(inputPolicy) {
  if (inputPolicy?.enabled !== true) {
    throw new MedRecordsError('INGESTION_DISABLED', 503);
  }
  const scope = validateScope(inputPolicy);
  return Object.freeze({
    ...scope,
    enabled: true,
    sourceTimezone: inputPolicy.sourceTimezone ?? null,
  });
}

function resolveActivityPeriodWithConfig(periodInput, cfg) {
  const effectiveInput = { ...periodInput };
  if (String(effectiveInput.granularity || '').toLowerCase() === 'weekly' && !effectiveInput.weekStartConvention) {
    effectiveInput.weekStartConvention = cfg.week_start === 'SUNDAY' ? 'EXPLICIT_SUNDAY' : 'EXPLICIT_MONDAY';
  }
  if (cfg.source_timezone_status === 'VERIFIED' && cfg.source_timezone && cfg.reporting_timezone) {
    effectiveInput.verifiedTimezone = cfg.reporting_timezone;
    effectiveInput.sourceTimezone = cfg.source_timezone;
    effectiveInput.cutoffHour = cfg.reporting_cutoff_hour ?? 0;
    effectiveInput.cutoffMinute = cfg.reporting_cutoff_minute ?? 0;
  }
  return resolveMedRecordsPeriod(effectiveInput);
}

function buildActivityContext({ scope, reportingPeriod, row, coverage, sibsId = null, extraWarnings = [], cfg = DEFAULT_PROVISIONAL_CONFIG }) {
  const nonDupRows = Number(row?.accepted_non_dup_rows ?? 0);
  const excludedDups = Number(row?.excluded_duplicate_rows ?? 0);
  const unverifiedEligibility = Number(row?.unverified_eligibility_rows ?? 0);

  const contextWarnings = [...extraWarnings];
  if (cfg.source_timezone_status !== 'VERIFIED' || !reportingPeriod.timezone) {
    contextWarnings.push('SOURCE_TIMEZONE_UNVERIFIED');
  }
  if (unverifiedEligibility > 0) {
    contextWarnings.push('HISTORICAL_ELIGIBILITY_UNVERIFIED');
  }
  if (excludedDups > 0) {
    contextWarnings.push('DUPLICATE_ACTIVITY_ROWS_EXCLUDED');
  }

  const hasAllocatedDuration = Number(row?.active_state_seconds ?? 0) > 0;

  return {
    accountId: scope.accountId,
    sourceTenant: scope.sourceTenant,
    sibsId,
    reportingPeriod,
    hasSourceRows: nonDupRows > 0 || hasAllocatedDuration,
    sourceCoverage: {
      batches: Number(coverage?.completed_batches ?? 0),
      accepted_non_dup_rows: nonDupRows,
      excluded_duplicate_rows: excludedDups,
      excluded_duplicate_seconds: Number(row?.excluded_duplicate_seconds ?? 0),
      min_activity_at: row?.min_activity_at || null,
      max_activity_at: row?.max_activity_at || null,
    },
    contextWarnings: [...new Set(contextWarnings)],
  };
}

/**
 * MedRecords Agent Activity, LILO Session, Break/AUX, and Agent State Calculation Service
 * (Phase 3B.2 + Phase 3B.3C config-driven classifications & boundary-allocated durations).
 */
export function createMedRecordsActivityCalculationService({ pool, policy: inputPolicy, activityRepo, configService = null }) {
  const policy = validateActivityKpiPolicy(inputPolicy);

  return {
    async calculateAccountActivityKpis({
      scope: inputScope,
      period: periodInput,
      includeDailyBreakdown = false,
      includeLiloSessions = false,
    }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const basePeriod = resolveMedRecordsPeriod(periodInput);

      const resolvedConfig = configService
        ? await configService.resolveConfigurationForPeriod({ scope, reportingPeriod: basePeriod })
        : null;
      const activeCfg = resolvedConfig ? resolvedConfig.active_config : DEFAULT_PROVISIONAL_CONFIG;
      const reportingPeriod = resolveActivityPeriodWithConfig(periodInput, activeCfg);

      const bounds = {
        startInclusive: reportingPeriod.start_inclusive,
        endExclusive: reportingPeriod.end_exclusive,
      };

      const [aggregateRow, liloEvents, coverageRow] = await Promise.all([
        activityRepo.getActivityStateAggregate(pool, scope, bounds),
        activityRepo.getLiloMarkerEvents(pool, scope, bounds),
        activityRepo.getActivityCoverageMetadata(pool, scope, bounds),
      ]);

      const context = buildActivityContext({
        scope,
        reportingPeriod,
        row: aggregateRow,
        coverage: coverageRow,
        cfg: activeCfg,
      });

      const lilo = reconstructLiloSessions(liloEvents, bounds);
      const stateMetrics = computeActivityStateMetrics(aggregateRow, context, activeCfg);

      const result = {
        account_id: scope.accountId,
        source_tenant: scope.sourceTenant,
        reporting_period: reportingPeriod,
        configuration: resolvedConfig
          ? {
              mode: resolvedConfig.mode,
              is_provisional_fallback: resolvedConfig.is_provisional_fallback,
              mixed_methodology: resolvedConfig.mixed_methodology,
              configuration_version: activeCfg.configuration_version,
              status: activeCfg.status,
              approval_status: activeCfg.approval_status,
              week_start: activeCfg.week_start,
              source_timezone_status: activeCfg.source_timezone_status,
              reporting_timezone: activeCfg.reporting_timezone ?? null,
            }
          : {
              mode: 'DEFAULT_PROVISIONAL_FALLBACK',
              is_provisional_fallback: true,
              mixed_methodology: false,
              configuration_version: DEFAULT_PROVISIONAL_CONFIG.configuration_version,
              status: DEFAULT_PROVISIONAL_CONFIG.status,
              approval_status: DEFAULT_PROVISIONAL_CONFIG.approval_status,
              week_start: DEFAULT_PROVISIONAL_CONFIG.week_start,
            },
        data_availability_status: context.hasSourceRows
          ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
          : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
        source_coverage: context.sourceCoverage,
        lilo: buildLiloMetricResults(lilo.summary, aggregateRow, context),
        ...stateMetrics,
      };

      if (resolvedConfig?.mode === 'SEGMENTED_EFFECTIVE_DATED' && Array.isArray(resolvedConfig.segments)) {
        result.segments = await Promise.all(
          resolvedConfig.segments.map(async (seg) => {
            const segEndInc = new Date(`${seg.end_date_exclusive}T00:00:00Z`);
            segEndInc.setUTCDate(segEndInc.getUTCDate() - 1);
            const segPeriod = resolveActivityPeriodWithConfig(
              { granularity: 'custom', startDate: seg.start_date, endDate: segEndInc.toISOString().slice(0, 10) },
              seg.config,
            );
            const segBounds = {
              startInclusive: segPeriod.start_inclusive,
              endExclusive: segPeriod.end_exclusive,
            };
            const [segRow, segLiloEvents, segCov] = await Promise.all([
              activityRepo.getActivityStateAggregate(pool, scope, segBounds),
              activityRepo.getLiloMarkerEvents(pool, scope, segBounds),
              activityRepo.getActivityCoverageMetadata(pool, scope, segBounds),
            ]);
            const segCtx = buildActivityContext({
              scope,
              reportingPeriod: segPeriod,
              row: segRow,
              coverage: segCov,
              cfg: seg.config,
            });
            const segLilo = reconstructLiloSessions(segLiloEvents, segBounds);
            const segStateMetrics = computeActivityStateMetrics(segRow, segCtx, seg.config);
            return {
              start_date: seg.start_date,
              end_date_exclusive: seg.end_date_exclusive,
              is_provisional_fallback: seg.is_provisional_fallback,
              configuration_version: seg.config.configuration_version,
              reporting_period: segPeriod,
              data_availability_status: segCtx.hasSourceRows
                ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
                : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
              source_coverage: segCtx.sourceCoverage,
              lilo: buildLiloMetricResults(segLilo.summary, segRow, segCtx),
              ...segStateMetrics,
            };
          }),
        );
      }

      if (includeLiloSessions) {
        result.lilo_sessions = lilo.sessions;
      }

      if (includeDailyBreakdown) {
        const daySlices = [];
        const dayMetaByDate = new Map();
        const curDay = new Date(`${reportingPeriod.start_date}T00:00:00Z`);
        const endExclDayMs = Date.parse(`${reportingPeriod.end_date_exclusive}T00:00:00Z`);
        while (curDay.getTime() < endExclDayMs) {
          const dateStr = curDay.toISOString().slice(0, 10);
          const segMatch = resolvedConfig?.mode === 'SEGMENTED_EFFECTIVE_DATED' && Array.isArray(resolvedConfig.segments)
            ? resolvedConfig.segments.find((s) => dateStr >= s.start_date && dateStr < s.end_date_exclusive)
            : null;
          const dayCfg = segMatch ? segMatch.config : activeCfg;
          const dayPeriod = resolveActivityPeriodWithConfig({ granularity: 'daily', date: dateStr }, dayCfg);
          daySlices.push({
            source_date: dateStr,
            startInclusive: dayPeriod.start_inclusive,
            endExclusive: dayPeriod.end_exclusive,
          });
          dayMetaByDate.set(dateStr, { dayCfg, dayPeriod });
          curDay.setUTCDate(curDay.getUTCDate() + 1);
        }

        const sliceBounds = daySlices.length > 0
          ? {
              startInclusive: daySlices[0].startInclusive,
              endExclusive: daySlices[daySlices.length - 1].endExclusive,
              daySlices,
            }
          : bounds;

        const dailyRows = await activityRepo.getDailyActivityStateBreakdown(pool, scope, sliceBounds);
        result.daily_breakdown = dailyRows.map((dRow) => {
          const meta = dayMetaByDate.get(dRow.source_date);
          const dayCfg = meta?.dayCfg || activeCfg;
          const dayPeriod = meta?.dayPeriod || resolveActivityPeriodWithConfig({ granularity: 'daily', date: dRow.source_date }, dayCfg);
          const dayContext = buildActivityContext({
            scope,
            reportingPeriod: dayPeriod,
            row: dRow,
            coverage: coverageRow,
            cfg: dayCfg,
          });
          return {
            source_date: dRow.source_date,
            active_state_seconds: Number(dRow.active_state_seconds ?? 0),
            excluded_duplicate_rows: Number(dRow.excluded_duplicate_rows ?? 0),
            ...computeActivityStateMetrics(dRow, dayContext, dayCfg),
          };
        });
      }

      return result;
    },

    async calculateEmployeeActivityKpis({
      scope: inputScope,
      period: periodInput,
      rosterOnlyEmployees = [],
      includeSessions = false,
    }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const basePeriod = resolveMedRecordsPeriod(periodInput);

      const resolvedConfig = configService
        ? await configService.resolveConfigurationForPeriod({ scope, reportingPeriod: basePeriod })
        : null;
      const activeCfg = resolvedConfig ? resolvedConfig.active_config : DEFAULT_PROVISIONAL_CONFIG;
      const reportingPeriod = resolveActivityPeriodWithConfig(periodInput, activeCfg);

      const bounds = {
        startInclusive: reportingPeriod.start_inclusive,
        endExclusive: reportingPeriod.end_exclusive,
      };

      const [empRows, liloEvents, coverageRow] = await Promise.all([
        activityRepo.getEmployeeActivityStateBreakdown(pool, scope, bounds),
        activityRepo.getLiloMarkerEvents(pool, scope, bounds),
        activityRepo.getActivityCoverageMetadata(pool, scope, bounds),
      ]);

      const lilo = reconstructLiloSessions(liloEvents, bounds);

      const employees = empRows.map((emp) => {
        const nonDupRows = Number(emp.accepted_non_dup_rows ?? 0);
        const preJoinAct = Number(emp.pre_join_activity_rows ?? 0);
        const empWarnings = [];
        if (preJoinAct > 0) empWarnings.push('PRE_ACCOUNT_JOIN_RECORDS_INCLUDED');
        if (emp.current_employment_status === 'Inactive') empWarnings.push('HISTORICAL_INACTIVE_EMPLOYEE');

        const empContext = buildActivityContext({
          scope,
          reportingPeriod,
          row: emp,
          coverage: coverageRow,
          sibsId: emp.sibs_id,
          extraWarnings: empWarnings,
          cfg: activeCfg,
        });

        const empLilo = lilo.byEmployee[String(emp.sibs_id || emp.agent_name || '').trim()] || {
          session_count: 0,
          reconstructed_session_seconds: 0,
          cross_midnight_sessions: 0,
          multi_session_days: 0,
          unpaired_login_count: 0,
          unpaired_logoff_count: 0,
          superseded_login_count: 0,
          sessions: [],
        };

        const item = {
          employee_mapping_id: emp.employee_mapping_id,
          kronos_employee_id: emp.kronos_employee_id,
          sibs_id: emp.sibs_id,
          agent_name: emp.agent_name,
          mapping_status: emp.mapping_status,
          current_employment_status: emp.current_employment_status,
          kronos_membership_status: emp.kronos_membership_status,
          account_join_date: emp.account_join_date,
          effective_from: emp.effective_from,
          effective_to: emp.effective_to,
          data_availability_status: nonDupRows > 0
            ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
            : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
          source_coverage: empContext.sourceCoverage,
          warnings: empContext.contextWarnings,
          lilo: buildLiloMetricResults(empLilo, emp, empContext),
          ...computeActivityStateMetrics(emp, empContext, activeCfg),
        };

        if (includeSessions) {
          item.lilo_sessions = empLilo.sessions;
        }
        return item;
      });

      const knownSibs = new Set(employees.map((e) => String(e.sibs_id || '').trim()).filter(Boolean));
      for (const rEmp of rosterOnlyEmployees) {
        const sid = String(rEmp.sibsId || rEmp.sibs_id || '').trim();
        if (!sid || knownSibs.has(sid)) continue;
        const rosterContext = buildActivityContext({
          scope,
          reportingPeriod,
          row: null,
          coverage: coverageRow,
          sibsId: sid,
          extraWarnings: ['ROSTER_ONLY_NO_SOURCE_DATA'],
          cfg: activeCfg,
        });
        const emptyLilo = {
          session_count: 0,
          reconstructed_session_seconds: 0,
          cross_midnight_sessions: 0,
          multi_session_days: 0,
          unpaired_login_count: 0,
          unpaired_logoff_count: 0,
          superseded_login_count: 0,
        };
        employees.push({
          employee_mapping_id: null,
          kronos_employee_id: rEmp.kronosEmployeeId ?? rEmp.kronos_employee_id ?? null,
          sibs_id: sid,
          agent_name: rEmp.agentName ?? rEmp.agent_name ?? null,
          mapping_status: 'UNLINKED_ROSTER_ONLY',
          current_employment_status: rEmp.status || 'Active',
          kronos_membership_status: 'CURRENT_MEDRECORDS',
          account_join_date: rEmp.accountJoinDate ?? null,
          effective_from: null,
          effective_to: null,
          data_availability_status: MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
          source_coverage: rosterContext.sourceCoverage,
          warnings: rosterContext.contextWarnings,
          lilo: buildLiloMetricResults(emptyLilo, null, rosterContext),
          ...computeActivityStateMetrics(null, rosterContext, activeCfg),
        });
      }

      return {
        account_id: scope.accountId,
        source_tenant: scope.sourceTenant,
        reporting_period: reportingPeriod,
        employees,
      };
    },
  };
}
