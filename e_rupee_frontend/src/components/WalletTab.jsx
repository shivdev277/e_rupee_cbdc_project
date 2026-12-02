import { useState } from "react";
import { api } from "../api";
import { Hash, Icon, PageHeader, Spinner, useToast } from "./ui";

export default function WalletTab({ wallets, onCreateWallet }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const toast = useToast();

  async function handleCreate() {
    setLoading(true);
    setError(null);
    try {
      const { data } = await api.createWallet();
      const label = onCreateWallet(data);
      toast(`${label || "Wallet"} created`, "success");
    } catch {
      setError("Could not reach the backend. Is the Flask server running on port 5000?");
      toast("Backend unreachable - wallet not created", "error");
    } finally {
      setLoading(false);
    }
  }

  const nextLabel = ["Alice", "Bob"][wallets.length];

  return (
    <div>
      <PageHeader
        step="Identity"
        icon="wallet"
        title="Wallets"
        lede="Every wallet is a key pair: the private key signs payments, the public key lets anyone verify them."
      >
        Each wallet gets an ECDSA key pair on SECP256k1, an address derived
        from its public key, and a separate Schnorr zero-knowledge identity.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>Create a new wallet</h3>
          <span className="tag neutral">{wallets.length} created</span>
        </div>
        <p className="hint">
          <Icon name="info" size={14} />
          Create at least two wallets (Alice and Bob) to use the Send and Attack tabs.
        </p>
        <button className="btn gold" onClick={handleCreate} disabled={loading}>
          {loading ? <Spinner /> : <Icon name="plus" size={16} />}
          {loading ? "Generating keys…" : nextLabel ? `Create Wallet (${nextLabel})` : "Create Wallet"}
        </button>
        {error && (
          <div className="result-banner error">
            <span className="banner-icon">
              <Icon name="x" size={14} />
            </span>
            <div className="banner-body">{error}</div>
          </div>
        )}
      </div>

      {wallets.length > 0 && (
        <div className="card">
          <div className="card-head">
            <h3>Your wallets</h3>
          </div>
          <div className="wallet-grid">
            {wallets.map((w) => (
              <div className="wallet-card" key={w.address}>
                <div className="wallet-head">
                  <span className="avatar">{w.label.match(/\(([A-Z])/)?.[1] || w.label.slice(-1)}</span>
                  <span className="wallet-name">{w.label}</span>
                </div>
                <div className="kv">
                  <span className="key-label">Address</span>
                  <Hash value={w.address} head={10} tail={6} />
                </div>
                <div className="kv">
                  <span className="key-label">Public key (shareable)</span>
                  <Hash value={w.public_key} />
                </div>
                <div className="kv">
                  <span className="key-label">
                    Private key <span className="tag flagged">secret</span>
                  </span>
                  <Hash value={w.private_key} head={6} tail={4} />
                </div>
              </div>
            ))}
          </div>
          <div className="callout">
            <Icon name="info" size={16} />
            <span>
              Demo simplification: keys live in this browser session and are sent to
              the local backend for signing. In a real wallet the private key never
              leaves the device.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
