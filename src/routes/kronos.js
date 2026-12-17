import express from "express";

import {
  getKronosAttendanceSheet,
  getKronosAttendanceProfilePicture,
  getKronosCcoAccounts,
  getKronosIntegrationStatus,
  getKronosLiveAttendance,
  getKronosTrackerHistoryPreview,
} from "../controllers/kronos/kronosIntegrationController.js";
import authMiddleware from "../middleware/authMiddleware.js";
import { requireRole } from "../middleware/roleMiddleware.js";

import { requireVerifiedManagementScope } from "../middleware/usVisa/usVisaManagementScopeMiddleware.js";
const router = express.Router();
const scopedRead = [requireRole([5,7,8,9]), requireVerifiedManagementScope];
const privileged = requireRole([7,9]);

// Phase 1 integration/diagnostic APIs are intentionally restricted to
// Super Admin (7) and WFM (9). KPI consumer permissions are handled later.
router.use(authMiddleware);

router.get("/status", privileged, getKronosIntegrationStatus);
router.get("/accounts", ...scopedRead, getKronosCcoAccounts);

router.get("/attendance-sheet", ...scopedRead, getKronosAttendanceSheet);
router.get("/attendance-sheet/profile-picture/:sibsId", ...scopedRead, getKronosAttendanceProfilePicture);
router.get("/tracker-history/preview", privileged, getKronosTrackerHistoryPreview);
router.get("/attendance/live", privileged, getKronosLiveAttendance);

export default router;
