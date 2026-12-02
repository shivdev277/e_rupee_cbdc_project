"""
schnorr_proof.py
-----------------
This file implements STEP 5: THE ZERO-KNOWLEDGE PROOF LAYER.

This is the piece that solves Problem 1 from our problem statement:
PRIVACY LEAKAGE.

CONCEPT USED: Zero-Knowledge Proof (Schnorr Identification Protocol,
made non-interactive using the Fiat-Shamir heuristic)

THE SIMPLE IDEA:
Normally, to prove you own a wallet, you might reveal your private key
directly -- but that's terrible, because now everyone who checked your
proof also knows your secret key forever.

A Zero-Knowledge Proof lets you prove "I know the secret" WITHOUT ever
revealing the secret itself. The verifier ends up 100% convinced you
know it, yet learns ZERO extra information about what it actually is.

HOW SCHNORR'S PROTOCOL WORKS (on the secp256k1 elliptic curve):
    Public setup: the curve's generator point G and its prime order n
                  (the same curve the wallet's ECDSA keys use).
    Prover has a secret x (the wallet's private key) and the public
                  point P = x*G (the wallet's public key).

    1. COMMIT:    Prover picks a random r, computes R = r*G, sends R.
    2. CHALLENGE: Verifier sends back a random challenge c.
    3. RESPONSE:  Prover computes s = (r + c*x) mod n and sends s.

    Verifier checks: s*G == R + c*P
    If this holds true, the prover MUST have known x -- but the
    verifier never learns x itself (s is masked by the random r).

MAKING IT NON-INTERACTIVE (Fiat-Shamir heuristic):
Instead of waiting for the verifier to send a random challenge (step 2),
the prover derives it by HASHING the public values (R, P) together with
the MESSAGE being authorised -- here, the transaction digest. The whole
proof can then be computed in one go and sent as a single package,
exactly what a real-time payment system needs.

WHY THE MESSAGE MUST BE IN THE CHALLENGE:
Without it, a proof says only "someone knows x", and the same proof can
be copied onto ANY transaction. Hashing the transaction into c binds the
proof to that one transaction: change the transaction and the challenge
changes, so the old (R, s) no longer verifies.

WHY ON THE WALLET KEY:
An earlier version used a separate, unregistered ZKP keypair supplied by
the submitter, so the ledger could not tell whose secret was being proven.
Proving knowledge of the WALLET's private key ties the proof to the owner
of the sender address. (A Schnorr proof bound to a message is exactly a
Schnorr signature -- the same primitive Bitcoin adopted in Taproot.)

In a full production system (e.g. zk-SNARKs/Bulletproofs), the same
zero-knowledge principle is extended to also hide the TRANSACTION AMOUNT
using range proofs. Schnorr demonstrates the identical core idea with
much simpler, transparent mathematics.
"""

import hashlib
import secrets

from ecdsa import SECP256k1, VerifyingKey

# ----------------------------------------------------------------------
# PUBLIC PARAMETERS: the secp256k1 curve, shared with the ECDSA wallet keys.
# Its group has PRIME order n, so every non-identity point generates the
# whole group and there are no small subgroups to attack.
# ----------------------------------------------------------------------
_G = SECP256k1.generator
_N = SECP256k1.order

# Domain separation: makes these challenges distinct from any other hash
# the system computes with the same key (e.g. the ECDSA signature).
_DOMAIN = b"e-rupee/schnorr-zkp/v1"


def _encode_point(point):
    """Compressed 33-byte encoding of a curve point, as hex."""
    return VerifyingKey.from_public_point(point, curve=SECP256k1).to_string("compressed").hex()


def _decode_point(point_hex):
    """Parses a hex point (compressed or raw x||y) and checks it is on the curve."""
    return VerifyingKey.from_string(bytes.fromhex(point_hex), curve=SECP256k1).pubkey.point


def _hash_challenge(R_hex, P_hex, message):
    """
    Fiat-Shamir: c = H(domain || R || P || message) mod n.
    Including the public key P prevents a proof for one key being
    reinterpreted for another; including the message binds the proof to
    one transaction.
    """
    data = _DOMAIN + bytes.fromhex(R_hex) + bytes.fromhex(P_hex) + message
    return int.from_bytes(hashlib.sha256(data).digest(), "big") % _N


def create_proof(private_key_hex, message):
    """
    Creates a non-interactive Schnorr zero-knowledge proof that the
    prover knows the private key behind their public key, bound to
    `message` (bytes -- the transaction digest).

    Returns:
        proof (dict): {"R": hex point, "s": hex scalar} -- send this to the
                      verifier. The private key never appears in it.
    """
    x = int(private_key_hex, 16)
    P_hex = _encode_point(_G * x)

    # Step 1 (Commit): fresh secret nonce r from a cryptographically secure
    # RNG. If r were ever predictable or reused, x could be solved for:
    # x = (s - r) / c.
    r = secrets.randbelow(_N - 1) + 1
    R_hex = _encode_point(_G * r)

    # Step 2 (Challenge): derived by hashing instead of interaction
    c = _hash_challenge(R_hex, P_hex, message)

    # Step 3 (Response): s = r + c*x (mod n)
    s = (r + c * x) % _N

    return {"R": R_hex, "s": format(s, "064x")}


def verify_proof(public_key_hex, proof, message):
    """
    Verifies a Schnorr proof WITHOUT ever seeing the secret.

    Checks: s*G == R + c*P, with c recomputed from (R, P, message).

    Returns:
        True  -> the prover knows the private key for public_key_hex AND
                 produced this proof for exactly this message
        False -> forged, malformed, or copied from a different transaction
    """
    try:
        P = _decode_point(public_key_hex)
        R = _decode_point(proof["R"])
        s = int(proof["s"], 16)
    except Exception:
        return False
    if not 0 < s < _N:
        return False

    P_hex = _encode_point(P)
    c = _hash_challenge(proof["R"], P_hex, message)

    lhs = (_G * s).to_affine()
    rhs = (R + P * c).to_affine()
    return lhs.x() == rhs.x() and lhs.y() == rhs.y()


# ----------------------------------------------------------------------
# DEMO / TEST -- runs only if you execute this file directly
# (python zkp/schnorr_proof.py)
# ----------------------------------------------------------------------
if __name__ == "__main__":
    import os
    import sys
    sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))
    from key_generation import generate_wallet

    print("=" * 60)
    print("STEP 5 DEMO: Zero-Knowledge Proof (Schnorr on secp256k1)")
    print("=" * 60)

    # 1. The wallet's own key pair is the prover's secret/public pair
    private_key, public_key, address = generate_wallet()
    print(f"\nProver's PUBLIC key (shared with ledger): {public_key[:32]}...")
    print("Prover's private key: never sent anywhere.")

    # 2. Prover creates a proof bound to a specific transaction
    tx_digest = hashlib.sha256(b"Alice pays Bob 500").digest()
    proof = create_proof(private_key, tx_digest)
    print(f"\nGenerated proof sent to verifier:")
    print(f"  R = {proof['R']}")
    print(f"  s = {proof['s']}")
    print("(Notice: the private key is NOT part of this proof at all.)")

    # 3. Verifier checks the proof using ONLY public information
    is_valid = verify_proof(public_key, proof, tx_digest)
    print(f"\n[CHECK 1] Verifying genuine proof...")
    print(f"Result: {'VALID -- prover knows the secret' if is_valid else 'INVALID'}")

    # 4. ATTACK: someone without the secret tries to fake a proof
    print(f"\n--- Simulating an attacker who does NOT know the secret ---")
    _, attacker_point, _ = generate_wallet()
    fake_proof = {"R": attacker_point, "s": format(secrets.randbelow(_N), "064x")}
    is_fake_valid = verify_proof(public_key, fake_proof, tx_digest)
    print(f"[CHECK 2] Verifying forged proof...")
    print(f"Result: {'VALID (BAD!)' if is_fake_valid else 'INVALID (forgery correctly rejected!)'}")

    # 5. ATTACK: reuse the genuine proof on a different transaction
    print(f"\n--- Simulating proof reuse on a different transaction ---")
    other_digest = hashlib.sha256(b"Alice pays Mallory 50000").digest()
    is_reuse_valid = verify_proof(public_key, proof, other_digest)
    print(f"[CHECK 3] Verifying the same proof against another transaction...")
    print(f"Result: {'VALID (BAD!)' if is_reuse_valid else 'INVALID (proof is bound to its transaction)'}")

    print("\n" + "=" * 60)
    print("SUMMARY")
    print("=" * 60)
    print(f"Genuine proof accepted:      {'PASSED' if is_valid else 'FAILED'}")
    print(f"Forged proof rejected:       {'PASSED' if not is_fake_valid else 'FAILED'}")
    print(f"Reused proof rejected:       {'PASSED' if not is_reuse_valid else 'FAILED'}")
