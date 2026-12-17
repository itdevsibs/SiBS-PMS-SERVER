import { Router } from 'express';
import authMiddleware from '../../middleware/authMiddleware.js';
import { requireMedRecordsAccess } from '../../middleware/roleMiddleware.js';
import { authorizeMedRecordsScope, validateMedRecordsPolicy } from '../../services/imports/medrecords/medrecordsPolicy.js';
import { MedRecordsError, publicMedRecordsError } from '../../services/imports/medrecords/medrecordsErrors.js';
import { resolveMedRecordsPeriod } from '../../services/medrecords/kpis/medrecordsKpiPeriodService.js';

function parsePositiveInt(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new MedRecordsError('INVALID_COVERAGE', 400);
  }
  return n;
}

function parsePeriodQuery(query = {}) {
  const granularity = String(query.granularity || '').trim().toLowerCase();
  if (!['daily', 'weekly', 'monthly', 'custom'].includes(granularity)) {
    throw new MedRecordsError('INVALID_COVERAGE', 400);
  }
  const input = { granularity };
  if (granularity === 'daily') input.date = query.date;
  if (granularity === 'weekly') {
    input.weekStartDate = query.weekStartDate;
    if (query.weekStartConvention) input.weekStartConvention = String(query.weekStartConvention).trim();
  }
  if (granularity === 'monthly') input.month = query.month;
  if (granularity === 'custom') {
    input.startDate = query.startDate;
    input.endDate = query.endDate;
  }
  return resolveMedRecordsPeriod(input);
}

function getActorRole(req) {
  return Number(req.user?.adminAccess ?? req.user?.role_access ?? req.user?.roleAccess);
}

/**
 * MedRecords Reporting Configuration Management & Governance Router (Phase 4C).
 * Enforces RBAC, interface grants, scope binding, and Separation of Duties.
 */
export function createMedRecordsConfigRouter({
  policy: inputPolicy,
  configService,
  authenticate = authMiddleware,
  interfaceDb,
}) {
  const policy = validateMedRecordsPolicy(inputPolicy);
  const router = Router();

  const guard = (permission) => {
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

  const handle = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  router.use(authenticate);

  router.get('/accounts/:accountId/reporting-configs', guard('config_read'), handle(async (req, res) => {
    const limit = parsePositiveInt(req.query.limit, 50);
    if (limit > 100) throw new MedRecordsError('INVALID_COVERAGE', 400);
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
    const data = await configService.listConfigs({
      scope: req.medrecordsScope,
      status,
      limit,
    });
    res.json({ success: true, data });
  }));

  router.get('/accounts/:accountId/reporting-configs/effective', guard('config_read'), handle(async (req, res) => {
    const reportingPeriod = parsePeriodQuery(req.query);
    const data = await configService.resolveConfigurationForPeriod({
      scope: req.medrecordsScope,
      reportingPeriod,
    });
    res.json({ success: true, data });
  }));

  router.get('/accounts/:accountId/reporting-configs/audits', guard('config_read'), handle(async (req, res) => {
    const configId = parsePositiveInt(req.query.configId, null);
    const data = await configService.listAudits({
      scope: req.medrecordsScope,
      configId,
    });
    res.json({ success: true, data });
  }));

  router.post('/accounts/:accountId/reporting-configs/drafts', guard('config_draft'), handle(async (req, res) => {
    const data = await configService.createDraft({
      scope: req.medrecordsScope,
      payload: req.body || {},
      actorRole: getActorRole(req),
    });
    res.status(201).json({ success: true, data });
  }));

  router.put('/accounts/:accountId/reporting-configs/drafts/:id', guard('config_draft'), handle(async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    const data = await configService.updateDraft({
      scope: req.medrecordsScope,
      id,
      payload: req.body || {},
      actorRole: getActorRole(req),
    });
    res.json({ success: true, data });
  }));

  router.post('/accounts/:accountId/reporting-configs/:id/approve', guard('config_approve'), handle(async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    const data = await configService.approveConfig({
      scope: req.medrecordsScope,
      id,
      actorRole: getActorRole(req),
      approvalEvidenceRef: req.body?.approval_evidence_ref,
      changeReason: req.body?.change_reason ?? null,
    });
    res.json({ success: true, data });
  }));

  router.post('/accounts/:accountId/reporting-configs/:id/activate', guard('config_approve'), handle(async (req, res) => {
    const id = parsePositiveInt(req.params.id);
    const data = await configService.activateConfig({
      scope: req.medrecordsScope,
      id,
      actorRole: getActorRole(req),
      changeReason: req.body?.change_reason ?? null,
    });
    res.json({ success: true, data });
  }));

  router.use((error, _req, res, _next) => {
    const safe = publicMedRecordsError(error);
    res.status(safe.status).json({ success: false, code: safe.code, message: safe.message });
  });

  return router;
}
