"""
Proves the browser wallet (src/crypto/*, run under Node) and the Python
ledger agree: browser-made wallets, signatures, ZK proofs and Shamir shares
are accepted by Python, and every browser-built attack is rejected by the
real ledger. Skipped if Node or the frontend's node_modules are missing.
"""

import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

import pytest

ROOT = os.path.join(os.path.dirname(__file__), "..")
FRONTEND = os.path.join(ROOT, "e_rupee_frontend")
SCRIPT = os.path.join(FRONTEND, "scripts", "crypto-interop.mjs")
for d in ("wallet", "zkp", "ledger"):
    sys.path.append(os.path.join(ROOT, d))

from key_generation import address_from_public_key, generate_wallet  # noqa: E402
from mock_ledger import init_ledger, register_account, get_account, submit_transaction  # noqa: E402
from shamir_secret_sharing import (  # noqa: E402
    split_secret, reconstruct_secret, private_key_hex_to_int, int_to_private_key_hex,
)

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None or not os.path.isdir(os.path.join(FRONTEND, "node_modules", "@noble")),
    reason="needs node and `npm install` in e_rupee_frontend",
)


def js(cmd, **args):
    out = subprocess.run(["node", SCRIPT], input=json.dumps({"cmd": cmd, **args}),
                         capture_output=True, text=True, cwd=FRONTEND, check=True)
    return json.loads(out.stdout)


@pytest.fixture()
def db():
    path = os.path.join(tempfile.mkdtemp(), f"browser_{secrets.token_hex(4)}.db")
    init_ledger(path)
    return path


def _submit(body, db):
    return submit_transaction(body["transaction"], body["signature"], body["public_key"], body["proof"], db)


def test_browser_wallet_and_payment_accepted(db):
    w = js("wallet")
    assert len(w["public_key"]) == 128
    assert address_from_public_key(w["public_key"]) == w["address"]
    _, bob_pub, bob = generate_wallet()
    register_account(w["public_key"], 1000, db)
    register_account(bob_pub, 0, db)

    body = js("submission", w=w, receiver=bob, amount=250, nonce=0, timestamp=int(time.time()))
    accepted, reason, _ = _submit(body, db)
    assert accepted, reason
    assert get_account(bob, db)["balance"] == 250


@pytest.mark.parametrize("name", [
    "tamper", "forge-signature", "spoof-sender", "forge-proof", "reuse-proof", "replay", "overspend",
])
def test_browser_built_attacks_rejected(db, name):
    w = js("wallet")
    _, bob_pub, bob = generate_wallet()
    register_account(w["public_key"], 1000, db)
    register_account(bob_pub, 0, db)

    bodies = js("attack", name=name, w=w, receiver=bob, amount=100, nonce=0, balance=1000)
    results = [_submit(b, db) for b in bodies]
    accepted, reason, _ = results[-1]
    assert not accepted, f"{name} was accepted"
    expected_reason = {
        "tamper": "signature", "forge-signature": "signature", "spoof-sender": "does not own",
        "forge-proof": "zero-knowledge", "reuse-proof": "zero-knowledge",
        "replay": "nonce already used", "overspend": "insufficient funds",
    }[name]
    assert expected_reason in reason
    if name == "replay":
        assert results[0][0]  # the first, genuine copy went through


def test_shamir_shares_cross_languages():
    priv, _, _ = generate_wallet()
    js_shares = js("shamir_split", private_key=priv, threshold=3, total=5)
    py_points = [(s["x"], int(s["y"])) for s in js_shares[1:4]]
    assert int_to_private_key_hex(reconstruct_secret(py_points)) == priv

    py_shares = split_secret(private_key_hex_to_int(priv), 3, 5)
    as_json = [{"x": x, "y": str(y)} for x, y in (py_shares[0], py_shares[2], py_shares[4])]
    assert js("shamir_reconstruct", shares=as_json) == priv


def test_payment_qr_codes_scan():
    """
    Payment QR codes really scan: each payment is cut into small frames,
    rendered to PNG (as the payer's phone shows them), decoded with the same
    jsqr scanner the receiver's phone uses, reassembled in reverse order, and
    compared with the original. Checked at a small (300px) and normal size.
    """
    out = subprocess.run(["node", os.path.join(FRONTEND, "scripts", "qr-roundtrip.mjs")],
                         capture_output=True, text=True, cwd=FRONTEND, check=True)
    report = json.loads(out.stdout)
    assert report.pop("receive") is True
    for name, r in report.items():
        assert r["version"] <= 11, f"{name}: QR frames too dense for a phone camera"
        assert r["roundtrip_300px"] and r["roundtrip_600px"], name
