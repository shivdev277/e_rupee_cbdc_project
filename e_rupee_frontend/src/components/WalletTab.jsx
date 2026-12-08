import { useEffect, useState } from "react";
import { api } from "../api";
import { generateWallet } from "../crypto/wallet";
import { Hash, Icon, PageHeader, Spinner, formatINR, useToast } from "./ui";

const MINT_AMOUNT = 100000;

export default function WalletTab({ wallets, onCreateWallet, onBalancesChanged, onResetDemo }) {
  const [loading, setLoading] = useState(false);
  const [minting, setMinting] = useState(null); // address being topped up
  const [error, setError] = useState(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const toast = useToast();

  // "Reset demo" needs a second click within 4 seconds (no browser dialogs)
  useEffect(() => {
    if (!confirmReset) return undefined;
    const id = setTimeout(() => setConfirmReset(false), 4000);
    return () => clearTimeout(id);
  }, [confirmReset]);

  // Keys are generated in this browser; only the public key goes to the server.
  async function createOne() {
    const wallet = generateWallet();
    const { status, data } = await api.registerWallet(wallet.public_key);
    if (status !== 200) throw new Error(data.reason);
    return onCreateWallet({ ...wallet, balance: data.balance });
  }

  async function handleCreate(count = 1) {
    setLoading(true);
    setError(null);
    try {
      for (let i = 0; i < count; i++) await createOne();
      toast(count > 1 ? "Alice, Bob and Carol are ready" : "Wallet created", "success");
    } catch {
      setError("Could not reach the backend. Is the Flask server running on port 5000?");
      toast("Backend unreachable - wallet not created", "error");
    } finally {
      setLoading(false);
    }
  }

  async function handleReset() {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    setConfirmReset(false);
    try {
      await onResetDemo();
      toast("Demo reset: fresh ledger, no wallets", "success");
    } catch {
      toast("Backend unreachable - nothing was reset", "error");
    }
  }

  const missing = wallets.filter((w) => w.missing);

  async function handleMint(wallet) {
    setMinting(wallet.address);
    try {
      const { status, data } = await api.mint(wallet.address, MINT_AMOUNT);
      if (status !== 200) throw new Error(data.reason);
      await onBalancesChanged();
      toast(`₹${formatINR(MINT_AMOUNT)} issued to ${wallet.label}`, "success");
    } catch (e) {
      toast(e.message || "Backend unreachable", "error");
    } finally {
      setMinting(null);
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
        Each wallet's ECDSA key pair on SECP256k1 is generated in this browser;
        the server only learns the public key and derives the address from it. The same key powers its Schnorr zero-knowledge
        proofs. New wallets open with a ₹10,00,000 demo balance.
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
        <div className="field-row" style={{ marginBottom: 0 }}>
          <button className="btn gold" onClick={() => handleCreate(1)} disabled={loading}>
            {loading ? <Spinner /> : <Icon name="plus" size={16} />}
            {loading ? "Generating keys…" : nextLabel ? `Create Wallet (${nextLabel})` : "Create Wallet"}
          </button>
          {wallets.length === 0 && (
            <button className="btn outline" onClick={() => handleCreate(3)} disabled={loading}>
              <Icon name="wallet" size={16} />
              Quick setup: Alice, Bob, Carol
            </button>
          )}
          <button className={`btn ${confirmReset ? "danger" : "outline"}`} onClick={handleReset} disabled={loading}>
            <Icon name="replay" size={16} />
            {confirmReset ? "Click again to wipe everything" : "Reset demo"}
          </button>
        </div>
        {missing.length > 0 && (
          <div className="result-banner error">
            <span className="banner-icon">
              <Icon name="info" size={14} />
            </span>
            <div className="banner-body">
              <span className="banner-title">Saved wallets are not on this backend</span>
              {missing.length} wallet(s) restored from this browser don't exist in the current ledger
              (it was probably reset or deleted). Use Reset demo to start clean.
            </div>
          </div>
        )}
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
                  {w.frozen && <span className="tag blocked">frozen: double-spend</span>}
                </div>
                <div className="kv">
                  <span className="key-label">Balance</span>
                  <span className="amount-big">₹{formatINR(w.balance)}</span>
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
                <button
                  className="btn outline small"
                  onClick={() => handleMint(w)}
                  disabled={minting !== null}
                >
                  {minting === w.address ? <Spinner size={12} /> : <Icon name="plus" size={14} />}
                  Mint ₹{formatINR(MINT_AMOUNT)} (demo)
                </button>
              </div>
            ))}
          </div>
          <div className="callout">
            <Icon name="info" size={16} />
            <span>
              Demo simplification: keys are saved in this browser's storage so a refresh
              doesn't lose them. In a real wallet the private key stays in the phone's
              secure hardware.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
