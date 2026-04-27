// Thin wrappers over the rest-api.js endpoints.
// Vite proxies /api → http://localhost:4001 in dev.
// In production point this at your real domain.

const TOKEN_KEY = "vpump_token";

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t) => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function request(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`/api${path}`, { ...opts, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `${res.status} ${res.statusText}`);
  }
  return res.json();
}

export const api = {
  bootstrap: () => request("/auth/bootstrap", { method: "POST" }),

  login: (addr, password) =>
    request("/auth/login", {
      method: "POST",
      body: JSON.stringify({ addr, password }),
    }),

  me: () => request("/me"),

  setName: (displayName) =>
    request("/account/name", {
      method: "POST",
      body: JSON.stringify({ displayName }),
    }),

  setPassword: (password) =>
    request("/account/password", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),

  setPayout: (payoutWallet) =>
    request("/account/payout", {
      method: "POST",
      body: JSON.stringify({ payoutWallet }),
    }),

  // Avatar is multipart, not JSON
  uploadAvatar: async (file) => {
    const fd = new FormData();
    fd.append("avatar", file);
    const headers = {};
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch("/api/account/avatar", { method: "POST", headers, body: fd });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `${res.status}`);
    }
    return res.json();
  },

  trade: (mint, side, amount) =>
    request("/trade", {
      method: "POST",
      body: JSON.stringify({ mint, side, amount }),
    }),
};