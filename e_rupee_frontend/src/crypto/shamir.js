/*
 * Shamir's Secret Sharing on the device: the private key is split into
 * shares here, before anything is handed to custodians, and rebuilt here.
 * Same field and share format as wallet/shamir_secret_sharing.py, so shares
 * made in either language reconstruct in the other.
 */
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";

const PRIME = 2n ** 521n - 1n; // a Mersenne prime, larger than any private key

const mod = (a) => ((a % PRIME) + PRIME) % PRIME;

function power(base, exp) {
  let result = 1n;
  base = mod(base);
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % PRIME;
    base = (base * base) % PRIME;
    exp >>= 1n;
  }
  return result;
}

const inverse = (a) => power(a, PRIME - 2n); // Fermat: a^(p-2) = a^-1 mod p

/* Cryptographically random field element (crypto.getRandomValues underneath) */
const randomCoefficient = () => mod(BigInt("0x" + bytesToHex(randomBytes(80))));

/* Split a hex private key into `total` shares; any `threshold` rebuild it. */
export function splitSecret(privateKeyHex, threshold, total) {
  if (threshold > total) throw new Error("Threshold cannot be greater than total shares");
  const coefficients = [BigInt("0x" + privateKeyHex)];
  for (let i = 1; i < threshold; i++) coefficients.push(randomCoefficient());
  const shares = [];
  for (let x = 1n; x <= BigInt(total); x++) {
    let y = 0n;
    coefficients.forEach((c, power_) => {
      y = mod(y + c * power(x, BigInt(power_)));
    });
    shares.push({ x: Number(x), y: y.toString() });
  }
  return shares;
}

/* Lagrange interpolation at x = 0 recovers the constant term: the key. */
export function reconstructSecret(shares) {
  const points = shares.map((s) => [BigInt(s.x), BigInt(s.y)]);
  let secret = 0n;
  points.forEach(([xi, yi], i) => {
    let num = 1n;
    let den = 1n;
    points.forEach(([xj], j) => {
      if (i === j) return;
      num = mod(num * -xj);
      den = mod(den * (xi - xj));
    });
    secret = mod(secret + yi * num * inverse(den));
  });
  return secret.toString(16).padStart(64, "0");
}
