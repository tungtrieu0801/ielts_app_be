import express from "express";
import { verifyToken } from "../middleware/auth.middleware.js";
import {
    getStudySession,
    getGlobalStudySession,
    batchSubmit,
    getStudyStats,
    getSetStats,
    getStreakHeatmap,
    getStreakInfo,
    getStudySchedule,
    getRanking,
    getCardsByLevel,
    getStudyConfig,
    updateStudyConfig,
    checkSentences,
    getAiUsageStatus,
    getAiConfig,
    updateAiConfig,
} from "../controllers/study.controller.js";

const router = express.Router();

router.use(verifyToken);

router.get("/config", getStudyConfig);
router.put("/config", updateStudyConfig);
router.get("/ai-config", getAiConfig);
router.put("/ai-config", updateAiConfig);
router.post("/check-sentences", checkSentences);
router.get("/ai-usage", getAiUsageStatus);
router.get("/stats", getStudyStats);
router.get("/heatmap", getStreakHeatmap);
router.get("/streak", getStreakInfo);
router.get("/schedule", getStudySchedule);
router.get("/ranking", getRanking);
router.get("/global-session", getGlobalStudySession);
router.get("/cards", getCardsByLevel);
router.get("/:setId/stats", getSetStats);
router.get("/:setId/session", getStudySession);
router.post("/batch-submit", batchSubmit);

export default router;
