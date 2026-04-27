import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { api, getToken, setToken, clearToken } from "./api.js";
import { gameWs } from "./ws.js";

// ============================================================
// vPUMP — production frontend
// ------------------------------------------------------------
// Connects to the real backend:
//   - REST: /api/* (auth, profile, trade execution)
//   - WebSocket: /ws/?token=JWT (live ticks, leaderboard)
//
// All trading math is server-authoritative. This file is pure
// rendering + thin client wrappers.
// ============================================================

const SPREAD_BPS = 30;
const TRADE_DELAY_MS = 800;
const TOTAL_SUPPLY = 1_000_000_000;
const MIGRATION_MCAP_SOL = 230;
const MAX_NAME_LEN = 10;
const NAME_RE = /^[A-Za-z0-9_]+$/;

// ---------- helpers ----------
const fmt = (n, d = 2) =>
  n == null || isNaN(n) ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtCompact = (n) => {
  if (n == null || isNaN(n)) return "—";
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(2) + "K";
  return Number(n).toFixed(2);
};
// Format a USD value compactly: $1.2M, $47K, $123, $0.04
const fmtUsd = (n) => {
  if (n == null || isNaN(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (abs >= 1) return "$" + n.toFixed(2);
  if (abs > 0) return "$" + n.toFixed(4);
  return "$0";
};
const stringColor = (s) => {
  let h = 0;
  for (let i = 0; i < (s || "").length; i++) h = s.charCodeAt(i) + ((h << 5) - h);
  return `hsl(${h % 360} 65% 45%)`;
};
const priceFromCurve = (vSol, vTok) => (vTok > 0 ? vSol / vTok : 0);

// ============================================================
// CHART PATTERN DETECTOR
// ------------------------------------------------------------
// Looks for the classic pump.fun rug signature: a series of equal-sized
// step-ups with no retracement. Real organic charts have natural pullbacks;
// laddered bot charts go straight up in clean equal stairs.
//
// Detection thresholds:
//   - At least 8 step-ups in the visible window
//   - Almost no negative deltas (≤ 2)
//   - Step sizes have low variance (uniform / coordinated)
//   - Total gain >= 50%
// ============================================================
function detectRugPattern(history) {
  if (!history || history.length < 10) return { suspicious: false };
  const points = history.slice(-40);
  const prices = points.map((p) => p.p);
  const first = prices[0];
  const last = prices[prices.length - 1];
  const totalGain = ((last - first) / first) * 100;

  // Per-step relative changes
  const deltas = [];
  for (let i = 1; i < prices.length; i++) {
    deltas.push((prices[i] - prices[i - 1]) / prices[i - 1]);
  }
  const ups = deltas.filter((d) => d > 0.01); // count meaningful up-steps
  const downs = deltas.filter((d) => d < -0.01);

  // CLASSIC LADDERED RUG: many up-steps, ≤2 down-steps, uniform sizes, big gain
  if (ups.length >= 8 && downs.length <= 2 && totalGain >= 50) {
    const avg = ups.reduce((s, d) => s + d, 0) / ups.length;
    const variance = ups.reduce((s, d) => s + Math.pow(d - avg, 2), 0) / ups.length;
    const cv = avg > 0 ? Math.sqrt(variance) / avg : 1; // coefficient of variation
    if (cv < 0.6) {
      return {
        suspicious: true,
        severity: "high",
        reason:
          "Laddered step-ups detected — the chart is climbing in clean, equal-sized buys with almost no sells. " +
          "Real organic charts have natural pullbacks. This pattern is created by a bot or coordinated wallets " +
          "pumping the price; new buyers usually become exit liquidity.",
      };
    }
  }

  // VERTICAL PUMP — straight up, no retracement, >100% gain
  const monotonic = deltas.every((d) => d >= -0.01);
  if (monotonic && totalGain > 100 && deltas.length >= 6) {
    return {
      suspicious: true,
      severity: "high",
      reason:
        "Vertical pump with zero retracement. Coordinated buying with no organic sells — almost always ends in a hard dump.",
    };
  }

  return { suspicious: false };
}
const symbolEmoji = (sym) => {
  const opts = ["🐸", "🐱", "🐶", "🦍", "🌙", "💊", "👑", "🔥", "🥷", "🐔", "🦄", "👽", "🍌", "🚀", "💎"];
  let h = 0;
  for (let i = 0; i < (sym || "").length; i++) h = sym.charCodeAt(i) + ((h << 5) - h);
  return opts[Math.abs(h) % opts.length];
};

// ============================================================
// MAIN
// ============================================================
export default function App() {
  const [me, setMe] = useState(null); // { addr, displayName, avatar, payoutWallet, vSol, holdings }
  const [coins, setCoins] = useState([]); // array of coin objects
  const [priceHistory, setPriceHistory] = useState({}); // mint -> [{p, t}, ...]
  const [leaderboard, setLeaderboard] = useState([]);
  const [marketFilter, setMarketFilter] = useState("movers"); // "movers" | "new" | "mc" | "live"
  const [flashingMints, setFlashingMints] = useState(new Set()); // mints to flash green
  const [solUsd, setSolUsd] = useState(150); // SOL/USD price for displaying mcap in $
  const [athFlash, setAthFlash] = useState(new Set()); // mints currently flashing ATH
  const [rugAlert, setRugAlert] = useState(null); // { coin, reason, kind: "rugged"|"pattern" }
  const lastAthRef = useRef({}); // mint -> last seen ATH
  const [selected, setSelected] = useState(null);
  const [tab, setTab] = useState("market");
  const [tradeAmount, setTradeAmount] = useState("0.1");
  const [tradeSide, setTradeSide] = useState("buy");
  const [pendingTrade, setPendingTrade] = useState(null);
  const [toast, setToast] = useState(null);
  const [showLogin, setShowLogin] = useState(false);
  const [loginAddr, setLoginAddr] = useState("");
  const [loginPw, setLoginPw] = useState("");
  const [loginErr, setLoginErr] = useState("");
  const [showProfile, setShowProfile] = useState(false);
  const [connected, setConnected] = useState(false);
  const [bootError, setBootError] = useState(null);

  const showToast = useCallback((msg, kind = "info") => {
    setToast({ msg, kind, id: Math.random() });
    setTimeout(() => setToast(null), 2400);
  }, []);

  // ---------- bootstrap on first load ----------
  useEffect(() => {
    (async () => {
      try {
        // If we already have a token, use it; otherwise bootstrap a new account
        if (!getToken()) {
          const r = await api.bootstrap();
          setToken(r.token);
          setMe({ ...r.user, holdings: {}, avatar: null, payoutWallet: "" });
        } else {
          // Existing token — fetch /me to get current state
          try {
            const r = await api.me();
            setMe({ ...r.user, holdings: r.holdings });
          } catch (err) {
            // Token is invalid/expired — bootstrap a new one
            clearToken();
            const r = await api.bootstrap();
            setToken(r.token);
            setMe({ ...r.user, holdings: {}, avatar: null, payoutWallet: "" });
          }
        }
        gameWs.connect();
      } catch (err) {
        console.error("bootstrap failed:", err);
        setBootError(err.message || "Could not connect to server.");
      }
    })();
  }, []);

  // ---------- WebSocket event handlers ----------
  useEffect(() => {
    const offOpen = gameWs.on("open", () => setConnected(true));
    const offClose = gameWs.on("close", () => setConnected(false));

    const offSnapshot = gameWs.on("snapshot", (msg) => {
      setCoins(msg.coins || []);
      setLeaderboard(msg.leaderboard || []);
      if (msg.solUsd && msg.solUsd > 0) setSolUsd(msg.solUsd);
      if (msg.user) setMe((prev) => ({ ...prev, ...msg.user }));
      // Seed priceHistory with compact snippets from snapshot so sparklines
      // render immediately without a separate request per coin
      const seeded = {};
      for (const c of msg.coins || []) {
        if (c.history && c.history.length > 0) seeded[c.mint] = c.history;
      }
      if (Object.keys(seeded).length > 0) {
        setPriceHistory((prev) => ({ ...seeded, ...prev }));
      }
      // Subscribe to all coins in the initial snapshot so we get tick updates
      const mints = (msg.coins || []).map((c) => c.mint);
      if (mints.length > 0) gameWs.subscribe(mints);
    });

    const offSolPrice = gameWs.on("sol-price", (msg) => {
      if (msg.usd && msg.usd > 0) setSolUsd(msg.usd);
    });

    const offNewToken = gameWs.on("new-token", (msg) => {
      setCoins((prev) => {
        if (prev.find((c) => c.mint === msg.coin.mint)) return prev;
        return [msg.coin, ...prev].slice(0, 200);
      });
      gameWs.subscribe([msg.coin.mint]);
      // Flash this coin for 1 second
      setFlashingMints((prev) => {
        const next = new Set(prev);
        next.add(msg.coin.mint);
        return next;
      });
      setTimeout(() => {
        setFlashingMints((prev) => {
          const next = new Set(prev);
          next.delete(msg.coin.mint);
          return next;
        });
      }, 1100);
    });

    const offTick = gameWs.on("tick", (msg) => {
      setCoins((prev) =>
        prev.map((c) => {
          if (c.mint !== msg.mint) return c;
          const newMcap = msg.mcapSol ?? c.mcapSol;
          const newAth = Math.max(c.athMcap || 0, newMcap || 0, msg.athMcap || 0);
          // Check for ATH cross
          const lastAth = lastAthRef.current[c.mint] || c.athMcap || 0;
          if (newAth > lastAth + 0.0001) {
            lastAthRef.current[c.mint] = newAth;
            setAthFlash((prev) => {
              const next = new Set(prev);
              next.add(c.mint);
              return next;
            });
            setTimeout(() => {
              setAthFlash((prev) => {
                const next = new Set(prev);
                next.delete(c.mint);
                return next;
              });
            }, 1200);
          }
          return {
            ...c,
            vSol: msg.vSol ?? c.vSol,
            vTok: msg.vTok ?? c.vTok,
            mcapSol: newMcap,
            athMcap: newAth,
            // Use msg.price for migrated coins so trade panel/portfolio update
            raydiumPrice: (c.migrated || msg.migrated) && msg.price ? msg.price : c.raydiumPrice,
            migrated: msg.migrated || c.migrated,
          };
        })
      );
      // Append to price history (cap client-side at 240 points to mirror server)
      if (msg.price && msg.mint) {
        setPriceHistory((prev) => {
          const arr = prev[msg.mint] || [];
          const next = [...arr, { p: msg.price, t: Date.now() }];
          if (next.length > 240) next.splice(0, next.length - 240);
          return { ...prev, [msg.mint]: next };
        });
      }
    });

    const offRugged = gameWs.on("rugged", (msg) => {
      setCoins((prev) =>
        prev.map((c) =>
          c.mint === msg.mint
            ? {
                ...c,
                rugged: true,
                ruggedAt: msg.ruggedAt,
                rugPrice: msg.rugPrice,
                athMcap: msg.athMcap,
                finalMcap: msg.finalMcap,
              }
            : c
        )
      );
      // If the user holds this coin, raise an immediate educational alert
      // explaining what happened to their position.
      setMe((prev) => {
        if (!prev) return prev;
        const h = prev.holdings?.[msg.mint];
        if (h && h.tokens > 0) {
          // Find the coin from the latest snapshot for the symbol
          const c = coins.find((cc) => cc.mint === msg.mint);
          setRugAlert({
            coin: c || { mint: msg.mint, symbol: msg.mint.slice(0, 6) + "…" },
            kind: "rugged",
            athMcap: msg.athMcap,
            finalMcap: msg.finalMcap,
            rugPrice: msg.rugPrice,
            tokens: h.tokens,
          });
        }
        return prev;
      });
    });

    const offLiveUpdate = gameWs.on("live-update", (msg) => {
      const liveSet = new Set(msg.live || []);
      setCoins((prev) =>
        prev.map((c) => ({ ...c, live: liveSet.has(c.mint) }))
      );
    });

    const offMoversUpdate = gameWs.on("movers-update", (msg) => {
      // Merge mover stats into existing coins
      const byMint = {};
      for (const m of msg.movers || []) byMint[m.mint] = m;
      setCoins((prev) =>
        prev.map((c) => {
          const m = byMint[c.mint];
          if (!m) return c;
          return {
            ...c,
            pct1h: m.pct1h,
            pct1hExact: m.pct1hExact,
            sampleAgeMs: m.sampleAgeMs,
            vol1hSol: m.vol1hSol,
            trades1h: m.trades1h,
          };
        })
      );
    });

    const offHistory = gameWs.on("history", (msg) => {
      if (!msg.mint || !Array.isArray(msg.history)) return;
      setPriceHistory((prev) => ({ ...prev, [msg.mint]: msg.history }));
    });

    const offMigrated = gameWs.on("migrated", (msg) => {
      const pauseUntil = msg.migratedAt && msg.pauseMs
        ? msg.migratedAt + msg.pauseMs
        : Date.now() + (msg.pauseMs || 10000);
      setCoins((prev) =>
        prev.map((c) =>
          c.mint === msg.mint
            ? {
                ...c,
                migrated: true,
                pool: msg.pool || "pump-amm",
                poolAddr: msg.poolAddr || c.poolAddr,
                tradingPausedUntil: pauseUntil,
              }
            : c
        )
      );
    });

    const offTradingResumed = gameWs.on("trading-resumed", (msg) => {
      setCoins((prev) =>
        prev.map((c) =>
          c.mint === msg.mint
            ? { ...c, tradingPausedUntil: 0, pool: msg.pool || c.pool }
            : c
        )
      );
    });

    const offLeaderboard = gameWs.on("leaderboard", (msg) => {
      setLeaderboard(msg.leaderboard || []);
    });

    const offUserUpdate = gameWs.on("user-update", (msg) => {
      setMe((prev) => {
        if (!prev) return prev;
        const next = { ...prev };
        if (msg.vSol != null) next.vSol = msg.vSol;
        if (msg.holdings) next.holdings = msg.holdings;
        if (msg.displayName) next.displayName = msg.displayName;
        if (msg.avatar !== undefined) next.avatar = msg.avatar;
        if (msg.payoutWallet !== undefined) next.payoutWallet = msg.payoutWallet;
        return next;
      });
    });

    return () => {
      offOpen();
      offClose();
      offSnapshot();
      offSolPrice();
      offNewToken();
      offTick();
      offHistory();
      offMigrated();
      offTradingResumed();
      offRugged();
      offLiveUpdate();
      offMoversUpdate();
      offLeaderboard();
      offUserUpdate();
    };
  }, []);

  // ---------- fetch price history when a coin is selected ----------
  useEffect(() => {
    if (selected) {
      gameWs.requestHistory(selected);
    }
  }, [selected]);

  // ---------- filter & sort coins for market view ----------
  const myHoldingMints = useMemo(
    () => new Set(Object.keys(me?.holdings || {})),
    [me?.holdings]
  );

  const filteredCoins = useMemo(() => {
    // Hide rugged coins UNLESS the user holds them — they need to be able to sell.
    let list = coins.filter((c) => !c.rugged || myHoldingMints.has(c.mint));
    // Hide coins under $3K USD mcap — too small to be interesting, just noise.
    // (Held coins still pass through so the user can sell them at any price.)
    const MIN_USD_MCAP = 3000;
    list = list.filter((c) => {
      const mcapUsd = (c.mcapSol || 0) * solUsd;
      return mcapUsd >= MIN_USD_MCAP || myHoldingMints.has(c.mint);
    });

    if (marketFilter === "live") {
      // Only coins currently streaming on pump.fun
      list = list.filter((c) => c.live);
      list = [...list].sort((a, b) => (b.mcapSol || 0) - (a.mcapSol || 0));
    } else if (marketFilter === "new") {
      // Newest first
      list = [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } else if (marketFilter === "movers") {
      // Movers algorithm:
      //   - Coin must be older than 1 hour (we don't trust price action on baby coins)
      //   - Score = pct1h + (pct1h volume bonus) + (age tier bonus)
      //   - Reject anything with negative or null pct1h
      const now = Date.now();
      const ONE_HOUR = 60 * 60 * 1000;
      const ONE_DAY = 24 * ONE_HOUR;

      const scored = list
        .filter((c) => {
          // Need to be at least an hour old
          const age = now - (c.createdAt || 0);
          if (age < ONE_HOUR) return false;
          // Need a positive 1h move (any positive — sorting handles ranking)
          if (c.pct1h == null || c.pct1h <= 0) return false;
          return true;
        })
        .map((c) => {
          const age = now - (c.createdAt || 0);
          // Day+ revival bonus — older coins moving 20%+ are notable
          let ageBonus = 0;
          if (age >= ONE_DAY && c.pct1h >= 20) ageBonus = 50;
          else if (age >= 6 * ONE_HOUR && c.pct1h >= 20) ageBonus = 25;
          // Volume bonus — log-scale so a 100 SOL volume coin doesn't drown out a 5 SOL gainer
          const volBonus = c.vol1hSol > 0 ? Math.log10(1 + c.vol1hSol) * 10 : 0;
          // Inexact 1h sample = penalty (we're guessing more)
          const exactPenalty = c.pct1hExact ? 0 : -10;
          const score = (c.pct1h || 0) + ageBonus + volBonus + exactPenalty;
          return { ...c, _score: score };
        })
        .sort((a, b) => b._score - a._score);

      // Group: 20%+ gainers first (the "movers" header), then the rest as "potential"
      const big = scored.filter((c) => c.pct1h >= 20);
      const small = scored.filter((c) => c.pct1h < 20);
      list = [...big, ...small];
    } else {
      // mc — highest market cap first
      list = [...list].sort((a, b) => (b.mcapSol || 0) - (a.mcapSol || 0));
    }
    return list.slice(0, 100);
  }, [coins, marketFilter, myHoldingMints, solUsd]);

  // ---------- ensure we're subscribed to all visible coins for live updates ----------
  // Without this, coins that come into view (from filter changes, scrolling
  // new tokens in, etc.) might not get tick events.
  useEffect(() => {
    const mints = filteredCoins.map((c) => c.mint);
    if (mints.length > 0) gameWs.subscribe(mints);
  }, [filteredCoins]);

  // ---------- 1Hz ticker — drives the migration-pause countdown ----------
  // Some UI shows "paused for Ns…" — without a tick we'd freeze the count.
  // Cheap: just bumps a state value; React re-renders, banner recomputes Ns.
  const [, _bumpClock] = useState(0);
  useEffect(() => {
    const id = setInterval(() => _bumpClock((n) => (n + 1) & 0xff), 1000);
    return () => clearInterval(id);
  }, []);
  const portfolio = useMemo(() => {
    if (!me) return { holdings: [], total: 0 };
    const rows = Object.entries(me.holdings || {})
      .map(([mint, h]) => {
        const c = coins.find((cc) => cc.mint === mint);
        if (!c || !h.tokens) return null;
        let px;
        if (c.rugged) px = c.rugPrice || 0;
        else if (c.migrated) px = c.raydiumPrice || 0;
        else px = priceFromCurve(c.vSol, c.vTok);
        const value = px * h.tokens;
        const pnl = value - h.costBasis;
        const pnlPct = h.costBasis > 0 ? (pnl / h.costBasis) * 100 : 0;
        return {
          coin: c,
          tokens: h.tokens,
          costBasis: h.costBasis,
          value,
          pnl,
          pnlPct,
          locked: c.migrated,
          rugged: c.rugged,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.value - a.value);
    const total = (me.vSol || 0) + rows.reduce((s, r) => s + r.value, 0);
    return { holdings: rows, total };
  }, [me, coins]);

  // ---------- trade ----------
  // NEVER blocks the trade. Fires immediately. If the coin is rugged or has
  // a high-severity rug pattern, raises an educational modal AFTER the
  // trade resolves. User clicks OK to continue trading.
  const executeTrade = async (mint, side, amount) => {
    if (!me) return;
    const amt = parseFloat(amount);
    if (!amt || amt <= 0) return showToast("invalid amount", "err");

    setPendingTrade({ mint, side, amount: amt });
    showToast(`Order submitted… ~${TRADE_DELAY_MS}ms execution delay`, "info");

    let tradeResult = null;
    let tradeErr = null;
    try {
      tradeResult = await api.trade(mint, side, amt);
    } catch (err) {
      tradeErr = err;
    }
    setPendingTrade(null);

    const c = coins.find((cc) => cc.mint === mint);
    const hist = priceHistory[mint] || [];
    const pat = detectRugPattern(hist);

    // After trade resolves, decide what to alert the user about
    if (tradeErr) {
      const msg = tradeErr.message || "trade failed";
      // If the error looks like a rug-related lock, raise the visual alert
      if (c && c.rugged) {
        setRugAlert({
          coin: c,
          kind: "rugged",
          message: msg,
          rugPrice: c.rugPrice,
          athMcap: c.athMcap,
          finalMcap: c.mcapSol,
        });
      } else {
        showToast(msg, "err");
      }
      return;
    }

    // Trade succeeded
    showToast(
      side === "buy"
        ? `Filled: +${fmtCompact(tradeResult.tokenDelta)} tokens`
        : `Filled: +${fmt(tradeResult.vSolDelta, 4)} vSOL  (2× real-coin bonus)`,
      "ok"
    );

    // If they BOUGHT a chart with a high-severity pattern, raise an
    // educational alert AFTER the buy goes through. They've already paid;
    // this is just to teach them why they probably just wasted money.
    if (side === "buy" && c && pat.suspicious && pat.severity === "high") {
      setRugAlert({
        coin: c,
        kind: "pattern",
        reason: pat.reason,
        amount: amt,
      });
    }
  };

  // ---------- account actions ----------
  const updateName = async (nm) => {
    if (!nm) return showToast("name required", "err");
    if (nm.length > MAX_NAME_LEN) return showToast(`max ${MAX_NAME_LEN} chars`, "err");
    if (!NAME_RE.test(nm)) return showToast("letters/numbers/_ only", "err");
    try {
      await api.setName(nm);
      setMe((prev) => ({ ...prev, displayName: nm }));
      showToast("name updated", "ok");
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  const setPassword = async (pw) => {
    if (!pw || pw.length < 4) return showToast("password too short", "err");
    try {
      await api.setPassword(pw);
      showToast("password set — you can log back in with this address", "ok");
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  const updatePayout = async (addr) => {
    try {
      await api.setPayout(addr);
      setMe((prev) => ({ ...prev, payoutWallet: addr.trim() }));
      showToast(addr ? "payout wallet saved" : "payout wallet cleared", "ok");
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  const uploadAvatar = async (file) => {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) return showToast("max 2MB", "err");
    try {
      const r = await api.uploadAvatar(file);
      setMe((prev) => ({ ...prev, avatar: r.avatar }));
      showToast("avatar updated", "ok");
    } catch (err) {
      showToast(err.message, "err");
    }
  };

  const doLogin = async () => {
    setLoginErr("");
    try {
      const r = await api.login(loginAddr.trim(), loginPw);
      setToken(r.token);
      setMe({ ...r.user, holdings: {} });
      // Reconnect WS with new token
      gameWs.disconnect();
      gameWs.alive = true;
      gameWs.connect();
      // Refetch full state
      const me2 = await api.me();
      setMe({ ...me2.user, holdings: me2.holdings });
      setShowLogin(false);
      setLoginAddr("");
      setLoginPw("");
      showToast(`welcome back, ${r.user.displayName}`, "ok");
    } catch (err) {
      setLoginErr(err.message || "login failed");
    }
  };

  const doLogout = () => {
    clearToken();
    gameWs.disconnect();
    setMe(null);
    setShowProfile(false);
    setShowLogin(true);
    // Re-bootstrap as anon
    (async () => {
      const r = await api.bootstrap();
      setToken(r.token);
      setMe({ ...r.user, holdings: {}, avatar: null, payoutWallet: "" });
      gameWs.alive = true;
      gameWs.connect();
    })();
  };

  // ---------- render ----------
  if (bootError) {
    return (
      <div className="vpump boot-error">
        <style>{CSS}</style>
        <div className="empty">
          <div className="empty-asci">{`  ╔══════════════════╗
  ║  CONNECT FAILED  ║
  ╚══════════════════╝`}</div>
          <p>{bootError}</p>
          <p className="dim">Make sure all backend services are running on :4000 and :4001</p>
        </div>
      </div>
    );
  }

  if (!me) return (
    <div className="vpump">
      <style>{CSS}</style>
      <div className="empty">
        <div className="empty-asci">loading…</div>
      </div>
    </div>
  );

  const selectedCoin = selected ? coins.find((c) => c.mint === selected) : null;

  return (
    <div className="vpump">
      <style>{CSS}</style>

      <header className="hdr">
        <div className="brand">
          <span className="brand-mark">v</span>
          <span className="brand-name">PUMP</span>
          <span className="brand-tag">virtual trading arena</span>
          <span className="sol-rate" title="SOL/USD price (refreshes every minute)">
            SOL ${solUsd.toFixed(2)}
          </span>
        </div>
        <div className="hdr-stats">
          <div className="stat">
            <span className="stat-l">portfolio</span>
            <span className="stat-v">{fmtUsd(portfolio.total * solUsd)}</span>
            <span className="stat-sub dim">{fmt(portfolio.total, 3)} vSOL</span>
          </div>
          <div className="stat">
            <span className="stat-l">cash</span>
            <span className="stat-v">{fmtUsd((me.vSol || 0) * solUsd)}</span>
            <span className="stat-sub dim">{fmt(me.vSol, 3)} vSOL</span>
          </div>
          <div className="stat prize-stat">
            <span className="stat-l">payouts</span>
            <span className="stat-v">live stream</span>
          </div>
          <button className="profile-btn" onClick={() => setShowProfile(true)}>
            {me.avatar ? (
              <img src={me.avatar} alt="" />
            ) : (
              <div className="avatar-placeholder" style={{ background: stringColor(me.addr) }}>
                {me.displayName?.[0]?.toUpperCase()}
              </div>
            )}
            <span>{me.displayName}</span>
          </button>
        </div>
      </header>

      <nav className="tabs">
        <button className={tab === "market" ? "on" : ""} onClick={() => setTab("market")}>MARKET</button>
        <button className={tab === "portfolio" ? "on" : ""} onClick={() => setTab("portfolio")}>PORTFOLIO</button>
        <button className={tab === "leaderboard" ? "on" : ""} onClick={() => setTab("leaderboard")}>LEADERBOARD</button>
        <div className="tab-spacer" />
        <div className="ticker">
          <span className={`dot ${connected ? "" : "off"}`} />
          {connected ? `live · ${coins.length} coins` : "connecting…"}
        </div>
      </nav>

      <main className="main">
        {tab === "market" && (
          <div className="market-grid">
            <div className="coins-col">
              <div className="market-filters">
                <button
                  className={marketFilter === "movers" ? "on movers-on" : ""}
                  onClick={() => setMarketFilter("movers")}
                  title="Top movers — biggest 1h gainers"
                >🚀 MOVERS</button>
                <button
                  className={marketFilter === "new" ? "on" : ""}
                  onClick={() => setMarketFilter("new")}
                  title="Recently launched"
                >NEW</button>
                <button
                  className={marketFilter === "mc" ? "on" : ""}
                  onClick={() => setMarketFilter("mc")}
                  title="By market cap"
                >MC</button>
                <button
                  className={marketFilter === "live" ? "on" : ""}
                  onClick={() => setMarketFilter("live")}
                  title="Currently livestreaming on pump.fun"
                >LIVE</button>
                <span className="filter-count dim">
                  {filteredCoins.length} {marketFilter === "live" ? "streaming" : marketFilter === "movers" ? "trending" : "coins"}
                </span>
              </div>
              <div className="coins-hd">
                <span>token</span>
                <span>chart</span>
                <span>{marketFilter === "movers" ? "1h Δ / mcap" : "mcap"}</span>
                <span>vs ATH</span>
              </div>
              <div className="coins-list">
                {filteredCoins.length === 0 && (
                  <div className="port-empty">
                    {marketFilter === "live"
                      ? "no coins streaming right now — check back soon"
                      : marketFilter === "movers"
                      ? "no trending coins yet — building 1h history. wait a few minutes."
                      : "waiting for live coins to come through…"}
                  </div>
                )}
                {filteredCoins.map((c) => {
                  const price = c.rugged ? (c.rugPrice || 0) : c.migrated ? c.raydiumPrice : priceFromCurve(c.vSol, c.vTok);
                  const mcap = c.mcapSol || price * TOTAL_SUPPLY;
                  const ath = c.athMcap || mcap;
                  const progress = Math.min(100, (mcap / MIGRATION_MCAP_SOL) * 100);
                  const age = c.createdAt ? Math.max(0, Math.floor((Date.now() - c.createdAt) / 60000)) : 0;
                  const ageHours = age / 60;
                  const hist = priceHistory[c.mint] || [];
                  const isFlashing = flashingMints.has(c.mint);
                  const iHold = myHoldingMints.has(c.mint);
                  const showDelta = marketFilter === "movers" && c.pct1h != null;
                  const isBigMover = c.pct1h != null && c.pct1h >= 20;
                  return (
                    <button
                      key={c.mint}
                      className={
                        `coin-row ${selected === c.mint ? "sel" : ""} ` +
                        `${c.migrated ? "migrated" : ""} ${c.rugged ? "rugged" : ""} ` +
                        `${isFlashing ? "flash" : ""} ${isBigMover && marketFilter === "movers" ? "big-mover" : ""}`
                      }
                      onClick={() => setSelected(c.mint)}
                    >
                      <div className="coin-left">
                        <CoinAvatar coin={c} size={40} />
                        <div>
                          <div className="coin-sym">
                            {c.symbol || c.mint.slice(0, 6)}
                            {c.live && <span className="live-pip" title="streaming on pump.fun">● LIVE</span>}
                            {iHold && c.rugged && <span className="badge lock" style={{ marginLeft: 6 }}>RUGGED — YOU HOLD</span>}
                          </div>
                          <div className="coin-meta">
                            {c.name || "—"} · {ageHours >= 24 ? `${(ageHours / 24).toFixed(1)}d` : `${age}m`} · {c.mint.slice(0, 6)}…
                          </div>
                        </div>
                      </div>
                      <div className="coin-chart">
                        <Sparkline data={hist} height={28} />
                      </div>
                      <div className="coin-mcap">
                        {showDelta && (
                          <div className={`pct1h ${c.pct1h >= 0 ? "pos" : "neg"} ${isBigMover ? "huge" : ""}`}>
                            {c.pct1h >= 0 ? "+" : ""}{c.pct1h.toFixed(1)}%
                            {!c.pct1hExact && <span className="approx" title="approximate — less than 1h of price history">≈</span>}
                          </div>
                        )}
                        <div className="mcap-usd">
                          <CountUp value={mcap * solUsd} format={fmtUsd} durationMs={500} />
                        </div>
                        <div className="mcap-sol dim">
                          <CountUp value={mcap} format={(v) => fmtCompact(v) + " SOL"} durationMs={500} />
                        </div>
                      </div>
                      <div className="coin-prog">
                        {c.rugged ? (
                          <span className="badge rug">RUGGED</span>
                        ) : c.migrated ? (
                          <span className="badge mig">
                            {(c.pool || "pump-amm").replace(/[-_]/g, " ").toUpperCase()}
                          </span>
                        ) : (
                          (() => {
                            const ath = c.athMcap || mcap;
                            const pctOfAth = ath > 0 ? (mcap / ath) * 100 : 0;
                            // "At ATH" within 0.5% — glow gold. Below — fade to dim green.
                            const atAth = pctOfAth >= 99.5;
                            return (
                              <div className={`athbar ${atAth ? "at-ath" : ""} ${athFlash.has(c.mint) ? "ath-flash" : ""}`}>
                                <div className="athbar-fill" style={{ width: pctOfAth.toFixed(1) + "%" }} />
                                <span className="athbar-label">
                                  {atAth ? "ATH" : pctOfAth.toFixed(0) + "% of ATH"}
                                </span>
                              </div>
                            );
                          })()
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={`trade-col ${selectedCoin ? "has-selection" : ""}`}>
              {selectedCoin ? (
                <TradePanel
                  coin={selectedCoin}
                  history={priceHistory[selectedCoin.mint] || []}
                  me={me}
                  solUsd={solUsd}
                  side={tradeSide}
                  setSide={setTradeSide}
                  amount={tradeAmount}
                  setAmount={setTradeAmount}
                  pending={pendingTrade?.mint === selectedCoin.mint}
                  onExecute={() => executeTrade(selectedCoin.mint, tradeSide, tradeAmount)}
                  onClose={() => setSelected(null)}
                />
              ) : (
                <div className="empty">
                  <div className="empty-asci">{`  ╔═══════════════╗
  ║ select a coin ║
  ║   to trade    ║
  ╚═══════════════╝`}</div>
                  <p>click any token in the list to open the trade panel</p>
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "portfolio" && (
          <div className="portfolio">
            <div className="port-hd">
              <div>
                <span className="port-l">total value</span>
                <span className="port-v">{fmtUsd(portfolio.total * solUsd)}</span>
                <span className="port-sub dim">{fmt(portfolio.total, 3)} vSOL</span>
              </div>
              <div>
                <span className="port-l">cash</span>
                <span className="port-v">{fmtUsd((me.vSol || 0) * solUsd)}</span>
                <span className="port-sub dim">{fmt(me.vSol, 3)} vSOL</span>
              </div>
              <div>
                <span className="port-l">positions</span>
                <span className="port-v">{portfolio.holdings.length}</span>
              </div>
              <div>
                <span className="port-l">addr</span>
                <span className="port-v mono">{me.addr.slice(0, 12)}…</span>
              </div>
            </div>
            <div className="port-rows">
              <div className="port-row port-rh">
                <span>token</span><span>amount</span><span>cost basis</span>
                <span>value</span><span>pnl</span><span>status</span>
              </div>
              {portfolio.holdings.length === 0 && (
                <div className="port-empty">no positions yet — go buy something</div>
              )}
              {portfolio.holdings.map((h) => (
                <div key={h.coin.mint} className="port-row">
                  <span className="port-tok">
                    <CoinAvatar coin={h.coin} size={24} />
                    {h.coin.symbol || h.coin.mint.slice(0, 6)}
                  </span>
                  <span>{fmtCompact(h.tokens)}</span>
                  <span>{fmt(h.costBasis, 4)}</span>
                  <span>{fmt(h.value, 4)}</span>
                  <span className={h.pnl >= 0 ? "pos" : "neg"}>
                    {h.pnl >= 0 ? "+" : ""}{fmt(h.pnl, 4)} ({h.pnlPct.toFixed(1)}%)
                  </span>
                  <span>
                    {h.rugged ? <span className="badge rug">RUGGED</span>
                     : h.locked ? <span className="badge lock">LOCKED</span>
                     : <span className="badge live">LIVE</span>}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "leaderboard" && (
          <div className="lb">
            <div className="lb-hd">
              <h2>LEADERBOARD</h2>
              <div className="lb-prize">
                <span>live stream payouts</span>
                <strong>4 rounds · 0.5 SOL each + 1 SOL king</strong>
                <span>set a payout wallet to be eligible</span>
              </div>
            </div>
            <div className="lb-rows">
              <div className="lb-row lb-rh">
                <span>#</span><span>trader</span><span>vsol addr</span>
                <span>payout</span><span>portfolio</span>
              </div>
              {leaderboard.map((row, i) => (
                <div key={row.addr} className={`lb-row ${row.addr === me.addr ? "self" : ""}`}>
                  <span className={`rank r${i + 1}`}>{i + 1}</span>
                  <span className="lb-name">
                    {row.avatar ? (
                      <img className="lb-av" src={row.avatar} alt="" />
                    ) : (
                      <div className="lb-av ph" style={{ background: stringColor(row.addr) }}>
                        {row.displayName?.[0]?.toUpperCase()}
                      </div>
                    )}
                    {row.displayName}
                  </span>
                  <span className="mono dim">{row.addr.slice(0, 10)}…</span>
                  <span className="payout-cell">
                    {row.payoutWallet ? (
                      <span className="mono pos" title={row.payoutWallet}>
                        ✓ {row.payoutWallet.slice(0, 6)}…{row.payoutWallet.slice(-4)}
                      </span>
                    ) : (
                      <span className="dim">— no addr</span>
                    )}
                  </span>
                  <span className="lb-val">{fmt(row.total)} vSOL</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      {toast && <div key={toast.id} className={`toast ${toast.kind}`}>{toast.msg}</div>}

      {showProfile && (
        <Modal onClose={() => setShowProfile(false)} title="PROFILE">
          <ProfileEditor
            me={me}
            onName={updateName}
            onAvatar={uploadAvatar}
            onPassword={setPassword}
            onPayout={updatePayout}
            onLogout={doLogout}
            onShowLogin={() => { setShowProfile(false); setShowLogin(true); }}
          />
        </Modal>
      )}

      {showLogin && (
        <Modal onClose={() => setShowLogin(false)} title="LOG IN">
          <div className="login">
            <p className="login-help">
              Enter your vSOL address and password to restore your progress. If you haven't set a password,
              do that first from the profile menu.
            </p>
            <label>
              <span>vSOL address</span>
              <input value={loginAddr} onChange={(e) => setLoginAddr(e.target.value)} placeholder="v..." spellCheck={false} />
            </label>
            <label>
              <span>password</span>
              <input
                type="password"
                value={loginPw}
                onChange={(e) => setLoginPw(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && doLogin()}
              />
            </label>
            {loginErr && <div className="err">{loginErr}</div>}
            <button className="btn primary" onClick={doLogin}>LOG IN</button>
          </div>
        </Modal>
      )}

      {rugAlert && (
        <RugAlertModal
          alert={rugAlert}
          history={priceHistory[rugAlert.coin?.mint] || []}
          onClose={() => setRugAlert(null)}
        />
      )}
    </div>
  );
}

// ============================================================
// SUBCOMPONENTS
// ============================================================
function TradePanel({ coin, history, me, solUsd, side, setSide, amount, setAmount, pending, onExecute, onClose }) {
  let price;
  if (coin.rugged) price = coin.rugPrice || 0;
  else if (coin.migrated) price = coin.raydiumPrice;
  else price = priceFromCurve(coin.vSol, coin.vTok);
  const mcap = coin.mcapSol || price * TOTAL_SUPPLY;

  // Rug pattern detection — runs on the visible chart history
  const pattern = useMemo(() => detectRugPattern(history), [history]);

  let preview = null;
  const amt = parseFloat(amount);
  if (amt > 0 && coin.vSol && coin.vTok && !coin.rugged) {
    if (side === "buy") {
      if (coin.migrated && coin.raydiumPrice) {
        preview = { out: (amt * (1 - SPREAD_BPS / 10000)) / coin.raydiumPrice, label: "tokens (est.)" };
      } else {
        const k = coin.vSol * coin.vTok;
        const newVSol = coin.vSol + amt * (1 - SPREAD_BPS / 10000);
        const newVTok = k / newVSol;
        preview = { out: coin.vTok - newVTok, label: "tokens (est.)" };
      }
    } else if (!coin.migrated) {
      const k = coin.vSol * coin.vTok;
      const newVTok = coin.vTok + amt;
      const newVSol = k / newVTok;
      preview = { out: (coin.vSol - newVSol) * (1 - SPREAD_BPS / 10000), label: "vSOL (est.)" };
    }
  }
  // For rugged coins on sell, preview at fixed rug price
  if (amt > 0 && coin.rugged && side === "sell") {
    preview = { out: amt * (coin.rugPrice || 0) * (1 - SPREAD_BPS / 10000), label: "vSOL (locked at rug price)" };
  }

  const myHolding = me.holdings?.[coin.mint];

  // % change since first known price (lifetime chart)
  const firstPrice = history[0]?.p;
  const pctChange = firstPrice && price ? ((price - firstPrice) / firstPrice) * 100 : null;

  // If buy is forbidden, force sell side
  const buyDisabled = coin.rugged;
  const sellDisabled = coin.migrated;
  // Auto-flip side if user lands on a coin with the chosen side disabled
  useEffect(() => {
    if (side === "buy" && buyDisabled) setSide("sell");
    if (side === "sell" && sellDisabled) setSide("buy");
  }, [coin.mint, buyDisabled, sellDisabled, side, setSide]);

  return (
    <div className="trade-panel mobile-selected">
      {onClose && (
        <button className="mobile-close-btn" onClick={onClose} aria-label="back to list">
          ← back to list
        </button>
      )}
      <div className="tp-head">
        <CoinAvatar coin={coin} size={64} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2>
            {coin.symbol || coin.mint.slice(0, 8)}
            {coin.live && (
              <a
                href={`https://pump.fun/coin/${coin.mint}`}
                target="_blank"
                rel="noopener noreferrer"
                className="watch-live-btn"
                onClick={(e) => e.stopPropagation()}
              >
                ● WATCH LIVE
              </a>
            )}
          </h2>
          <CopyableMint mint={coin.mint} />
        </div>
        <div className="tp-px">
          <div className="dim">mcap</div>
          <strong>
            <CountUp value={mcap * (solUsd || 150)} format={fmtUsd} durationMs={500} />
          </strong>
          <div className="dim" style={{ fontSize: 10 }}>
            <CountUp value={mcap} format={(v) => fmtCompact(v) + " SOL"} durationMs={500} />
          </div>
          {pctChange != null && (
            <div className={pctChange >= 0 ? "pos" : "neg"} style={{ fontSize: 11, fontWeight: 700, marginTop: 2 }}>
              {pctChange >= 0 ? "+" : ""}{pctChange.toFixed(1)}% lifetime
            </div>
          )}
        </div>
      </div>

      {/* Lifetime chart — replaces the old price field */}
      <div className="chart-box">
        {history.length < 2 ? (
          <div className="chart-empty">awaiting price data…</div>
        ) : (
          <Sparkline data={history} height={120} showAxis />
        )}
      </div>

      {/* Pump.fun livestream banner — when live, link to the coin page where stream plays */}
      {coin.live && (
        <a
          className="livestream-banner"
          href={`https://pump.fun/coin/${coin.mint}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span className="live-pip">● LIVE</span>
          <span style={{ flex: 1 }}>Currently streaming on pump.fun</span>
          <span className="ls-cta">Watch ↗</span>
        </a>
      )}

      {/* Rug pattern warning — educates users about suspicious chart shapes */}
      {pattern.suspicious && !coin.rugged && (
        <div className={`pattern-warn ${pattern.severity}`}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
            <strong>{pattern.severity === "high" ? "⚠ BOT-LIKE PATTERN" : "⚠ UNUSUAL CHART"}</strong>
            <span className="dim sm">educational tip</span>
          </div>
          <p className="pattern-reason">{pattern.reason}</p>
          <p className="pattern-tip dim sm">
            Organic charts have natural buy/sell pressure with retracements. Coordinated pumps usually end in
            a hard dump. Trade carefully.
          </p>
        </div>
      )}

      {coin.rugged && (
        <div className="rug-box">
          <div><strong>⚠ RUGGED</strong> — peaked at {fmtCompact(coin.athMcap || 0)} SOL, dropped under 5k.</div>
          {myHolding ? (
            <div className="dim sm">
              You can still sell your {fmtCompact(myHolding.tokens)} tokens at the locked rug price of{" "}
              <strong>{fmt(coin.rugPrice || 0, 8)} SOL</strong>.
            </div>
          ) : (
            <div className="dim sm">Trading disabled. Removed from market.</div>
          )}
        </div>
      )}

      {coin.migrated && !coin.rugged && (() => {
        const poolLabel = (coin.pool || "pump-amm")
          .replace(/-/g, " ")
          .replace(/_/g, " ")
          .toUpperCase();
        const paused = coin.tradingPausedUntil && coin.tradingPausedUntil > Date.now();
        if (paused) {
          const secsLeft = Math.ceil((coin.tradingPausedUntil - Date.now()) / 1000);
          return (
            <div className="warn-box pause-box">
              ⏸  MIGRATING TO {poolLabel} — trading paused for {secsLeft}s while we hand off to the AMM feed…
            </div>
          );
        }
        return (
          <div className="warn-box">
            ✓ TRADING ON {poolLabel} — live AMM price feed active.
          </div>
        );
      })()}

      <div className="curve-info">
        <div><span className="dim">virtual SOL</span><strong>{fmt(coin.vSol, 3)}</strong></div>
        <div><span className="dim">virtual tokens</span><strong>{fmtCompact(coin.vTok)}</strong></div>
        <div><span className="dim">your tokens</span><strong>{myHolding ? fmtCompact(myHolding.tokens) : "0"}</strong></div>
      </div>

      <div className="side-toggle">
        <button
          className={side === "buy" ? "on buy" : ""}
          onClick={() => !buyDisabled && setSide("buy")}
          disabled={buyDisabled}
        >BUY</button>
        <button
          className={side === "sell" ? "on sell" : ""}
          onClick={() => !sellDisabled && setSide("sell")}
          disabled={sellDisabled}
        >SELL</button>
      </div>

      <div className="amt-input">
        <input type="number" step="0.0001" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={pending} />
        <span className="amt-unit">{side === "buy" ? "vSOL" : (coin.symbol || "tok")}</span>
      </div>

      <div className="quick-amts">
        {side === "buy"
          ? [10, 25, 50, 100].map((pct) => (
              <button
                key={pct}
                onClick={() => setAmount((((me.vSol || 0) * pct) / 100).toFixed(4))}
                disabled={pending}
                title={`${pct}% of your vSOL`}
              >
                {pct}%
              </button>
            ))
          : [25, 50, 75, 100].map((p) => (
              <button
                key={p}
                onClick={() => myHolding && setAmount(String((myHolding.tokens * p) / 100))}
                disabled={pending}
              >{p}%</button>
            ))}
      </div>

      {preview && (
        <div className="preview">
          <span className="dim">you receive</span>
          <strong>{fmtCompact(preview.out)} {preview.label}</strong>
          {!coin.rugged && <span className="dim">includes {SPREAD_BPS / 100}% spread</span>}
        </div>
      )}

      <button
        className={`btn-trade ${side}`}
        disabled={
          pending ||
          (side === "sell" && coin.migrated) ||
          (side === "buy" && coin.rugged) ||
          (side === "sell" && !myHolding)
        }
        onClick={onExecute}
      >
        {pending ? "EXECUTING…" : `${side.toUpperCase()} ${coin.symbol || ""}`}
      </button>

      <div className="tp-foot dim">
        ◌ server-authoritative · {TRADE_DELAY_MS}ms exec delay · {SPREAD_BPS} bps spread
      </div>
    </div>
  );
}

// ============================================================
// COUNT-UP NUMBER — animates between values like pump.fun
// ============================================================
function CountUp({ value, format, durationMs = 600, className = "" }) {
  const [displayed, setDisplayed] = useState(value);
  const fromRef = useRef(value);
  const startRef = useRef(0);
  const rafRef = useRef(null);

  useEffect(() => {
    if (value === displayed) return;
    fromRef.current = displayed;
    startRef.current = performance.now();
    const animate = (now) => {
      const t = Math.min(1, (now - startRef.current) / durationMs);
      // ease-out cubic
      const eased = 1 - Math.pow(1 - t, 3);
      const current = fromRef.current + (value - fromRef.current) * eased;
      setDisplayed(current);
      if (t < 1) rafRef.current = requestAnimationFrame(animate);
    };
    rafRef.current = requestAnimationFrame(animate);
    return () => rafRef.current && cancelAnimationFrame(rafRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, durationMs]);

  return <span className={className}>{format(displayed)}</span>;
}

// ============================================================
// COPYABLE MINT — click "..." to expand, click address to copy
// ============================================================
function CopyableMint({ mint }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(mint);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // older browsers / insecure context — fall back
      const ta = document.createElement("textarea");
      ta.value = mint;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="ca-row">
      <span
        className="ca-text mono"
        onClick={copy}
        title="click to copy"
        style={{ cursor: "pointer" }}
      >
        {expanded ? mint : `${mint.slice(0, 12)}…${mint.slice(-6)}`}
      </span>
      <button
        className="ca-btn"
        onClick={(e) => { e.stopPropagation(); setExpanded((v) => !v); }}
        title={expanded ? "collapse" : "show full address"}
      >
        {expanded ? "⤺" : "···"}
      </button>
      <button
        className="ca-btn"
        onClick={(e) => { e.stopPropagation(); copy(); }}
        title="copy address"
      >
        {copied ? "✓" : "⧉"}
      </button>
      <a
        className="ca-btn"
        href={`https://pump.fun/coin/${mint}`}
        target="_blank"
        rel="noopener noreferrer"
        title="open on pump.fun"
        onClick={(e) => e.stopPropagation()}
      >
        ↗
      </a>
    </div>
  );
}

// ============================================================
// COIN AVATAR — uses real pump.fun image when available, with multi-gateway
// fallback when IPFS gateways fail. Falls back to emoji as last resort.
// ============================================================
const IPFS_GATEWAYS = [
  null, // try original URL first
  "https://ipfs.io/ipfs/",
  "https://cloudflare-ipfs.com/ipfs/",
  "https://nftstorage.link/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
];
function rebuildIpfs(originalUrl, gatewayPrefix) {
  if (!gatewayPrefix) return originalUrl;
  // Extract the ipfs hash from any URL containing /ipfs/<hash>...
  const m = originalUrl?.match(/\/ipfs\/(.+)$/);
  if (!m) return originalUrl;
  return gatewayPrefix + m[1];
}

function CoinAvatar({ coin, size = 40 }) {
  const [gatewayIdx, setGatewayIdx] = useState(0);
  const [failed, setFailed] = useState(false);
  const className = `coin-img ${size >= 64 ? "big" : size <= 24 ? "sm" : ""}`;
  const url = rebuildIpfs(coin.image, IPFS_GATEWAYS[gatewayIdx]);
  if (coin.image && !failed) {
    return (
      <img
        className={className}
        src={url}
        alt={coin.symbol || ""}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => {
          // Try next gateway; only fall back to emoji after all gateways fail
          if (gatewayIdx < IPFS_GATEWAYS.length - 1) {
            setGatewayIdx(gatewayIdx + 1);
          } else {
            setFailed(true);
          }
        }}
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <div
      className={className}
      style={{ background: stringColor(coin.mint), width: size, height: size, fontSize: size * 0.5 }}
    >
      {symbolEmoji(coin.symbol || coin.mint)}
    </div>
  );
}

// ============================================================
// SPARKLINE — pure SVG, no deps. Gradient hugs the line and fades down.
// ============================================================
function Sparkline({ data, height = 28, showAxis = false }) {
  // Stable gradient ID per component instance — React 18 useId
  const reactId = React.useId();
  if (!data || data.length < 2) {
    return <div style={{ height, opacity: 0.3, fontSize: 10 }} className="dim">—</div>;
  }
  const w = 280;
  const h = height;
  const pad = showAxis ? 8 : 2;
  const prices = data.map((d) => d.p);
  let min = Math.min(...prices);
  let max = Math.max(...prices);
  if (min === max) {
    min *= 0.99;
    max *= 1.01;
  }
  const range = max - min;
  const xStep = (w - pad * 2) / (data.length - 1);
  const points = data
    .map((d, i) => {
      const x = pad + i * xStep;
      const y = pad + (1 - (d.p - min) / range) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const last = data[data.length - 1].p;
  const first = data[0].p;
  const isUp = last >= first;
  const stroke = isUp ? "#6ee85b" : "#ff5757";
  const gradId = `sparkGrad-${reactId.replace(/[:]/g, "_")}`;

  // Build a closed area path under the line
  const areaPoints = `${pad},${h - pad} ${points} ${(w - pad).toFixed(1)},${h - pad}`;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      style={{ width: "100%", height: h, display: "block" }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          {/* Strong color near the line, fading to transparent away from it */}
          <stop offset="0%" stopColor={stroke} stopOpacity="0.45" />
          <stop offset="40%" stopColor={stroke} stopOpacity="0.18" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={areaPoints} fill={`url(#${gradId})`} stroke="none" />
      <polyline
        points={points}
        fill="none"
        stroke={stroke}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ProfileEditor({ me, onName, onAvatar, onPassword, onPayout, onLogout, onShowLogin }) {
  const [nm, setNm] = useState(me.displayName);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [payout, setPayout] = useState(me.payoutWallet || "");
  const fileRef = useRef();

  return (
    <div className="profile">
      <div className="prof-row">
        <div className="prof-av">
          {me.avatar ? (
            <img src={me.avatar} alt="" />
          ) : (
            <div className="avatar-placeholder big" style={{ background: stringColor(me.addr) }}>
              {me.displayName?.[0]?.toUpperCase()}
            </div>
          )}
          <button className="btn ghost sm" onClick={() => fileRef.current?.click()}>change avatar</button>
          <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }}
            onChange={(e) => onAvatar(e.target.files?.[0])} />
        </div>
        <div className="prof-fields">
          <label>
            <span>display name (max 10, A-Z 0-9 _)</span>
            <input value={nm} onChange={(e) => setNm(e.target.value)} maxLength={MAX_NAME_LEN} />
            <button className="btn sm" onClick={() => onName(nm)}>save</button>
          </label>
          <label>
            <span>vSOL address</span>
            <input value={me.addr} readOnly className="mono" />
            <small className="dim">copy this — you'll need it to log back in</small>
          </label>
        </div>
      </div>

      <div className="prof-section">
        <h3>{me.passwordHash ? "CHANGE PASSWORD" : "SET PASSWORD"}</h3>
        <p className="dim sm">without a password your progress only lives in this browser. set one to play across devices.</p>
        <div className="pw-grid">
          <input type="password" placeholder="new password" value={pw} onChange={(e) => setPw(e.target.value)} />
          <input type="password" placeholder="confirm" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          <button className="btn primary" onClick={() => {
            if (pw !== pw2) return alert("passwords don't match");
            onPassword(pw); setPw(""); setPw2("");
          }}>save</button>
        </div>
      </div>

      <div className="prof-section">
        <h3>PAYOUT WALLET (OPTIONAL)</h3>
        <p className="dim sm">
          Drop a real Solana address if you want a chance at being paid out. Winners are picked manually
          from the live stream — without an address here, you can still play, you just won't be eligible for SOL.
        </p>
        <div className="payout-grid">
          <input placeholder="Solana address (e.g. 7xKX...rN9p)" value={payout}
            onChange={(e) => setPayout(e.target.value)} className="mono" spellCheck={false} />
          <button className="btn primary" onClick={() => onPayout(payout)}>save</button>
        </div>
        {me.payoutWallet ? (
          <div className="payout-status ok">
            ✓ eligible — current address: <span className="mono">{me.payoutWallet.slice(0, 8)}…{me.payoutWallet.slice(-4)}</span>
          </div>
        ) : (
          <div className="payout-status warn">○ no payout address — not eligible for SOL prizes</div>
        )}
      </div>

      <div className="prof-actions">
        <button className="btn ghost" onClick={onShowLogin}>log in to a different account</button>
        <button className="btn danger" onClick={onLogout}>log out</button>
      </div>
    </div>
  );
}

function Modal({ children, onClose, title }) {
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-hd">
          <h2>{title}</h2>
          <button className="x" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

// ============================================================
// RUG ALERT MODAL — shown after a trade on a rugged or pattern coin
// Displays an educational comparison: botted laddering vs organic.
// ============================================================
function RugAlertModal({ alert, history, onClose }) {
  // Pre-built example datasets so the user can SEE what to look for
  const bottedExample = useMemo(() => {
    // 20 perfectly-equal step-ups
    const out = [];
    let p = 1;
    for (let i = 0; i < 22; i++) {
      out.push({ p, t: i });
      p = p * 1.18; // uniform 18% per step
    }
    return out;
  }, []);

  const organicExample = useMemo(() => {
    // 22 points, mix of ups and downs, end higher than start
    const seed = [1, 1.05, 1.12, 1.08, 1.15, 1.22, 1.18, 1.30, 1.25, 1.40,
      1.35, 1.48, 1.42, 1.58, 1.50, 1.65, 1.60, 1.80, 1.72, 1.92, 1.85, 2.05];
    return seed.map((p, t) => ({ p, t }));
  }, []);

  const isRugged = alert.kind === "rugged";

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal rug-alert-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-hd rug-modal-hd">
          <h2>{isRugged ? "💀 COIN RUGGED" : "⚠ BOT-LIKE PATTERN DETECTED"}</h2>
          <button className="x" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          {isRugged ? (
            <>
              <p>
                <strong>{alert.coin?.symbol || "This coin"}</strong> just rugged.
                It peaked at <strong>{fmtCompact(alert.athMcap || 0)} SOL</strong> market cap and is now under
                the 5k floor. Dev wallet likely dumped.
              </p>
              {alert.tokens != null && alert.rugPrice != null && (
                <p className="dim">
                  Your {fmtCompact(alert.tokens)} tokens are now locked at the rug-time price of{" "}
                  <strong>{fmt(alert.rugPrice, 8)} SOL/token</strong>. You can still sell them, but no further
                  price movement.
                </p>
              )}
              {alert.message && <p className="err sm">{alert.message}</p>}
            </>
          ) : (
            <>
              <p>{alert.reason}</p>
              <p className="dim sm">
                You bought {alert.amount} vSOL of {alert.coin?.symbol || "this coin"}.
                Below: what you just bought, vs what an organic chart looks like.
              </p>
            </>
          )}

          <div className="rug-charts-side">
            <div>
              <div className="rug-chart-label bad">BOTTED / RUG PATTERN</div>
              <div className="rug-chart-box rug-bad">
                <Sparkline data={bottedExample} height={100} />
              </div>
              <p className="rug-chart-desc dim sm">
                Equal step-ups, no sells, perfectly straight stair-climb. A few wallets buying in sequence
                to make the chart look strong before dumping on new buyers.
              </p>
            </div>
            <div>
              <div className="rug-chart-label good">ORGANIC TRADING</div>
              <div className="rug-chart-box rug-good">
                <Sparkline data={organicExample} height={100} />
              </div>
              <p className="rug-chart-desc dim sm">
                Up moves followed by pullbacks, mixed buys and sells, irregular step sizes. Real demand
                meets real supply — much harder to manipulate.
              </p>
            </div>
          </div>

          {!isRugged && history.length > 5 && (
            <>
              <div className="rug-chart-label" style={{ marginTop: 12 }}>YOUR TRADE</div>
              <div className="rug-chart-box rug-bad">
                <Sparkline data={history} height={80} />
              </div>
            </>
          )}

          <div className="rug-tips">
            <h4>How to spot rugs early:</h4>
            <ul>
              <li>Equal-sized buys with no sells = bot ladder. Avoid.</li>
              <li>Vertical pump with zero retracement = coordinated buying. Almost always dumps.</li>
              <li>Look for natural pullbacks of 10-30%. Healthy charts breathe.</li>
              <li>Check holder count. If &lt;50 holders own a coin past 30k mcap, bag-holders are concentrated.</li>
              <li>Devs that bought their own coin with &gt;5% supply usually dump first.</li>
            </ul>
          </div>

          <button className="btn primary rug-ok" onClick={onClose}>OK — GOT IT</button>
        </div>
      </div>
    </div>
  );
}

// ============================================================
// CSS (same as before)
// ============================================================
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700;800&family=VT323&display=swap');
.vpump * { box-sizing: border-box; }
.vpump { font-family: 'JetBrains Mono', monospace; background: #0a0e0a; color: #d8e6cf; min-height: 100vh; font-size: 13px;
  --green: #6ee85b; --green-dim: #3a8c2c; --red: #ff5757; --bg: #0a0e0a; --bg2: #131a13; --bg3: #1c241c; --border: #2a3a2a; --dim: #6b7a64; }
.vpump button { font-family: inherit; }
.vpump .mono { font-family: 'JetBrains Mono', monospace; }
.vpump .dim { color: var(--dim); }
.vpump .pos { color: var(--green); }
.vpump .neg { color: var(--red); }
.hdr { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; background: linear-gradient(180deg, #0e150e, #0a0e0a); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 10; }
.brand { display: flex; align-items: baseline; gap: 8px; }
.brand-mark { font-family: 'VT323', monospace; font-size: 38px; color: var(--green); text-shadow: 0 0 12px rgba(110,232,91,0.5); line-height: 1; }
.brand-name { font-size: 22px; font-weight: 800; letter-spacing: 2px; }
.brand-tag { color: var(--dim); font-size: 11px; margin-left: 4px; }
.sol-rate { color: var(--green); font-size: 11px; font-weight: 700; margin-left: 12px; padding: 2px 8px; background: var(--bg2); border: 1px solid var(--border); border-radius: 3px; }
.hdr-stats { display: flex; align-items: center; gap: 18px; }
.stat { display: flex; flex-direction: column; align-items: flex-end; }
.stat-l { font-size: 10px; color: var(--dim); text-transform: uppercase; letter-spacing: 1px; }
.stat-v { font-weight: 700; color: var(--green); font-size: 14px; display: block; line-height: 1.2; }
.stat-sub { font-size: 9px; line-height: 1.2; opacity: 0.7; }
.prize-stat .stat-v { color: #ffd05a; }
.profile-btn { display: flex; align-items: center; gap: 8px; background: var(--bg2); border: 1px solid var(--border); padding: 6px 12px 6px 6px; border-radius: 4px; cursor: pointer; color: var(--green); transition: all 0.15s; }
.profile-btn:hover { background: var(--bg3); border-color: var(--green-dim); }
.profile-btn img, .avatar-placeholder { width: 28px; height: 28px; border-radius: 3px; object-fit: cover; }
.avatar-placeholder { display: flex; align-items: center; justify-content: center; font-weight: 800; color: #fff; }
.avatar-placeholder.big { width: 96px; height: 96px; font-size: 36px; }
.tabs { display: flex; align-items: center; gap: 4px; padding: 0 20px; background: var(--bg2); border-bottom: 1px solid var(--border); }
.tabs button { background: transparent; border: 0; color: var(--dim); padding: 12px 16px; cursor: pointer; font-size: 12px; font-weight: 700; letter-spacing: 1px; border-bottom: 2px solid transparent; }
.tabs button:hover { color: #d8e6cf; }
.tabs button.on { color: var(--green); border-bottom-color: var(--green); }
.tab-spacer { flex: 1; }
.ticker { color: var(--green); font-size: 11px; display: flex; align-items: center; gap: 6px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); animation: pulse 1.5s ease-in-out infinite; }
.dot.off { background: var(--red); animation: none; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
.main { padding: 20px; }
.market-grid { display: grid; grid-template-columns: 1fr 380px; gap: 20px; }
@media (max-width: 900px) { .market-grid { grid-template-columns: 1fr; } }
.coins-col { background: var(--bg2); border: 1px solid var(--border); border-radius: 4px; }
.market-filters { display: flex; align-items: center; gap: 4px; padding: 8px 14px; border-bottom: 1px solid var(--border); }
.market-filters button { background: var(--bg3); border: 1px solid var(--border); color: var(--dim); padding: 6px 14px; border-radius: 3px; cursor: pointer; font-family: inherit; font-weight: 700; letter-spacing: 1px; font-size: 11px; }
.market-filters button.on { background: var(--green); color: #000; border-color: var(--green); }
.market-filters button.on.movers-on { background: linear-gradient(90deg, #ffd05a, #6ee85b); color: #000; border-color: #ffd05a; }
.market-filters button:hover:not(.on) { color: var(--green); border-color: var(--green-dim); }
.filter-count { font-size: 10px; margin-left: auto; }
.coin-row.big-mover { background: rgba(255,208,90,0.04); border-left: 2px solid #ffd05a; padding-left: 12px; }
.coin-row.big-mover:hover { background: rgba(255,208,90,0.1); }
.pct1h { font-weight: 800; font-size: 13px; line-height: 1.2; }
.pct1h.pos { color: var(--green); }
.pct1h.neg { color: var(--red); }
.pct1h.huge { color: #ffd05a; font-size: 14px; text-shadow: 0 0 8px rgba(255,208,90,0.4); }
.pct1h .approx { font-size: 9px; opacity: 0.6; margin-left: 2px; }
.mcap-usd { color: #d8e6cf; font-weight: 700; font-size: 13px; line-height: 1.2; }
.mcap-sol { font-size: 10px; line-height: 1.2; opacity: 0.7; }
.coin-row.big-mover .mcap-usd { color: #ffd05a; }
.mcap-val { color: #d8e6cf; font-weight: 600; font-size: 11px; opacity: 0.75; }
.live-pip { display: inline-block; color: var(--red); font-size: 9px; font-weight: 800; letter-spacing: 1px; margin-left: 6px; vertical-align: middle; animation: pulse 1.5s ease-in-out infinite; }
.coin-row.flash { animation: flashNew 1.1s ease-out; }
@keyframes flashNew {
  0% { background: rgba(110,232,91,0.5); box-shadow: inset 3px 0 0 var(--green); }
  100% { background: transparent; box-shadow: none; }
}
.coin-row.rugged { opacity: 0.6; }
.coin-row.rugged .coin-sym { color: var(--red); text-decoration: line-through; }
.badge.rug { background: var(--red); color: #fff; }
.rug-box { background: rgba(255,87,87,0.1); border: 1px solid var(--red); color: var(--red); padding: 10px; border-radius: 3px; font-size: 12px; margin-bottom: 12px; }
.rug-box strong { letter-spacing: 1px; }
.rug-box .dim.sm { color: #d8e6cf; opacity: 0.7; font-size: 11px; margin-top: 4px; }
.livestream-banner { display: flex; align-items: center; gap: 10px; background: linear-gradient(90deg, rgba(255,87,87,0.15), rgba(255,87,87,0.05)); border: 1px solid var(--red); padding: 10px 12px; border-radius: 3px; margin-bottom: 12px; text-decoration: none; color: var(--red); font-size: 12px; font-weight: 700; transition: all 0.15s; }
.livestream-banner:hover { background: rgba(255,87,87,0.25); transform: translateY(-1px); }
.livestream-banner .ls-cta { margin-left: auto; color: var(--green); }
.coins-hd, .coin-row { display: grid; grid-template-columns: 2fr 1.4fr 1fr 1.2fr; gap: 12px; padding: 10px 14px; align-items: center; }
.coins-hd { font-size: 10px; text-transform: uppercase; color: var(--dim); letter-spacing: 1px; border-bottom: 1px solid var(--border); }
.coin-row { background: transparent; border: 0; border-bottom: 1px solid #1a221a; color: inherit; cursor: pointer; text-align: left; font-family: inherit; font-size: 13px; transition: background 0.1s; }
.coin-row:hover { background: var(--bg3); }
.coin-row.sel { background: rgba(110,232,91,0.08); border-left: 2px solid var(--green); padding-left: 12px; }
.coin-row.migrated { opacity: 0.85; }
.coin-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.coin-left > div:last-child { min-width: 0; }
.coin-img { width: 40px; height: 40px; border-radius: 4px; display: flex; align-items: center; justify-content: center; font-size: 22px; flex-shrink: 0; object-fit: cover; }
.coin-img.sm { width: 24px; height: 24px; font-size: 14px; }
.coin-img.big { width: 64px; height: 64px; font-size: 36px; }
img.coin-img { background: var(--bg3); }
.coin-sym { font-weight: 800; color: var(--green); letter-spacing: 0.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.coin-meta { font-size: 10px; color: var(--dim); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.coin-chart { width: 100%; min-width: 0; }
.coin-mcap { color: #d8e6cf; font-weight: 600; }
.coin-prog { display: flex; align-items: center; }
.chart-box { background: var(--bg); border: 1px solid var(--border); border-radius: 3px; padding: 8px; margin-bottom: 12px; }
.chart-empty { height: 120px; display: flex; align-items: center; justify-content: center; color: var(--dim); font-size: 11px; }
.progbar { position: relative; flex: 1; height: 16px; background: #1a221a; border-radius: 2px; overflow: hidden; transition: box-shadow 0.2s; }
.progfill { height: 100%; background: linear-gradient(90deg, var(--green-dim), var(--green)); transition: width 0.5s; }
.progbar span { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; color: #000; mix-blend-mode: screen; }
.progbar.ath-flash { animation: athFlash 1.2s ease-out; box-shadow: 0 0 0 1px #ffd05a, 0 0 16px rgba(255,208,90,0.6); }
.progbar.ath-flash .progfill { background: linear-gradient(90deg, #ffb347, #ffd05a); }
@keyframes athFlash {
  0% { box-shadow: 0 0 0 2px #ffd05a, 0 0 24px rgba(255,208,90,1); }
  100% { box-shadow: 0 0 0 0 transparent, 0 0 0 transparent; }
}

/* ATH-based bar — width = current/ATH%. Glows gold while at ATH. */
.athbar {
  position: relative; flex: 1; height: 18px; background: #1a221a;
  border-radius: 2px; overflow: hidden; transition: box-shadow 0.3s;
}
.athbar-fill {
  height: 100%; background: linear-gradient(90deg, var(--green-dim), var(--green));
  transition: width 0.6s ease-out, background 0.3s;
}
.athbar-label {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 800; color: #d8e6cf; letter-spacing: 0.5px;
  text-shadow: 0 0 4px rgba(0,0,0,0.8);
}
.athbar.at-ath {
  box-shadow: 0 0 0 1px #ffd05a, 0 0 14px rgba(255,208,90,0.5);
  animation: athGlow 1.6s ease-in-out infinite;
}
.athbar.at-ath .athbar-fill {
  background: linear-gradient(90deg, #ffa726, #ffd05a, #fff3a0);
}
.athbar.at-ath .athbar-label { color: #1a1a1a; font-weight: 900; }
@keyframes athGlow {
  0%, 100% { box-shadow: 0 0 0 1px #ffd05a, 0 0 12px rgba(255,208,90,0.4); }
  50% { box-shadow: 0 0 0 1px #ffd05a, 0 0 22px rgba(255,208,90,0.85); }
}
/* Brief flash when first crossing into ATH territory */
.athbar.ath-flash { animation: athFlash 1.2s ease-out; }

.watch-live-btn {
  display: inline-flex; align-items: center; gap: 4px;
  margin-left: 12px; padding: 4px 10px; border-radius: 3px;
  background: var(--red); color: #fff; font-size: 10px; font-weight: 800;
  letter-spacing: 1px; text-decoration: none;
  animation: pulse 1.5s ease-in-out infinite;
  vertical-align: middle;
}
.watch-live-btn:hover { filter: brightness(1.2); }

.pattern-warn {
  background: rgba(255,87,87,0.08); border: 1px solid var(--red);
  padding: 10px 12px; border-radius: 3px; margin-bottom: 12px;
  font-size: 12px;
}
.pattern-warn.high { border-left: 3px solid var(--red); }
.pattern-warn.low { border-color: #ffd05a; background: rgba(255,208,90,0.08); }
.pattern-warn.low strong { color: #ffd05a; }
.pattern-warn strong { color: var(--red); letter-spacing: 1px; }
.pattern-reason { margin: 6px 0 4px; color: #d8e6cf; font-size: 11px; line-height: 1.4; }
.pattern-tip { font-size: 10px; line-height: 1.4; }

/* Rug alert modal */
.rug-alert-modal { max-width: 640px; }
.rug-modal-hd { background: linear-gradient(90deg, rgba(255,87,87,0.2), transparent); }
.rug-modal-hd h2 { color: var(--red); }
.rug-charts-side { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 16px 0; }
.rug-chart-label { font-size: 11px; font-weight: 800; letter-spacing: 1px; margin-bottom: 4px; }
.rug-chart-label.bad { color: var(--red); }
.rug-chart-label.good { color: var(--green); }
.rug-chart-box { background: var(--bg); border: 1px solid var(--border); border-radius: 3px; padding: 6px; }
.rug-chart-box.rug-bad { border-color: var(--red); }
.rug-chart-box.rug-good { border-color: var(--green-dim); }
.rug-chart-desc { margin: 6px 0 0; font-size: 10px; line-height: 1.4; }
.rug-tips { background: var(--bg); border-left: 3px solid var(--green); padding: 12px 14px; border-radius: 3px; margin: 14px 0; }
.rug-tips h4 { margin: 0 0 8px; color: var(--green); font-size: 12px; letter-spacing: 1px; }
.rug-tips ul { margin: 0; padding-left: 18px; font-size: 12px; line-height: 1.6; color: #d8e6cf; }
.rug-tips li { margin-bottom: 4px; }
.rug-ok { width: 100%; padding: 14px; font-size: 14px; }
.badge { font-size: 9px; font-weight: 800; padding: 2px 6px; border-radius: 2px; letter-spacing: 1px; text-transform: uppercase; }
.badge.mig { background: #6a3df0; color: #fff; }
.badge.lock { background: var(--red); color: #fff; }
.badge.live { background: var(--green-dim); color: #000; }
.trade-col { position: sticky; top: 80px; align-self: flex-start; }
.trade-panel { background: var(--bg2); border: 1px solid var(--border); border-radius: 4px; padding: 16px; }
.tp-head { display: flex; gap: 12px; align-items: center; margin-bottom: 14px; }
.tp-head h2 { margin: 0; font-size: 18px; color: var(--green); letter-spacing: 1px; }
.tp-px { margin-left: auto; text-align: right; font-size: 12px; }
.tp-px strong { display: block; font-size: 16px; color: #fff; margin: 2px 0; }
.ca-row { display: flex; align-items: center; gap: 4px; margin-top: 4px; flex-wrap: wrap; }
.ca-text { color: var(--dim); font-size: 11px; word-break: break-all; padding: 2px 4px; border-radius: 2px; transition: background 0.1s; user-select: all; }
.ca-text:hover { background: var(--bg3); color: var(--green); }
.ca-btn { background: var(--bg3); border: 1px solid var(--border); color: var(--dim); cursor: pointer; padding: 2px 6px; border-radius: 2px; font-size: 11px; font-family: inherit; line-height: 1.2; text-decoration: none; display: inline-flex; align-items: center; }
.ca-btn:hover { background: var(--green-dim); color: #000; border-color: var(--green); }
.warn-box { background: rgba(255,208,90,0.1); border: 1px solid #ffd05a; color: #ffd05a; padding: 8px 10px; border-radius: 3px; font-size: 11px; margin-bottom: 12px; }
.warn-box.pause-box { background: rgba(110,232,91,0.08); border-color: var(--green); color: var(--green); animation: pulse 2s ease-in-out infinite; }
.curve-info { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; background: var(--bg); padding: 10px; border-radius: 3px; margin-bottom: 12px; font-size: 11px; }
.curve-info span { display: block; font-size: 9px; }
.curve-info strong { font-size: 13px; color: #d8e6cf; }
.side-toggle { display: flex; gap: 4px; margin-bottom: 10px; }
.side-toggle button { flex: 1; padding: 10px; background: var(--bg3); border: 1px solid var(--border); color: var(--dim); cursor: pointer; font-weight: 800; letter-spacing: 1px; border-radius: 3px; }
.side-toggle button.on.buy { background: var(--green-dim); color: #000; border-color: var(--green); }
.side-toggle button.on.sell { background: #6a1f1f; color: #fff; border-color: var(--red); }
.amt-input { position: relative; margin-bottom: 8px; }
.amt-input input { width: 100%; padding: 12px 60px 12px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 3px; color: var(--green); font-family: inherit; font-size: 18px; font-weight: 700; }
.amt-input input:focus { outline: 0; border-color: var(--green); }
.amt-unit { position: absolute; right: 12px; top: 50%; transform: translateY(-50%); color: var(--dim); font-size: 12px; font-weight: 700; }
.quick-amts { display: flex; gap: 4px; margin-bottom: 12px; }
.quick-amts button { flex: 1; padding: 6px; background: var(--bg3); border: 1px solid var(--border); color: var(--dim); cursor: pointer; border-radius: 3px; font-size: 11px; }
.quick-amts button:hover { color: var(--green); border-color: var(--green-dim); }
.preview { background: var(--bg); padding: 10px; border-radius: 3px; margin-bottom: 12px; display: flex; flex-direction: column; gap: 2px; }
.preview span { font-size: 10px; }
.preview strong { font-size: 14px; color: var(--green); }
.btn-trade { width: 100%; padding: 14px; border: 0; border-radius: 3px; font-weight: 800; font-size: 14px; letter-spacing: 2px; cursor: pointer; transition: all 0.15s; }
.btn-trade.buy { background: var(--green); color: #000; }
.btn-trade.sell { background: var(--red); color: #fff; }
.btn-trade:hover:not(:disabled) { filter: brightness(1.1); transform: translateY(-1px); }
.btn-trade:disabled { opacity: 0.5; cursor: not-allowed; }
.tp-foot { font-size: 10px; margin-top: 8px; text-align: center; }
.empty { background: var(--bg2); border: 1px solid var(--border); border-radius: 4px; padding: 40px 20px; text-align: center; color: var(--dim); }
.empty-asci { font-family: 'VT323', monospace; font-size: 18px; color: var(--green); white-space: pre; margin-bottom: 16px; }
.boot-error { padding: 60px 20px; }
.portfolio { background: var(--bg2); border: 1px solid var(--border); border-radius: 4px; }
.port-hd { display: flex; gap: 24px; padding: 16px 20px; border-bottom: 1px solid var(--border); background: var(--bg); }
.port-hd > div { display: flex; flex-direction: column; }
.port-l { font-size: 10px; color: var(--dim); text-transform: uppercase; letter-spacing: 1px; }
.port-v { font-size: 18px; font-weight: 700; color: var(--green); margin-top: 2px; display: block; line-height: 1.2; }
.port-sub { font-size: 10px; line-height: 1.2; opacity: 0.7; display: block; }
.port-rows { padding: 0 4px; }
.port-row { display: grid; grid-template-columns: 2fr 1fr 1fr 1fr 1.5fr 0.8fr; gap: 12px; padding: 10px 16px; align-items: center; border-bottom: 1px solid #1a221a; }
.port-rh { font-size: 10px; text-transform: uppercase; color: var(--dim); letter-spacing: 1px; }
.port-tok { display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--green); }
.port-empty { padding: 40px; text-align: center; color: var(--dim); }
.lb { background: var(--bg2); border: 1px solid var(--border); border-radius: 4px; }
.lb-hd { display: flex; justify-content: space-between; align-items: flex-start; padding: 18px 20px; border-bottom: 1px solid var(--border); background: var(--bg); }
.lb-hd h2 { margin: 0; font-size: 22px; letter-spacing: 3px; color: var(--green); }
.lb-prize { text-align: right; display: flex; flex-direction: column; gap: 2px; }
.lb-prize span { font-size: 11px; color: var(--dim); }
.lb-prize strong { color: #ffd05a; font-size: 14px; }
.lb-rows { padding: 0 4px; }
.lb-row { display: grid; grid-template-columns: 50px 1fr 1.1fr 1.2fr 1fr; gap: 12px; padding: 12px 16px; align-items: center; }
.lb-rh { font-size: 10px; text-transform: uppercase; color: var(--dim); letter-spacing: 1px; }
.lb-row.self { background: rgba(110,232,91,0.08); }
.payout-cell { font-size: 11px; }
.payout-cell .pos { color: var(--green); }
.rank { font-weight: 800; color: var(--dim); font-size: 16px; }
.rank.r1 { color: #ffd05a; font-size: 18px; }
.rank.r2 { color: #c0c0c0; }
.rank.r3 { color: #cd7f32; }
.lb-name { display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--green); }
.lb-av { width: 24px; height: 24px; border-radius: 3px; object-fit: cover; }
.lb-av.ph { display: flex; align-items: center; justify-content: center; color: #fff; font-size: 11px; font-weight: 800; }
.lb-val { font-weight: 700; color: var(--green); }
.payout-grid { display: grid; grid-template-columns: 1fr auto; gap: 8px; margin-top: 8px; }
.payout-grid input { background: var(--bg); border: 1px solid var(--border); color: var(--green); padding: 8px 10px; border-radius: 3px; font-family: inherit; font-size: 12px; }
.payout-grid input:focus { outline: 0; border-color: var(--green); }
.payout-status { font-size: 11px; margin-top: 8px; padding: 6px 10px; border-radius: 3px; }
.payout-status.ok { background: rgba(110,232,91,0.08); color: var(--green); border: 1px solid var(--green-dim); }
.payout-status.warn { background: rgba(255,208,90,0.08); color: #ffd05a; border: 1px solid #8a6f30; }
.toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: var(--bg2); border: 1px solid var(--green); color: var(--green); padding: 12px 20px; border-radius: 3px; z-index: 100; font-weight: 600; letter-spacing: 0.5px; animation: toastIn 0.2s ease-out; box-shadow: 0 4px 24px rgba(0,0,0,0.6); }
.toast.err { border-color: var(--red); color: var(--red); }
.toast.warn { border-color: #ffd05a; color: #ffd05a; }
.toast.ok { border-color: var(--green); color: var(--green); }
@keyframes toastIn { from { opacity: 0; transform: translate(-50%, 10px); } to { opacity: 1; transform: translate(-50%, 0); } }
.modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,0.75); display: flex; align-items: center; justify-content: center; z-index: 50; padding: 20px; animation: fadeIn 0.15s ease-out; }
.modal { background: var(--bg2); border: 1px solid var(--green-dim); border-radius: 4px; max-width: 540px; width: 100%; max-height: 90vh; overflow-y: auto; box-shadow: 0 0 40px rgba(110,232,91,0.15); }
.modal-hd { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; border-bottom: 1px solid var(--border); }
.modal-hd h2 { margin: 0; font-size: 16px; color: var(--green); letter-spacing: 2px; }
.modal-hd .x { background: 0; border: 0; color: var(--dim); font-size: 28px; cursor: pointer; line-height: 1; padding: 0 4px; }
.modal-hd .x:hover { color: var(--red); }
.modal-body { padding: 20px; }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
.profile { display: flex; flex-direction: column; gap: 20px; }
.prof-row { display: flex; gap: 20px; }
.prof-av { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.prof-av img { width: 96px; height: 96px; border-radius: 4px; object-fit: cover; }
.prof-fields { flex: 1; display: flex; flex-direction: column; gap: 12px; }
.prof-fields label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; }
.prof-fields label span { color: var(--dim); }
.prof-fields input { background: var(--bg); border: 1px solid var(--border); color: var(--green); padding: 8px 10px; border-radius: 3px; font-family: inherit; font-size: 13px; }
.prof-fields input:focus { outline: 0; border-color: var(--green); }
.prof-fields small { font-size: 10px; }
.prof-section { padding-top: 16px; border-top: 1px solid var(--border); }
.prof-section h3 { margin: 0 0 6px; font-size: 12px; letter-spacing: 2px; color: var(--green); }
.prof-section .sm { font-size: 11px; }
.pw-grid { display: grid; grid-template-columns: 1fr 1fr auto; gap: 8px; margin-top: 8px; }
.pw-grid input { background: var(--bg); border: 1px solid var(--border); color: var(--green); padding: 8px 10px; border-radius: 3px; font-family: inherit; }
.prof-actions { display: flex; justify-content: space-between; padding-top: 16px; border-top: 1px solid var(--border); }
.btn { padding: 8px 14px; border: 1px solid var(--green-dim); background: var(--bg3); color: var(--green); cursor: pointer; border-radius: 3px; font-family: inherit; font-weight: 700; letter-spacing: 1px; font-size: 11px; text-transform: uppercase; }
.btn:hover { background: var(--green-dim); color: #000; }
.btn.primary { background: var(--green); color: #000; border-color: var(--green); }
.btn.primary:hover { filter: brightness(1.1); }
.btn.ghost { background: transparent; }
.btn.danger { border-color: var(--red); color: var(--red); }
.btn.danger:hover { background: var(--red); color: #fff; }
.btn.sm { padding: 6px 10px; font-size: 10px; }
.login { display: flex; flex-direction: column; gap: 12px; }
.login-help { font-size: 11px; color: var(--dim); margin: 0 0 4px; }
.login label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; }
.login label span { color: var(--dim); }
.login input { background: var(--bg); border: 1px solid var(--border); color: var(--green); padding: 10px; border-radius: 3px; font-family: inherit; font-size: 13px; }
.login input:focus { outline: 0; border-color: var(--green); }
.err { color: var(--red); font-size: 11px; }
/* Mobile-only back button — hidden on desktop, shown via mobile media query */
.mobile-close-btn { display: none; }

/* ============================================================
   MOBILE OVERRIDES
   ============================================================ */
@media (max-width: 720px) {
  /* Hide tagline so the user button has room next to the brand */
  .brand-tag { display: none; }
  /* Tighten the SOL rate badge */
  .sol-rate { margin-left: 6px; padding: 2px 6px; font-size: 10px; }
  /* Hide the "payouts: live stream" stat — saves precious header width */
  .prize-stat { display: none; }
  /* Stack header into two compact rows */
  .header { padding: 8px 12px; gap: 8px; flex-wrap: wrap; }
  .hdr-stats { gap: 10px; flex-wrap: nowrap; }
  .stat-v { font-size: 12px; }
  .stat-l { font-size: 9px; }
  .stat-sub { display: none; } /* hide vSOL secondary on mobile */
  .brand-mark { font-size: 32px; }
  .brand-name { font-size: 18px; }
  /* Tabs */
  .tabs { padding: 8px 12px; gap: 4px; }
  .tabs button { font-size: 11px; padding: 6px 10px; letter-spacing: 0.5px; }
  /* Body padding */
  .main { padding: 10px; }
  /* Single-column market grid (already exists at 900px, but reinforced here) */
  .market-grid { grid-template-columns: 1fr; gap: 10px; display: flex; flex-direction: column; }
  /* When a coin is selected, the trade column (with buy panel) comes FIRST on mobile,
     pushing the coin list below it. User taps a coin → instantly sees buy controls. */
  .trade-col.has-selection { order: -1; }
  .coins-col { order: 1; }
  /* Coin row tightening */
  .coin-row { padding: 10px 12px; }
  .coin-sym { font-size: 13px; }
  .coin-meta { font-size: 10px; }
  .coin-mcap { min-width: 70px; }
  /* When a coin is selected on mobile, show buy panel BEFORE the chart */
  .trade-panel.mobile-selected { order: -1; position: sticky; top: 0; z-index: 10; }
  .trade-panel.mobile-selected .chart-box { order: 99; }
  /* Force chart inside trade panel to render below the buy controls on mobile */
  .trade-panel.mobile-selected { display: flex; flex-direction: column; }
  .trade-panel.mobile-selected > * { order: 1; }
  .trade-panel.mobile-selected .tp-head { order: 0; }
  .trade-panel.mobile-selected .side-toggle,
  .trade-panel.mobile-selected .amt-input,
  .trade-panel.mobile-selected .quick-amts,
  .trade-panel.mobile-selected .preview,
  .trade-panel.mobile-selected .btn-trade { order: 2; }
  .trade-panel.mobile-selected .chart-box,
  .trade-panel.mobile-selected .pattern-warn,
  .trade-panel.mobile-selected .curve-info,
  .trade-panel.mobile-selected .tp-foot,
  .trade-panel.mobile-selected .livestream-banner,
  .trade-panel.mobile-selected .warn-box,
  .trade-panel.mobile-selected .rug-box { order: 3; }
  /* Larger touch targets on the trade buttons */
  .side-toggle button { padding: 12px; font-size: 13px; }
  .btn-trade { padding: 14px; font-size: 14px; }
  .quick-amts button { padding: 10px 6px; font-size: 12px; }
  .amt-input input { padding: 12px; font-size: 16px; } /* 16px prevents iOS zoom-on-focus */
  /* Profile button compact */
  .profile-btn { padding: 6px 8px; font-size: 11px; }
  .profile-name { max-width: 80px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Modal full-screen-ish on mobile */
  .modal { width: calc(100vw - 24px); max-height: 90vh; }
  .rug-charts-side { grid-template-columns: 1fr; }
  /* Mobile-only back button (hidden on desktop) */
  .mobile-close-btn {
    display: block; width: 100%; padding: 8px;
    background: var(--bg3); border: 1px solid var(--border);
    color: var(--green); font-family: inherit; font-size: 12px;
    font-weight: 700; letter-spacing: 1px; border-radius: 3px;
    cursor: pointer; margin-bottom: 10px; order: -1;
  }
  .mobile-close-btn:hover { background: var(--green-dim); color: #000; }
}

/* Very narrow phones — hide one more thing */
@media (max-width: 380px) {
  .brand-name { display: none; }
  .sol-rate { display: none; }
}
`;