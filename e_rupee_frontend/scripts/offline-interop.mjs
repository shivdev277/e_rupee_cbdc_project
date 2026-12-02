/*
 * Test helper: runs the browser's offline code (src/offline/cash.js) under
 * Node so tests/test_offline_interop.py can check it agrees with Python.
 * Reads one JSON command on stdin, writes one JSON result on stdout.
 */
import * as cash from "../src/offline/cash.js";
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
};

process.stdout.write(JSON.stringify(commands[input.cmd](input)));
