import { registerProvider, getProvider, listProviders, AiProviderError } from "./baseProvider.js";
import { geminiProvider } from "./geminiProvider.js";
import { openaiCompatibleProvider } from "./openaiCompatibleProvider.js";

// Built-in providers; additional vendors (e.g. Anthropic) can register here without touching router/controllers
registerProvider("gemini", geminiProvider);
registerProvider("openai-compatible", openaiCompatibleProvider);
registerProvider("openai", openaiCompatibleProvider);
registerProvider("openrouter", openaiCompatibleProvider);
registerProvider("groq", openaiCompatibleProvider);
registerProvider("deepseek", openaiCompatibleProvider);

export { registerProvider, getProvider, listProviders, AiProviderError };
