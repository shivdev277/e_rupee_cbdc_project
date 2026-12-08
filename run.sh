#!/usr/bin/env bash
# One-command start for the e-Rupee demo.
#
#   ./run.sh          install anything missing, start API + console (this laptop only)
#   ./run.sh phone    same, but serve over HTTPS on your Wi-Fi so real phones
#                     can open the wallet at https://<laptop-ip>:5173/#/phone
#   ./run.sh test     run the backend tests and lint, then the frontend build
#
# The API always stays on 127.0.0.1:5000; the console proxies /api to it.
# Ctrl+C stops everything.
set -euo pipefail
cd "$(dirname "$0")"

PYTHON="${PYTHON:-python3}"

setup() {
  if [ ! -x venv/bin/python ]; then
    echo "==> Creating Python virtualenv"
    "$PYTHON" -m venv venv
  fi
  echo "==> Python dependencies"
  venv/bin/pip install --quiet -r requirements-dev.txt
  if [ ! -d e_rupee_frontend/node_modules ]; then
    echo "==> Frontend dependencies"
    (cd e_rupee_frontend && npm install --no-audit --no-fund)
  fi
}

case "${1:-start}" in
  test)
    setup
    echo "==> Backend tests"
    venv/bin/python -m pytest -q
    echo "==> Threat report"
    venv/bin/python tests/attack_simulations.py | tail -n 4
    echo "==> Python lint"
    venv/bin/ruff check .
    echo "==> Frontend lint + build"
    (cd e_rupee_frontend && npm run lint && npm run build)
    ;;
  phone)
    setup
    echo "==> Starting API on http://127.0.0.1:5000 (reached through the console's /api proxy)"
    venv/bin/python api/app.py &
    API_PID=$!
    trap 'kill "$API_PID" 2>/dev/null || true' EXIT INT TERM
    echo "==> Building the phone wallet"
    (cd e_rupee_frontend && ERUPEE_PHONE=1 npx vite build --logLevel warn)
    echo "==> Serving over HTTPS on your network. On each phone open the 'Network' URL below"
    echo "    plus /#/phone (or scan the QR on the console's Offline Pay tab)."
    echo "    Accept the certificate warning: the demo certificate is self-signed."
    (cd e_rupee_frontend && ERUPEE_PHONE=1 npx vite preview)
    ;;
  start)
    setup
    echo "==> Starting API on http://127.0.0.1:5000"
    venv/bin/python api/app.py &
    API_PID=$!
    trap 'kill "$API_PID" 2>/dev/null || true' EXIT INT TERM
    echo "==> Starting console on http://localhost:5173"
    (cd e_rupee_frontend && npx vite --port 5173)
    ;;
  *)
    echo "usage: ./run.sh [start|phone|test]" >&2
    exit 2
    ;;
esac
