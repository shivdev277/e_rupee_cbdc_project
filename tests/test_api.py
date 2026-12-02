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
