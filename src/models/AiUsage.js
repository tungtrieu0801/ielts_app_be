import mongoose from "mongoose";

const aiUsageSchema = new mongoose.Schema(
    {
        dateKey: {
            type: String,
            required: true,
            index: true, // YYYY-MM-DD in configured quota timezone
        },
        keyId: {
            type: String,
            required: true, // Non-secret identifier (e.g. gemini_1_a1b2c3d4)
        },
        provider: {
            type: String,
            required: true, // e.g. "gemini", "openai-compatible"
        },
        tier: {
            type: Number,
            required: true,
        },
        modelId: {
            type: String,
            required: true,
        },
        displayName: {
            type: String,
            default: "",
        },
        rpmLimit: {
            type: Number,
            default: 5,
        },
        rpdLimit: {
            type: Number,
            default: 20,
        },
        requestsCount: {
            type: Number,
            default: 0,
        },
        successCount: {
            type: Number,
            default: 0,
        },
        errorCount: {
            type: Number,
            default: 0,
        },
        rateLimitHits: {
            type: Number,
            default: 0,
        },
        totalTokens: {
            type: Number,
            default: 0,
        },
        recentTimestamps: {
            type: [Date],
            default: [],
        },
        cooldownUntil: {
            type: Date,
            default: null,
        },
        lastUsedAt: {
            type: Date,
            default: null,
        },
        lastError: {
            type: String,
            default: "",
        },
    },
    { timestamps: true }
);

aiUsageSchema.index({ dateKey: 1, keyId: 1, provider: 1, modelId: 1 }, { unique: true });
aiUsageSchema.index({ dateKey: 1, tier: 1 });

const AiUsage = mongoose.model("AiUsage", aiUsageSchema);

export default AiUsage;
