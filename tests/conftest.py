"""
Loaded by pytest before any test module: point the ledger at a throwaway
database so the test suite can never write to ledger/rbi_ledger.db.
"""

import os
import tempfile

_TMP = tempfile.TemporaryDirectory()
os.environ["ERUPEE_DB_PATH"] = os.path.join(_TMP.name, "test_ledger.db")
