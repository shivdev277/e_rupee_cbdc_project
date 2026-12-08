/*
 * The attack demos, built in the browser exactly as an outside attacker
 * would build them, then submitted to the real ledger endpoint. The server
 * has no special "attack mode": it just runs its normal checks.
 *
 * Each builder returns the request bodies to submit, in order.
 */
import { buildSubmission, createTransaction, generateWallet } from "./wallet.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";

export const ATTACKS = {
  /* Sign honestly, then change the amount in transit (man in the middle). */
  tamper: ({ victim, tx }) => {
    const body = buildSubmission(tx, victim.private_key, victim.public_key);
    return [{ ...body, transaction: { ...tx, amount: tx.amount * 100 } }];
  },

  /* Sign with the attacker's own key, but present the victim's public key. */
  "forge-signature": ({ victim, tx }) => {
    const attacker = generateWallet();
    return [buildSubmission(tx, attacker.private_key, victim.public_key)];
  },

  /* Sign and prove perfectly with the attacker's key and present it, while
     the transaction claims the victim's address. Only the ownership check
     (address == SHA-256(public key)) stops this. */
  "spoof-sender": ({ tx }) => {
    const attacker = generateWallet();
    return [buildSubmission(tx, attacker.private_key, attacker.public_key)];
  },

  /* Genuine signature, but random numbers instead of a zero-knowledge proof. */
  "forge-proof": ({ victim, tx }) => {
    const body = buildSubmission(tx, victim.private_key, victim.public_key);
    const randomPoint = generateWallet().public_key; // any valid curve point
    return [{ ...body, proof: { R: "04" + randomPoint, s: bytesToHex(randomBytes(32)) } }];
  },

  /* A genuine proof captured from one payment, attached to a bigger one. */
  "reuse-proof": ({ victim, tx }) => {
    const bigger = { ...tx, amount: tx.amount * 100 };
    return [buildSubmission(bigger, victim.private_key, victim.public_key, tx)];
  },

  /* A valid payment, then the identical bytes again. */
  replay: ({ victim, tx }) => {
    const body = buildSubmission(tx, victim.private_key, victim.public_key);
    return [body, body];
  },

  /* A perfectly signed payment for Rs 1 more than the whole balance. */
  overspend: ({ victim, tx, balance }) => {
    const over = { ...tx, amount: balance + 1 };
    return [buildSubmission(over, victim.private_key, victim.public_key)];
  },
};

export function buildAttack(name, { victim, receiverAddress, amount, nonce, balance }) {
  const tx = createTransaction(victim.address, receiverAddress, amount, nonce);
  return ATTACKS[name]({ victim, tx, balance });
}
