// US VISA raw import upload routes.
import express from "express";

import {
  deleteUsVisaImportBatch,
  searchEmployeeMappingLedger, previewEmployeeMappingResolution, resolveEmployeeMapping, undoEmployeeMappingResolution, listEmployeeMappingResolutions,
  getUsVisaImportBatchDetails,
  getUsVisaImportConfig,
  getUsVisaImportCalendar,
  getUsVisaImportCalendarDay,
  getUsVisaImportCalendarRange,
  getUsVisaProductionCoverage,
  getUsVisaImportProgress,
  getUsVisaImportRawData,
  getUsVisaImportSummary,
  listUsVisaImportBatchErrors,
  listUsVisaBatchEmployeeMappings,
  listUsVisaBatchEmployeeMappingRows,
  listUsVisaImportHistory,
  uploadUsVisaImport,
} from "../../controllers/usVisa/usVisaImportController.js";
import {
  getMyPerformance,
  getOperationsPerformance,
  getPerformanceComparison,
  getTeamPerformance,
} from "../../controllers/usVisa/usVisaPerformanceController.js";
import authMiddleware from "../../middleware/authMiddleware.js";
import { requireRole } from "../../middleware/roleMiddleware.js";
import { denyUnscopedManagementReport } from "../../middleware/usVisa/usVisaManagementScopeMiddleware.js";
import { usVisaUploadMiddleware } from "../../middleware/usVisa/usVisaUploadMiddleware.js";

const router = express.Router();

const requireWfm = [
  authMiddleware,
  requireRole([9]),
];

const requireAgent = [
  authMiddleware,
];

const requireTeamLeader = [
  authMiddleware,
  requireRole([8]),
  denyUnscopedManagementReport,
];

const requireOperationsManager = [
  authMiddleware,
  requireRole([5]),
  denyUnscopedManagementReport,
];

const requireComparisonViewer = [
  authMiddleware,
  requireRole([7, 6, 9, 10]),
];

router.get(
  "/performance/me",
  ...requireAgent,
  getMyPerformance,
);

router.get(
  "/performance/team",
  ...requireTeamLeader,
  getTeamPerformance,
);

router.get(
  "/performance/operations",
  ...requireOperationsManager,
  getOperationsPerformance,
);

router.get(
  "/performance/comparison",
  ...requireComparisonViewer,
  getPerformanceComparison,
);

router.get("/imports/config", ...requireWfm, getUsVisaImportConfig);

router.get(
  "/imports",
  ...requireWfm,
  listUsVisaImportHistory,
);

router.get(
  "/imports/summary",
  ...requireWfm,
  getUsVisaImportSummary,
);

router.get(
  "/imports/progress/:progressToken",
  ...requireWfm,
  getUsVisaImportProgress,
);

router.get("/imports/calendar", ...requireWfm, getUsVisaImportCalendar);
router.get("/imports/calendar/day", ...requireWfm, getUsVisaImportCalendarDay);
router.get("/imports/calendar/range", ...requireWfm, getUsVisaImportCalendarRange);
router.get("/imports/production-coverage", ...requireWfm, getUsVisaProductionCoverage);

router.get(
  "/imports/:batchId",
  ...requireWfm,
  getUsVisaImportBatchDetails,
  getUsVisaImportConfig,
);

router.get(
  "/imports/:batchId/errors",
  ...requireWfm,
  listUsVisaImportBatchErrors,
  listUsVisaBatchEmployeeMappings,
  listUsVisaBatchEmployeeMappingRows,
);

router.get(
  "/imports/:batchId/employee-mapping",
  ...requireWfm,
  listUsVisaBatchEmployeeMappings,
);

router.get("/imports/:batchId/employee-mapping/ledger", ...requireWfm, searchEmployeeMappingLedger);
router.get("/imports/:batchId/employee-mapping/resolutions", ...requireWfm, listEmployeeMappingResolutions);
router.post("/imports/:batchId/employee-mapping/:groupKey/preview", ...requireWfm, previewEmployeeMappingResolution);
router.post("/imports/:batchId/employee-mapping/:groupKey/resolve", ...requireWfm, resolveEmployeeMapping);
router.post("/imports/:batchId/employee-mapping/resolutions/:resolutionId/undo", ...requireWfm, undoEmployeeMappingResolution);

router.get(
  "/imports/:batchId/employee-mapping/:groupKey/rows",
  ...requireWfm,
  listUsVisaBatchEmployeeMappingRows,
);

router.get(
  "/imports/:batchId/raw-data",
  ...requireWfm,
  getUsVisaImportRawData,
);

router.post(
  "/imports",
  ...requireWfm,
  usVisaUploadMiddleware,
  uploadUsVisaImport,
);

router.delete(
  "/imports/:batchId",
  ...requireWfm,
  deleteUsVisaImportBatch,
);

export default router;
