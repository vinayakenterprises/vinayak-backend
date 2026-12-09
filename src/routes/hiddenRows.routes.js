import { Router } from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import {
  getHiddenRowsController,
  updateHiddenRowsController,
} from "../controllers/hiddenRows.controller.js";

const router = Router();

router.get("/", authMiddleware, getHiddenRowsController);
router.post("/", authMiddleware, updateHiddenRowsController);

export default router;
