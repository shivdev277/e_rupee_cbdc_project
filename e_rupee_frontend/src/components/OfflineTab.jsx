import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { api } from "../api";
import {
  createPayment,
  loadMessage,
  newTokenRequest,
  nowSeconds,
  pickCoins,
  signDigest,
  splitIntoDenominations,
  verifyOnDevice,
} from "../offline/cash";
import { decodePayment, encodePayment } from "../offline/qr";
import { Hash, Icon, PageHeader, Spinner, formatINR, useToast } from "./ui";

const EMPTY_PHONE = { coins: [], inbox: [], airplane: false, lastCheck: null, lastSync: null };

const isExpired = (coin, now) => now > coin.token.expires_at;
const sum = (coins) => coins.reduce((s, c) => s + c.token.value, 0);

/* ------------------------------------------------------------------ shell */
function PhoneShell({ wallet, state, role, onToggleAirplane, children }) {
  return (
    <div className={`phone ${state.airplane ? "airplane" : ""}`}>
      <div className="phone-screen">
        <div className="phone-status">
          <span className="phone-role">{role}</span>
          <button
            type="button"
            className={`net-toggle ${state.airplane ? "off" : "on"}`}
            onClick={onToggleAirplane}
            aria-pressed={state.airplane}
            title="Toggle airplane mode"
          >
            <Icon name={state.airplane ? "plane" : "wifi"} size={13} />
            {state.airplane ? "Airplane mode" : "Online"}
          </button>
        </div>
        <div className="phone-owner">
          <span className="avatar">{wallet.label.match(/\(([A-Z])/)?.[1] || wallet.label.slice(-1)}</span>
          <div>
            <div className="wallet-name">{wallet.label}</div>
            <div className="phone-balance">
              Online balance ₹{formatINR(wallet.balance)}
              {wallet.frozen && (
                <span className="tag blocked" style={{ marginLeft: 6 }}>
                  frozen
                </span>
              )}
            </div>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}

const NeedsNetwork = ({ airplane, children }) =>
  airplane ? (
    <span className="needs-net">
      <Icon name="plane" size={12} /> needs network
    </span>
  ) : (
    children
  );

/* ------------------------------------------------------------------ payer */
function PayerPhone({ wallet, payee, state, config, busy, actions }) {
  const [loadAmount, setLoadAmount] = useState("1000");
  const [payAmount, setPayAmount] = useState("200");
  const [tampered, setTampered] = useState(false);
  const now = nowSeconds();
  const usable = state.coins.filter((c) => !c.spent && !isExpired(c, now));

  return (
    <PhoneShell wallet={wallet} state={state} role="Paying phone" onToggleAirplane={actions.toggleAirplane}>
      <section className="phone-section">
        <div className="phone-label">
          Offline purse <strong>₹{formatINR(sum(usable))}</strong>
        </div>
        <div className="coin-row">
          {state.coins.length === 0 && <span className="muted-small">No offline coins yet</span>}
          {state.coins.map((c) => (
            <span
              key={c.token.serial}
              className={`coin ${c.spent ? "spent" : ""} ${isExpired(c, now) ? "expired" : ""}`}
              title={`serial ${c.token.serial.slice(0, 12)}…${c.spent ? " (spent)" : ""}`}
            >
              ₹{c.token.value}
            </span>
          ))}
        </div>
      </section>

      <section className="phone-section">
        <div className="phone-label">1 · Load from online balance</div>
        <div className="phone-row">
          <div className="input-prefix">
            <span>₹</span>
            <input
              type="number"
              min="10"
              step="10"
              value={loadAmount}
              onChange={(e) => setLoadAmount(e.target.value)}
              aria-label="Amount to load"
            />
          </div>
          <NeedsNetwork airplane={state.airplane}>
            <button
              className="btn gold small"
              disabled={!!busy || wallet.frozen}
              onClick={() => actions.load(Number(loadAmount))}
            >
              {busy === "load" ? <Spinner size={12} /> : <Icon name="plus" size={14} />}
              Load
            </button>
          </NeedsNetwork>
        </div>
        <p className="muted-small">Up to ₹{formatINR(config.load_cap)} offline. Coins expire in 7 days.</p>
      </section>

      <section className="phone-section">
        <div className="phone-label">2 · Pay {payee ? payee.label : "…"} (works offline)</div>
        <div className="phone-row">
          <div className="input-prefix">
            <span>₹</span>
            <input
              type="number"
              min="10"
              step="10"
              value={payAmount}
              onChange={(e) => setPayAmount(e.target.value)}
              aria-label="Amount to pay"
            />
          </div>
          <button
            className="btn gold small"
            disabled={!payee || !!busy || state.coins.length === 0}
            onClick={() => actions.pay(Number(payAmount), tampered)}
          >
            <Icon name="qr" size={14} />
            Show QR
          </button>
        </div>
        <label className={`tamper-toggle ${tampered ? "on" : ""}`}>
          <input type="checkbox" checked={tampered} onChange={(e) => setTampered(e.target.checked)} />
          Tampered wallet: re-spend coins already spent (attack)
        </label>
      </section>

      <section className="phone-section">
        <NeedsNetwork airplane={state.airplane}>
          <button
            className="btn outline small"
            disabled={!!busy || usable.length === 0}
            onClick={actions.returnUnspent}
          >
            {busy === "return" ? <Spinner size={12} /> : <Icon name="replay" size={14} />}
            Return unspent coins online
          </button>
        </NeedsNetwork>
      </section>
    </PhoneShell>
  );
}

/* ------------------------------------------------------------------ payee */
function PayeePhone({ wallet, state, inFlight, busy, actions }) {
  const pending = state.inbox.reduce((s, item) => s + item.total, 0);
  const check = state.lastCheck;
  const sync = state.lastSync;

  return (
    <PhoneShell wallet={wallet} state={state} role="Receiving phone" onToggleAirplane={actions.toggleAirplane}>
      <section className="phone-section">
        <div className="phone-label">3 · Scan and verify (no network)</div>
        <button className="btn gold small" disabled={!inFlight || !!busy} onClick={actions.scan}>
          <Icon name="qr" size={14} />
          {inFlight ? `Scan ₹${formatINR(inFlight.total)} payment` : "Waiting for a QR code"}
        </button>
        {check && (
          <div className={`verify-box ${check.ok ? "ok" : "fail"}`} key={check.at}>
            <div className="verify-title">
              {check.ok
                ? `Accepted ₹${formatINR(check.total)} offline`
                : "Payment refused"}
            </div>
            <ul className="checklist">
              {check.checks.map((c, i) => (
                <li key={c.label} className={c.ok ? "" : "fail"} style={{ animationDelay: `${i * 90}ms` }}>
                  <span className="mark">
                    <Icon name={c.ok ? "check" : "x"} size={11} />
                  </span>
                  {c.label}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section className="phone-section">
        <div className="phone-label">
          4 · Waiting to sync <strong>₹{formatINR(pending)}</strong>
          <span className="muted-small"> ({state.inbox.length} payment{state.inbox.length === 1 ? "" : "s"})</span>
        </div>
        <NeedsNetwork airplane={state.airplane}>
          <button className="btn outline small" disabled={!!busy || state.inbox.length === 0} onClick={actions.sync}>
            {busy === "sync" ? <Spinner size={12} /> : <Icon name="wifi" size={14} />}
            Sync with RBI ledger
          </button>
        </NeedsNetwork>
        {sync && (
          <ul className="sync-results" key={sync.at}>
            {sync.settled > 0 && (
              <li className="ok">
                <Icon name="check" size={12} /> ₹{formatINR(sync.settledTotal)} settled into your account
              </li>
            )}
            {sync.duplicates > 0 && (
              <li className="neutral">
                <Icon name="info" size={12} /> {sync.duplicates} coin(s) were already settled
              </li>
            )}
            {sync.frauds > 0 && (
              <li className="bad">
                <Icon name="shield" size={12} /> Double-spend detected: payer identified, you were compensated
              </li>
            )}
            {sync.rejected.map((reason, i) => (
              <li className="bad" key={i}>
                <Icon name="x" size={12} /> Rejected: {reason}
              </li>
            ))}
          </ul>
        )}
      </section>
    </PhoneShell>
  );
}

/* ------------------------------------------------------------------ tab */
export default function OfflineTab({ wallets, offline, setOffline, config, setConfig, onBalancesChanged }) {
  const [payerAddr, setPayerAddr] = useState(wallets[0]?.address || "");
  const [payeeAddr, setPayeeAddr] = useState(wallets[1]?.address || "");
  const [inFlight, setInFlight] = useState(null); // { code, qr, total, coins, to }
  const [busy, setBusy] = useState({}); // address -> action
  const [fraudAlerts, setFraudAlerts] = useState([]);
  const toast = useToast();

  // Phones download the RBI issuer key while online, and keep it for offline checks.
  useEffect(() => {
    if (config) return;
    api
      .offlineConfig()
      .then(({ status, data }) => status === 200 && setConfig(data))
      .catch(() => {});
  }, [config, setConfig]);

  const payer = wallets.find((w) => w.address === payerAddr);
  const payee = wallets.find((w) => w.address === payeeAddr);
  const phone = (addr) => offline[addr] || EMPTY_PHONE;
  const labelOf = (addr) => wallets.find((w) => w.address === addr)?.label || `${addr.slice(0, 8)}…`;
  const updatePhone = (addr, fn) => setOffline((prev) => ({ ...prev, [addr]: fn(prev[addr] || EMPTY_PHONE) }));
  const setBusyFor = (addr, action) => setBusy((prev) => ({ ...prev, [addr]: action }));

  async function withBusy(addr, action, fn) {
    setBusyFor(addr, action);
    try {
      await fn();
    } catch (e) {
      toast(e.message || "Backend unreachable", "error");
    } finally {
      setBusyFor(addr, null);
    }
  }

  /* --- payer: load coins (online). The wallet key signs in the browser. */
  function load(amount) {
    const purse = sum(phone(payer.address).coins.filter((c) => !c.spent && !isExpired(c, nowSeconds())));
    if (purse + amount > config.load_cap) {
      toast(`The offline purse is capped at ₹${formatINR(config.load_cap)}`, "error");
      return;
    }
    return withBusy(payer.address, "load", async () => {
      const coins = splitIntoDenominations(amount, config.denominations).map(newTokenRequest);
      const requests = coins.map((c) => c.request);
      const { data: info } = await api.getWallet(payer.address);
      const signature = signDigest(payer.private_key, loadMessage(payer.address, info.next_nonce, requests));
      const { data } = await api.offlineLoad({ address: payer.address, nonce: info.next_nonce, requests, signature });
      if (!data.accepted) throw new Error(data.reason);
      const secretsBySerial = Object.fromEntries(coins.map((c) => [c.request.serial, c.secrets]));
      updatePhone(payer.address, (p) => ({
        ...p,
        coins: [...p.coins, ...data.tokens.map((t) => ({ token: t, secrets: secretsBySerial[t.serial], spent: false }))],
      }));
      await onBalancesChanged();
      toast(`₹${formatINR(amount)} loaded as ${data.tokens.length} offline coins`, "success");
    });
  }

  /* --- payer: pay offline. No network call anywhere in here. */
  async function pay(amount, tampered) {
    if (!(amount > 0) || amount % 10) return toast("Pay a multiple of ₹10", "error");
    if (amount > config.payment_cap)
      return toast(`Offline payments are capped at ₹${formatINR(config.payment_cap)}`, "error");
    const now = nowSeconds();
    const coins = phone(payer.address).coins.filter((c) => !isExpired(c, now));
    // An honest wallet (secure element) only spends unspent coins. The
    // tampered wallet deliberately re-uses spent ones: the double-spend attack.
    const chosen = tampered
      ? pickCoins(coins.filter((c) => c.spent), amount) || pickCoins(coins, amount)
      : pickCoins(coins.filter((c) => !c.spent), amount);
    if (!chosen) return toast(`Can't make exactly ₹${formatINR(amount)} from these coins`, "error");

    const bundle = createPayment(chosen, payee.address, now);
    const code = encodePayment(bundle);
    const serials = new Set(chosen.map((c) => c.token.serial));
    updatePhone(payer.address, (p) => ({
      ...p,
      coins: p.coins.map((c) => (serials.has(c.token.serial) ? { ...c, spent: true } : c)),
    }));
    let qr = null;
    try {
      qr = await QRCode.toDataURL(code, {
        errorCorrectionLevel: "L",
        margin: 1,
        width: 240,
        color: { dark: "#0b1f3a", light: "#ffffff" },
      });
    } catch {
      qr = null; // too large for one QR: the code is still handed over (NFC in a real phone)
    }
    setInFlight({ code, qr, total: amount, coins: chosen.length, tampered, to: payee.address });
  }

  /* --- payee: scan + verify offline */
  function scan() {
    const me = payee.address;
    let bundle;
    try {
      bundle = decodePayment(inFlight.code);
    } catch {
      return toast("Unreadable QR code", "error");
    }
    const p = phone(me);
    const seenSerials = new Set(p.inbox.flatMap((item) => item.bundle.spends.map((s) => s.token.serial)));
    const result = verifyOnDevice(bundle, { me, issuerPublicKey: config.issuer_public_key, config, seenSerials });
    updatePhone(me, (ph) => ({
      ...ph,
      lastCheck: { ...result, at: Date.now() },
      inbox: result.ok ? [...ph.inbox, { bundle, total: result.total }] : ph.inbox,
    }));
    if (result.ok) {
      setInFlight(null);
      toast(`₹${formatINR(result.total)} received and verified with no network`, "success");
    } else {
      toast("Payment refused by the receiving phone", "error");
    }
  }

  function summarise(results) {
    const settled = results.filter((r) => r.status === "settled");
    return {
      at: Date.now(),
      settled: settled.length,
      settledTotal: settled.reduce((s, r) => s + r.value, 0),
      duplicates: results.filter((r) => r.status === "duplicate").length,
      frauds: results.filter((r) => r.status === "double_spend").length,
      rejected: results.filter((r) => r.status === "rejected").map((r) => r.reason),
    };
  }

  function recordFrauds(results) {
    const found = results.filter((r) => r.status === "double_spend");
    if (found.length) {
      setFraudAlerts((prev) => [...found.map((r) => ({ ...r, at: Date.now() })), ...prev]);
      toast(`Double-spend caught: ${labelOf(found[0].cheater)} identified and frozen`, "error");
    }
  }

  /* --- payee: sync (online) */
  function sync() {
    const me = payee.address;
    return withBusy(me, "sync", async () => {
      const payments = phone(me).inbox.map((item) => item.bundle);
      const { status, data } = await api.offlineSync(payments);
      if (status !== 200) throw new Error(data.reason);
      updatePhone(me, (p) => ({ ...p, inbox: [], lastSync: summarise(data.results) }));
      recordFrauds(data.results);
      await onBalancesChanged();
    });
  }

  /* --- payer: pay the unspent coins to yourself and settle at once (online) */
  function returnUnspent() {
    const me = payer.address;
    return withBusy(me, "return", async () => {
      const now = nowSeconds();
      const coins = phone(me).coins.filter((c) => !c.spent && !isExpired(c, now));
      const { status, data } = await api.offlineSync([createPayment(coins, me, now)]);
      if (status !== 200) throw new Error(data.reason);
      const back = new Set(data.results.filter((r) => r.status === "settled").map((r) => r.serial));
      updatePhone(me, (p) => ({ ...p, coins: p.coins.filter((c) => !back.has(c.token.serial)) }));
      recordFrauds(data.results);
      await onBalancesChanged();
      toast(`₹${formatINR(sum(coins.filter((c) => back.has(c.token.serial))))} returned to the online balance`, "success");
    });
  }

  const toggleAirplane = (addr) => updatePhone(addr, (p) => ({ ...p, airplane: !p.airplane }));

  return (
    <div>
      <PageHeader
        step="Novelty"
        icon="plane"
        title="Offline Payments"
        lede="Pay with no signal on either phone. Spend a coin twice and the maths reveals who you are."
      >
        Coins are signed by RBI, so the receiving phone verifies them on its own. Each payment
        reveals one point on a secret line hidden in the coin: one point says nothing, but two
        points pin the line down, which is how a double spender gets unmasked when the ledger syncs.
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>
            <Icon name="wallet" size={18} /> Choose the two phones
          </h3>
          {config ? (
            <span className="tag ok">
              <Icon name="check" size={11} /> RBI issuer key cached on phones
            </span>
          ) : (
            <span className="tag neutral">Connect the API once to download the RBI issuer key</span>
          )}
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="off-from">Paying phone</label>
            <select id="off-from" value={payerAddr} onChange={(e) => setPayerAddr(e.target.value)}>
              <option value="">Select wallet…</option>
              {wallets.map((w) => (
                <option key={w.address} value={w.address}>
                  {w.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="off-to">Receiving phone</label>
            <select id="off-to" value={payeeAddr} onChange={(e) => setPayeeAddr(e.target.value)}>
              <option value="">Select wallet…</option>
              {wallets
                .filter((w) => w.address !== payerAddr)
                .map((w) => (
                  <option key={w.address} value={w.address}>
                    {w.label}
                  </option>
                ))}
            </select>
          </div>
        </div>
        {wallets.length < 3 && (
          <p className="hint">
            <Icon name="info" size={14} />
            Create three wallets to try the double-spend: Alice pays Bob, then the same coin to Wallet C.
          </p>
        )}
      </div>

      {payer && payee && config && (
        <div className="card offline-card">
          <div className="offline-stage">
            <PayerPhone
              wallet={payer}
              payee={payee}
              state={phone(payer.address)}
              config={config}
              busy={busy[payer.address]}
              actions={{ load, pay, returnUnspent, toggleAirplane: () => toggleAirplane(payer.address) }}
            />

            <div className="transfer-lane" aria-live="polite">
              {inFlight ? (
                <>
                  <div className="lane-amount">₹{formatINR(inFlight.total)}</div>
                  {inFlight.qr ? (
                    <div className="qr-frame">
                      <img src={inFlight.qr} alt="Offline payment QR code" />
                    </div>
                  ) : (
                    <div className="qr-frame qr-missing">Too large for one QR: sent by tap (NFC)</div>
                  )}
                  <div className="lane-meta">
                    {inFlight.coins} coin{inFlight.coins === 1 ? "" : "s"} · {inFlight.code.length} bytes · to{" "}
                    {labelOf(inFlight.to)}
                  </div>
                  {inFlight.tampered && (
                    <span className="tag blocked">
                      <Icon name="x" size={11} /> tampered wallet
                    </span>
                  )}
                  <span className="tag ok">
                    <Icon name="plane" size={11} /> no network needed
                  </span>
                </>
              ) : (
                <div className="lane-empty">
                  <Icon name="qr" size={28} />
                  <span>The payment QR appears here</span>
                </div>
              )}
              <div className="lane-arrow" aria-hidden="true">
                →
              </div>
            </div>

            <PayeePhone
              wallet={payee}
              state={phone(payee.address)}
              inFlight={inFlight}
              busy={busy[payee.address]}
              actions={{ scan, sync, toggleAirplane: () => toggleAirplane(payee.address) }}
            />
          </div>
        </div>
      )}

      {fraudAlerts.length > 0 && (
        <div className="card fraud-card">
          <div className="card-head">
            <h3>
              <Icon name="shield" size={18} /> Double spenders caught
            </h3>
            <span className="tag blocked">{fraudAlerts.length}</span>
          </div>
          {fraudAlerts.map((f) => (
            <div className="result-banner error" key={`${f.serial}-${f.at}`}>
              <span className="banner-icon">
                <Icon name="shield" size={14} />
              </span>
              <div className="banner-body">
                <span className="banner-title">
                  {labelOf(f.cheater)} spent the same ₹{f.value} coin twice, and has been identified and frozen
                </span>
                Paid {labelOf(f.first_payee)} first (settled), then {labelOf(f.victim)}. {labelOf(f.victim)} was
                compensated ₹{formatINR(f.compensated)} from the cheater's online balance.
                <dl className="reveal-grid">
                  <dt>Coin serial</dt>
                  <dd>
                    <Hash value={f.serial} />
                  </dd>
                  <dt>Point 1</dt>
                  <dd>
                    <Hash value={f.evidence.spends[0].point} /> (paid {labelOf(f.evidence.spends[0].payee)})
                  </dd>
                  <dt>Point 2</dt>
                  <dd>
                    <Hash value={f.evidence.spends[1].point} /> (paid {labelOf(f.evidence.spends[1].payee)})
                  </dd>
                  <dt>Recovered m</dt>
                  <dd>
                    <Hash value={f.evidence.recovered_m} /> matches the coin's commitment, so the escrow opened
                  </dd>
                  <dt>Identity</dt>
                  <dd>
                    <Hash value={f.cheater} /> ({labelOf(f.cheater)})
                  </dd>
                </dl>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <h3>
            <Icon name="info" size={18} /> Demo script
          </h3>
        </div>
        <ol className="demo-steps">
          <li>Load ₹1,000 onto Alice's phone while it is online.</li>
          <li>Switch both phones to airplane mode.</li>
          <li>Alice shows a ₹200 QR, Bob scans it: every check passes with no network.</li>
          <li>
            Switch the receiving phone to Wallet C, tick <em>Tampered wallet</em> and pay ₹200 again. The
            same coin is accepted offline, because no phone can know.
          </li>
          <li>Turn the network back on and sync Bob, then Wallet C: the ledger names Alice and freezes her.</li>
        </ol>
        <div className="callout">
          <Icon name="info" size={16} />
          <span>
            Honest limits: offline double-spending can be deterred and detected, not prevented, without
            trusted hardware. Caps (₹{formatINR(config?.load_cap ?? 2000)} purse, ₹
            {formatINR(config?.payment_cap ?? 500)} per payment) and 7-day expiry bound the risk. The issuer
            sees which wallet loads which coins and is trusted not to log it; production e-cash uses blind
            signatures so even the issuer can't. Coins are single-hop: the receiver syncs before re-spending.
          </span>
        </div>
      </div>
    </div>
  );
}
