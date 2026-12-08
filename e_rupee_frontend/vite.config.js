import os from 'node:os'
import basicSsl from '@vitejs/plugin-basic-ssl'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// ERUPEE_PHONE=1 (./run.sh phone): serve on the local network over HTTPS so
// real phones can open the wallet and use their cameras (browsers only allow
// camera access on secure pages). The certificate is self-signed, so each
// phone shows a one-time warning to accept.
const phoneMode = process.env.ERUPEE_PHONE === '1'
const apiTarget = process.env.ERUPEE_API || 'http://127.0.0.1:5000'

function lanAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address
    }
  }
  return 'localhost'
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), ...(phoneMode ? [basicSsl({ name: 'erupee-demo' })] : [])],
  define: {
    'import.meta.env.VITE_PHONE_URL': JSON.stringify(phoneMode ? `https://${lanAddress()}:5173/#/phone` : ''),
  },
  // The browser calls /api on the same origin and Vite forwards it to Flask,
  // so the API itself never has to listen on the network.
  server: {
    host: phoneMode ? '0.0.0.0' : undefined,
    port: 5173,
    proxy: { '/api': apiTarget },
  },
  // ./run.sh phone serves the production build with `vite preview`: no
  // dev-server reload connection to break when a phone goes offline.
  preview: {
    host: phoneMode ? '0.0.0.0' : undefined,
    port: 5173,
    proxy: { '/api': apiTarget },
  },
})
