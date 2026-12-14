import { AiProviderError } from "./baseProvider.js";

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Determine the lowest-latency / disabled thinkingConfig for Gemini 3 / 4 & Gemma 4 models.
 */
const resolveThinkingConfig = (modelId, explicitConfig) => {
    if (explicitConfig) return explicitConfig;
    const id = String(modelId || "").toLowerCase();
    if (id.startsWith("gemini-4") || id.startsWith("gemini-3.8")) {
        return { thinkingLevel: "low" };
    }
    if (id.startsWith("gemini-3") || id.startsWith("gemma-4")) {
        return { thinkingLevel: "minimal" };
    }
    if (id.startsWith("gemini-2.5")) {
        return { thinkingBudget: 0 };
    }
    return null;
};

const classifyGeminiError = (statusCode, errorPayload, rawText) => {
    const message = errorPayload?.error?.message || rawText || `Gemini HTTP ${statusCode}`;
    const statusText = String(errorPayload?.error?.status || "").toUpperCase();
    const lower = message.toLowerCase();

    const isRateLimit =
        statusCode === 429 ||
        statusText === "RESOURCE_EXHAUSTED" ||
        lower.includes("rate limit") ||
        lower.includes("quota") ||
        lower.includes("resource_exhausted") ||
        lower.includes("tokens per minute") ||
        lower.includes("requests per minute");

    const isDailyQuotaExhausted =
        isRateLimit &&
        (lower.includes("per day") ||
            lower.includes("requests_per_day") ||
            lower.includes("rpd") ||
            lower.includes("daily"));

    const isAuthError =
        statusCode === 401 ||
        statusCode === 403 ||
        lower.includes("api key not valid") ||
        lower.includes("permission_denied");

    const isModelUnsupported =
        statusCode === 404 ||
        (statusCode === 400 && (lower.includes("not found") || lower.includes("not supported")));

    return new AiProviderError(message, {
        statusCode,
        isRateLimit,
        isDailyQuotaExhausted,
        isAuthError,
        isModelUnsupported,
        raw: errorPayload,
    });
};

/**
 * Adapter for Google AI Studio / Gemini & Gemma REST API (`generateContent`).
 */
export const geminiProvider = {
    name: "gemini",

    async generate({
        apiKey,
        baseUrl = DEFAULT_GEMINI_BASE_URL,
        modelId,
        systemPrompt,
        userPrompt,
        responseFormat = "json",
        temperature = 0.2,
        timeoutMs = 7000,
        thinkingConfig,
    }) {
        const cleanBase = String(baseUrl || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
        const url = `${cleanBase}/models/${encodeURIComponent(modelId)}:generateContent`;

        const sendRequest = async (resolvedThinkingConfig) => {
            const generationConfig = { temperature };
            if (responseFormat === "json") {
                generationConfig.responseMimeType = "application/json";
            }
            if (resolvedThinkingConfig) {
                generationConfig.thinkingConfig = resolvedThinkingConfig;
            }

            const payload = {
                contents: [{ role: "user", parts: [{ text: userPrompt }] }],
                generationConfig,
            };
            if (systemPrompt) {
                payload.systemInstruction = { parts: [{ text: systemPrompt }] };
            }

            let res;
            try {
                res = await fetch(url, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "x-goog-api-key": apiKey,
                    },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(timeoutMs),
                });
            } catch (fetchErr) {
                if (fetchErr?.name === "TimeoutError" || fetchErr?.name === "AbortError") {
                    throw new AiProviderError(`Timeout sau ${Math.round(timeoutMs / 1000)}s (${modelId})`, {
                        statusCode: 504,
                        raw: fetchErr,
                    });
                }
                throw fetchErr;
            }

            const rawText = await res.text();
            let data = null;
            try {
                data = JSON.parse(rawText);
            } catch {
                // Keep rawText for error reporting
            }

            return { res, data, rawText };
        };

        const initialThinking = resolveThinkingConfig(modelId, thinkingConfig);
        let { res, data, rawText } = await sendRequest(initialThinking);

        // If a variant rejects the thinkingConfig argument, retry once without it within the fallback flow
        if (!res.ok && res.status === 400 && initialThinking && String(data?.error?.message || rawText).toLowerCase().includes("thinking")) {
            ({ res, data, rawText } = await sendRequest(null));
        }

        if (!res.ok) {
            throw classifyGeminiError(res.status, data, rawText);
        }

        const parts = data?.candidates?.[0]?.content?.parts ?? [];
        // Exclude model thinking parts (`thought: true`) so only the final answer is returned
        const answerText = parts
            .filter((p) => !p?.thought && typeof p?.text === "string")
            .map((p) => p.text)
            .join("")
            .trim();

        if (!answerText) {
            const finishReason = data?.candidates?.[0]?.finishReason || "EMPTY";
            throw new AiProviderError(`Empty response from ${modelId} (finishReason: ${finishReason})`, {
                statusCode: 502,
                raw: data,
            });
        }

        return {
            text: answerText,
            usage: {
                promptTokens: data?.usageMetadata?.promptTokenCount ?? 0,
                completionTokens: data?.usageMetadata?.candidatesTokenCount ?? 0,
                totalTokens: data?.usageMetadata?.totalTokenCount ?? 0,
            },
            raw: data,
        };
    },
};
