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

const router = express.Router();

// Phase 1 integration/diagnostic APIs are intentionally restricted to
// Super Admin (7) and WFM (9). KPI consumer permissions are handled later.
router.use(authMiddleware, requireRole([7, 9]));

router.get("/status", getKronosIntegrationStatus);
router.get("/accounts", getKronosCcoAccounts);

router.get("/attendance-sheet", getKronosAttendanceSheet);
router.get("/attendance-sheet/profile-picture/:sibsId", getKronosAttendanceProfilePicture);
router.get("/tracker-history/preview", getKronosTrackerHistoryPreview);
router.get("/attendance/live", getKronosLiveAttendance);

export default router;
