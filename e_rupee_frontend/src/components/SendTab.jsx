import { useState } from "react";
import { api } from "../api";
import { buildSubmission, createTransaction } from "../crypto/wallet";
import Pipeline from "./Pipeline";
import { Hash, Icon, PageHeader, Spinner, formatINR, useToast } from "./ui";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AML_THRESHOLD = 200000;

export default function SendTab({ wallets, onDisclosureCreated, onBalancesChanged }) {
  const [senderAddr, setSenderAddr] = useState("");
  const [receiverAddr, setReceiverAddr] = useState("");
  const [amount, setAmount] = useState("500");
  const [pipeline, setPipeline] = useState({});
  const [result, setResult] = useState(null);
  const [sending, setSending] = useState(false);
  const toast = useToast();

  const sender = wallets.find((w) => w.address === senderAddr);
  const willFlag = Number(amount) >= AML_THRESHOLD;

  async function handleSend() {
    if (!sender || !receiverAddr || !amount) return;
    setSending(true);
    setResult(null);
    setPipeline({ sign: "active" });

    try {
      // Signing and proving happen right here in the browser: the private
      // key is never sent anywhere. Only the nonce is fetched first.
      const { status: infoStatus, data: info } = await api.getWallet(sender.address);
      if (infoStatus !== 200) throw new Error("unknown wallet");
      const tx = createTransaction(sender.address, receiverAddr, Number(amount), info.next_nonce);
      await sleep(500);
      setPipeline({ sign: "done", prove: "active" });

      const body = buildSubmission(tx, sender.private_key, sender.public_key);
      await sleep(500);
      setPipeline({ sign: "done", prove: "done", verify: "active" });

      const { data } = await api.submitTransaction(body);

      await sleep(400);

      if (data.accepted) {
        setPipeline({ sign: "done", prove: "done", verify: "done", record: "done" });
      } else {
        setPipeline({ sign: "done", prove: "done", verify: "failed" });
      }

      setResult(data);

      if (data.accepted) {
        toast(
          data.requires_disclosure
            ? `₹${formatINR(amount)} recorded - flagged for AML disclosure`
            : `₹${formatINR(amount)} sent - stayed fully private`,
          "success"
        );
      } else {
        toast("Transaction rejected by the ledger", "error");
      }

      if (data.accepted && data.requires_disclosure && data.commitment) {
        onDisclosureCreated(data.commitment);
      }
      if (data.accepted) onBalancesChanged();
    } catch {
      setPipeline({ sign: "failed" });
      setResult({ accepted: false, reason: "Could not reach the backend server." });
      toast("Backend unreachable", "error");
    } finally {
      setSending(false);
    }
  }

  const canSend = !sending && sender && receiverAddr && amount;

  return (
    <div>
      <PageHeader
        step="Payments"
        icon="send"
        title="Send e-Rupees"
        lede="Every transfer is signed, proven and verified before the ledger records anything."
      >
        Watch the pipeline below: this browser signs the payment and builds the
        zero-knowledge proof, then the ledger runs its checks. Only the signature
        and proof travel over the network, never the private key.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>Transfer</h3>
          {amount && (
            <span className={`tag ${willFlag ? "flagged" : "private"}`}>
              <Icon name={willFlag ? "lock" : "shield"} size={12} />
              {willFlag ? "Will trigger AML disclosure" : "Private if under the 24h limit"}
            </span>
          )}
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="send-from">From wallet</label>
            <select id="send-from" value={senderAddr} onChange={(e) => setSenderAddr(e.target.value)}>
              <option value="">Select sender…</option>
              {wallets.map((w) => (
                <option key={w.address} value={w.address}>
                  {w.label} · ₹{formatINR(w.balance)}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="send-to">To wallet</label>
            <select id="send-to" value={receiverAddr} onChange={(e) => setReceiverAddr(e.target.value)}>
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
            <label htmlFor="send-amount">Amount</label>
            <div className="input-prefix">
              <span>₹</span>
              <input
                id="send-amount"
                type="number"
                min="1"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
          </div>

          <button className="btn gold" onClick={handleSend} disabled={!canSend}>
            {sending ? <Spinner /> : <Icon name="send" size={16} />}
            {sending ? "Processing…" : `Send ₹${formatINR(amount) || "0"}`}
          </button>
        </div>

        <p className="hint">
          <Icon name="info" size={14} />
          Amounts of ₹2,00,000 or more are sealed into an encrypted disclosure package
          (see the Compliance tab) instead of staying fully private. So are smaller payments
          once a wallet's 24-hour total passes ₹2,00,000, which stops splitting a big payment up.
        </p>

        <Pipeline status={pipeline} />

        {result && (
          <div className={`result-banner delayed ${result.accepted ? "success" : "error"}`}>
            <span className="banner-icon">
              <Icon name={result.accepted ? "check" : "x"} size={14} />
            </span>
            <div className="banner-body">
              <span className="banner-title">
                {result.accepted ? "Accepted onto the ledger" : "Rejected"}
                {result.accepted && (
                  <span
                    className={`tag ${result.requires_disclosure ? "flagged" : "private"}`}
                    style={{ marginLeft: 10 }}
                  >
                    {result.requires_disclosure ? "Flagged for AML disclosure" : "Stayed fully private"}
                  </span>
                )}
              </span>
              {result.reason}
              {result.disclosure_reason === "structuring" && (
                <div style={{ marginTop: 8 }}>
                  <strong>Split payments detected:</strong> this wallet has now sent ₹
                  {formatINR(result.window_total)} in 24 hours, over the ₹2,00,000 limit, so this
                  payment was sealed for the regulator even though it is small on its own.
                </div>
              )}
              {result.requires_disclosure && result.commitment && (
                <div style={{ marginTop: 8 }}>
                  Disclosure package for ledger entry <Hash value={result.commitment} /> is
                  ready in the Compliance tab.
                </div>
              )}
            </div>
          </div>
        )}

        {wallets.length < 2 && (
          <p className="hint" style={{ marginTop: 16 }}>
            <Icon name="info" size={14} />
            Create at least two wallets first, in the Wallet tab.
          </p>
        )}
      </div>
    </div>
  );
}
