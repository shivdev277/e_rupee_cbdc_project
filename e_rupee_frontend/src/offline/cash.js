/*
 * Offline payments: the wallet and verifier side, running in the browser.
 *
 * This is a line-for-line mirror of offline/offline_cash.py. Both sides must
 * produce byte-identical hashes, so every message is a pipe-joined string of
 * lowercase hex and decimal integers (no JSON canonicalisation needed).
 * tests/test_offline_interop.py runs this file under Node against the Python
 * backend to prove they agree.
 *
 * Nothing in here touches the network: paying and verifying work with the
 * phone in airplane mode. Only load and sync call the API.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const { Point } = secp256k1;
const G = Point.BASE;
const N = Point.Fn.ORDER;

const D_TOKEN = "e-rupee/offline/token/v1";
const D_CHALLENGE = "e-rupee/offline/challenge/v1";
const D_SPEND = "e-rupee/offline/spend/v1";
const D_LOAD = "e-rupee/offline/load/v1";

// ------------------------------------------------------------ helpers
const sha256Text = (text) => sha256(utf8ToBytes(text));
const toBigInt = (bytes) => BigInt("0x" + bytesToHex(bytes));
const scalarHex = (k) => k.toString(16).padStart(64, "0");
const mod = (a) => ((a % N) + N) % N;

export const pointHex = (P) => P.toHex(true);
export const parsePoint = (hex) => Point.fromHex(hex);

export function randomScalar() {
  return toBigInt(secp256k1.utils.randomSecretKey()); // uniform in [1, n-1]
}

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

// ECDSA over a SHA-256 digest, compact r||s, low-S (matches the Python side)
export function signDigest(privateKeyHex, digest) {
  return bytesToHex(secp256k1.sign(digest, hexToBytes(privateKeyHex), { prehash: false }));
}

export function verifyDigest(publicKeyHex, digest, signatureHex) {
  try {
    return secp256k1.verify(hexToBytes(signatureHex), digest, hexToBytes(publicKeyHex), {
      prehash: false,
    });
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ messages
export function tokenMessage(t) {
  return sha256Text(
    `${D_TOKEN}|${t.serial}|${t.value}|${t.expires_at}|${t.spend_pub}|${t.line_I}|${t.line_A}`
  );
}

export function challenge(serial, payee, timestamp) {
  return toBigInt(sha256Text(`${D_CHALLENGE}|${serial}|${payee}|${timestamp}`)) % N;
}

export function spendMessage(serial, payee, timestamp, point) {
  return sha256Text(`${D_SPEND}|${serial}|${payee}|${timestamp}|${point}`);
}

export function loadMessage(address, nonce, requests) {
  const parts = requests
    .map((r) => `${r.serial}:${r.value}:${r.spend_pub}:${r.line_I}:${r.line_A}`)
    .join(",");
  return sha256Text(`${D_LOAD}|${address}|${nonce}|${parts}`);
}

/* Same change-friendly split as the Python side: 1000 -> 500+200+100+100+50+20+20+10 */
export function splitIntoDenominations(amount, denominations) {
  const smallest = denominations[denominations.length - 1];
  if (!(amount > 0) || amount % smallest) {
    throw new Error(`Amount must be a positive multiple of ₹${smallest}`);
  }
  const coins = [];
  let remaining = amount;
  while (remaining) {
    const limit = remaining < 2 * denominations[denominations.length - 2] ? remaining : Math.floor(remaining / 2);
    const coin = denominations.find((d) => d <= limit);
    coins.push(coin);
    remaining -= coin;
  }
  return coins;
}

// ------------------------------------------------------------ wallet side
/* Fresh one-time spend key k and secret line f(x) = m + a*x for one token. */
export function newTokenRequest(value) {
  const k = randomScalar();
  const m = randomScalar();
  const a = randomScalar();
  return {
    request: {
      serial: bytesToHex(randomBytes(16)),
      value,
      spend_pub: pointHex(G.multiply(k)),
      line_I: pointHex(G.multiply(m)),
      line_A: pointHex(G.multiply(a)),
    },
    secrets: { k: scalarHex(k), m: scalarHex(m), a: scalarHex(a) },
  };
}

/* Reveal ONE point f(c) on the token's line, and sign with the one-time key. */
export function createSpend(token, tokenSecrets, payee, timestamp) {
  const m = BigInt("0x" + tokenSecrets.m);
  const a = BigInt("0x" + tokenSecrets.a);
  const c = challenge(token.serial, payee, timestamp);
  const point = scalarHex(mod(m + a * c));
  return {
    token,
    point,
    spend_sig: signDigest(tokenSecrets.k, spendMessage(token.serial, payee, timestamp, point)),
  };
}

export function createPayment(coins, payee, timestamp) {
  return {
    payee,
    timestamp,
    spends: coins.map((coin) => createSpend(coin.token, coin.secrets, payee, timestamp)),
  };
}

/*
 * Fewest coins that sum exactly to `amount` (there is no change offline).
 * Returns the chosen coins, or null if the amount can't be made.
 */
export function pickCoins(coins, amount) {
  const best = new Map([[0, []]]);
  coins.forEach((coin, i) => {
    for (const [sum, picked] of [...best.entries()].sort((x, y) => y[0] - x[0])) {
      const next = sum + coin.token.value;
      if (next > amount) continue;
      if (!best.has(next) || best.get(next).length > picked.length + 1) best.set(next, [...picked, i]);
    }
  });
  return best.has(amount) ? best.get(amount).map((i) => coins[i]) : null;
}

// ------------------------------------------------------------ verifier side
/* Same checks and reasons as offline_cash.verify_spend(). Returns [ok, reason]. */
export function verifySpend(spend, payee, timestamp, issuerPublicKey, denominations) {
  try {
    const t = spend.token;
    if (!denominations.includes(t.value)) return [false, "unknown denomination"];
    if (!verifyDigest(issuerPublicKey, tokenMessage(t), t.issuer_sig))
      return [false, "token not signed by RBI (forged or altered)"];
    if (!Number.isInteger(timestamp) || timestamp > t.expires_at)
      return [false, "token expired before it was spent"];
    if (!verifyDigest(t.spend_pub, spendMessage(t.serial, payee, timestamp, spend.point), spend.spend_sig))
      return [false, "spend signature invalid (not the token holder, or altered)"];
    if (!lineCheck(spend, payee, timestamp)) return [false, "line point does not match the token's commitments"];
  } catch {
    return [false, "malformed payment"];
  }
  return [true, "valid"];
}

/* f(c)*G == I + c*A : the revealed point really lies on the committed line. */
function lineCheck(spend, payee, timestamp) {
  const f = BigInt("0x" + spend.point);
  if (f <= 0n || f >= N) return false;
  const c = challenge(spend.token.serial, payee, timestamp);
  const lhs = G.multiply(f);
  const rhs = parsePoint(spend.token.line_I).add(parsePoint(spend.token.line_A).multiply(c));
  return lhs.equals(rhs);
}

const safe = (fn) => {
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
};

/*
 * Everything the payee's phone checks before accepting a payment, as a
 * checklist for the UI. Uses only data already on the phone: the cached
 * RBI issuer key, its own clock, and the serials it has already received.
 */
export function verifyOnDevice(bundle, { me, issuerPublicKey, config, seenSerials, now = nowSeconds() }) {
  const spends = Array.isArray(bundle?.spends) ? bundle.spends : [];
  const total = spends.reduce((s, sp) => s + (sp?.token?.value || 0), 0);
  const all = (fn) => spends.length > 0 && spends.every((sp) => safe(() => fn(sp)));
  const checks = [
    { label: "Addressed to this phone", ok: bundle?.payee === me },
    {
      label: "Issued by RBI (issuer signature)",
      ok: all(
        (sp) =>
          config.denominations.includes(sp.token.value) &&
          verifyDigest(issuerPublicKey, tokenMessage(sp.token), sp.token.issuer_sig)
      ),
    },
    { label: "Spent before expiry", ok: all((sp) => bundle.timestamp <= sp.token.expires_at) },
    {
      label: "Signed by the token holder",
      ok: all((sp) =>
        verifyDigest(
          sp.token.spend_pub,
          spendMessage(sp.token.serial, bundle.payee, bundle.timestamp, sp.point),
          sp.spend_sig
        )
      ),
    },
    { label: "Line point matches commitments", ok: all((sp) => lineCheck(sp, bundle.payee, bundle.timestamp)) },
    { label: "Not already received on this phone", ok: all((sp) => !seenSerials.has(sp.token.serial)) },
    { label: `Within ₹${config.payment_cap} offline payment cap`, ok: total > 0 && total <= config.payment_cap },
    { label: "Time matches this phone's clock", ok: Math.abs(now - bundle?.timestamp) <= 300 },
  ];
  return { ok: checks.every((c) => c.ok), checks, total };
}
