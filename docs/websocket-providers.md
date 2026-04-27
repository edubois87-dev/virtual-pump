# WebSocket Provider Recommendation for vPump

## Short answer

**Yes, Helius works — but it's overkill for what you need, and the right tier is non-trivial.** For your use case (real-time pump.fun trade prices + new token launches + migration events feeding a virtual trading game), I'd actually recommend a **two-source setup** that's free or near-free:

1. **PumpPortal** (`wss://pumpportal.fun/api/data`) as your primary feed — free, no API key, gives you exactly the three events pump.fun cares about
2. **Helius Developer plan** ($49/mo) only as a backup/migration price source via `transactionSubscribe` for post-graduation tokens

You don't need Helius's Business or Professional tier unless you scale way past initial launch.

---

## The decision tree

### Option A: PumpPortal only (recommended for launch)

**Cost:** $0  
**Setup time:** an afternoon

PumpPortal exposes the exact three subscriptions your game needs, pre-decoded:

```js
ws.send(JSON.stringify({ method: "subscribeNewToken" }));
ws.send(JSON.stringify({ method: "subscribeTokenTrade", keys: [mint1, mint2, ...] }));
ws.send(JSON.stringify({ method: "subscribeMigration" }));
```

Each `subscribeTokenTrade` call accepts up to 100 mints. For a pump.fun-style discovery feel where users see ~50–200 trending coins, this is more than enough on a single connection.

**What you get per trade message:**
- mint, traderPublicKey, txType (buy/sell)
- solAmount, tokenAmount
- vSolInBondingCurve, vTokensInBondingCurve ← **this is the gold** — already gives you the curve state, no math needed on your end
- marketCapSol
- pool ("pump" pre-graduation, "pumpswap" / "raydium" post-graduation)

**Caveats from their docs:**
- Single connection only, send all subscriptions to it (don't open multiple)
- Subject to undocumented rate limits — bans last 1 hour
- No SLA — they're a free service

**Why this is enough for v1:** PumpPortal already does the hard part for you. They run a Geyser/LaserStream-grade ingestion service, decode the pump.fun program transactions, and republish clean JSON. You're paying nothing to skip a layer of plumbing that would otherwise cost you $499/mo (Helius Business) and a week of decoder code.

### Option B: PumpPortal + Helius Developer ($49/mo) — what I'd actually deploy

PumpPortal has one real weakness: when a token migrates to PumpSwap/Raydium, the bonding curve goes away and you need a different price source. PumpPortal does emit the `subscribeMigration` event, but post-migration you want live Raydium pool prices, and PumpPortal's coverage there is less reliable than the bonding curve.

For migrated tokens, use **Helius Enhanced WebSockets** (`wss://mainnet.helius-rpc.com/?api-key=...`) with `transactionSubscribe` filtered on the specific Raydium/PumpSwap pool address. The Helius Developer plan ($49/mo) gives you:

- Enhanced WebSockets with `transactionSubscribe` (as of April 2026 update)
- 100 subscriptions per connection
- 10M monthly credits, 50 RPS
- Pre-decoded `jsonParsed` transactions (you skip writing a Solana transaction decoder)

That's plenty for a few hundred concurrent migrated tokens. If you blow past that you can always upgrade.

**Architecture:**

```
pre-graduation tokens   →  PumpPortal WS    →  Your ingestion service  →  Redis pub/sub  →  Game WS  →  Browsers
post-graduation tokens  →  Helius WS        →  Your ingestion service  ┘
```

Same downstream pipeline, just two upstream sources merged on `mint`.

### Option C: Helius only

You *can* go all-in on Helius and subscribe directly to the pump.fun program (`6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`) via `transactionSubscribe`. This gives you the raw firehose of every pump.fun transaction.

**Why I don't recommend it:**
- You become responsible for decoding pump.fun's program data yourself (instruction discriminators, account layouts)
- Pump.fun is one of the highest-traffic programs on Solana (4,000+ tx/sec) — you'll burn through credits and likely need the **Business plan ($499/mo)** to keep up with throughput
- You're rebuilding what PumpPortal already gives you for free

The only reason to do this is if you don't trust PumpPortal's uptime. Their track record is fine, but they're a small team with no SLA.

---

## Helius pricing snapshot (current as of April 2026)

| Plan | Monthly | RPS | Credits | Enhanced WS | LaserStream |
|---|---|---|---|---|---|
| Free | $0 | 10 | 1M | Standard only | – |
| Developer | $49 | 50 | 10M | ✓ (100 subs/conn) | Devnet |
| Business | $499 | 200 | 100M | ✓ | Mainnet (10 gRPC) |
| Professional | $999 | 500 | 200M | ✓ | Full mainnet |

Important changes from April 7, 2026:
- Enhanced WSS `transactionSubscribe` now available on Developer plan (was Business+)
- LaserStream gRPC now on Business plan (was Professional+)
- WebSocket data is metered — 20 credits/MB

For your game at launch (under 500 concurrent users, ~100 active tokens being traded), the Developer plan is enough. You'll burn maybe 2–4M credits/month. If you take off and have 10k+ concurrent users watching live trades, jump to Business.

**Worth knowing:** Helius runs a [Startup Launchpad](https://www.helius.dev/startup-launchpad) program offering 8 months of the Business plan free ($4K value) for qualifying founders. If your game is novel and you're shipping fast, apply — it's a legitimate way to skip Developer and get full streaming on day one.

---

## Concrete implementation snippet

This is what your server-side ingestion looks like:

```js
// ingestion.js — runs on your backend, never in the browser
import WebSocket from "ws";
import Redis from "ioredis";

const redis = new Redis(process.env.REDIS_URL);
const watchedMints = new Set(); // populated from your DB of "active" coins

// --- PumpPortal: pre-graduation feed ---
const pp = new WebSocket("wss://pumpportal.fun/api/data");

pp.on("open", () => {
  pp.send(JSON.stringify({ method: "subscribeNewToken" }));
  pp.send(JSON.stringify({ method: "subscribeMigration" }));
  // Subscribe to current top ~100 trending mints
  pp.send(JSON.stringify({
    method: "subscribeTokenTrade",
    keys: [...watchedMints].slice(0, 100),
  }));
});

pp.on("message", async (raw) => {
  const ev = JSON.parse(raw);
  switch (ev.txType) {
    case "create":
      // new token launched
      await redis.publish("vpump:new-token", JSON.stringify({
        mint: ev.mint,
        symbol: ev.symbol,
        name: ev.name,
        uri: ev.uri,
        creator: ev.traderPublicKey,
        vSol: ev.vSolInBondingCurve,
        vTok: ev.vTokensInBondingCurve,
        mcapSol: ev.marketCapSol,
      }));
      break;
    case "buy":
    case "sell":
      // trade happened — update curve state
      await redis.hset(`coin:${ev.mint}`, {
        vSol: ev.vSolInBondingCurve,
        vTok: ev.vTokensInBondingCurve,
        lastTradeAt: Date.now(),
      });
      // price = vSol / vTok; broadcast tick
      await redis.publish("vpump:tick", JSON.stringify({
        mint: ev.mint,
        price: ev.vSolInBondingCurve / ev.vTokensInBondingCurve,
      }));
      break;
    case "migrate":
      // mark migrated, switch source
      await redis.hset(`coin:${ev.mint}`, { migrated: 1, raydiumPool: ev.pool });
      await redis.publish("vpump:migrated", JSON.stringify({ mint: ev.mint }));
      // hand off to Helius for this mint
      heliusSubscribePool(ev.pool);
      break;
  }
});

// --- Helius: post-migration price feed ---
const helius = new WebSocket(`wss://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_KEY}`);

let heliusReqId = 1;
function heliusSubscribePool(poolAddr) {
  helius.send(JSON.stringify({
    jsonrpc: "2.0",
    id: heliusReqId++,
    method: "transactionSubscribe",
    params: [
      { accountInclude: [poolAddr] },
      { commitment: "processed", encoding: "jsonParsed", transactionDetails: "full" },
    ],
  }));
}

helius.on("message", (raw) => {
  const msg = JSON.parse(raw);
  if (!msg.params?.result) return;
  // parse the tx, extract pool reserves, compute price
  // (this is the part PumpPortal saves you from for pre-graduation)
  // ...
});

// --- Your game WS server (browser-facing) ---
// Browsers connect to YOUR /ws, you fan out from Redis pub/sub
```

---

## Why not just connect the browser directly to PumpPortal?

You already flagged this in your spec — don't do it. Three reasons:

1. **Rate limits per connection.** If 1,000 users each open their own WS to PumpPortal, you're 1,000x more likely to get banned. One server connection fans out to all clients.
2. **You can't enforce game rules.** The whole point is server-authoritative trading. The browser only sees the prices you *tell* it about, on your schedule.
3. **You can layer in your spread + delay.** PumpPortal sends raw trades; your game broadcasts the price the user sees, which is the curve state plus your 30 bps spread, debounced to 1 tick/sec or whatever feels right for the UI.

---

## TL;DR

- **Launch:** PumpPortal alone, free. Cover migration with a basic Raydium price poll (Jupiter API is also free).
- **First serious traffic:** Add Helius Developer ($49/mo) for clean Raydium WS feeds on migrated coins.
- **Scaling past 5k concurrent users:** Helius Business ($499/mo) or apply to their Startup Launchpad for 8 months free.

You don't need LaserStream, dedicated nodes, or anything in the $999+ tier for a virtual trading game. Those are for sniper bots and MEV — your latency requirements are 200-500ms, not 5ms.
