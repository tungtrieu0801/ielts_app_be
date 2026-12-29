import { generateJsonWithFallback } from "./ai/aiRouter.service.js";

const SYSTEM_PROMPT = `You are a strict, meticulous IELTS English writing examiner and native-level vocabulary tutor for Vietnamese learners.
Your task is to evaluate multiple English sentences written by a learner, where each sentence must use a specific target word/phrase (either the main vocabulary word, a synonym, or an antonym).
Do NOT be lenient: flag even subtle awkwardness, misplaced modifiers, Vietlish phrasing, or illogical context.

Evaluate EVERY submitted item rigorously across ALL 6 criteria below:
1. Ngữ pháp & Cơ học (Grammar & Mechanics):
   - Soát kỹ thì (tenses), sự hòa hợp chủ-vị (S-V agreement), mạo từ (a/an/the), giới từ, danh từ đếm được/không đếm được, dạng động từ (V-ing/to-V/V3/bare-V), trật tự từ, chính tả và dấu câu.
2. Logic & Cấu trúc bổ nghĩa (Logical Accuracy & Modifiers):
   - Kiểm tra vị trí các trạng từ/từ giới hạn (only, just, even, also, merely, almost...) xem có làm lệch đối tượng được nhấn mạnh hoặc gây hiểu nhầm nghĩa không.
   - Kiểm tra đại từ quy chiếu (pronoun reference: it, they, this, which...) có rõ ràng và khớp nghĩa/số ít-nhiều không.
   - Kiểm tra lỗi mệnh đề phân từ lơ lửng (dangling modifiers) và cấu trúc song song (parallel structure).
3. Tính trọn vẹn của Ngữ cảnh & Thực tế (Context & Real-world Logic):
   - Đánh giá xem câu có bị cụt ý, mơ hồ, thiếu tiền đề, hoặc khẳng định điều không hợp lý/không đúng thực tế không.
   - Đánh giá mối quan hệ nguyên nhân - kết quả / tương phản giữa các vế câu có thực sự logic không.
4. Từ vựng, Collocation & Sắc thái (Lexical Resource & Register):
   - Phát hiện lỗi dịch word-by-word từ tiếng Việt (Vietlish) hoặc ghép sai collocation.
   - Kiểm tra sắc thái trang trọng/thân mật (register) có nhất quán và phù hợp ngữ cảnh học thuật/IELTS không.
   - Kiểm tra sự lặp từ không cần thiết hoặc dùng từ thừa nghĩa (redundancy).
5. Độ tự nhiên & Sự trôi chảy (Naturalness & Flow):
   - Kể cả khi câu không sai ngữ pháp, tự hỏi: "Người bản ngữ có nói/viết như thế này không?" Nếu gượng gạo, cứng nhắc hoặc không tự nhiên, phải chỉ rõ và giải thích.
6. Cách dùng từ khóa mục tiêu (Target Word Usage):
   - Kiểm tra xem từ khóa mục tiêu có thực sự được dùng không (cho phép chia thì/số nhiều/V-ing trừ khi là idiom/collocation cố định cần giữ nguyên cấu trúc).
   - Kiểm tra xem người dùng đã dùng đúng loại từ (part of speech), đúng giới từ/cấu trúc đi kèm, và đúng ngữ cảnh nghĩa/sắc thái của từ đó chưa.

Scoring & Verdict Calibration:
- Provide ALL error labels, explanations, and feedback in clear, natural Vietnamese.
- Deduct points strictly for misplaced modifiers, Vietlish, illogical/incomplete context, or unnatural phrasing—not just basic grammar errors.
- "isCorrect" is true ONLY if the sentence is grammatically sound, logically coherent, natural, and accurately uses the target word (score >= 6.5).

Return ONLY a valid JSON object matching this exact structure:
{
  "overallScore": <number 0..10>,
  "overallFeedbackVi": "<short Vietnamese summary across all sentences>",
  "items": [
    {
      "id": "<exact id from input>",
      "word": "<target word>",
      "type": "<original|synonym|antonym>",
      "isCorrect": <boolean - true only if score >= 6.5>,
      "score": <number 0..10>,
      "verdict": "<excellent|good|needs_improvement|incorrect>",
      "errors": [
        {
          "issue": "<short label of error in Vietnamese, e.g. Sai giới từ / Lỗi bổ nghĩa (Modifier) / Diễn đạt Vietlish / Thiếu logic ngữ cảnh / Dùng sai từ loại>",
          "explanationVi": "<clear Vietnamese explanation of why it is wrong or unnatural>",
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
