#!/usr/bin/env bash
# One-command start for the e-Rupee demo.
#
#   ./run.sh          install anything missing, start API + frontend
#   ./run.sh test     run the backend tests and lint, then the frontend build
#
# The API runs on http://127.0.0.1:5000 and the console on http://localhost:5173.
# Ctrl+C stops both.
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
    echo "usage: ./run.sh [start|test]" >&2
    exit 2
    ;;
esac
