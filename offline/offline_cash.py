"""
offline_cash.py
----------------
This file implements STEP 11: OFFLINE PAYMENTS (the protocol and its maths).

THE PROBLEM:
Large parts of India have patchy connectivity. A digital rupee that only
works online fails exactly the people cash serves best. We want Alice
(no signal) to pay Bob (no signal), and Bob's phone to be CERTAIN the money
is real -- with no server to ask.

THE FLOW:
    1. LOAD (online)   Alice turns part of her balance into offline TOKENS.
                       Each token is signed by the RBI issuer key.
    2. PAY (offline)   Alice hands Bob tokens (QR code / NFC), each with a
                       spend signature naming Bob as the payee.
    3. VERIFY (offline) Bob's phone checks everything locally: the RBI
                       signature, expiry, the spend signature, and a
                       "line point" (below). No network call at all.
    4. SYNC (online)   Whenever Bob reconnects, the ledger settles the
                       tokens into his account.

THE HARD PART -- DOUBLE SPENDING:
Offline, nothing stops Alice from showing the SAME token to Bob and then to
Carol: neither can ask anyone whether it was already spent. No offline
system can PREVENT this without trusted hardware; real systems DETER it
with limits, secure elements, and detection. We add a mathematical twist:

    SPEND ONCE  -> you stay anonymous.
    SPEND TWICE -> the maths itself reveals who you are.

HOW (the "line trick" -- Shamir's Secret Sharing with threshold 2):
For every token, Alice's wallet secretly picks a random line

        f(x) = m + a*x   (mod n)

and the token carries the public commitments I = m*G and A = a*G.
Every payment must reveal ONE point on that line, f(c), where the
challenge c = H(token serial, payee, time) is different for every payee.

    - One point on a line says nothing about where the line crosses x=0,
      so a single honest payment reveals nothing about m.
    - The payee checks the point is genuine WITHOUT learning m or a:
          f(c)*G  ==  I + c*A
    - Two points DO fix the line. If the same token is spent twice, the
      ledger holds two points and Lagrange interpolation (exactly the
      reconstruct_secret() from Step 3, with threshold 2) recovers m.

At load time the issuer seals the payer's identity in an ESCROW that can
only be opened with m (ElGamal-style: key = H(r*I), and r is discarded).
So the escrow is useless for honest spenders and opens automatically for
a double spender. Nobody -- not even the ledger operator -- can unmask a
payer who spent each token once.

PRIVACY TOWARDS THE PAYEE:
Each token has its own ONE-TIME spend key, not the wallet key, so Bob
never learns Alice's address, and the ledger cannot link Alice's tokens
to each other when they are deposited.

HONEST LIMITS (say these in the viva):
    - The issuer sees which wallet loads which serials, and is trusted not
      to log that link (like the regulator key in Step 7 is trusted).
      Production e-cash uses BLIND signatures (Chaum; Brands) so even the
      issuer never sees serials.
    - Tokens are single-hop: Bob must sync before re-spending the value.
    - Caps (per load, per payment) and expiry bound how much a cheater can
      take before detection.
"""

import hashlib
import os
import secrets
import sys

from Crypto.Cipher import AES
from ecdsa import SECP256k1, SigningKey, VerifyingKey
from ecdsa.util import sigdecode_string, sigencode_string

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))
from shamir_secret_sharing import reconstruct_secret  # noqa: E402  (Step 3)

G = SECP256k1.generator
N = SECP256k1.order

# ----------------------------------------------------------------------
# POLICY (demo values; a real scheme would take these from RBI policy)
# ----------------------------------------------------------------------
DENOMINATIONS = (500, 200, 100, 50, 20, 10)
LOAD_CAP = 2000                # max rupees per load (= max offline purse)
PAYMENT_CAP = 500              # max rupees per offline payment
TOKEN_VALIDITY_SECONDS = 7 * 24 * 3600   # must be spent within 7 days

_D_TOKEN = "e-rupee/offline/token/v1"
_D_CHALLENGE = "e-rupee/offline/challenge/v1"
_D_SPEND = "e-rupee/offline/spend/v1"
_D_LOAD = "e-rupee/offline/load/v1"
_D_ESCROW = b"e-rupee/offline/escrow/v1"


# ----------------------------------------------------------------------
# Encoding helpers. Every message is a pipe-joined string of lowercase hex
# and decimal integers, so Python and the browser (JavaScript) produce
# byte-identical hashes without needing a shared JSON canonicaliser.
# ----------------------------------------------------------------------
def _sha256(text):
    return hashlib.sha256(text.encode()).digest()


def _scalar_hex(k):
    return format(k, "064x")


def point_hex(point):
    """Compressed 33-byte point encoding, as lowercase hex."""
    return VerifyingKey.from_public_point(point, curve=SECP256k1).to_string("compressed").hex()


def parse_point(hex_str):
    """Accepts compressed, or raw x||y, hex. Raises ValueError if not on the curve."""
    return VerifyingKey.from_string(bytes.fromhex(hex_str), curve=SECP256k1).pubkey.point


def _same_point(p, q):
    p, q = p.to_affine(), q.to_affine()
    return p.x() == q.x() and p.y() == q.y()


def random_scalar():
    return secrets.randbelow(N - 1) + 1


# ----------------------------------------------------------------------
# ECDSA over a SHA-256 digest, compact r||s, LOW-S.
# Low-S matters for interoperability: the browser library (noble-curves)
# rejects high-S signatures, as Bitcoin does, to rule out malleability.
# ----------------------------------------------------------------------
def sign_digest(private_key_hex, digest):
    sk = SigningKey.from_string(bytes.fromhex(private_key_hex), curve=SECP256k1)
    sig = sk.sign_digest_deterministic(digest, hashfunc=hashlib.sha256, sigencode=sigencode_string)
    r, s = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")
    if s > N // 2:
        s = N - s
    return (r.to_bytes(32, "big") + s.to_bytes(32, "big")).hex()


def verify_digest(public_key_hex, digest, signature_hex):
    try:
        sig = bytes.fromhex(signature_hex)
        if len(sig) != 64 or int.from_bytes(sig[32:], "big") > N // 2:
            return False
        vk = VerifyingKey.from_string(bytes.fromhex(public_key_hex), curve=SECP256k1)
        return vk.verify_digest(sig, digest, sigdecode=sigdecode_string)
    except Exception:
        return False


# ----------------------------------------------------------------------
# Protocol messages
# ----------------------------------------------------------------------
def token_message(t):
    return _sha256(f"{_D_TOKEN}|{t['serial']}|{t['value']}|{t['expires_at']}|"
                   f"{t['spend_pub']}|{t['line_I']}|{t['line_A']}")


def challenge(serial, payee, timestamp):
    """c = H(serial, payee, time) mod n -- different for every payee/time."""
    return int.from_bytes(_sha256(f"{_D_CHALLENGE}|{serial}|{payee}|{timestamp}"), "big") % N


def spend_message(serial, payee, timestamp, point):
    return _sha256(f"{_D_SPEND}|{serial}|{payee}|{timestamp}|{point}")


def load_message(address, nonce, requests):
    """What the wallet signs (with its MAIN key) to authorise a load."""
    parts = ",".join(
        f"{r['serial']}:{r['value']}:{r['spend_pub']}:{r['line_I']}:{r['line_A']}" for r in requests
    )
    return _sha256(f"{_D_LOAD}|{address}|{nonce}|{parts}")


def split_into_denominations(amount):
    """
    Splits a load into a change-friendly mix of coins, e.g. 1000 ->
    500+200+100+100+50+20+10+10+10, so most amounts can be paid exactly
    (offline there is nobody to give change).
    """
    if amount <= 0 or amount % DENOMINATIONS[-1]:
        raise ValueError(f"amount must be a positive multiple of {DENOMINATIONS[-1]}")
    coins, remaining = [], amount
    while remaining:
        limit = remaining if remaining < 2 * DENOMINATIONS[-2] else remaining // 2
        coin = next(d for d in DENOMINATIONS if d <= limit)
        coins.append(coin)
        remaining -= coin
    return coins


# ----------------------------------------------------------------------
# WALLET SIDE (the browser does the same in src/offline/cash.js; this
# Python copy drives the tests and the demo below)
# ----------------------------------------------------------------------
def new_token_request(value):
    """Fresh one-time spend key k and line (m, a) for one token."""
    k, m, a = random_scalar(), random_scalar(), random_scalar()
    request = {
        "serial": secrets.token_hex(16),
        "value": value,
        "spend_pub": point_hex(G * k),
        "line_I": point_hex(G * m),
        "line_A": point_hex(G * a),
    }
    return request, {"k": _scalar_hex(k), "m": _scalar_hex(m), "a": _scalar_hex(a)}


def create_spend(token, token_secrets, payee, timestamp):
    """Reveal one line point f(c) and sign the spend with the one-time key."""
    m, a = int(token_secrets["m"], 16), int(token_secrets["a"], 16)
    c = challenge(token["serial"], payee, timestamp)
    point = _scalar_hex((m + a * c) % N)
    return {
        "token": token,
        "point": point,
        "spend_sig": sign_digest(token_secrets["k"],
                                 spend_message(token["serial"], payee, timestamp, point)),
    }


def create_payment(tokens_with_secrets, payee, timestamp):
    """A payment bundle: [(token, secrets), ...] -> {payee, timestamp, spends}."""
    return {
        "payee": payee,
        "timestamp": timestamp,
        "spends": [create_spend(t, s, payee, timestamp) for t, s in tokens_with_secrets],
    }


# ----------------------------------------------------------------------
# ISSUER SIDE
# ----------------------------------------------------------------------
def issue_token(issuer_private_key_hex, request, expires_at):
    token = {**request, "expires_at": expires_at}
    token["issuer_sig"] = sign_digest(issuer_private_key_hex, token_message(token))
    return token


def seal_escrow(line_I_hex, serial, payer_address):
    """
    ElGamal-style escrow of the payer's address, openable only with m:
    pick r, publish R = r*G, key = H(r*I) = H(r*m*G). The issuer discards r,
    so afterwards only someone who knows m can compute m*R = r*m*G.
    """
    r = random_scalar()
    key = hashlib.sha256(_D_ESCROW + bytes.fromhex(point_hex(parse_point(line_I_hex) * r))).digest()
    cipher = AES.new(key, AES.MODE_GCM)
    cipher.update(bytes.fromhex(serial))  # bind the escrow to this token
    ciphertext, tag = cipher.encrypt_and_digest(payer_address.encode())
    return {"R": point_hex(G * r), "nonce": cipher.nonce.hex(),
            "ciphertext": ciphertext.hex(), "tag": tag.hex()}


def open_escrow(escrow, serial, m):
    key = hashlib.sha256(_D_ESCROW + bytes.fromhex(point_hex(parse_point(escrow["R"]) * m))).digest()
    cipher = AES.new(key, AES.MODE_GCM, nonce=bytes.fromhex(escrow["nonce"]))
    cipher.update(bytes.fromhex(serial))
    return cipher.decrypt_and_verify(bytes.fromhex(escrow["ciphertext"]),
                                     bytes.fromhex(escrow["tag"])).decode()


# ----------------------------------------------------------------------
# VERIFIER SIDE (the payee's phone offline, and the ledger at sync)
# ----------------------------------------------------------------------
def verify_spend(spend, payee, timestamp, issuer_public_key_hex):
    """
    Returns (ok, reason). Every check uses only public data the phone
    already has -- no network.
    """
    try:
        token = spend["token"]
        serial, value, expires_at = token["serial"], token["value"], token["expires_at"]
        if not (isinstance(value, int) and value in DENOMINATIONS):
            return False, "unknown denomination"
        if not verify_digest(issuer_public_key_hex, token_message(token), token["issuer_sig"]):
            return False, "token not signed by RBI (forged or altered)"
        if not isinstance(timestamp, int) or timestamp > expires_at:
            return False, "token expired before it was spent"
        if not verify_digest(token["spend_pub"],
                             spend_message(serial, payee, timestamp, spend["point"]),
                             spend["spend_sig"]):
            return False, "spend signature invalid (not the token holder, or altered)"
        f = int(spend["point"], 16)
        if not 0 < f < N:
            return False, "malformed line point"
        c = challenge(serial, payee, timestamp)
        lhs = G * f
        rhs = parse_point(token["line_I"]) + parse_point(token["line_A"]) * c
        if not _same_point(lhs, rhs):
            return False, "line point does not match the token's commitments"
    except (KeyError, TypeError, ValueError):
        return False, "malformed payment"
    return True, "valid"


def recover_line_secret(c1, f1, c2, f2):
    """
    Two points on the line f(x) = m + a*x fix it; f(0) = m.
    This is literally Step 3's Lagrange interpolation, over the curve order.
    """
    return reconstruct_secret([(c1, f1), (c2, f2)], prime=N)


def line_secret_matches(m, line_I_hex):
    return _same_point(G * m, parse_point(line_I_hex))


# ----------------------------------------------------------------------
# DEMO -- python offline/offline_cash.py
# ----------------------------------------------------------------------
if __name__ == "__main__":
    import time
    from key_generation import generate_wallet

    print("=" * 60)
    print("STEP 11 DEMO: Offline payments and double-spend unmasking")
    print("=" * 60)

    issuer_priv, issuer_pub, _ = generate_wallet()
    _, _, alice = generate_wallet()
    _, _, bob = generate_wallet()
    _, _, carol = generate_wallet()

    request, token_secrets = new_token_request(100)
    token = issue_token(issuer_priv, request, int(time.time()) + TOKEN_VALIDITY_SECONDS)
    escrow = seal_escrow(token["line_I"], token["serial"], alice)
    print(f"\nAlice loads a Rs 100 token (serial {token['serial'][:12]}...).")
    print("The issuer seals Alice's identity in an escrow only m can open.")

    now = int(time.time())
    pay_bob = create_payment([(token, token_secrets)], bob, now)
    ok, _ = verify_spend(pay_bob["spends"][0], bob, now, issuer_pub)
    print(f"\n[OFFLINE] Alice pays Bob. Bob's phone verifies locally: {'VALID' if ok else 'INVALID'}")

    pay_carol = create_payment([(token, token_secrets)], carol, now + 1)
    ok2, _ = verify_spend(pay_carol["spends"][0], carol, now + 1, issuer_pub)
    print(f"[OFFLINE] Alice pays Carol with the SAME token. Carol's phone: {'VALID' if ok2 else 'INVALID'}")
    print("          (Neither phone can know -- this is why offline needs detection.)")

    c1, f1 = challenge(token["serial"], bob, now), int(pay_bob["spends"][0]["point"], 16)
    c2, f2 = challenge(token["serial"], carol, now + 1), int(pay_carol["spends"][0]["point"], 16)
    m = recover_line_secret(c1, f1, c2, f2)
    print(f"\n[SYNC] Ledger sees the serial twice -> two points -> line recovered.")
    print(f"       m matches the token's commitment: {line_secret_matches(m, token['line_I'])}")
    print(f"       Escrow opens to: {open_escrow(escrow, token['serial'], m)}")
    print(f"       Alice's address: {alice}")
