"""
attack_simulations.py
-----------------------
This file implements STEP 8: THREAT TESTING.

This is the file you demo LIVE in your presentation -- it runs every
attack from your threat model in one go, against the actual modules
you built in Steps 3-7, and prints a clear PASS/FAIL report.

    python tests/attack_simulations.py     # presentation-style report
    pytest                                  # same tests, as a test suite

THREAT MODEL COVERAGE (matches your architecture diagram):
     1. Man-in-the-Middle (MITM) tampering       -> Step 4 (signatures)
     2. Forged signature                          -> Step 4 (signatures)
     3. Spoofed sender (attacker's own valid key) -> Step 6 (ownership check)
     4. Forged zero-knowledge proof               -> Step 5 (ZKP)
     5. Reused zero-knowledge proof               -> Step 5 (proof bound to tx)
     6. Replay of a captured payment              -> Step 6 (nonces)
     7. Double-spend / overspend                  -> Step 6 (balances)
     8. Invalid amounts (negative, zero, float)   -> Step 6 (validation)
     9. Wallet key loss / device compromise       -> Step 3 (Shamir)
    10. Ledger privacy vs. a brute-forcing insider -> Step 6 (salted commitments)
    11. Insider / unauthorised AML access          -> Step 7 (AES compliance)
    12. Signatures really use SHA-256              -> Step 4 (no SHA-1 fallback)
    13. One or two rogue officials                 -> Step 7 (3-of-5 regulator key)
    14. Structuring: splitting to dodge AML        -> Step 7 (rolling 24h total)

Each test deliberately tries to BREAK the system in one specific way.
A "PASSED" result means the attack was correctly detected and blocked.

Every test runs against its own throwaway database, so running the suite
never touches the API server's ledger.
"""

import sys
import os
import hashlib
import secrets
import tempfile

# Import every module built in Steps 3-7
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "zkp"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "ledger"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "compliance"))

from key_generation import generate_wallet, load_public_key
from shamir_secret_sharing import (
    split_secret, reconstruct_secret,
    private_key_hex_to_int, int_to_private_key_hex,
)
from transaction import (
    create_transaction, sign_transaction, verify_transaction, transaction_digest,
)
from schnorr_proof import create_proof, verify_proof
from mock_ledger import (
    init_ledger, register_account, get_account, submit_transaction, view_ledger,
)
from aml_module import (
    generate_regulator_key, requires_disclosure,
    create_disclosure_package, decrypt_disclosure_package,
    split_regulator_key, reconstruct_regulator_key, disclosure_reason,
)

_TMP = tempfile.TemporaryDirectory()


def _fresh_ledger():
    """A brand-new, empty ledger database for one test."""
    path = os.path.join(_TMP.name, f"ledger_{secrets.token_hex(4)}.db")
    init_ledger(path)
    return path


def _funded_pair(db, balance=1000):
    """Alice (with `balance`) and Bob (empty), registered on `db`."""
    alice = generate_wallet()
    bob = generate_wallet()
    register_account(alice[1], balance, db)
    register_account(bob[1], 0, db)
    return alice, bob


def _signed(tx, private_key):
    """What an honest wallet sends: (signature, proof bound to this tx)."""
    return sign_transaction(tx, private_key), create_proof(private_key, transaction_digest(tx))


def _pay(db, sender, receiver_addr, amount, nonce):
    priv, pub, addr = sender
    tx = create_transaction(addr, receiver_addr, amount, nonce)
    sig, proof = _signed(tx, priv)
    return submit_transaction(tx, sig, pub, proof, db)


# ----------------------------------------------------------------------
# THE ATTACKS
# ----------------------------------------------------------------------
def test_mitm_tampering():
    """1. Attacker intercepts a signed payment and changes the amount."""
    db = _fresh_ledger()
    (a_priv, a_pub, a_addr), (_, _, b_addr) = _funded_pair(db)

    tx = create_transaction(a_addr, b_addr, 500, 0)
    sig, proof = _signed(tx, a_priv)
    tampered = dict(tx, amount=999)

    accepted, reason, _ = submit_transaction(tampered, sig, a_pub, proof, db)
    assert not accepted and "signature" in reason


def test_forged_signature():
    """2. Attacker signs with their OWN key but submits Alice's public key."""
    db = _fresh_ledger()
    (_, a_pub, a_addr), (_, _, b_addr) = _funded_pair(db)
    attacker_priv, _, _ = generate_wallet()

    tx = create_transaction(a_addr, b_addr, 500, 0)
    sig, proof = _signed(tx, attacker_priv)

    accepted, reason, _ = submit_transaction(tx, sig, a_pub, proof, db)
    assert not accepted and "signature" in reason


def test_spoofed_sender():
    """
    3. Attacker signs AND proves correctly with their own key, submits their
    own public key, but the transaction says it's from Alice. This attack
    used to drain any wallet; now the ownership check stops it.
    """
    db = _fresh_ledger()
    (_, _, a_addr), (_, _, b_addr) = _funded_pair(db)
    attacker_priv, attacker_pub, _ = generate_wallet()

    tx = create_transaction(a_addr, b_addr, 1000, 0)
    sig, proof = _signed(tx, attacker_priv)

    accepted, reason, _ = submit_transaction(tx, sig, attacker_pub, proof, db)
    assert not accepted and "does not own" in reason
    assert get_account(a_addr, db)["balance"] == 1000  # Alice kept her money


def test_forged_zkp():
    """4. Genuine signature, but guessed numbers instead of a real proof."""
    db = _fresh_ledger()
    (a_priv, a_pub, a_addr), (_, _, b_addr) = _funded_pair(db)
    _, random_point, _ = generate_wallet()

    tx = create_transaction(a_addr, b_addr, 500, 0)
    sig = sign_transaction(tx, a_priv)
    fake_proof = {"R": random_point, "s": secrets.token_hex(32)}

    accepted, reason, _ = submit_transaction(tx, sig, a_pub, fake_proof, db)
    assert not accepted and "zero-knowledge" in reason


def test_reused_zkp():
    """5. A genuine proof from one payment is attached to a different payment."""
    db = _fresh_ledger()
    (a_priv, a_pub, a_addr), (_, _, b_addr) = _funded_pair(db)

    captured = create_transaction(a_addr, b_addr, 5, 0)
    captured_proof = create_proof(a_priv, transaction_digest(captured))

    new_tx = create_transaction(a_addr, b_addr, 900, 0)
    accepted, reason, _ = submit_transaction(
        new_tx, sign_transaction(new_tx, a_priv), a_pub, captured_proof, db)
    assert not accepted and "zero-knowledge" in reason


def test_replay():
    """6. The exact same valid payment is submitted twice."""
    db = _fresh_ledger()
    (a_priv, a_pub, a_addr), (_, _, b_addr) = _funded_pair(db)

    tx = create_transaction(a_addr, b_addr, 100, 0)
    sig, proof = _signed(tx, a_priv)

    first, _, _ = submit_transaction(tx, sig, a_pub, proof, db)
    second, reason, _ = submit_transaction(tx, sig, a_pub, proof, db)
    assert first and not second and "nonce already used" in reason
    assert get_account(a_addr, db)["balance"] == 900  # debited once only


def test_double_spend():
    """7. Alice has Rs 1,000 and signs two Rs 800 payments; only one can succeed."""
    db = _fresh_ledger()
    alice, (_, _, b_addr) = _funded_pair(db, balance=1000)

    first, _, _ = _pay(db, alice, b_addr, 800, 0)
    second, reason, _ = _pay(db, alice, b_addr, 800, 1)
    assert first and not second and "insufficient funds" in reason

    over, reason, _ = _pay(db, alice, b_addr, 10**9, 1)  # far beyond balance
    assert not over and "insufficient funds" in reason


def test_invalid_amounts():
    """8. Negative, zero, fractional and boolean amounts are all rejected."""
    db = _fresh_ledger()
    alice, (_, _, b_addr) = _funded_pair(db)
    for bad in (-5000, 0, 10.5, True):
        accepted, reason, _ = _pay(db, alice, b_addr, bad, 0)
        assert not accepted and "amount" in reason, bad
    assert get_account(b_addr, db)["balance"] == 0


def test_key_recovery():
    """9. Lose 2 of 5 key shares (e.g. lost phone) and still recover the wallet."""
    private_key_hex, _, _ = generate_wallet()
    shares = split_secret(private_key_hex_to_int(private_key_hex), threshold=3, total_shares=5)

    recovered = int_to_private_key_hex(reconstruct_secret([shares[1], shares[3], shares[4]]))
    assert recovered == private_key_hex

    too_few = int_to_private_key_hex(reconstruct_secret([shares[0], shares[2]]))
    assert too_few != private_key_hex


def test_ledger_privacy():
    """
    10. An insider with full ledger access, who even knows both addresses,
    the nonce and the exact timestamp, tries every amount from Rs 1 to
    Rs 50,000 to work out what was paid. Against a plain hash this finds the
    amount; against the salted commitment it finds nothing.
    """
    db = _fresh_ledger()
    alice, (_, _, b_addr) = _funded_pair(db, balance=100_000)
    a_priv, a_pub, a_addr = alice

    tx = create_transaction(a_addr, b_addr, 42_424, 0)
    sig, proof = _signed(tx, a_priv)
    accepted, _, receipt = submit_transaction(tx, sig, a_pub, proof, db)
    assert accepted

    (commitment, _, _), = view_ledger(db)
    plain_hash = transaction_digest(tx).hex()

    def brute_force(target):
        for guess in range(1, 50_001):
            if transaction_digest(dict(tx, amount=guess)).hex() == target:
                return guess
        return None

    assert brute_force(plain_hash) == 42_424   # what the OLD ledger leaked
    assert brute_force(commitment) is None      # what the ledger leaks now
    # ...but the sender's receipt salt does open the commitment:
    assert hashlib.sha256(bytes.fromhex(receipt["salt"]) + transaction_digest(tx)).hexdigest() == commitment


def test_unauthorised_disclosure_access():
    """11. Someone without the regulator key tries to read a large payment."""
    _, _, a_addr = generate_wallet()
    _, _, b_addr = generate_wallet()
    regulator_key = generate_regulator_key()

    large_tx = create_transaction(a_addr, b_addr, 500_000, 0)
    assert requires_disclosure(large_tx["amount"])
    package = create_disclosure_package(large_tx, regulator_key)

    try:
        decrypt_disclosure_package(package, generate_regulator_key())
        blocked = False
    except ValueError:
        blocked = True
    assert blocked
    assert decrypt_disclosure_package(package, regulator_key)["amount"] == 500_000


def test_signatures_use_sha256():
    """12. Signatures are over the SHA-256 digest (the library default is SHA-1)."""
    a_priv, a_pub, a_addr = generate_wallet()
    tx = create_transaction(a_addr, "receiver", 1, 0)
    sig = bytes.fromhex(sign_transaction(tx, a_priv))
    canonical = f"e-rupee/tx/v1|{a_addr}|receiver|1|0|{tx['timestamp']}"
    sha256_digest = hashlib.sha256(canonical.encode()).digest()

    assert load_public_key(a_pub).verify_digest(sig, sha256_digest)
    assert verify_transaction(tx, sig.hex(), a_pub)
    assert sign_transaction(tx, a_priv) == sig.hex()  # RFC 6979: deterministic
    assert verify_proof(a_pub, create_proof(a_priv, sha256_digest), sha256_digest)


def test_regulator_quorum():
    """13. Two officials together (one short of the quorum) cannot open a package."""
    _, _, a_addr = generate_wallet()
    key = generate_regulator_key()
    package = create_disclosure_package(create_transaction(a_addr, "b", 300_000, 0), key)
    shares = split_regulator_key(key)  # 5 officials, any 3

    assert decrypt_disclosure_package(package, reconstruct_regulator_key(shares[1:4]))["amount"] == 300_000
    try:
        decrypt_disclosure_package(package, reconstruct_regulator_key(shares[:2]))
        opened = True
    except ValueError:
        opened = False
    assert not opened


def test_structuring_detected():
    """14. Splitting Rs 3,00,000 into 2 x Rs 1,50,000 doesn't dodge AML disclosure."""
    assert disclosure_reason(150_000, window_total=150_000) is None          # first: private
    assert disclosure_reason(150_000, window_total=300_000) == "structuring"  # second: sealed
    assert disclosure_reason(300_000, window_total=300_000) == "large"
    assert disclosure_reason(500, window_total=500) is None


# ----------------------------------------------------------------------
# RUN ALL TESTS AND PRINT A SUMMARY REPORT
# ----------------------------------------------------------------------
TESTS = [
    ("1. MITM tampering detection", test_mitm_tampering),
    ("2. Forged signature", test_forged_signature),
    ("3. Spoofed sender (attacker's own key)", test_spoofed_sender),
    ("4. Forged zero-knowledge proof", test_forged_zkp),
    ("5. Reused zero-knowledge proof", test_reused_zkp),
    ("6. Replay of a captured payment", test_replay),
    ("7. Double-spend / overspend", test_double_spend),
    ("8. Invalid amounts rejected", test_invalid_amounts),
    ("9. Wallet key-loss recovery (Shamir)", test_key_recovery),
    ("10. Ledger privacy vs. brute force", test_ledger_privacy),
    ("11. Unauthorised AML access blocked", test_unauthorised_disclosure_access),
    ("12. Signatures use SHA-256", test_signatures_use_sha256),
    ("13. Regulator key needs a 3-of-5 quorum", test_regulator_quorum),
    ("14. Structuring (split payments) detected", test_structuring_detected),
]

if __name__ == "__main__":
    print("=" * 65)
    print("STEP 8: FULL THREAT MODEL TEST SUITE")
    print("Running every attack scenario against Steps 3-7...")
    print("=" * 65)
    print()

    passed_count = 0
    for name, test in TESTS:
        try:
            test()
            passed = True
        except AssertionError:
            passed = False
        passed_count += passed
        marker = "[OK]  " if passed else "[FAIL]"
        print(f"{marker} {name:<45} {'PASSED' if passed else 'FAILED'}")

    print("\n" + "=" * 65)
    print(f"RESULT: {passed_count}/{len(TESTS)} threat tests passed")
    if passed_count == len(TESTS):
        print("All attacks were correctly detected and blocked.")
    else:
        print("WARNING: one or more attacks were NOT blocked -- review the code above.")
    print("=" * 65)
