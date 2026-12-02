# Improvement Roadmap

Working branch: `improvements`. Findings below were verified by running the
code, not just by reading it.

## Phase 1: Security flaws (the attack demo currently overclaims)

| # | Issue | Where | Verified |
|---|-------|-------|----------|
| 1 | **Anyone can spend from any address.** The ledger checks the signature against a public key *supplied by the submitter* and never checks that `sender == sha256(pubkey)[:20]`. An attacker signs a tx "from Alice" with their own key and it is accepted. | `ledger/mock_ledger.py:114` | Yes |
| 2 | **ZKP proves nothing about the wallet or the tx.** `zkp_public_y` comes from the submitter, isn't tied to the wallet, and the Fiat-Shamir challenge doesn't hash the tx. One proof can be reused for any transaction. | `zkp/schnorr_proof.py:84`, `ledger/mock_ledger.py:118` | Yes |
| 3 | **Non-cryptographic RNG.** `random` (Mersenne Twister) generates Shamir coefficients, Schnorr secrets and Schnorr nonces. MT output is predictable, and predictable nonces leak the secret. Use `secrets`. | `shamir_secret_sharing.py:80`, `schnorr_proof.py:79,106` | Read |
| 4 | **Weak Schnorr group.** `p = 2^256-189` is prime but not a safe prime (`p-1 = 2·3·29·222587·…`), the generator's order is unverified, and 256-bit finite-field discrete log is far below modern strength. Fix: run Schnorr on secp256k1 using the wallet's own key, which also fixes #2. | `schnorr_proof.py:67` | Yes |
| 5 | **ECDSA hashes with SHA-1.** python-ecdsa defaults to `hashfunc=sha1`, and the code signs the *hex string* of a SHA-256 digest. Use `sign_digest_deterministic(..., hashfunc=sha256)` (RFC 6979). | `wallet/transaction.py:82` | Yes |
| 6 | **No balances.** There is no account or UTXO model, so you can send ₹10⁹ from an empty wallet, or a negative amount. The "double-spend" check is only replay detection: a re-created tx gets a new timestamp and a new hash. | `mock_ledger.py`, `api/app.py:155` | Yes |
| 7 | **Ledger privacy is brute-forceable.** `tx_hash = sha256(sender, receiver, amount, timestamp)` hashes low-entropy data, so an insider who knows the candidate addresses can enumerate amounts and timestamps. Test #6 only checks for a substring in the hash. Use a salted commitment (random blinding factor), or ideally Pedersen commitments. | `mock_ledger.py:111`, `tests/attack_simulations.py:155` | Read |
| 8 | **Compliance bypasses.** Disclosure happens server-side and only after acceptance. Packages are kept in memory and lost on restart. The ciphertext isn't bound to `tx_hash` (no AAD). Structuring (e.g. 2 × ₹1,99,999) is never detected. | `api/app.py:175`, `aml_module.py:86` | Read |

## Phase 2: API robustness

- Validate inputs: positive integer amounts (use paise, not floats), hex
  formats, distinct share `x` values, and `threshold ≤ total_shares`. Today
  malformed JSON returns a 500 with a stack trace.
- `app.run(debug=True)` turns on the Werkzeug debugger, which allows remote
  code execution if the port is ever exposed. Read debug mode from an env var.
- Restrict `CORS(app)` to the Vite dev origin.
- Private keys are sent to the server. Move signing and proof creation into
  the browser (`@noble/secp256k1`, `@noble/hashes`) so only signatures and
  proofs travel over the network. This is the biggest realism upgrade.
- Fix the TOCTOU race in the ledger: `_is_duplicate` and then `_record` are two
  connections. Do a single `INSERT` and catch `IntegrityError`.
- Make `/api/wallet/recover` check the recovered key against the wallet's
  public key and address, so bad shares fail loudly instead of returning a
  wrong key.
- Make the API base URL configurable via `import.meta.env.VITE_API_URL`.

## Phase 3: Ledger integrity

- Hash-chain the ledger: each row stores `prev_hash` and
  `entry_hash = H(prev_hash ‖ tx_commitment ‖ ts)`. Add a "verify chain"
  endpoint, a Ledger-tab button, and a "tamper with DB" attack demo.
- Optionally add a periodic Merkle root ("block") over entries.
- Add per-sender nonces for real replay protection that doesn't rely on
  timestamps.

## Phase 4: Engineering hygiene

- Stop committing `ledger/rbi_ledger.db`. Running the tests currently
  **deletes and rewrites the committed ledger** (`tests/attack_simulations.py:96`).
  Tests should use a temporary DB.
- Turn the folders into a package (`erupee/…`) and remove the `sys.path.append`
  hacks.
- Convert the test suite to `pytest`, add tests for every Phase 1 fix
  (regression tests for each exploit above), and add tests for the API with
  Flask's test client.
- Pin `requirements.txt` versions and add `pytest` and `ruff`.
- Add a root `README.md` covering architecture, setup (venv + `npm i`), how to
  run, threat model, and the scope of each demo simplification. The frontend
  README is still the Vite template.
- Add CI with GitHub Actions: pytest, ruff, `npm run lint`, `npm run build`.
- Delete the stale `ui-polish` remote branch (identical to `main`).

## Phase 5: Feature ideas (optional, presentation value)

- Offline payments, a key e-Rupee pilot feature: device-signed IOUs synced later.
- Programmable money, such as expiring or purpose-bound tokens (e.g. subsidy
  only spendable at fertiliser merchants).
- Threshold regulator key: split the AML key 3-of-5 across officials with the
  existing Shamir module, so decryption needs a quorum (replaces the
  `GET /regulator-key` endpoint).
- Range proofs or Bulletproofs to hide amounts while proving `amount > 0` and
  `≤ balance`.
- A transaction history view per wallet (client-side only, preserving ledger
  privacy).
