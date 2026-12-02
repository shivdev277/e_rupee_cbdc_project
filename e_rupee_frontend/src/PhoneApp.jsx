/*
 * Phone view (#/phone): one real phone = one wallet.
 *
 * Flow, like a UPI scan-and-pay but with NO network:
 *   1. Receiver taps Receive and shows a code with their address.
 *   2. Payer taps Pay, scans it, picks an amount, and shows the payment QR
 *      (animated if the payment needs several frames).
 *   3. Receiver scans the payment; their phone verifies it offline.
 *   4. Back online, the receiver syncs and the money settles.
 *
 * Everything lives in this phone's browser storage, so the page can be
 * closed and reopened. Open it once while online (to create the wallet and
 * cache RBI's issuer key) before switching to airplane mode, and don't
 * reload the page while offline.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { BASE_URL, api } from "./api";
import Scanner from "./components/Scanner";
import { Hash, Icon, Spinner, formatINR, useToast } from "./components/ui";
import { generateWallet } from "./crypto/wallet";
import {
  loadCoins,
  makePayment,
  markSpent,
  receivePayment,
  returnCoins,
  sumCoins,
  summariseResults,
  syncPayments,
  usableCoins,
  isExpired,
} from "./offline/purse";
import { decodeReceive, encodeReceive, toFrames } from "./offline/qr";
import { clearStored, usePersistentState } from "./usePersistentState";

const PHONE_KEYS = ["phone-wallet", "phone-coins", "phone-inbox", "phone-seen", "phone-config", "phone-account"];
const QUICK_AMOUNTS = [50, 100, 200, 500];

/* Online = the console server answers. Rechecks every 5s and on network events. */
function useOnline() {
  const [online, setOnline] = useState(false);
  useEffect(() => {
    let alive = true;
    async function check() {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        const res = await fetch(`${BASE_URL}/api/health`, { signal: ctrl.signal, cache: "no-store" });
        clearTimeout(t);
        if (alive) setOnline(res.ok);
      } catch {
        if (alive) setOnline(false);
      }
    }
    check();
    const id = setInterval(check, 5000);
    window.addEventListener("online", check);
    window.addEventListener("offline", check);
    return () => {
      alive = false;
      clearInterval(id);
      window.removeEventListener("online", check);
      window.removeEventListener("offline", check);
    };
  }, []);
  return online;
}

/*
 * While offline the page can't be fetched again, so guard against losing it:
 *  - ask before a reload / leaving the page (browsers show "Leave site?"),
 *  - keep the screen awake, because a locked or backgrounded phone may
 *    discard the tab and reload it later.
 * Phone browsers can't warn when the OS itself kills a background tab;
 * the wake lock and the on-screen reminder cover that case.
 */
function useOfflineGuard(active) {
  useEffect(() => {
    if (!active) return undefined;
    const warn = (e) => {
      e.preventDefault();
      e.returnValue = ""; // older browsers need this to show the prompt
    };
    window.addEventListener("beforeunload", warn);

    let lock = null;
    let released = false;
    const acquire = async () => {
      try {
        if (!released && document.visibilityState === "visible" && navigator.wakeLock) {
          lock = await navigator.wakeLock.request("screen");
        }
      } catch {
        /* not supported or not allowed: the reminder still shows */
      }
    };
    acquire();
    // The browser drops the lock when the page is hidden; take it back on return
    document.addEventListener("visibilitychange", acquire);
    return () => {
      released = true;
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("visibilitychange", acquire);
      lock?.release().catch(() => {});
    };
  }, [active]);
}

function useQrImages(texts) {
  const [images, setImages] = useState([]);
  const key = texts.join("\n");
  useEffect(() => {
    let alive = true;
    Promise.all(
      texts.map((t) =>
        QRCode.toDataURL(t, {
          errorCorrectionLevel: "L",
          margin: 2,
          width: 720, // rendered large, displayed smaller: crisp modules for the camera
          color: { dark: "#0b1f3a", light: "#ffffff" },
        })
      )
    ).then((imgs) => alive && setImages(imgs));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return images;
}

/* Cycles through QR frames so a camera can collect every part. */
function AnimatedQr({ texts, label }) {
  const images = useQrImages(texts);
  const [i, setI] = useState(0);
  useEffect(() => {
    if (images.length < 2) return undefined;
    const id = setInterval(() => setI((n) => (n + 1) % images.length), 700);
    return () => clearInterval(id);
  }, [images.length]);
  if (!images.length) return <div className="p-qr p-qr-loading"><Spinner /></div>;
  return (
    <figure className="p-qr">
      <img src={images[i % images.length]} alt={label} />
      {images.length > 1 && (
        <figcaption>
          Part {(i % images.length) + 1} of {images.length}: hold steady while it cycles
        </figcaption>
      )}
    </figure>
  );
}

function NetPill({ online }) {
  return (
    <span className={`p-net ${online ? "on" : "off"}`}>
      <Icon name={online ? "wifi" : "plane"} size={13} />
      {online ? "Online" : "Offline"}
    </span>
  );
}

/* ------------------------------------------------------------------ */
export default function PhoneApp() {
  const toast = useToast();
  const online = useOnline();
  const [wallet, setWallet] = usePersistentState("phone-wallet", null);
  const [coins, setCoins] = usePersistentState("phone-coins", []);
  const [inbox, setInbox] = usePersistentState("phone-inbox", []);
  const [seen, setSeen] = usePersistentState("phone-seen", []); // serials received here
  const [config, setConfig] = usePersistentState("phone-config", null);
  const [account, setAccount] = usePersistentState("phone-account", null); // last known {balance, frozen}
  const [screen, setScreen] = useState("home"); // home | receive | scan-payment | scan-receiver | amount | show-payment
  const [payee, setPayee] = useState(null); // {address, name}
  const [amount, setAmount] = useState("200");
  const [payment, setPayment] = useState(null); // {code, serials, amount}
  const [check, setCheck] = useState(null);
  const [lastSync, setLastSync] = useState(null);
  const [busy, setBusy] = useState(null);
  const [tampered, setTampered] = useState(false);
  const [name, setName] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const syncingRef = useRef(false);

  const refreshAccount = useCallback(async () => {
    if (!wallet) return;
    try {
      const { status, data } = await api.getWallet(wallet.address);
      if (status === 200) setAccount({ balance: data.balance, frozen: data.frozen });
      else if (status === 404) setAccount({ missing: true });
    } catch {
      /* offline: keep the last known balance */
    }
  }, [wallet, setAccount]);

  // Offline with a wallet on this phone: warn before reloading, keep screen on
  useOfflineGuard(!online && !!wallet);

  // While online: cache RBI's issuer key and refresh the balance
  useEffect(() => {
    if (!online) return;
    api
      .offlineConfig()
      .then(({ status, data }) => status === 200 && setConfig(data))
      .catch(() => {});
    refreshAccount();
  }, [online, refreshAccount, setConfig]);

  async function run(label, fn) {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      toast(e.message || "Something went wrong", "error");
    } finally {
      setBusy(null);
    }
  }

  /* --- setup (online) */
  function createWallet() {
    return run("create", async () => {
      const w = generateWallet(); // keys made here, on the phone
      const { status, data } = await api.registerWallet(w.public_key);
      if (status !== 200) throw new Error(data.reason);
      setWallet({ ...w, name: name.trim() || "My phone" });
      setAccount({ balance: data.balance, frozen: false });
      toast("Wallet created on this phone", "success");
    });
  }

  /* --- load (online) */
  function load(value) {
    return run("load", async () => {
      const fresh = await loadCoins(wallet, value, config, coins);
      setCoins((prev) => [...prev, ...fresh]);
      await refreshAccount();
      toast(`₹${formatINR(value)} loaded as ${fresh.length} offline coins`, "success");
    });
  }

  /* --- sync (online); also runs automatically when the phone reconnects */
  const sync = useCallback(
    async (auto = false) => {
      if (syncingRef.current || !inbox.length) return;
      syncingRef.current = true;
      setBusy("sync");
      try {
        const results = await syncPayments(inbox.map((item) => item.bundle));
        setInbox([]);
        const summary = summariseResults(results);
        setLastSync(summary);
        await refreshAccount();
        if (summary.frauds.length) toast("Double-spend detected: the payer was identified and frozen", "error");
        else if (summary.settled) toast(`₹${formatINR(summary.settledTotal)} settled${auto ? " (auto-sync)" : ""}`, "success");
      } catch (e) {
        if (!auto) toast(e.message || "Sync failed", "error");
      } finally {
        syncingRef.current = false;
        setBusy(null);
      }
    },
    [inbox, setInbox, refreshAccount, toast]
  );

  useEffect(() => {
    if (online && inbox.length) sync(true);
  }, [online, inbox.length, sync]);

  /* --- pay (offline): scan receiver -> amount -> show QR */
  function onReceiverScanned(text) {
    try {
      const target = decodeReceive(text);
      if (target.address === wallet.address) throw new Error("That's this phone's own code");
      setPayee(target);
      setScreen("amount");
    } catch (e) {
      toast(e.message, "error");
      setScreen("home");
    }
  }

  function createPaymentQr() {
    try {
      const p = makePayment(coins, Number(amount), payee.address, config, { tampered });
      setCoins((prev) => markSpent(prev, p.serials)); // the secure element marks them spent
      setPayment({ ...p, amount: Number(amount) });
      setScreen("show-payment");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function cancelPayment() {
    // Only safe if the receiver did NOT scan it; otherwise re-spending is a double-spend
    if (!tampered) setCoins((prev) => markSpent(prev, payment.serials, false));
    setPayment(null);
    setScreen("home");
  }

  /* --- receive (offline): verify the scanned payment on this phone */
  function onPaymentScanned(code) {
    try {
      const seenSerials = new Set([...seen, ...inbox.flatMap((i) => i.bundle.spends.map((s) => s.token.serial))]);
      const { bundle, result } = receivePayment(code, { me: wallet.address, config, seenSerials });
      setCheck({ ...result, at: Date.now() });
      if (result.ok) {
        const serials = bundle.spends.map((s) => s.token.serial);
        setInbox((prev) => [...prev, { bundle, total: result.total, at: Date.now() }]);
        setSeen((prev) => [...prev, ...serials]);
        toast(`₹${formatINR(result.total)} received, verified with no network`, "success");
      } else {
        toast("Payment refused", "error");
      }
      setScreen("receive-result");
    } catch (e) {
      toast(e.message, "error"); // not an e₹ payment QR: back to the receive screen
      setScreen("receive");
    }
  }

  function returnUnspent() {
    return run("return", async () => {
      const { returned } = await returnCoins(coins, wallet.address);
      const back = new Set(returned);
      setCoins((prev) => prev.filter((c) => !back.has(c.token.serial)));
      await refreshAccount();
      toast(`${returned.length} coin(s) returned to your online balance`, "success");
    });
  }

  function resetPhone() {
    if (!confirmReset) {
      setConfirmReset(true);
      setTimeout(() => setConfirmReset(false), 4000);
      return;
    }
    clearStored(PHONE_KEYS);
    window.location.reload();
  }

  const purse = usableCoins(coins);
  const pendingTotal = inbox.reduce((s, i) => s + i.total, 0);

  /* ------------------------------------------------------------ screens */
  if (!wallet) {
    return (
      <div className="phone-app">
        <header className="p-head">
          <div className="hero-mark">e₹</div>
          <div className="p-title">e₹ Wallet</div>
          <NetPill online={online} />
        </header>
        <section className="p-card">
          <h2>Set up this phone</h2>
          <p className="p-muted">
            Your keys are generated here and never leave this phone. Do this while connected to the demo
            Wi-Fi.
          </p>
          <label className="p-label" htmlFor="p-name">
            Name shown to people paying you
          </label>
          <input
            id="p-name"
            className="p-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Alice"
            maxLength={24}
          />
          <button className="btn gold p-wide" onClick={createWallet} disabled={!online || busy === "create"}>
            {busy === "create" ? <Spinner /> : <Icon name="wallet" size={16} />}
            {online ? "Create my wallet" : "Connect to the demo Wi-Fi first"}
          </button>
        </section>
      </div>
    );
  }

  if (screen === "scan-receiver") {
    return (
      <Scanner
        title="Scan the receiver's code"
        hint="Ask them to tap Receive and show you their code."
        onResult={onReceiverScanned}
        onClose={() => setScreen("home")}
        offline={!online}
      />
    );
  }

  if (screen === "scan-payment") {
    return (
      <Scanner
        title="Scan the payment"
        hint="Point the camera at the payer's QR. Multi-part codes fill in as they cycle."
        onResult={onPaymentScanned}
        onClose={() => setScreen("receive")}
        offline={!online}
      />
    );
  }

  return (
    <div className="phone-app">
      <header className="p-head">
        <div className="hero-mark">e₹</div>
        <div>
          <div className="p-title">{wallet.name}</div>
          <div className="p-addr">{wallet.address.slice(0, 10)}…</div>
        </div>
        <NetPill online={online} />
      </header>

      {!online && (
        <div className="p-offline-note" role="status">
          <Icon name="plane" size={14} />
          <span>
            <strong>Offline:</strong> pay and receive work. Don't reload or leave this page until you're back
            online.
          </span>
        </div>
      )}

      {account?.frozen && (
        <div className="result-banner error">
          <span className="banner-icon">
            <Icon name="shield" size={14} />
          </span>
          <div className="banner-body">
            <span className="banner-title">Account frozen</span>
            This wallet spent an offline coin twice and was identified when the ledger synced.
          </div>
        </div>
      )}
      {account?.missing && (
        <div className="result-banner error">
          <span className="banner-icon">
            <Icon name="info" size={14} />
          </span>
          <div className="banner-body">
            This wallet isn't on the server any more (the demo was reset). Reset this phone below.
          </div>
        </div>
      )}

      {screen === "home" && (
        <>
          <section className="p-card p-balances">
            <div>
              <span className="p-label">Offline purse</span>
              <strong className="p-amount">₹{formatINR(sumCoins(purse))}</strong>
            </div>
            <div>
              <span className="p-label">Online balance</span>
              <strong className="p-amount small">
                {account?.balance != null ? `₹${formatINR(account.balance)}` : "—"}
              </strong>
            </div>
            <div className="coin-row">
              {coins.length === 0 && <span className="p-muted">No offline coins yet: load some below.</span>}
              {coins.map((c) => (
                <span
                  key={c.token.serial}
                  className={`coin ${c.spent ? "spent" : ""} ${isExpired(c) ? "expired" : ""}`}
                >
                  ₹{c.token.value}
                </span>
              ))}
            </div>
          </section>

          <div className="p-actions">
            <button className="p-action" onClick={() => setScreen("scan-receiver")} disabled={!config || !coins.length}>
              <Icon name="send" size={22} />
              Pay
            </button>
            <button className="p-action" onClick={() => setScreen("receive")} disabled={!config}>
              <Icon name="qr" size={22} />
              Receive
            </button>
          </div>
          {!config && <p className="p-muted center">Go online once to download RBI's issuer key.</p>}

          <section className="p-card">
            <div className="p-row">
              <span className="p-label">Load from online balance</span>
              {!online && <span className="needs-net"><Icon name="plane" size={12} /> needs network</span>}
            </div>
            <div className="p-chips">
              {[200, 500, 1000, 2000].map((v) => (
                <button key={v} className="btn outline small" disabled={!online || !!busy || !config} onClick={() => load(v)}>
                  {busy === "load" ? <Spinner size={12} /> : null}₹{formatINR(v)}
                </button>
              ))}
            </div>
          </section>

          <section className="p-card">
            <div className="p-row">
              <span className="p-label">
                Waiting to sync <strong>₹{formatINR(pendingTotal)}</strong> ({inbox.length})
              </span>
              <button className="btn outline small" onClick={() => sync(false)} disabled={!online || !inbox.length || !!busy}>
                {busy === "sync" ? <Spinner size={12} /> : <Icon name="wifi" size={14} />}
                Sync
              </button>
            </div>
            <p className="p-muted">Received payments settle automatically when this phone is back online.</p>
            {lastSync && (
              <ul className="sync-results">
                {lastSync.settled > 0 && (
                  <li className="ok">
                    <Icon name="check" size={12} /> ₹{formatINR(lastSync.settledTotal)} settled into your account
                  </li>
                )}
                {lastSync.duplicates > 0 && (
                  <li className="neutral">
                    <Icon name="info" size={12} /> {lastSync.duplicates} coin(s) were already settled
                  </li>
                )}
                {lastSync.frauds.map((f) => (
                  <li className="bad" key={f.serial}>
                    <Icon name="shield" size={12} /> Double-spent coin: payer {f.cheater.slice(0, 8)}… identified and
                    frozen; you were compensated ₹{formatINR(f.compensated)}
                  </li>
                ))}
                {lastSync.rejected.map((r, i) => (
                  <li className="bad" key={i}>
                    <Icon name="x" size={12} /> Rejected: {r}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <details className="p-card p-demo">
            <summary>Demo controls</summary>
            <label className={`tamper-toggle ${tampered ? "on" : ""}`}>
              <input type="checkbox" checked={tampered} onChange={(e) => setTampered(e.target.checked)} />
              Tampered wallet: re-spend coins already spent (double-spend attack)
            </label>
            <button className="btn outline small" onClick={returnUnspent} disabled={!online || !purse.length || !!busy}>
              <Icon name="replay" size={14} /> Return unspent coins online
            </button>
            <button className={`btn small ${confirmReset ? "danger" : "outline"}`} onClick={resetPhone}>
              {confirmReset ? "Tap again: delete this phone's wallet" : "Reset this phone"}
            </button>
            <p className="p-muted">
              Address <Hash value={wallet.address} head={8} tail={4} />
            </p>
          </details>
        </>
      )}

      {screen === "receive" && (
        <section className="p-card center">
          <h2>Receive</h2>
          <p className="p-muted">1. Let the payer scan this code.</p>
          <AnimatedQr texts={[encodeReceive({ address: wallet.address, name: wallet.name })]} label="Your receive code" />
          <p className="p-muted">2. When they show the payment QR, scan it.</p>
          <button className="btn gold p-wide" onClick={() => setScreen("scan-payment")}>
            <Icon name="qr" size={16} /> Scan payment
          </button>
          <button className="btn outline small" onClick={() => setScreen("home")}>
            Back
          </button>
        </section>
      )}

      {screen === "receive-result" && check && (
        <section className="p-card">
          <div className={`verify-box ${check.ok ? "ok" : "fail"}`} key={check.at}>
            <div className="verify-title">
              {check.ok ? `Received ₹${formatINR(check.total)}, verified offline` : "Payment refused"}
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
          <p className="p-muted">
            {check.ok
              ? "No network was used. It settles into your account when this phone is back online. The payer's identity isn't revealed to you."
              : "Nothing was added."}
          </p>
          <button className="btn gold p-wide" onClick={() => setScreen("home")}>
            Done
          </button>
        </section>
      )}

      {screen === "amount" && payee && (
        <section className="p-card">
          <h2>Pay {payee.name || "receiver"}</h2>
          <p className="p-muted">
            To <Hash value={payee.address} head={8} tail={4} /> · works offline
          </p>
          <div className="p-chips">
            {QUICK_AMOUNTS.map((v) => (
              <button
                key={v}
                className={`btn small ${Number(amount) === v ? "gold" : "outline"}`}
                onClick={() => setAmount(String(v))}
              >
                ₹{v}
              </button>
            ))}
          </div>
          <div className="input-prefix p-amount-input">
            <span>₹</span>
            <input type="number" min="10" step="10" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          {tampered && (
            <p className="tag blocked">
              <Icon name="x" size={11} /> Tampered wallet: will re-spend already-spent coins
            </p>
          )}
          <button className="btn gold p-wide" onClick={createPaymentQr}>
            <Icon name="qr" size={16} /> Show payment QR
          </button>
          <button className="btn outline small" onClick={() => setScreen("home")}>
            Cancel
          </button>
        </section>
      )}

      {screen === "show-payment" && payment && (
        <section className="p-card center">
          <h2>₹{formatINR(payment.amount)} to {payee?.name || "receiver"}</h2>
          <p className="p-muted">Ask them to tap Scan payment and point their camera here.</p>
          <AnimatedQr texts={toFrames(payment.code)} label="Payment QR code" />
          <p className="p-muted">
            {payment.serials.length} coin{payment.serials.length === 1 ? "" : "s"} · signed on this phone · no network
          </p>
          <button className="btn gold p-wide" onClick={() => setScreen("home")}>
            <Icon name="check" size={16} /> They've scanned it
          </button>
          <button className="btn outline small" onClick={cancelPayment}>
            Cancel (only if they didn't scan)
          </button>
        </section>
      )}

      <footer className="p-foot">
        e₹ Secure demo · {online ? "connected to the console" : "no network: pay and receive still work"}
      </footer>
    </div>
  );
}
