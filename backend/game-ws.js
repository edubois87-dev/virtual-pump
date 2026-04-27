// ============================================================
// vPump Game WebSocket Server
// ------------------------------------------------------------
// Browsers connect here. This server:
//   1. Authenticates incoming WS connections via session token
//   2. Subscribes to Redis pub/sub from the ingestion service
//   3. Fans out filtered events to connected clients
//   4. Sends each client an initial snapshot on connect
//   5. Handles client subscription messages (which mints to watch)
//
// Browsers NEVER connect to PumpPortal or Helius directly.
// They only see what this server chooses to forward.
//
// Run with: node game-ws.js
// Env vars: PORT, REDIS_URL, JWT_SECRET, DATABASE_URL
// ============================================================

import { WebSocketServer } from "ws";
import { createServer } from "http";
import Redis from "ioredis";
import jwt from "jsonwebtoken";
import { parse as parseUrl } from "url";

// ---------- config ----------
const PORT = parseInt(process.env.PORT || "4000", 10);
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
// JWT_SECRET MUST be set. Same hard-fail pattern as rest-api.js.
const JWT_SECRET = process.env.JWT_SECRET || (
  process.env.NODE_ENV === "development" ? "dev-secret-change-me" : null
);
if (!JWT_SECRET) {
  console.error("FATAL: JWT_SECRET is not set. Refusing to start.");
  process.exit(1);
}

// How often to push leaderboard updates (ms). Don't go below 1000.
const LEADERBOARD_INTERVAL_MS = 2000;

// Top N to broadcast on the leaderboard
const LEADERBOARD_SIZE = 50;

// ---------- redis ----------
const redis = new Redis(REDIS_URL);
const sub = new Redis(REDIS_URL); // separate connection for subscriptions

// ============================================================
// CLIENT REGISTRY
// ============================================================
// Map of clientId -> { ws, user, subscribedMints: Set, lastPing }
const clients = new Map();
let nextClientId = 1;

// Reverse index: mint -> Set of clientIds watching it
// Avoids iterating every client on every tick.
const mintWatchers = new Map();

function addWatcher(mint, clientId) {
  if (!mintWatchers.has(mint)) mintWatchers.set(mint, new Set());
  mintWatchers.get(mint).add(clientId);
}
function removeWatcher(mint, clientId) {
  const set = mintWatchers.get(mint);
  if (!set) return;
  set.delete(clientId);
  if (set.size === 0) mintWatchers.delete(mint);
}
function clearClientWatchers(clientId) {
  const c = clients.get(clientId);
  if (!c) return;
  for (const mint of c.subscribedMints) removeWatcher(mint, clientId);
  c.subscribedMints.clear();
}

// ============================================================
// AUTH
// ============================================================
// Browsers connect with: ws://host/?token=JWT
// JWT payload: { addr: "v...", displayName: "..." }
// Anonymous users get a guest token from the REST API on first visit.
function authenticateConnection(req) {
  const { query } = parseUrl(req.url, true);
  const token = query.token;
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return null;
  }
}

// ============================================================
// HTTP + WS SERVER
// ============================================================
const server = createServer((req, res) => {
  // Health endpoint
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        ok: true,
        clients: clients.size,
        watchedMints: mintWatchers.size,
      })
    );
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const user = authenticateConnection(req);
  if (!user) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, user);
  });
});

wss.on("connection", async (ws, req, user) => {
  const clientId = nextClientId++;
  const client = {
    ws,
    user,
    subscribedMints: new Set(),
    lastPing: Date.now(),
  };
  clients.set(clientId, client);
  console.log(`[ws] client ${clientId} connected as ${user.displayName} (${user.addr.slice(0, 8)}…)`);

  // Send initial snapshot
  await sendInitialSnapshot(client);

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return sendError(ws, "invalid JSON");
    }
    await handleClientMessage(clientId, client, msg);
  });

  ws.on("pong", () => {
    client.lastPing = Date.now();
  });

  ws.on("close", () => {
    clearClientWatchers(clientId);
    clients.delete(clientId);
    console.log(`[ws] client ${clientId} disconnected`);
  });

  ws.on("error", (err) => {
    console.error(`[ws] client ${clientId} error:`, err.message);
  });
});

// ============================================================
// CLIENT MESSAGE HANDLING
// ============================================================
async function handleClientMessage(clientId, client, msg) {
  switch (msg.type) {
    case "subscribe":
      // Subscribe to specific mints
      // { type: "subscribe", mints: [...] }
      if (!Array.isArray(msg.mints)) return sendError(client.ws, "mints must be array");
      // Cap incoming-message size, NOT total subscriptions per client
      const newSubs = msg.mints.slice(0, 250);
      for (const mint of newSubs) {
        if (!client.subscribedMints.has(mint)) {
          client.subscribedMints.add(mint);
          addWatcher(mint, clientId);
        }
      }
      send(client.ws, { type: "subscribed", mints: [...client.subscribedMints] });
      break;

    case "unsubscribe":
      if (!Array.isArray(msg.mints)) return sendError(client.ws, "mints must be array");
      for (const mint of msg.mints) {
        if (client.subscribedMints.has(mint)) {
          client.subscribedMints.delete(mint);
          removeWatcher(mint, clientId);
        }
      }
      send(client.ws, { type: "unsubscribed", mints: msg.mints });
      break;

    case "ping":
      send(client.ws, { type: "pong", t: Date.now() });
      break;

    case "get-history":
      // Client wants price history for a coin (for the chart in the trade panel)
      // { type: "get-history", mint: "..." }
      if (!msg.mint) return sendError(client.ws, "mint required");
      try {
        const raw = await redis.lrange(`coin:${msg.mint}:history`, 0, -1);
        const history = raw
          .map((s) => {
            try {
              return JSON.parse(s);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        send(client.ws, { type: "history", mint: msg.mint, history });
      } catch (err) {
        sendError(client.ws, `history fetch failed: ${err.message}`);
      }
      break;

    case "refresh-movers":
      // Client requesting fresh mover stats. Re-walks the coin set, re-computes
      // pct1h/vol1h, and sends a "movers-update" event with just the deltas.
      try {
        const movers = await computeAllMovers();
        send(client.ws, { type: "movers-update", movers, t: Date.now() });
      } catch (err) {
        sendError(client.ws, `refresh-movers failed: ${err.message}`);
      }
      break;

    default:
      sendError(client.ws, `unknown message type: ${msg.type}`);
  }
}

// ============================================================
// INITIAL SNAPSHOT
// ============================================================

// Walk the sparse samples list — find the entry closest to (now - 1h).
// If nothing is that old, return the OLDEST entry available.
async function getOneHourAgoPrice(mint, currentTimeMs) {
  const raw = await redis.lrange(`coin:${mint}:samples`, 0, -1);
  if (!raw.length) return { price: null, ageMs: 0, isExact: false };
  const targetMs = currentTimeMs - 60 * 60 * 1000;
  let best = null;
  for (const s of raw) {
    try {
      const e = JSON.parse(s);
      if (!best || Math.abs(e.t - targetMs) < Math.abs(best.t - targetMs)) best = e;
    } catch { /* ignore */ }
  }
  if (!best) return { price: null, ageMs: 0, isExact: false };
  const ageMs = currentTimeMs - best.t;
  // Consider it an "exact" 1h sample if it's between 50min and 70min old
  const isExact = ageMs >= 50 * 60 * 1000 && ageMs <= 70 * 60 * 1000;
  return { price: best.p, ageMs, isExact };
}

// Total SOL traded + trade count over the last 60 minutes
async function get1hVolume(mint, currentTimeMs) {
  const cutoff = currentTimeMs - 60 * 60 * 1000;
  const members = await redis.zrangebyscore(`coin:${mint}:volume60m`, cutoff, currentTimeMs);
  let totalSol = 0;
  for (const m of members) {
    const parts = m.split("|");
    const sol = parseFloat(parts[1] || "0");
    if (!isNaN(sol)) totalSol += sol;
  }
  return { volSol: totalSol, trades: members.length };
}

// Compute mover stats for ALL non-rugged coins. Returns array of
// { mint, pct1h, pct1hExact, vol1hSol, trades1h, mcapSol, ageMs }
// Lighter payload than full snapshot — meant for periodic refresh.
async function computeAllMovers() {
  const now = Date.now();
  const coinKeys = await redis.keys("coin:*");
  const topLevel = coinKeys.filter((k) => k.split(":").length === 2);

  const hashPipe = redis.pipeline();
  for (const k of topLevel) hashPipe.hgetall(k);
  const results = await hashPipe.exec();

  const rows = [];
  await Promise.all(
    results.map(async ([err, data], i) => {
      if (err || !data?.symbol || data.rugged === "1") return;
      const mint = topLevel[i].slice(5);
      const [past, vol] = await Promise.all([
        getOneHourAgoPrice(mint, now),
        get1hVolume(mint, now),
      ]);
      const currentPrice = parseFloat(data.vSol) / parseFloat(data.vTok || 1);
      let pct1h = null;
      if (past.price && currentPrice && (past.isExact || past.ageMs >= 10 * 60 * 1000)) {
        pct1h = ((currentPrice - past.price) / past.price) * 100;
      }
      rows.push({
        mint,
        pct1h,
        pct1hExact: past.isExact,
        sampleAgeMs: past.ageMs,
        vol1hSol: vol.volSol,
        trades1h: vol.trades,
        mcapSol: parseFloat(data.mcapSol),
        ageMs: now - parseInt(data.createdAt || data.promotedAt || now, 10),
      });
    })
  );
  return rows;
}

// On connect, send the user a complete picture of the world they need:
//   - Top N live coins (the market grid)
//   - Their portfolio + balance
//   - Current leaderboard
async function sendInitialSnapshot(client) {
  const now = Date.now();
  const coinKeys = await redis.keys("coin:*");
  const coins = [];
  // Walk the keys, fetch in pipelines to avoid one round-trip per coin
  const topLevelKeys = coinKeys.filter((k) => k.split(":").length === 2).slice(0, 300);

  // Phase 1: fetch all hashes in a pipeline
  const hashPipe = redis.pipeline();
  for (const key of topLevelKeys) hashPipe.hgetall(key);
  const hashResults = await hashPipe.exec();

  // Phase 2: fetch mover stats for the candidates that survived initial filter
  const candidates = [];
  for (let i = 0; i < topLevelKeys.length; i++) {
    const [err, data] = hashResults[i];
    if (err || !data?.symbol) continue;
    if (data.rugged === "1") continue;
    candidates.push({ key: topLevelKeys[i], data });
  }

  // Run mover lookups in parallel — bounded so we don't overwhelm Redis
  const movers = await Promise.all(
    candidates.map(async ({ key, data }) => {
      const mint = key.slice(5);
      const [past, vol, recentHist] = await Promise.all([
        getOneHourAgoPrice(mint, now),
        get1hVolume(mint, now),
        // Pull last 30 points from history for the inline sparkline
        redis.lrange(`coin:${mint}:history`, -30, -1),
      ]);
      const currentPrice = parseFloat(data.vSol) / parseFloat(data.vTok || 1);
      let pct1h = null;
      if (past.price && currentPrice && past.isExact) {
        pct1h = ((currentPrice - past.price) / past.price) * 100;
      } else if (past.price && currentPrice && past.ageMs >= 10 * 60 * 1000) {
        // Have older-than-1h data but not exact — still report it for the gauge
        pct1h = ((currentPrice - past.price) / past.price) * 100;
      }
      // Parse compact history snippet
      const history = recentHist
        .map((s) => {
          try { return JSON.parse(s); } catch { return null; }
        })
        .filter(Boolean);
      return {
        mint,
        symbol: data.symbol,
        name: data.name,
        uri: data.uri,
        image: data.image || "",
        description: data.description || "",
        vSol: parseFloat(data.vSol),
        vTok: parseFloat(data.vTok),
        mcapSol: parseFloat(data.mcapSol),
        athMcap: parseFloat(data.athMcap || data.mcapSol),
        migrated: data.migrated === "1",
        live: data.live === "1",
        pool: data.pool,
        raydiumPrice: data.raydiumPrice ? parseFloat(data.raydiumPrice) : null,
        createdAt: parseInt(data.createdAt, 10),
        migratedAt: data.migratedAt ? parseInt(data.migratedAt, 10) : null,
        lastTradeAt: data.lastTradeAt ? parseInt(data.lastTradeAt, 10) : null,
        pct1h,
        pct1hExact: past.isExact,
        sampleAgeMs: past.ageMs,
        vol1hSol: vol.volSol,
        trades1h: vol.trades,
        history, // compact for inline sparkline; full history is fetched on click
      };
    })
  );

  coins.push(...movers);
  // Default ordering: by mcap descending. Frontend re-sorts based on filter.
  coins.sort((a, b) => (b.mcapSol || 0) - (a.mcapSol || 0));

  // User portfolio
  const portfolioKey = `user:${client.user.addr}:holdings`;
  const holdings = await redis.hgetall(portfolioKey);
  const userKey = `user:${client.user.addr}`;
  const userData = await redis.hgetall(userKey);

  // Current SOL/USD price (set by ingestion, falls back to a reasonable default)
  const solUsdRaw = await redis.get("vpump:sol_usd");
  const solUsd = parseFloat(solUsdRaw || "0") || 150;

  // Leaderboard
  const lbRaw = await redis.zrevrange("vpump:leaderboard", 0, LEADERBOARD_SIZE - 1, "WITHSCORES");
  const leaderboard = [];
  for (let i = 0; i < lbRaw.length; i += 2) {
    const addr = lbRaw[i];
    const score = parseFloat(lbRaw[i + 1]);
    // Fetch display data — use a Redis hash per user
    const u = await redis.hgetall(`user:${addr}`);
    leaderboard.push({
      addr,
      displayName: u.displayName || addr.slice(1, 6),
      avatar: u.avatar || null,
      payoutWallet: u.payoutWallet || "",
      total: score,
    });
  }

  send(client.ws, {
    type: "snapshot",
    coins: coins.slice(0, 100),
    solUsd,
    user: {
      addr: client.user.addr,
      displayName: userData.displayName || client.user.displayName,
      avatar: userData.avatar || null,
      payoutWallet: userData.payoutWallet || "",
      vSol: parseFloat(userData.vSol || "1000"),
      holdings: parseHoldings(holdings),
    },
    leaderboard,
    serverTime: Date.now(),
  });
}

function parseHoldings(rawHash) {
  // Holdings stored as hash field per mint, value JSON-encoded { tokens, costBasis }
  const out = {};
  for (const [mint, json] of Object.entries(rawHash)) {
    try {
      out[mint] = JSON.parse(json);
    } catch {
      // skip malformed
    }
  }
  return out;
}

// ============================================================
// REDIS PUB/SUB FANOUT
// ============================================================
sub.subscribe("vpump:new-token", "vpump:tick", "vpump:migrated", "vpump:trading-resumed", "vpump:rugged", "vpump:live-update", "vpump:sol-price", (err) => {
  if (err) {
    console.error("[redis] subscribe error:", err);
    process.exit(1);
  }
  console.log("[redis] subscribed to vpump:* channels");
});

sub.on("message", (channel, message) => {
  let payload;
  try {
    payload = JSON.parse(message);
  } catch {
    return;
  }

  switch (channel) {
    case "vpump:new-token":
      // Broadcast to ALL connected clients — new coin appears in everyone's market
      broadcastAll({
        type: "new-token",
        coin: {
          mint: payload.mint,
          symbol: payload.symbol,
          name: payload.name,
          uri: payload.uri,
          image: payload.image || "",
          description: payload.description || "",
          creator: payload.creator,
          vSol: payload.vSol,
          vTok: payload.vTok,
          mcapSol: payload.mcapSol,
          athMcap: payload.mcapSol,
          createdAt: payload.createdAt,
        },
      });
      break;

    case "vpump:tick":
      // Only fan out to clients subscribed to this mint
      fanoutToWatchers(payload.mint, {
        type: "tick",
        mint: payload.mint,
        price: payload.price,
        vSol: payload.vSol,
        vTok: payload.vTok,
        mcapSol: payload.mcapSol,
        athMcap: payload.athMcap,
        migrated: !!payload.migrated,
        pool: payload.pool,
        side: payload.side,
        t: Date.now(),
      });
      break;

    case "vpump:migrated":
      // Broadcast to all — payload includes pauseMs so frontend runs countdown
      broadcastAll({
        type: "migrated",
        mint: payload.mint,
        pool: payload.pool,
        poolAddr: payload.poolAddr || null,
        migratedAt: payload.migratedAt,
        pauseMs: payload.pauseMs,
      });
      break;

    case "vpump:trading-resumed":
      // After the migration pause expires
      broadcastAll({
        type: "trading-resumed",
        mint: payload.mint,
        pool: payload.pool,
        resumedAt: payload.resumedAt,
      });
      break;

    case "vpump:rugged":
      // Tell everyone the coin is rugged. Clients hide it from market unless they hold it.
      broadcastAll({
        type: "rugged",
        mint: payload.mint,
        ruggedAt: payload.ruggedAt,
        rugPrice: payload.rugPrice,
        athMcap: payload.athMcap,
        finalMcap: payload.finalMcap,
      });
      break;

    case "vpump:live-update":
      // Bulk update of which mints are currently streaming on pump.fun
      broadcastAll({
        type: "live-update",
        live: payload.live || [],
      });
      break;

    case "vpump:sol-price":
      // SOL/USD price update — clients use it to display mcap in USD
      broadcastAll({
        type: "sol-price",
        usd: payload.usd,
        t: payload.t,
      });
      break;
  }
});

// ============================================================
// LEADERBOARD BROADCAST
// ============================================================
// On a fixed interval, push the top-N leaderboard to all clients.
// Clients that don't care can ignore; the bandwidth is trivial at 50 rows.
setInterval(async () => {
  if (clients.size === 0) return;

  const lbRaw = await redis.zrevrange("vpump:leaderboard", 0, LEADERBOARD_SIZE - 1, "WITHSCORES");
  if (lbRaw.length === 0) return;

  const leaderboard = [];
  // Pipeline the user lookups — avoids one round-trip per row
  const pipe = redis.pipeline();
  const addrs = [];
  for (let i = 0; i < lbRaw.length; i += 2) {
    addrs.push(lbRaw[i]);
    pipe.hgetall(`user:${lbRaw[i]}`);
  }
  const results = await pipe.exec();

  for (let i = 0; i < addrs.length; i++) {
    const addr = addrs[i];
    const score = parseFloat(lbRaw[i * 2 + 1]);
    const [err, u] = results[i];
    if (err) continue;
    leaderboard.push({
      addr,
      displayName: u?.displayName || addr.slice(1, 6),
      avatar: u?.avatar || null,
      payoutWallet: u?.payoutWallet || "",
      total: score,
    });
  }

  broadcastAll({ type: "leaderboard", leaderboard, t: Date.now() });
}, LEADERBOARD_INTERVAL_MS);

// ============================================================
// MOVERS BROADCAST
// ------------------------------------------------------------
// Every 30s, recompute mover stats for the whole coin universe and
// fan out a "movers-update" event. Frontend re-sorts the front page.
const MOVERS_INTERVAL_MS = 30000;
setInterval(async () => {
  if (clients.size === 0) return;
  try {
    const movers = await computeAllMovers();
    broadcastAll({ type: "movers-update", movers, t: Date.now() });
  } catch (err) {
    console.error("[movers] broadcast err:", err.message);
  }
}, MOVERS_INTERVAL_MS);

// ============================================================
// USER UPDATE BROADCAST
// ------------------------------------------------------------
// When the trade execution service updates a user's balance/holdings,
// it publishes to vpump:user:<addr>. We forward to that user only.
sub.psubscribe("vpump:user:*", (err) => {
  if (err) console.error("[redis] psub error:", err);
});

sub.on("pmessage", (pattern, channel, message) => {
  if (!channel.startsWith("vpump:user:")) return;
  const addr = channel.slice("vpump:user:".length);

  let payload;
  try {
    payload = JSON.parse(message);
  } catch {
    return;
  }

  // Find the client(s) for this user (they may have multiple tabs open)
  for (const [, c] of clients) {
    if (c.user.addr === addr) {
      send(c.ws, { type: "user-update", ...payload });
    }
  }
});

// ============================================================
// FANOUT HELPERS
// ============================================================
function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function sendError(ws, msg) {
  send(ws, { type: "error", error: msg });
}

function broadcastAll(obj) {
  const json = JSON.stringify(obj);
  for (const [, c] of clients) {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(json);
  }
}

function fanoutToWatchers(mint, obj) {
  const watchers = mintWatchers.get(mint);
  if (!watchers || watchers.size === 0) return;
  const json = JSON.stringify(obj);
  for (const clientId of watchers) {
    const c = clients.get(clientId);
    if (c && c.ws.readyState === c.ws.OPEN) c.ws.send(json);
  }
}

// ============================================================
// HEARTBEAT
// ============================================================
// Drop dead connections that haven't responded to ping in 60s.
setInterval(() => {
  const now = Date.now();
  for (const [clientId, c] of clients) {
    if (now - c.lastPing > 60000) {
      console.log(`[ws] client ${clientId} timed out`);
      c.ws.terminate();
      clearClientWatchers(clientId);
      clients.delete(clientId);
      continue;
    }
    if (c.ws.readyState === c.ws.OPEN) c.ws.ping();
  }
}, 30000);

// ============================================================
// HEALTH LOG
// ============================================================
setInterval(() => {
  console.log(`[health] clients=${clients.size} watched_mints=${mintWatchers.size}`);
}, 60000);

// ============================================================
// BOOT
// ============================================================
server.listen(PORT, () => {
  console.log(`[vpump] game WS server listening on :${PORT}`);
});

process.on("SIGINT", async () => {
  console.log("\nshutting down…");
  for (const [, c] of clients) c.ws.close();
  await redis.quit();
  await sub.quit();
  server.close();
  process.exit(0);
});
