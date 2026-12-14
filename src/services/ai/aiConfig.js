import crypto from "crypto";

/**
 * 6-tier Gemini / Gemma fallback ladder optimized for Google AI Studio rate limits.
 * Verified model IDs against /v1beta/models.
 */
export const DEFAULT_GEMINI_TIERS = [
    {
        tier: 1,
        modelId: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        rpmLimit: 5,
        rpdLimit: 20,
        role: "Xịn nhất (đời 4): 20 lượt đầu mỗi ngày",
        thinkingConfig: { thinkingLevel: "low" },
    },
    {
        tier: 2,
        modelId: "gemini-3.8-flash",
        displayName: "Gemini 3.8 Flash",
        rpmLimit: 5,
        rpdLimit: 20,
        role: "Rất thông minh: 20 lượt tiếp theo",
        thinkingConfig: { thinkingLevel: "low" },
    },
    {
        tier: 3,
        modelId: "gemini-3.5-flash-lite",
        displayName: "Gemini 3.5 Flash Lite",
        rpmLimit: 15,
        rpdLimit: 500,
        role: "Chủ lực 1: 500 lượt tiếp theo, tốc độ nhanh & JSON ổn định",
        thinkingConfig: { thinkingLevel: "minimal" },
    },
    {
        tier: 4,
        modelId: "gemini-3.1-flash-lite",
        displayName: "Gemini 3.1 Flash Lite",
        rpmLimit: 15,
        rpdLimit: 500,
        role: "Chủ lực 2: 500 lượt tiếp theo",
        thinkingConfig: { thinkingBudget: 0 },
    },
    {
        tier: 5,
        modelId: "gemma-4-31b-it",
        displayName: "Gemma 4 31B",
        rpmLimit: 30,
        rpdLimit: 14400,
        role: "Gánh team chính: tối đa 14.400 lượt/ngày",
        thinkingConfig: { thinkingLevel: "minimal" },
    },
    {
        tier: 6,
        modelId: "gemma-4-26b-a4b-it",
        displayName: "Gemma 4 26B",
        rpmLimit: 30,
        rpdLimit: 14400,
        role: "Dự phòng cuối khi Cấp 5 nghẽn TPM",
        thinkingConfig: { thinkingLevel: "minimal" },
    },
];

const hashKeyId = (prefix, apiKey) => {
    const digest = crypto.createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 8);
    return `${prefix}_${digest}`;
};

const normalizeTier = (rawTier, idx, providerConfig) => ({
    provider: providerConfig.provider,
    keyId: providerConfig.keyId,
    apiKey: providerConfig.apiKey,
    baseUrl: providerConfig.baseUrl || undefined,
    extraHeaders: providerConfig.extraHeaders || undefined,
    tier: Number(rawTier.tier) || idx + 1,
    modelId: String(rawTier.modelId).trim(),
    displayName: String(rawTier.displayName || rawTier.modelId).trim(),
    rpmLimit: Math.max(1, Number(rawTier.rpmLimit) || 15),
    rpdLimit: Math.max(1, Number(rawTier.rpdLimit) || 500),
    role: rawTier.role || "",
    thinkingConfig: rawTier.thinkingConfig || undefined,
});

/**
 * Build prioritized AI model routes from environment configuration.
 *
 * Supports:
 * 1) `AI_PROVIDERS_JSON`: JSON array of custom providers/keys/models (OpenAI, OpenRouter, Groq, DeepSeek, Gemini, ...)
 *    Example:
 *    [{"provider":"openai-compatible","keyId":"groq_1","apiKey":"gsk_...","baseUrl":"https://api.groq.com/openai/v1","tiers":[{"tier":1,"modelId":"llama-3.3-70b-versatile","rpmLimit":30,"rpdLimit":1000}]}]
 * 2) `GEMINI_API_KEYS`: comma-separated Gemini keys (each receives the 6-tier ladder)
 * 3) `GEMINI_API_KEY`: single Gemini key (uses the 6-tier ladder)
 */
export const getConfiguredModelRoutes = () => {
    const routes = [];

    // Optional external / multi-provider configuration
    const customJson = process.env.AI_PROVIDERS_JSON;
    if (customJson && customJson.trim()) {
        try {
            const parsed = JSON.parse(customJson);
            if (Array.isArray(parsed)) {
                parsed.forEach((pCfg, pIdx) => {
                    if (!pCfg?.apiKey || !pCfg?.provider) return;
                    const providerName = String(pCfg.provider).toLowerCase();
                    const keyId = pCfg.keyId || hashKeyId(`${providerName}_${pIdx + 1}`, pCfg.apiKey);
                    const tiers = Array.isArray(pCfg.tiers) && pCfg.tiers.length > 0
                        ? pCfg.tiers
                        : providerName === "gemini"
                            ? DEFAULT_GEMINI_TIERS
                            : [];
                    tiers.forEach((t, tIdx) => {
                        if (!t?.modelId) return;
                        routes.push(
                            normalizeTier(t, tIdx, {
                                provider: providerName,
                                keyId,
                                apiKey: pCfg.apiKey,
                                baseUrl: pCfg.baseUrl,
                                extraHeaders: pCfg.extraHeaders,
                            })
                        );
                    });
                });
            }
        } catch (err) {
            console.error("[AI Config] Failed to parse AI_PROVIDERS_JSON:", err.message);
        }
    }

    // Gemini key(s) from GEMINI_API_KEYS or GEMINI_API_KEY
    const rawKeys = [
        ...(process.env.GEMINI_API_KEYS ? process.env.GEMINI_API_KEYS.split(",") : []),
        ...(process.env.GEMINI_API_KEY ? [process.env.GEMINI_API_KEY] : []),
    ]
        .map((k) => k.trim())
        .filter(Boolean);

    const uniqueKeys = Array.from(new Set(rawKeys));
    uniqueKeys.forEach((apiKey, idx) => {
        const keyId = hashKeyId(`gemini_${idx + 1}`, apiKey);
        DEFAULT_GEMINI_TIERS.forEach((t, tIdx) => {
            routes.push(
                normalizeTier(t, tIdx, {
                    provider: "gemini",
                    keyId,
                    apiKey,
                })
            );
        });
    });

    // Sort by tier ascending (all Tier 1 routes across keys run before Tier 2, etc.)
    routes.sort((a, b) => a.tier - b.tier);
    return routes;
};
