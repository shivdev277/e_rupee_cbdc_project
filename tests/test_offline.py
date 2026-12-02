"""
Offline payments (Step 11): load -> pay offline -> verify offline -> sync,
plus every way a cheater might try to break it.
"""

import os
import secrets
import sys
import tempfile
import time

import pytest

for d in ("wallet", "offline", "ledger"):
    sys.path.append(os.path.join(os.path.dirname(__file__), "..", d))

import offline_cash as oc  # noqa: E402
from key_generation import generate_wallet  # noqa: E402
from mock_ledger import init_ledger, register_account, get_account, view_ledger  # noqa: E402
from offline_settlement import (  # noqa: E402
    get_issuer_keys, load_offline, settle_payments, list_frauds,
)
from transaction import create_transaction, sign_transaction, transaction_digest  # noqa: E402
from schnorr_proof import create_proof  # noqa: E402
from mock_ledger import submit_transaction  # noqa: E402

_TMP = tempfile.TemporaryDirectory()


class Wallet:
    """A test wallet: keys, an account, and an offline purse of (token, secrets)."""

    def __init__(self, db, balance=10_000):
        self.priv, self.pub, self.address = generate_wallet()
        self.db = db
        register_account(self.pub, balance, db)
        self.purse = []

    def balance(self):
        return get_account(self.address, self.db)["balance"]

    def load(self, amount, nonce=None, sign_with=None):
        coins = oc.split_into_denominations(amount)
        pairs = [oc.new_token_request(v) for v in coins]
        requests = [r for r, _ in pairs]
        nonce = get_account(self.address, self.db)["next_nonce"] if nonce is None else nonce
        sig = oc.sign_digest(sign_with or self.priv, oc.load_message(self.address, nonce, requests))
        ok, reason, tokens = load_offline(self.address, nonce, requests, sig, self.db)
        if ok:
            self.purse += list(zip(tokens, [s for _, s in pairs], strict=False))
        return ok, reason

    def pay(self, payee, amount, timestamp=None, reuse=None):
        """Pick coins summing to `amount` (or reuse given ones) and build a bundle."""
        chosen = reuse or _exact(self.purse, amount)
        return oc.create_payment(chosen, payee.address, timestamp or int(time.time())), chosen


def _exact(purse, amount):
    """Smallest subset of coins summing exactly to amount (tiny purses, brute force)."""
    from itertools import combinations
    for n in range(1, len(purse) + 1):
        for combo in combinations(purse, n):
            if sum(t["value"] for t, _ in combo) == amount:
                return list(combo)
    raise ValueError("no exact change")


@pytest.fixture()
def db():
    path = os.path.join(_TMP.name, f"offline_{secrets.token_hex(4)}.db")
    init_ledger(path)
    return path


def _verify_bundle(bundle, db):
    _, issuer_pub = get_issuer_keys(db)
    return [oc.verify_spend(s, bundle["payee"], bundle["timestamp"], issuer_pub) for s in bundle["spends"]]


# ----------------------------------------------------------------------
def test_load_pay_verify_sync(db):
    alice, bob = Wallet(db), Wallet(db)
    ok, reason = alice.load(1000)
    assert ok, reason
    assert alice.balance() == 9000
    assert sum(t["value"] for t, _ in alice.purse) == 1000

    bundle, _ = alice.pay(bob, 270)
    assert all(ok for ok, _ in _verify_bundle(bundle, db))  # offline check, no DB writes

    results = settle_payments([bundle], db)
    assert {r["status"] for r in results} == {"settled"}
    assert bob.balance() == 10_270
    statuses = [s for _, s, _ in view_ledger(db)]
    assert statuses.count("OFFLINE") == len(bundle["spends"]) and "OFFLINE-LOAD" in statuses


def test_issued_tokens_store_no_owner(db):
    """The issuance table has no owner column: identity exists only in the escrow."""
    import sqlite3
    alice = Wallet(db)
    alice.load(100)
    cols = [row[1] for row in sqlite3.connect(db).execute("PRAGMA table_info(offline_tokens)")]
    assert cols == ["serial", "value", "expires_at", "line_I", "escrow"]
    row = sqlite3.connect(db).execute("SELECT * FROM offline_tokens").fetchone()
    assert alice.address not in "".join(map(str, row))


@pytest.mark.parametrize("case", ["bad_sig", "over_cap", "no_funds", "bad_nonce", "frozen"])
def test_load_rejections(db, case):
    alice = Wallet(db, balance=500 if case == "no_funds" else 10_000)
    if case == "bad_sig":
        ok, reason = alice.load(100, sign_with=generate_wallet()[0])
        assert "not signed" in reason
    elif case == "over_cap":
        ok, reason = alice.load(oc.LOAD_CAP + 10)
        assert "capped" in reason
    elif case == "no_funds":
        ok, reason = alice.load(1000)
        assert "insufficient" in reason
    elif case == "bad_nonce":
        ok, reason = alice.load(100, nonce=5)
        assert "nonce" in reason
    else:
        import sqlite3
        with sqlite3.connect(db) as c:
            c.execute("UPDATE accounts SET frozen = 1 WHERE address = ?", (alice.address,))
        ok, reason = alice.load(100)
        assert "frozen" in reason
    assert not ok and alice.purse == []


def test_load_replay_and_reused_serial_rejected(db):
    alice = Wallet(db)
    request, _ = oc.new_token_request(100)
    sig = oc.sign_digest(alice.priv, oc.load_message(alice.address, 0, [request]))
    assert load_offline(alice.address, 0, [request], sig, db)[0]
    assert "nonce" in load_offline(alice.address, 0, [request], sig, db)[1]          # replay
    sig1 = oc.sign_digest(alice.priv, oc.load_message(alice.address, 1, [request]))
    assert "already issued" in load_offline(alice.address, 1, [request], sig1, db)[1]  # same serial
    assert alice.balance() == 9900


def test_offline_verification_catches_forgeries(db):
    alice, bob, carol = Wallet(db), Wallet(db), Wallet(db)
    alice.load(500)
    bundle, chosen = alice.pay(bob, 100)
    spend = bundle["spends"][0]
    _, issuer_pub = get_issuer_keys(db)
    ts, payee = bundle["timestamp"], bundle["payee"]

    inflated = dict(spend, token=dict(spend["token"], value=500))
    assert "not signed by RBI" in oc.verify_spend(inflated, payee, ts, issuer_pub)[1]

    assert "spend signature" in oc.verify_spend(spend, carol.address, ts, issuer_pub)[1]  # wrong payee

    fake_pub = oc.point_hex(oc.G * oc.random_scalar())
    stolen = dict(spend, token=dict(spend["token"], spend_pub=fake_pub))
    assert not oc.verify_spend(stolen, payee, ts, issuer_pub)[0]  # breaks RBI signature

    wrong_point = dict(spend, point=format(int(spend["point"], 16) + 1, "064x"))
    assert not oc.verify_spend(wrong_point, payee, ts, issuer_pub)[0]

    # Someone who only SAW the token (e.g. Bob) cannot re-spend it: no one-time key
    bob_attempt = oc.create_spend(chosen[0][0], {"k": bob.priv, "m": "01", "a": "01"}, carol.address, ts)
    assert "spend signature" in oc.verify_spend(bob_attempt, carol.address, ts, issuer_pub)[1]

    late = chosen[0][0]["expires_at"] + 1
    expired = oc.create_payment(chosen, bob.address, late)
    assert "expired" in oc.verify_spend(expired["spends"][0], bob.address, late, issuer_pub)[1]

    assert {r["status"] for r in settle_payments([dict(bundle, spends=[inflated])], db)} == {"rejected"}
    assert bob.balance() == 10_000


def test_double_spend_unmasks_and_compensates(db):
    alice, bob, carol = Wallet(db), Wallet(db), Wallet(db)
    alice.load(500)  # includes a single Rs 100 coin
    now = int(time.time())
    to_bob, coins = alice.pay(bob, 100, timestamp=now)
    to_carol, _ = alice.pay(carol, 100, timestamp=now + 5, reuse=coins)  # same token again

    # Offline, BOTH payees accept: neither can know.
    assert all(ok for ok, _ in _verify_bundle(to_bob, db))
    assert all(ok for ok, _ in _verify_bundle(to_carol, db))

    assert settle_payments([to_bob], db)[0]["status"] == "settled"
    alice_before = alice.balance()
    (result,) = settle_payments([to_carol], db)

    assert result["status"] == "double_spend"
    assert result["cheater"] == alice.address           # maths named the payer
    assert result["victim"] == carol.address
    assert bob.balance() == 10_100 and carol.balance() == 10_100  # both made whole
    assert alice.balance() == alice_before - 100
    assert get_account(alice.address, db)["frozen"]

    # The evidence stands on its own: anyone can recompute m from the two points.
    ev = result["evidence"]
    (p1, p2) = ev["spends"]
    m = oc.recover_line_secret(int(p1["challenge"], 16), int(p1["point"], 16),
                               int(p2["challenge"], 16), int(p2["point"], 16))
    assert format(m, "064x") == ev["recovered_m"] and oc.line_secret_matches(m, ev["line_I"])
    assert list_frauds(db)[0]["cheater"] == alice.address

    # Frozen: Alice can no longer pay online either.
    tx = create_transaction(alice.address, bob.address, 1, get_account(alice.address, db)["next_nonce"])
    ok, reason, _ = submit_transaction(tx, sign_transaction(tx, alice.priv), alice.pub,
                                       create_proof(alice.priv, transaction_digest(tx)), db)
    assert not ok and "frozen" in reason


def test_single_spend_reveals_nothing(db):
    """One honest spend: the ledger holds one point, and the escrow stays shut."""
    alice, bob = Wallet(db), Wallet(db)
    alice.load(100)
    bundle, _ = alice.pay(bob, 100)
    settle_payments([bundle], db)
    assert list_frauds(db) == []
    assert not get_account(alice.address, db)["frozen"]


def test_resync_is_idempotent(db):
    alice, bob, carol = Wallet(db), Wallet(db), Wallet(db)
    alice.load(500)  # includes a single Rs 100 coin
    to_bob, coins = alice.pay(bob, 100, timestamp=1_000_000_000)
    assert settle_payments([to_bob], db)[0]["status"] == "settled"
    assert settle_payments([to_bob], db)[0]["status"] == "duplicate"   # Bob syncs twice
    assert bob.balance() == 10_100

    to_carol, _ = alice.pay(carol, 100, timestamp=1_000_000_001, reuse=coins)
    assert settle_payments([to_carol], db)[0]["status"] == "double_spend"
    assert settle_payments([to_carol], db)[0]["status"] == "duplicate"  # Carol syncs twice
    assert carol.balance() == 10_100 and len(list_frauds(db)) == 1


def test_future_dated_payment_rejected(db):
    alice, bob = Wallet(db), Wallet(db)
    alice.load(100)
    bundle, _ = alice.pay(bob, 100, timestamp=int(time.time()) + 3600)
    assert settle_payments([bundle], db)[0]["reason"] == "payment is dated in the future"


def test_denominations_cover_every_payment():
    from itertools import combinations
    coins = oc.split_into_denominations(oc.LOAD_CAP)
    sums = {sum(c) for n in range(1, len(coins) + 1) for c in combinations(coins, n)}
    assert all(x in sums for x in range(10, oc.PAYMENT_CAP + 10, 10))
