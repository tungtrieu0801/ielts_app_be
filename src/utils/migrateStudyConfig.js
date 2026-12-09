import mongoose from "mongoose";
import User from "../models/User.js";
import StudyConfig, { DEFAULT_STUDY_TIME_CONFIG } from "../models/StudyConfig.js";

const MIGRATION_ID = "init_study_configs_v1";

/**
 * One-time idempotent migration that creates the `studyconfigs` collection
 * and seeds default timing thresholds for all existing users.
 * Guarded by a marker document in `migrations` so subsequent deploys skip it.
 */
export const ensureStudyConfigMigration = async () => {
    const db = mongoose.connection.db;
    if (!db) return;

    const migrationsCol = db.collection("migrations");
    const alreadyApplied = await migrationsCol.findOne({ _id: MIGRATION_ID });
    if (alreadyApplied) {
        return;
    }

    await StudyConfig.init();

    const users = await User.find({}).select("_id").lean();
    if (users.length > 0) {
        const ops = users.map((u) => ({
            updateOne: {
                filter: { userId: u._id },
                update: {
                    $setOnInsert: {
                        userId: u._id,
                        ...DEFAULT_STUDY_TIME_CONFIG,
                    },
                },
                upsert: true,
            },
        }));
        await StudyConfig.bulkWrite(ops, { ordered: false });
    }

    await migrationsCol.updateOne(
        { _id: MIGRATION_ID },
        {
            $setOnInsert: {
                _id: MIGRATION_ID,
                appliedAt: new Date(),
                seededUsers: users.length,
            },
        },
        { upsert: true }
    );

    console.log(`✅ One-time migration ${MIGRATION_ID} completed for ${users.length} users`);
};
