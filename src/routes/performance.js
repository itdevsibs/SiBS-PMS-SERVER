// Shared PMS performance reporting routes backed by canonical data.
import express from "express";

import {
  getCallsReport,
  getDocumentedCallsAhtReport,
  getCallsReportSkillOptions,
  getWfmCallsKpi,
  getWfmSkills,
} from "../controllers/usVisa/callKpiController.js";
import { getWfmEmailsKpi, getWfmEmailsReport } from "../controllers/usVisa/emailKpiController.js";
import { getChatReport } from "../controllers/usVisa/chatKpiController.js";
import {
  getWfmQualityAuditKpi,
  getWfmQualityAuditReportHandler,
  getWfmQualityAuditRowDetail,
} from "../controllers/usVisa/qualityAuditKpiController.js";
import {
  getKpiEvidenceReport,
  manageKpiEvidence,
  getWfmAbsenteeismKpi,
  getWfmOccupancyKpi,
  getWfmUtilizationKpi,
} from "../controllers/usVisa/occupancyKpiController.js";
import authMiddleware from "../middleware/authMiddleware.js";
import { getReportTaskOrderVersions, compareTaskOrderReports } from "../controllers/usVisa/taskOrderVersionReportController.js";
import { requireRole } from "../middleware/roleMiddleware.js";
import { denyUnscopedManagementReport, requireVerifiedManagementScope } from "../middleware/usVisa/usVisaManagementScopeMiddleware.js";
import { getUsVisaKpiTargetSettings, getUsVisaKpiTargetHistory, saveUsVisaKpiTarget } from "../controllers/usVisa/usVisaKpiTargetController.js";

import { employeeKpiHandlers, requireEmployeeKpiAccess, requireEmployeeKpiRefreshAccess, requireEmployeeIncentiveAccess, requireScopedEmployeeKpiAccess, requireManagementOperationalAccess } from "../controllers/usVisa/employeeKpiController.js";

import { createManagementEodGuard } from "../middleware/usVisa/managementEodReportMiddleware.js";

const router = express.Router();

// Individual employee performance is more sensitive than aggregate reports.
const employeeKpiAccess = [authMiddleware, requireEmployeeKpiAccess];
const scopedEmployeeKpiAccess = [authMiddleware, requireScopedEmployeeKpiAccess, requireVerifiedManagementScope];
router.get('/kpis/us-visa/management-operational/:kind', authMiddleware, requireManagementOperationalAccess, requireVerifiedManagementScope, (req,res,next)=>req.params.kind==='occupancy'?next():res.status(403).json({success:false,code:'MANAGEMENT_REPORT_RETIRED',message:'Use the EOD report interface.'}), employeeKpiHandlers.managementOperational);
router.get('/kpis/us-visa/employee-summary', ...employeeKpiAccess, employeeKpiHandlers.summary);
router.get('/kpis/us-visa/employee-kpi', ...scopedEmployeeKpiAccess, employeeKpiHandlers.kpi);
router.get('/kpis/us-visa/employee-incentives', authMiddleware, requireEmployeeIncentiveAccess, employeeKpiHandlers.incentives);
router.get('/kpis/us-visa/employee-kpi/employees/:sibsId/daily-history', ...scopedEmployeeKpiAccess, employeeKpiHandlers.history);
router.get('/kpis/us-visa/employee-kpi/employees/:sibsId', ...scopedEmployeeKpiAccess, employeeKpiHandlers.employee);
router.get('/kpis/us-visa/employee-kpi/configuration', ...employeeKpiAccess, employeeKpiHandlers.configuration);
router.get('/kpis/us-visa/employee-kpi/data-coverage', ...employeeKpiAccess, employeeKpiHandlers.coverage);
router.post('/kpis/us-visa/employee-kpi/refresh', authMiddleware, requireEmployeeKpiRefreshAccess, employeeKpiHandlers.refresh);

const requirePerformanceViewer = [
  authMiddleware,
  requireRole([5, 6, 7, 8, 9, 10]),
  denyUnscopedManagementReport,
];

// US Visa target configuration: WFM (9) and Super Admin (7) only.
// Protect list, history, and publish operations on the server—not just in the UI.
const requireKpiTargetAdmin = [authMiddleware, requireRole([7, 9])];
router.get('/kpis/us-visa/targets', ...requireKpiTargetAdmin, getUsVisaKpiTargetSettings);
router.get('/kpis/us-visa/targets/history', ...requireKpiTargetAdmin, getUsVisaKpiTargetHistory);
router.post('/kpis/us-visa/targets', ...requireKpiTargetAdmin, saveUsVisaKpiTarget);

router.get('/kpis/task-order-versions', ...requirePerformanceViewer, getReportTaskOrderVersions);
router.post('/kpis/task-order-version-comparison', ...requirePerformanceViewer, compareTaskOrderReports);

router.get("/kpis/documented-calls-aht-report", ...requirePerformanceViewer, getDocumentedCallsAhtReport);

router.get(
  "/kpis/calls-report",
  authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, createManagementEodGuard('calls'),
  getCallsReport,
);

router.get(
  "/kpis/calls-report/skills",
  authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, createManagementEodGuard('callSkills'),
  getCallsReportSkillOptions,
);

router.get(
  "/kpis/calls",
  ...requirePerformanceViewer,
  getWfmCallsKpi,
);

router.get(
  "/kpis/skills",
  authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, createManagementEodGuard('metadata'),
  getWfmSkills,
);

router.get(
  "/kpis/emails-report",
  authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, createManagementEodGuard('emails'),
  getWfmEmailsReport,
);

router.get(
  "/kpis/emails",
  ...requirePerformanceViewer,
  getWfmEmailsKpi,
);

router.get(
  "/kpis/chat-report",
  authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, createManagementEodGuard('chats'),
  getChatReport,
);

router.get(
  "/kpis/quality-audit-report",
  ...requirePerformanceViewer,
  getWfmQualityAuditReportHandler,
);

router.get(
  "/kpis/quality-audit-report/:id",
  ...requirePerformanceViewer,
  getWfmQualityAuditRowDetail,
);

router.get(
  "/kpis/quality-audit",
  ...requirePerformanceViewer,
  getWfmQualityAuditKpi,
);

router.get(
  "/kpis/occupancy",
  ...requirePerformanceViewer,
  getWfmOccupancyKpi,
);

router.get(
  "/kpis/utilization",
  ...requirePerformanceViewer,
  getWfmUtilizationKpi,
);

router.get(
  "/kpis/absenteeism",
  ...requirePerformanceViewer,
  getWfmAbsenteeismKpi,
);

router.get('/kpis/absenteeism-report', ...requirePerformanceViewer, getKpiEvidenceReport('absenteeism'));
router.get('/kpis/headcount-report', ...requirePerformanceViewer, getKpiEvidenceReport('headcount'));
router.get('/kpis/occupancy-report', ...requirePerformanceViewer, getKpiEvidenceReport('occupancy'));
router.get('/kpis/utilization-report', ...requirePerformanceViewer, getKpiEvidenceReport('utilization'));
router.post('/kpis/evidence/renew', ...requirePerformanceViewer, manageKpiEvidence('renew'));
router.post('/kpis/evidence/release', ...requirePerformanceViewer, manageKpiEvidence('release'));
export default router;
