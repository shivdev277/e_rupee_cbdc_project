# e₹ Secure console (frontend)

React + Vite console for the e-Rupee demo. See the [root README](../README.md) for
setup, architecture and the demo script.

- `npm run dev`: console on http://localhost:5173 (expects the API on :5000;
  override with `VITE_API_URL` in `.env.local`)
- `npm run lint` / `npm run build`

All key material is handled in the browser: see `src/crypto/` (wallet, signing,
zero-knowledge proofs, Shamir, attack builders) and `src/offline/` (offline
coins and verifier). `scripts/crypto-interop.mjs` lets the Python test suite run
this code under Node to check both sides agree.
