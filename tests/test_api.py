"""
HTTP-level tests for api/app.py, using Flask's test client against a
throwaway ledger database.

The API never sees a private key. Here Python plays the browser wallet:
it generates keys, signs and proves locally, and sends only public data.
Every attack must be rejected, and bad input must produce a 400 (not a
500 stack trace).
"""

import os
import secrets
import sys
import time

import pytest

# conftest.py has already pointed ERUPEE_DB_PATH at a temporary database.
for d in ("api", "wallet", "zkp", "offline"):
    sys.path.append(os.path.join(os.path.dirname(__file__), "..", d))

from app import app, DEMO_INITIAL_BALANCE  # noqa: E402
from key_generation import generate_wallet  # noqa: E402
from transaction import create_transaction, sign_transaction, transaction_digest  # noqa: E402
from schnorr_proof import create_proof  # noqa: E402
import offline_cash as oc  # noqa: E402


@pytest.fixture()
def client():
    return app.test_client()


# ----------------------------------------------------------------------
# "Browser wallet" helpers
# ----------------------------------------------------------------------
def _wallet(client):
    private_key, public_key, address = generate_wallet()
    res = client.post("/api/wallet/register", json={"public_key": public_key}).get_json()
    assert res["address"] == address
    return {"private_key": private_key, "public_key": public_key, "address": address}


def _info(client, wallet):
    return client.get(f"/api/wallet/{wallet['address']}").get_json()


def _balance(client, wallet):
    return _info(client, wallet)["balance"]


def _submission(tx, signer_private_key, public_key, proof_tx=None):
    """What a wallet sends: tx + ECDSA signature + Schnorr proof (bound to proof_tx or tx)."""
    return {
        "transaction": tx,
        "signature": sign_transaction(tx, signer_private_key),
        "public_key": public_key,
        "proof": create_proof(signer_private_key, transaction_digest(proof_tx or tx)),
    }


def _honest_tx(client, sender, receiver, amount):
    return create_transaction(sender["address"], receiver["address"], amount, _info(client, sender)["next_nonce"])


def _submit(client, body):
    return client.post("/api/transaction/submit", json=body)


# ----------------------------------------------------------------------
def test_register_rejects_bad_keys(client):
    assert client.post("/api/wallet/register", json={"public_key": "zz"}).status_code == 400
    assert client.post("/api/wallet/register", json={"public_key": "00" * 64}).status_code == 400
    w = _wallet(client)
    dup = client.post("/api/wallet/register", json={"public_key": w["public_key"]})
    assert dup.status_code == 400


def test_submit_moves_money(client):
    alice, bob = _wallet(client), _wallet(client)
    tx = _honest_tx(client, alice, bob, 500)
    data = _submit(client, _submission(tx, alice["private_key"], alice["public_key"])).get_json()
    assert data["accepted"], data["reason"]
    assert _balance(client, alice) == DEMO_INITIAL_BALANCE - 500
    assert _balance(client, bob) == DEMO_INITIAL_BALANCE + 500
    rows = client.get("/api/ledger").get_json()
    assert data["receipt"]["commitment"] in [r["commitment"] for r in rows]


def test_large_payment_creates_unlockable_disclosure(client):
    alice, bob = _wallet(client), _wallet(client)
    tx = _honest_tx(client, alice, bob, 250_000)
    data = _submit(client, _submission(tx, alice["private_key"], alice["public_key"])).get_json()
    assert data["accepted"] and data["requires_disclosure"]

    board = client.get("/api/compliance/officials").get_json()
    assert board["quorum"] == 3 and len(board["officials"]) == 5
    shares = [o["share"] for o in board["officials"]]

    def decrypt(chosen):
        return client.post("/api/compliance/decrypt", json={"commitment": data["commitment"], "shares": chosen})

    ok = decrypt([shares[0], shares[2], shares[4]])
    assert ok.status_code == 200 and ok.get_json()["transaction"]["amount"] == 250_000
    assert decrypt(shares[:2]).status_code == 403                       # one short of quorum
    forged = dict(shares[1], y=str(int(shares[1]["y"]) + 1))
    assert decrypt([shares[0], forged, shares[3]]).status_code == 403   # one forged approval
    assert decrypt([shares[0], shares[0], shares[1]]).status_code == 400  # same official twice
    assert "regulator_key" not in str(board)


def _attack_bodies(client, attack, victim, receiver):
    """Builds each attack the way an outside attacker would. Returns request bodies."""
    tx = _honest_tx(client, victim, receiver, 500)
    attacker_priv, attacker_pub, _ = generate_wallet()
    if attack == "tamper":
        body = _submission(tx, victim["private_key"], victim["public_key"])
        body["transaction"] = dict(tx, amount=50_000)
        return [body]
    if attack == "forge-signature":
        return [_submission(tx, attacker_priv, victim["public_key"])]
    if attack == "spoof-sender":
        return [_submission(tx, attacker_priv, attacker_pub)]
    if attack == "forge-proof":
        body = _submission(tx, victim["private_key"], victim["public_key"])
        body["proof"] = {"R": oc.point_hex(oc.G * oc.random_scalar()), "s": secrets.token_hex(32)}
        return [body]
    if attack == "reuse-proof":
        bigger = dict(tx, amount=50_000)
        return [_submission(bigger, victim["private_key"], victim["public_key"], proof_tx=tx)]
    if attack == "replay":
        body = _submission(tx, victim["private_key"], victim["public_key"])
        return [body, body]
    if attack == "overspend":
        over = dict(tx, amount=_balance(client, victim) + 1)
        return [_submission(over, victim["private_key"], victim["public_key"])]
    raise ValueError(attack)


@pytest.mark.parametrize("attack", [
    "tamper", "forge-signature", "spoof-sender", "forge-proof",
    "reuse-proof", "replay", "overspend",
])
def test_every_attack_is_blocked(client, attack):
    alice, bob = _wallet(client), _wallet(client)
    results = [_submit(client, b).get_json() for b in _attack_bodies(client, attack, alice, bob)]
    assert results[-1]["accepted"] is False, results[-1]["reason"]
    # only the legitimate first half of the replay demo may move money
    expected = DEMO_INITIAL_BALANCE - (500 if attack == "replay" else 0)
    assert _balance(client, alice) == expected


@pytest.mark.parametrize("amount", [-100, 0, 12.5, "500", None, True])
def test_bad_amounts_get_400(client, amount):
    alice, bob = _wallet(client), _wallet(client)
    tx = _honest_tx(client, alice, bob, 500)
    body = _submission(tx, alice["private_key"], alice["public_key"])
    body["transaction"]["amount"] = amount
    res = _submit(client, body)
    assert res.status_code == 400 and "Amount" in res.get_json()["reason"]


def test_missing_fields_and_unknown_wallet(client):
    assert _submit(client, {}).status_code == 400
    assert client.post("/api/transaction/submit", data="not json").status_code == 400
    alice, bob = _wallet(client), _wallet(client)
    body = _submission(_honest_tx(client, alice, bob, 5), alice["private_key"], alice["public_key"])
    assert _submit(client, dict(body, proof="nope")).status_code == 400
    ghost = create_transaction(alice["address"], "0" * 20, 5, 0)
    res = _submit(client, _submission(ghost, alice["private_key"], alice["public_key"]))
    assert res.status_code == 200 and not res.get_json()["accepted"]


def test_mint(client):
    alice = _wallet(client)
    res = client.post("/api/wallet/mint", json={"address": alice["address"], "amount": 1000})
    assert res.get_json()["balance"] == DEMO_INITIAL_BALANCE + 1000
    assert client.post("/api/wallet/mint", json={"address": alice["address"], "amount": -1}).status_code == 400


# ----------------------------------------------------------------------
# Offline payments over HTTP
# ----------------------------------------------------------------------
def _http_load(client, wallet, amount):
    info = _info(client, wallet)
    pairs = [oc.new_token_request(v) for v in oc.split_into_denominations(amount)]
    requests = [r for r, _ in pairs]
    sig = oc.sign_digest(wallet["private_key"], oc.load_message(wallet["address"], info["next_nonce"], requests))
    data = client.post("/api/offline/load", json={
        "address": wallet["address"], "nonce": info["next_nonce"], "requests": requests, "signature": sig,
    }).get_json()
    return data, list(zip(data["tokens"], [s for _, s in pairs], strict=False))


def test_offline_double_spend_over_http(client):
    config = client.get("/api/offline/config").get_json()
    assert config["payment_cap"] == oc.PAYMENT_CAP and len(config["issuer_public_key"]) == 66

    alice, bob, carol = _wallet(client), _wallet(client), _wallet(client)
    data, coins = _http_load(client, alice, 500)
    assert data["accepted"], data["reason"]
    assert data["balance"] == DEMO_INITIAL_BALANCE - 500

    hundred = [c for c in coins if c[0]["value"] == 100][:1]
    now = int(time.time())
    to_bob = oc.create_payment(hundred, bob["address"], now)
    to_carol = oc.create_payment(hundred, carol["address"], now + 1)

    r1 = client.post("/api/offline/sync", json={"payments": [to_bob]}).get_json()["results"]
    r2 = client.post("/api/offline/sync", json={"payments": [to_carol]}).get_json()["results"]
    assert r1[0]["status"] == "settled"
    assert r2[0]["status"] == "double_spend" and r2[0]["cheater"] == alice["address"]

    assert _info(client, alice)["frozen"] is True
    assert any(f["cheater"] == alice["address"] for f in client.get("/api/offline/frauds").get_json())
    assert client.post("/api/offline/sync", json={"payments": "nope"}).status_code == 400


def test_demo_reset_wipes_ledger(client):
    alice, bob = _wallet(client), _wallet(client)
    _submit(client, _submission(_honest_tx(client, alice, bob, 10), alice["private_key"], alice["public_key"]))
    assert client.get("/api/ledger").get_json()
    assert client.post("/api/demo/reset").get_json() == {"reset": True}
    assert client.get("/api/ledger").get_json() == []
    assert client.get(f"/api/wallet/{alice['address']}").status_code == 404


def test_ledger_chain_endpoints(client):
    alice, bob = _wallet(client), _wallet(client)
    for amount in (1, 2, 3):
        _submit(client, _submission(_honest_tx(client, alice, bob, amount), alice["private_key"], alice["public_key"]))
    rows = client.get("/api/ledger").get_json()
    assert {"seq", "prev_hash", "entry_hash"} <= set(rows[0])
    assert client.get("/api/ledger/verify").get_json()["ok"]
    assert client.post("/api/demo/tamper-ledger", json={"mode": "bogus"}).status_code == 400
    assert client.post("/api/demo/tamper-ledger", json={"mode": "edit"}).status_code == 200
    assert client.get("/api/ledger/verify").get_json()["ok"] is False
    assert client.post("/api/demo/tamper-ledger", json={"mode": "delete"}).status_code == 200
    assert client.post("/api/demo/restore-ledger").get_json() == {"restored": True}
    assert client.get("/api/ledger/verify").get_json()["ok"]
    assert client.post("/api/demo/restore-ledger").status_code == 400
    client.post("/api/demo/reset")


def test_structuring_is_sealed(client):
    alice, bob = _wallet(client), _wallet(client)
    first = _submit(client, _submission(_honest_tx(client, alice, bob, 150_000),
                                        alice["private_key"], alice["public_key"])).get_json()
    second = _submit(client, _submission(_honest_tx(client, alice, bob, 150_000),
                                         alice["private_key"], alice["public_key"])).get_json()
    assert first["accepted"] and not first["requires_disclosure"]
    assert second["requires_disclosure"] and second["disclosure_reason"] == "structuring"
    assert second["window_total"] == 300_000

    shares = [o["share"] for o in client.get("/api/compliance/officials").get_json()["officials"]][:3]
    revealed = client.post("/api/compliance/decrypt",
                           json={"commitment": second["commitment"], "shares": shares}).get_json()
    assert revealed["transaction"]["flag"] == "structuring"
