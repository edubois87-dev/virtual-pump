# vPump — Production Architecture

The artifact is a working single-file demo that proves out every UI mechanic, but a real deployment needs a backend because **the bonding curve, balances, and price feed all have to live server-side** — otherwise users will just edit their localStorage and win the prize.

This doc maps each requirement to its production component.

---

## 1. Data ingestion (server only)

**Provider: PumpPortal** (`wss://pumpportal.fun/api/data`) — free, no key, supports the three subscriptions you need:
- `subscribeNewToken` — new launches feed
- `subscribeTokenTrade` (per-mint, batched ≤100/call) — real-time trades
- `subscribeMigration` — migration events to PumpSwap/Raydium

**Backup/paid fallback options** if you outgrow it:
- Bitquery (GraphQL/WebSocket/Kafka) — historical OHLCV, more reliable SLA
- CoinGecko Pump.fun launchpad API — token metadata + WebSocket
- pumpdev.io — alternative with built-in trade endpoints (you don't need those, but the WS is solid)

**Rule from your spec:** the browser never connects to PumpPortal. Your ingestion service connects, dedupes/normalizes events, and re-publishes via Redis pub/sub. Frontend connects only to your `/ws` endpoint.

```
PumpPortal WS  ──►  Ingestion Service  ──►  Redis pub/sub  ──►  Game WS  ──►  Browsers
                          │
                          └──►  Postgres (token metadata cache, trade history)
```

---

## 2. Bonding curve simulation

Pump.fun's virtual reserves are seeded with **30 SOL × 1.073B tokens** in a constant-product (`x*y=k`) curve. Replicate exactly:

```js
// buy: vSolIn → tokensOut
const k = vSol * vTok;
const newVSol = vSol + vSolIn;
const newVTok = k / newVSol;
const tokensOut = vTok - newVTok;

// sell: tokensIn → vSolOut
const newVTok = vTok + tokensIn;
const newVSol = k / newVTok;
const vSolOut = vSol - newVSol;
```

The curve state per coin must be **the live state from PumpPortal**, not a state you maintain independently. Every trade message you receive updates `vSol/vTok` for that mint. Then user trades on your platform are simulated **on top of** that snapshot — they don't actually move the real curve, they just consume it.

**Important nuance:** because all virtual users are trading against the same real-time curve snapshot, two users buying the same coin in the same second should both get fills at roughly the same price (not one moving the curve for the next). Take the curve state at execution time + spread. This is fairer and matches user expectation.

---

## 3. Trade execution (server-authoritative)

Every buy/sell request:

1. Authenticate user (session token)
2. Add to a per-coin queue with `executeAt = now + 800ms` (your artificial delay)
3. At `executeAt`, re-read curve state, compute fill with spread, update balance
4. Publish balance update to user's WS channel + leaderboard ZADD update
5. Append to immutable trade log (Postgres) for auditing/disputes

**Spread:** 30 bps taken from user side (sell less vSOL out, buy fewer tokens in). Keeps a small house edge that prevents zero-cost wash trading.

**Anti-cheat:**
- All math server-side. Frontend gets only a *preview* quote.
- Rate-limit trades per user (e.g., 5/sec)
- Reject if user balance/holdings insufficient
- Idempotency key on each request to prevent double-spend on retries

---

## 4. Migration handling

When PumpPortal sends a `subscribeMigration` event for a mint, OR when your computed mcap crosses ~$34.5k:

1. Mark coin as `migrated=true` in Redis + Postgres
2. **Pause new trades for ~10s** while you swap pricing source
3. New pricing source: a Solana DEX price oracle for the Raydium/PumpSwap pool. Options:
   - Birdeye API (per-token price endpoint)
   - Jupiter price API (free, fast)
   - Direct Raydium pool reads via RPC
4. Buys still work after pause — they execute at the Raydium price + slippage
5. **Sells on migrated coins are LOCKED** per your spec — these are dead positions for the leaderboard. Surface this clearly in UI (the artifact does).

---

## 5. Auth & accounts

**Schema (Postgres):**
```sql
create table users (
  vsol_addr     text primary key,         -- "v" + 43 base58 chars
  display_name  varchar(10) not null,     -- A-Z 0-9 _ only
  avatar_url    text,                     -- S3/R2 URL after resize
  password_hash text,                     -- bcrypt, nullable until set
  vsol_balance  numeric(20,8) not null default 1000,
  realized_pnl  numeric(20,8) not null default 0,
  created_at    timestamptz default now()
);

create table holdings (
  vsol_addr  text references users(vsol_addr),
  mint       text not null,
  tokens     numeric(30,8) not null,
  cost_basis numeric(20,8) not null,
  primary key (vsol_addr, mint)
);

create table trades (
  id         bigserial primary key,
  vsol_addr  text not null,
  mint       text not null,
  side       text not null,          -- 'buy' | 'sell'
  vsol_amt   numeric(20,8) not null,
  token_amt  numeric(30,8) not null,
  price      numeric(30,18) not null,
  spread_bps int not null,
  executed_at timestamptz default now()
);
```

**Flow:**
1. First visit → server mints `vsol_addr = "v" + base58(43)`, sets `display_name = addr[1:6]`, gives 1000 vSOL, sets a session cookie.
2. User can play immediately. Avatar upload goes to your S3/R2 bucket — resize server-side to 128×128 JPEG (the artifact does this client-side which is fine for demo, but server-side is safer).
3. "Set Password" hits `POST /account/password`, server bcrypts and stores. Now the account is portable.
4. Login: `POST /auth/login {addr, password}` → bcrypt verify → new session.
5. Display name validation: `^[A-Za-z0-9_]{1,10}$` (artifact enforces this).

**Why an address as the username?** It's what the user already has from step 1, no extra signup form. It also doubles as the "currency" of identity in your leaderboard — gives the whole thing a crypto-native feel without ever touching a real wallet.

---

## 6. Mark-to-market & leaderboard

**Per price tick** (or every N seconds — depends on token coverage):

For each user with holdings in that mint, recalculate:
```
portfolio_value = vsol_balance + Σ(holdings[mint].tokens × current_price[mint])
```

Push `ZADD leaderboard <portfolio_value> <vsol_addr>` to Redis.

Top-50 query: `ZREVRANGE leaderboard 0 49 WITHSCORES` — O(log N).

For 10k+ active users, you don't need to recompute everyone on every tick. Recompute only users who hold the mint that just ticked. A `holders_by_mint` Redis set per mint makes this cheap:

```
SADD holders:{mint} {vsol_addr}            # on buy
SREM holders:{mint} {vsol_addr}            # on full sell
SMEMBERS holders:{mint}                    # on tick → recompute these users only
```

Push leaderboard top-50 to all WS clients every 1-2s (debounced).

---

## 7. Prize payout (1 SOL / 15 min)

Manual or automated, your call. Cleanest way:

1. Cron job at `:00 :15 :30 :45` reads `ZREVRANGE leaderboard 0 0` → winner addr
2. Records the winner in a `payouts` table with their `vsol_addr` and timestamp
3. **Crucial:** users need to bind a real Solana wallet to receive payouts. Add a "Claim Wallet" field to profile — they paste a real Solana address; you verify by having them sign a message with that wallet (off-chain, via wallet adapter like Phantom).
4. Bot drains 1 SOL from your treasury wallet to that address using `@solana/web3.js`.
5. **Reset cycle:** decide whether the leaderboard resets every 15min (round-based, more fun) or runs continuously for the 4hr window (more strategic). Your spec implies continuous; consider a "round-based" mode where everyone gets fresh 1000 vSOL each 15min — this dramatically increases re-engagement and is way easier to sustain a community around.

Trigger conditions from your spec: payouts active once **any coin's mcap hits $20k**, run for 4hr first day, extend if community engaged. Track this with a simple `prize_pool_active` flag in Redis that the cron checks before paying.

---

## 8. Stack recommendation

| Component | Tech |
|---|---|
| Backend | Node.js + Fastify, or Go if you want lower latency |
| Real-time | `ws` (Node) or `gorilla/websocket` (Go) |
| Cache + leaderboard | Redis (sorted sets, pub/sub) |
| Database | Postgres |
| Object storage | Cloudflare R2 (cheap egress for avatars) |
| Frontend | Vite + React (the artifact ports almost directly) |
| Hosting | Fly.io or Railway for the WS service (need persistent connections), Vercel for frontend |
| Solana payouts | `@solana/web3.js` + dedicated treasury keypair in env |

**Latency budget:**
- PumpPortal event → your ingestion → Redis: ~50ms
- Redis → game WS → browser: ~30ms
- Total: well under 200ms, which is fast enough that the 800ms artificial delay actually helps fairness rather than hurts it (no one has a meaningful "first to react" advantage)

---

## 9. What's in the artifact vs what you still need to build

**Working in the artifact (UI/UX validated):**
- Full pump.fun-style market, trade panel, portfolio, leaderboard
- Bonding curve math (will port directly to server)
- 800ms exec delay + 30 bps spread
- Migration detection + sell-lock on migrated coins
- vSOL address generation, 5-char default name, 10-char custom name validation
- Avatar upload + 128×128 crop
- Set Password / Login flow
- Mark-to-market portfolio + ZADD-shaped leaderboard sort
- localStorage persistence (substitute for backend)

**Not in the artifact, must build server-side:**
- PumpPortal WebSocket ingestion
- Redis sorted-set leaderboard
- Real auth (bcrypt + session tokens, not localStorage)
- Postgres trade log
- Real Raydium price source post-migration (artifact uses random walk)
- Solana wallet binding for prize payouts
- Cron payout job
- Rate limiting / anti-cheat
- Server-side avatar resize + virus scan

The frontend code in the artifact translates to your real frontend almost verbatim — replace the `setCoins`/`setUsers` mutations with calls to your REST + WS endpoints.
