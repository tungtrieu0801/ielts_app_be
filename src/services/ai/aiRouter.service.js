import AiUsage from "../../models/AiUsage.js";
import { getConfiguredModelRoutes } from "./aiConfig.js";
import { getProvider } from "./providers/index.js";

const DEFAULT_COOLDOWN_MS = 65 * 1000; // Wait slightly over 1 minute for RPM/TPM resets
const AUTH_ERROR_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_TIER_TIMEOUT_MS = Math.min(
    8000,
    Math.max(5000, Number(process.env.AI_TIER_TIMEOUT_MS) || 7000)
);

const applyModelPriorities = (routes, modelPriorities = []) => {
    if (!Array.isArray(modelPriorities) || modelPriorities.length === 0) {
        return routes.map((r) => ({ ...r, effectivePriority: r.tier, enabled: true }));
    }

    const prefMap = new Map(
        modelPriorities
            .filter((p) => p?.modelId)
            .map((p) => [
                String(p.modelId).trim(),
                {
                    priority: Number(p.priority),
                    enabled: p.enabled !== false,
                },
            ])
    );

    const enriched = routes.map((r) => {
        const pref = prefMap.get(r.modelId);
        return {
            ...r,
            effectivePriority: Number.isFinite(pref?.priority) && pref.priority >= 1 ? pref.priority : 1000 + r.tier,
            enabled: pref ? pref.enabled : true,
        };
    });

    enriched.sort((a, b) => a.effectivePriority - b.effectivePriority || a.tier - b.tier);
    return enriched;
};

export const getQuotaDateKey = (date = new Date()) => {
    const timeZone = process.env.AI_QUOTA_TIMEZONE || "America/Los_Angeles";
    try {
        return new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).format(date);
    } catch {
        return date.toISOString().slice(0, 10);
    }
};

const parseJsonRobust = (rawText) => {
    const trimmed = String(rawText || "").trim();
    if (!trimmed) throw new Error("Empty AI JSON payload");

    try {
        return JSON.parse(trimmed);
    } catch {
        // Strip markdown code fences if a model wrapped JSON in ```json ... ```
        const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
        if (fenced?.[1]) {
            return JSON.parse(fenced[1].trim());
        }
        // Fallback: extract outermost JSON object or array
        const firstBrace = trimmed.indexOf("{");
        const lastBrace = trimmed.lastIndexOf("}");
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
        }
        throw new Error("Unable to parse JSON from AI response");
    }
};

/**
 * Atomically check RPD, RPM sliding window, and cooldown in MongoDB and reserve 1 slot.
 */
const reserveModelSlot = async (route, dateKey) => {
    const now = new Date();
    const oneMinuteAgo = new Date(now.getTime() - 60 * 1000);
    const filter = {
        dateKey,
        keyId: route.keyId,
        provider: route.provider,
        modelId: route.modelId,
    };

    await AiUsage.updateOne(
        filter,
        {
            $setOnInsert: {
                ...filter,
                tier: route.tier,
                displayName: route.displayName,
                rpmLimit: route.rpmLimit,
                rpdLimit: route.rpdLimit,
                requestsCount: 0,
                successCount: 0,
                errorCount: 0,
                rateLimitHits: 0,
                totalTokens: 0,
                recentTimestamps: [],
                cooldownUntil: null,
            },
        },
        { upsert: true }
    );

    // Prune timestamps outside the 60-second RPM window
    await AiUsage.updateOne(filter, {
        $pull: { recentTimestamps: { $lte: oneMinuteAgo } },
    });

    // Positional $exists check guarantees < rpmLimit entries remain in the 60s window
    const rpmIndexCheck = `recentTimestamps.${Math.max(0, route.rpmLimit - 1)}`;

    return AiUsage.findOneAndUpdate(
        {
            ...filter,
            requestsCount: { $lt: route.rpdLimit },
            [rpmIndexCheck]: { $exists: false },
            $or: [{ cooldownUntil: null }, { cooldownUntil: { $lte: now } }],
        },
        {
            $inc: { requestsCount: 1 },
            $push: { recentTimestamps: now },
            $set: {
                lastUsedAt: now,
                tier: route.tier,
                displayName: route.displayName,
                rpmLimit: route.rpmLimit,
                rpdLimit: route.rpdLimit,
            },
        },
        { new: true }
    ).lean();
};

const recordSuccess = async (usageId, totalTokens = 0) => {
    await AiUsage.updateOne(
        { _id: usageId },
        {
            $inc: {
                successCount: 1,
                totalTokens: Number(totalTokens) || 0,
            },
            $set: {
                cooldownUntil: null,
                lastError: "",
            },
        }
    );
};

const recordFailure = async (usageId, route, err) => {
    const update = {
        $inc: {
            errorCount: 1,
            ...(err?.isRateLimit ? { rateLimitHits: 1 } : {}),
        },
        $set: {
            lastError: String(err?.message || "Unknown AI error").slice(0, 500),
        },
    };

    if (err?.isDailyQuotaExhausted) {
        // Mark daily RPD exhausted in DB so subsequent requests skip this tier for the rest of the day
        update.$max = { requestsCount: route.rpdLimit };
    } else if (err?.isRateLimit) {
        update.$set.cooldownUntil = new Date(Date.now() + DEFAULT_COOLDOWN_MS);
    } else if (err?.isAuthError || err?.isModelUnsupported) {
        update.$set.cooldownUntil = new Date(Date.now() + AUTH_ERROR_COOLDOWN_MS);
    }

    await AiUsage.updateOne({ _id: usageId }, update);
};

/**
 * Execute a structured JSON generation task across configured AI providers/tiers,
 * respecting DB-tracked RPD & RPM limits and falling back automatically on errors/limits.
 */
export const generateJsonWithFallback = async ({
    systemPrompt,
    userPrompt,
    temperature = 0.2,
    timeoutMs = DEFAULT_TIER_TIMEOUT_MS,
    modelPriorities = [],
}) => {
    const baseRoutes = getConfiguredModelRoutes();
    if (baseRoutes.length === 0) {
        throw new Error("Chưa cấu hình API key AI (GEMINI_API_KEY hoặc AI_PROVIDERS_JSON).");
    }

    const orderedRoutes = applyModelPriorities(baseRoutes, modelPriorities).filter((r) => r.enabled);
    if (orderedRoutes.length === 0) {
        throw new Error("Bạn đã tắt tất cả model AI trong phần Cài đặt. Vui lòng bật ít nhất 1 model.");
    }

    const dateKey = getQuotaDateKey();
    const attemptErrors = [];

    for (const route of orderedRoutes) {
        const reserved = await reserveModelSlot(route, dateKey);
        if (!reserved) {
            attemptErrors.push(`Ưu tiên #${route.effectivePriority} (${route.displayName}): skipped (quota/RPM/cooldown)`);
            continue;
        }

        try {
            const adapter = getProvider(route.provider);
            const result = await adapter.generate({
                apiKey: route.apiKey,
                baseUrl: route.baseUrl,
                extraHeaders: route.extraHeaders,
                modelId: route.modelId,
                systemPrompt,
                userPrompt,
                responseFormat: "json",
                temperature,
                timeoutMs,
                thinkingConfig: route.thinkingConfig,
            });

            const parsed = parseJsonRobust(result.text);
            await recordSuccess(reserved._id, result.usage?.totalTokens);

            return {
                data: parsed,
                meta: {
                    provider: route.provider,
                    keyId: route.keyId,
                    tier: route.effectivePriority,
                    defaultTier: route.tier,
                    modelId: route.modelId,
                    displayName: route.displayName,
                    dateKey,
                    requestsUsedToday: reserved.requestsCount,
                    rpdLimit: route.rpdLimit,
                    usage: result.usage,
                },
            };
        } catch (err) {
            await recordFailure(reserved._id, route, err);
            attemptErrors.push(`Ưu tiên #${route.effectivePriority} (${route.displayName}): ${err.message}`);
            console.warn(`[AI Router] Fallback from #${route.effectivePriority} (${route.modelId}): ${err.message}`);
        }
    }

    throw new Error(
        `Tất cả các model AI hiện đang hết lượt, timeout hoặc gặp sự cố. Chi tiết: ${attemptErrors.join(" | ")}`
    );
};

/**
 * Return today's usage snapshot across all configured model routes, merged with user priorities.
 */
export const getAiUsageReport = async (modelPriorities = []) => {
    const dateKey = getQuotaDateKey();
    const routes = applyModelPriorities(getConfiguredModelRoutes(), modelPriorities);
    const docs = await AiUsage.find({ dateKey }).lean();

    const docMap = new Map(
        docs.map((d) => [`${d.keyId}::${d.provider}::${d.modelId}`, d])
    );

    const nowMs = Date.now();
    const tiers = routes.map((r, index) => {
        const doc = docMap.get(`${r.keyId}::${r.provider}::${r.modelId}`);
        const recentCount = (doc?.recentTimestamps || []).filter(
            (t) => new Date(t).getTime() > nowMs - 60 * 1000
        ).length;
        const requestsCount = doc?.requestsCount ?? 0;

        return {
            tier: r.tier,
            priority: r.effectivePriority < 1000 ? r.effectivePriority : index + 1,
            enabled: r.enabled,
            provider: r.provider,
            keyId: r.keyId,
            modelId: r.modelId,
            displayName: r.displayName,
            role: r.role,
            rpmLimit: r.rpmLimit,
            rpdLimit: r.rpdLimit,
            requestsCount,
            remainingToday: Math.max(0, r.rpdLimit - requestsCount),
            recentMinuteRequests: recentCount,
            successCount: doc?.successCount ?? 0,
            errorCount: doc?.errorCount ?? 0,
            rateLimitHits: doc?.rateLimitHits ?? 0,
            totalTokens: doc?.totalTokens ?? 0,
            cooldownUntil: doc?.cooldownUntil ?? null,
            lastUsedAt: doc?.lastUsedAt ?? null,
            lastError: doc?.lastError ?? "",
        };
    });

    return { dateKey, timeoutMs: DEFAULT_TIER_TIMEOUT_MS, tiers };
};
