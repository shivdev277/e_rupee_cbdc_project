/*
 * Test helper: proves offline payment QR codes really scan.
 * Renders each code to a PNG with `qrcode` (what the payer's phone shows),
 * decodes it with `jsqr` (what the receiver's camera scanner uses) and
 * checks the payment survives the round trip, including multi-part frames.
 * Prints one JSON report.
 */
import jsQR from "jsqr";
import QRCode from "qrcode";
import { PNG } from "pngjs";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { createPayment, newTokenRequest, nowSeconds } from "../src/offline/cash.js";
import {
  createFrameCollector,
  decodePayment,
  decodeReceive,
  encodePayment,
  encodeReceive,
  toFrames,
} from "../src/offline/qr.js";

async function renderAndDecode(text, width) {
  const buffer = await QRCode.toBuffer(text, { errorCorrectionLevel: "L", margin: 2, width });
  const png = PNG.sync.read(buffer);
  const result = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  return result ? result.data : null;
}

function fakeCoin(value) {
  const { request, secrets } = newTokenRequest(value);
  const token = { ...request, expires_at: nowSeconds() + 3600, issuer_sig: bytesToHex(randomBytes(64)) };
  return { token, secrets };
}

const report = {};
for (const coins of [1, 2, 3, 6]) {
  const bundle = createPayment(Array.from({ length: coins }, () => fakeCoin(100)), "ab".repeat(10), nowSeconds());
  const code = encodePayment(bundle);
  const frames = toFrames(code);
  const result = { chars: code.length, frames: frames.length, version: QRCode.create(frames[0], { errorCorrectionLevel: "L" }).version };
  for (const width of [300, 600]) {
    const collector = createFrameCollector();
    let assembled = null;
    // Show the frames in reverse order to prove the order doesn't matter
    for (const frame of [...frames].reverse()) {
      const decoded = await renderAndDecode(frame, width);
      if (decoded === null) break;
      const r = collector.add(decoded);
      if (r.done) assembled = r.code;
    }
    result[`roundtrip_${width}px`] =
      assembled !== null && JSON.stringify(decodePayment(assembled)) === JSON.stringify(decodePayment(code));
  }
  report[`${coins}_coins`] = result;
}
const receive = encodeReceive({ address: "0123456789abcdef0123", name: "Bob" });
report.receive = (await renderAndDecode(receive, 300)) === receive && decodeReceive(receive).name === "Bob";
process.stdout.write(JSON.stringify(report));
