import { Router } from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import {
  createManualEntryController,
  deleteManualEntryController,
  getManualEntriesController,
  updateManualEntryController,
} from "../controllers/manualEntries.controller.js";

const router = Router();

router.get("/", authMiddleware, getManualEntriesController);
router.post("/", authMiddleware, createManualEntryController);
router.put("/:id", authMiddleware, updateManualEntryController);
router.delete("/:id", authMiddleware, deleteManualEntryController);

export default router;
