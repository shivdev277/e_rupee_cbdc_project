import { useState } from "react";
import { api } from "../api";
import { Hash, Icon, PageHeader, Spinner, formatINR, useToast } from "./ui";

export default function ComplianceTab({ pendingCommitment }) {
  const [commitment, setCommitment] = useState(pendingCommitment || "");
  const [regulatorKey, setRegulatorKey] = useState("");
  const [keyKind, setKeyKind] = useState(null); // "correct" | "wrong" | null
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function revealDemoKey() {
    try {
      const { data } = await api.getRegulatorKey();
      setRegulatorKey(data.regulator_key);
      setKeyKind("correct");
      setResult(null);
    } catch {
      toast("Backend unreachable", "error");
    }
  }

  function applyWrongKey() {
    setRegulatorKey("00".repeat(32));
    setKeyKind("wrong");
    setResult(null);
  }

  async function attemptDecrypt() {
    if (!commitment || !regulatorKey) return;
    setBusy(true);
    setResult(null);
    try {
      const { data } = await api.decryptDisclosure(commitment, regulatorKey);
      setResult(data);
      toast(
        data.success ? "Package decrypted with the regulator key" : "Decryption blocked",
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

  return (
    <div>
      <PageHeader
        step="Regulatory"
        icon="scale"
        title="Compliance"
        lede="Payments of ₹2,00,000 or more are sealed so only the regulator's key can open them."
      >
        This is RBI's "anonymous for small, traceable for large" idea in practice.
        Small payments never create a package; large ones are encrypted with
        AES-256-GCM, so a wrong key or any tampering fails loudly.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            <Icon name={tx ? "unlock" : "lock"} size={18} /> Unlock a large transaction
          </h3>
          {pendingCommitment && <span className="tag gold">Package waiting from Send tab</span>}
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="cmp-hash">Ledger commitment</label>
            <input
              id="cmp-hash"
              value={commitment}
              onChange={(e) => setCommitment(e.target.value)}
              placeholder="Send a ₹2,00,000+ transaction first"
            />
          </div>
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="cmp-key">
              Regulator key{" "}
              {keyKind && (
                <span className={`tag ${keyKind === "correct" ? "ok" : "blocked"}`}>
                  {keyKind === "correct" ? "correct key" : "wrong key"}
                </span>
              )}
            </label>
            <input
              id="cmp-key"
              value={regulatorKey}
              onChange={(e) => {
                setRegulatorKey(e.target.value);
                setKeyKind(null);
              }}
              placeholder="Paste a regulator key, or use a button below"
            />
          </div>
        </div>

        <div className="field-row">
          <button className="btn outline" onClick={applyWrongKey}>
            <Icon name="x" size={14} />
            Try a wrong key
          </button>
          <button className="btn outline" onClick={revealDemoKey}>
            <Icon name="key" size={14} />
            Load regulator key (demo only)
          </button>
          <button className="btn gold" onClick={attemptDecrypt} disabled={busy || !commitment || !regulatorKey}>
            {busy ? <Spinner /> : <Icon name="unlock" size={16} />}
            {busy ? "Decrypting…" : "Decrypt package"}
          </button>
        </div>

        {result && (
          <div className={`result-banner ${result.success ? "success" : "error"}`}>
            <span className="banner-icon">
              <Icon name={result.success ? "unlock" : "lock"} size={14} />
            </span>
            <div className="banner-body">
              {result.success ? (
                <>
                  <span className="banner-title">Decryption succeeded: transaction revealed</span>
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
                  </dl>
                </>
              ) : (
                <>
                  <span className="banner-title">Decryption blocked</span>
                  {result.reason}
                </>
              )}
            </div>
          </div>
        )}

        <div className="callout">
          <Icon name="info" size={16} />
          <span>
            In a real deployment the regulator key would never be served by an API.
            It would sit in an HSM, split across several officials, and be used only
            under a legal order. It is loaded here only so the unlock can be shown live.
          </span>
        </div>
      </div>
    </div>
  );
}
