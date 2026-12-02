"""
HTTP-level tests for api/app.py, using Flask's test client against a
throwaway ledger database. Every attack endpoint the frontend calls must
be rejected, and bad input must produce a 400 (not a 500 stack trace).
"""

import os
import sys

import pytest

# conftest.py has already pointed ERUPEE_DB_PATH at a temporary database.
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "api"))

from app import app, DEMO_INITIAL_BALANCE  # noqa: E402


@pytest.fixture()
def client():
    return app.test_client()


def _wallet(client):
    return client.post("/api/wallet/create").get_json()


def _payload(sender, receiver, amount=500):
    return {
        "sender_private_key": sender["private_key"],
        "sender_public_key": sender["public_key"],
        "sender_address": sender["address"],
        "receiver_address": receiver["address"],
        "amount": amount,
    }


def _balance(client, wallet):
    return client.get(f"/api/wallet/{wallet['address']}").get_json()["balance"]


def test_send_moves_money(client):
    alice, bob = _wallet(client), _wallet(client)
    data = client.post("/api/transaction/send", json=_payload(alice, bob, 500)).get_json()
    assert data["accepted"], data["reason"]
    assert _balance(client, alice) == DEMO_INITIAL_BALANCE - 500
    assert _balance(client, bob) == DEMO_INITIAL_BALANCE + 500
    # the ledger shows the commitment, nothing else
    rows = client.get("/api/ledger").get_json()
    assert data["receipt"]["commitment"] in [r["commitment"] for r in rows]


def test_large_payment_creates_unlockable_disclosure(client):
    alice, bob = _wallet(client), _wallet(client)
    data = client.post("/api/transaction/send", json=_payload(alice, bob, 250_000)).get_json()
    assert data["accepted"] and data["requires_disclosure"]

    key = client.get("/api/compliance/regulator-key").get_json()["regulator_key"]
    ok = client.post("/api/compliance/decrypt",
                     json={"commitment": data["commitment"], "regulator_key": key})
    assert ok.status_code == 200 and ok.get_json()["transaction"]["amount"] == 250_000

    wrong = client.post("/api/compliance/decrypt",
                        json={"commitment": data["commitment"], "regulator_key": "00" * 32})
    assert wrong.status_code == 403


@pytest.mark.parametrize("attack", [
    "tamper", "forge-signature", "spoof-sender", "forge-proof",
    "reuse-proof", "replay", "overspend",
])
def test_every_attack_is_blocked(client, attack):
    alice, bob = _wallet(client), _wallet(client)
    res = client.post(f"/api/attack/{attack}", json=_payload(alice, bob))
    assert res.status_code == 200
    data = res.get_json()
    assert data["accepted"] is False, data["reason"]
    # only the legitimate first half of the replay demo may move money
    expected = DEMO_INITIAL_BALANCE - (500 if attack == "replay" else 0)
    assert _balance(client, alice) == expected


@pytest.mark.parametrize("amount", [-100, 0, 12.5, "500", None, True])
def test_bad_amounts_get_400(client, amount):
    alice, bob = _wallet(client), _wallet(client)
    res = client.post("/api/transaction/send", json=_payload(alice, bob, amount))
    assert res.status_code == 400
    assert "Amount" in res.get_json()["reason"]


def test_missing_fields_and_unknown_wallet_get_400(client):
    assert client.post("/api/transaction/send", json={}).status_code == 400
    assert client.post("/api/transaction/send", data="not json").status_code == 400
    alice, bob = _wallet(client), _wallet(client)
    ghost = dict(_payload(alice, bob), receiver_address="0" * 20)
    res = client.post("/api/transaction/send", json=ghost)
    assert res.status_code == 200 and not res.get_json()["accepted"]


def test_mint(client):
    alice = _wallet(client)
    res = client.post("/api/wallet/mint", json={"address": alice["address"], "amount": 1000})
    assert res.get_json()["balance"] == DEMO_INITIAL_BALANCE + 1000
    assert client.post("/api/wallet/mint", json={"address": alice["address"], "amount": -1}).status_code == 400


# ----------------------------------------------------------------------
# Offline payments over HTTP
# ----------------------------------------------------------------------
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "offline"))
import offline_cash as oc  # noqa: E402


def _http_load(client, wallet, amount):
    info = client.get(f"/api/wallet/{wallet['address']}").get_json()
    pairs = [oc.new_token_request(v) for v in oc.split_into_denominations(amount)]
    requests = [r for r, _ in pairs]
    sig = oc.sign_digest(wallet["private_key"], oc.load_message(wallet["address"], info["next_nonce"], requests))
    data = client.post("/api/offline/load", json={
        "address": wallet["address"], "nonce": info["next_nonce"], "requests": requests, "signature": sig,
    }).get_json()
    return data, list(zip(data["tokens"], [s for _, s in pairs]))


def test_offline_double_spend_over_http(client):
    import time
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

    assert client.get(f"/api/wallet/{alice['address']}").get_json()["frozen"] is True
    assert any(f["cheater"] == alice["address"] for f in client.get("/api/offline/frauds").get_json())
    assert client.post("/api/offline/sync", json={"payments": "nope"}).status_code == 400


def test_demo_reset_wipes_ledger(client):
    alice, bob = _wallet(client), _wallet(client)
    client.post("/api/transaction/send", json=_payload(alice, bob, 10))
    assert client.get("/api/ledger").get_json()
    assert client.post("/api/demo/reset").get_json() == {"reset": True}
    assert client.get("/api/ledger").get_json() == []
    assert client.get(f"/api/wallet/{alice['address']}").status_code == 404
