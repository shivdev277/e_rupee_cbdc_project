import { useEffect, useState } from "react";
import { api } from "./api";
import Sidebar from "./components/Sidebar";
import WalletTab from "./components/WalletTab";
import SendTab from "./components/SendTab";
import LedgerTab from "./components/LedgerTab";
import RecoveryTab from "./components/RecoveryTab";
import ComplianceTab from "./components/ComplianceTab";
import AttackTab from "./components/AttackTab";
import OfflineTab from "./components/OfflineTab";
import { Icon, ToastProvider } from "./components/ui";
import { clearStored, usePersistentState } from "./usePersistentState";

const WALLET_LABELS = ["Wallet A (Alice)", "Wallet B (Bob)", "Wallet C (Carol)", "Wallet D", "Wallet E"];
const STORED_KEYS = ["tab", "wallets", "offline-phones", "offline-config", "ledger-witness"];

function useBackendStatus() {
  const [status, setStatus] = useState("checking");
  useEffect(() => {
    let alive = true;
    async function check() {
      try {
        await api.health();
        if (alive) setStatus("online");
      } catch {
        if (alive) setStatus("offline");
      }
    }
    check();
    const id = setInterval(check, 15000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
  return status;
}

function useTheme() {
  const [theme, setTheme] = useState(() => localStorage.getItem("erupee-theme") || "dark");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("erupee-theme", theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

function Hero({ backend, theme, onToggleTheme }) {
  const statusText = {
    checking: "Connecting…",
    online: "API connected",
    offline: "API unreachable",
  }[backend];

  return (
    <header className="hero">
      <div className="hero-mark">e₹</div>
      <div className="hero-text">
        <div className="hero-brand">
          <span className="hero-title">e₹ Secure</span>
          <span className="env-badge">Sandbox</span>
        </div>
        <p className="hero-tagline">Digital Rupee security &amp; compliance console</p>
      </div>
      <div className="hero-side">
        <span className={`status-pill ${backend}`} title="http://127.0.0.1:5000">
          <span className="status-dot" />
          {statusText}
        </span>
        <button
          className="theme-toggle"
          onClick={onToggleTheme}
          type="button"
          aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          title={theme === "dark" ? "Light mode" : "Dark mode"}
        >
          <Icon name={theme === "dark" ? "sun" : "moon"} size={15} />
        </button>
      </div>
    </header>
  );
}

export default function App() {
  const [activeTab, setActiveTab] = usePersistentState("tab", "wallet");
  const [wallets, setWallets] = usePersistentState("wallets", []);
  const [pendingCommitment, setPendingCommitment] = useState("");
  // Offline phones (coins, inbox, airplane mode) per wallet address, and the
  // RBI issuer config they cached while online. Kept here, and in browser
  // storage, so coins survive switching tabs and refreshing the page.
  const [offlinePhones, setOfflinePhones] = usePersistentState("offline-phones", {});
  const [offlineConfig, setOfflineConfig] = usePersistentState("offline-config", null);
  const backend = useBackendStatus();
  const [theme, toggleTheme] = useTheme();

  function handleCreateWallet(walletData) {
    let label;
    setWallets((prev) => {
      label = WALLET_LABELS[prev.length] || `Wallet ${prev.length + 1}`;
      return [...prev, { ...walletData, label }];
    });
    return label || WALLET_LABELS[wallets.length] || `Wallet ${wallets.length + 1}`;
  }

  // Wipes the sandbox ledger on the server and everything saved in this browser.
  async function handleResetDemo() {
    await api.resetDemo();
    clearStored(STORED_KEYS);
    setWallets([]);
    setOfflinePhones({});
    setOfflineConfig(null);
    setPendingCommitment("");
  }

  // Balances live on the backend; re-read them after anything that moves money.
  async function refreshBalances() {
    const updates = await Promise.all(
      wallets.map((w) =>
        api
          .getWallet(w.address)
          .then(({ status, data }) => (status === 200 ? [w.address, data] : null))
          .catch(() => null)
      )
    );
    const byAddress = Object.fromEntries(updates.filter(Boolean));
    setWallets((prev) =>
      prev.map((w) =>
        w.address in byAddress
          ? { ...w, balance: byAddress[w.address].balance, frozen: byAddress[w.address].frozen, missing: false }
          : { ...w, missing: true }
      )
    );
  }

  // After a refresh, re-read balances once for the wallets restored from storage.
  useEffect(() => {
    if (wallets.length) refreshBalances();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <ToastProvider>
      <div className="app-shell">
        <Hero backend={backend} theme={theme} onToggleTheme={toggleTheme} />
        <Sidebar activeTab={activeTab} onChange={setActiveTab} walletCount={wallets.length} />

        <main className="main">
          <div className="tab-panel" key={activeTab}>
            {activeTab === "wallet" && (
              <WalletTab
                wallets={wallets}
                onCreateWallet={handleCreateWallet}
                onBalancesChanged={refreshBalances}
                onResetDemo={handleResetDemo}
              />
            )}
            {activeTab === "send" && (
              <SendTab
                wallets={wallets}
                onDisclosureCreated={setPendingCommitment}
                onBalancesChanged={refreshBalances}
              />
            )}
            {activeTab === "ledger" && <LedgerTab />}
            {activeTab === "recovery" && <RecoveryTab wallets={wallets} />}
            {activeTab === "compliance" && <ComplianceTab pendingCommitment={pendingCommitment} />}
            {activeTab === "attack" && <AttackTab wallets={wallets} onBalancesChanged={refreshBalances} />}
            {activeTab === "offline" && (
              <OfflineTab
                wallets={wallets}
                offline={offlinePhones}
                setOffline={setOfflinePhones}
                config={offlineConfig}
                setConfig={setOfflineConfig}
                onBalancesChanged={refreshBalances}
              />
            )}
          </div>
        </main>
      </div>
    </ToastProvider>
  );
}
