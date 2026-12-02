# e₹ Secure: a privacy-preserving Digital Rupee demo

A working model of a Central Bank Digital Currency (CBDC) that tries to get
three things right at once:

- **Privacy.** The RBI ledger stores salted commitments, never who paid whom
  or how much.
- **Security.** Every payment is signed and zero-knowledge proven, and the demo
  runs live attacks to show each defence working.
- **Compliance.** Large or split-up payments are sealed so that only a quorum
  of officials can open them.

On top of that, it supports **offline payments** between two phones with no
signal. Anyone who spends the same coin twice is identified by the maths when
the ledger syncs.

This is an academic demonstration, not production software. The
[limitations](#honest-limitations) are listed at the end.

## Quick start

Requirements: Python 3.11+, Node 20+.

```bash
./run.sh          # installs what's missing, starts API (:5000) + console (:5173)
./run.sh phone    # same, over HTTPS on your Wi-Fi for the two-phone demo
./run.sh test     # backend tests, threat report, lint, frontend build
```

Then open http://localhost:5173 and click **Quick setup: Alice, Bob, Carol**.

<details>
<summary>Manual setup</summary>

```bash
python3 -m venv venv && venv/bin/pip install -r requirements-dev.txt
venv/bin/python api/app.py                      # API on 127.0.0.1:5000
cd e_rupee_frontend && npm install && npm run dev   # console on :5173
```

Environment variables: `ERUPEE_DB_PATH` (ledger file), `ERUPEE_PORT`,
`ERUPEE_DEBUG=1` (Flask debugger, never on a shared network),
`ERUPEE_CORS_ORIGINS`, and `VITE_API_URL` for the frontend.
</details>

## Demo on two real phones (offline payments)

Each phone gets its own wallet and pays the other by QR code with no network.

```bash
./run.sh phone    # HTTPS on your Wi-Fi; prints the Network URL
```

1. **Network.** Put the laptop and both phones on the same Wi-Fi. Campus and
   office Wi-Fi often stop devices from talking to each other. If the phones
   can't load the page, connect everything to a hotspot instead (ideally a
   third device's, so the paying phones can still switch to airplane mode).
2. **Open the wallet** on each phone: scan the QR on the console's **Offline
   Pay** tab, or open `https://<laptop-ip>:5173/#/phone`. Accept the certificate
   warning (Chrome: *Advanced → Proceed*; Safari: *Show Details → visit this
   website*). The demo uses a self-signed certificate because phone browsers only
   allow the camera on HTTPS pages.
3. **Set up while online.** Create a wallet on each phone (e.g. *Alice*, *Bob*).
   On Alice's phone tap **₹1,000** to load offline coins.
4. **Go offline.** Turn on airplane mode on both phones and keep the page open.
   Don't reload the page while offline: it can't load again without a network.
   The wallet guards against this. It asks before a reload or leaving the
   page, keeps the screen awake, and shows a reminder.
5. **Pay.**
   - Bob taps **Receive**.
   - Alice taps **Pay** and scans Bob's code, picks **₹200**, then taps **Show
     payment QR**. The QR cycles through parts, so hold it steady.
   - Bob taps **Scan payment**. His phone runs 8 checks with no network and
     accepts the ₹200. It doesn't learn who Alice is.
6. **Settle.** Turn Wi-Fi back on. Bob's phone syncs by itself, and the ₹200
   lands in his account.
7. **Double-spend (optional).** Open `#/phone` on the laptop as a third wallet
   (*Carol*). On Alice's phone open **Demo controls** and tick **Tampered
   wallet**, then pay Carol ₹200 the same way. Carol's phone accepts it too,
   because offline no phone can know. When Carol syncs, the ledger names Alice
   and freezes her account, and Alice's phone shows *Account frozen*.

If the live camera won't start (permission, or a browser that refuses camera
access on self-signed pages), tap **Take a photo instead** and photograph each
part of the QR, or use **Paste a code**. Phone clocks must be right to within
5 minutes.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser wallet (keys never leave)"]
    K[ECDSA keys<br/>secp256k1] --> S[Sign tx]
    K --> Z[Schnorr ZK proof<br/>bound to tx]
    K --> SH[Shamir 3-of-5<br/>key backup]
    OC[Offline coins<br/>+ verifier]
  end
  subgraph Server["Flask API"]
    V[Verifier: ownership, signature,<br/>proof, nonce, funds]
    B[(Bank tier:<br/>balances, nonces,<br/>24h AML totals)]
    L[(RBI ledger:<br/>salted commitments,<br/>hash-chained)]
    C[AML: AES-GCM packages,<br/>regulator key 3-of-5]
    O[Offline issuer +<br/>settlement]
  end
  S & Z --> V --> B & L
  V --> C
  OC <-- load / sync --> O --> L
```

It uses a two-tier model, like the real e₹: RBI keeps the ledger, and
intermediaries (banks) keep customer accounts. The RBI ledger table has no
sender, receiver or amount column.

## What to show (console tabs)

| Tab | What happens | Concepts |
|---|---|---|
| **Wallet** | Keys are generated in the browser; the server only learns the public key | ECDSA, address derivation |
| **Send** | The browser signs and ZK-proves, and the ledger verifies and records a commitment | Signatures, Schnorr ZKP (Fiat-Shamir), salted commitments |
| **Attack Demo** | 7 attacks built in the browser like a real attacker, all rejected | See threat model |
| **Offline Pay** | Two phones in airplane mode, a QR payment, offline verification, sync, double-spend unmasking | RBI-signed coins, Shamir threshold 2, ElGamal escrow |
| **Ledger** | Commitments only, a hash chain, and three insider attacks on the database | Hash chains, external witnesses |
| **Recovery** | Split a key 3-of-5, lose 2 shares, recover it | Shamir's Secret Sharing |
| **Compliance** | 2 officials can't unlock a sealed payment, 3 can | AES-256-GCM, threshold keys, structuring detection |

The data survives a page refresh. **Reset demo** on the Wallet tab wipes
everything for a clean run.

## Threat model

| Threat | Defence | Where it's demoed |
|---|---|---|
| Man-in-the-middle changes the amount | ECDSA over the SHA-256 tx digest | Attack: Tamper |
| Forged signature | Signature checked against the sender's key | Attack: Forge Signature |
| Spending from someone else's address with your own key | Ledger checks `address == SHA-256(pubkey)` | Attack: Spoof Sender |
| Fake zero-knowledge proof | Schnorr verification `s·G = R + c·P` | Attack: Forge ZK Proof |
| Proof copied onto another payment | Tx digest is inside the Fiat-Shamir challenge | Attack: Reuse ZK Proof |
| Replaying a captured payment | Per-sender nonce, each accepted once | Attack: Replay |
| Spending more than you have | Balance check and debit in one DB transaction | Attack: Double-Spend |
| Insider reads the ledger | Salted commitments (brute-forcing amounts fails) | Ledger tab, test 10 |
| Insider edits or deletes ledger rows | Hash chain breaks | Ledger: Edit / Delete |
| Insider rewrites the whole chain | Hashes witnessed outside the server | Ledger: Rewrite history |
| Lost phone or key | Shamir 3-of-5 key backup | Recovery |
| Rogue official reads private data | Regulator key split 3-of-5 | Compliance |
| Splitting payments to dodge AML | Rolling 24h total per sender | Send 2 × ₹1,50,000 |
| Offline double-spend | Detected on sync: two line points reveal the payer, who is frozen; the victim is repaid | Offline Pay |
| Forged or altered offline coin | RBI issuer signature, spend signature, line-point check, expiry, caps | Offline Pay checklist |

`python tests/attack_simulations.py` prints the 14-point threat report.

## How the offline double-spend unmasking works

Each coin hides a secret line `f(x) = m + a·x`, published only as the
commitments `m·G` and `a·G`. Paying someone reveals one point `f(c)`, where
`c = H(coin, payee, time)`, and the payee checks `f(c)·G = m·G + c·a·G`
offline. One point says nothing about `m`. Two points (the same coin spent
twice) pin down the line, and Lagrange interpolation, the same code as the
key-recovery Shamir module, recovers `m`. That opens an escrow sealed at
load time (key `H(r·m·G)`, with `r` discarded) containing the payer's
address. Honest payers can never be unmasked, not even by the ledger
operator. Details are in `offline/offline_cash.py`.

## Project layout

```
wallet/        keys, transactions, Shamir secret sharing
zkp/           Schnorr zero-knowledge proof on secp256k1
ledger/        accounts, verifier, hash-chained commitment ledger, offline settlement
compliance/    AML disclosure packages, regulator quorum, structuring rule
offline/       offline coin protocol (tokens, line points, escrow)
api/app.py     Flask API
tests/         pytest suite incl. browser-vs-Python interop (runs src/ under Node)
e_rupee_frontend/
  src/crypto/  browser wallet: keys, signing, ZKP, Shamir, attack builders
  src/offline/ browser offline wallet + verifier, QR codec
  src/components/  one file per console tab
```

Each Python module can also be run on its own (`python zkp/schnorr_proof.py`,
etc.) for a narrated walkthrough.

## Testing

- `pytest`: 68 tests covering protocol, ledger, API, offline, hash chain, QR scanning,
  and **interop**. The interop tests run the browser's crypto under Node and
  check that Python accepts its signatures, proofs, offline coins and Shamir
  shares, and rejects every browser-built attack.
- `python tests/attack_simulations.py`: the threat report (14/14).
- CI (`.github/workflows/ci.yml`) runs all of the above plus lint and the
  frontend build.

## Honest limitations

- **Demo storage.** Wallet keys are stored in the browser's localStorage. A
  real wallet uses the phone's secure hardware.
- **Officials' shares.** The Compliance tab gets every official's share from
  the server so that one screen can play all five. In reality each share
  lives on its own device.
- **Offline issuance isn't blind.** The issuer sees which wallet loads which
  coins and is trusted not to log it. Production e-cash uses blind signatures
  (Chaum, Brands).
- **Offline limits.** Offline double-spending is detected, not prevented;
  caps (₹2,000 purse, ₹500 per payment) and 7-day expiry bound the loss.
  Coins are single-hop: the receiver syncs before re-spending.
- **The ZKP proves key ownership, not amounts.** Hiding amounts would need
  range proofs (Bulletproofs/zk-SNARKs).
- **Hash chain witnesses.** The chain needs outside witnesses to resist a
  full rewrite; the demo's witness is your browser.
- **Demo-only endpoints.** `/api/demo/*` and `/api/compliance/officials` exist
  only for the demo.
- **Phone mode certificate.** Phone mode uses a self-signed HTTPS certificate,
  and the phone wallet is a web page: it must be opened once online and not
  reloaded while offline (a real wallet would be an installed app).
