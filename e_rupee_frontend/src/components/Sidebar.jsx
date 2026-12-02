import { BASE_URL } from "../api";
import { Icon } from "./ui";

const TABS = [
  { id: "wallet", label: "Wallet", icon: "wallet" },
  { id: "send", label: "Send", icon: "send" },
  { id: "attack", label: "Attack Demo", icon: "shield" },
  { id: "offline", label: "Offline Pay", icon: "plane" },
  { id: "ledger", label: "Ledger", icon: "ledger" },
  { id: "recovery", label: "Recovery", icon: "key" },
  { id: "compliance", label: "Compliance", icon: "scale" },
];

export default function Sidebar({ activeTab, onChange, walletCount = 0 }) {
  return (
    <aside className="sidebar">
      <div className="nav-label">Console</div>

      <nav className="nav">
        {TABS.map((tab, i) => (
          <button
            key={tab.id}
            className={activeTab === tab.id ? "active" : ""}
            onClick={() => onChange(tab.id)}
            aria-current={activeTab === tab.id ? "page" : undefined}
          >
            <span className="nav-num">{String(i + 1).padStart(2, "0")}</span>
            <Icon name={tab.icon} size={16} />
            {tab.label}
          </button>
        ))}
      </nav>

      <div className="sidebar-foot">
        <div className="foot-row">
          <span>Session wallets</span>
          <span>{walletCount}</span>
        </div>
        <div className="foot-row">
          <span>Environment</span>
          <span>Sandbox</span>
        </div>
        <div className="foot-row">
          <span>API</span>
          <span>{BASE_URL.replace(/^https?:\/\//, "")}</span>
        </div>
      </div>
    </aside>
  );
}
