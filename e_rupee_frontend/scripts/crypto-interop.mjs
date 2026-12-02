/*
 * Test helper: runs the browser's crypto code (src/crypto/*, src/offline/*)
 * under Node so tests/test_*_interop.py can check it agrees with Python.
 * Reads one JSON command on stdin, writes one JSON result on stdout.
 */
import * as cash from "../src/offline/cash.js";
import * as wallet from "../src/crypto/wallet.js";
import { buildAttack } from "../src/crypto/attacks.js";
import { reconstructSecret, splitSecret } from "../src/crypto/shamir.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const input = JSON.parse(await new Promise((resolve) => {
  let data = "";
  process.stdin.on("data", (c) => (data += c));
  process.stdin.on("end", () => resolve(data));
}));

const commands = {
  // wallet: build token requests and sign the load with the wallet key
  load_request({ amount, denominations, address, nonce, wallet_private_key }) {
    const coins = cash.splitIntoDenominations(amount, denominations).map(cash.newTokenRequest);
    const requests = coins.map((c) => c.request);
    return {
      requests,
      secrets: coins.map((c) => c.secrets),
      signature: cash.signDigest(wallet_private_key, cash.loadMessage(address, nonce, requests)),
    };
  },
  // wallet: pay exact amount from coins [{token, secrets}]
  pay({ coins, amount, payee, timestamp }) {
    const chosen = cash.pickCoins(coins, amount);
    return chosen ? cash.createPayment(chosen, payee, timestamp) : null;
  },
  // verifier: per-spend verifySpend results
  verify({ bundle, issuer_public_key, denominations }) {
    return bundle.spends.map((s) =>
      cash.verifySpend(s, bundle.payee, bundle.timestamp, issuer_public_key, denominations));
  },
  device_check({ bundle, me, issuer_public_key, config, seen, now }) {
    return cash.verifyOnDevice(bundle, {
      me, issuerPublicKey: issuer_public_key, config, seenSerials: new Set(seen), now,
    });
  },
  messages({ token, serial, payee, timestamp, point }) {
    return {
      token: bytesToHex(cash.tokenMessage(token)),
      challenge: cash.challenge(serial, payee, timestamp).toString(16),
      spend: bytesToHex(cash.spendMessage(serial, payee, timestamp, point)),
    };
  },
  split({ amount, denominations }) {
    return cash.splitIntoDenominations(amount, denominations);
  },
  // online wallet
  wallet: () => wallet.generateWallet(),
  submission({ w, receiver, amount, nonce, timestamp }) {
    const tx = wallet.createTransaction(w.address, receiver, amount, nonce, timestamp);
    return wallet.buildSubmission(tx, w.private_key, w.public_key);
  },
  attack({ name, w, receiver, amount, nonce, balance }) {
    return buildAttack(name, { victim: w, receiverAddress: receiver, amount, nonce, balance });
  },
  shamir_split: ({ private_key, threshold, total }) => splitSecret(private_key, threshold, total),
  shamir_reconstruct: ({ shares }) => reconstructSecret(shares),
};

process.stdout.write(JSON.stringify(commands[input.cmd](input)));
