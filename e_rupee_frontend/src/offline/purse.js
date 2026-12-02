/*
 * The offline wallet's actions, shared by the console's Offline tab (two
 * simulated phones) and the phone view (#/phone, one real phone each).
 *
 * Only loadCoins, syncPayments and returnCoins use the network. Paying and
 * receiving work with no connection at all.
 */
import { api } from "../api";
import {
  createPayment,
  loadMessage,
  newTokenRequest,
  nowSeconds,
  pickCoins,
  signDigest,
  splitIntoDenominations,
  verifyOnDevice,
} from "./cash";
import { decodePayment, encodePayment } from "./qr";

export const isExpired = (coin, now = nowSeconds()) => now > coin.token.expires_at;
export const sumCoins = (coins) => coins.reduce((s, c) => s + c.token.value, 0);
export const usableCoins = (coins, now = nowSeconds()) => coins.filter((c) => !c.spent && !isExpired(c, now));

/* Online: turn part of the balance into RBI-signed coins. Returns the new coins. */
export async function loadCoins(wallet, amount, config, existingCoins = []) {
  if (sumCoins(usableCoins(existingCoins)) + amount > config.load_cap) {
    throw new Error(`The offline purse is capped at ₹${config.load_cap.toLocaleString("en-IN")}`);
  }
  const fresh = splitIntoDenominations(amount, config.denominations).map(newTokenRequest);
  const requests = fresh.map((c) => c.request);
  const { status: infoStatus, data: info } = await api.getWallet(wallet.address);
  if (infoStatus !== 200) throw new Error(info.reason || "Unknown wallet");
  // Signed with the wallet key, here in the browser
  const signature = signDigest(wallet.private_key, loadMessage(wallet.address, info.next_nonce, requests));
  const { data } = await api.offlineLoad({ address: wallet.address, nonce: info.next_nonce, requests, signature });
  if (!data.accepted) throw new Error(data.reason);
  const secretsBySerial = Object.fromEntries(fresh.map((c) => [c.request.serial, c.secrets]));
  return data.tokens.map((t) => ({ token: t, secrets: secretsBySerial[t.serial], spent: false }));
}

/*
 * Offline: build a payment. An honest wallet (the "secure element") only
 * spends unspent coins; `tampered` deliberately re-spends spent ones (the
 * double-spend attack). Returns { bundle, code, serials }.
 */
export function makePayment(coins, amount, payeeAddress, config, { tampered = false } = {}) {
  if (!(amount > 0) || amount % 10) throw new Error("Pay a multiple of ₹10");
  if (amount > config.payment_cap) {
    throw new Error(`Offline payments are capped at ₹${config.payment_cap.toLocaleString("en-IN")}`);
  }
  const now = nowSeconds();
  const live = coins.filter((c) => !isExpired(c, now));
  const chosen = tampered
    ? pickCoins(live.filter((c) => c.spent), amount) || pickCoins(live, amount)
    : pickCoins(live.filter((c) => !c.spent), amount);
  if (!chosen) throw new Error(`Can't make exactly ₹${amount.toLocaleString("en-IN")} from these coins`);
  const bundle = createPayment(chosen, payeeAddress, now);
  return { bundle, code: encodePayment(bundle), serials: chosen.map((c) => c.token.serial) };
}

export const markSpent = (coins, serials, spent = true) => {
  const set = new Set(serials);
  return coins.map((c) => (set.has(c.token.serial) ? { ...c, spent } : c));
};

/* Offline: decode and check a scanned payment. Returns { bundle, result } or throws. */
export function receivePayment(code, { me, config, seenSerials }) {
  let bundle;
  try {
    bundle = decodePayment(code);
  } catch {
    throw new Error("That QR code isn't an e₹ payment");
  }
  const result = verifyOnDevice(bundle, { me, issuerPublicKey: config.issuer_public_key, config, seenSerials });
  return { bundle, result };
}

/* Online: settle received payments. Returns the per-coin results. */
export async function syncPayments(bundles) {
  const { status, data } = await api.offlineSync(bundles);
  if (status !== 200) throw new Error(data.reason);
  return data.results;
}

/* Online: pay your own unspent coins to yourself and settle at once. */
export async function returnCoins(coins, address) {
  const live = usableCoins(coins);
  if (!live.length) return { results: [], returned: [] };
  const results = await syncPayments([createPayment(live, address, nowSeconds())]);
  const returned = results.filter((r) => r.status === "settled").map((r) => r.serial);
  return { results, returned };
}

export function summariseResults(results) {
  const settled = results.filter((r) => r.status === "settled");
  return {
    at: Date.now(),
    settled: settled.length,
    settledTotal: settled.reduce((s, r) => s + r.value, 0),
    duplicates: results.filter((r) => r.status === "duplicate").length,
    frauds: results.filter((r) => r.status === "double_spend"),
    rejected: results.filter((r) => r.status === "rejected").map((r) => r.reason),
  };
}
