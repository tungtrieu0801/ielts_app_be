import mongoose from "mongoose";

export const DEFAULT_STUDY_TIME_CONFIG = {
    easyMaxSeconds: 8,
    goodMaxSeconds: 15,
    hardMaxSeconds: 18,
};

const studyConfigSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            unique: true,
            index: true,
        },
        easyMaxSeconds: {
            type: Number,
            required: true,
            default: DEFAULT_STUDY_TIME_CONFIG.easyMaxSeconds,
            min: 1,
            max: 300,
        },
        goodMaxSeconds: {
            type: Number,
            required: true,
            default: DEFAULT_STUDY_TIME_CONFIG.goodMaxSeconds,
            min: 2,
            max: 300,
        },
        hardMaxSeconds: {
            type: Number,
            required: true,
            default: DEFAULT_STUDY_TIME_CONFIG.hardMaxSeconds,
            min: 3,
            max: 300,
        },
        aiModelPriorities: {
            type: [
                {
                    modelId: { type: String, required: true, trim: true },
                    priority: { type: Number, required: true, min: 1 },
                    enabled: { type: Boolean, default: true },
                },
            ],
            default: [],
        },
    },
    { timestamps: true }
);

const StudyConfig = mongoose.model("StudyConfig", studyConfigSchema);

export default StudyConfig;
