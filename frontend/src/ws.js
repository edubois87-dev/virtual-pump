// Wraps the game-ws.js connection with auto-reconnect and a simple
// event emitter. Use it from your React components via a hook.

import { getToken } from "./api.js";

class GameWS {
  constructor() {
    this.ws = null;
    this.handlers = new Map(); // eventType -> Set<fn>
    this.reconnectDelay = 1000;
    this.maxReconnectDelay = 30000;
    this.subscribed = new Set();
    this.alive = true;
  }

  connect() {
    const token = getToken();
    if (!token) {
      console.warn("[ws] no token — call api.bootstrap() first");
      return;
    }

    // Vite dev proxies /ws → ws://localhost:4000
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${location.host}/ws/?token=${encodeURIComponent(token)}`;
    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      console.log("[ws] connected");
      this.reconnectDelay = 1000; // reset backoff
      // Re-subscribe to anything we were watching
      if (this.subscribed.size > 0) {
        this.send({ type: "subscribe", mints: [...this.subscribed] });
      }
      this.emit("open");
    };

    this.ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      this.emit(msg.type, msg);
      this.emit("*", msg); // wildcard for debugging
    };

    this.ws.onclose = () => {
      console.log(`[ws] closed — reconnect in ${this.reconnectDelay}ms`);
      this.emit("close");
      if (!this.alive) return;
      setTimeout(() => this.connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
    };

    this.ws.onerror = (err) => {
      console.error("[ws] error", err);
    };
  }

  disconnect() {
    this.alive = false;
    this.ws?.close();
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  subscribe(mints) {
    const fresh = mints.filter((m) => !this.subscribed.has(m));
    if (fresh.length === 0) return;
    fresh.forEach((m) => this.subscribed.add(m));
    this.send({ type: "subscribe", mints: fresh });
  }

  unsubscribe(mints) {
    const known = mints.filter((m) => this.subscribed.has(m));
    if (known.length === 0) return;
    known.forEach((m) => this.subscribed.delete(m));
    this.send({ type: "unsubscribe", mints: known });
  }

  // Request price history for a coin. The server replies with a "history" event
  // that the listener picks up via .on("history", ...).
  requestHistory(mint) {
    this.send({ type: "get-history", mint });
  }

  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(handler);
    return () => this.handlers.get(event)?.delete(handler);
  }

  emit(event, payload) {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (e) {
        console.error(`[ws] handler error on ${event}:`, e);
      }
    }
  }
}

// Singleton — most apps want one connection per page
export const gameWs = new GameWS();