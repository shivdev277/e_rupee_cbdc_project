"""
mock_ledger.py
---------------
This file implements STEP 6: THE LEDGER + VERIFIER.

This is where everything we've built so far comes together into one
real transaction flow, matching our architecture diagram:

    User wallet --> signs tx + builds ZK proof
                --> HSM/key layer (Shamir, already built in Step 3)
                --> ZKP Verifier checks the proof
                --> RBI Ledger records ONLY a salted commitment (not raw data)

TWO-TIER MODEL (like the real e-Rupee):
RBI issues the currency; banks/intermediaries hold customer accounts.
We model both tiers in one SQLite file, as two deliberately separate tables:

    accounts  -> the INTERMEDIARY tier: address, public key, balance, nonce.
                 Needed so you cannot spend money you do not have.
    ledger    -> the RBI tier: ONLY a commitment, a status and a timestamp.
                 No sender, receiver or amount -- this is the privacy layer.

WHY THE LEDGER STORES A *SALTED* COMMITMENT, NOT A PLAIN HASH:
A plain SHA-256 of (sender, receiver, amount, nonce, time) LOOKS opaque,
but its inputs are guessable: an insider who knows two addresses can try
every plausible amount until a hash matches. So the ledger stores

    commitment = SHA-256( random 32-byte salt || transaction digest )

and hands the salt back to the sender as a receipt (the ledger keeps no
copy). Without the salt there is nothing to brute-force; with it, the
sender can later prove exactly which transaction a ledger row refers to.

WHAT A TRANSACTION MUST PASS (in order):
    1. Well-formed: positive whole-rupee amount, sender != receiver
    2. Ownership:   sender address == SHA-256(public key)[:20]
    3. Signature:   ECDSA over the transaction digest      (Step 4)
    4. ZK proof:    Schnorr proof of the wallet key, bound to this tx (Step 5)
    5. Replay:      nonce == the sender's next unused nonce
    6. Funds:       sender balance >= amount  (stops double-spending:
                    the same rupees cannot leave the account twice)
Steps 5-6 and the balance update run inside ONE database transaction, so
two concurrent payments cannot both pass the funds check.
"""

import sys
import os
import hashlib
import secrets
import sqlite3
import time

# Allow importing our previously-built modules from sibling folders
# (wallet/ and zkp/), since this file lives inside ledger/.
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "wallet"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "zkp"))

from key_generation import address_from_public_key                 # from wallet/
from transaction import transaction_digest, verify_transaction     # from wallet/
from schnorr_proof import verify_proof                             # from zkp/


# Overridable so tests can point the API at a throwaway database.
DB_PATH = os.environ.get(
    "ERUPEE_DB_PATH", os.path.join(os.path.dirname(__file__), "rbi_ledger.db")
)

# Bump when the table layout changes; older databases are rebuilt.
_SCHEMA_VERSION = 5


def _connect(db_path):
    # isolation_level=None -> we issue BEGIN/COMMIT ourselves, so the
    # check-then-update in submit_transaction is truly atomic.
    return sqlite3.connect(db_path, isolation_level=None, timeout=10)


def init_ledger(db_path=DB_PATH):
    """
    Creates the ledger database (and tables) if they don't already exist.
    Notice the `ledger` table has NO column for sender, receiver or amount.
    """
    conn = _connect(db_path)
    try:
        (version,) = conn.execute("PRAGMA user_version").fetchone()
        if version != _SCHEMA_VERSION:
            # Demo data only: an old-format ledger is simply rebuilt.
            for table in ("ledger", "accounts", "meta", "offline_tokens",
                          "offline_spends", "offline_frauds", "payment_log"):
                conn.execute(f"DROP TABLE IF EXISTS {table}")
            conn.execute(f"PRAGMA user_version = {_SCHEMA_VERSION}")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS accounts (
                address     TEXT PRIMARY KEY,
                public_key  TEXT NOT NULL,
                balance     INTEGER NOT NULL CHECK (balance >= 0),
                next_nonce  INTEGER NOT NULL DEFAULT 0,
                frozen      INTEGER NOT NULL DEFAULT 0   -- set on proven double-spend
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS ledger (
                seq         INTEGER PRIMARY KEY AUTOINCREMENT,
                commitment  TEXT NOT NULL UNIQUE,
                status      TEXT NOT NULL,
                recorded_at REAL NOT NULL,
                prev_hash   TEXT NOT NULL,   -- entry_hash of the row before
                entry_hash  TEXT NOT NULL    -- H(prev_hash, seq, commitment, status, time)
            )
        """)
        # Bank-tier record of each customer's payments, used only for the
        # rolling AML total (structuring detection). Not part of the RBI ledger.
        conn.execute("""
            CREATE TABLE IF NOT EXISTS payment_log (
                sender      TEXT NOT NULL,
                amount      INTEGER NOT NULL,
                recorded_at REAL NOT NULL
            )
        """)
        # --- Offline payments (Step 11, see ledger/offline_settlement.py) ---
        conn.execute("""
            CREATE TABLE IF NOT EXISTS meta (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)
        # Issued tokens: NO owner column. The payer's identity exists only
        # inside the escrow, which opens only on a double-spend.
        conn.execute("""
            CREATE TABLE IF NOT EXISTS offline_tokens (
                serial      TEXT PRIMARY KEY,
                value       INTEGER NOT NULL,
                expires_at  INTEGER NOT NULL,
                line_I      TEXT NOT NULL,
                escrow      TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS offline_spends (
                serial      TEXT PRIMARY KEY,
                payee       TEXT NOT NULL,
                timestamp   INTEGER NOT NULL,
                challenge   TEXT NOT NULL,
                point       TEXT NOT NULL,
                settled_at  REAL NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS offline_frauds (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                serial       TEXT NOT NULL,
                challenge    TEXT NOT NULL,   -- of the spend that exposed it
                cheater      TEXT NOT NULL,
                victim       TEXT NOT NULL,
                value        INTEGER NOT NULL,
                compensated  INTEGER NOT NULL,
                evidence     TEXT NOT NULL,
                detected_at  REAL NOT NULL
            )
        """)
    finally:
        conn.close()


def reset_ledger(db_path=DB_PATH):
    """DEMO: wipe every table and start a fresh, empty ledger."""
    conn = _connect(db_path)
    try:
        conn.execute("PRAGMA user_version = 0")  # forces init_ledger to rebuild
    finally:
        conn.close()
    init_ledger(db_path)


def _is_positive_int(value):
    # bool is a subclass of int in Python, so exclude it explicitly
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


# ----------------------------------------------------------------------
# INTERMEDIARY TIER: accounts and balances
# ----------------------------------------------------------------------
def register_account(public_key_hex, initial_balance=0, db_path=DB_PATH):
    """
    Opens an account for a wallet. The address is DERIVED from the public
    key here, never taken on trust from the caller.
    Returns the address.
    """
    if not isinstance(initial_balance, int) or isinstance(initial_balance, bool) or initial_balance < 0:
        raise ValueError("initial_balance must be a non-negative integer")
    address = address_from_public_key(public_key_hex)
    conn = _connect(db_path)
    try:
        conn.execute(
            "INSERT INTO accounts (address, public_key, balance) VALUES (?, ?, ?)",
            (address, public_key_hex, initial_balance),
        )
    except sqlite3.IntegrityError:
        raise ValueError("account already exists") from None
    finally:
        conn.close()
    return address


def mint(address, amount, db_path=DB_PATH):
    """DEMO faucet: RBI issues new e-Rupees into an account."""
    if not _is_positive_int(amount):
        raise ValueError("amount must be a positive whole number of rupees")
    conn = _connect(db_path)
    try:
        cur = conn.execute(
            "UPDATE accounts SET balance = balance + ? WHERE address = ?", (amount, address)
        )
        if cur.rowcount == 0:
            raise ValueError("unknown account")
    finally:
        conn.close()


def get_account(address, db_path=DB_PATH):
    """Returns {address, public_key, balance, next_nonce, frozen} or None."""
    conn = _connect(db_path)
    try:
        row = conn.execute(
            "SELECT address, public_key, balance, next_nonce, frozen FROM accounts WHERE address = ?",
            (address,),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    account = dict(zip(("address", "public_key", "balance", "next_nonce", "frozen"), row, strict=False))
    account["frozen"] = bool(account["frozen"])
    return account


def sender_volume(address, window_seconds, db_path=DB_PATH):
    """Total a sender paid online in the last `window_seconds` (bank tier)."""
    conn = _connect(db_path)
    try:
        (total,) = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM payment_log WHERE sender = ? AND recorded_at >= ?",
            (address, time.time() - window_seconds),
        ).fetchone()
    finally:
        conn.close()
    return total


def get_next_nonce(address, db_path=DB_PATH):
    account = get_account(address, db_path)
    if account is None:
        raise ValueError("unknown account")
    return account["next_nonce"]


# ----------------------------------------------------------------------
# RBI TIER: the verifier pipeline and the commitment-only ledger
# ----------------------------------------------------------------------
def make_commitment(tx_digest, salt):
    return hashlib.sha256(salt + tx_digest).hexdigest()


def submit_transaction(transaction, signature_hex, sender_public_key_hex,
                       zkp_proof, db_path=DB_PATH):
    """
    The full verifier pipeline (see the module docstring for the order).

    Returns:
        (accepted: bool, reason: str, receipt: dict | None)
        receipt = {"commitment", "salt", "tx_hash"} when accepted. The salt
        is the sender's proof of which ledger row is theirs; the ledger
        does not keep it.
    """
    # --- Check 1: well-formed ---
    try:
        sender = transaction["sender"]
        receiver = transaction["receiver"]
        amount = transaction["amount"]
        nonce = transaction["nonce"]
    except (KeyError, TypeError):
        return False, "REJECTED: malformed transaction", None
    if not _is_positive_int(amount):
        return False, "REJECTED: amount must be a positive whole number of rupees", None
    if not isinstance(nonce, int) or isinstance(nonce, bool) or nonce < 0:
        return False, "REJECTED: malformed nonce", None
    if sender == receiver:
        return False, "REJECTED: sender and receiver are the same wallet", None

    # --- Check 2: does this public key own the sender address? ---
    try:
        owner = address_from_public_key(sender_public_key_hex)
    except (ValueError, TypeError):
        return False, "REJECTED: malformed public key", None
    if owner != sender:
        return False, ("REJECTED: public key does not own the sender address "
                       "(impersonation attempt)"), None

    # --- Check 3: signature ---
    if not verify_transaction(transaction, signature_hex, sender_public_key_hex):
        return False, "REJECTED: invalid or forged signature", None

    # --- Check 4: zero-knowledge proof, bound to THIS transaction ---
    tx_digest = transaction_digest(transaction)
    if not verify_proof(sender_public_key_hex, zkp_proof, tx_digest):
        return False, ("REJECTED: invalid zero-knowledge proof "
                       "(forged, or copied from another transaction)"), None

    # --- Checks 5-6 + settlement, atomically ---
    conn = _connect(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE")  # take the write lock before reading
        row = conn.execute(
            "SELECT balance, next_nonce, frozen FROM accounts WHERE address = ?", (sender,)
        ).fetchone()
        if row is None:
            conn.execute("ROLLBACK")
            return False, "REJECTED: unknown sender account", None
        balance, next_nonce, frozen = row
        if frozen:
            conn.execute("ROLLBACK")
            return False, "REJECTED: account frozen after a proven offline double-spend", None

        if conn.execute("SELECT 1 FROM accounts WHERE address = ?", (receiver,)).fetchone() is None:
            conn.execute("ROLLBACK")
            return False, "REJECTED: unknown receiver account", None

        if nonce < next_nonce:
            conn.execute("ROLLBACK")
            return False, ("REJECTED: nonce already used "
                           "(replay of an earlier transaction)"), None
        if nonce > next_nonce:
            conn.execute("ROLLBACK")
            return False, f"REJECTED: out-of-order nonce (expected {next_nonce})", None

        if balance < amount:
            conn.execute("ROLLBACK")
            return False, ("REJECTED: insufficient funds "
                           "(cannot spend more than the balance)"), None

        conn.execute(
            "UPDATE accounts SET balance = balance - ?, next_nonce = next_nonce + 1 WHERE address = ?",
            (amount, sender),
        )
        conn.execute(
            "UPDATE accounts SET balance = balance + ? WHERE address = ?", (amount, receiver)
        )
        commitment, salt_hex = record_commitment(conn, tx_digest, "VALID")
        conn.execute("INSERT INTO payment_log (sender, amount, recorded_at) VALUES (?, ?, ?)",
                     (sender, amount, time.time()))
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()

    receipt = {"commitment": commitment, "salt": salt_hex, "tx_hash": tx_digest.hex()}
    return True, f"ACCEPTED: recorded as commitment {commitment[:16]}...", receipt


# ----------------------------------------------------------------------
# HASH CHAIN: makes the ledger tamper-EVIDENT.
# Each row stores the hash of the row before it, so editing or deleting any
# row breaks every link after it. One honest caveat (shown in the demo):
# whoever controls the database can also recompute every later hash, so a
# chain only protects history if its head hash is ALSO held somewhere the
# insider can't reach -- other banks, auditors, or (in the demo) the
# browser's witnessed checkpoint.
# ----------------------------------------------------------------------
GENESIS_HASH = "0" * 64


def entry_hash(prev_hash, seq, commitment, status, recorded_at):
    return hashlib.sha256(
        f"{prev_hash}|{seq}|{commitment}|{status}|{recorded_at!r}".encode()
    ).hexdigest()


def record_commitment(conn, digest, status):
    """
    Appends a salted commitment row to the chain, inside the caller's open
    transaction (which already holds the write lock, so the chain can't
    fork). Returns (commitment, salt_hex).
    """
    salt = secrets.token_bytes(32)
    commitment = make_commitment(digest, salt)
    last = conn.execute("SELECT seq, entry_hash FROM ledger ORDER BY seq DESC LIMIT 1").fetchone()
    seq, prev = (last[0] + 1, last[1]) if last else (1, GENESIS_HASH)
    recorded_at = time.time()
    conn.execute(
        "INSERT INTO ledger (seq, commitment, status, recorded_at, prev_hash, entry_hash) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (seq, commitment, status, recorded_at, prev,
         entry_hash(prev, seq, commitment, status, recorded_at)),
    )
    return commitment, salt.hex()


def view_ledger(db_path=DB_PATH):
    """
    Returns the full RBI ledger -- demonstrating that only commitments are
    stored, never the actual sender, receiver, or amount.
    """
    conn = _connect(db_path)
    try:
        return conn.execute(
            "SELECT commitment, status, recorded_at FROM ledger ORDER BY seq"
        ).fetchall()
    finally:
        conn.close()


def view_chain(db_path=DB_PATH):
    """The ledger with its chain fields, as dicts."""
    conn = _connect(db_path)
    try:
        rows = conn.execute(
            "SELECT seq, commitment, status, recorded_at, prev_hash, entry_hash FROM ledger ORDER BY seq"
        ).fetchall()
    finally:
        conn.close()
    keys = ("seq", "commitment", "status", "recorded_at", "prev_hash", "entry_hash")
    return [dict(zip(keys, r, strict=False)) for r in rows]


def verify_chain(db_path=DB_PATH):
    """
    Recomputes every link. Returns {ok, length, head, broken_at, reason}.
    broken_at is the seq of the first row whose link doesn't check out.
    """
    prev = GENESIS_HASH
    rows = view_chain(db_path)
    for expected_seq, row in enumerate(rows, start=1):
        if row["prev_hash"] != prev:
            return {"ok": False, "length": len(rows), "head": None, "broken_at": row["seq"],
                    "reason": f"entry #{row['seq']} does not link to the entry before it "
                              f"(a row was deleted or altered)"}
        if row["entry_hash"] != entry_hash(prev, row["seq"], row["commitment"], row["status"], row["recorded_at"]):
            return {"ok": False, "length": len(rows), "head": None, "broken_at": row["seq"],
                    "reason": f"entry #{row['seq']} was modified after it was recorded"}
        if row["seq"] != expected_seq:
            return {"ok": False, "length": len(rows), "head": None, "broken_at": row["seq"],
                    "reason": f"entry #{expected_seq} is missing"}
        prev = row["entry_hash"]
    return {"ok": True, "length": len(rows), "head": prev, "broken_at": None, "reason": None}


def restore_chain(rows, db_path=DB_PATH):
    """DEMO ONLY: put back ledger rows saved by view_chain() (undo an insider attack)."""
    conn = _connect(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM ledger")
        conn.executemany(
            "INSERT INTO ledger (seq, commitment, status, recorded_at, prev_hash, entry_hash) "
            "VALUES (:seq, :commitment, :status, :recorded_at, :prev_hash, :entry_hash)",
            rows,
        )
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def tamper_ledger(mode, db_path=DB_PATH):
    """
    DEMO ONLY: what a malicious insider with database access might do.
        edit    -- replace a middle row's commitment with a forged one
        delete  -- remove a middle row
        rewrite -- edit a row AND recompute every later hash so the chain
                   still verifies internally (only an external witness of
                   the old hashes can catch this)
    Returns the seq of the row attacked.
    """
    rows = view_chain(db_path)
    if len(rows) < 2:
        raise ValueError("need at least 2 ledger entries to tamper with")
    target = rows[len(rows) // 2 - 1] if len(rows) > 2 else rows[0]
    forged = secrets.token_hex(32)
    conn = _connect(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        if mode == "edit":
            conn.execute("UPDATE ledger SET commitment = ? WHERE seq = ?", (forged, target["seq"]))
        elif mode == "delete":
            conn.execute("DELETE FROM ledger WHERE seq = ?", (target["seq"],))
        elif mode == "rewrite":
            prev = target["prev_hash"]
            for row in rows[rows.index(target):]:
                commitment = forged if row["seq"] == target["seq"] else row["commitment"]
                new_hash = entry_hash(prev, row["seq"], commitment, row["status"], row["recorded_at"])
                conn.execute(
                    "UPDATE ledger SET commitment = ?, prev_hash = ?, entry_hash = ? WHERE seq = ?",
                    (commitment, prev, new_hash, row["seq"]),
                )
                prev = new_hash
        else:
            raise ValueError("mode must be edit, delete or rewrite")
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()
    return target["seq"]


# ----------------------------------------------------------------------
# DEMO / TEST -- runs only if you execute this file directly
# (python ledger/mock_ledger.py). Uses a throwaway database so it never
# touches the API server's ledger.
# ----------------------------------------------------------------------
if __name__ == "__main__":
    import tempfile
    from key_generation import generate_wallet
    from transaction import create_transaction, sign_transaction
    from schnorr_proof import create_proof

    demo_db = os.path.join(tempfile.mkdtemp(), "demo_ledger.db")
    init_ledger(demo_db)

    print("=" * 60)
    print("STEP 6 DEMO: Full transaction flow through the ledger")
    print("=" * 60)

    # 1. Alice and Bob open accounts; Alice starts with Rs 1,000
    alice_priv, alice_pub, alice_address = generate_wallet()
    bob_priv, bob_pub, bob_address = generate_wallet()
    register_account(alice_pub, 1000, demo_db)
    register_account(bob_pub, 0, demo_db)

    # 2. Alice creates, signs and proves a transaction
    tx = create_transaction(alice_address, bob_address, amount=750,
                            nonce=get_next_nonce(alice_address, demo_db))
    signature = sign_transaction(tx, alice_priv)
    zkp_proof = create_proof(alice_priv, transaction_digest(tx))

    print("\nAlice (balance Rs 1,000) sends Rs 750 to Bob.")
    print("(The ledger below will NOT show 750, or either address, anywhere.)")

    print("\n[SUBMISSION 1] First time submitting this transaction...")
    accepted, reason, receipt = submit_transaction(tx, signature, alice_pub, zkp_proof, demo_db)
    print(f"Result: {reason}")

    # 3. ATTACK: replay the exact same transaction
    print("\n[SUBMISSION 2] Replaying the SAME transaction...")
    accepted2, reason2, _ = submit_transaction(tx, signature, alice_pub, zkp_proof, demo_db)
    print(f"Result: {reason2}")

    # 4. ATTACK: spend the same rupees again in a NEW transaction
    print("\n[SUBMISSION 3] A new Rs 750 payment (only Rs 250 left)...")
    tx3 = create_transaction(alice_address, bob_address, amount=750,
                             nonce=get_next_nonce(alice_address, demo_db))
    accepted3, reason3, _ = submit_transaction(
        tx3, sign_transaction(tx3, alice_priv), alice_pub,
        create_proof(alice_priv, transaction_digest(tx3)), demo_db)
    print(f"Result: {reason3}")

    print("\n--- What the RBI ledger actually contains ---")
    for commitment, status, recorded_at in view_ledger(demo_db):
        print(f"  commitment: {commitment[:24]}...  status: {status}  time: {recorded_at:.2f}")
    print("\nNotice: no sender, no receiver, no amount is visible above.")

    print("\n" + "=" * 60)
    print("SUMMARY")
    print("=" * 60)
    print(f"First submission accepted:     {'PASSED' if accepted else 'FAILED'}")
    print(f"Replay correctly rejected:     {'PASSED' if not accepted2 else 'FAILED'}")
    print(f"Overspend correctly rejected:  {'PASSED' if not accepted3 else 'FAILED'}")
