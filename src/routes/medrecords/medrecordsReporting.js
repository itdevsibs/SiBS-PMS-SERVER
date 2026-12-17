import { Router } from 'express';
import authMiddleware from '../../middleware/authMiddleware.js';
import { requireMedRecordsAccess } from '../../middleware/roleMiddleware.js';
import { authorizeMedRecordsScope, validateMedRecordsPolicy } from '../../services/imports/medrecords/medrecordsPolicy.js';
import { MedRecordsError, publicMedRecordsError } from '../../services/imports/medrecords/medrecordsErrors.js';
import {
  MEDRECORDS_FORMULA_VERSION,
  MEDRECORDS_KPI_DEFINITIONS,
} from '../../services/medrecords/kpis/medrecordsKpiDefinitions.js';

const MAX_CUSTOM_RANGE_DAYS = 366;

function parseBooleanFlag(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const norm = String(value).trim().toLowerCase();
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0') return false;
  throw new MedRecordsError('INVALID_COVERAGE', 400);
}

function parsePeriodFromQuery(query = {}) {
  const granularity = String(query.granularity || '').trim().toLowerCase();
  if (!['daily', 'weekly', 'monthly', 'custom'].includes(granularity)) {
    throw new MedRecordsError('INVALID_COVERAGE', 400);
  }
  const period = { granularity };
  if (granularity === 'daily') {
    period.date = query.date;
  } else if (granularity === 'weekly') {
    period.weekStartDate = query.weekStartDate;
    if (query.weekStartConvention) {
      period.weekStartConvention = String(query.weekStartConvention).trim();
    }
  } else if (granularity === 'monthly') {
    period.month = query.month;
  } else if (granularity === 'custom') {
    period.startDate = query.startDate;
    period.endDate = query.endDate;
    const startMs = Date.parse(`${String(query.startDate || '')}T00:00:00Z`);
    const endMs = Date.parse(`${String(query.endDate || '')}T00:00:00Z`);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const spanDays = Math.floor((endMs - startMs) / 86400000) + 1;
      if (spanDays > MAX_CUSTOM_RANGE_DAYS) {
        throw new MedRecordsError('INVALID_COVERAGE', 400);
      }
    }
  }
  return period;
}

/**
 * Read-only MedRecords Reporting API router (Phase 4B).
 * Deliberately excludes configuration draft/approval/activation endpoints.
 */
export function createMedRecordsReportingRouter({
  policy: inputPolicy,
  kpiCalculationService,
  activityCalculationService,
  getRosterOnlyEmployees = async () => [],
  authenticate = authMiddleware,
  interfaceDb,
}) {
  const policy = validateMedRecordsPolicy(inputPolicy);
  const router = Router();

  const guard = (permission = 'reporting_read') => {
    const checkInterface = requireMedRecordsAccess(permission, interfaceDb !== undefined ? { db: interfaceDb } : {});
    return (req, res, next) => {
      try {
        if (!policy.enabled) {
          throw new MedRecordsError('INGESTION_DISABLED', 503);
        }
        if (req.query.tenant != null && req.query.tenant !== policy.sourceTenant) {
          throw new MedRecordsError('ACCOUNT_ACCESS_DENIED', 403);
        }
        req.medrecordsScope = authorizeMedRecordsScope(policy, {
          accountId: Number(req.params.accountId),
          sourceTenant: policy.sourceTenant,
          actorId: req.user?.username,
        });
      } catch (e) {
        return next(e);
      }
      return checkInterface(req, res, next);
    };
  };

  const guardGlobal = (permission = 'reporting_read') => {
    const checkInterface = requireMedRecordsAccess(permission, interfaceDb !== undefined ? { db: interfaceDb } : {});
    return (req, res, next) => {
      if (!policy.enabled) {
        return next(new MedRecordsError('INGESTION_DISABLED', 503));
      }
      return checkInterface(req, res, next);
    };
  };

  const handle = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  router.use(authenticate);

  router.get('/metrics/definitions', guardGlobal('reporting_read'), (_req, res) => {
    const keys = Object.keys(MEDRECORDS_KPI_DEFINITIONS);
    res.json({
      success: true,
      data: {
        formula_version: MEDRECORDS_FORMULA_VERSION,
        count: keys.length,
        definitions: MEDRECORDS_KPI_DEFINITIONS,
      },
    });
  });

  router.get('/accounts/:accountId/reports/calls', guard('reporting_read'), handle(async (req, res) => {
    const period = parsePeriodFromQuery(req.query);
    const includeDailyBreakdown = parseBooleanFlag(req.query.includeDailyBreakdown, false);
    const includeDiagnosticAht = parseBooleanFlag(req.query.includeDiagnosticAht, false);
    const data = await kpiCalculationService.calculateAccountCallKpis({
      scope: req.medrecordsScope,
      period,
      includeDailyBreakdown,
      includeDiagnosticAht,
    });
    res.json({ success: true, data });
  }));

  router.get('/accounts/:accountId/reports/calls/employees', guard('reporting_read'), handle(async (req, res) => {
    const period = parsePeriodFromQuery(req.query);
    const rosterOnlyEmployees = await getRosterOnlyEmployees(req.medrecordsScope);
    const data = await kpiCalculationService.calculateEmployeeCallKpis({
      scope: req.medrecordsScope,
      period,
      rosterOnlyEmployees,
    });
    res.json({ success: true, data });
  }));

  router.get('/accounts/:accountId/reports/activity', guard('reporting_read'), handle(async (req, res) => {
    const period = parsePeriodFromQuery(req.query);
    const includeDailyBreakdown = parseBooleanFlag(req.query.includeDailyBreakdown, false);
    const includeLiloSessions = parseBooleanFlag(req.query.includeLiloSessions, false);
    const data = await activityCalculationService.calculateAccountActivityKpis({
      scope: req.medrecordsScope,
      period,
      includeDailyBreakdown,
      includeLiloSessions,
    });
    res.json({ success: true, data });
  }));

  router.get('/accounts/:accountId/reports/activity/employees', guard('reporting_read'), handle(async (req, res) => {
    const period = parsePeriodFromQuery(req.query);
    const includeSessions = parseBooleanFlag(req.query.includeSessions, false);
    const rosterOnlyEmployees = await getRosterOnlyEmployees(req.medrecordsScope);
    const data = await activityCalculationService.calculateEmployeeActivityKpis({
      scope: req.medrecordsScope,
      period,
      rosterOnlyEmployees,
      includeSessions,
    });
    res.json({ success: true, data });
  }));

  router.use((error, _req, res, _next) => {
    const safe = publicMedRecordsError(error);
    res.status(safe.status).json({ success: false, code: safe.code, message: safe.message });
  });

  return router;
}
