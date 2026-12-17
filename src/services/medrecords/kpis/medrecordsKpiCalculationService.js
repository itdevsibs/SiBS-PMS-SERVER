import { authorizeMedRecordsScope } from '../../imports/medrecords/medrecordsPolicy.js';
import { validateScope } from '../../imports/medrecords/medrecordsValidation.js';
import { MedRecordsError } from '../../imports/medrecords/medrecordsErrors.js';
import { resolveMedRecordsPeriod } from './medrecordsKpiPeriodService.js';
import {
  computeAbandonedCallMetrics,
  computeCallVolumeMetrics,
  computeDiagnosticAhtComparison,
  computeHandledCallMetrics,
  computeProvisionalAhtMetrics,
  computeVoicemailMetrics,
} from './medrecordsCallMetrics.js';
import { DEFAULT_PROVISIONAL_CONFIG } from './medrecordsConfigService.js';
import { MEDRECORDS_DATA_AVAILABILITY } from './medrecordsKpiDefinitions.js';

function validateKpiPolicy(inputPolicy) {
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

function resolvePeriodWithConfig(periodInput, cfg) {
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

function selectPrimaryCallMetrics({ call_volume, handled_calls, abandoned_calls, aht }, cfg) {
  const cvKey = String(cfg.selected_call_volume_metric || '').replace('medrecords.call_volume.', '');
  const hKey = String(cfg.selected_handled_calls_metric || '').replace('medrecords.handled_calls.', '');
  const abKey = String(cfg.selected_abandoned_calls_metric || '').replace('medrecords.abandoned_calls.', '');
  let ahtKey = String(cfg.selected_aht_formula || '').replace('medrecords.aht.', '');

  const extraAhtWarnings = [];
  if (cfg.include_zero_duration_answered_calls === false && ahtKey === 'call_duration') {
    ahtKey = 'call_duration_positive';
    extraAhtWarnings.push('ZERO_DURATION_EXCLUDED_BY_CONFIG');
  }

  const selectedAht = aht[ahtKey] || aht.call_duration;
  return {
    call_volume: call_volume[cvKey] || call_volume.total,
    handled_calls: handled_calls[hKey] || handled_calls.all_answered,
    abandoned_calls: abandoned_calls[abKey] || abandoned_calls.all_flagged,
    aht: extraAhtWarnings.length > 0
      ? { ...selectedAht, warnings: [...new Set([...(selectedAht.warnings || []), ...extraAhtWarnings])] }
      : selectedAht,
  };
}

function summarizeResolvedConfig(resolved) {
  if (!resolved) {
    return {
      mode: 'DEFAULT_PROVISIONAL_FALLBACK',
      is_provisional_fallback: true,
      mixed_methodology: false,
      configuration_version: DEFAULT_PROVISIONAL_CONFIG.configuration_version,
      status: DEFAULT_PROVISIONAL_CONFIG.status,
      approval_status: DEFAULT_PROVISIONAL_CONFIG.approval_status,
      selected_call_volume_metric: DEFAULT_PROVISIONAL_CONFIG.selected_call_volume_metric,
      selected_handled_calls_metric: DEFAULT_PROVISIONAL_CONFIG.selected_handled_calls_metric,
      selected_abandoned_calls_metric: DEFAULT_PROVISIONAL_CONFIG.selected_abandoned_calls_metric,
      selected_aht_formula: DEFAULT_PROVISIONAL_CONFIG.selected_aht_formula,
      week_start: DEFAULT_PROVISIONAL_CONFIG.week_start,
    };
  }
  const cfg = resolved.active_config;
  return {
    mode: resolved.mode,
    is_provisional_fallback: resolved.is_provisional_fallback,
    mixed_methodology: resolved.mixed_methodology,
    configuration_version: cfg.configuration_version,
    status: cfg.status,
    approval_status: cfg.approval_status,
    selected_call_volume_metric: cfg.selected_call_volume_metric,
    selected_handled_calls_metric: cfg.selected_handled_calls_metric,
    selected_abandoned_calls_metric: cfg.selected_abandoned_calls_metric,
    selected_aht_formula: cfg.selected_aht_formula,
    week_start: cfg.week_start,
    source_timezone_status: cfg.source_timezone_status,
    reporting_timezone: cfg.reporting_timezone ?? null,
  };
}

function buildContext({ scope, reportingPeriod, row, coverage, cfg = DEFAULT_PROVISIONAL_CONFIG }) {
  const totalCalls = Number(row?.total_calls ?? 0);
  const completedBatches = Number(coverage?.completed_batches ?? 0);
  const unverifiedEligibility = Number(row?.unverified_eligibility_rows ?? 0);
  const blankAgentCalls = Number(row?.blank_agent_calls ?? 0);

  const contextWarnings = [];
  if (cfg.source_timezone_status !== 'VERIFIED' || !reportingPeriod.timezone) {
    contextWarnings.push('SOURCE_TIMEZONE_UNVERIFIED');
  }
  if (unverifiedEligibility > 0) {
    contextWarnings.push('HISTORICAL_ELIGIBILITY_UNVERIFIED');
  }
  if (blankAgentCalls > 0) {
    contextWarnings.push('INCLUDES_BLANK_AGENT_CALLS');
  }

  return {
    accountId: scope.accountId,
    sourceTenant: scope.sourceTenant,
    sibsId: null,
    reportingPeriod,
    hasSourceRows: totalCalls > 0,
    sourceCoverage: {
      batches: completedBatches,
      accepted_rows: totalCalls,
      min_call_at: row?.min_call_at || null,
      max_call_at: row?.max_call_at || null,
      blank_agent_calls: blankAgentCalls,
      unverified_eligibility_rows: unverifiedEligibility,
    },
    contextWarnings,
  };
}

/**
 * MedRecords Core KPI Calculation Service (Phase 3B.1 + 3B.3C config-driven & segmented execution).
 */
export function createMedRecordsKpiCalculationService({ pool, policy: inputPolicy, kpiRepo, configService = null }) {
  const policy = validateKpiPolicy(inputPolicy);

  return {
    async calculateAccountCallKpis({
      scope: inputScope,
      period: periodInput,
      includeDailyBreakdown = false,
      includeDiagnosticAht = false,
    }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const basePeriod = resolveMedRecordsPeriod(periodInput);

      const resolvedConfig = configService
        ? await configService.resolveConfigurationForPeriod({ scope, reportingPeriod: basePeriod })
        : null;
      const activeCfg = resolvedConfig ? resolvedConfig.active_config : DEFAULT_PROVISIONAL_CONFIG;
      const reportingPeriod = resolvePeriodWithConfig(periodInput, activeCfg);

      const [aggregateRow, coverageRow] = await Promise.all([
        kpiRepo.getCallMetricsAggregate(pool, scope, {
          startInclusive: reportingPeriod.start_inclusive,
          endExclusive: reportingPeriod.end_exclusive,
        }),
        kpiRepo.getCoverageMetadata(pool, scope, {
          startInclusive: reportingPeriod.start_inclusive,
          endExclusive: reportingPeriod.end_exclusive,
        }),
      ]);

      const context = buildContext({
        scope,
        reportingPeriod,
        row: aggregateRow,
        coverage: coverageRow,
        cfg: activeCfg,
      });

      const call_volume = computeCallVolumeMetrics(aggregateRow, context);
      const handled_calls = computeHandledCallMetrics(aggregateRow, context);
      const abandoned_calls = computeAbandonedCallMetrics(aggregateRow, context);
      const voicemail = computeVoicemailMetrics(aggregateRow, context);
      const aht = computeProvisionalAhtMetrics(aggregateRow, context);
      const primary_metrics = selectPrimaryCallMetrics({ call_volume, handled_calls, abandoned_calls, aht }, activeCfg);

      // Never blend incompatible AHT methodologies into a single blended average
      if (resolvedConfig?.mixed_methodology) {
        primary_metrics.aht = {
          ...primary_metrics.aht,
          value: null,
          exact_value: null,
          data_availability_status: MEDRECORDS_DATA_AVAILABILITY.DATA_INCOMPLETE,
          warnings: [...new Set([...(primary_metrics.aht.warnings || []), 'MIXED_METHODOLOGY_SPAN_CANNOT_BLEND_AHT'])],
        };
      }

      const result = {
        account_id: scope.accountId,
        source_tenant: scope.sourceTenant,
        reporting_period: reportingPeriod,
        configuration: summarizeResolvedConfig(resolvedConfig),
        data_availability_status: context.hasSourceRows
          ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
          : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
        source_coverage: context.sourceCoverage,
        primary_metrics,
        call_volume,
        handled_calls,
        abandoned_calls,
        voicemail,
        aht,
      };

      // Execute segmented sub-period calculations when period spans multiple config versions
      if (resolvedConfig?.mode === 'SEGMENTED_EFFECTIVE_DATED' && Array.isArray(resolvedConfig.segments)) {
        result.segments = await Promise.all(
          resolvedConfig.segments.map(async (seg) => {
            const segEndInc = new Date(`${seg.end_date_exclusive}T00:00:00Z`);
            segEndInc.setUTCDate(segEndInc.getUTCDate() - 1);
            const segPeriod = resolvePeriodWithConfig(
              { granularity: 'custom', startDate: seg.start_date, endDate: segEndInc.toISOString().slice(0, 10) },
              seg.config,
            );
            const [segRow, segCov] = await Promise.all([
              kpiRepo.getCallMetricsAggregate(pool, scope, {
                startInclusive: segPeriod.start_inclusive,
                endExclusive: segPeriod.end_exclusive,
              }),
              kpiRepo.getCoverageMetadata(pool, scope, {
                startInclusive: segPeriod.start_inclusive,
                endExclusive: segPeriod.end_exclusive,
              }),
            ]);
            const segCtx = buildContext({ scope, reportingPeriod: segPeriod, row: segRow, coverage: segCov, cfg: seg.config });
            const segBundle = {
              call_volume: computeCallVolumeMetrics(segRow, segCtx),
              handled_calls: computeHandledCallMetrics(segRow, segCtx),
              abandoned_calls: computeAbandonedCallMetrics(segRow, segCtx),
              aht: computeProvisionalAhtMetrics(segRow, segCtx),
            };
            return {
              start_date: seg.start_date,
              end_date_exclusive: seg.end_date_exclusive,
              is_provisional_fallback: seg.is_provisional_fallback,
              configuration_version: seg.config.configuration_version,
              primary_metrics: selectPrimaryCallMetrics(segBundle, seg.config),
              ...segBundle,
            };
          }),
        );
      }

      if (includeDailyBreakdown) {
        const dailyRows = await kpiRepo.getDailyCallMetricsBreakdown(pool, scope, {
          startInclusive: reportingPeriod.start_inclusive,
          endExclusive: reportingPeriod.end_exclusive,
        });
        result.daily_breakdown = dailyRows.map((dRow) => {
          const dayPeriod = resolveMedRecordsPeriod({ granularity: 'daily', date: dRow.source_date });
          const dayContext = buildContext({
            scope,
            reportingPeriod: dayPeriod,
            row: dRow,
            coverage: coverageRow,
            cfg: activeCfg,
          });
          return {
            source_date: dRow.source_date,
            call_volume: computeCallVolumeMetrics(dRow, dayContext),
            handled_calls: computeHandledCallMetrics(dRow, dayContext),
            abandoned_calls: computeAbandonedCallMetrics(dRow, dayContext),
            aht: computeProvisionalAhtMetrics(dRow, dayContext),
          };
        });
      }

      if (includeDiagnosticAht) {
        const actRow = await kpiRepo.getDiagnosticAhtActivityAggregate(pool, scope, {
          startInclusive: reportingPeriod.start_inclusive,
          endExclusive: reportingPeriod.end_exclusive,
        });
        result.diagnostic_aht = computeDiagnosticAhtComparison(aggregateRow, actRow, context);
      }

      return result;
    },

    async calculateEmployeeCallKpis({
      scope: inputScope,
      period: periodInput,
      rosterOnlyEmployees = [],
    }) {
      const scope = authorizeMedRecordsScope(policy, inputScope);
      const basePeriod = resolveMedRecordsPeriod(periodInput);

      const resolvedConfig = configService
        ? await configService.resolveConfigurationForPeriod({ scope, reportingPeriod: basePeriod })
        : null;
      const activeCfg = resolvedConfig ? resolvedConfig.active_config : DEFAULT_PROVISIONAL_CONFIG;
      const reportingPeriod = resolvePeriodWithConfig(periodInput, activeCfg);

      const [empRows, coverageRow] = await Promise.all([
        kpiRepo.getEmployeeCallMetricsBreakdown(pool, scope, {
          startInclusive: reportingPeriod.start_inclusive,
          endExclusive: reportingPeriod.end_exclusive,
        }),
        kpiRepo.getCoverageMetadata(pool, scope, {
          startInclusive: reportingPeriod.start_inclusive,
          endExclusive: reportingPeriod.end_exclusive,
        }),
      ]);

      const employees = empRows.map((emp) => {
        const totalCalls = Number(emp.total_calls ?? 0);
        const activityRows = Number(emp.activity_rows ?? 0);
        const preJoinCalls = Number(emp.pre_join_calls ?? 0);
        const hasCallRows = totalCalls > 0;
        const hasActivityOnly = !hasCallRows && activityRows > 0;

        const empWarnings = [];
        if (activeCfg.source_timezone_status !== 'VERIFIED' || !reportingPeriod.timezone) {
          empWarnings.push('SOURCE_TIMEZONE_UNVERIFIED');
        }
        if (Number(emp.unverified_eligibility_rows ?? 0) > 0) {
          empWarnings.push('HISTORICAL_ELIGIBILITY_UNVERIFIED');
        }
        if (preJoinCalls > 0) {
          empWarnings.push('PRE_ACCOUNT_JOIN_RECORDS_INCLUDED');
        }
        if (emp.current_employment_status === 'Inactive') {
          empWarnings.push('HISTORICAL_INACTIVE_EMPLOYEE');
        }
        if (hasActivityOnly) {
          empWarnings.push('SOURCE_CALL_ATTRIBUTION_UNAVAILABLE');
        }

        const empContext = {
          accountId: scope.accountId,
          sourceTenant: scope.sourceTenant,
          sibsId: emp.sibs_id,
          reportingPeriod,
          hasSourceRows: hasCallRows,
          sourceCoverage: {
            batches: Number(coverageRow?.completed_batches ?? 0),
            accepted_rows: totalCalls,
            activity_rows: activityRows,
            talking_activity_rows: Number(emp.talking_activity_rows ?? 0),
            pre_join_calls: preJoinCalls,
          },
          contextWarnings: empWarnings,
        };

        return {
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
          data_availability_status: hasCallRows
            ? MEDRECORDS_DATA_AVAILABILITY.AVAILABLE
            : MEDRECORDS_DATA_AVAILABILITY.NO_DATA,
          attribution_note: hasActivityOnly
            ? 'Agent has CCS Agent Activity records in this period but zero Call Detail rows attributed in source CSVs.'
            : null,
          warnings: [...new Set(empWarnings)],
          handled_calls: computeHandledCallMetrics(emp, empContext),
          aht: computeProvisionalAhtMetrics(emp, empContext),
        };
      });

      const knownSibs = new Set(employees.map((e) => String(e.sibs_id || '').trim()).filter(Boolean));
      for (const rEmp of rosterOnlyEmployees) {
        const sid = String(rEmp.sibsId || rEmp.sibs_id || '').trim();
        if (!sid || knownSibs.has(sid)) continue;
        const rosterContext = {
          accountId: scope.accountId,
          sourceTenant: scope.sourceTenant,
          sibsId: sid,
          reportingPeriod,
          hasSourceRows: false,
          sourceCoverage: { batches: Number(coverageRow?.completed_batches ?? 0), accepted_rows: 0, activity_rows: 0 },
          contextWarnings: ['ROSTER_ONLY_NO_SOURCE_DATA', 'SOURCE_TIMEZONE_UNVERIFIED'],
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
          attribution_note: 'Current MedRecords roster employee with zero CCS Call Detail or Agent Activity records.',
          warnings: ['ROSTER_ONLY_NO_SOURCE_DATA', 'SOURCE_TIMEZONE_UNVERIFIED'],
          handled_calls: computeHandledCallMetrics(null, rosterContext),
          aht: computeProvisionalAhtMetrics(null, rosterContext),
        });
      }

      return {
        account_id: scope.accountId,
        source_tenant: scope.sourceTenant,
        reporting_period: reportingPeriod,
        configuration: summarizeResolvedConfig(resolvedConfig),
        employees,
      };
    },
  };
}
