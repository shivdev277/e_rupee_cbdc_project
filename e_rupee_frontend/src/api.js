const BASE_URL = "http://127.0.0.1:5000";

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

  createWallet: () => post("/api/wallet/create"),

  resetDemo: () => post("/api/demo/reset"),

  getWallet: (address) => request(`/api/wallet/${address}`),

  mint: (address, amount) => post("/api/wallet/mint", { address, amount }),

  splitWallet: (privateKey, threshold = 3, totalShares = 5) =>
    post("/api/wallet/split", {
      private_key: privateKey,
      threshold,
      total_shares: totalShares,
    }),

  recoverWallet: (shares) => post("/api/wallet/recover", { shares }),

  sendTransaction: (payload) => post("/api/transaction/send", payload),

  getLedger: () => request("/api/ledger"),

  getRegulatorKey: () => request("/api/compliance/regulator-key"),

  decryptDisclosure: (commitment, regulatorKey) =>
    post("/api/compliance/decrypt", { commitment, regulator_key: regulatorKey }),

  // Attack demo endpoints: tamper, forge-signature, spoof-sender,
  // forge-proof, reuse-proof, replay, overspend
  attack: (name, payload) => post(`/api/attack/${name}`, payload),

  // Offline payments: only load and sync touch the network
  offlineConfig: () => request("/api/offline/config"),
  offlineLoad: (body) => post("/api/offline/load", body),
  offlineSync: (payments) => post("/api/offline/sync", { payments }),
};

// The payload every payment and attack endpoint expects for a sender wallet.
export function senderPayload(sender, receiverAddress, amount) {
  return {
    sender_private_key: sender.private_key,
    sender_public_key: sender.public_key,
    sender_address: sender.address,
    receiver_address: receiverAddress,
    amount,
  };
}
