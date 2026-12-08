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

## Part B: Novelty: offline payments ✅ done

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

### What was built

| Piece | Where |
|---|---|
| Protocol maths (tokens, line points, escrow, recovery) | `offline/offline_cash.py` |
| Load / sync / double-spend handling, account freeze, victim compensation | `ledger/offline_settlement.py` |
| Browser wallet + offline verifier (same protocol, byte-identical) | `e_rupee_frontend/src/offline/cash.js` |
| Compact QR encoding | `e_rupee_frontend/src/offline/qr.js` |
| Offline tab: two phones, airplane mode, QR, checklist, sync, fraud evidence | `e_rupee_frontend/src/components/OfflineTab.jsx` |
| API: `GET /api/offline/config`, `POST /api/offline/load`, `POST /api/offline/sync`, `GET /api/offline/frauds` | `api/app.py` |
| Tests: protocol + ledger (`test_offline.py`), JS-vs-Python interop run under Node (`test_offline_interop.py`), HTTP (`test_api.py`) | `tests/` |

Refinements to the design above, made while building:
- **Identity escrow instead of "ID on the line".** The line's intercept `m` is
  random per coin. At load, the issuer seals the payer's address so it can
  only be opened with `m` (ElGamal-style, key = H(r·m·G), r discarded). The
  issuance table has no owner column at all.
- **One-time spend key per coin**, so the payee never learns the payer's
  address and deposits can't be linked to each other.
- **Consequences of a proven double-spend:** the cheater's account is frozen
  (online and offline), and the second payee is compensated from it.
- **Low-S signatures on the Python side**, because the browser library
  rejects high-S signatures (found while testing the interop).
- Offline load signing happens in the browser, so the wallet's private key
  never leaves it for this flow. **Online Send still signs on the server**;
  moving it client-side is a Part C item.
- Not done: webcam QR scanning for a two-laptop demo (scanning is simulated
  in one browser by decoding the same QR payload).

## Part C: Demo polish ✅ done

| Item | Result |
|---|---|
| Persistence | Wallets, offline coins, cached issuer key and active tab survive a refresh; stale wallets are flagged; **Quick setup** (Alice, Bob, Carol) and two-click **Reset demo** (`POST /api/demo/reset`) |
| Keys stay in the browser | Wallet creation, Send, all 7 attacks and Shamir split/recover run client-side (`src/crypto/`). The API only receives public keys, signatures and proofs (`/api/wallet/register`, `/api/transaction/submit`). The transaction digest is now a fixed text format both languages hash identically. The e2e test checks that no private key appears in any request |
| Ledger hash chain | `prev_hash`/`entry_hash` per row, `GET /api/ledger/verify`, and insider attacks (edit, delete, **rewrite history**) with undo. A rewrite fools the chain, and only the browser's witnessed hashes catch it |
| Regulator quorum | Key split 3-of-5 across named officials; the full key is never sent anywhere; 2 approvals rebuild a wrong key, so the quorum is enforced by maths |
| Structuring | Rolling 24h total per sender (bank tier); split payments over ₹2,00,000 are sealed with the reason |
| Start + docs | `./run.sh` / `./run.sh test`, root `README.md` (architecture diagram, demo script, threat model, limitations), frontend README |
| Hygiene | Pinned `requirements.txt` + `requirements-dev.txt`, `ruff.toml` (clean), debug and port from env vars, binds to localhost, CORS limited to the console origin, `VITE_API_URL`, GitHub Actions CI |

Verification: 67 pytest tests (including browser-vs-Python interop), a 14/14
threat report, and a 36-step headless-Chromium run of the whole console.

Not done (needs repo-owner access or is out of scope):
- Deleting the stale `ui-polish` remote branch (identical to `main`).
- ~~Webcam QR scanning~~: done, see the two-phone demo below.
- Blind issuance for offline coins, and range proofs to hide amounts.

## Suggested order

1. Part A (foundation, and offline depends on A2, A4 and A5)
2. Part B (offline payments)
3. Part C (polish, README last so it describes the final state)

## Part D: Offline payments on two real phones ✅ done

- `./run.sh phone` serves the production build over HTTPS on the Wi-Fi
  (self-signed certificate via `@vitejs/plugin-basic-ssl`). The API stays on
  localhost behind the console's `/api` proxy.
- `#/phone` is a single-phone wallet: keys made on the phone, load, a receive
  code, pay by scanning the receiver's code, an animated multi-part payment
  QR, offline verification checklist, auto-sync on reconnect, a
  tampered-wallet toggle and a frozen-account banner.
- Scanner: live camera (`jsqr`), then a photo from the camera app, then a
  pasted code.
- Offline wallet logic shared by the console and the phone view
  (`src/offline/purse.js`).
- Verified: QR frames render and decode at 300px and 600px (pytest), and a
  headless three-phone run (Alice, Bob, Carol) where Bob's fake camera reads
  Alice's animated QR while all phones are offline, followed by auto-sync and
  double-spend unmasking.
