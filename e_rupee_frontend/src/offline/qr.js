/*
 * Compact text encoding of an offline payment, small enough for one QR code.
 *
 * A payment bundle is mostly hex (keys, signatures). Here every hex field
 * becomes base64url and objects become positional arrays, which roughly
 * halves the size. The payee's phone decodes exactly this string, so what
 * travels over the QR code is the whole, self-contained payment.
 */
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

const PREFIX = "ER1:";

function hexToB64(hex) {
  let bin = "";
  for (const b of hexToBytes(hex)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64ToHex(b64) {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  return bytesToHex(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}

export function encodePayment(bundle) {
  const spends = bundle.spends.map(({ token: t, point, spend_sig }) => [
    hexToB64(t.serial),
    t.value,
    t.expires_at,
    hexToB64(t.spend_pub),
    hexToB64(t.line_I),
    hexToB64(t.line_A),
    hexToB64(t.issuer_sig),
    hexToB64(point),
    hexToB64(spend_sig),
  ]);
  return PREFIX + JSON.stringify([bundle.payee, bundle.timestamp, spends]);
}

export function decodePayment(text) {
  if (!text.startsWith(PREFIX)) throw new Error("Not an e₹ offline payment");
  const [payee, timestamp, spends] = JSON.parse(text.slice(PREFIX.length));
  return {
    payee,
    timestamp,
    spends: spends.map(([serial, value, expires_at, spend_pub, line_I, line_A, issuer_sig, point, spend_sig]) => ({
      token: {
        serial: b64ToHex(serial),
        value,
        expires_at,
        spend_pub: b64ToHex(spend_pub),
        line_I: b64ToHex(line_I),
        line_A: b64ToHex(line_A),
        issuer_sig: b64ToHex(issuer_sig),
      },
      point: b64ToHex(point),
      spend_sig: b64ToHex(spend_sig),
    })),
  };
}

/* ------------------------------------------------------------------
 * Receive code: what the payee shows first, so the payer's phone knows
 * whom to pay (every payment is signed over the payee's address).
 * ------------------------------------------------------------------ */
const RECEIVE_PREFIX = "ERA1:";

export function encodeReceive({ address, name }) {
  return RECEIVE_PREFIX + JSON.stringify({ a: address, n: name || "" });
}

export function decodeReceive(text) {
  if (!text.startsWith(RECEIVE_PREFIX)) throw new Error("Not an e₹ receive code");
  const { a, n } = JSON.parse(text.slice(RECEIVE_PREFIX.length));
  if (!/^[0-9a-f]{20}$/.test(a)) throw new Error("Malformed receive code");
  return { address: a, name: n };
}

/* ------------------------------------------------------------------
 * Animated multi-part QR. A dense QR shown on one phone and read by
 * another phone's camera fails easily, so long codes are cut into small
 * frames ("ERP:2/3:...") that the payer's screen cycles through and the
 * scanner collects in any order.
 * ------------------------------------------------------------------ */
const PART_PREFIX = "ERP:";
export const FRAME_SIZE = 300; // ~QR version 10: easy for a phone camera to read off a screen

export function toFrames(code, size = FRAME_SIZE) {
  if (code.length <= size) return [code];
  const total = Math.ceil(code.length / size);
  return Array.from({ length: total }, (_, i) => `${PART_PREFIX}${i + 1}/${total}:${code.slice(i * size, (i + 1) * size)}`);
}

/* Feed every scanned string in; returns { done, code, got, total }. */
export function createFrameCollector() {
  let parts = new Map();
  let total = 0;
  return {
    add(text) {
      if (!text.startsWith(PART_PREFIX)) return { done: true, code: text, got: 1, total: 1 };
      const m = /^ERP:(\d+)\/(\d+):([\s\S]*)$/.exec(text);
      if (!m) return { done: false, got: parts.size, total };
      const [i, n] = [Number(m[1]), Number(m[2])];
      if (n !== total) {
        parts = new Map(); // a different payment started: start over
        total = n;
      }
      parts.set(i, m[3]);
      if (parts.size === total) {
        const code = Array.from({ length: total }, (_, k) => parts.get(k + 1)).join("");
        return { done: true, code, got: total, total };
      }
      return { done: false, got: parts.size, total };
    },
    reset() {
      parts = new Map();
      total = 0;
    },
  };
}
