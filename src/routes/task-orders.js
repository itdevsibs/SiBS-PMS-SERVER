// Country-based Task Order Management. Write endpoints are privileged and audited.
import express from 'express';
import { getTaskOrderLedger } from '../controllers/usVisa/taskOrderLedgerController.js';
import {
  getTaskOrderManagement, getTaskOrderChangeHistory, transferCountry, addCountry,
  addSkill, editSkill, addProfile, editProfile,
  getTaskOrderVersions, getTaskOrderVersionDetail, getTaskOrderVersionDiff,
} from '../controllers/usVisa/taskOrderManagementController.js';
import authMiddleware from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

import { requireVerifiedManagementScope } from "../middleware/usVisa/usVisaManagementScopeMiddleware.js";
const router = express.Router();
// Route-local guards: this router shares /api/wfm with staffing.
const scopedRead = [authMiddleware, requireRole([5, 7, 8, 9]), requireVerifiedManagementScope];
const privileged = [authMiddleware, requireRole([7, 9])];
router.get('/task-order-ledger', ...scopedRead, getTaskOrderLedger);
router.get('/task-order-ledger/management', ...scopedRead, getTaskOrderManagement);
router.get('/task-order-ledger/history', ...privileged, getTaskOrderChangeHistory);
router.get('/task-order-ledger/versions', ...privileged, getTaskOrderVersions);
router.get('/task-order-ledger/versions/diff', ...privileged, getTaskOrderVersionDiff);
router.get('/task-order-ledger/versions/:id', ...privileged, getTaskOrderVersionDetail);
router.post('/task-order-ledger/country-transfer', ...privileged, transferCountry);
router.post('/task-order-ledger/countries', ...privileged, addCountry);
router.post('/task-order-ledger/skills', ...privileged, addSkill);
router.put('/task-order-ledger/skills/:id', ...privileged, editSkill);
router.post('/task-order-ledger/profiles', ...privileged, addProfile);
router.put('/task-order-ledger/profiles/:id', ...privileged, editProfile);
export default router;
