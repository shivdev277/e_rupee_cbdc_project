import { useEffect, useState } from "react";

/*
 * useState that survives a page refresh (localStorage), so a reload in the
 * middle of a presentation doesn't lose wallets or offline coins.
 *
 * Storage can be unavailable (private windows, blocked site data): every
 * access is wrapped, and the app simply falls back to in-memory state.
 *
 * DEMO ONLY: this stores private keys in the browser's storage. A real wallet
 * keeps them in the phone's secure hardware.
 */
const PREFIX = "erupee-demo-v1:";

export function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function clearStored(keys) {
  try {
    keys.forEach((k) => localStorage.removeItem(PREFIX + k));
  } catch {
    /* storage unavailable: nothing to clear */
  }
}

export function usePersistentState(key, initial) {
  const [value, setValue] = useState(() => readStored(key, initial));
  useEffect(() => {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    } catch {
      /* storage full or blocked: keep working in memory */
    }
  }, [key, value]);
  return [value, setValue];
}
