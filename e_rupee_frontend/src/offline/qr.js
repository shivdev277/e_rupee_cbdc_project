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
