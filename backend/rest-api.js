// ============================================================
// vPump REST API Server
// ------------------------------------------------------------
// Handles everything that isn't real-time WebSocket fanout:
//   - Auth (anonymous bootstrap, set password, login, logout)
//   - Profile updates (display name, payout wallet, avatar)
//   - Trade submission (the 800ms-delayed execution lives here)
//
// Browsers POST to this server, get JWT tokens back, then use
// those tokens to connect to game-ws.js.
//
// Run with: node rest-api.js
// ============================================================

import express from "express";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import Redis from "ioredis";
import multer from "multer";
import sharp from "sharp";
import crypto from "crypto";
import cors from "cors";

// ---------- config ----------
const PORT = parseInt(process.env.API_PORT || "4001", 10);
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
// JWT_SECRET MUST be set. Fall back ONLY in true dev mode (NODE_ENV=development).
// In production this is a hard requirement — silently using a known string would
// let anyone forge tokens.
const JWT_SECRET = process.env.JWT_SECRET || (
  process.env.NODE_ENV === "development" ? "dev-secret-change-me" : null
);
if (!JWT_SECRET) {
  console.error("FATAL: JWT_SECRET is not set. Refusing to start.");
  console.error("Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"");
  process.exit(1);
}
const JWT_TTL = "30d";

// Players start with $1000 worth of vSOL at the current SOL price.
// At $200 SOL → 5 vSOL. At $150 SOL → 6.66 vSOL. We compute this fresh
// at bootstrap time so the starting balance reflects the live SOL price.
const STARTING_USD = 1000;
const SOL_USD_FALLBACK = 150; // if Redis price is unset
const TRADE_DELAY_MS = 800;
const SPREAD_BPS = 30;
const MIGRATION_MCAP_SOL = 230; // ~$34.5k at $150 SOL — adjust to your reference
const TOTAL_SUPPLY = 1_000_000_000;
const MAX_NAME_LEN = 10;
const NAME_RE = /^[A-Za-z0-9_]+$/;
const SOLANA_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// ---------- redis ----------
const redis = new Redis(REDIS_URL);
const pub = new Redis(REDIS_URL);

// ---------- app ----------
const app = express();
// CORS allowlist. Set ALLOWED_ORIGINS in .env as comma-separated list,
// e.g. "https://play.yourdomain.com,http://localhost:5173"
// Defaults to allowing everything if not set (dev convenience).
const allowed = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (allowed.length === 0) {
  console.log("[cors] no ALLOWED_ORIGINS set — allowing all origins (dev mode)");
  app.use(cors());
} else {
  console.log("[cors] allowed origins:", allowed.join(", "));
  app.use(cors({
    origin: (origin, cb) => {
      // Allow same-origin (no Origin header) and tools like curl
      if (!origin) return cb(null, true);
      if (allowed.includes(origin)) return cb(null, true);
      cb(new Error("Origin not allowed: " + origin));
    },
    credentials: true,
  }));
}
app.use(express.json({ limit: "200kb" }));

// All app routes get an /api prefix so nginx can proxy_pass http://upstream
// without needing path rewrites. Internal Express routes still use bare paths
// (/health, /trade, etc.) — Express's mounting handles the prefix transparently.
const api = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
});

// ============================================================
// HELPERS
// ============================================================
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function newVsolAddr() {
  // 43 char base58-ish suffix, prefixed with v
  let s = "v";
  const bytes = crypto.randomBytes(43);
  for (const b of bytes) s += B58[b % B58.length];
  return s;
}

function makeToken(user) {
  return jwt.sign({ addr: user.addr, displayName: user.displayName }, JWT_SECRET, { expiresIn: JWT_TTL });
}

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return res.status(401).json({ error: "no token" });
  try {
    req.user = jwt.verify(auth.slice(7), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "invalid token" });
  }
}

async function getUser(addr) {
  const u = await redis.hgetall(`user:${addr}`);
  if (!u.addr) return null;
  return {
    addr: u.addr,
    displayName: u.displayName,
    avatar: u.avatar || null,
    payoutWallet: u.payoutWallet || "",
    passwordHash: u.passwordHash || null,
    vSol: parseFloat(u.vSol),
    createdAt: parseInt(u.createdAt, 10),
  };
}

async function getHoldings(addr) {
  const h = await redis.hgetall(`user:${addr}:holdings`);
  const out = {};
  for (const [mint, json] of Object.entries(h)) {
    try {
      out[mint] = JSON.parse(json);
    } catch {}
  }
  return out;
}

async function getCoin(mint) {
  const c = await redis.hgetall(`coin:${mint}`);
  if (!c.symbol) return null;
  return {
    mint,
    symbol: c.symbol,
    name: c.name,
    image: c.image || "",
    vSol: parseFloat(c.vSol),
    vTok: parseFloat(c.vTok),
    mcapSol: parseFloat(c.mcapSol),
    athMcap: parseFloat(c.athMcap || c.mcapSol),
    migrated: c.migrated === "1",
    pool: c.pool,
    raydiumPrice: c.raydiumPrice ? parseFloat(c.raydiumPrice) : null,
    rugged: c.rugged === "1",
    rugPrice: c.rugPrice ? parseFloat(c.rugPrice) : null,
    ruggedAt: c.ruggedAt ? parseInt(c.ruggedAt, 10) : null,
  };
}

// Recompute portfolio total in vSOL and update the leaderboard ZSET.
async function refreshLeaderboard(addr) {
  const u = await getUser(addr);
  if (!u) return;
  const holdings = await getHoldings(addr);
  let total = u.vSol;
  for (const [mint, h] of Object.entries(holdings)) {
    const c = await getCoin(mint);
    if (!c) continue;
    let px;
    if (c.rugged) px = c.rugPrice || 0;
    else if (c.migrated) px = c.raydiumPrice || 0;
    else px = c.vSol / c.vTok;
    total += px * h.tokens;
  }
  await redis.zadd("vpump:leaderboard", total, addr);
  return total;
}

// Publish a user-update event so their open browser tabs refresh in real time.
async function pushUserUpdate(addr, patch) {
  await pub.publish(`vpump:user:${addr}`, JSON.stringify(patch));
}

// ============================================================
// AUTH ENDPOINTS
// ============================================================

// Helper to compute the starting vSOL bag based on current SOL/USD rate.
// Cheap — single Redis read. Cached for 60s by the ingestion service.
async function getStartingVsol() {
  const raw = await redis.get("vpump:sol_usd");
  const solUsd = parseFloat(raw || "0") || SOL_USD_FALLBACK;
  return STARTING_USD / solUsd;
}

// POST /auth/bootstrap
// Called by the browser on first visit. Creates an anonymous account
// with a fresh vSOL address and $1000 worth of vSOL at the live SOL price.
api.post("/auth/bootstrap", async (req, res) => {
  const addr = newVsolAddr();
  const startingVsol = await getStartingVsol();
  const user = {
    addr,
    displayName: addr.slice(1, 6),
    avatar: "",
    payoutWallet: "",
    passwordHash: "",
    vSol: startingVsol,
    createdAt: Date.now(),
  };
  await redis.hset(`user:${addr}`, user);
  // Leaderboard is scored by total portfolio value in USD-equivalent vSOL.
  // Start everyone at the same dollar value so the playing field is fair.
  await redis.zadd("vpump:leaderboard", startingVsol, addr);
  res.json({
    token: makeToken(user),
    user: { addr, displayName: user.displayName, vSol: startingVsol },
  });
});

// POST /auth/login { addr, password }
// Restores progress on a previously saved account.
api.post("/auth/login", async (req, res) => {
  const { addr, password } = req.body || {};
  if (!addr || !password) return res.status(400).json({ error: "addr and password required" });
  const u = await getUser(addr);
  if (!u) return res.status(404).json({ error: "address not found" });
  if (!u.passwordHash) return res.status(403).json({ error: "no password set on this address" });
  const ok = await bcrypt.compare(password, u.passwordHash);
  if (!ok) return res.status(403).json({ error: "wrong password" });
  res.json({
    token: makeToken(u),
    user: { addr: u.addr, displayName: u.displayName, vSol: u.vSol, payoutWallet: u.payoutWallet },
  });
});

// POST /account/password { password }   (requires auth)
// Sets or changes the password on the current account.
api.post("/account/password", authMiddleware, async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 4) return res.status(400).json({ error: "password too short" });
  const hash = await bcrypt.hash(password, 10);
  await redis.hset(`user:${req.user.addr}`, "passwordHash", hash);
  res.json({ ok: true });
});

// POST /account/name { displayName }   (requires auth)
api.post("/account/name", authMiddleware, async (req, res) => {
  const { displayName } = req.body || {};
  if (!displayName) return res.status(400).json({ error: "name required" });
  if (displayName.length > MAX_NAME_LEN) return res.status(400).json({ error: `max ${MAX_NAME_LEN} chars` });
  if (!NAME_RE.test(displayName)) return res.status(400).json({ error: "letters/numbers/_ only" });
  await redis.hset(`user:${req.user.addr}`, "displayName", displayName);
  await pushUserUpdate(req.user.addr, { displayName });
  res.json({ ok: true });
});

// POST /account/payout { payoutWallet }   (requires auth)
// Empty string clears the address (opt out of payouts).
api.post("/account/payout", authMiddleware, async (req, res) => {
  const { payoutWallet } = req.body || {};
  const trimmed = (payoutWallet || "").trim();
  if (trimmed && !SOLANA_ADDR_RE.test(trimmed)) return res.status(400).json({ error: "invalid Solana address" });
  await redis.hset(`user:${req.user.addr}`, "payoutWallet", trimmed);
  await pushUserUpdate(req.user.addr, { payoutWallet: trimmed });
  res.json({ ok: true });
});

// POST /account/avatar  (requires auth, multipart form with `avatar` file)
// Resizes to 128x128 JPEG, stores as data URL on the user hash.
// Production: upload to S3/R2 and store the URL instead.
api.post("/account/avatar", authMiddleware, upload.single("avatar"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "no file" });
  try {
    const buf = await sharp(req.file.buffer)
      .resize(128, 128, { fit: "cover", position: "center" })
      .jpeg({ quality: 85 })
      .toBuffer();
    const dataUrl = `data:image/jpeg;base64,${buf.toString("base64")}`;
    await redis.hset(`user:${req.user.addr}`, "avatar", dataUrl);
    await pushUserUpdate(req.user.addr, { avatar: dataUrl });
    res.json({ ok: true, avatar: dataUrl });
  } catch (err) {
    res.status(400).json({ error: "could not process image" });
  }
});

// ============================================================
// TRADE EXECUTION
// ============================================================
// POST /trade { mint, side: "buy"|"sell", amount }
//   For buy: amount is in vSOL
//   For sell: amount is in tokens
//
// Flow:
//   1. Validate inputs + check balance/holdings
//   2. Lock the user (prevents double-spend across requests)
//   3. Wait TRADE_DELAY_MS — slippage window
//   4. Re-read curve state from Redis at execution time
//   5. Apply spread, compute fill, write balances + leaderboard
//   6. Publish user-update + return result
api.post("/trade", authMiddleware, async (req, res) => {
  const { mint, side, amount } = req.body || {};
  if (!mint) return res.status(400).json({ error: "mint required" });
  if (side !== "buy" && side !== "sell") return res.status(400).json({ error: "side must be buy or sell" });
  const amt = parseFloat(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: "invalid amount" });

  const addr = req.user.addr;

  // Trading paused (e.g. coin just migrated)
  const paused = await redis.get(`coin:${mint}:trading_paused`);
  if (paused) return res.status(409).json({ error: "trading paused — coin migrating" });

  // Acquire a lock on this user to prevent concurrent trade race
  const lockKey = `lock:user:${addr}`;
  const lockToken = crypto.randomBytes(8).toString("hex");
  const acquired = await redis.set(lockKey, lockToken, "PX", 5000, "NX");
  if (!acquired) return res.status(429).json({ error: "another trade in flight" });

  try {
    // Pre-flight: check balance / holdings against the CURRENT state
    const user = await getUser(addr);
    if (!user) return res.status(404).json({ error: "user not found" });

    if (side === "buy" && user.vSol < amt) {
      return res.status(400).json({ error: "insufficient vSOL" });
    }
    if (side === "buy") {
      const coinPre = await getCoin(mint);
      if (coinPre?.rugged) return res.status(400).json({ error: "coin rugged — buys disabled" });
    }
    if (side === "sell") {
      const holdings = await getHoldings(addr);
      const h = holdings[mint];
      if (!h || h.tokens < amt) return res.status(400).json({ error: "insufficient tokens" });
      const coinPre = await getCoin(mint);
      if (coinPre?.migrated) return res.status(400).json({ error: "position locked — coin migrated" });
      // Rugged coins are sellable — fixed price at rug snapshot, no curve impact
    }

    // Artificial slippage delay — curve may move during this window
    await new Promise((r) => setTimeout(r, TRADE_DELAY_MS));

    // Re-read curve state at execution moment
    const coin = await getCoin(mint);
    if (!coin) return res.status(404).json({ error: "coin not found" });
    if (side === "buy" && coin.rugged) {
      return res.status(400).json({ error: "coin rugged during execution — buy cancelled" });
    }
    if (side === "sell" && coin.migrated) {
      return res.status(400).json({ error: "position locked — coin migrated during execution" });
    }

    const spreadMul = 1 - SPREAD_BPS / 10000;
    let fillPrice, vSolDelta, tokenDelta, costDelta;

    if (side === "buy") {
      const effectiveIn = amt * spreadMul;
      let tokensOut;
      if (coin.migrated) {
        // Post-migration: execute at Raydium price (no curve update on our side)
        tokensOut = effectiveIn / coin.raydiumPrice;
        fillPrice = coin.raydiumPrice;
      } else {
        const k = coin.vSol * coin.vTok;
        const newVSol = coin.vSol + effectiveIn;
        const newVTok = k / newVSol;
        tokensOut = coin.vTok - newVTok;
        fillPrice = effectiveIn / tokensOut;
        // NOTE: we don't write back the new curve state to coin:* —
        // that's authoritative from the ingestion service. Our trade is virtual.
      }
      vSolDelta = -amt;
      tokenDelta = tokensOut;
      costDelta = amt; // user paid amt vSOL, that's the cost basis added
    } else {
      // sell — amt is tokens
      let netOut;
      if (coin.rugged) {
        // RUGGED: holders sell at the rug-time snapshot price, no curve impact
        const grossOut = amt * (coin.rugPrice || 0);
        netOut = grossOut * spreadMul;
        fillPrice = coin.rugPrice || 0;
      } else {
        const k = coin.vSol * coin.vTok;
        const newVTok = coin.vTok + amt;
        const newVSol = k / newVTok;
        const grossOut = coin.vSol - newVSol;
        netOut = grossOut * spreadMul;
        fillPrice = netOut / amt;
      }
      // 2× REAL COIN BONUS: every coin in this game is sourced from real
      // pump.fun mints, so every winning sell pays 2× the curve-derived vSOL.
      // (When fake/educational coins are added later, gate this with a flag
      //  on the coin record.)
      const REAL_BONUS_MULTIPLIER = 2;
      netOut = netOut * REAL_BONUS_MULTIPLIER;
      vSolDelta = netOut;
      tokenDelta = -amt;
      // cost basis removed pro-rata
      const holdings = await getHoldings(addr);
      const h = holdings[mint];
      const fraction = amt / h.tokens;
      costDelta = -h.costBasis * fraction;
    }

    // Apply to user atomically
    const newVSolBal = user.vSol + vSolDelta;
    const holdings = await getHoldings(addr);
    const h = holdings[mint] || { tokens: 0, costBasis: 0 };
    const newTokens = Math.max(0, h.tokens + tokenDelta);
    const newCostBasis = Math.max(0, h.costBasis + costDelta);

    const pipe = redis.pipeline();
    pipe.hset(`user:${addr}`, "vSol", newVSolBal);
    if (newTokens < 1e-9) {
      pipe.hdel(`user:${addr}:holdings`, mint);
    } else {
      pipe.hset(`user:${addr}:holdings`, mint, JSON.stringify({ tokens: newTokens, costBasis: newCostBasis }));
    }
    // Track holders for efficient leaderboard recompute on price ticks
    if (newTokens < 1e-9) {
      pipe.srem(`coin:${mint}:holders`, addr);
    } else {
      pipe.sadd(`coin:${mint}:holders`, addr);
    }
    // Append to immutable trade log (for audit / dispute)
    const tradeId = crypto.randomBytes(12).toString("hex");
    pipe.xadd(
      "vpump:trades",
      "*",
      "id",
      tradeId,
      "addr",
      addr,
      "mint",
      mint,
      "side",
      side,
      "amount",
      amt,
      "fillPrice",
      fillPrice,
      "vSolDelta",
      vSolDelta,
      "tokenDelta",
      tokenDelta
    );
    await pipe.exec();

    // Recompute leaderboard for this user
    const newTotal = await refreshLeaderboard(addr);

    // Push real-time update to their open tabs
    await pushUserUpdate(addr, {
      vSol: newVSolBal,
      holdings: await getHoldings(addr),
      total: newTotal,
      lastTrade: { mint, side, amount: amt, fillPrice, t: Date.now() },
    });

    res.json({
      ok: true,
      tradeId,
      side,
      mint,
      fillPrice,
      vSolDelta,
      tokenDelta,
      newVSolBalance: newVSolBal,
      newTokensHeld: newTokens,
    });
  } finally {
    // Release lock only if we still own it
    const current = await redis.get(lockKey);
    if (current === lockToken) await redis.del(lockKey);
  }
});

// ============================================================
// READ ENDPOINTS
// ============================================================
api.get("/me", authMiddleware, async (req, res) => {
  const u = await getUser(req.user.addr);
  if (!u) return res.status(404).json({ error: "user not found" });
  const holdings = await getHoldings(req.user.addr);
  res.json({ user: { ...u, passwordHash: undefined }, holdings });
});

api.get("/health", async (req, res) => {
  res.json({ ok: true });
});

// ============================================================
// BOOT
// ============================================================
// Mount the router at /api so external requests like /api/health
// reach the same handlers that previously lived at the root.
app.use("/api", api);

app.listen(PORT, () => {
  console.log(`[vpump] REST API listening on :${PORT}`);
});
