import { useState } from "react";
import { api } from "../api";
import { Hash, Icon, PageHeader, Spinner, useToast } from "./ui";

const CUSTODIANS = ["Phone", "Bank", "Trusted Contact", "RBI Recovery Service", "Backup Location"];
const THRESHOLD = 3;

export default function RecoveryTab({ wallets }) {
  const [walletAddr, setWalletAddr] = useState("");
  const [shares, setShares] = useState([]);
  const [kept, setKept] = useState([]);
  const [recovered, setRecovered] = useState(null);
  const [busy, setBusy] = useState(null); // "split" | "recover" | null
  const toast = useToast();

  const wallet = wallets.find((w) => w.address === walletAddr);

  async function handleSplit() {
    if (!wallet) return;
    setBusy("split");
    setRecovered(null);
    try {
      const { data } = await api.splitWallet(wallet.private_key, 3, 5);
      setShares(data.shares);
      setKept(data.shares.map((_, i) => i)); // start with all kept
      toast("Key split into 5 shares", "success");
    } catch {
      toast("Backend unreachable", "error");
    } finally {
      setBusy(null);
    }
  }

  function toggleShare(i) {
    setRecovered(null);
    setKept((prev) => (prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i]));
  }

  async function handleRecover() {
    if (kept.length < THRESHOLD) return;
    setBusy("recover");
    try {
      const chosen = kept.slice(0, 3).map((i) => shares[i]);
      const { data } = await api.recoverWallet(chosen);
      const matches = data.private_key === wallet.private_key;
      setRecovered({ key: data.private_key, matches });
      toast(
        matches ? "Wallet recovered - key matches exactly" : "Recovered key does not match",
        matches ? "success" : "error"
      );
    } catch {
      toast("Backend unreachable", "error");
    } finally {
      setBusy(null);
    }
  }

  const lostCount = shares.length - kept.length;
  const enough = kept.length >= THRESHOLD;

  return (
    <div>
      <PageHeader
        step="Key management"
        icon="key"
        title="Key Recovery"
        lede="Lose any 2 of these 5 key shares and your wallet still recovers."
      >
        The private key is split with Shamir's Secret Sharing (3-of-5). Any 3
        shares rebuild it exactly; 2 or fewer reveal nothing about it.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            <span className="step-num">1</span> Choose a wallet to protect
          </h3>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="rec-wallet">Wallet</label>
            <select
              id="rec-wallet"
              value={walletAddr}
              onChange={(e) => {
                setWalletAddr(e.target.value);
                setShares([]);
                setKept([]);
                setRecovered(null);
              }}
            >
              <option value="">Select wallet…</option>
              {wallets.map((w) => (
                <option key={w.address} value={w.address}>
                  {w.label} ({w.address.slice(0, 8)}…)
                </option>
              ))}
            </select>
          </div>
          <button className="btn gold" onClick={handleSplit} disabled={!wallet || !!busy}>
            {busy === "split" ? <Spinner /> : <Icon name="key" size={16} />}
            {busy === "split" ? "Splitting…" : "Split into 5 shares"}
          </button>
        </div>

        {wallets.length === 0 && (
          <p className="hint">
            <Icon name="info" size={14} />
            Create a wallet first, in the Wallet tab.
          </p>
        )}

        {shares.length > 0 && (
          <>
            <div className="card-head" style={{ marginTop: 16 }}>
              <h3>
                <span className="step-num">2</span> Simulate losing shares
              </h3>
            </div>
            <p className="hint">
              <Icon name="info" size={14} />
              Click a custodian to mark their share lost, for example the Phone and Trusted Contact.
            </p>

            <div className="share-grid">
              {shares.map((s, i) => {
                const isKept = kept.includes(i);
                return (
                  <div
                    key={i}
                    className={`share-card ${isKept ? "kept" : "lost"}`}
                    onClick={() => toggleShare(i)}
                    role="button"
                    tabIndex={0}
                    aria-pressed={!isKept}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleShare(i);
                      }
                    }}
                    style={{ animationDelay: `${i * 50}ms` }}
                  >
                    <div className="share-top">
                      <span className="who">{CUSTODIANS[i]}</span>
                      <span className={`tag ${isKept ? "ok" : "blocked"}`}>
                        {isKept ? "Available" : "Lost"}
                      </span>
                    </div>
                    <Hash value={`${s.x}:${s.y}`} head={6} tail={4} />
                  </div>
                );
              })}
            </div>

            <div className="meter">
              <div className="meter-dots">
                {shares.map((_, i) => (
                  <span
                    key={i}
                    className={`meter-dot ${i < kept.length ? "on" : ""} ${!enough ? "short" : ""}`}
                  />
                ))}
              </div>
              <span>
                {kept.length} of {shares.length} available · {lostCount} lost ·{" "}
                {enough ? "enough to recover" : `need ${THRESHOLD - kept.length} more`}
              </span>
            </div>

            <button className="btn gold" onClick={handleRecover} disabled={!enough || !!busy}>
              {busy === "recover" ? <Spinner /> : <Icon name="unlock" size={16} />}
              {busy === "recover"
                ? "Rebuilding key…"
                : enough
                  ? `Recover wallet from ${THRESHOLD} shares`
                  : `Need ${THRESHOLD} shares to recover`}
            </button>

            {recovered && (
              <div className={`result-banner ${recovered.matches ? "success" : "error"}`} style={{ marginTop: 16 }}>
                <span className="banner-icon">
                  <Icon name={recovered.matches ? "check" : "x"} size={14} />
                </span>
                <div className="banner-body">
                  <span className="banner-title">
                    {recovered.matches ? "Recovery successful" : "Recovery failed"}
                  </span>
                  {recovered.matches
                    ? "The reconstructed key exactly matches the original wallet key."
                    : "Reconstructed key does not match."}
                  <dl className="reveal-grid">
                    <dt>Original</dt>
                    <dd>
                      <Hash value={wallet?.private_key} head={10} tail={6} />
                    </dd>
                    <dt>Recovered</dt>
                    <dd>
                      <Hash value={recovered.key} head={10} tail={6} />
                    </dd>
                  </dl>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
