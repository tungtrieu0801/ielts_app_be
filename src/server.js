import dotenv from "dotenv";
dotenv.config();

import express from "express";
import cors from "cors";
import { createServer } from "http";
import { Server } from "socket.io";

import passport from "./middleware/passport.js";
import authRoutes from "./routes/auth.routes.js";
import wordSetRoutes from "./routes/wordset.routes.js";
import wordRoutes from "./routes/word.routes.js";
import studyRoutes from "./routes/study.routes.js";
import globalWordsRoutes from "./routes/globalWords.routes.js";
import gameRoutes from "./routes/game.routes.js";
import dictationRoutes from "./routes/dictation.routes.js";
import folderRoutes from "./routes/folder.routes.js";
import rankingRoutes from "./routes/ranking.routes.js";
import bookRoutes from "./routes/book.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import translationRoutes from "./routes/translation.routes.js";
import synonymRoutes from "./routes/synonym.routes.js";
import connectDB from "./config/db.js";
import ChatMessage from "./models/ChatMessage.js";
import { ensureStudyConfigMigration } from "./utils/migrateStudyConfig.js";

import path from "path";
import { fileURLToPath } from "url";

import { setupSocket } from "./services/socket.service.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
    path: "/socket.io",
    cors: {
        origin: process.env.FRONTEND_URL || "http://localhost:5173",
        credentials: true,
    },
});

app.use(cors({
    origin: process.env.FRONTEND_URL || "http://localhost:5173",
    credentials: true,
}));

// Static files for uploads (books etc)
app.use("/uploads", express.static(path.join(__dirname, "../uploads")));

app.use(express.json({ limit: "100mb" }));
app.use(passport.initialize());

// Socket.io logic
setupSocket(io);

// Routes
app.use("/auth", authRoutes);
app.use("/wordsets", wordSetRoutes);
app.use("/wordsets/:setId/words", wordRoutes);
app.use("/words", globalWordsRoutes);
app.use("/game/api", gameRoutes);
app.use("/study", studyRoutes);
app.use("/dictation", dictationRoutes);
app.use("/folders", folderRoutes);
app.use("/ranking", rankingRoutes);
app.use("/books", bookRoutes);
app.use("/admin", adminRoutes);
app.use("/translation", translationRoutes);
app.use("/synonyms", synonymRoutes);

// Health & Status check
app.get("/", (req, res) => res.json({
    message: "IELTS App Backend is running! 🚀",
    status: "ok",
    timestamp: new Date()
}));
app.get("/health", (req, res) => res.status(200).send("ok hello word"));
app.get(["/check-health", "/health-check", "/checkhealth", "/api/check-health"], (req, res) => {
    res.status(200).send("ok hello word");
});

const PORT = process.env.PORT || 5000;

const startServer = async () => {
    await connectDB();
    await ensureStudyConfigMigration();
    httpServer.listen(PORT, () => {
        console.log(`✅ Server running on port ${PORT}`);
    });
};

startServer();