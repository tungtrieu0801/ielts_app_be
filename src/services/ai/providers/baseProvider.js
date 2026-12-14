/**
 * Normalized error thrown by any AI provider adapter so the router can make
 * uniform fallback and cooldown decisions across Gemini, OpenAI, Groq, etc.
 */
export class AiProviderError extends Error {
    constructor(
        message,
        {
            statusCode = 500,
            isRateLimit = false,
            isDailyQuotaExhausted = false,
            isAuthError = false,
            isModelUnsupported = false,
            raw = null,
        } = {}
    ) {
        super(message);
        this.name = "AiProviderError";
        this.statusCode = statusCode;
        this.isRateLimit = isRateLimit;
        this.isDailyQuotaExhausted = isDailyQuotaExhausted;
        this.isAuthError = isAuthError;
        this.isModelUnsupported = isModelUnsupported;
        this.raw = raw;
    }
}

const providerRegistry = new Map();

/**
 * Register a provider adapter implementing:
 *   generate({ apiKey, baseUrl, modelId, systemPrompt, userPrompt, responseFormat, temperature, timeoutMs })
 */
export const registerProvider = (name, adapter) => {
    if (!name || typeof adapter?.generate !== "function") {
        throw new Error(`Invalid AI provider adapter for "${name}"`);
    }
    providerRegistry.set(String(name).toLowerCase(), adapter);
};

export const getProvider = (name) => {
    const adapter = providerRegistry.get(String(name || "").toLowerCase());
    if (!adapter) {
        throw new Error(`Unsupported AI provider: "${name}". Registered: ${Array.from(providerRegistry.keys()).join(", ")}`);
    }
    return adapter;
};

export const listProviders = () => Array.from(providerRegistry.keys());
