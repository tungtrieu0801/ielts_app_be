import mongoose from "mongoose";
import Word from "../models/Word.js";
import WordSet from "../models/WordSet.js";
import UserCard from "../models/UserCard.js";
import User from "../models/User.js";
import StudyLog from "../models/StudyLog.js";
import StudyConfig, { DEFAULT_STUDY_TIME_CONFIG } from "../models/StudyConfig.js";
import { calculateSRS } from "../utils/srs.js";
import { markOnline } from "./ranking.controller.js";
import { evaluateWordSentences } from "../services/sentenceCheck.service.js";
import { getAiUsageReport } from "../services/ai/aiRouter.service.js";

const SESSION_LIMIT = 20; // max cards per session

// ─── helpers ────────────────────────────────────────────────────────────────

const getUserMongoId = async (googleId) => {
    const user = await User.findOne({ googleId }).select("_id").lean();
    if (!user) throw new Error("User not found");
    return user._id;
};

const getOrCreateStudyConfig = async (userId) => {
    const doc = await StudyConfig.findOneAndUpdate(
        { userId },
        { $setOnInsert: { userId, ...DEFAULT_STUDY_TIME_CONFIG } },
        { upsert: true, new: true }
    ).lean();
    return {
        easyMaxSeconds: doc.easyMaxSeconds ?? DEFAULT_STUDY_TIME_CONFIG.easyMaxSeconds,
        goodMaxSeconds: doc.goodMaxSeconds ?? DEFAULT_STUDY_TIME_CONFIG.goodMaxSeconds,
        hardMaxSeconds: doc.hardMaxSeconds ?? DEFAULT_STUDY_TIME_CONFIG.hardMaxSeconds,
    };
};

// ─── GET /study/config & PUT /study/config ───────────────────────────────────
export const getStudyConfig = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const config = await getOrCreateStudyConfig(userId);
        res.json({ success: true, data: config });
    } catch (err) {
        console.error("[study] getStudyConfig error:", err);
        res.status(500).json({ message: err.message });
    }
};

export const updateStudyConfig = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const easyMaxSeconds = Number(req.body?.easyMaxSeconds);
        const goodMaxSeconds = Number(req.body?.goodMaxSeconds);
        const hardMaxSeconds = Number(req.body?.hardMaxSeconds);

        if (
            !Number.isFinite(easyMaxSeconds) ||
            !Number.isFinite(goodMaxSeconds) ||
            !Number.isFinite(hardMaxSeconds)
        ) {
            return res.status(400).json({ message: "Các ngưỡng thời gian phải là số hợp lệ." });
        }

        if (easyMaxSeconds < 1 || hardMaxSeconds > 300) {
            return res.status(400).json({ message: "Ngưỡng thời gian phải nằm trong khoảng 1 đến 300 giây." });
        }

        if (!(easyMaxSeconds < goodMaxSeconds && goodMaxSeconds < hardMaxSeconds)) {
            return res.status(400).json({
                message: "Ngưỡng thời gian phải tăng dần: EASY < GOOD < HARD.",
            });
        }

        const updated = await StudyConfig.findOneAndUpdate(
            { userId },
            {
                $set: {
                    easyMaxSeconds,
                    goodMaxSeconds,
                    hardMaxSeconds,
                },
            },
            { upsert: true, new: true }
        ).lean();

        res.json({
            success: true,
            data: {
                easyMaxSeconds: updated.easyMaxSeconds,
                goodMaxSeconds: updated.goodMaxSeconds,
                hardMaxSeconds: updated.hardMaxSeconds,
            },
        });
    } catch (err) {
        console.error("[study] updateStudyConfig error:", err);
        res.status(500).json({ message: err.message });
    }
};

const toUTCDay = (date = new Date()) => {
    const d = new Date(date);
    d.setUTCHours(0, 0, 0, 0);
    return d;
};

/**
 * Ensure every word in a set has a UserCard row.
 * Called lazily when the session starts — only inserts rows that don't exist yet.
 */
const ensureUserCards = async (userId, wordIds) => {
    const existing = await UserCard.find({
        userId,
        wordId: { $in: wordIds },
    }).select("wordId").lean();

    const existingSet = new Set(existing.map((c) => c.wordId.toString()));
    const toInsert = wordIds
        .filter((id) => !existingSet.has(id.toString()))
        .map((wordId) => ({
            userId,
            wordId,
            status: "NEW",
            level: 0,
            easeFactor: 2.5,
            interval: 0,
            repetition: 0,
            lastReviewed: null,
            nextReview: null,
        }));

    if (toInsert.length > 0) {
        await UserCard.insertMany(toInsert, { ordered: false }).catch(() => {
            // ignore duplicate key errors from race conditions
        });
    }
};

// ─── GET /study/global-session ───────────────────────────────────────────────
export const getGlobalStudySession = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        await markOnline(userId);
        // const userId = "69e6ff095cfa9ca0641092ae";
        const now = new Date();
        const limit = req.query.limit ? parseInt(req.query.limit, 10) : SESSION_LIMIT;

        // Lấy danh sách setId bị tắt của user
        const disabledSets = await WordSet.find({ userId, isDisabled: true }).select("_id").lean();
        const disabledSetIds = disabledSets.map(s => s._id);

        // Lấy wordId của các từ thuộc bộ bị tắt để loại bỏ
        const disabledWordIds = disabledSetIds.length > 0
            ? (await Word.find({ setId: { $in: disabledSetIds } }).select("_id").lean()).map(w => w._id)
            : [];

        const excludeWordFilter = disabledWordIds.length > 0
            ? { wordId: { $nin: disabledWordIds } }
            : {};

        // 1. First, fetch DUE cards (SRS reviews)
        const dueCards = await UserCard.find({
            userId,
            status: { $in: ["LEARNING", "REVIEW"] },
            nextReview: { $lte: now },
            ...excludeWordFilter,
        })
            .sort({ nextReview: 1 })
            .limit(limit)
            .lean();

        let sessionCards = [...dueCards];

        // 2. If still have room, fetch NEW cards (activated but not yet learned)
        if (sessionCards.length < limit) {
            const remainingForNew = limit - sessionCards.length;
            const newCards = await UserCard.find({
                userId,
                status: "NEW",
                ...excludeWordFilter,
            })
                .sort({ createdAt: -1 })
                .limit(remainingForNew)
                .lean();

            sessionCards = [...sessionCards, ...newCards];
        }

        // 3. If still have room, check for unactivated words (not yet in UserCard)
        if (sessionCards.length < limit) {
            const remainingForActivation = limit - sessionCards.length;

            const wordsToActivate = await Word.aggregate([
                {
                    $match: {
                        userId: new mongoose.Types.ObjectId(userId),
                        ...(disabledSetIds.length > 0 ? { setId: { $nin: disabledSetIds } } : {})
                    }
                },
                {
                    $lookup: {
                        from: "usercards",
                        let: { wId: "$_id", uId: "$userId" },
                        pipeline: [
                            {
                                $match: {
                                    $expr: {
                                        $and: [
                                            { $eq: ["$wordId", "$$wId"] },
                                            { $eq: ["$userId", "$$uId"] }
                                        ]
                                    }
                                }
                            }
                        ],
                        as: "card"
                    }
                },
                { $match: { card: { $size: 0 } } },
                { $sort: { createdAt: -1 } },
                { $limit: remainingForActivation }
            ]);

            if (wordsToActivate.length > 0) {
                const wordIdsToActivate = wordsToActivate.map(w => w._id);
                await ensureUserCards(userId, wordIdsToActivate);

                const activatedNewCards = await UserCard.find({
                    userId,
                    wordId: { $in: wordIdsToActivate },
                    status: "NEW"
                })
                    .sort({ createdAt: -1 })
                    .lean();

                for (const card of activatedNewCards) {
                    sessionCards.push(card);
                }
            }
        }

        if (sessionCards.length === 0) {
            return res.json({ data: [], mode: "all_done", nextReviewAt: null, total: 0 });
        }

        // Join word data
        const wordIds = sessionCards.map(c => c.wordId);
        const words = await Word.find({ _id: { $in: wordIds } }).lean();
        const wordMap = Object.fromEntries(words.map(w => [w._id.toString(), w]));

        const result = sessionCards.map((card) => {
            const word = wordMap[card.wordId.toString()];
            if (!word) return null; // Filter out orphaned cards
            return {
                ...word,
                cardId: card._id,
                srs: {
                    status: card.status,
                    level: card.level,
                    interval: card.interval,
                    nextReview: card.nextReview,
                },
            };
        }).filter(Boolean);

        // Async cleanup of orphaned cards
        const orphanedCardIds = sessionCards
            .filter(c => !wordMap[c.wordId.toString()])
            .map(c => c._id);
        if (orphanedCardIds.length > 0) {
            UserCard.deleteMany({ _id: { $in: orphanedCardIds } }).catch(e => console.error("[study] Error cleaning up orphaned cards:", e));
        }

        const hasDue = sessionCards.some(c => c.status === "LEARNING" || c.status === "REVIEW");
        const studyConfig = await getOrCreateStudyConfig(userId);

        res.json({
            data: result,
            mode: hasDue ? "srs_review" : "new_words",
            total: result.length,
            isGlobal: true,
            studyConfig,
        });
    } catch (err) {
        console.error("[study] getGlobalStudySession error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/:setId/session ───────────────────────────────────────────────

export const getStudySession = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        await markOnline(userId);
        const { setId } = req.params;
        const excludeIdsStr = req.query.excludeIds || "";

        // Verify set ownership và kiểm tra trạng thái tắt
        const set = await WordSet.findOne({ _id: setId, userId }).lean();
        if (!set) return res.status(404).json({ message: "Word set not found" });
        if (set.isDisabled) {
            return res.status(403).json({ message: "Bộ từ này đang bị tắt. Vui lòng bật lại để học.", code: "SET_DISABLED" });
        }

        // Fetch all word IDs in this set
        const words = await Word.find({ setId, userId }).lean();
        if (words.length === 0) {
            return res.json({ data: [], mode: "empty", total: 0 });
        }

        const wordIds = words.map((w) => w._id);
        const wordMap = Object.fromEntries(words.map((w) => [w._id.toString(), w]));

        // Ensure UserCard rows exist for all words
        await ensureUserCards(userId, wordIds);

        // Parse and build exclusion list
        const excludeIdsList = excludeIdsStr
            ? excludeIdsStr.split(",").filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id))
            : [];

        // Fetch all cards belonging to this wordset and not yet completed in the current run
        const sessionCards = await UserCard.find({
            userId,
            wordId: { $in: wordIds },
            _id: { $nin: excludeIdsList },
        }).lean();

        if (sessionCards.length === 0) {
            return res.json({
                data: [],
                mode: "all_done",
                nextReviewAt: null,
                total: 0,
            });
        }

        // Separate sessionCards into new cards (not yet studied/level 0) and reviewed cards
        const newCards = [];
        const reviewCards = [];

        sessionCards.forEach(card => {
            if (card.status === "NEW" || card.level === 0 || !card.nextReview) {
                newCards.push(card);
            } else {
                reviewCards.push(card);
            }
        });

        // Sort new cards to preserve wordset sequential order
        const wordIdToIndex = new Map(wordIds.map((id, index) => [id.toString(), index]));
        newCards.sort((a, b) => {
            return wordIdToIndex.get(a.wordId.toString()) - wordIdToIndex.get(b.wordId.toString());
        });

        // Sort review cards by nextReview ascending (oldest/overdue first)
        reviewCards.sort((a, b) => {
            const dateA = a.nextReview ? new Date(a.nextReview).getTime() : 0;
            const dateB = b.nextReview ? new Date(b.nextReview).getTime() : 0;
            return dateA - dateB;
        });

        // Combine: new cards first (priority), then review cards
        const sortedSessionCards = [...newCards, ...reviewCards];

        // Limit to standard batch size (e.g. 20 words)
        const limit = req.query.limit ? parseInt(req.query.limit, 10) : SESSION_LIMIT;
        const limitedCards = sortedSessionCards.slice(0, limit);

        // Join word vocabulary data
        const result = limitedCards.map((card) => {
            const word = wordMap[card.wordId.toString()];
            if (!word) return null;
            return {
                ...word,
                _id: word._id, // keep the word _id for display
                cardId: card._id, // UserCard _id — used for submit
                srs: {
                    status: card.status,
                    level: card.level,
                    interval: card.interval,
                    nextReview: card.nextReview,
                },
            };
        }).filter(Boolean);

        const studyConfig = await getOrCreateStudyConfig(userId);

        res.json({
            data: result,
            mode: "new_words",
            total: result.length,
            studyConfig,
        });
    } catch (err) {
        console.error("[study] getStudySession error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── POST /study/batch-submit ────────────────────────────────────────────────
/**
 * Body: { answers: [{ cardId, quality }] }
 * quality: "AGAIN" | "HARD" | "GOOD" | "EASY"
 *
 * Processes all answers in one shot, updates UserCards, logs study activity.
 */
export const batchSubmit = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        await markOnline(userId);
        const { answers } = req.body;

        if (!Array.isArray(answers) || answers.length === 0) {
            return res.status(400).json({ message: "answers array is required" });
        }

        const VALID_QUALITIES = ["AGAIN", "HARD", "GOOD", "EASY"];
        const invalid = answers.find(
            (a) => !a.cardId || !VALID_QUALITIES.includes(a.quality)
        );
        if (invalid) {
            return res.status(400).json({
                message: `Invalid answer entry: ${JSON.stringify(invalid)}`,
            });
        }

        const cardIds = answers.map((a) => a.cardId);

        // Fetch all cards at once and verify ownership
        const cards = await UserCard.find({
            _id: { $in: cardIds },
            userId,
        }).lean();

        if (cards.length !== answers.length) {
            return res.status(400).json({
                message: `Some cards were not found or do not belong to this user`,
            });
        }

        const cardMap = Object.fromEntries(cards.map((c) => [c._id.toString(), c]));

        // Calculate new SRS state for each card
        const bulkOps = answers.map(({ cardId, quality }) => {
            const card = cardMap[cardId];
            const newState = calculateSRS(card, quality);
            return {
                updateOne: {
                    filter: { _id: cardId },
                    update: { $set: newState },
                },
            };
        }).filter(Boolean);

        if (bulkOps.length > 0) {
            await UserCard.bulkWrite(bulkOps);
        }

        // Build result summary per quality
        const summary = { AGAIN: 0, HARD: 0, GOOD: 0, EASY: 0 };
        answers.forEach(({ quality }) => { summary[quality] = (summary[quality] || 0) + 1; });

        // Upsert StudyLog for today
        const today = toUTCDay();
        await StudyLog.findOneAndUpdate(
            { userId, date: today },
            {
                $inc: {
                    wordsReviewed: answers.length,
                    minutesStudied: answers.length * 0.5,
                },
                $setOnInsert: { userId, date: today },
            },
            { upsert: true }
        );

        // --- Recalculate Streak for Ranking ---
        const oneYearAgo = new Date(today);
        oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

        const logs = await StudyLog.find({
            userId,
            date: { $gte: oneYearAgo },
            wordsReviewed: { $gt: 0 },
        }).select("date").sort({ date: -1 }).lean();

        let currentStreak = 0;
        let longestStreak = 0;

        if (logs.length > 0) {
            const daySet = new Set(logs.map(l => l.date.toISOString().split("T")[0]));
            const todayStr = today.toISOString().split("T")[0];
            const yesterdayDate = new Date(today);
            yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
            const yesterdayStr = yesterdayDate.toISOString().split("T")[0];

            const startFromToday = daySet.has(todayStr);
            const startFromYesterday = !startFromToday && daySet.has(yesterdayStr);

            if (startFromToday || startFromYesterday) {
                const checkDate = new Date(startFromToday ? today : yesterdayDate);
                while (true) {
                    const checkStr = checkDate.toISOString().split("T")[0];
                    if (daySet.has(checkStr)) {
                        currentStreak++;
                        checkDate.setUTCDate(checkDate.getUTCDate() - 1);
                    } else break;
                }
            }

            // Longest streak
            const sortedDays = [...daySet].sort();
            let tempStreak = 1;
            longestStreak = 1;
            for (let i = 1; i < sortedDays.length; i++) {
                const diff = (new Date(sortedDays[i]) - new Date(sortedDays[i - 1])) / 86400000;
                if (diff === 1) {
                    tempStreak++;
                    longestStreak = Math.max(longestStreak, tempStreak);
                } else {
                    tempStreak = 1;
                }
            }
        }

        // Update User model
        await User.findByIdAndUpdate(userId, { currentStreak, longestStreak });
        // --- End Recalculate Streak ---

        res.json({
            success: true,
            reviewed: answers.length,
            summary,
        });
    } catch (err) {
        console.error("[study] batchSubmit error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/stats ────────────────────────────────────────────────────────
export const getStudyStats = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const now = new Date();
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        // Lấy các setId đang hoạt động (không bị tắt)
        const activeSets = await WordSet.find({ userId, isDisabled: { $ne: true } }).select("_id").lean();
        const activeSetIds = activeSets.map(s => s._id);

        // Từ thuộc các bộ đang hoạt động
        const activeWordIds = activeSetIds.length > 0
            ? (await Word.find({ setId: { $in: activeSetIds } }).select("_id").lean()).map(w => w._id)
            : [];

        const activeWordFilter = activeWordIds.length > 0
            ? { wordId: { $in: activeWordIds } }
            : { wordId: { $in: [] } };

        const [
            totalWords,
            totalSets,
            totalUserCards,
            dueCards,
            newCards,
            level1Count,
            level2Count,
            level3Count,
            level4Count,
            masteredCards,
            reviewedToday
        ] = await Promise.all([
            Word.countDocuments({ userId, setId: { $in: activeSetIds } }),
            WordSet.countDocuments({ userId, isDisabled: { $ne: true } }),
            UserCard.countDocuments({ userId, ...activeWordFilter }),
            UserCard.countDocuments({
                userId,
                ...activeWordFilter,
                status: { $in: ["LEARNING", "REVIEW"] },
                nextReview: { $lte: now },
            }),
            UserCard.countDocuments({ userId, ...activeWordFilter, status: "NEW" }),
            UserCard.countDocuments({ userId, ...activeWordFilter, level: 1 }),
            UserCard.countDocuments({ userId, ...activeWordFilter, level: 2 }),
            UserCard.countDocuments({ userId, ...activeWordFilter, level: 3 }),
            UserCard.countDocuments({ userId, ...activeWordFilter, level: 4 }),
            UserCard.countDocuments({ userId, ...activeWordFilter, level: 5 }),
            UserCard.countDocuments({
                userId,
                ...activeWordFilter,
                lastReviewed: { $gte: todayStart },
            }),
        ]);

        // Words that haven't been "activated" (don't have a UserCard yet) are also NEW
        const unactivatedCount = Math.max(0, totalWords - totalUserCards);
        const newTotal = newCards + unactivatedCount;
        const totalAvailable = newTotal + dueCards;

        res.json({
            data: {
                totalWords,
                totalSets,
                dueCards: totalAvailable,
                newTotal,
                dueOnly: dueCards,
                level1Count,
                level2Count,
                level3Count,
                level4Count,
                masteredCards,
                reviewedToday,
            },
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/:setId/stats ─────────────────────────────────────────────────
/**
 * Returns SRS level breakdown for a specific word set.
 */
export const getSetStats = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const { setId } = req.params;

        const words = await Word.find({ setId, userId }).select("_id").lean();
        const wordIds = words.map(w => w._id);

        if (wordIds.length === 0) {
            return res.json({
                data: { total: 0, newCount: 0, level0: 0, level1: 0, level2: 0, level3: 0, level4: 0, level5: 0 }
            });
        }

        const [total, cards] = await Promise.all([
            Promise.resolve(wordIds.length),
            UserCard.find({ userId, wordId: { $in: wordIds } }).select("level status").lean(),
        ]);

        const counts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        let newCount = 0;
        for (const c of cards) {
            if (c.status === "NEW") newCount++;
            counts[c.level] = (counts[c.level] || 0) + 1;
        }
        // Words without a UserCard are also NEW
        const unactivated = total - cards.length;
        newCount += unactivated;

        res.json({
            data: {
                total,
                newCount,
                level0: counts[0],
                level1: counts[1],
                level2: counts[2],
                level3: counts[3],
                level4: counts[4],
                level5: counts[5],
            }
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/heatmap ──────────────────────────────────────────────────────
export const getStreakHeatmap = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const today = toUTCDay();
        const oneYearAgo = new Date(today);
        oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

        const logs = await StudyLog.find({
            userId,
            date: { $gte: oneYearAgo, $lte: today },
        })
            .select("date wordsReviewed minutesStudied -_id")
            .sort({ date: 1 })
            .lean();

        const data = logs.map((log) => ({
            date: log.date.toISOString().split("T")[0],
            wordsReviewed: log.wordsReviewed,
            minutesStudied: Math.round(log.minutesStudied),
        }));

        res.json({ data });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/streak ───────────────────────────────────────────────────────
export const getStreakInfo = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const today = toUTCDay();
        const oneYearAgo = new Date(today);
        oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

        const logs = await StudyLog.find({
            userId,
            date: { $gte: oneYearAgo },
            wordsReviewed: { $gt: 0 },
        })
            .select("date -_id")
            .sort({ date: -1 })
            .lean();

        if (logs.length === 0) {
            await User.findByIdAndUpdate(userId, { currentStreak: 0, longestStreak: 0 });
            return res.json({ data: { currentStreak: 0, longestStreak: 0, totalStudyDays: 0 } });
        }

        const daySet = new Set(logs.map((l) => l.date.toISOString().split("T")[0]));
        const todayStr = today.toISOString().split("T")[0];
        const yesterdayDate = new Date(today);
        yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
        const yesterdayStr = yesterdayDate.toISOString().split("T")[0];

        let currentStreak = 0;
        const startFromToday = daySet.has(todayStr);
        const startFromYesterday = !startFromToday && daySet.has(yesterdayStr);

        if (startFromToday || startFromYesterday) {
            const checkDate = new Date(startFromToday ? today : yesterdayDate);
            while (true) {
                const checkStr = checkDate.toISOString().split("T")[0];
                if (daySet.has(checkStr)) {
                    currentStreak++;
                    checkDate.setUTCDate(checkDate.getUTCDate() - 1);
                } else break;
            }
        }

        const sortedDays = [...daySet].sort();
        let longestStreak = 1, tempStreak = 1;
        for (let i = 1; i < sortedDays.length; i++) {
            const diff = (new Date(sortedDays[i]) - new Date(sortedDays[i - 1])) / 86400000;
            if (diff === 1) {
                tempStreak++;
                longestStreak = Math.max(longestStreak, tempStreak);
            } else {
                tempStreak = 1;
            }
        }

        await User.findByIdAndUpdate(userId, { currentStreak, longestStreak });

        res.json({ data: { currentStreak, longestStreak, totalStudyDays: daySet.size } });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/schedule ─────────────────────────────────────────────────────
/**
 * Returns a full SRS schedule overview across ALL user cards:
 *   - availableNow: cards with nextReview <= now OR status NEW
 *   - nextReviewAt: earliest upcoming nextReview date
 *   - minutesUntilNext: minutes until next card
 *   - timeline: upcoming buckets [{ label, count, nextReviewAt }]
 */
export const getStudySchedule = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const now = new Date();

        // Lấy các setId đang hoạt động (không bị tắt)
        const activeSets = await WordSet.find({ userId, isDisabled: { $ne: true } }).select("_id").lean();
        const activeSetIds = activeSets.map(s => s._id);
        const activeWordIds = activeSetIds.length > 0
            ? (await Word.find({ setId: { $in: activeSetIds } }).select("_id").lean()).map(w => w._id)
            : [];
        const activeWordFilter = activeWordIds.length > 0
            ? { wordId: { $in: activeWordIds } }
            : { wordId: { $in: [] } };

        // 1. Cards available right now (ONLY SRS DUE CARDS, chỉ từ bộ hoạt động)
        const [availableNow, totalWords, totalUserCards] = await Promise.all([
            UserCard.countDocuments({
                userId,
                ...activeWordFilter,
                status: { $in: ["LEARNING", "REVIEW"] },
                nextReview: { $lte: now },
            }),
            Word.countDocuments({ userId, setId: { $in: activeSetIds } }),
            UserCard.countDocuments({ userId, ...activeWordFilter }),
        ]);

        const unactivatedCount = Math.max(0, totalWords - totalUserCards);

        // 2. Upcoming cards (nextReview > now, sorted ascending), chỉ từ bộ hoạt động
        const upcoming = await UserCard.find({
            userId,
            ...activeWordFilter,
            status: { $in: ["LEARNING", "REVIEW"] },
            nextReview: { $gt: now },
        })
            .sort({ nextReview: 1 })
            .select("nextReview")
            .lean();

        const nextReviewAt = upcoming.length > 0 ? upcoming[0].nextReview : null;
        const minutesUntilNext = nextReviewAt
            ? Math.max(1, Math.round((nextReviewAt - now) / 60000))
            : null;

        // 3. Build timeline buckets
        const buckets = new Map();

        for (const card of upcoming) {
            const diffMs = card.nextReview - now;
            const diffMin = diffMs / 60000;
            const diffDays = diffMs / 86400000;

            let label;
            if (diffMin < 60) {
                const mins = Math.ceil(diffMin);
                label = `${mins} phút nữa`;
            } else if (diffMin < 1440) {
                const hrs = Math.ceil(diffMin / 60);
                label = `${hrs} giờ nữa`;
            } else {
                const days = Math.round(diffDays);
                label = `${days} ngày nữa`;
            }

            if (!buckets.has(label)) {
                buckets.set(label, { label, count: 0, nextReviewAt: card.nextReview });
            }
            buckets.get(label).count++;
        }

        const timeline = [...buckets.values()].slice(0, 6);

        // 4. Suggest a set that has due or new cards (chỉ bộ đang hoạt động)
        let suggestedSetId = null;

        const firstDueCard = await UserCard.findOne({
            userId,
            ...activeWordFilter,
            status: { $in: ["LEARNING", "REVIEW"] },
            nextReview: { $lte: now },
        }).select("wordId").lean();

        if (firstDueCard) {
            const word = await Word.findById(firstDueCard.wordId).select("setId").lean();
            if (word) suggestedSetId = word.setId;
        }

        if (!suggestedSetId) {
            const firstNewCard = await UserCard.findOne({
                userId,
                ...activeWordFilter,
                status: "NEW",
            }).select("wordId").lean();
            if (firstNewCard) {
                const word = await Word.findById(firstNewCard.wordId).select("setId").lean();
                if (word) suggestedSetId = word.setId;
            }
        }

        if (!suggestedSetId && unactivatedCount > 0) {
            for (const s of activeSets) {
                if ((s.wordCount || 0) > 0) {
                    const firstWord = await Word.findOne({ setId: s._id }).select("_id").lean();
                    if (firstWord) {
                        const cardExists = await UserCard.exists({ userId, wordId: firstWord._id });
                        if (!cardExists) {
                            suggestedSetId = s._id;
                            break;
                        }
                    }
                }
            }
        }

        res.json({
            data: {
                availableNow,
                nextReviewAt,
                minutesUntilNext,
                timeline,
                suggestedSetId,
            },
        });
    } catch (err) {
        console.error("[study] getStudySchedule error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/ranking ──────────────────────────────────────────────────────
export const getRanking = async (req, res) => {
    try {
        const topUsersRaw = await User.find({})
            .sort({ currentStreak: -1 })
            .limit(10)
            .select("name picture currentStreak")
            .lean();

        const topUsers = topUsersRaw.map(u => ({ ...u, currentStreak: u.currentStreak || 0 }));

        // Get current user's rank
        const userId = await getUserMongoId(req.user.id);
        let currentUserRaw = await User.findById(userId).select("name picture currentStreak").lean();

        let currentUserRank = null;
        let currentUser = null;

        if (currentUserRaw) {
            currentUser = { ...currentUserRaw, currentStreak: currentUserRaw.currentStreak || 0 };

            // Check if user is in top 10
            const index = topUsers.findIndex(u => u._id.toString() === userId.toString());
            if (index !== -1) {
                currentUserRank = index + 1;
            } else {
                // If not in top 10, count how many users have a higher streak
                const higherStreakCount = await User.countDocuments({ currentStreak: { $gt: currentUser.currentStreak } });
                currentUserRank = higherStreakCount + 1;
            }
        }

        res.json({
            data: {
                topUsers,
                currentUser: currentUser ? {
                    ...currentUser,
                    rank: currentUserRank
                } : null
            }
        });
    } catch (err) {
        console.error("[study] getRanking error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/cards ────────────────────────────────────────────────────────
export const getCardsByLevel = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const { level, page = 1, limit = 10, search = "" } = req.query;

        const levelNum = parseInt(level, 10);
        if (isNaN(levelNum) || levelNum < 1 || levelNum > 5) {
            return res.status(400).json({ message: "Invalid level parameter" });
        }

        const pageNum = parseInt(page, 10) || 1;
        const limitNum = parseInt(limit, 10) || 10;
        const skipNum = (pageNum - 1) * limitNum;

        // 1. Get active sets of the user
        const activeSets = await WordSet.find({ userId, isDisabled: { $ne: true } }).select("_id").lean();
        const activeSetIds = activeSets.map(s => s._id);

        if (activeSetIds.length === 0) {
            return res.json({ data: [], total: 0, page: pageNum, limit: limitNum });
        }

        // 2. Aggregation pipeline
        const matchStage = {
            userId: userId,
            level: levelNum,
        };

        const pipeline = [
            { $match: matchStage },
            // Join with words
            {
                $lookup: {
                    from: "words",
                    localField: "wordId",
                    foreignField: "_id",
                    as: "wordInfo",
                }
            },
            { $unwind: "$wordInfo" },
            // Only keep words belonging to active wordsets
            {
                $match: {
                    "wordInfo.setId": { $in: activeSetIds }
                }
            }
        ];

        // Apply search filter on the word info
        if (search && search.trim()) {
            const cleanSearch = search.trim();
            pipeline.push({
                $match: {
                    $or: [
                        { "wordInfo.english": { $regex: cleanSearch, $options: "i" } },
                        { "wordInfo.vietnamese": { $regex: cleanSearch, $options: "i" } }
                    ]
                }
            });
        }

        // Count total matched records for pagination
        const countPipeline = [...pipeline, { $count: "total" }];
        const countResult = await UserCard.aggregate(countPipeline);
        const total = countResult[0]?.total || 0;

        // Apply pagination and projection
        pipeline.push(
            { $sort: { lastReviewed: -1, _id: -1 } },
            { $skip: skipNum },
            { $limit: limitNum },
            {
                $project: {
                    _id: "$wordInfo._id",
                    cardId: "$_id",
                    english: "$wordInfo.english",
                    vietnamese: "$wordInfo.vietnamese",
                    pronunciation: "$wordInfo.pronunciation",
                    partOfSpeech: "$wordInfo.partOfSpeech",
                    example: "$wordInfo.example",
                    exampleTranslation: "$wordInfo.exampleTranslation",
                    srs: {
                        status: "$status",
                        level: "$level",
                        interval: "$interval",
                        nextReview: "$nextReview"
                    }
                }
            }
        );

        const data = await UserCard.aggregate(pipeline);

        res.json({
            data,
            total,
            page: pageNum,
            limit: limitNum
        });

    } catch (err) {
        console.error("[study] getCardsByLevel error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── POST /study/check-sentences ─────────────────────────────────────────────
export const checkSentences = async (req, res) => {
    try {
        const { baseWord, vietnamese, partOfSpeech, items } = req.body || {};

        if (!baseWord || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ message: "Thiếu từ vựng hoặc danh sách câu cần kiểm tra." });
        }

        const userId = await getUserMongoId(req.user.id);
        const studyConfig = await StudyConfig.findOne({ userId }).select("aiModelPriorities").lean();

        const result = await evaluateWordSentences({
            baseWord: String(baseWord).trim(),
            vietnamese: String(vietnamese || "").trim(),
            partOfSpeech: String(partOfSpeech || "").trim(),
            items,
            modelPriorities: studyConfig?.aiModelPriorities || [],
        });

        res.json({ success: true, data: result });
    } catch (err) {
        console.error("[study] checkSentences error:", err);
        const status = err.message?.includes("Vui lòng nhập") ? 400 : 500;
        res.status(status).json({ message: err.message || "Không thể kiểm tra câu lúc này." });
    }
};

// ─── GET /study/ai-config & PUT /study/ai-config ─────────────────────────────
export const getAiConfig = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const studyConfig = await StudyConfig.findOne({ userId }).select("aiModelPriorities").lean();
        const savedPriorities = studyConfig?.aiModelPriorities || [];
        const report = await getAiUsageReport(savedPriorities);
        res.json({
            success: true,
            data: {
                ...report,
                hasCustomPriorities: savedPriorities.length > 0,
            },
        });
    } catch (err) {
        console.error("[study] getAiConfig error:", err);
        res.status(500).json({ message: err.message });
    }
};

export const updateAiConfig = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const rawPriorities = req.body?.priorities;

        if (!Array.isArray(rawPriorities)) {
            return res.status(400).json({ message: "Danh sách thứ tự ưu tiên không hợp lệ." });
        }

        const normalized = [];
        const seenModels = new Set();
        const seenPriorities = new Set();

        for (const item of rawPriorities) {
            const modelId = String(item?.modelId || "").trim();
            const priority = Number(item?.priority);
            const enabled = item?.enabled !== false;

            if (!modelId || seenModels.has(modelId)) {
                return res.status(400).json({ message: "Danh sách model chứa mục trống hoặc trùng lặp." });
            }
            if (!Number.isInteger(priority) || priority < 1 || priority > 99) {
                return res.status(400).json({ message: "Thứ tự ưu tiên phải là số nguyên từ 1 đến 99." });
            }
            if (seenPriorities.has(priority)) {
                return res.status(400).json({ message: `Số thứ tự ưu tiên ${priority} bị trùng. Mỗi model cần một số thứ tự riêng.` });
            }

            seenModels.add(modelId);
            seenPriorities.add(priority);
            normalized.push({ modelId, priority, enabled });
        }

        if (normalized.length > 0 && !normalized.some((m) => m.enabled)) {
            return res.status(400).json({ message: "Phải bật ít nhất 1 model AI." });
        }

        normalized.sort((a, b) => a.priority - b.priority);

        const updated = await StudyConfig.findOneAndUpdate(
            { userId },
            {
                $setOnInsert: { userId, ...DEFAULT_STUDY_TIME_CONFIG },
                $set: { aiModelPriorities: normalized },
            },
            { upsert: true, new: true }
        ).lean();

        const report = await getAiUsageReport(updated?.aiModelPriorities || []);
        res.json({
            success: true,
            data: {
                ...report,
                hasCustomPriorities: (updated?.aiModelPriorities || []).length > 0,
            },
        });
    } catch (err) {
        console.error("[study] updateAiConfig error:", err);
        res.status(500).json({ message: err.message });
    }
};

// ─── GET /study/ai-usage ─────────────────────────────────────────────────────
export const getAiUsageStatus = async (req, res) => {
    try {
        const userId = await getUserMongoId(req.user.id);
        const studyConfig = await StudyConfig.findOne({ userId }).select("aiModelPriorities").lean();
        const report = await getAiUsageReport(studyConfig?.aiModelPriorities || []);
        res.json({ success: true, data: report });
    } catch (err) {
        console.error("[study] getAiUsageStatus error:", err);
        res.status(500).json({ message: err.message });
    }
};

