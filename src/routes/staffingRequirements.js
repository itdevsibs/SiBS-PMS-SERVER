import express from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';
import { getStaffingRequirements, getStaffingHistory, getStaffingCoverage, getStaffingTaskOrders, saveStaffingRequirements, deleteStaffingRequirementsHandler } from '../controllers/usVisa/staffingRequirementsController.js';

import { requireVerifiedManagementScope, denyUnscopedManagementReport } from "../middleware/usVisa/usVisaManagementScopeMiddleware.js";
const router = express.Router();
// Viewing is limited to WFM, Executives, Super Admin, and Operations managers.
router.get('/staffing-requirements/task-orders', authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, getStaffingTaskOrders);
router.get('/staffing-requirements', authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), requireVerifiedManagementScope, getStaffingRequirements);
router.get('/staffing-requirements/coverage', authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), denyUnscopedManagementReport, getStaffingCoverage);
router.get('/staffing-requirements/history', authMiddleware, requireRole([5, 6, 7, 8, 9, 10]), denyUnscopedManagementReport, getStaffingHistory);
// Only WFM may enter/modify client staffing targets.
router.put('/staffing-requirements', authMiddleware, requireRole([9]), saveStaffingRequirements);
router.post('/staffing-requirements/bulk', authMiddleware, requireRole([9]), saveStaffingRequirements);
router.delete('/staffing-requirements', authMiddleware, requireRole([9]), deleteStaffingRequirementsHandler);
export default router;
