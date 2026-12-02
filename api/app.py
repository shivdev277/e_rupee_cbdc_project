"""
app.py
-------
This file implements STEP 10 (bonus): THE API LAYER.

WHY THIS FILE EXISTS:
Everything built in Steps 3-8 is plain Python code, callable only from
another Python file or a terminal. A browser-based frontend (React)
cannot call Python functions directly -- it can only talk over HTTP
(sending requests to a URL and getting a response back).

This file wraps every backend function we already built and tested
inside a small Flask web server, exposing them as simple HTTP
endpoints. No new cryptography is introduced here -- this file is
purely "plumbing" that lets a web UI reach the real logic underneath.

ENDPOINTS PROVIDED:
    POST /api/demo/reset           -> DEMO ONLY: wipe the sandbox ledger
    POST /api/wallet/create        -> create + register a wallet (demo balance)
    GET  /api/wallet/<address>     -> balance and next nonce
    POST /api/wallet/mint          -> DEMO faucet: issue e-Rupees to a wallet
    POST /api/wallet/split         -> split a private key into shares (Step 3)
    POST /api/wallet/recover       -> rebuild a key from shares (Step 3)
    POST /api/transaction/send     -> sign + ZK-prove + submit a transaction
                                       (Steps 4, 5, 6 combined)
    GET  /api/ledger               -> view the ledger's stored commitments
    GET  /api/compliance/regulator-key
                                    -> DEMO ONLY: exposes the regulator's
                                       key so a presentation can show the
                                       AML unlock flow live. A real system
                                       would NEVER expose this over an API.
    POST /api/compliance/decrypt   -> decrypt a stored disclosure package
                                       using a regulator key (Step 7)
    POST /api/attack/<name>        -> run a real attack against the pipeline
    GET  /api/offline/config       -> RBI issuer public key + offline limits
                                       (phones cache this while online)
    POST /api/offline/load         -> balance -> signed offline tokens (Step 11)
    POST /api/offline/sync         -> settle offline payments; detects and
                                       unmasks double spenders
    GET  /api/offline/frauds       -> proven double-spends, with evidence

NOTE ON SECURITY IN THIS DEMO:
For simplicity, private keys are passed through the API rather than
staying only on the client device. In a real production system, private
keys would NEVER leave the user's device/wallet app -- only signatures
and proofs would be sent over the network. This simplification is
clearly flagged here and in the report as a DEMO-ONLY compromise.
"""

import sys
import os
import secrets

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "zkp"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "ledger"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "compliance"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "offline"))

from flask import Flask, request, jsonify
from flask_cors import CORS

from key_generation import generate_wallet
from shamir_secret_sharing import (
    split_secret, reconstruct_secret,
    private_key_hex_to_int, int_to_private_key_hex,
)
from transaction import create_transaction, sign_transaction, transaction_digest
from schnorr_proof import create_proof
from mock_ledger import (
    init_ledger, reset_ledger, register_account, mint, get_account,
    submit_transaction, view_ledger,
)
from aml_module import (
    generate_regulator_key, requires_disclosure,
    create_disclosure_package, decrypt_disclosure_package,
)
import offline_cash
from offline_settlement import get_issuer_keys, load_offline, settle_payments, list_frauds

app = Flask(__name__)
CORS(app)  # allows the React dev server (a different port) to call this API

# Set up the ledger database once when the server starts
init_ledger()

# Every new demo wallet starts with this many rupees, enough to show both
# private payments and ones above the Rs 2,00,000 AML threshold.
DEMO_INITIAL_BALANCE = 1_000_000

# One regulator key for the whole demo session (kept server-side in memory).
# In a real system this would be protected far more carefully (e.g. its
# own Shamir split across multiple compliance officers).
_REGULATOR_KEY = generate_regulator_key()

# In-memory store of disclosure packages, keyed by the ledger commitment, so
# a regulator can pick a ledger row and "unlock" it.
_disclosure_packages = {}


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


def _amount_field(data, name="amount"):
    value = data.get(name)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise BadRequest("Amount must be a positive whole number of rupees")
    return value


def _account_or_404(address):
    account = get_account(address)
    if account is None:
        raise BadRequest(f"Unknown wallet address: {address}")
    return account


# ----------------------------------------------------------------------
# Wallet endpoints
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
    reset_ledger()
    _disclosure_packages.clear()
    return jsonify({"reset": True})


@app.route("/api/wallet/create", methods=["POST"])
def api_create_wallet():
    """Creates an ECDSA wallet and opens its account with a demo balance."""
    private_key, public_key, address = generate_wallet()
    register_account(public_key, DEMO_INITIAL_BALANCE)
    return jsonify({
        "private_key": private_key,
        "public_key": public_key,
        "address": address,
        "balance": DEMO_INITIAL_BALANCE,
    })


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
    _account_or_404(address)
    mint(address, amount)
    return jsonify({"address": address, "balance": get_account(address)["balance"]})


@app.route("/api/wallet/split", methods=["POST"])
def api_split_wallet():
    """
    Body: { "private_key": "...", "threshold": 3, "total_shares": 5 }
    Returns the shares to distribute to different custodians.
    """
    data = request.get_json()
    private_key_hex = data["private_key"]
    threshold = data.get("threshold", 3)
    total_shares = data.get("total_shares", 5)

    secret_int = private_key_hex_to_int(private_key_hex)
    shares = split_secret(secret_int, threshold, total_shares)

    return jsonify({
        "shares": [{"x": x, "y": str(y)} for x, y in shares],
        "threshold": threshold,
        "total_shares": total_shares,
    })


@app.route("/api/wallet/recover", methods=["POST"])
def api_recover_wallet():
    """
    Body: { "shares": [{"x": 2, "y": "123..."}, ...] }
    Returns the reconstructed private key.
    """
    data = request.get_json()
    shares = [(s["x"], int(s["y"])) for s in data["shares"]]

    recovered_int = reconstruct_secret(shares)
    recovered_hex = int_to_private_key_hex(recovered_int)

    return jsonify({"private_key": recovered_hex})


# ----------------------------------------------------------------------
# Payments
# ----------------------------------------------------------------------
def _sender_fields(data):
    """Common payload for /send and the attack endpoints."""
    sender_address = _str_field(data, "sender_address")
    fields = {
        "sender_private_key": _str_field(data, "sender_private_key"),
        "sender_public_key": _str_field(data, "sender_public_key"),
        "sender_address": sender_address,
        "receiver_address": _str_field(data, "receiver_address"),
        "amount": _amount_field(data),
    }
    fields["account"] = _account_or_404(sender_address)
    return fields


def _sign_and_prove(tx, private_key_hex):
    """What an honest wallet does: ECDSA-sign the tx and ZK-prove key ownership for it."""
    return sign_transaction(tx, private_key_hex), create_proof(private_key_hex, transaction_digest(tx))


def _honest_tx(f, amount=None, nonce=None):
    return create_transaction(
        f["sender_address"], f["receiver_address"],
        f["amount"] if amount is None else amount,
        f["account"]["next_nonce"] if nonce is None else nonce,
    )


@app.route("/api/transaction/send", methods=["POST"])
def api_send_transaction():
    """
    Body: {
        "sender_private_key": "...",
        "sender_public_key": "...",
        "sender_address": "...",
        "receiver_address": "...",
        "amount": 500
    }

    Runs the full pipeline: create -> sign -> ZK-prove -> submit to ledger.
    """
    f = _sender_fields(_json())

    tx = _honest_tx(f)
    signature, proof = _sign_and_prove(tx, f["sender_private_key"])
    accepted, reason, receipt = submit_transaction(tx, signature, f["sender_public_key"], proof)

    response = {
        "accepted": accepted,
        "reason": reason,
        "transaction": tx,
        "receipt": receipt,
        "requires_disclosure": False,
    }

    # If this transaction crosses the AML threshold, create (and store) a
    # disclosure package server-side, keyed by its ledger commitment, so it
    # can be "unlocked" later via the compliance endpoint -- demo purposes.
    if accepted and requires_disclosure(tx["amount"]):
        commitment = receipt["commitment"]
        _disclosure_packages[commitment] = create_disclosure_package(tx, _REGULATOR_KEY)
        response["requires_disclosure"] = True
        response["commitment"] = commitment

    return jsonify(response)


@app.route("/api/ledger", methods=["GET"])
def api_view_ledger():
    """Returns everything the RBI ledger actually stores -- commitments only."""
    return jsonify([
        {"commitment": c, "status": s, "recorded_at": t,
         "has_disclosure": c in _disclosure_packages}
        for c, s, t in view_ledger()
    ])


# ----------------------------------------------------------------------
# Compliance
# ----------------------------------------------------------------------
@app.route("/api/compliance/regulator-key", methods=["GET"])
def api_get_regulator_key():
    """
    DEMO ONLY. Exposes the regulator's AES key so a presentation can show
    the selective-disclosure "unlock" flow live. A real deployment would
    NEVER expose this key through a public API endpoint.
    """
    return jsonify({"regulator_key": _REGULATOR_KEY.hex()})


@app.route("/api/compliance/decrypt", methods=["POST"])
def api_decrypt_disclosure():
    """
    Body: { "commitment": "...", "regulator_key": "..." (hex) }
    Attempts to decrypt the disclosure package for a ledger entry.
    """
    data = _json()
    commitment = _str_field(data, "commitment")
    try:
        regulator_key = bytes.fromhex(_str_field(data, "regulator_key"))
    except ValueError:
        raise BadRequest("Regulator key must be hex") from None

    package = _disclosure_packages.get(commitment)
    if package is None:
        return jsonify({"success": False, "reason": "No disclosure package found for this ledger entry"}), 404

    try:
        revealed = decrypt_disclosure_package(package, regulator_key)
        return jsonify({"success": True, "transaction": revealed})
    except Exception:
        return jsonify({"success": False, "reason": "Decryption failed - wrong key"}), 403


# ----------------------------------------------------------------------
# ATTACK DEMO ENDPOINTS
# Each performs a REAL attack against the REAL signing/proof/ledger
# pipeline and returns which stage caught it. Built for live demos.
# ----------------------------------------------------------------------
def _attack_result(name, accepted, reason, **extra):
    return jsonify({"attack": name, "stage_reached": "verify",
                    "accepted": accepted, "reason": reason, **extra})


@app.route("/api/attack/tamper", methods=["POST"])
def attack_tamper():
    """
    MITM-style attack: a legitimate transaction is signed correctly,
    then an attacker changes the amount AFTER signing, before it
    reaches the ledger. The original signature no longer matches the
    tampered data, so the ledger's verify step rejects it.
    """
    f = _sender_fields(_json())
    original_tx = _honest_tx(f)
    signature, proof = _sign_and_prove(original_tx, f["sender_private_key"])

    tampered_tx = dict(original_tx)
    tampered_tx["amount"] = f["amount"] * 100  # attacker inflates the amount

    accepted, reason, _ = submit_transaction(tampered_tx, signature, f["sender_public_key"], proof)
    return _attack_result("tamper", accepted, reason,
                          original_transaction=original_tx, tampered_transaction=tampered_tx)


@app.route("/api/attack/forge-signature", methods=["POST"])
def attack_forge_signature():
    """
    Forged signature: an attacker, who does NOT have the sender's private
    key, signs with their OWN key but submits the sender's real public key.
    The signature doesn't verify against that key.
    """
    f = _sender_fields(_json())
    tx = _honest_tx(f)

    attacker_priv, _, attacker_addr = generate_wallet()
    forged_signature = sign_transaction(tx, attacker_priv)
    forged_proof = create_proof(attacker_priv, transaction_digest(tx))

    accepted, reason, _ = submit_transaction(tx, forged_signature, f["sender_public_key"], forged_proof)
    return _attack_result("forge-signature", accepted, reason,
                          transaction=tx, attacker_address=attacker_addr)


@app.route("/api/attack/spoof-sender", methods=["POST"])
def attack_spoof_sender():
    """
    Spoofed sender: the attacker signs AND proves everything correctly --
    with their own key -- and submits their own public key, while the
    transaction claims to come from the victim's address. Signature and
    proof are mathematically valid, so only the ownership check
    (address == SHA-256(public key)) catches it. Before that check existed,
    this attack moved real money out of the victim's wallet.
    """
    f = _sender_fields(_json())
    tx = _honest_tx(f)

    attacker_priv, attacker_pub, attacker_addr = generate_wallet()
    signature, proof = _sign_and_prove(tx, attacker_priv)

    accepted, reason, _ = submit_transaction(tx, signature, attacker_pub, proof)
    return _attack_result("spoof-sender", accepted, reason,
                          transaction=tx, attacker_address=attacker_addr)


@app.route("/api/attack/forge-proof", methods=["POST"])
def attack_forge_proof():
    """
    Forged zero-knowledge proof: the transaction is signed correctly
    (genuine signature), but instead of a real ZK proof, guessed values
    are submitted as if they were one. The ledger's proof check rejects it.
    """
    f = _sender_fields(_json())
    tx = _honest_tx(f)
    signature = sign_transaction(tx, f["sender_private_key"])

    _, random_point, _ = generate_wallet()  # any valid curve point as R
    fake_proof = {"R": random_point, "s": secrets.token_hex(32)}

    accepted, reason, _ = submit_transaction(tx, signature, f["sender_public_key"], fake_proof)
    return _attack_result("forge-proof", accepted, reason, transaction=tx)


@app.route("/api/attack/reuse-proof", methods=["POST"])
def attack_reuse_proof():
    """
    Proof reuse: the attacker captures a GENUINE proof from one payment and
    attaches it to a different payment (100x the amount). Because the proof's
    challenge hashes the transaction, it only verifies for the original one.
    """
    f = _sender_fields(_json())
    captured_tx = _honest_tx(f)
    captured_proof = create_proof(f["sender_private_key"], transaction_digest(captured_tx))

    new_tx = _honest_tx(f, amount=f["amount"] * 100)
    new_signature = sign_transaction(new_tx, f["sender_private_key"])

    accepted, reason, _ = submit_transaction(new_tx, new_signature, f["sender_public_key"], captured_proof)
    return _attack_result("reuse-proof", accepted, reason,
                          captured_transaction=captured_tx, transaction=new_tx)


@app.route("/api/attack/replay", methods=["POST"])
def attack_replay():
    """
    Replay attack: a genuine, valid transaction is submitted once (and
    accepted), then the EXACT same transaction, signature, and proof are
    submitted again, simulating an attacker replaying a captured payment.
    The nonce has already been used, so the ledger rejects it.
    """
    f = _sender_fields(_json())
    tx = _honest_tx(f)
    signature, proof = _sign_and_prove(tx, f["sender_private_key"])

    first_accepted, first_reason, _ = submit_transaction(tx, signature, f["sender_public_key"], proof)
    second_accepted, second_reason, _ = submit_transaction(tx, signature, f["sender_public_key"], proof)

    return _attack_result(
        "replay", second_accepted, second_reason, transaction=tx,
        first_attempt={"accepted": first_accepted, "reason": first_reason},
        second_attempt={"accepted": second_accepted, "reason": second_reason},
    )


@app.route("/api/attack/overspend", methods=["POST"])
def attack_overspend():
    """
    Overspend: a perfectly signed and proven payment for MORE than the
    sender's balance (balance + Rs 1). Every cryptographic check passes;
    the ledger's funds check rejects it. Before balances existed, a wallet
    could send any amount, including negative amounts.
    """
    f = _sender_fields(_json())
    amount = f["account"]["balance"] + 1
    tx = _honest_tx(f, amount=amount)
    signature, proof = _sign_and_prove(tx, f["sender_private_key"])

    accepted, reason, _ = submit_transaction(tx, signature, f["sender_public_key"], proof)
    return _attack_result("overspend", accepted, reason,
                          transaction=tx, balance=f["account"]["balance"])


# ----------------------------------------------------------------------
# OFFLINE PAYMENTS (Step 11). The wallet's private keys never reach these
# endpoints: the browser builds and signs everything itself.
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
    print("Regulator key (DEMO ONLY, would never be printed in real life):")
    print(f"  {_REGULATOR_KEY.hex()}")
    app.run(debug=True, port=5000)
