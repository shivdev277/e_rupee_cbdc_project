"""
Proves the browser (src/offline/cash.js, run under Node) and the Python
backend speak exactly the same protocol: same hashes, same signatures,
same verdicts. Skipped if Node or the frontend's node_modules are missing.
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
for d in ("wallet", "offline", "ledger"):
    sys.path.append(os.path.join(ROOT, d))

import offline_cash as oc  # noqa: E402
from key_generation import generate_wallet  # noqa: E402
from mock_ledger import init_ledger, register_account, get_account  # noqa: E402
from offline_settlement import get_issuer_keys, load_offline, settle_payments  # noqa: E402

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None or not os.path.isdir(os.path.join(FRONTEND, "node_modules", "@noble")),
    reason="needs node and `npm install` in e_rupee_frontend",
)

CONFIG = {"denominations": list(oc.DENOMINATIONS), "payment_cap": oc.PAYMENT_CAP}


def js(cmd, **args):
    out = subprocess.run(["node", SCRIPT], input=json.dumps({"cmd": cmd, **args}),
                         capture_output=True, text=True, cwd=FRONTEND, check=True)
    return json.loads(out.stdout)


@pytest.fixture()
def db():
    path = os.path.join(tempfile.mkdtemp(), f"interop_{secrets.token_hex(4)}.db")
    init_ledger(path)
    return path


def test_messages_and_split_match():
    request, _ = oc.new_token_request(100)
    token = {**request, "expires_at": 1_800_000_000}
    serial, payee, ts, point = token["serial"], "abc123", 1_700_000_000, "0f" * 32
    got = js("messages", token=token, serial=serial, payee=payee, timestamp=ts, point=point)
    assert got["token"] == oc.token_message(token).hex()
    assert int(got["challenge"], 16) == oc.challenge(serial, payee, ts)
    assert got["spend"] == oc.spend_message(serial, payee, ts, point).hex()
    for amount in (10, 270, 1000, oc.LOAD_CAP):
        assert js("split", amount=amount, denominations=CONFIG["denominations"]) == \
            oc.split_into_denominations(amount)


def test_browser_wallet_against_python_ledger(db):
    """JS builds + signs the load -> Python issues -> JS pays -> Python settles."""
    alice_priv, alice_pub, alice = generate_wallet()
    _, bob_pub, bob = generate_wallet()
    register_account(alice_pub, 5000, db)
    register_account(bob_pub, 0, db)

    load = js("load_request", amount=1000, denominations=CONFIG["denominations"],
              address=alice, nonce=0, wallet_private_key=alice_priv)
    ok, reason, tokens = load_offline(alice, 0, load["requests"], load["signature"], db)
    assert ok, reason

    coins = [{"token": t, "secrets": s} for t, s in zip(tokens, load["secrets"], strict=False)]
    now = int(time.time())
    bundle = js("pay", coins=coins, amount=370, payee=bob, timestamp=now)
    assert sum(s["token"]["value"] for s in bundle["spends"]) == 370

    _, issuer_pub = get_issuer_keys(db)
    device = js("device_check", bundle=bundle, me=bob, issuer_public_key=issuer_pub,
                config=CONFIG, seen=[], now=now)
    assert device["ok"], device["checks"]

    results = settle_payments([bundle], db)
    assert {r["status"] for r in results} == {"settled"}
    assert get_account(bob, db)["balance"] == 370


def test_browser_verifier_against_python_payments(db):
    """Python-made payments verify in JS; tampered ones fail in JS too."""
    alice_priv, alice_pub, alice = generate_wallet()
    _, _, bob = generate_wallet()
    register_account(alice_pub, 5000, db)
    pairs = [oc.new_token_request(v) for v in (200, 100)]
    requests = [r for r, _ in pairs]
    sig = oc.sign_digest(alice_priv, oc.load_message(alice, 0, requests))
    ok, _, tokens = load_offline(alice, 0, requests, sig, db)
    assert ok
    _, issuer_pub = get_issuer_keys(db)
    now = int(time.time())
    bundle = oc.create_payment(list(zip(tokens, [s for _, s in pairs], strict=False)), bob, now)

    verdicts = js("verify", bundle=bundle, issuer_public_key=issuer_pub, denominations=CONFIG["denominations"])
    assert all(ok for ok, _ in verdicts)

    tampered = json.loads(json.dumps(bundle))
    tampered["spends"][0]["token"]["value"] = 500
    tampered["spends"][1]["point"] = "01" * 32
    verdicts = js("verify", bundle=tampered, issuer_public_key=issuer_pub, denominations=CONFIG["denominations"])
    assert verdicts[0] == [False, "token not signed by RBI (forged or altered)"]
    assert verdicts[1][0] is False

    device = js("device_check", bundle=bundle, me=bob, issuer_public_key=issuer_pub, config=CONFIG,
                seen=[tokens[0]["serial"]], now=now)
    failed = [c["label"] for c in device["checks"] if not c["ok"]]
    assert failed == ["Not already received on this phone"]
