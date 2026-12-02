"""
offline_settlement.py
----------------------
STEP 11 (ledger side): loading offline tokens and settling them on sync.

    load_offline()     online: balance -> RBI-signed offline tokens
    settle_payments()  online: tokens a payee received offline -> balance,
                       with double-spend detection and unmasking

The cryptography lives in offline/offline_cash.py; this file is the
bookkeeping around it. Every state change runs inside one database
transaction, and every load/settlement/fraud also lands on the RBI ledger
as a salted commitment (no amounts or addresses), like online payments.

WHAT HAPPENS ON A DOUBLE-SPEND:
The first sync of a serial wins and is credited normally. A later,
DIFFERENT spend of the same serial gives the ledger a second point on the
token's secret line, which recovers m, which opens the escrow, which names
the payer. The ledger then:
    1. freezes the cheater's account (no online or offline spending),
    2. compensates the second payee from the cheater's online balance,
    3. records the evidence (two signed spends + recovered secret), which
       anyone can re-check: it does not rely on trusting the ledger.
"""

import json
import os
import sqlite3
import sys
import time

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "offline"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))

import offline_cash as oc  # noqa: E402
from mock_ledger import DB_PATH, _connect, record_commitment  # noqa: E402
from key_generation import generate_wallet  # noqa: E402

# Payments stamped further in the future than this are rejected.
CLOCK_SKEW_SECONDS = 300


def get_issuer_keys(db_path=DB_PATH):
    """
    The RBI issuer key pair, created on first use and kept in the database
    so tokens stay valid across server restarts. (A real issuer key lives
    in an HSM, never in a database.) Returns (private_hex, public_hex).
    """
    conn = _connect(db_path)
    try:
        candidate_priv = generate_wallet()[0]
        conn.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('issuer_private_key', ?)",
                     (candidate_priv,))
        (priv,) = conn.execute("SELECT value FROM meta WHERE key = 'issuer_private_key'").fetchone()
    finally:
        conn.close()
    return priv, oc.point_hex(oc.G * int(priv, 16))


def _valid_request(r):
    try:
        if r["value"] not in oc.DENOMINATIONS or isinstance(r["value"], bool):
            return False
        if len(r["serial"]) != 32 or int(r["serial"], 16) < 0:
            return False
        for key in ("spend_pub", "line_I", "line_A"):
            if oc.point_hex(oc.parse_point(r[key])) != r[key]:
                return False  # must be canonical compressed hex
    except (KeyError, TypeError, ValueError):
        return False
    return True


def load_offline(address, nonce, requests, signature_hex, db_path=DB_PATH, now=None):
    """
    Turns part of an online balance into offline tokens.

    The wallet generated each token's one-time spend key and secret line
    itself; it sends only the PUBLIC parts, signed with its main wallet key.
    Returns (accepted, reason, tokens).
    """
    now = int(time.time()) if now is None else now
    if not isinstance(requests, list) or not requests or not all(_valid_request(r) for r in requests):
        return False, "REJECTED: malformed token request", []
    if len({r["serial"] for r in requests}) != len(requests):
        return False, "REJECTED: duplicate serial in request", []
    total = sum(r["value"] for r in requests)
    if total > oc.LOAD_CAP:
        return False, f"REJECTED: offline load is capped at Rs {oc.LOAD_CAP}", []
    if isinstance(nonce, bool) or not isinstance(nonce, int):
        return False, "REJECTED: malformed nonce", []

    issuer_priv, _ = get_issuer_keys(db_path)
    conn = _connect(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT public_key, balance, next_nonce, frozen FROM accounts WHERE address = ?",
            (address,),
        ).fetchone()
        if row is None:
            conn.execute("ROLLBACK")
            return False, "REJECTED: unknown account", []
        public_key, balance, next_nonce, frozen = row
        if not oc.verify_digest(public_key, oc.load_message(address, nonce, requests), signature_hex):
            conn.execute("ROLLBACK")
            return False, "REJECTED: load not signed by the wallet owner", []
        if frozen:
            conn.execute("ROLLBACK")
            return False, "REJECTED: account frozen after a proven offline double-spend", []
        if nonce != next_nonce:
            conn.execute("ROLLBACK")
            return False, f"REJECTED: wrong nonce (expected {next_nonce})", []
        if balance < total:
            conn.execute("ROLLBACK")
            return False, "REJECTED: insufficient funds", []

        expires_at = now + oc.TOKEN_VALIDITY_SECONDS
        tokens = []
        for r in requests:
            token = oc.issue_token(issuer_priv, r, expires_at)
            escrow = oc.seal_escrow(r["line_I"], r["serial"], address)
            conn.execute(
                "INSERT INTO offline_tokens (serial, value, expires_at, line_I, escrow) VALUES (?, ?, ?, ?, ?)",
                (r["serial"], r["value"], expires_at, r["line_I"], json.dumps(escrow)),
            )
            tokens.append(token)
        conn.execute(
            "UPDATE accounts SET balance = balance - ?, next_nonce = next_nonce + 1 WHERE address = ?",
            (total, address),
        )
        record_commitment(conn, oc.load_message(address, nonce, requests), "OFFLINE-LOAD")
        conn.execute("COMMIT")
    except sqlite3.IntegrityError:
        conn.execute("ROLLBACK")
        return False, "REJECTED: serial already issued", []
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()

    return True, f"ACCEPTED: Rs {total} loaded as {len(tokens)} offline tokens", tokens


def _settle_one(conn, spend, payee, timestamp):
    token = spend["token"]
    serial, value = token["serial"], token["value"]
    c = oc.challenge(serial, payee, timestamp)
    f = int(spend["point"], 16)

    if conn.execute("SELECT 1 FROM accounts WHERE address = ?", (payee,)).fetchone() is None:
        return {"status": "rejected", "serial": serial, "reason": "unknown payee account"}
    token_row = conn.execute(
        "SELECT line_I, escrow FROM offline_tokens WHERE serial = ?", (serial,)
    ).fetchone()
    if token_row is None:
        return {"status": "rejected", "serial": serial, "reason": "token was never issued"}
    line_I, escrow = token_row[0], json.loads(token_row[1])

    first = conn.execute(
        "SELECT payee, timestamp, challenge, point FROM offline_spends WHERE serial = ?", (serial,)
    ).fetchone()

    if first is None:
        conn.execute(
            "INSERT INTO offline_spends (serial, payee, timestamp, challenge, point, settled_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (serial, payee, timestamp, format(c, "x"), spend["point"], time.time()),
        )
        conn.execute("UPDATE accounts SET balance = balance + ? WHERE address = ?", (value, payee))
        commitment, salt = record_commitment(
            conn, oc.spend_message(serial, payee, timestamp, spend["point"]), "OFFLINE")
        return {"status": "settled", "serial": serial, "value": value, "payee": payee,
                "commitment": commitment, "salt": salt}

    first_payee, first_ts, first_c, first_point = first
    already_flagged = conn.execute(
        "SELECT 1 FROM offline_frauds WHERE serial = ? AND challenge = ?", (serial, format(c, "x"))
    ).fetchone()
    if int(first_c, 16) == c or already_flagged:
        # The same payment uploaded again (e.g. by both phones): harmless.
        return {"status": "duplicate", "serial": serial, "value": value}

    # Two different spends of one token: two points on its secret line.
    m = oc.recover_line_secret(int(first_c, 16), int(first_point, 16), c, f)
    if not oc.line_secret_matches(m, line_I):  # cannot happen if both spends verified
        return {"status": "rejected", "serial": serial, "reason": "inconsistent double-spend evidence"}
    cheater = oc.open_escrow(escrow, serial, m)

    (cheater_balance,) = conn.execute(
        "SELECT balance FROM accounts WHERE address = ?", (cheater,)).fetchone()
    compensated = min(cheater_balance, value)
    conn.execute("UPDATE accounts SET balance = balance - ?, frozen = 1 WHERE address = ?",
                 (compensated, cheater))
    conn.execute("UPDATE accounts SET balance = balance + ? WHERE address = ?", (compensated, payee))

    evidence = {
        "serial": serial,
        "line_I": line_I,
        "spends": [
            {"payee": first_payee, "timestamp": first_ts, "challenge": first_c, "point": first_point},
            {"payee": payee, "timestamp": timestamp, "challenge": format(c, "x"), "point": spend["point"]},
        ],
        "recovered_m": format(m, "064x"),
    }
    conn.execute(
        "INSERT INTO offline_frauds "
        "(serial, challenge, cheater, victim, value, compensated, evidence, detected_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (serial, format(c, "x"), cheater, payee, value, compensated, json.dumps(evidence), time.time()),
    )
    record_commitment(conn, oc.spend_message(serial, payee, timestamp, spend["point"]), "DOUBLE-SPEND")
    return {"status": "double_spend", "serial": serial, "value": value, "cheater": cheater,
            "victim": payee, "first_payee": first_payee, "compensated": compensated,
            "evidence": evidence}


def settle_payments(payments, db_path=DB_PATH, now=None):
    """
    Settles payment bundles a payee received offline. Anyone may upload a
    bundle (the money can only go to the payee it names). Returns one
    result per token: settled | duplicate | rejected | double_spend.
    """
    now = int(time.time()) if now is None else now
    _, issuer_pub = get_issuer_keys(db_path)
    results = []
    for bundle in payments if isinstance(payments, list) else []:
        try:
            payee, timestamp, spends = bundle["payee"], bundle["timestamp"], bundle["spends"]
            if not isinstance(spends, list) or isinstance(timestamp, bool) or not isinstance(timestamp, int):
                raise TypeError
        except (KeyError, TypeError):
            results.append({"status": "rejected", "reason": "malformed payment"})
            continue
        for spend in spends:
            ok, reason = oc.verify_spend(spend, payee, timestamp, issuer_pub)
            serial = spend.get("token", {}).get("serial") if isinstance(spend, dict) else None
            if not ok:
                results.append({"status": "rejected", "serial": serial, "reason": reason})
                continue
            if timestamp > now + CLOCK_SKEW_SECONDS:
                results.append({"status": "rejected", "serial": serial,
                                "reason": "payment is dated in the future"})
                continue
            conn = _connect(db_path)
            try:
                conn.execute("BEGIN IMMEDIATE")
                result = _settle_one(conn, spend, payee, timestamp)
                conn.execute("COMMIT" if result["status"] != "rejected" else "ROLLBACK")
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            finally:
                conn.close()
            results.append(result)
    return results


def list_frauds(db_path=DB_PATH):
    conn = _connect(db_path)
    try:
        rows = conn.execute(
            "SELECT serial, cheater, victim, value, compensated, evidence, detected_at "
            "FROM offline_frauds ORDER BY detected_at DESC"
        ).fetchall()
    finally:
        conn.close()
    keys = ("serial", "cheater", "victim", "value", "compensated", "evidence", "detected_at")
    return [dict(zip(keys, r, strict=False), evidence=json.loads(r[5])) for r in rows]
