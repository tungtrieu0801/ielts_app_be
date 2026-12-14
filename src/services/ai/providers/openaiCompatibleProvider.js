import { AiProviderError } from "./baseProvider.js";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * Adapter for OpenAI-compatible Chat Completions APIs
 * (OpenAI, OpenRouter, Groq, DeepSeek, Together, Mistral, Ollama, vLLM, etc.).
 */
export const openaiCompatibleProvider = {
    name: "openai-compatible",

    async generate({
        apiKey,
        baseUrl = DEFAULT_OPENAI_BASE_URL,
        modelId,
        systemPrompt,
        userPrompt,
        responseFormat = "json",
        temperature = 0.2,
        timeoutMs = 7000,
        extraHeaders = {},
    }) {
        const cleanBase = String(baseUrl || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
        const url = `${cleanBase}/chat/completions`;

        const messages = [];
        if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
        messages.push({ role: "user", content: userPrompt });

        const payload = {
            model: modelId,
            messages,
            temperature,
        };
        if (responseFormat === "json") {
            payload.response_format = { type: "json_object" };
        }

        let res;
        try {
            res = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                    ...extraHeaders,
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

        if (!res.ok) {
            const message = data?.error?.message || rawText || `OpenAI-compatible HTTP ${res.status}`;
            const lower = message.toLowerCase();
            const isRateLimit = res.status === 429 || lower.includes("rate limit") || lower.includes("quota");
            throw new AiProviderError(message, {
                statusCode: res.status,
                isRateLimit,
                isDailyQuotaExhausted: isRateLimit && (lower.includes("daily") || lower.includes("insufficient_quota")),
                isAuthError: res.status === 401 || res.status === 403,
                isModelUnsupported: res.status === 404,
                raw: data,
            });
        }

        const content = data?.choices?.[0]?.message?.content;
        const text = typeof content === "string" ? content.trim() : "";

        if (!text) {
            throw new AiProviderError(`Empty response from ${modelId}`, { statusCode: 502, raw: data });
        }

        return {
            text,
            usage: {
                promptTokens: data?.usage?.prompt_tokens ?? 0,
                completionTokens: data?.usage?.completion_tokens ?? 0,
                totalTokens: data?.usage?.total_tokens ?? 0,
            },
            raw: data,
        };
    },
};
