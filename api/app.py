"""
app.py
-------
This file implements STEP 10 (bonus): THE API LAYER.

WHY THIS FILE EXISTS:
Everything built in Steps 3-8 is plain Python code, callable only from
another Python file or a terminal. A browser-based frontend (React)
cannot call Python functions directly -- it can only talk over HTTP
(sending requests to a URL and getting a response back).

This file exposes the ledger, compliance and offline-settlement logic as
simple HTTP endpoints.

PRIVATE KEYS NEVER REACH THIS SERVER:
The browser wallet (e_rupee_frontend/src/crypto/) generates keys, signs
transactions, builds zero-knowledge proofs, splits keys into Shamir shares
and constructs the attack demos itself. This server only ever receives
public keys, signatures and proofs -- exactly like a real ledger.

ENDPOINTS PROVIDED:
    POST /api/demo/reset           -> DEMO ONLY: wipe the sandbox ledger
    POST /api/wallet/register      -> open an account for a public key
                                       (demo opening balance)
    GET  /api/wallet/<address>     -> balance, next nonce, frozen flag
    POST /api/wallet/mint          -> DEMO faucet: issue e-Rupees to a wallet
    POST /api/transaction/submit   -> verify a signed + ZK-proven transaction
                                       and record it (Steps 4, 5, 6)
    GET  /api/ledger               -> view the ledger's stored commitments
    GET  /api/ledger/verify        -> recompute the ledger's hash chain
    POST /api/demo/tamper-ledger   -> DEMO ONLY: insider edits the database
    POST /api/demo/restore-ledger  -> DEMO ONLY: undo the insider's edits
    GET  /api/compliance/officials -> DEMO ONLY: the 5 officials and their
                                       key shares (one screen plays all five)
    POST /api/compliance/decrypt   -> decrypt a disclosure package from
                                       officials' approvals (3-of-5, Step 7)
    GET  /api/offline/config       -> RBI issuer public key + offline limits
                                       (phones cache this while online)
    POST /api/offline/load         -> balance -> signed offline tokens (Step 11)
    POST /api/offline/sync         -> settle offline payments; detects and
                                       unmasks double spenders
    GET  /api/offline/frauds       -> proven double-spends, with evidence
"""

import sys
import os

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "zkp"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "ledger"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "compliance"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "offline"))

from ecdsa.errors import MalformedPointError
from flask import Flask, request, jsonify
from flask_cors import CORS

from key_generation import load_public_key
from mock_ledger import (
    init_ledger, reset_ledger, register_account, mint, get_account,
    submit_transaction, view_chain, verify_chain, tamper_ledger, restore_chain,
    sender_volume,
)
from aml_module import (
    generate_regulator_key, create_disclosure_package, decrypt_disclosure_package,
    OFFICIALS, QUORUM, split_regulator_key, reconstruct_regulator_key,
    STRUCTURING_WINDOW_SECONDS, disclosure_reason,
)
import offline_cash
from offline_settlement import get_issuer_keys, load_offline, settle_payments, list_frauds

app = Flask(__name__)

# Only the React dev server may call this API from a browser. Override with
# ERUPEE_CORS_ORIGINS="https://a.example,https://b.example" if needed.
_CORS_ORIGINS = os.environ.get(
    "ERUPEE_CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
).split(",")
CORS(app, origins=_CORS_ORIGINS)

# Set up the ledger database once when the server starts
init_ledger()

# Every new demo wallet starts with this many rupees, enough to show both
# private payments and ones above the Rs 2,00,000 AML threshold.
DEMO_INITIAL_BALANCE = 1_000_000

# One regulator key for the whole demo session. It is split 3-of-5 across
# officials and the whole key is never sent anywhere: decrypting needs
# shares from any 3 of them.
_REGULATOR_KEY = generate_regulator_key()
_OFFICIAL_SHARES = split_regulator_key(_REGULATOR_KEY)

# In-memory store of disclosure packages, keyed by the ledger commitment, so
# a regulator can pick a ledger row and "unlock" it.
_disclosure_packages = {}

# DEMO: the ledger as it was before the first insider attack, so the
# presenter can undo the tampering and show the next attack.
_ledger_backup = None


# ----------------------------------------------------------------------
# Input validation: bad input gets a clear 400, never a 500 stack trace
# ----------------------------------------------------------------------
class BadRequest(Exception):
    pass


@app.errorhandler(BadRequest)
def _bad_request(e):
    return jsonify({"accepted": False, "success": False, "reason": str(e)}), 400


def _json():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise BadRequest("Request body must be a JSON object")
    return data


def _str_field(data, name):
    value = data.get(name)
    if not isinstance(value, str) or not value:
        raise BadRequest(f"Missing or invalid field: {name}")
    return value


def _int_field(data, name):
    value = data.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise BadRequest(f"Missing or invalid field: {name}")
    return value


def _amount_field(data, name="amount"):
    value = data.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise BadRequest("Amount must be a positive whole number of rupees")
    return value


def _account_or_400(address):
    account = get_account(address)
    if account is None:
        raise BadRequest(f"Unknown wallet address: {address}")
    return account


# ----------------------------------------------------------------------
# Wallets
# ----------------------------------------------------------------------
@app.route("/api/health", methods=["GET"])
def health():
    return jsonify({"status": "ok"})


@app.route("/api/demo/reset", methods=["POST"])
def api_reset_demo():
    """
    DEMO ONLY: wipe the sandbox ledger (accounts, entries, offline coins) so a
    presentation can start clean. Obviously never part of a real system.
    """
    global _ledger_backup
    reset_ledger()
    _disclosure_packages.clear()
    _ledger_backup = None
    return jsonify({"reset": True})


@app.route("/api/wallet/register", methods=["POST"])
def api_register_wallet():
    """
    Body: { "public_key": "<128 hex chars: raw x||y>" }
    The browser generated the key pair; only the public key arrives here.
    The address is derived from it server-side, never taken on trust.
    """
    public_key = _str_field(_json(), "public_key")
    try:
        if len(public_key) != 128:
            raise ValueError
        load_public_key(public_key)  # raises if not a point on secp256k1
    except (ValueError, MalformedPointError):
        raise BadRequest("Public key must be 64 bytes of hex (x||y) on secp256k1") from None
    try:
        address = register_account(public_key, DEMO_INITIAL_BALANCE)
    except ValueError as e:
        raise BadRequest(str(e)) from None
    return jsonify({"address": address, "balance": DEMO_INITIAL_BALANCE})


@app.route("/api/wallet/<address>", methods=["GET"])
def api_wallet_info(address):
    account = get_account(address)
    if account is None:
        return jsonify({"reason": "Unknown wallet address"}), 404
    return jsonify({
        "address": account["address"],
        "balance": account["balance"],
        "next_nonce": account["next_nonce"],
        "frozen": account["frozen"],
    })


@app.route("/api/wallet/mint", methods=["POST"])
def api_mint():
    """DEMO faucet. Body: { "address": "...", "amount": 100000 }"""
    data = _json()
    address = _str_field(data, "address")
    amount = _amount_field(data)
    _account_or_400(address)
    mint(address, amount)
    return jsonify({"address": address, "balance": get_account(address)["balance"]})


# ----------------------------------------------------------------------
# Payments
# ----------------------------------------------------------------------
@app.route("/api/transaction/submit", methods=["POST"])
def api_submit_transaction():
    """
    Body: {
        "transaction": {sender, receiver, amount, nonce, timestamp},
        "signature":   "<ECDSA r||s hex>",
        "public_key":  "<sender public key hex>",
        "proof":       {"R": "...", "s": "..."}   <- Schnorr ZKP
    }

    Everything here was built and signed in the browser. The ledger runs the
    full verifier pipeline (ownership, signature, ZK proof, nonce, funds).
    The attack demos use this same endpoint with deliberately broken input.
    """
    data = _json()
    tx = data.get("transaction")
    if not isinstance(tx, dict):
        raise BadRequest("Missing or invalid field: transaction")
    transaction = {
        "sender": _str_field(tx, "sender"),
        "receiver": _str_field(tx, "receiver"),
        "amount": _amount_field(tx),
        "nonce": _int_field(tx, "nonce"),
        "timestamp": _int_field(tx, "timestamp"),
    }
    proof = data.get("proof")
    if not isinstance(proof, dict):
        raise BadRequest("Missing or invalid field: proof")

    accepted, reason, receipt = submit_transaction(
        transaction, _str_field(data, "signature"), _str_field(data, "public_key"), proof)

    response = {
        "accepted": accepted,
        "reason": reason,
        "transaction": transaction,
        "receipt": receipt,
        "requires_disclosure": False,
    }

    # Large payments, and payments that push a sender's 24-hour total over
    # the threshold (structuring), get an encrypted disclosure package keyed
    # by the ledger commitment, which a quorum of officials can unlock.
    if accepted:
        window_total = sender_volume(transaction["sender"], STRUCTURING_WINDOW_SECONDS)
        reason = disclosure_reason(transaction["amount"], window_total)
        if reason:
            commitment = receipt["commitment"]
            sealed = {**transaction, "flag": reason, "window_total": window_total}
            _disclosure_packages[commitment] = create_disclosure_package(sealed, _REGULATOR_KEY)
            response.update(requires_disclosure=True, commitment=commitment,
                            disclosure_reason=reason, window_total=window_total)

    return jsonify(response)


@app.route("/api/ledger", methods=["GET"])
def api_view_ledger():
    """Returns everything the RBI ledger actually stores -- commitments only, chained."""
    return jsonify([
        {**row, "has_disclosure": row["commitment"] in _disclosure_packages}
        for row in view_chain()
    ])


@app.route("/api/ledger/verify", methods=["GET"])
def api_verify_ledger():
    """Recomputes the whole hash chain: {ok, length, head, broken_at, reason}."""
    return jsonify(verify_chain())


@app.route("/api/demo/tamper-ledger", methods=["POST"])
def api_tamper_ledger():
    """
    DEMO ONLY: simulate a malicious insider editing the database directly.
    Body: { "mode": "edit" | "delete" | "rewrite" }
    """
    global _ledger_backup
    mode = _str_field(_json(), "mode")
    before = view_chain()
    try:
        seq = tamper_ledger(mode)
    except ValueError as e:
        raise BadRequest(str(e)) from None
    if _ledger_backup is None:
        _ledger_backup = before
    return jsonify({"mode": mode, "seq": seq})


@app.route("/api/demo/restore-ledger", methods=["POST"])
def api_restore_ledger():
    """DEMO ONLY: undo insider tampering (restore the pre-attack rows)."""
    global _ledger_backup
    if _ledger_backup is None:
        raise BadRequest("Nothing to restore: the ledger has not been tampered with")
    restore_chain(_ledger_backup)
    _ledger_backup = None
    return jsonify({"restored": True})


# ----------------------------------------------------------------------
# Compliance
# ----------------------------------------------------------------------
@app.route("/api/compliance/officials", methods=["GET"])
def api_officials():
    """
    DEMO ONLY: hands out each official's key share so ONE screen can play
    all five officials. In reality every share lives on that official's
    own secure device and is released only under a legal order.
    """
    return jsonify({
        "quorum": QUORUM,
        "officials": [
            {"id": x, "title": title, "share": {"x": x, "y": str(y)}}
            for title, (x, y) in zip(OFFICIALS, _OFFICIAL_SHARES, strict=False)
        ],
    })


@app.route("/api/compliance/decrypt", methods=["POST"])
def api_decrypt_disclosure():
    """
    Body: { "commitment": "...", "shares": [{"x": 1, "y": "..."}, ...] }
    Rebuilds the regulator key from whatever approvals arrive and tries to
    decrypt. The server does NOT count approvals: with fewer than 3 shares
    the rebuilt key is simply wrong and AES-GCM refuses to decrypt.
    """
    data = _json()
    commitment = _str_field(data, "commitment")
    raw = data.get("shares")
    try:
        shares = [(int(s["x"]), int(s["y"])) for s in raw]
        if not shares or len({x for x, _ in shares}) != len(shares):
            raise ValueError
    except (TypeError, KeyError, ValueError):
        raise BadRequest("shares must be a non-empty list of distinct {x, y} approvals") from None

    package = _disclosure_packages.get(commitment)
    if package is None:
        return jsonify({"success": False, "reason": "No disclosure package found for this ledger entry"}), 404

    try:
        revealed = decrypt_disclosure_package(package, reconstruct_regulator_key(shares))
        return jsonify({"success": True, "transaction": revealed, "approvals": len(shares)})
    except ValueError:
        return jsonify({
            "success": False,
            "approvals": len(shares),
            "reason": f"Decryption failed: {len(shares)} approval(s) rebuilt the wrong key "
                      f"(a quorum of {QUORUM} is needed)",
        }), 403


# ----------------------------------------------------------------------
# OFFLINE PAYMENTS (Step 11). The browser builds and signs everything.
# ----------------------------------------------------------------------
@app.route("/api/offline/config", methods=["GET"])
def api_offline_config():
    _, issuer_public_key = get_issuer_keys()
    return jsonify({
        "issuer_public_key": issuer_public_key,
        "denominations": list(offline_cash.DENOMINATIONS),
        "load_cap": offline_cash.LOAD_CAP,
        "payment_cap": offline_cash.PAYMENT_CAP,
        "token_validity_seconds": offline_cash.TOKEN_VALIDITY_SECONDS,
    })


@app.route("/api/offline/load", methods=["POST"])
def api_offline_load():
    """
    Body: { "address", "nonce", "requests": [{serial, value, spend_pub,
            line_I, line_A}, ...], "signature" }  -- signed by the wallet key
    """
    data = _json()
    address = _str_field(data, "address")
    accepted, reason, tokens = load_offline(
        address, data.get("nonce"), data.get("requests"), _str_field(data, "signature"))
    account = get_account(address)
    return jsonify({"accepted": accepted, "reason": reason, "tokens": tokens,
                    "balance": account["balance"] if account else None})


@app.route("/api/offline/sync", methods=["POST"])
def api_offline_sync():
    """Body: { "payments": [ {payee, timestamp, spends: [...]}, ... ] }"""
    payments = _json().get("payments")
    if not isinstance(payments, list):
        raise BadRequest("payments must be a list")
    return jsonify({"results": settle_payments(payments)})


@app.route("/api/offline/frauds", methods=["GET"])
def api_offline_frauds():
    return jsonify(list_frauds())


if __name__ == "__main__":
    print("=" * 60)
    print("e-Rupee Cybersecurity Framework - API server")
    print("=" * 60)
    print("Running on http://127.0.0.1:5000")
    print(f"Regulator key split {QUORUM}-of-{len(OFFICIALS)} across officials")
    # Flask's debugger can run arbitrary code if the port is reachable, so it
    # is off unless explicitly requested (ERUPEE_DEBUG=1) and we bind to
    # localhost only.
    app.run(host="127.0.0.1", port=int(os.environ.get("ERUPEE_PORT", "5000")),
            debug=os.environ.get("ERUPEE_DEBUG") == "1")
