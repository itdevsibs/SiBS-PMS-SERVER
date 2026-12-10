import express from "express";
import authMiddleware from "../middleware/authMiddleware.js";
import {requireRole,requireSuperAdmin} from "../middleware/roleMiddleware.js";
import {getImportHistory,clearImportHistory,recordLocalImportHistory} from "../controllers/shared/importHistoryController.js";
const router=express.Router();
router.get("/import-history",authMiddleware,requireRole([7,9]),getImportHistory);
router.post("/import-history/local",authMiddleware,requireRole([9]),recordLocalImportHistory);
router.delete("/import-history",authMiddleware,requireSuperAdmin,clearImportHistory);
export default router;
