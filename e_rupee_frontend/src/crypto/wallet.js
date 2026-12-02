/*
 * The browser wallet: keys, transactions, signatures and zero-knowledge
 * proofs are all made HERE, on the user's device. The API only ever sees
 * public keys, signatures and proofs.
 *
 * Mirrors the Python side byte for byte:
 *   key_generation.py   -> generateWallet, addressFromPublicKey
 *   transaction.py      -> createTransaction, transactionDigest, signTransaction
 *   schnorr_proof.py    -> createProof
 * tests/test_browser_interop.py runs this file under Node to prove it.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { nowSeconds, randomScalar, signDigest } from "../offline/cash.js";

const { Point } = secp256k1;
const G = Point.BASE;
const N = Point.Fn.ORDER;
const TX_DOMAIN = "e-rupee/tx/v1";
const ZKP_DOMAIN = utf8ToBytes("e-rupee/schnorr-zkp/v1");

/* Address = first 20 hex chars of SHA-256(raw 64-byte public key) */
export function addressFromPublicKey(publicKeyHex) {
  return bytesToHex(sha256(hexToBytes(publicKeyHex))).slice(0, 20);
}

/* A fresh wallet. public_key is raw x||y (64 bytes), like Python's ecdsa to_string(). */
export function generateWallet() {
  const secretKey = secp256k1.utils.randomSecretKey();
  const publicKey = bytesToHex(secp256k1.getPublicKey(secretKey, false).slice(1));
  return {
    private_key: bytesToHex(secretKey),
    public_key: publicKey,
    address: addressFromPublicKey(publicKey),
  };
}

export function createTransaction(sender, receiver, amount, nonce, timestamp = nowSeconds()) {
  return { sender, receiver, amount, nonce, timestamp };
}

/* Fixed-order text form, identical to transaction.py's transaction_digest() */
export function transactionDigest(t) {
  return sha256(utf8ToBytes(`${TX_DOMAIN}|${t.sender}|${t.receiver}|${t.amount}|${t.nonce}|${t.timestamp}`));
}

export function signTransaction(tx, privateKeyHex) {
  return signDigest(privateKeyHex, transactionDigest(tx));
}

/*
 * Schnorr zero-knowledge proof of the wallet key, bound to `message`
 * (the transaction digest): R = r*G, c = H(domain || R || P || message),
 * s = r + c*x. The private key x never leaves this function.
 */
export function createProof(privateKeyHex, message) {
  const x = BigInt("0x" + privateKeyHex);
  const P = G.multiply(x).toBytes(true);
  const r = randomScalar();
  const R = G.multiply(r).toBytes(true);
  const c = BigInt("0x" + bytesToHex(sha256(concatBytes(ZKP_DOMAIN, R, P, message)))) % N;
  const s = (r + c * x) % N;
  return { R: bytesToHex(R), s: s.toString(16).padStart(64, "0") };
}

/*
 * The request body for POST /api/transaction/submit. `proofTx` lets the
 * attack demo attach a proof made for a DIFFERENT transaction.
 */
export function buildSubmission(tx, signerPrivateKey, publicKey, proofTx = tx) {
  return {
    transaction: tx,
    signature: signTransaction(tx, signerPrivateKey),
    public_key: publicKey,
    proof: createProof(signerPrivateKey, transactionDigest(proofTx)),
  };
}
