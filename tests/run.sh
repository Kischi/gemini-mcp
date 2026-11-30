#!/usr/bin/env bash
# End-to-end test against a fake Gemini API: OAuth (DCR, PKCE, refresh rotation),
# MCP tools, slow-image → job_id → check_image, list_jobs, file serving.
# Needs: node 22+, python 3. No Docker, no real API key.
set -euo pipefail
cd "$(dirname "$0")/.."

DATA="$(mktemp -d)"
cleanup() { kill "${MOCK_PID:-}" "${SRV_PID:-}" 2>/dev/null || true; rm -rf "$DATA"; }
trap cleanup EXIT

HASH="$(printf 'correct horse battery' | node server.mjs hash-password)"

DELAY=5000 node tests/mock_gemini.mjs & MOCK_PID=$!
DATA_DIR="$DATA" PORT=8098 PUBLIC_URL=http://localhost:8098 GEMINI_API_KEY=fake \
  ADMIN_PASSWORD_HASH="$HASH" GEMINI_BASE=http://localhost:9555 IMAGE_WAIT_MS=2000 \
  node server.mjs > "$DATA/server.log" 2>&1 & SRV_PID=$!

for i in $(seq 1 20); do curl -fsS localhost:8098/healthz >/dev/null 2>&1 && break; sleep 0.3; done
python3 tests/oauth_flow.py
