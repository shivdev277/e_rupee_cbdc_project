// By default the API is reached on the same origin (/api) and the Vite server
// forwards it to Flask, which works from phones on the network too. Set
// VITE_API_URL in e_rupee_frontend/.env.local to call an API elsewhere.
export const BASE_URL = import.meta.env.VITE_API_URL || "";
export const API_LABEL = BASE_URL ? BASE_URL.replace(/^https?:\/\//, "") : "same origin /api";

/*
 * Throws only when the backend is unreachable or crashes (5xx). Rejections
 * the backend explains (400 bad input, 403 wrong key, 404 not found) are
 * returned normally so the UI can show `data.reason`.
 */
async function request(path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status >= 500) {
    throw new Error(data.reason || `Request to ${path} failed`);
  }
  return { status: res.status, data };
}

const post = (path, body) =>
  request(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

export const api = {
  health: () => request("/api/health"),

  // The browser generates the key pair; only the public key is sent.
  registerWallet: (publicKey) => post("/api/wallet/register", { public_key: publicKey }),

  resetDemo: () => post("/api/demo/reset"),

  getWallet: (address) => request(`/api/wallet/${address}`),

  mint: (address, amount) => post("/api/wallet/mint", { address, amount }),

  // Body built and signed in the browser: see src/crypto/wallet.js
  submitTransaction: (body) => post("/api/transaction/submit", body),

  getLedger: () => request("/api/ledger"),
  verifyLedger: () => request("/api/ledger/verify"),
  tamperLedger: (mode) => post("/api/demo/tamper-ledger", { mode }),
  restoreLedger: () => post("/api/demo/restore-ledger"),

  getOfficials: () => request("/api/compliance/officials"),

  // shares = the approving officials' key shares (3 of 5 needed)
  decryptDisclosure: (commitment, shares) => post("/api/compliance/decrypt", { commitment, shares }),

  // Offline payments: only load and sync touch the network
  offlineConfig: () => request("/api/offline/config"),
  offlineLoad: (body) => post("/api/offline/load", body),
  offlineSync: (payments) => post("/api/offline/sync", { payments }),
};
