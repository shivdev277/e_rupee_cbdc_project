import { useEffect, useState } from "react";
import { api } from "../api";
import { usePersistentState } from "../usePersistentState";
import { Hash, Icon, PageHeader, Spinner, useToast } from "./ui";

const STATUS_TAG = {
  VALID: "ok",
  OFFLINE: "ok",
  "OFFLINE-LOAD": "neutral",
  "DOUBLE-SPEND": "blocked",
};

const INSIDER_ATTACKS = [
  {
    mode: "edit",
    label: "Edit a row",
    desc: "Overwrite one entry's commitment directly in the database.",
  },
  {
    mode: "delete",
    label: "Delete a row",
    desc: "Erase one entry, as if that payment never happened.",
  },
  {
    mode: "rewrite",
    label: "Rewrite history",
    desc: "Edit a row, then recompute every later hash so the chain still checks out.",
  },
];

/*
 * Compares the server's rows with the hashes this browser saw earlier.
 * A rewritten history can pass the chain check, but not this one.
 */
function witnessMismatches(rows, witness) {
  return rows.filter((r) => witness[r.seq] && witness[r.seq] !== r.entry_hash).map((r) => r.seq);
}

export default function LedgerTab() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [check, setCheck] = useState(null); // { ok, reason, broken_at, rewritten: [] }
  const [attacking, setAttacking] = useState(null);
  // Hashes this browser has seen and verified: an outside copy of history,
  // like the copies other banks or auditors would hold.
  const [witness, setWitness] = usePersistentState("ledger-witness", {});
  const toast = useToast();

  async function refresh(announce = false) {
    setLoading(true);
    try {
      const [{ data: ledger }, { data: chain }] = await Promise.all([api.getLedger(), api.verifyLedger()]);
      const rewritten = witnessMismatches(ledger, witness);
      setRows(ledger);
      setCheck({ ...chain, rewritten });
      // Only extend the witness from a history that checks out completely.
      if (chain.ok && rewritten.length === 0) {
        setWitness(Object.fromEntries(ledger.map((r) => [r.seq, r.entry_hash])));
      }
      if (announce) {
        const good = chain.ok && rewritten.length === 0;
        toast(good ? `Chain verified: ${chain.length} entries intact` : "Ledger tampering detected", good ? "success" : "error");
      }
    } catch {
      if (announce) toast("Backend unreachable", "error");
    } finally {
      setLoading(false);
      setLoadedOnce(true);
    }
  }

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function undoInsider() {
    setAttacking("restore");
    try {
      const { status, data } = await api.restoreLedger();
      if (status !== 200) throw new Error(data.reason);
      toast("Insider changes undone", "success");
      await refresh();
    } catch (e) {
      toast(e.message || "Backend unreachable", "error");
    } finally {
      setAttacking(null);
    }
  }

  async function runInsider(mode) {
    setAttacking(mode);
    try {
      const { status, data } = await api.tamperLedger(mode);
      if (status !== 200) throw new Error(data.reason);
      toast(`Insider tampered with entry #${data.seq}`, "error");
      await refresh();
    } catch (e) {
      toast(e.message || "Backend unreachable", "error");
    } finally {
      setAttacking(null);
    }
  }

  const display = [...rows].reverse();
  const intact = check && check.ok && check.rewritten.length === 0;
  const rewrittenSet = new Set(check?.rewritten || []);

  return (
    <div>
      <PageHeader
        step="Privacy & integrity"
        icon="ledger"
        title="RBI Ledger"
        lede="No sender, no receiver, no amount. And no entry can be changed without it showing."
      >
        Each row is a salted SHA-256 commitment to a verified transaction. Rows are chained:
        each one stores the hash of the row before it, so editing or deleting any entry breaks
        every link after it.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            <Icon name={check && !intact ? "x" : "shield"} size={18} /> Chain integrity
          </h3>
          <button className="btn outline small" onClick={() => refresh(true)} disabled={loading}>
            {loading ? <Spinner size={12} /> : <Icon name="replay" size={14} />}
            {loading ? "Verifying…" : "Verify chain"}
          </button>
        </div>
        {check && (
          <div className={`result-banner ${intact ? "success" : "error"}`}>
            <span className="banner-icon">
              <Icon name={intact ? "check" : "x"} size={14} />
            </span>
            <div className="banner-body">
              {!check.ok ? (
                <>
                  <span className="banner-title">Chain broken</span>
                  {check.reason}.
                </>
              ) : check.rewritten.length > 0 ? (
                <>
                  <span className="banner-title">History rewritten</span>
                  The chain checks out internally, but entry #{check.rewritten[0]} no longer matches the
                  hash this browser witnessed earlier. Someone recomputed the chain after changing it.
                </>
              ) : (
                <>
                  <span className="banner-title">All {check.length} entries intact</span>
                  {check.length > 0 ? (
                    <>
                      Head hash <Hash value={check.head} />, also saved by this browser as a witness.
                    </>
                  ) : (
                    "The ledger is empty."
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-head">
          <h3>
            Stored entries <span className="tag neutral">{rows.length}</span>
          </h3>
        </div>

        {!loadedOnce ? (
          <div className="table-wrap">
            <table>
              <tbody>
                {[0, 1, 2].map((i) => (
                  <tr className="skeleton-row" key={i}>
                    <td style={{ width: "55%" }}>
                      <span className="skeleton" />
                    </td>
                    <td>
                      <span className="skeleton" style={{ width: 60 }} />
                    </td>
                    <td>
                      <span className="skeleton" style={{ width: 120 }} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon">
              <Icon name="ledger" size={22} />
            </span>
            <strong>No transactions yet</strong>
            Send one from the Send tab to see it appear here.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Commitment (salted SHA-256)</th>
                  <th>Chain link</th>
                  <th>Status</th>
                  <th>Recorded at</th>
                </tr>
              </thead>
              <tbody>
                {display.map((r, i) => {
                  const broken = check?.broken_at === r.seq;
                  const rewritten = rewrittenSet.has(r.seq);
                  return (
                    <tr
                      key={r.seq}
                      className={broken || rewritten ? "row-broken" : ""}
                      style={{ animationDelay: `${Math.min(i, 10) * 30}ms` }}
                    >
                      <td className="muted">{r.seq}</td>
                      <td className="hash">
                        <Hash value={r.commitment} head={12} tail={6} />
                      </td>
                      <td className="hash">
                        {broken || rewritten ? (
                          <span className="tag blocked">
                            <Icon name="x" size={11} /> {broken ? "broken" : "rewritten"}
                          </span>
                        ) : (
                          <span className="chain-link" title={`prev ${r.prev_hash}\nthis ${r.entry_hash}`}>
                            {r.prev_hash.slice(0, 6)} → {r.entry_hash.slice(0, 6)}
                          </span>
                        )}
                      </td>
                      <td>
                        <span className={`tag ${STATUS_TAG[r.status] || "neutral"}`}>{r.status}</span>
                        {r.has_disclosure && (
                          <span className="tag flagged" style={{ marginLeft: 6 }}>
                            <Icon name="lock" size={11} />
                            AML sealed
                          </span>
                        )}
                      </td>
                      <td className="muted">{new Date(r.recorded_at * 1000).toLocaleString()}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="callout">
          <Icon name="shield" size={16} />
          <span>
            Not stored anywhere in this table: sender address, receiver address, amount.
            Balances and per-wallet nonces are kept by the intermediary (bank) tier,
            which is how overspending and replayed payments are caught.
          </span>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h3>
            <Icon name="tamper" size={18} /> Insider attack: tamper with the database
          </h3>
        </div>
        <p className="hint">
          <Icon name="info" size={14} />
          These edit the ledger's database directly, bypassing every API check, the way a rogue
          administrator could. Then the chain is re-verified.
        </p>
        <div className="attack-grid">
          {INSIDER_ATTACKS.map((a) => (
            <button
              key={a.mode}
              className={`attack-btn ${attacking === a.mode ? "running" : ""}`}
              onClick={() => runInsider(a.mode)}
              disabled={!!attacking || rows.length < 2}
            >
              <span className="attack-icon">
                <Icon name={a.mode === "delete" ? "x" : "tamper"} size={18} />
              </span>
              <span className="attack-label">{a.label}</span>
              <span className="attack-desc">{a.desc}</span>
            </button>
          ))}
        </div>
        {rows.length < 2 && (
          <p className="hint">
            <Icon name="info" size={14} />
            Make at least two payments first.
          </p>
        )}
        {check && !intact && (
          <button className="btn outline small" onClick={undoInsider} disabled={!!attacking}>
            {attacking === "restore" ? <Spinner size={12} /> : <Icon name="replay" size={14} />}
            Undo insider changes
          </button>
        )}
        <div className="callout">
          <Icon name="info" size={16} />
          <span>
            Why the witness matters: a chain alone is tamper-evident, not tamper-proof. An insider
            who controls the database can recompute every later hash ("Rewrite history"). Only a copy
            of past hashes held outside their reach catches that: other banks or auditors in a real
            system, this browser in the demo.
          </span>
        </div>
      </div>
    </div>
  );
}
