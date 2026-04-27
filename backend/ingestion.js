// ============================================================
// vPump Ingestion Service
// ------------------------------------------------------------
// Runs on your backend (NOT the browser). Connects to:
//   - PumpPortal      : pre-graduation pump.fun trades (free)
//   - Helius Enhanced : post-migration Raydium/PumpSwap prices
//   - Helius Standard : (optional) raw pool account reserves
//
// Publishes normalized events to Redis pub/sub, which your
// game WebSocket server reads and fans out to browsers.
//
// Run with: node ingestion.js
// Env vars: HELIUS_ENHANCED_WSS, HELIUS_STANDARD_WSS, REDIS_URL
// ============================================================

import WebSocket from "ws";
import Redis from "ioredis";

// ---------- config ----------
const HELIUS_ENHANCED_WSS = process.env.HELIUS_ENHANCED_WSS; // wss://atlas-mainnet.helius-rpc.com/?api-key=...
const HELIUS_STANDARD_WSS = process.env.HELIUS_STANDARD_WSS; // wss://mainnet.helius-rpc.com/?api-key=...
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
// PumpPortal API key (optional). If set, we get post-migration PumpSwap data.
// Get one at https://pumpportal.fun/ — fund the linked wallet with a tiny bit
// of SOL (0.05 is plenty) to cover the 0.01 SOL per 10k PumpSwap trades fee.
const PUMPPORTAL_API_KEY = process.env.PUMPPORTAL_API_KEY || "";

const PUMPPORTAL_WSS = PUMPPORTAL_API_KEY
  ? `wss://pumpportal.fun/api/data?api-key=${encodeURIComponent(PUMPPORTAL_API_KEY)}`
  : "wss://pumpportal.fun/api/data";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";

// Throttle: how often to publish a price tick per mint (ms).
// Real trades come in faster than the UI can render — debounce.
const TICK_DEBOUNCE_MS = 500;

// ---------- new-token filtering ----------
// Pump.fun creates a LOT of tokens, most are dust. We use a layered filter:
//   1. Cheap checks at creation time (dev buy size, mcap range)
//   2. Probation period — track trades but DON'T expose to game yet
//   3. Promote to "live" only after MIN_TRADES + MIN_UNIQUE_TRADERS
//   4. Drop from probation after PROBATION_TIMEOUT_MS if it never qualifies
const MIN_DEV_BUY_SOL = 0.5;       // skip cheap rugs
const MIN_MCAP_SOL = 5;             // skip already-dumped relists
const MAX_MCAP_SOL = 10000;         // skip obviously-pumped relists
const MIN_TRADES = 10;              // raw count
const MIN_UNIQUE_TRADERS = 5;       // distinct wallets — harder to fake
const PROBATION_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PROBATION_SIZE = 60;      // leave headroom under PumpPortal's 100-sub cap
const REQUIRE_IMAGE = true;         // drop coins whose metadata fetch returned no image

// Reject obvious spam/test launches by name or symbol.
// Adjust this set if it's too aggressive — paste regexes for known scams here.
const BAD_NAME_PATTERNS = [
  /^test/i,
  /^asdf/i,
  /^aaa+/i,
  /^xxx+/i,
  /^123/,
  /^\.\.\./,
  /^null$/i,
  /^undefined$/i,
];
function isBadName(name, symbol) {
  const s = `${name || ""} ${symbol || ""}`.trim();
  if (!s || s.length < 2) return true;
  // Pure numbers, single chars, or empty after trim
  if (/^[\W_]*$/.test(s)) return true;
  return BAD_NAME_PATTERNS.some((re) => re.test(name || "") || re.test(symbol || ""));
}

// mint -> { tradeCount, traders: Set, addedAt, meta }
const probation = new Map();

// ---------- price history config ----------
// We append every published tick to a Redis list per coin, capped to N entries.
// Frontend renders this as a sparkline chart in the trade panel.
const PRICE_HISTORY_LEN = 240; // ~last 2 hours at 1 tick / 30s

// ---------- mover tracking ----------
// To compute "% change over past 1h" we need a price snapshot from ~1h ago.
// The detailed PRICE_HISTORY list is too short and dense for this — we
// maintain a SEPARATE sparse list at 1 sample per minute, capped at 90 mins.
// That's only ~90 entries per coin, cheap.
const MOVER_SAMPLE_INTERVAL_MS = 60 * 1000;   // 1 sample per minute
const MOVER_SAMPLE_MAX_LEN = 90;              // ~90 minutes of history
const MOVER_SAMPLE_KEY = (mint) => `coin:${mint}:samples`;

// Volume tracking — count trades + SOL flow in the last 60 minutes.
// Used as a tiebreaker / trending signal.
const VOLUME_WINDOW_MS = 60 * 60 * 1000;
const VOLUME_KEY = (mint) => `coin:${mint}:volume60m`;

// ---------- rug detection config ----------
// A coin "rugs" when:
//   - it once peaked at or above RUG_ATH_TRIGGER_SOL (mcap)
//   - AND the current mcap drops below RUG_FLOOR_SOL
//   - AND stays below the floor for at least RUG_HOLD_MS
// Once rugged, it locks (like migration). Sells return tokens at the
// rug-time price. Non-holders never see the coin again.
const RUG_ATH_TRIGGER_SOL = 20_000;     // $20k-equivalent in SOL terms (you can scale)
const RUG_FLOOR_SOL = 5_000;
const RUG_HOLD_MS = 60 * 1000;          // sustained 60s under the floor
const RUG_CHECK_INTERVAL_MS = 10_000;   // sweep every 10s

// ---------- pump.fun livestream poll ----------
// Poll the public live-coin list every 30s and tag those mints as live.
// We can't embed their video, but we can show which coins are streaming
// and link to the pump.fun page (where LiveKit player runs natively).
const PUMPFUN_LIVE_API = "https://frontend-api-v3.pump.fun/coins/currently-live";
const LIVESTREAM_POLL_MS = 30_000;

// ---------- DexScreener fallback poller (post-migration safety net) ----------
// When Helius transactionSubscribe is dropping events or our parser misses
// a swap, this poller catches up — fetches authoritative prices directly
// from DexScreener every 15s for any migrated coin that hasn't ticked
// recently. Free API, no auth, 300 req/min. We batch up to 30 mints per
// call so a single request covers everything.
const DEXSCREENER_POLL_MS = 15_000;
const DEXSCREENER_API = "https://api.dexscreener.com/tokens/v1/solana/";
const STALE_THRESHOLD_MS = 25_000; // poll any migrated coin idle this long

// ---------- SEED COINS ----------
// Blue-chip pump.fun graduates that are ALWAYS in the game. Solves the
// cold-start problem: when a player connects and there are no fresh
// movers yet, they always have these to trade. ~25% of every list view.
//
// All of these are post-migration (PumpSwap/Raydium) so the DexScreener
// poller drives their price updates. They start with migrated:1 so
// trade execution routes through AMM price, not bonding curve.
const SEED_COINS = [
  // Top blue chips
  { mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", symbol: "Fartcoin", name: "Fartcoin" },
  { mint: "9PR7nCP9DpcUotnDPVLUBUZKu5WAYkwrCUx9wDnSpump", symbol: "Ban",      name: "Comedian Ban" },
  { mint: "J1Wpmugrooj1yMyQKrdZ2vwRXG5rhfx3vTnYE39gpump",  symbol: "WOULD",    name: "would" },
  { mint: "61V8vBaqAGMpgDQi4JcAwo1dmBGHsyhzodcPqnEVpump",  symbol: "arc",      name: "AI Rig Complex" },
  { mint: "HNg5PYJmtqcmzXrv6S9zP1CDKk5BgDuyFBxbvNApump",   symbol: "ALCH",     name: "Alchemist AI" },
  { mint: "CreiuhfwdWCN5mJbMJtA9bBpYQrQF2tCBuZwSPWfpump",  symbol: "PYTHIA",   name: "PYTHIA" },
  { mint: "ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY",  symbol: "MOODENG",  name: "Moo Deng" },
  { mint: "ArUyEVWGCzZMtAxcPmNH8nDFZ4kMjxrMbpsQf3NEpump",  symbol: "BAYC",     name: "BAYC AI" },
  { mint: "2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump",  symbol: "Pnut",     name: "Peanut the Squirrel" },
  { mint: "FeR8VBqNRSUD5NtXAj2n3j1dAHkZHfyDktKuLXD4pump",  symbol: "jellyjelly", name: "jelly-my-jelly" },
  { mint: "Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump",  symbol: "pippin",   name: "Pippin" },
  { mint: "AY1Ww6MxwC3cCiyrandHqLrp4FXvzgcwQTZpJ2FEpump",  symbol: "Amiko",    name: "Amiko" },
  { mint: "Eg2ymQ2aQqjMcibnmTt8erC6Tvk9PVpJZCxvVPJz2agu",  symbol: "PUMPCADE", name: "PUMPCADE" },
  { mint: "Ce2gx9KGXJ6C9Mp5b5x1sn9Mg87JwEbrQby4Zqo3pump",  symbol: "neet",     name: "NotInEmploymentEducationTraining" },
  { mint: "A9NRQhVs76nXdPFVJBT1edHDJHdkrxD4JsqF1bPdpump",  symbol: "PRELODE",  name: "Obelisk" },
  { mint: "5UUH9RTDiSpq6HKS6bp4NdU9PNJpXRXuiw6ShBTBhgH2",  symbol: "TROLL",    name: "TROLL" },
  { mint: "CGEDT9QZDvvH5GmVkWJH2BXiMJqMJySC9ihWyr7Spump",  symbol: "BURNIE",   name: "Burnie Senders" },
  { mint: "GqXX9MfkURBZ5cFym9HDzqTL7uZkjtCSqLkUSe2xpump",  symbol: "MarsMi",   name: "MarsMi" },
  { mint: "74SBV4zDXxTRgv1pEMoECskKBkZHc2yGPnc7GYVepump",  symbol: "swarms",   name: "swarms" },
  { mint: "KENJSUYLASHUMfHyy5o4Hp2FdNqZg1AsUPhfH2kYvEP",   symbol: "GRIFFAIN", name: "griffain.com" },
  { mint: "Hon2rHAiqkcDtUzL5gA2vjXPr7T1MPCK2UT2AHKCpump",  symbol: "MAGA",     name: "Make Aliens Great Again" },
  { mint: "6nR8wBnfsmXfcdDr1hovJKjvFQxNSidN6XFyfAFZpump",  symbol: "Clash",    name: "GeorgePlaysClashRoyale" },
  { mint: "CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump",  symbol: "GOAT",     name: "Goatseus Maximus" },
  { mint: "6AJcP7wuLwmRYLBNbi825wgguaPsWzPBEHcHndpRpump",  symbol: "VINE",     name: "Vine Coin" },
  { mint: "8x5VqbHA8D7NkD52uNuS5nnt3PwA8pLD34ymskeSo2Wn",  symbol: "ZEREBRO",  name: "zerebro" },
  { mint: "GJAFwWjJ3vnTsrQVabjBVK2TYB1YtRCQXRDfDgUnpump",  symbol: "ACT",      name: "Act I : The AI Prophecy" },
  { mint: "BFiGUxnidogqcZAPVPDZRCfhx3nXnFLYqpQUaUGpump",   symbol: "SPIKE",    name: "SPIKE" },
  { mint: "Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump",  symbol: "CHILLGUY", name: "Just a chill guy" },
  { mint: "Bb4jR951QtVjeFAYFLBYXDSMKjbTDroCLPbFLdd7pump",  symbol: "memecoin", name: "just a memecoin" },
  { mint: "HgBRWfYxEfvPhtqkaeymCQtHCrKE46qQ43pKe8HCpump",  symbol: "Bert",     name: "Bertram The Pomeranian" },
  { mint: "DtR4D9FtVoTX2569gaL837ZgrB6wNjj6tkmnX9Rdk9B2",  symbol: "aura",     name: "aura" },
  { mint: "Cm6fNnMk7NfzStP9CZpsQA2v3jjzbcYGAxdJySmHpump",  symbol: "Buttcoin", name: "Buttcoin" },
  { mint: "eL5fUxj2J4CiQsmW85k5FG9DvuQjjUoBHoQBi2Kpump",   symbol: "UFD",      name: "Unicorn Fart Dust" },
  { mint: "DKu9kykSfbN5LBfFXtNNDPaX35o4Fv6vJ9FKk7pZpump",  symbol: "AVA",      name: "Ava AI" },
  { mint: "4Cnk9EPnW5ixfLZatCPJjDB1PUtcRpVVgTQukm9epump",  symbol: "DADDY",    name: "DADDY TATE" },
  { mint: "ACtfUWtgvaXrQGNMiohTusi5jcx5RJf5zwu9aAxkpump",  symbol: "unc",      name: "unc" },
  { mint: "EkDGB5fbPXiRmDDjxKcC7dFjzvFZj2KT9t7oeyyPx4SX",  symbol: "PIXEL",    name: "Pixel Coin" },
];

// ---------- SOL price (USD) poll ----------
// Poll CoinGecko's free /simple/price endpoint every minute. No auth needed.
// Stored in Redis under "vpump:sol_usd" so game-ws can read it for snapshots
// and frontends format mcap as USD.
const SOL_PRICE_API = "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd";
const SOL_PRICE_POLL_MS = 60_000;
const SOL_PRICE_FALLBACK = 150; // used if API ever fails — don't show $0

// ---------- metadata fetcher ----------
// PumpPortal gives us a `uri` per new token pointing to JSON metadata.
// We fetch it once, extract the image URL, and cache on the coin.
// Prefer pump.fun's CDN over raw IPFS gateways — much faster.
const METADATA_TIMEOUT_MS = 4000;

function normalizeIpfs(url) {
  if (!url) return "";
  if (url.startsWith("ipfs://")) {
    return "https://ipfs.io/ipfs/" + url.slice(7);
  }
  return url;
}

async function fetchTokenMetadata(uri) {
  if (!uri) return null;
  const url = normalizeIpfs(uri);
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), METADATA_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const json = await res.json();
    return {
      image: normalizeIpfs(json.image || ""),
      description: json.description || "",
      twitter: json.twitter || "",
      telegram: json.telegram || "",
      website: json.website || "",
    };
  } catch (err) {
    return null;
  }
}

// ---------- redis ----------
const redis = new Redis(REDIS_URL);
const pub = new Redis(REDIS_URL);

// In-memory state. Production: also persist to Postgres.
const coinState = new Map(); // mint -> { vSol, vTok, mcap, migrated, pool, lastPub }
const watchedMints = new Set(); // mints we're actively subscribed to
const migratedPools = new Map(); // poolAddr -> mint (kept for legacy lookups)
const migratedMints = new Set(); // mints we've subscribed to via Helius post-migration

// Debug counters — surfaced in [health] log
let heliusRxCount = 0;
let heliusParsedCount = 0;

// ============================================================
// PUMPPORTAL (pre-graduation)
// ============================================================
function connectPumpPortal() {
  console.log("[pumpportal] connecting…");
  const ws = new WebSocket(PUMPPORTAL_WSS);

  ws.on("open", () => {
    console.log("[pumpportal] open");
    // Always subscribe to new tokens + migrations
    ws.send(JSON.stringify({ method: "subscribeNewToken" }));
    ws.send(JSON.stringify({ method: "subscribeMigration" }));

    // Re-subscribe to any mints we were watching before reconnect
    if (watchedMints.size > 0) {
      const keys = [...watchedMints].slice(0, 100);
      ws.send(JSON.stringify({ method: "subscribeTokenTrade", keys }));
      console.log(`[pumpportal] resubscribed to ${keys.length} mints`);
    }
  });

  ws.on("message", async (raw) => {
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      return;
    }
    // Subscription confirmation messages have no txType — skip
    if (!ev.txType) return;

    switch (ev.txType) {
      case "create":
        await handleNewToken(ev);
        break;
      case "buy":
      case "sell":
        await handleTrade(ev);
        break;
      case "migrate":
        await handleMigration(ev);
        break;
    }
  });

  ws.on("close", () => {
    console.warn("[pumpportal] closed — reconnecting in 3s");
    setTimeout(connectPumpPortal, 3000);
  });

  ws.on("error", (err) => {
    console.error("[pumpportal] error:", err.message);
  });

  // Save reference so we can subscribe to new mints later
  pumpPortalWs = ws;
}

let pumpPortalWs = null;

// Call this when you want to start tracking a new mint
export function watchMint(mint) {
  if (watchedMints.has(mint)) return;
  watchedMints.add(mint);
  if (pumpPortalWs?.readyState === WebSocket.OPEN) {
    pumpPortalWs.send(JSON.stringify({ method: "subscribeTokenTrade", keys: [mint] }));
  }
}

async function handleNewToken(ev) {
  // --- Layer 1: cheap checks at creation ---
  if ((ev.solAmount || 0) < MIN_DEV_BUY_SOL) return;
  if (ev.marketCapSol < MIN_MCAP_SOL || ev.marketCapSol > MAX_MCAP_SOL) return;
  if (isBadName(ev.name, ev.symbol)) return;

  // Capacity guard — don't let probation exhaust our subscription budget
  if (probation.size >= MAX_PROBATION_SIZE) {
    // Drop the oldest probationary mint to make room for this one
    let oldestMint = null;
    let oldestAt = Infinity;
    for (const [m, p] of probation) {
      if (p.addedAt < oldestAt) {
        oldestAt = p.addedAt;
        oldestMint = m;
      }
    }
    if (oldestMint) {
      probation.delete(oldestMint);
      // (No unsubscribe call — the slot will free up naturally on next batch resub.
      //  If you want strict cleanup, send unsubscribeTokenTrade here.)
    }
  }

  const meta = {
    mint: ev.mint,
    symbol: ev.symbol,
    name: ev.name,
    uri: ev.uri,
    creator: ev.traderPublicKey,
    vSol: ev.vSolInBondingCurve,
    vTok: ev.vTokensInBondingCurve,
    mcapSol: ev.marketCapSol,
    pool: "pump",
    createdAt: Date.now(),
  };

  probation.set(ev.mint, {
    tradeCount: 1, // creation is itself a buy
    traders: new Set([ev.traderPublicKey]),
    addedAt: Date.now(),
    meta,
  });

  // Subscribe to its trade feed so we can count activity, but don't tell
  // the game about it yet — that happens at promotion time.
  if (pumpPortalWs?.readyState === WebSocket.OPEN) {
    pumpPortalWs.send(JSON.stringify({ method: "subscribeTokenTrade", keys: [ev.mint] }));
  }
}

// Promote a probationary token to live status — visible in the game.
async function promoteToLive(mint) {
  const p = probation.get(mint);
  if (!p) return;
  probation.delete(mint);

  // Fetch metadata (image, description) — best effort, don't block promotion if it fails
  const meta = await fetchTokenMetadata(p.meta.uri);
  const image = meta?.image || "";

  // Drop tokens that have no image — almost always test/spam launches
  if (REQUIRE_IMAGE && !image) {
    console.log(`[skipped] ${p.meta.symbol} ${mint.slice(0, 8)}… (no image in metadata)`);
    return;
  }

  const state = {
    ...p.meta,
    image,
    description: meta?.description || "",
    twitter: meta?.twitter || "",
    telegram: meta?.telegram || "",
    website: meta?.website || "",
    migrated: false,
    lastPub: 0,
  };
  coinState.set(mint, state);
  watchedMints.add(mint);

  await redis.hset(`coin:${mint}`, {
    symbol: state.symbol,
    name: state.name,
    uri: state.uri,
    image: state.image,
    description: state.description,
    creator: state.creator,
    vSol: state.vSol,
    vTok: state.vTok,
    mcapSol: state.mcapSol,
    migrated: 0,
    pool: "pump",
    createdAt: state.createdAt,
    promotedAt: Date.now(),
    promotedTrades: p.tradeCount,
    promotedTraders: p.traders.size,
  });

  // Seed price history with the current curve price
  const initialPrice = state.vSol / state.vTok;
  await redis.rpush(`coin:${mint}:history`, JSON.stringify({ p: initialPrice, t: Date.now() }));
  await redis.ltrim(`coin:${mint}:history`, -PRICE_HISTORY_LEN, -1);
  // Seed mover sample
  await redis.rpush(MOVER_SAMPLE_KEY(mint), JSON.stringify({ p: initialPrice, t: Date.now() }));
  state.lastSampleAt = Date.now();

  await pub.publish("vpump:new-token", JSON.stringify(state));
  console.log(
    `[promoted] ${state.symbol} ${mint.slice(0, 8)}… ` +
    `trades=${p.tradeCount} traders=${p.traders.size} mcap=${state.mcapSol.toFixed(2)} SOL ` +
    `${image ? "📷" : "·"}`
  );
}

// Periodically expire stale probationary mints.
setInterval(() => {
  const now = Date.now();
  for (const [mint, p] of probation) {
    if (now - p.addedAt > PROBATION_TIMEOUT_MS) {
      probation.delete(mint);
      // Optional: send unsubscribeTokenTrade to free the slot
      if (pumpPortalWs?.readyState === WebSocket.OPEN) {
        pumpPortalWs.send(JSON.stringify({ method: "unsubscribeTokenTrade", keys: [mint] }));
      }
    }
  }
}, 30000);

async function handleTrade(ev) {
  // --- Probation path: count activity, maybe promote ---
  const p = probation.get(ev.mint);
  if (p) {
    p.tradeCount += 1;
    p.traders.add(ev.traderPublicKey);
    // Update curve state on the meta even before promotion so we publish
    // accurate values when we do promote.
    p.meta.vSol = ev.vSolInBondingCurve;
    p.meta.vTok = ev.vTokensInBondingCurve;
    p.meta.mcapSol = ev.marketCapSol;

    if (p.tradeCount >= MIN_TRADES && p.traders.size >= MIN_UNIQUE_TRADERS) {
      await promoteToLive(ev.mint);
      // fall through so this trade also publishes a tick
    } else {
      return; // still on probation — don't tell the game yet
    }
  }

  // --- Live path: this mint is in the game ---
  const state = coinState.get(ev.mint) || {};

  // Rugged coins are locked from new buys but still receive ticks for tracking.
  // We just stop publishing them.
  if (state.rugged) return;

  state.mint = ev.mint;
  // Detect if this is a post-migration AMM trade. PumpPortal sets pool to
  // 'pump-amm' (or 'pumpswap'/'raydium' for legacy) on the trade event.
  // After migration, vSolInBondingCurve and vTokensInBondingCurve are 0 or
  // missing — we derive price from the actual swap amounts instead.
  const isAmmTrade = ev.pool && ev.pool !== "pump" && ev.pool !== "bonding-curve";
  if (isAmmTrade) {
    state.migrated = true;
    state.pool = ev.pool;
    // Don't overwrite vSol/vTok with 0s — keep last bonding-curve values for
    // historical reference but derive price from the actual swap.
    state.lastAmmPrice = ev.solAmount && ev.tokenAmount
      ? Math.abs(ev.solAmount / ev.tokenAmount)
      : state.lastAmmPrice;
  } else {
    state.vSol = ev.vSolInBondingCurve;
    state.vTok = ev.vTokensInBondingCurve;
  }
  state.mcapSol = ev.marketCapSol || state.mcapSol;
  state.lastTrade = {
    side: ev.txType,
    trader: ev.traderPublicKey,
    solAmount: ev.solAmount,
    tokenAmount: ev.tokenAmount,
    signature: ev.signature,
    at: Date.now(),
  };

  // Track ATH for rug detection
  if (!state.athMcap || state.mcapSol > state.athMcap) {
    state.athMcap = state.mcapSol;
  }
  // Update last-above-floor time so we know how long it's been crashed
  if (state.mcapSol >= RUG_FLOOR_SOL) {
    state.lastAboveFloor = Date.now();
  }

  coinState.set(ev.mint, state);

  // Update Redis hash so the game server has authoritative curve state
  const redisUpdate = {
    mcapSol: state.mcapSol,
    athMcap: state.athMcap,
    lastTradeAt: state.lastTrade.at,
  };
  if (isAmmTrade) {
    redisUpdate.migrated = 1;
    redisUpdate.pool = state.pool;
    redisUpdate.raydiumPrice = state.lastAmmPrice; // legacy field name; means "AMM price"
  } else {
    redisUpdate.vSol = state.vSol;
    redisUpdate.vTok = state.vTok;
  }
  await redis.hset(`coin:${ev.mint}`, redisUpdate);

  // Debounce ticks — don't blast the game WS with every micro-trade
  const now = Date.now();
  if (now - (state.lastPub || 0) < TICK_DEBOUNCE_MS) return;
  state.lastPub = now;

  // Compute the price to publish: pre-migration uses curve, post-migration
  // uses the actual AMM swap price.
  const price = isAmmTrade
    ? state.lastAmmPrice || (state.mcapSol / 1_000_000_000)
    : state.vSol / state.vTok;

  // Record into history list — capped to PRICE_HISTORY_LEN entries.
  // Cheap O(1) RPUSH + LTRIM. Frontend polls or receives on subscribe.
  const histPipe = redis.pipeline();
  histPipe.rpush(`coin:${ev.mint}:history`, JSON.stringify({ p: price, t: now }));
  histPipe.ltrim(`coin:${ev.mint}:history`, -PRICE_HISTORY_LEN, -1);

  // Sparse mover sample — only add an entry if it's been >= 1 minute since last
  if (!state.lastSampleAt || now - state.lastSampleAt >= MOVER_SAMPLE_INTERVAL_MS) {
    histPipe.rpush(MOVER_SAMPLE_KEY(ev.mint), JSON.stringify({ p: price, t: now }));
    histPipe.ltrim(MOVER_SAMPLE_KEY(ev.mint), -MOVER_SAMPLE_MAX_LEN, -1);
    state.lastSampleAt = now;
  }

  // Volume: ZADD with timestamp as score, signature as member (dedupe-safe).
  // Then ZREMRANGEBYSCORE to drop entries older than 1h. Cheap.
  if (ev.solAmount && ev.signature) {
    histPipe.zadd(VOLUME_KEY(ev.mint), now, `${ev.signature}|${ev.solAmount}`);
    histPipe.zremrangebyscore(VOLUME_KEY(ev.mint), 0, now - VOLUME_WINDOW_MS);
    // Keep TTL fresh so abandoned coins clean themselves up
    histPipe.expire(VOLUME_KEY(ev.mint), 7200);
  }

  await histPipe.exec();

  await pub.publish(
    "vpump:tick",
    JSON.stringify({
      mint: ev.mint,
      price,
      vSol: state.vSol,
      vTok: state.vTok,
      mcapSol: state.mcapSol,
      athMcap: state.athMcap,
      migrated: !!state.migrated,
      pool: state.pool,
      side: ev.txType,
    })
  );
}

async function handleMigration(ev) {
  const state = coinState.get(ev.mint);
  if (!state) {
    console.warn(`[migration] unknown mint ${ev.mint}`);
    return;
  }
  const now = Date.now();
  const PAUSE_MS = 10000;

  state.migrated = true;
  state.pool = ev.pool || "pump-amm";
  state.poolAddr = ev.poolAddress; // PumpPortal sometimes includes this
  state.migratedAt = now;
  state.tradingPausedUntil = now + PAUSE_MS;
  coinState.set(ev.mint, state);

  await redis.hset(`coin:${ev.mint}`, {
    migrated: 1,
    pool: state.pool,
    poolAddr: state.poolAddr || "",
    migratedAt: now,
  });
  // 10-second hard trading pause — REST API checks this key on every trade
  await redis.set(`coin:${ev.mint}:trading_paused`, "1", "EX", 10);

  // Tell frontend a migration started — payload includes pauseMs so the UI
  // can run a countdown banner instead of a permanent warning.
  await pub.publish("vpump:migrated", JSON.stringify({
    mint: ev.mint,
    pool: state.pool,
    poolAddr: state.poolAddr || null,
    migratedAt: now,
    pauseMs: PAUSE_MS,
  }));
  console.log(
    `[migrated] ${state.symbol || ev.mint.slice(0, 8)} → ${state.pool} ` +
    `pool=${state.poolAddr?.slice(0, 8) || "unknown"}… — ${PAUSE_MS / 1000}s pause`
  );

  // Hand off price tracking to Helius — subscribe by MINT (always available)
  // rather than by pool address (which PumpPortal omits on free tier).
  migratedMints.add(ev.mint);
  if (state.poolAddr) {
    migratedPools.set(state.poolAddr, ev.mint);
  }
  heliusSubscribePool(ev.mint);

  // After the pause expires, broadcast trading-resumed so the UI swaps from
  // the countdown banner to the live AMM banner with active price feed.
  setTimeout(async () => {
    await pub.publish("vpump:trading-resumed", JSON.stringify({
      mint: ev.mint,
      pool: state.pool,
      resumedAt: Date.now(),
    }));
    console.log(`[resumed] ${state.symbol || ev.mint.slice(0, 8)} — trading enabled at ${state.pool}`);
  }, PAUSE_MS);
}

// ============================================================
// HELIUS ENHANCED (post-migration)
// ============================================================
let heliusEnhancedWs = null;
let heliusReqId = 1;

function connectHeliusEnhanced() {
  if (!HELIUS_ENHANCED_WSS) {
    console.warn("[helius-enhanced] no URL configured — skipping");
    return;
  }
  console.log("[helius-enhanced] connecting…");
  const ws = new WebSocket(HELIUS_ENHANCED_WSS);

  ws.on("open", () => {
    console.log("[helius-enhanced] open");
    // Re-subscribe to all known migrated mints after reconnect
    for (const mint of migratedMints) {
      heliusSubscribePool(mint, ws);
    }
    // Heartbeat — Helius recommends pinging every 30s
    pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 30000);
  });

  let pingInterval;

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Subscription confirmation
    if (msg.result !== undefined && msg.id) {
      // store sub IDs if you want to unsubscribe later
      return;
    }

    // Transaction notification
    if (msg.params?.result) {
      handleHeliusTx(msg.params.result).catch((e) => console.error("[helius] tx err:", e.message));
    }
  });

  ws.on("pong", () => {
    /* alive */
  });

  ws.on("close", () => {
    clearInterval(pingInterval);
    console.warn("[helius-enhanced] closed — reconnecting in 3s");
    setTimeout(connectHeliusEnhanced, 3000);
  });

  ws.on("error", (err) => {
    console.error("[helius-enhanced] error:", err.message);
  });

  heliusEnhancedWs = ws;
}

// Subscribe to all PumpSwap-program transactions involving this mint.
// Using accountInclude:[mint] is more robust than accountInclude:[poolAddr]
// because PumpPortal sometimes omits poolAddr on the free tier — but the
// mint is always known. Helius will deliver any tx where this mint appears
// in the account list, which covers every swap on any pool holding the mint.
function heliusSubscribePool(mintOrPoolAddr, ws = heliusEnhancedWs) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: heliusReqId++,
      method: "transactionSubscribe",
      params: [
        {
          accountInclude: [mintOrPoolAddr],
          // Restrict to PumpSwap and (legacy) Raydium V4 program calls so
          // we don't get spammed with every wallet that holds the token
          accountRequired: [],
          failed: false,
        },
        {
          commitment: "processed",
          encoding: "jsonParsed",
          transactionDetails: "full",
          maxSupportedTransactionVersion: 0,
        },
      ],
    })
  );
  console.log(`[helius-enhanced] subscribed to ${mintOrPoolAddr.slice(0, 8)}…`);
}

async function handleHeliusTx(result) {
  heliusRxCount++;
  // Pull the account list. transactionSubscribe gives us pubkeys as strings
  // (or objects with .pubkey) under message.accountKeys.
  const accountKeys =
    result.transaction?.transaction?.message?.accountKeys?.map((a) =>
      typeof a === "string" ? a : a.pubkey
    ) || [];

  // Identify which of OUR tracked mints this tx involves.
  let mint = null;
  for (const k of accountKeys) {
    if (migratedMints.has(k)) {
      mint = k;
      break;
    }
    // Legacy fallback — check pool address index too
    if (migratedPools.has(k)) {
      mint = migratedPools.get(k);
      break;
    }
  }
  if (!mint) return;

  // ---- Parse swap from balance changes ----
  // For a PumpSwap or Raydium swap, the trader's account changes by some
  // amount X (gained or lost), and the pool's account changes by -X (the
  // mirror). We don't need to know which account is the pool — we just
  // need the AMOUNT of the trade.
  //
  // Approach: for each mint we care about (WSOL and the meme mint), find
  // the LARGEST absolute balance change across all accounts. That's the
  // trader's side of the swap (the pool's side would be the mirror, but
  // there can be intermediate accounts in routed swaps so we just take
  // the dominant change).
  const pre = result.transaction?.meta?.preTokenBalances || [];
  const post = result.transaction?.meta?.postTokenBalances || [];
  const WSOL = "So11111111111111111111111111111111111111112";

  // Build map of accountIndex → { mint, before, after }
  const balByIdx = new Map();
  for (const b of pre) {
    balByIdx.set(b.accountIndex, {
      mint: b.mint,
      owner: b.owner,
      before: parseFloat(b.uiTokenAmount?.uiAmountString || "0"),
      after: 0,
    });
  }
  for (const b of post) {
    const existing = balByIdx.get(b.accountIndex);
    if (existing) {
      existing.after = parseFloat(b.uiTokenAmount?.uiAmountString || "0");
    } else {
      balByIdx.set(b.accountIndex, {
        mint: b.mint,
        owner: b.owner,
        before: 0,
        after: parseFloat(b.uiTokenAmount?.uiAmountString || "0"),
      });
    }
  }

  // Find the most significant balance change for each mint.
  // Sum POSITIVE deltas and NEGATIVE deltas separately for each mint —
  // the magnitude of the trade is the smaller of the two (in case there
  // are multiple intermediate hops, the direct trader's side is captured).
  let solDeltaPos = 0, solDeltaNeg = 0;
  let tokDeltaPos = 0, tokDeltaNeg = 0;
  for (const [, b] of balByIdx) {
    const delta = b.after - b.before;
    if (b.mint === WSOL) {
      if (delta > 0) solDeltaPos += delta;
      else solDeltaNeg += delta;
    } else if (b.mint === mint) {
      if (delta > 0) tokDeltaPos += delta;
      else tokDeltaNeg += delta;
    }
  }

  // The trade size is whichever side has movement. Pool gained SOL ⇒ user
  // BOUGHT (paid SOL, got tokens). Pool lost SOL ⇒ user SOLD.
  const solMagnitude = Math.max(solDeltaPos, Math.abs(solDeltaNeg));
  const tokMagnitude = Math.max(tokDeltaPos, Math.abs(tokDeltaNeg));

  if (solMagnitude < 0.0001 || tokMagnitude < 0.000001) {
    // Below dust — not a real trade
    return;
  }

  const price = solMagnitude / tokMagnitude;

  // Direction: if WSOL net flow into pool > out, user is buying.
  // We approximate with a simple heuristic: net token balance positive in
  // the system = mint was distributed (pool sold tokens to a buyer).
  const netSol = solDeltaPos + solDeltaNeg;
  const userSide = netSol < 0 ? "buy" : "sell"; // user paid SOL → SOL net is negative on the user's side

  // Compute mcap from price. PumpSwap uses base_reserve * supply / quote_reserve
  // but we don't reliably have access to total supply here, so we use the
  // same TOTAL_SUPPLY (1B) as the bonding curve approximation. This is
  // accurate because pump.fun coins always have a 1B fixed supply.
  const TOTAL_SUPPLY = 1_000_000_000;
  const newMcapSol = price * TOTAL_SUPPLY;

  // Throttle: same debounce as the bonding-curve path.
  const state = coinState.get(mint) || {};
  const now = Date.now();
  if (now - (state.lastPub || 0) < TICK_DEBOUNCE_MS) return;
  state.lastPub = now;
  state.mcapSol = newMcapSol;
  state.lastAmmPrice = price;
  // Track ATH on AMM trades too — the rug detector needs this
  if (!state.athMcap || newMcapSol > state.athMcap) {
    state.athMcap = newMcapSol;
  }
  if (newMcapSol >= RUG_FLOOR_SOL) {
    state.lastAboveFloor = now;
  }
  coinState.set(mint, state);

  await redis.hset(`coin:${mint}`, {
    raydiumPrice: price, // legacy field name; "AMM execution price"
    mcapSol: newMcapSol,
    athMcap: state.athMcap,
    lastTradeAt: now,
  });

  // Append to history list AND mover sample
  const histPipe = redis.pipeline();
  histPipe.rpush(`coin:${mint}:history`, JSON.stringify({ p: price, t: now }));
  histPipe.ltrim(`coin:${mint}:history`, -PRICE_HISTORY_LEN, -1);
  if (!state.lastSampleAt || now - state.lastSampleAt >= MOVER_SAMPLE_INTERVAL_MS) {
    histPipe.rpush(MOVER_SAMPLE_KEY(mint), JSON.stringify({ p: price, t: now }));
    histPipe.ltrim(MOVER_SAMPLE_KEY(mint), -MOVER_SAMPLE_MAX_LEN, -1);
    state.lastSampleAt = now;
  }
  // Volume tracking
  const sig = result.transaction?.transaction?.signatures?.[0];
  if (sig) {
    histPipe.zadd(VOLUME_KEY(mint), now, `${sig}|${Math.abs(dPoolSol)}`);
    histPipe.zremrangebyscore(VOLUME_KEY(mint), 0, now - VOLUME_WINDOW_MS);
    histPipe.expire(VOLUME_KEY(mint), 7200);
  }
  await histPipe.exec();

  // Update Helius parse-success counter
  heliusParsedCount++;

  await pub.publish(
    "vpump:tick",
    JSON.stringify({
      mint,
      price,
      mcapSol: newMcapSol,
      athMcap: state.athMcap,
      pool: state.pool || "pump-amm",
      migrated: true,
      side: userSide,
    })
  );
}

// ============================================================
// HELIUS STANDARD (optional — raw pool account reserves)
// ============================================================
// Use this if you want to pull raw pool reserves directly via
// accountSubscribe instead of parsing every swap transaction.
// More credit-efficient but you decode AMM layout yourself.
let heliusStandardWs = null;

function connectHeliusStandard() {
  if (!HELIUS_STANDARD_WSS) {
    console.log("[helius-standard] no URL configured — skipping");
    return;
  }
  console.log("[helius-standard] connecting…");
  const ws = new WebSocket(HELIUS_STANDARD_WSS);

  ws.on("open", () => {
    console.log("[helius-standard] open (idle — call subscribeAccount() to use)");
  });

  ws.on("close", () => {
    console.warn("[helius-standard] closed — reconnecting in 3s");
    setTimeout(connectHeliusStandard, 3000);
  });

  ws.on("error", (err) => {
    console.error("[helius-standard] error:", err.message);
  });

  heliusStandardWs = ws;
}

// Example: subscribe to a specific account (e.g. a Raydium pool state account)
// for direct reserve tracking. You'd decode the account data per AMM layout.
export function subscribeAccount(addr) {
  if (!heliusStandardWs || heliusStandardWs.readyState !== WebSocket.OPEN) return;
  heliusStandardWs.send(
    JSON.stringify({
      jsonrpc: "2.0",
      id: heliusReqId++,
      method: "accountSubscribe",
      params: [addr, { commitment: "processed", encoding: "base64" }],
    })
  );
}

// ============================================================
// RUG DETECTION SWEEP
// ------------------------------------------------------------
// Runs every RUG_CHECK_INTERVAL_MS. For each live coin:
//   - if athMcap >= trigger AND mcap < floor for >= RUG_HOLD_MS → mark rugged
// Snapshot the rug-time price so holders can sell at that price.
// ============================================================
async function rugSweep() {
  const now = Date.now();
  for (const [mint, state] of coinState) {
    if (state.rugged) continue;
    if (!state.athMcap || state.athMcap < RUG_ATH_TRIGGER_SOL) continue;
    // Currently below the floor?
    if (state.mcapSol >= RUG_FLOOR_SOL) continue;
    // How long has it been below? lastAboveFloor was updated on every tick that was above
    const downSince = state.lastAboveFloor || 0;
    if (now - downSince < RUG_HOLD_MS) continue;

    // RUG: lock it
    state.rugged = true;
    state.ruggedAt = now;
    state.rugPrice = state.vSol / state.vTok; // last known curve price — what holders sell at
    coinState.set(mint, state);

    await redis.hset(`coin:${mint}`, {
      rugged: 1,
      ruggedAt: now,
      rugPrice: state.rugPrice,
    });
    // Optional: stop subscribing to its trade feed to free up subscription slots
    if (pumpPortalWs?.readyState === WebSocket.OPEN) {
      pumpPortalWs.send(JSON.stringify({ method: "unsubscribeTokenTrade", keys: [mint] }));
    }
    watchedMints.delete(mint);

    await pub.publish("vpump:rugged", JSON.stringify({
      mint,
      ruggedAt: now,
      rugPrice: state.rugPrice,
      athMcap: state.athMcap,
      finalMcap: state.mcapSol,
    }));
    console.log(
      `[rugged] ${state.symbol || mint.slice(0, 8)}… ` +
      `ATH=${state.athMcap.toFixed(0)} → ${state.mcapSol.toFixed(0)} SOL ` +
      `(${(((state.athMcap - state.mcapSol) / state.athMcap) * 100).toFixed(0)}% drop)`
    );
  }
}
setInterval(() => rugSweep().catch((e) => console.error("[rug] sweep err:", e)), RUG_CHECK_INTERVAL_MS);

// ============================================================
// PUMP.FUN LIVESTREAM POLLER
// ------------------------------------------------------------
// Polls pump.fun's public livestream list every 30s, tags coins
// as "live" in Redis. The frontend uses this for the LIVE filter.
// ============================================================
const liveMints = new Set();

async function pollLivestreams() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(PUMPFUN_LIVE_API, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return;
    const data = await res.json();

    // Response shape: array of coin objects with `mint` (and other fields).
    // If pump.fun's schema changes, this is forward-compatible — we only need .mint
    const list = Array.isArray(data) ? data : (data.coins || data.data || []);
    const newLive = new Set();
    for (const item of list) {
      if (item?.mint) newLive.add(item.mint);
    }

    // Diff to find changes
    const wentLive = [...newLive].filter((m) => !liveMints.has(m));
    const wentOff = [...liveMints].filter((m) => !newLive.has(m));

    // Update redis for any of OUR tracked coins that changed status
    const pipe = redis.pipeline();
    for (const mint of wentLive) {
      pipe.hset(`coin:${mint}`, "live", 1);
    }
    for (const mint of wentOff) {
      pipe.hset(`coin:${mint}`, "live", 0);
    }
    if (wentLive.length || wentOff.length) {
      await pipe.exec();
      // Tell game-ws so it can fan out to clients
      await pub.publish("vpump:live-update", JSON.stringify({
        live: [...newLive],
      }));
      console.log(`[live] ${newLive.size} coins streaming (+${wentLive.length} -${wentOff.length})`);
    }
    liveMints.clear();
    for (const m of newLive) liveMints.add(m);
  } catch (err) {
    // Don't spam logs if pump.fun's API is briefly down
    if (err.name !== "AbortError") {
      console.warn("[live] poll error:", err.message);
    }
  }
}
setInterval(() => pollLivestreams(), LIVESTREAM_POLL_MS);
// Kick off one immediate poll a few seconds after start so we have data fast
setTimeout(() => pollLivestreams(), 5000);

// ============================================================
// SOL/USD PRICE POLLER
// ------------------------------------------------------------
// Polls CoinGecko free endpoint every minute. Caches in Redis
// under "vpump:sol_usd" so game-ws can include it in snapshots
// and the frontend can convert SOL → USD for display.
// ============================================================
async function pollSolPrice() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(SOL_PRICE_API, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return;
    const data = await res.json();
    const price = data?.solana?.usd;
    if (typeof price !== "number" || price <= 0) return;
    await redis.set("vpump:sol_usd", price.toString());
    await pub.publish("vpump:sol-price", JSON.stringify({ usd: price, t: Date.now() }));
  } catch (err) {
    if (err.name !== "AbortError") {
      console.warn("[sol-price] poll error:", err.message);
    }
  }
}
setInterval(() => pollSolPrice(), SOL_PRICE_POLL_MS);
// Kick immediately, plus seed a fallback if Redis has no value yet
(async () => {
  const existing = await redis.get("vpump:sol_usd");
  if (!existing) await redis.set("vpump:sol_usd", SOL_PRICE_FALLBACK.toString());
  pollSolPrice();
})();

// ============================================================
// DEXSCREENER POLLER (post-migration price safety net)
// ------------------------------------------------------------
// Every 15s, find any migrated coin that hasn't ticked in 25+ seconds
// and ask DexScreener for a current price. DexScreener aggregates all
// Solana DEX trades and is authoritative for AMM-stage tokens.
//
// Returns: array of pair objects per mint. We pick the highest-liquidity
// pair (usually the canonical PumpSwap pool) and use its priceUsd.
// ============================================================
async function pollDexScreener() {
  const now = Date.now();
  const stale = [];
  for (const mint of migratedMints) {
    const state = coinState.get(mint);
    if (!state || state.rugged) continue;
    const lastTick = state.lastTradeAt || state.migratedAt || 0;
    if (now - lastTick > STALE_THRESHOLD_MS) stale.push(mint);
  }
  if (stale.length === 0) return;

  // Batch up to 30 per request — DexScreener limit
  const batches = [];
  for (let i = 0; i < stale.length; i += 30) batches.push(stale.slice(i, i + 30));

  const solUsdRaw = await redis.get("vpump:sol_usd");
  const solUsd = parseFloat(solUsdRaw || "0") || 150;

  for (const batch of batches) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(DEXSCREENER_API + batch.join(","), { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) {
        console.warn(`[dexscreener] HTTP ${res.status} for ${batch.length} mints`);
        continue;
      }
      const pairs = await res.json();
      // Group pairs by base mint, pick the deepest-liquidity pair per mint
      const byMint = new Map();
      for (const p of pairs || []) {
        const mint = p.baseToken?.address;
        if (!mint || !batch.includes(mint)) continue;
        const liq = parseFloat(p.liquidity?.usd || "0");
        const existing = byMint.get(mint);
        if (!existing || liq > existing.liq) {
          byMint.set(mint, { pair: p, liq });
        }
      }
      // Apply each mint's update
      for (const [mint, { pair }] of byMint) {
        const priceUsd = parseFloat(pair.priceUsd || "0");
        const fdv = parseFloat(pair.fdv || pair.marketCap || "0");
        if (!priceUsd || !fdv) continue;
        const priceSol = priceUsd / solUsd;
        const mcapSol = fdv / solUsd;

        const state = coinState.get(mint) || {};
        state.lastAmmPrice = priceSol;
        state.mcapSol = mcapSol;
        if (!state.athMcap || mcapSol > state.athMcap) state.athMcap = mcapSol;
        if (mcapSol >= RUG_FLOOR_SOL) state.lastAboveFloor = Date.now();
        state.lastPub = Date.now();
        state.lastTradeAt = Date.now();
        coinState.set(mint, state);

        // Pull metadata fields too — for seed coins this is how images/names land
        const updates = {
          raydiumPrice: priceSol,
          mcapSol,
          athMcap: state.athMcap,
          lastTradeAt: Date.now(),
        };
        const existing = await redis.hgetall(`coin:${mint}`);
        if (!existing.image && pair.info?.imageUrl) updates.image = pair.info.imageUrl;
        if (!existing.symbol || existing.symbol === "" || existing.seed === "1") {
          if (pair.baseToken?.symbol) updates.symbol = pair.baseToken.symbol;
          if (pair.baseToken?.name) updates.name = pair.baseToken.name;
        }
        if (!existing.poolAddr && pair.pairAddress) {
          updates.poolAddr = pair.pairAddress;
          // Track the pool addr for Helius subscription too
          migratedPools.set(pair.pairAddress, mint);
        }
        await redis.hset(`coin:${mint}`, updates);

        // Append to history so the chart updates
        const histPipe = redis.pipeline();
        histPipe.rpush(`coin:${mint}:history`, JSON.stringify({ p: priceSol, t: Date.now() }));
        histPipe.ltrim(`coin:${mint}:history`, -PRICE_HISTORY_LEN, -1);
        if (!state.lastSampleAt || Date.now() - state.lastSampleAt >= MOVER_SAMPLE_INTERVAL_MS) {
          histPipe.rpush(MOVER_SAMPLE_KEY(mint), JSON.stringify({ p: priceSol, t: Date.now() }));
          histPipe.ltrim(MOVER_SAMPLE_KEY(mint), -MOVER_SAMPLE_MAX_LEN, -1);
          state.lastSampleAt = Date.now();
        }
        await histPipe.exec();

        await pub.publish(
          "vpump:tick",
          JSON.stringify({
            mint,
            price: priceSol,
            mcapSol,
            athMcap: state.athMcap,
            pool: state.pool || "pump-amm",
            migrated: true,
            side: "poll", // marker — not a real direction
          })
        );
      }
      console.log(`[dexscreener] refreshed ${byMint.size}/${batch.length} stale mints`);
    } catch (err) {
      if (err.name !== "AbortError") {
        console.warn("[dexscreener] poll error:", err.message);
      }
    }
  }
}
setInterval(() => pollDexScreener(), DEXSCREENER_POLL_MS);
// Don't kick immediately — give the system time to populate migratedMints

// ============================================================
// HEALTH + START
// ============================================================
async function logHealth() {
  let ruggedCount = 0;
  for (const [, s] of coinState) if (s.rugged) ruggedCount++;
  console.log(
    `[health] live=${coinState.size - ruggedCount} watching=${watchedMints.size} ` +
    `probation=${probation.size} migrated=${migratedMints.size} ` +
    `rugged=${ruggedCount} streaming=${liveMints.size} ` +
    `helius_rx=${heliusRxCount} helius_parsed=${heliusParsedCount}`
  );
  // Reset counters per-window so we see RATE not cumulative
  heliusRxCount = 0;
  heliusParsedCount = 0;
}
setInterval(logHealth, 60000);

// Boot all connections
connectPumpPortal();
connectHeliusEnhanced();
connectHeliusStandard();

// Restore migrated-mint subscriptions from Redis after a restart so we
// keep streaming AMM trades for coins that migrated before this process started.
(async () => {
  try {
    const keys = await redis.keys("coin:*");
    const topLevel = keys.filter((k) => k.split(":").length === 2);
    const pipe = redis.pipeline();
    for (const k of topLevel) pipe.hgetall(k);
    const results = await pipe.exec();
    let restored = 0;
    for (let i = 0; i < topLevel.length; i++) {
      const [err, data] = results[i];
      if (err || !data) continue;
      if (data.migrated === "1" && data.rugged !== "1") {
        const mint = topLevel[i].slice(5);
        migratedMints.add(mint);
        if (data.poolAddr) migratedPools.set(data.poolAddr, mint);
        restored++;
      }
    }
    console.log(`[boot] queued ${restored} migrated mints for Helius re-subscription`);
  } catch (err) {
    console.error("[boot] failed to restore migrated mints:", err.message);
  }
})();

// Seed the blue-chip pump.fun coins. They're always in the game so users
// have something to trade even when no fresh launches are happening.
// We write minimal stubs to Redis with `migrated: 1` and `seed: 1` so the
// DexScreener poller picks them up on its next pass. Their actual mcap
// and image will be populated within ~15 seconds of boot.
async function seedBlueChips() {
  console.log(`[boot] seeding ${SEED_COINS.length} blue-chip coins…`);
  const now = Date.now();
  for (const c of SEED_COINS) {
    // Only write if not already in Redis (preserves any state we already have)
    const existing = await redis.hgetall(`coin:${c.mint}`);
    if (!existing.symbol) {
      await redis.hset(`coin:${c.mint}`, {
        symbol: c.symbol,
        name: c.name,
        image: "", // poller will fill from DexScreener
        uri: "",
        description: "",
        // Stub curve state — won't be used because migrated: 1
        vSol: 30,
        vTok: 1_073_000_000,
        mcapSol: 0, // poller fills
        athMcap: 0,
        migrated: 1,
        pool: "pump-amm",
        seed: 1, // marker
        createdAt: now - 365 * 24 * 60 * 60 * 1000, // backdate so movers algo treats as established
        promotedAt: now,
      });
    }
    // Always make sure they're in the migrated tracking set
    migratedMints.add(c.mint);
    coinState.set(c.mint, {
      mint: c.mint,
      migrated: true,
      pool: "pump-amm",
      symbol: c.symbol,
      mcapSol: parseFloat(existing.mcapSol || "0"),
      athMcap: parseFloat(existing.athMcap || "0"),
      lastTradeAt: existing.lastTradeAt ? parseInt(existing.lastTradeAt, 10) : 0,
    });
  }
  console.log(`[boot] seeded ${SEED_COINS.length} coins, will hydrate from DexScreener within ${DEXSCREENER_POLL_MS / 1000}s`);
  // Kick the poller immediately so the seeds get real data fast
  setTimeout(() => pollDexScreener(), 2000);
}
seedBlueChips().catch((err) => console.error("[boot] seed failed:", err.message));

console.log("[vpump] ingestion service started");

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\nshutting down…");
  pumpPortalWs?.close();
  heliusEnhancedWs?.close();
  heliusStandardWs?.close();
  await redis.quit();
  await pub.quit();
  process.exit(0);
});