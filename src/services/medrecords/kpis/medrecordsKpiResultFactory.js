import {
  MEDRECORDS_DATA_AVAILABILITY,
  MEDRECORDS_VERIFICATION_STATUS,
  getMedRecordsFormulaDefinition,
} from './medrecordsKpiDefinitions.js';

/**
 * Standardized KPI calculation output factory matching the Phase 3A/3B.1 contract.
 */
export function buildMetricResult({
  metricKey,
  value,
  exactValue = null,
  numerator = null,
  denominator = null,
  accountId,
  sibsId = null,
  reportingPeriod,
  sourceCoverage,
  dataAvailabilityStatus = MEDRECORDS_DATA_AVAILABILITY.AVAILABLE,
  verificationStatus = MEDRECORDS_VERIFICATION_STATUS.UNVERIFIED,
  approvalStatus = null,
  warnings = [],
  diagnostics = null,
}) {
  const def = getMedRecordsFormulaDefinition(metricKey);
  const mergedWarnings = [...new Set([...(def.default_warnings || []), ...warnings.filter(Boolean)])];

  const result = {
    metric_key: def.metric_key,
    metric_name: def.metric_name,
    value,
    unit: def.unit,
    numerator,
    denominator,
    account_id: accountId,
    sibs_id: sibsId,
    reporting_period: reportingPeriod,
    methodology: def.methodology,
    formula_version: def.formula_version,
    source_coverage: sourceCoverage,
    data_availability_status: dataAvailabilityStatus,
    verification_status: verificationStatus,
    approval_status: approvalStatus || def.approval_status,
    warnings: mergedWarnings,
  };

  if (exactValue !== null && exactValue !== undefined) {
    result.exact_value = exactValue;
  }
  if (diagnostics && typeof diagnostics === 'object') {
    result.diagnostics = diagnostics;
  }

  return result;
}
