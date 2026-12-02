import { useState, useEffect } from "react";
import { api } from "../api";
import { Hash, Icon, PageHeader, Spinner, useToast } from "./ui";

export default function LedgerTab() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const toast = useToast();

  async function refresh(announce = false) {
    setLoading(true);
    try {
      const { data } = await api.getLedger();
      setRows(data.reverse());
      if (announce) toast(`Ledger refreshed - ${data.length} entries`, "info");
    } catch {
      // silent - backend may not be running yet
      if (announce) toast("Backend unreachable", "error");
    } finally {
      setLoading(false);
      setLoadedOnce(true);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  return (
    <div>
      <PageHeader
        step="Privacy"
        icon="ledger"
        title="RBI Ledger"
        lede="This is everything the ledger stores: no sender, no receiver, no amount."
      >
        Each row is a salted SHA-256 commitment to a verified transaction, its
        status, and when it was recorded. The random salt goes back to the
        sender as a receipt, so even an insider who guesses the sender, receiver
        and amount cannot confirm the guess.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            Stored entries <span className="tag neutral">{rows.length}</span>
          </h3>
          <button className="btn outline small" onClick={() => refresh(true)} disabled={loading}>
            {loading ? <Spinner size={12} /> : <Icon name="replay" size={14} />}
            {loading ? "Refreshing…" : "Refresh"}
          </button>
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
                  <th>Commitment (salted SHA-256)</th>
                  <th>Status</th>
                  <th>Recorded at</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.commitment} style={{ animationDelay: `${Math.min(i, 10) * 30}ms` }}>
                    <td className="hash">
                      <Hash value={r.commitment} head={16} tail={8} />
                    </td>
                    <td>
                      <span className="tag ok">
                        <Icon name="check" size={11} />
                        {r.status}
                      </span>
                      {r.has_disclosure && (
                        <span className="tag flagged" style={{ marginLeft: 6 }}>
                          <Icon name="lock" size={11} />
                          AML sealed
                        </span>
                      )}
                    </td>
                    <td className="muted">{new Date(r.recorded_at * 1000).toLocaleString()}</td>
                  </tr>
                ))}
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
    </div>
  );
}
