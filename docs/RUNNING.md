# Running the vPump Backend

You now have three services that run together:

```
                ┌─────────────────────────────────┐
                │  Browser (vpump.jsx artifact)   │
                └──────┬──────────────────┬───────┘
                       │ HTTP             │ WebSocket
                       ▼                  ▼
                ┌──────────────┐   ┌──────────────┐
                │  rest-api.js │   │  game-ws.js  │
                │  :4001       │   │  :4000       │
                └──────┬───────┘   └──────┬───────┘
                       │                  │
                       └────────┬─────────┘
                                ▼
                       ┌──────────────┐
                       │    Redis     │
                       │   :6379      │
                       └──────┬───────┘
                              ▲
                              │ pub/sub
                       ┌──────┴───────┐
                       │ ingestion.js │
                       └──┬────────┬──┘
                          │        │
                          ▼        ▼
                    PumpPortal   Helius
```

## What each service does

| File | Role | Touches |
|---|---|---|
| `ingestion.js` | Connects to PumpPortal + Helius, normalizes events, populates Redis | PumpPortal, Helius, Redis (write) |
| `game-ws.js` | Browsers connect here. Real-time price ticks, leaderboard, new-token broadcasts | Redis (read + pub/sub) |
| `rest-api.js` | Auth, profile updates, **trade execution with 800ms delay** | Redis (read + write) |

The browser only ever talks to `game-ws.js` and `rest-api.js`. It never sees PumpPortal or Helius.

## Setup

```bash
mkdir vpump-backend && cd vpump-backend
npm init -y

# Add to package.json:
#   "type": "module"

npm install ws ioredis express bcrypt jsonwebtoken multer sharp cors

# Drop in the four files
cp /path/to/ingestion.js .
cp /path/to/game-ws.js .
cp /path/to/rest-api.js .
cp /path/to/.env.example .env

# Edit .env — at minimum:
#   HELIUS_ENHANCED_WSS=wss://atlas-mainnet.helius-rpc.com/?api-key=...
#   HELIUS_STANDARD_WSS=wss://mainnet.helius-rpc.com/?api-key=...
#   JWT_SECRET=<run: openssl rand -hex 32>

# Start Redis
docker run -d --name vpump-redis -p 6379:6379 redis:7-alpine

# Start each service in its own terminal
node --env-file=.env ingestion.js
node --env-file=.env game-ws.js
node --env-file=.env rest-api.js
```

You should see:

```
[vpump] ingestion service started
[pumpportal] open
[helius-enhanced] open
[promoted] FATCAT 9p3xQ2nN… trades=11 traders=6 mcap=42.30 SOL

[vpump] game WS server listening on :4000
[redis] subscribed to vpump:* channels

[vpump] REST API listening on :4001
```

## Browser flow

The artifact's auth/trade actions need to be replaced with real network calls. The shape is:

```js
// 1. First visit — get an anonymous account + JWT
const r = await fetch("http://localhost:4001/auth/bootstrap", { method: "POST" });
const { token, user } = await r.json();
localStorage.setItem("vpump_token", token);

// 2. Connect to game WebSocket with that token
const ws = new WebSocket(`ws://localhost:4000/?token=${token}`);
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  switch (msg.type) {
    case "snapshot":     // initial market + portfolio + leaderboard
    case "new-token":    // a new coin appeared
    case "tick":         // price update for a watched coin
    case "migrated":     // a coin migrated to Raydium
    case "leaderboard":  // top-50 update
    case "user-update":  // your balance/holdings changed
  }
};

// 3. Subscribe to mints you're showing in the UI
ws.send(JSON.stringify({ type: "subscribe", mints: ["mint1", "mint2", ...] }));

// 4. Submit a trade via REST (browser doesn't trade over WS — clean separation)
const trade = await fetch("http://localhost:4001/trade", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ mint: "...", side: "buy", amount: 0.5 }),
});
// Trade resolves after the ~800ms delay; the user-update WS message
// arrives at the same time so the UI updates from one source of truth.

// 5. Login on a different device
const login = await fetch("http://localhost:4001/auth/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ addr: "v...", password: "..." }),
});

// 6. Set password / change name / set payout wallet
await fetch("http://localhost:4001/account/password", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ password: "new-pw" }),
});
// Same shape for /account/name and /account/payout
```

## WebSocket message reference

### From server to browser

```js
// Sent immediately on connect
{
  type: "snapshot",
  coins: [{ mint, symbol, name, vSol, vTok, mcapSol, migrated, ... }],
  user: { addr, displayName, vSol, payoutWallet, holdings: { mint: {tokens, costBasis} } },
  leaderboard: [{ addr, displayName, avatar, payoutWallet, total }],
  serverTime: 1234567890,
}

// New coin promoted to live
{ type: "new-token", coin: {...} }

// Price tick on a watched coin
{ type: "tick", mint, price, vSol, vTok, mcapSol, side, t }

// Coin migrated to Raydium/PumpSwap
{ type: "migrated", mint, pool }

// Leaderboard refresh (every 2s, for everyone)
{ type: "leaderboard", leaderboard: [...], t }

// User-specific: your balance/holdings/profile changed
{ type: "user-update", vSol?, holdings?, total?, displayName?, avatar?, payoutWallet?, lastTrade? }
```

### From browser to server (game-ws.js)

```js
{ type: "subscribe", mints: [...] }      // start receiving ticks for these
{ type: "unsubscribe", mints: [...] }    // stop receiving ticks
{ type: "ping" }                          // keepalive
```

## Anti-cheat checklist

This is what makes the game unwinnable by editing browser state:

- JWT signed with `JWT_SECRET` (server-only). Forged tokens fail verification.
- All balances in Redis, keyed by JWT-verified address. Browser can't write.
- Trade endpoint validates balance/holdings before AND after the 800ms delay.
- Per-user lock (`lock:user:<addr>`) prevents concurrent trade race conditions.
- Curve state read fresh from Redis at execution moment — front-running your own trade is impossible.
- Migrated coins reject sells. Trade endpoint returns 400, doesn't even try.
- Trade log is an immutable Redis stream (`vpump:trades`) — full audit trail.

## Production hardening to-do

The code above runs and works. Before you go live with real prizes on stream:

1. **Move users + holdings + trade log to Postgres.** Redis is fine for hot state but you want durable storage. Replicate writes async, or move auth/holdings tables there entirely and keep Redis for cache + leaderboard.
2. **Rate-limit the REST API.** Use `express-rate-limit`. Cap `/trade` to ~5/sec per address.
3. **Add request idempotency keys** on `/trade` so retries don't double-spend.
4. **HTTPS everywhere.** Behind a reverse proxy (Caddy or nginx) with auto-TLS.
5. **Move avatar storage to S3/R2.** Right now `rest-api.js` stores them as data URLs in Redis — fine for dozens of users, terrible at scale.
6. **Replace `JWT_SECRET=dev-secret-change-me`** with `openssl rand -hex 32` output before any deploy.
7. **CORS.** Currently wide open via `cors()`. Lock it down to your real domain.
8. **Monitor Helius credit burn.** Plan B if you blow through 10M/month: tighten the probation filter, or apply to Helius Startup Launchpad for 8 free months of Business plan.

## Files in this stack

- `ingestion.js` — pump.fun → Redis (the firehose)
- `game-ws.js` — Redis → browsers (the real-time fan-out)
- `rest-api.js` — browsers → Redis (auth + trade execution)
- `.env.example` — config template
- `vpump.jsx` — the frontend (the artifact you already have)

That's the full stack. Each piece is small enough to read in one sitting, and the boundaries match the security model: ingestion has no user concept, game-ws is read-only on Redis, rest-api owns all writes to user state.
