# Improvement Roadmap (demo-focused)

Working branch: `improvements`. This is a demonstration project, so the
priority is: (1) nothing on stage should be false, (2) the demo should be
robust and impressive, (3) one clear novelty feature, **offline payments**.
Production-grade engineering (packaging, full CI, HSMs) is out of scope.

---

## Part A: Must-fix (an examiner can break the demo today) ✅ done

These were verified by running the code. Each fix has a regression test in
`tests/attack_simulations.py` (presentation runner, 12/12) and
`tests/test_api.py` (HTTP level). Run everything with `pytest`.

| # | Fix | Status |
|---|-----|--------|
| A1 | Ledger checks `sender == sha256(pubkey)[:20]` | ✅ New "Spoof Sender" attack card |
| A2 | Schnorr on secp256k1 with the wallet key, tx digest in the challenge | ✅ New "Reuse ZK Proof" attack card |
| A3 | `random` → `secrets` (Shamir, Schnorr) | ✅ |
| A4 | ECDSA over the SHA-256 digest, RFC 6979 deterministic nonces | ✅ |
| A5 | Accounts with balances, per-sender nonces, positive whole-rupee amounts, demo mint, ₹10,00,000 opening balance | ✅ New "Double-Spend" attack card; replay now caught by nonce |
| A6 | Ledger stores `sha256(salt ‖ tx)`; salt returned to the sender as a receipt | ✅ Test brute-forces the old hash (finds the amount) vs. the commitment (finds nothing) |
| A7 | Tests use temp DBs (`tests/conftest.py`); `rbi_ledger.db` untracked | ✅ |

Decisions made along the way:
- **Whole rupees, not paise.** Amounts are validated positive integers; floats
  are rejected. Paise would add conversion code to every screen for no demo value.
- **Two-tier model.** Balances and nonces live in an `accounts` table (the
  bank/intermediary tier). The `ledger` table (RBI tier) still holds only
  commitments, which matches how the real e-Rupee is structured.
- **Compliance packages are keyed by ledger commitment**, so the regulator
  picks a ledger row to unlock. The Ledger tab tags sealed rows.

## Part B: Novelty: offline payments

### The story for the audience

> Rural India has patchy connectivity. Alice (no signal) pays Bob (no signal)
> ₹200 by showing a QR code. Bob's phone verifies the payment **instantly and
> fully offline**. Later, when either syncs, the ledger settles it.
> And if Alice tries to spend the same money twice while offline,
> the maths itself **reveals her identity**: spend once and you stay anonymous,
> spend twice and you unmask yourself.

### How it works

```
ONLINE (load)            OFFLINE (pay, no network)          ONLINE (sync)
─────────────            ─────────────────────────          ─────────────
Alice: "load ₹500"       Alice ──QR──▶ Bob                  Bob uploads token
RBI debits balance,      token + transfer signed by         Ledger: serial seen
issues signed tokens     Alice to Bob's pubkey +            before? ─ no → credit Bob
(serial, value, expiry,  "spend point" f(c)                 ─ yes → double-spend:
 ID·G, a·G)              Bob verifies locally:              2 points → solve for ID
                          • RBI signature on token           → flag Alice, show proof
                          • ownership-chain signatures
                          • expiry and offline caps
                          • f(c)·G == ID·G + c·a·G
```

1. **Load (online).** The ledger moves value from Alice's online balance into
   RBI-signed offline tokens (fixed denominations, unique serial, expiry). Each
   token embeds `ID·G` and `a·G`, which commit to a secret line
   `f(x) = ID + a·x` known only to Alice's wallet. ID maps to Alice's identity
   in an RBI escrow table.
2. **Pay (offline).** Alice signs a transfer of the token to Bob's public key.
   The challenge is `c = H(token ‖ Bob ‖ time)`, and she reveals one point
   `f(c)`. One point on a line reveals nothing about `ID`, so Alice stays private.
   The payload is shown as a QR code.
3. **Verify (offline).** Bob's device checks the RBI signature, the chain of
   transfer signatures, expiry and caps, and that the revealed point is on the
   committed line via `f(c)·G == ID·G + c·(a·G)`. No network needed.
4. **Sync (online).** Bob (or Alice) uploads. A new serial gets settled to Bob.
   A serial seen twice means two different points on Alice's line, so
   interpolation recovers `ID` and the ledger names the double spender, with
   her own signatures as non-repudiable evidence.
   *This reuses the project's existing Shamir/Lagrange code as a 2-of-N
   threshold, which ties the novelty back to the core design.*
5. **Risk limits.** Per-payment cap, offline-purse cap, token expiry (must sync
   within N days), max hops before sync. All configurable.

What we say honestly on stage: offline double-spending can't be *prevented*
without trusted hardware, only *deterred and detected*. Real systems combine
caps, secure elements and detection. We simulate the secure element as a
monotonic counter in the wallet.

### Implementation implications

- **Crypto moves into the browser** (`@noble/secp256k1`, `@noble/hashes`),
  because offline verification can't call the server. This also fixes the
  "private keys are sent to the server" demo compromise.
- Backend: `offline/` module (issue tokens, settle, detect double spend,
  recover ID), with endpoints `POST /api/offline/load` and
  `POST /api/offline/sync`.
- Frontend: a new **Offline** tab with two phone mock-ups side by side, each
  with an airplane-mode toggle (blocks API calls), a real QR code passed between
  them (and optional webcam scan for a two-laptop demo), a sync button, and a
  "double-spend while offline" attack that ends with the ledger revealing
  "Double spender: Wallet A (Alice)".
- Tests: offline verify, tampered token, expired token, over-cap, and
  double-spend identity recovery.

## Part C: Demo polish

- **Ledger hash chain** + "verify chain" button + a "tamper with the DB" attack
  that turns the chain red. Very visual.
- **Persist wallets in localStorage**, plus a "Reset demo" button and a seed
  script (Alice, Bob, Carol with balances), so a page refresh mid-presentation
  doesn't lose everything.
- **Regulator key as a 3-of-5 quorum of officials** using the Shamir module.
  It replaces the `GET /regulator-key` endpoint and visibly shows "no single
  official can decrypt".
- **Structuring detection**: flag several payments just under ₹2,00,000 from
  one sender within a time window.
- **One-command start** (`./run.sh` or `make dev`) and a root `README.md` with
  an architecture diagram, setup steps, threat model and a "demo
  simplifications" section.
- Light hygiene only: pytest, pinned `requirements.txt`, `debug` from an env
  var, CORS limited to the dev origin, basic input validation.

## Suggested order

1. Part A (foundation, and offline depends on A2, A4 and A5)
2. Part B (offline payments)
3. Part C (polish, README last so it describes the final state)
