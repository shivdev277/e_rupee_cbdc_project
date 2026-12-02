import { useState } from "react";
import { api } from "../api";
import { buildAttack } from "../crypto/attacks";
import Pipeline from "./Pipeline";
import { Icon, PageHeader, Spinner, formatINR, useToast } from "./ui";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ATTACKS = [
  {
    id: "tamper",
    icon: "tamper",
    label: "Tamper (MITM)",
    desc: "Signs normally, then inflates the amount 100× before it reaches the ledger.",
  },
  {
    id: "forge-signature",
    icon: "forgeSig",
    label: "Forge Signature",
    desc: "Signs with the attacker's own key while claiming to be the sender.",
  },
  {
    id: "spoof-sender",
    icon: "wallet",
    label: "Spoof Sender",
    desc: "Signs and proves perfectly with the attacker's own key, but claims the victim's address.",
  },
  {
    id: "forge-proof",
    icon: "forgeProof",
    label: "Forge ZK Proof",
    desc: "Submits random guessed numbers instead of a real zero-knowledge proof.",
  },
  {
    id: "reuse-proof",
    icon: "copy",
    label: "Reuse ZK Proof",
    desc: "Copies a genuine proof from one payment onto a different payment worth 100× more.",
  },
  {
    id: "replay",
    icon: "replay",
    label: "Replay",
    desc: "Submits a valid payment, then the exact same payment a second time.",
  },
  {
    id: "overspend",
    icon: "ledger",
    label: "Double-Spend",
    desc: "A perfectly signed payment for ₹1 more than the victim's whole balance.",
  },
];

export default function AttackTab({ wallets, onBalancesChanged }) {
  const [senderAddr, setSenderAddr] = useState("");
  const [receiverAddr, setReceiverAddr] = useState("");
  const [amount, setAmount] = useState("500");
  const [pipeline, setPipeline] = useState({});
  const [result, setResult] = useState(null);
  const [runningAttack, setRunningAttack] = useState(null);
  const toast = useToast();

  const sender = wallets.find((w) => w.address === senderAddr);

  async function runAttack(attackId) {
    if (!sender || !receiverAddr || !amount) return;
    setRunningAttack(attackId);
    setResult(null);
    setPipeline({ sign: "active" });

    try {
      const { status: infoStatus, data: info } = await api.getWallet(sender.address);
      if (infoStatus !== 200) throw new Error("unknown wallet");
      // The attacker builds the malicious request(s) in the browser...
      const bodies = buildAttack(attackId, {
        victim: sender,
        receiverAddress: receiverAddr,
        amount: Number(amount),
        nonce: info.next_nonce,
        balance: info.balance,
      });
      await sleep(450);
      setPipeline({ sign: "done", prove: "active" });

      await sleep(450);
      setPipeline({ sign: "done", prove: "done", verify: "active" });

      // ...and submits them to the ledger's normal endpoint, in order.
      const responses = [];
      for (const body of bodies) responses.push(await api.submitTransaction(body));
      const { status, data: last } = responses[responses.length - 1];
      if (status === 400) {
        // bad input (e.g. a fractional amount): not an attack result at all
        setPipeline({});
        setResult(null);
        toast(last.reason, "error");
        return;
      }
      const data = {
        ...last,
        attack: attackId,
        balance: info.balance,
        first_attempt: responses.length > 1 ? responses[0].data : undefined,
        second_attempt: responses.length > 1 ? last : undefined,
      };

      await sleep(400);

      // The attack should always be rejected. If somehow accepted, that's
      // a real failure of the framework, and we show it as such.
      const blocked = data.accepted === false;
      setPipeline({
        sign: "done",
        prove: "done",
        verify: blocked ? "failed" : "done",
        record: blocked ? "" : "done",
      });

      setResult({ ...data, blocked });
      onBalancesChanged(); // the replay demo's legitimate first payment moves money
      const label = ATTACKS.find((a) => a.id === attackId)?.label;
      toast(
        blocked ? `Caught! ${label} blocked at Ledger Verify` : `${label} was NOT blocked`,
        blocked ? "success" : "error"
      );
    } catch {
      setPipeline({ sign: "failed" });
      setResult({ blocked: false, reason: "Could not reach the backend server." });
      toast("Backend unreachable", "error");
    } finally {
      setRunningAttack(null);
    }
  }

  const ready = sender && receiverAddr && !runningAttack;

  return (
    <div>
      <PageHeader
        step="Security"
        icon="shield"
        title="Attack Demo"
        lede="Seven real attacks against the live backend. Every one should stop at Ledger Verify."
      >
        Each button builds the malicious request in this browser, the way an
        outside attacker would, and sends it to the ledger's normal payment
        endpoint. The server has no attack mode: it just runs its real checks.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            <span className="step-num">1</span> Pick a victim transaction
          </h3>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="atk-from">From wallet (victim)</label>
            <select id="atk-from" value={senderAddr} onChange={(e) => setSenderAddr(e.target.value)}>
              <option value="">Select sender…</option>
              {wallets.map((w) => (
                <option key={w.address} value={w.address}>
                  {w.label} · ₹{formatINR(w.balance)}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="atk-to">To wallet</label>
            <select id="atk-to" value={receiverAddr} onChange={(e) => setReceiverAddr(e.target.value)}>
              <option value="">Select receiver…</option>
              {wallets
                .filter((w) => w.address !== senderAddr)
                .map((w) => (
                  <option key={w.address} value={w.address}>
                    {w.label} ({w.address.slice(0, 8)}…)
                  </option>
                ))}
            </select>
          </div>
          <div className="field narrow">
            <label htmlFor="atk-amount">Amount</label>
            <div className="input-prefix">
              <span>₹</span>
              <input
                id="atk-amount"
                type="number"
                min="1"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card-head" style={{ marginTop: 8 }}>
          <h3>
            <span className="step-num">2</span> Launch an attack
          </h3>
        </div>
        <div className="attack-grid">
          {ATTACKS.map((a) => (
            <button
              key={a.id}
              className={`attack-btn ${runningAttack === a.id ? "running" : ""}`}
              onClick={() => runAttack(a.id)}
              disabled={!ready}
            >
              <span className="attack-icon">
                <Icon name={a.icon} size={18} />
              </span>
              <span className="attack-label">{a.label}</span>
              <span className="attack-desc">{a.desc}</span>
              <span className="attack-cta">
                {runningAttack === a.id ? <Spinner size={12} /> : <Icon name="send" size={12} />}
                {runningAttack === a.id ? "Attacking…" : "Launch attack"}
              </span>
            </button>
          ))}
        </div>

        {wallets.length < 2 && (
          <p className="hint">
            <Icon name="info" size={14} />
            Create at least two wallets first, in the Wallet tab.
          </p>
        )}

        <Pipeline status={pipeline} />

        {result && (
          <div className={`result-banner delayed ${result.blocked ? "success" : "error"}`}>
            <span className="banner-icon">
              <Icon name={result.blocked ? "shield" : "x"} size={14} />
            </span>
            <div className="banner-body">
              <span className="banner-title">
                {result.blocked ? "Attack caught and blocked" : "Warning: attack was not blocked"}
              </span>
              {result.reason}
              {result.attack === "overspend" && (
                <div style={{ marginTop: 8, fontSize: 12.5 }}>
                  Victim balance ₹{formatINR(result.balance)} · attempted ₹
                  {formatINR(result.transaction?.amount)}
                </div>
              )}
              {result.attack === "replay" && (
                <div style={{ marginTop: 8, fontSize: 12.5 }}>
                  First submission:{" "}
                  <span className={`tag ${result.first_attempt?.accepted ? "ok" : "blocked"}`}>
                    {result.first_attempt?.accepted ? "accepted (legitimate)" : "rejected"}
                  </span>{" "}
                  · Replay:{" "}
                  <span className={`tag ${result.second_attempt?.accepted ? "ok" : "blocked"}`}>
                    {result.second_attempt?.accepted ? "accepted" : "rejected"}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
