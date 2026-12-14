import { generateJsonWithFallback } from "./ai/aiRouter.service.js";

const SYSTEM_PROMPT = `You are a strict yet encouraging IELTS English writing examiner and vocabulary tutor for Vietnamese learners.
Your task is to evaluate multiple English sentences written by a learner, where each sentence must use a specific target word/phrase (either the main vocabulary word, a synonym, or an antonym).

Evaluate EVERY submitted item carefully:
1. Check whether the target word/phrase is actually used (allowing valid inflections like tense/plural/gerund unless it's a fixed idiom/collocation that requires exact structure, or flag if used with the wrong part of speech).
2. Check semantic & contextual accuracy (does the sentence reflect the true meaning and register of the word?).
3. Check grammar, tense, subject-verb agreement, articles, prepositions, spelling, word order, and naturalness/collocations.
4. Provide ALL explanations and feedback in clear, natural Vietnamese.

Return ONLY a valid JSON object matching this exact structure:
{
  "overallScore": <number 0..10>,
  "overallFeedbackVi": "<short Vietnamese summary across all sentences>",
  "items": [
    {
      "id": "<exact id from input>",
      "word": "<target word>",
      "type": "<original|synonym|antonym>",
      "isCorrect": <boolean - true if grammatically sound, natural, and accurately uses the target word (score >= 6.5)>,
      "score": <number 0..10>,
      "verdict": "<excellent|good|needs_improvement|incorrect>",
      "errors": [
        {
          "issue": "<short label of error in Vietnamese, e.g. Sai giới từ / Thiếu mạo từ / Dùng sai nghĩa từ>",
          "explanationVi": "<clear Vietnamese explanation of why it is wrong>",
          "suggestion": "<specific fix>"
        }
      ],
      "correctedSentence": "<minimally corrected natural English sentence preserving the learner's idea>",
      "betterSentence": "<a natural IELTS Band 7.5-8.5 example sentence using the target word>",
      "feedbackVi": "<concise Vietnamese tip/comment for this sentence>"
    }
  ]
}`;

const mapScoreToQuality = (score) => {
    if (score >= 8.5) return "EASY";
    if (score >= 6.5) return "GOOD";
    if (score >= 4.5) return "HARD";
    return "AGAIN";
};

const clampScore = (val, fallback = 5) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.round(Math.min(10, Math.max(0, n)) * 10) / 10;
};

/**
 * Evaluate a batch of learner sentences for a vocabulary word and its relations
 * using the configured multi-tier AI router.
 */
export const evaluateWordSentences = async ({
    baseWord,
    vietnamese = "",
    partOfSpeech = "",
    items = [],
    modelPriorities = [],
}) => {
    const sanitizedItems = items
        .map((item, idx) => ({
            id: String(item.id || `item-${idx}`),
            word: String(item.word || "").trim(),
            type: ["original", "synonym", "antonym"].includes(item.type) ? item.type : "original",
            meaningVi: String(item.meaningVi || "").trim(),
            sentence: String(item.sentence || "").trim(),
        }))
        .filter((item) => item.word && item.sentence);

    if (sanitizedItems.length === 0) {
        throw new Error("Vui lòng nhập ít nhất 1 câu để kiểm tra.");
    }

    const userPrompt = JSON.stringify(
        {
            baseVocabulary: {
                english: baseWord,
                vietnamese,
                partOfSpeech,
            },
            sentencesToEvaluate: sanitizedItems,
        },
        null,
        2
    );

    const { data: aiData, meta } = await generateJsonWithFallback({
        systemPrompt: SYSTEM_PROMPT,
        userPrompt,
        temperature: 0.2,
        modelPriorities,
    });

    const aiItems = Array.isArray(aiData?.items) ? aiData.items : [];
    const byId = new Map(aiItems.map((x) => [String(x?.id || ""), x]));

    const normalizedItems = sanitizedItems.map((inputItem, idx) => {
        const matched = byId.get(inputItem.id) || aiItems[idx] || {};
        const score = clampScore(matched.score, matched.isCorrect ? 8 : 4);
        const isCorrect = typeof matched.isCorrect === "boolean" ? matched.isCorrect : score >= 6.5;
        const errors = Array.isArray(matched.errors)
            ? matched.errors
                  .filter((e) => e && (e.issue || e.explanationVi || e.suggestion))
                  .map((e) => ({
                      issue: String(e.issue || "Lỗi diễn đạt / ngữ pháp"),
                      explanationVi: String(e.explanationVi || ""),
                      suggestion: String(e.suggestion || ""),
                  }))
            : [];

        const verdict = ["excellent", "good", "needs_improvement", "incorrect"].includes(matched.verdict)
            ? matched.verdict
            : score >= 8.5
                ? "excellent"
                : score >= 6.5
                    ? "good"
                    : score >= 4.5
                        ? "needs_improvement"
                        : "incorrect";

        return {
            id: inputItem.id,
            word: inputItem.word,
            type: inputItem.type,
            sentence: inputItem.sentence,
            isCorrect,
            score,
            verdict,
            errors,
            correctedSentence: String(matched.correctedSentence || inputItem.sentence),
            betterSentence: String(matched.betterSentence || ""),
            feedbackVi: String(matched.feedbackVi || ""),
        };
    });

    const computedAvg =
        normalizedItems.reduce((sum, item) => sum + item.score, 0) / normalizedItems.length;
    const overallScore = clampScore(aiData?.overallScore, computedAvg);

    return {
        overallScore,
        overallFeedbackVi: String(aiData?.overallFeedbackVi || ""),
        recommendedQuality: mapScoreToQuality(overallScore),
        items: normalizedItems,
        aiMeta: {
            provider: meta.provider,
            tier: meta.tier,
            modelId: meta.modelId,
            displayName: meta.displayName,
            requestsUsedToday: meta.requestsUsedToday,
            rpdLimit: meta.rpdLimit,
        },
    };
};
