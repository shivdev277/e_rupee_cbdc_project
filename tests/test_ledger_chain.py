"""
The ledger's hash chain: honest operation always verifies; an insider who
edits or deletes a row breaks it; an insider who rewrites every later hash
passes the internal check but is caught by an external witness copy.
"""

import os
import secrets
import sys
import tempfile

import pytest

for d in ("wallet", "zkp", "ledger"):
    sys.path.append(os.path.join(os.path.dirname(__file__), "..", d))

from key_generation import generate_wallet  # noqa: E402
from mock_ledger import (  # noqa: E402
    init_ledger, register_account, submit_transaction, get_account,
    view_chain, verify_chain, tamper_ledger,
)
from schnorr_proof import create_proof  # noqa: E402
from transaction import create_transaction, sign_transaction, transaction_digest  # noqa: E402


@pytest.fixture()
def db():
    path = os.path.join(tempfile.mkdtemp(), f"chain_{secrets.token_hex(4)}.db")
    init_ledger(path)
    alice_priv, alice_pub, alice = generate_wallet()
    _, bob_pub, bob = generate_wallet()
    register_account(alice_pub, 10_000, path)
    register_account(bob_pub, 0, path)
    for amount in (10, 20, 30, 40, 50):
        tx = create_transaction(alice, bob, amount, get_account(alice, path)["next_nonce"])
        ok, reason, _ = submit_transaction(tx, sign_transaction(tx, alice_priv), alice_pub,
                                           create_proof(alice_priv, transaction_digest(tx)), path)
        assert ok, reason
    return path


def test_honest_chain_verifies(db):
    result = verify_chain(db)
    assert result["ok"] and result["length"] == 5
    rows = view_chain(db)
    assert rows[0]["prev_hash"] == "0" * 64
    assert all(rows[i]["prev_hash"] == rows[i - 1]["entry_hash"] for i in range(1, 5))
    assert result["head"] == rows[-1]["entry_hash"]


def test_edit_is_detected(db):
    seq = tamper_ledger("edit", db)
    result = verify_chain(db)
    assert not result["ok"] and result["broken_at"] == seq and "modified" in result["reason"]


def test_delete_is_detected(db):
    seq = tamper_ledger("delete", db)
    result = verify_chain(db)
    assert not result["ok"] and result["broken_at"] == seq + 1 and "does not link" in result["reason"]


def test_rewrite_passes_internally_but_witness_catches_it(db):
    witnessed = {r["seq"]: r["entry_hash"] for r in view_chain(db)}  # e.g. another bank's copy
    seq = tamper_ledger("rewrite", db)
    assert verify_chain(db)["ok"]  # the chain alone is fooled...
    now = {r["seq"]: r["entry_hash"] for r in view_chain(db)}
    mismatched = sorted(s for s in witnessed if witnessed[s] != now[s])
    assert mismatched and mismatched[0] == seq  # ...the external witness is not


def test_tamper_needs_two_rows():
    path = os.path.join(tempfile.mkdtemp(), "empty.db")
    init_ledger(path)
    with pytest.raises(ValueError):
        tamper_ledger("edit", path)
