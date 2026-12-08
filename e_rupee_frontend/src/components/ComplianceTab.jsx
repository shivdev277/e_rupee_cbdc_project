import { useEffect, useState } from "react";
import { api } from "../api";
import { Hash, Icon, PageHeader, Spinner, formatINR, useToast } from "./ui";

export default function ComplianceTab({ pendingCommitment }) {
  const [commitment, setCommitment] = useState(pendingCommitment || "");
  const [board, setBoard] = useState(null); // { quorum, officials: [{id, title, share}] }
  const [approved, setApproved] = useState([]); // official ids
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  useEffect(() => {
    api
      .getOfficials()
      .then(({ status, data }) => status === 200 && setBoard(data))
      .catch(() => {});
  }, []);

  function toggle(id) {
    setResult(null);
    setApproved((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function attemptDecrypt() {
    if (!commitment || approved.length === 0) return;
    setBusy(true);
    setResult(null);
    try {
      const shares = board.officials.filter((o) => approved.includes(o.id)).map((o) => o.share);
      const { data } = await api.decryptDisclosure(commitment, shares);
      setResult(data);
      toast(
        data.success ? `Unlocked with ${approved.length} approvals` : "Decryption failed",
        data.success ? "success" : "error"
      );
    } catch {
      setResult({ success: false, reason: "Request failed." });
      toast("Request failed", "error");
    } finally {
      setBusy(false);
    }
  }

  const tx = result?.success ? result.transaction : null;
  const quorum = board?.quorum ?? 3;
  const enough = approved.length >= quorum;

  return (
    <div>
      <PageHeader
        step="Regulatory"
        icon="scale"
        title="Compliance"
        lede="Payments of ₹2,00,000 or more are sealed, and no single official can open them."
      >
        This is RBI's "anonymous for small, traceable for large" idea in practice. Large payments
        are encrypted with AES-256-GCM. The regulator's key is split 3-of-5 across officials with
        Shamir's Secret Sharing, so unlocking needs any three of them to approve.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            <span className="step-num">1</span> Pick a sealed ledger entry
          </h3>
          {pendingCommitment && <span className="tag gold">Package waiting from Send tab</span>}
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="cmp-hash">Ledger commitment</label>
            <input
              id="cmp-hash"
              value={commitment}
              onChange={(e) => {
                setCommitment(e.target.value);
                setResult(null);
              }}
              placeholder="Send a ₹2,00,000+ payment first, or copy an AML-sealed row from the Ledger"
            />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h3>
            <span className="step-num">2</span> Collect approvals
          </h3>
          <span className={`tag ${enough ? "ok" : "neutral"}`}>
            {approved.length} of {quorum} needed
          </span>
        </div>
        <p className="hint">
          <Icon name="info" size={14} />
          Each official holds one share of the key. Try unlocking with two: the server rebuilds a
          wrong key from them and decryption fails. It isn't counting approvals, the maths is.
        </p>
        {!board ? (
          <p className="hint">Connecting to the API…</p>
        ) : (
          <div className="official-grid">
            {board.officials.map((o) => {
              const on = approved.includes(o.id);
              return (
                <button
                  key={o.id}
                  type="button"
                  className={`official-card ${on ? "on" : ""}`}
                  onClick={() => toggle(o.id)}
                  aria-pressed={on}
                >
                  <span className="official-top">
                    <Icon name={on ? "unlock" : "lock"} size={16} />
                    <span className={`tag ${on ? "ok" : "neutral"}`}>{on ? "Approved" : "Not approved"}</span>
                  </span>
                  <span className="official-title">{o.title}</span>
                  <span className="official-share">share #{o.id}</span>
                </button>
              );
            })}
          </div>
        )}

        <button
          className="btn gold"
          onClick={attemptDecrypt}
          disabled={busy || !commitment || approved.length === 0}
          style={{ marginTop: 16 }}
        >
          {busy ? <Spinner /> : <Icon name="unlock" size={16} />}
          {busy ? "Decrypting…" : `Unlock with ${approved.length} approval${approved.length === 1 ? "" : "s"}`}
        </button>

        {result && (
          <div className={`result-banner ${result.success ? "success" : "error"}`}>
            <span className="banner-icon">
              <Icon name={result.success ? "unlock" : "lock"} size={14} />
            </span>
            <div className="banner-body">
              {result.success ? (
                <>
                  <span className="banner-title">Quorum reached: transaction revealed</span>
                  <dl className="reveal-grid">
                    <dt>Amount</dt>
                    <dd className="amount-big">₹{formatINR(tx?.amount)}</dd>
                    <dt>Sender</dt>
                    <dd>
                      <Hash value={tx?.sender} head={10} tail={6} />
                    </dd>
                    <dt>Receiver</dt>
                    <dd>
                      <Hash value={tx?.receiver} head={10} tail={6} />
                    </dd>
                    <dt>Timestamp</dt>
                    <dd>{tx?.timestamp ? new Date(tx.timestamp * 1000).toLocaleString() : "-"}</dd>
                    <dt>Why sealed</dt>
                    <dd>
                      {tx?.flag === "structuring"
                        ? `Split payments: ₹${formatINR(tx.window_total)} sent in 24 hours`
                        : "Single payment of ₹2,00,000 or more"}
                    </dd>
                  </dl>
                </>
              ) : (
                <>
                  <span className="banner-title">Still sealed</span>
                  {result.reason}
                </>
              )}
            </div>
          </div>
        )}

        <div className="callout">
          <Icon name="info" size={16} />
          <span>
            Demo simplification: the server hands every official's share to this one screen so you
            can play all five. In a real deployment each share sits on that official's own secure
            device and is released only under a legal order. The whole key is never sent anywhere.
          </span>
        </div>
      </div>
    </div>
  );
}
