import { Router } from 'express';
import multer from 'multer';
import authMiddleware from '../../middleware/authMiddleware.js';
import { requireMedRecordsAccess } from '../../middleware/roleMiddleware.js';
import { authorizeMedRecordsScope, validateMedRecordsPolicy } from '../../services/imports/medrecords/medrecordsPolicy.js';
import { MedRecordsError, publicMedRecordsError } from '../../services/imports/medrecords/medrecordsErrors.js';
import {
  MEDRECORDS_FORMULA_VERSION,
  MEDRECORDS_KPI_DEFINITIONS,
} from '../../services/medrecords/kpis/medrecordsKpiDefinitions.js';

export function createMedRecordsRouter({
  policy: inputPolicy,
  service,
  reportingRouter = null,
  configRouter = null,
  authenticate = authMiddleware,
  interfaceDb,
}) {
  const policy = validateMedRecordsPolicy(inputPolicy);
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 3, parts: 5, fieldSize: 128 },
    fileFilter(_req, file, done) {
      done(/\.csv$/i.test(file.originalname) ? null : new MedRecordsError('INVALID_FILE_TYPE'), /\.csv$/i.test(file.originalname));
    },
  }).single('file');

  const guard = (permission) => {
    const checkInterface = requireMedRecordsAccess(permission, interfaceDb !== undefined ? { db: interfaceDb } : {});
    return (req, res, next) => {
      try {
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
  router.get('/status', (_req, res) =>
    res.json({
      success: true,
      data: {
        enabled: policy.enabled,
        rawArchiveAvailable: policy.enabled,
        structuredProcessingAvailable: policy.enabled,
        reportReady: policy.enabled && Boolean(reportingRouter),
        formulaVersion: MEDRECORDS_FORMULA_VERSION,
        registeredMetricsCount: Object.keys(MEDRECORDS_KPI_DEFINITIONS).length,
      },
    }),
  );
  router.post('/accounts/:accountId/imports', guard('imports'), upload, handle(async (req, res) => {
    if (!req.file) throw new MedRecordsError('FILE_REQUIRED');
    const data = await service.archive({
      scope: req.medrecordsScope,
      buffer: req.file.buffer,
      filename: req.file.originalname,
      sourceType: req.body.sourceType,
      coverageStart: req.body.coverageStart,
      coverageEnd: req.body.coverageEnd,
    });
    res.status(data.duplicate ? 200 : 201).json({ success: true, data });
  }));
  router.get('/accounts/:accountId/imports', guard('batches'), handle(async (req, res) =>
    res.json({ success: true, data: await service.listBatches(req.medrecordsScope, req.query) }),
  ));
  router.get('/accounts/:accountId/imports/:batchId', guard('batches'), handle(async (req, res) =>
    res.json({ success: true, data: await service.getBatch(req.medrecordsScope, req.params.batchId) }),
  ));
  router.get('/accounts/:accountId/imports/:batchId/raw-rows', guard('raw'), handle(async (req, res) =>
    res.json({ success: true, data: await service.getRawRows(req.medrecordsScope, req.params.batchId, req.query) }),
  ));
  router.get('/accounts/:accountId/employee-ledger', guard('ledger'), handle(async (req, res) =>
    res.json({ success: true, data: await service.listLedger(req.medrecordsScope, req.query) }),
  ));
  router.get('/accounts/:accountId/employee-ledger/roster', guard('ledger'), handle(async (req, res) =>
    res.json({ success: true, data: await service.getLedgerRoster(req.medrecordsScope) }),
  ));
  router.put('/accounts/:accountId/employee-ledger/:id/mapping', guard('ledger'), handle(async (req, res) =>
    res.json({ success: true, data: await service.reviewLedgerMapping(req.medrecordsScope, req.params.id, req.body || {}) }),
  ));
  router.post('/accounts/:accountId/employee-ledger/kronos-sync/preview', guard('ledger'), handle(async (req, res) =>
    res.json({ success: true, data: await service.previewLedgerSync(req.medrecordsScope) }),
  ));
  router.post('/accounts/:accountId/employee-ledger/kronos-sync/apply', guard('ledger'), handle(async (req, res) =>
    res.json({ success: true, data: await service.applyLedgerSync(req.medrecordsScope, req.body?.previewToken) }),
  ));
  if (reportingRouter) {
    router.use(reportingRouter);
  }
  if (configRouter) {
    router.use(configRouter);
  }
  router.use((error, _req, res, _next) => {
    const safe = error instanceof multer.MulterError
      ? new MedRecordsError(error.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'INVALID_MULTIPART_UPLOAD', error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
      : publicMedRecordsError(error);
    res.status(safe.status).json({ success: false, code: safe.code, message: safe.message });
  });
  return router;
}
