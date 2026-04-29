import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pidusage from "pidusage";
import cors from "cors";
import morgan from "morgan";
import { spawn, ChildProcess } from "child_process";
import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";
import crypto from "crypto";
import admin from "firebase-admin";

dotenv.config();

// Initialize Firebase Admin
let db: admin.firestore.Firestore;
async function initFirebase() {
  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (!fs.existsSync(configPath)) {
      console.warn("firebase-applet-config.json missing. Waiting for setup...");
      return;
    }
    const firebaseConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    
    // Check if already initialized to avoid error
    if (admin.apps.length === 0) {
      admin.initializeApp({
        credential: admin.credential.applicationDefault(),
        projectId: firebaseConfig.projectId,
      });
    }
    
    // Handle (default) database ID
    const dbId = firebaseConfig.firestoreDatabaseId === "(default)" ? undefined : firebaseConfig.firestoreDatabaseId;
    db = admin.firestore(dbId);
    console.log(">>> Firebase Admin connected to DB:", firebaseConfig.firestoreDatabaseId);
  } catch (e) {
    console.error("!!! Firebase initialization error:", e);
  }
}
initFirebase();

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || "0123456789abcdef0123456789abcdef"; // 32 characters

function encrypt(text: string) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", Buffer.from(ENCRYPTION_KEY), iv);
  let encrypted = cipher.update(text);
  encrypted = Buffer.concat([encrypted, cipher.final()]);
  return iv.toString("hex") + ":" + encrypted.toString("hex");
}

function decrypt(text: string) {
  const textParts = text.split(":");
  const iv = Buffer.from(textParts.shift()!, "hex");
  const encryptedText = Buffer.from(textParts.join(":"), "hex");
  const decipher = crypto.createDecipheriv("aes-256-cbc", Buffer.from(ENCRYPTION_KEY), iv);
  let decrypted = decipher.update(encryptedText);
  decrypted = Buffer.concat([decrypted, decipher.final()]);
  return decrypted.toString();
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || "default_secret";
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "password123";

const BOT_DATA_DIR = path.join(process.cwd(), "botdata");
if (!fs.existsSync(BOT_DATA_DIR)) fs.mkdirSync(BOT_DATA_DIR, { recursive: true });

// Process Management
const runningBots: Map<string, { process: ChildProcess; port: number }> = new Map();

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer, { cors: { origin: "*" } });

  app.use(cors());
  app.use(morgan("dev"));
  app.use(express.json());

  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", db: !!db, time: new Date().toISOString() });
  });

  const checkDb = (req: any, res: any, next: any) => {
    if (!db) return res.status(503).json({ error: "La base de données n'est pas prête." });
    next();
  };

  const authenticate = (req: any, res: any, next: any) => {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return res.status(401).json({ error: "Unauthorized" });

    jwt.verify(token, SESSION_SECRET, (err: any, decoded: any) => {
      if (err) return res.status(401).json({ error: "Invalid token" });
      req.user = decoded;
      next();
    });
  };

  const isAdminMiddleware = (req: any, res: any, next: any) => {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Forbidden" });
    next();
  };

  // Seed default admin if not exists
  const seedAdmin = async (retries = 10) => {
    try {
      if (!db) {
        if (retries > 0) {
          console.log(`Waiting for Firestore... (${retries})`);
          await new Promise(r => setTimeout(r, 2000));
          return seedAdmin(retries - 1);
        }
        return;
      }
      const adminSnap = await db.collection("users").where("username", "==", ADMIN_USERNAME).get();
      if (adminSnap.empty) {
        const hash = bcrypt.hashSync(ADMIN_PASSWORD, 10);
        await db.collection("users").add({
          username: ADMIN_USERNAME,
          password: hash,
          role: "admin",
        });
        console.log("Default admin seeded");
      }
    } catch (e) {
      console.error("Error seeding admin:", e);
    }
  };
  seedAdmin();

  // API Routes
  app.post("/api/login", checkDb, async (req, res) => {
    const { username, password } = req.body;
    try {
      const userSnap = await db.collection("users").where("username", "==", username).get();
      if (userSnap.empty) return res.status(401).json({ error: "Invalid credentials" });
      
      const user = userSnap.docs[0].data();
      const userId = userSnap.docs[0].id;
      if (bcrypt.compareSync(password, user.password as string)) {
        const token = jwt.sign({ id: userId, username: user.username, role: user.role }, SESSION_SECRET, { expiresIn: "7d" });
        res.json({ token, user: { id: userId, username: user.username, role: user.role } });
      } else {
        res.status(401).json({ error: "Invalid credentials" });
      }
    } catch (e) {
      res.status(500).json({ error: "Login failed" });
    }
  });

  app.post("/api/register", checkDb, async (req, res) => {
    const { username, password } = req.body;
    const regRow = await db.collection("settings").doc("allow_registration").get();
    if (regRow.exists && regRow.data()?.value === "0") return res.status(403).json({ error: "Registration disabled" });

    const hash = bcrypt.hashSync(password, 10);
    try {
      const exists = await db.collection("users").where("username", "==", username).get();
      if (!exists.empty) return res.status(400).json({ error: "Username taken" });
      
      const userRef = await db.collection("users").add({ username, password: hash, role: "user" });
      const token = jwt.sign({ id: userRef.id, username, role: "user" }, SESSION_SECRET);
      res.json({ token, user: { id: userRef.id, username, role: "user" } });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/bots", [checkDb, authenticate], async (req: any, res) => {
    try {
      let query: any = db.collection("bots");
      if (req.user.role !== "admin") {
        query = query.where("userId", "==", req.user.id);
      }
      
      const snap = await query.get();
      const bots = await Promise.all(snap.docs.map(async (doc: any) => {
        const botData = doc.data();
        const botId = doc.id;
        const running = runningBots.get(botId);
        let usage = { cpu: 0, memory: 0 };
        if (running && running.process.pid) {
          try {
            const stats = await pidusage(running.process.pid);
            usage = { cpu: stats.cpu, memory: stats.memory / 1024 / 1024 };
          } catch (e) {}
        }
        return { id: botId, ...(botData as object), usage };
      }));
      res.json(bots);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/bots", [checkDb, authenticate], async (req: any, res) => {
    const { name, token } = req.body;
    const userId = req.user.id;

    // Quota check
    const countSnap = await db.collection("bots").where("userId", "==", userId).get();
    const quotaDoc = await db.collection("settings").doc("client_bot_quota").get();
    const quota = parseInt(quotaDoc.data()?.value || "3");

    if (req.user.role !== "admin" && countSnap.size >= quota) {
      return res.status(403).json({ error: "Quota exceeded" });
    }

    const port = 8000 + Math.floor(Math.random() * 1000);
    try {
      const botRef = await db.collection("bots").add({
        name,
        token: encrypt(token),
        port,
        userId,
        status: "stopped",
        createdAt: new Date().toISOString()
      });
      
      const botDir = path.join(BOT_DATA_DIR, botRef.id);
      fs.mkdirSync(botDir, { recursive: true });
      fs.writeFileSync(path.join(botDir, "main.py"), "# Python Discord Bot\nprint('Bot starting...')");
      
      res.json({ id: botRef.id, name, port });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/bots/:id/start", [checkDb, authenticate], async (req: any, res) => {
    const botId = req.params.id;
    try {
      const botDoc = await db.collection("bots").doc(botId).get();
      
      if (!botDoc.exists || (req.user.role !== "admin" && botDoc.data()?.userId !== req.user.id)) {
        return res.status(404).json({ error: "Bot not found" });
      }

      if (runningBots.has(botId)) return res.json({ status: "already_running" });

      const botData = botDoc.data();
      const botDir = path.join(BOT_DATA_DIR, botId);
      
      // Check if main.py exists, if not create basic one
      if (!fs.existsSync(path.join(botDir, "main.py"))) {
        fs.writeFileSync(path.join(botDir, "main.py"), "# Python Discord Bot\nprint('Bot starting...')");
      }

      const child = spawn("python3", ["main.py"], { 
        cwd: botDir,
        env: { ...process.env, DISCORD_TOKEN: decrypt(botData?.token as string) }
      });

      child.stdout.on("data", (data) => {
        io.to(`bot:${botId}`).emit("console", data.toString());
      });

      child.stderr.on("data", (data) => {
        io.to(`bot:${botId}`).emit("console", `ERROR: ${data.toString()}`);
      });

      child.on("close", (code) => {
        runningBots.delete(botId);
        db.collection("bots").doc(botId).update({ status: "stopped" });
        io.to(`bot:${botId}`).emit("status", "stopped");
      });

      runningBots.set(botId, { process: child, port: botData?.port as number });
      await db.collection("bots").doc(botId).update({ status: "online" });
      res.json({ status: "started" });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/bots/:id/stop", authenticate, (req: any, res) => {
    const botId = req.params.id;
    const bot = runningBots.get(botId);
    if (bot) {
      bot.process.kill();
      res.json({ status: "stopping" });
    } else {
      res.status(400).json({ error: "Not running" });
    }
  });

  app.get("/api/settings", authenticate, isAdminMiddleware, async (req, res) => {
    const snap = await db.collection("settings").get();
    const settings = Object.fromEntries(snap.docs.map(doc => [doc.id, doc.data().value]));
    res.json(settings);
  });

  app.post("/api/settings", authenticate, isAdminMiddleware, async (req, res) => {
    const batch = db.batch();
    Object.entries(req.body).forEach(([key, value]) => {
      batch.set(db.collection("settings").doc(key), { value });
    });
    await batch.commit();
    res.json({ success: true });
  });

  // AI Generation
  app.post("/api/ai/generate", [checkDb, authenticate], async (req: any, res) => {
    const { prompt, botId } = req.body;
    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: "Clé API Gemini non configurée dans les Secrets." });
    }
    try {
      const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
      const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
      
      const result = await model.generateContent(`Génère un code de bot discord.py complet basé sur cette description: ${prompt}. 
      Réponds UNIQUEMENT avec le code Python, sans aucun texte autour ni balises markdown. 
      Utilise la variable d'environnement DISCORD_TOKEN pour le token.`);
      
      const code = result.response.text().replace(/```python/g, "").replace(/```/g, "").trim();
      
      const botDir = path.join(BOT_DATA_DIR, botId);
      if (!fs.existsSync(botDir)) fs.mkdirSync(botDir, { recursive: true });
      fs.writeFileSync(path.join(botDir, "main.py"), code);
      
      res.json({ success: true, code });
    } catch (e: any) {
      console.error("AI Generation Error:", e);
      res.status(500).json({ error: "Erreur de génération AI: " + e.message });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => res.sendFile(path.join(distPath, "index.html")));
  }

  io.on("connection", (socket) => {
    socket.on("subscribe", (botId) => socket.join(`bot:${botId}`));
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`>>> Server is listening on 0.0.0.0:${PORT}`);
  });
}

startServer();
