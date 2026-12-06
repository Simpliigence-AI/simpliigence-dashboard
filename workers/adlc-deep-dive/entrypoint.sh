#!/bin/sh
# Fetch the ADLC engine at the pinned ref, install it, then run the worker.
set -eu
: "${ADLC_ENGINE_TOKEN:?set ADLC_ENGINE_TOKEN (read-only token for Simpliigence/adlc-accelerator)}"
ENGINE=/opt/adlc-engine
REF="${ADLC_ENGINE_REF:-main}"
rm -rf "$ENGINE"
GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 --branch "$REF" \
  "https://x-access-token:${ADLC_ENGINE_TOKEN}@github.com/Simpliigence/adlc-accelerator" "$ENGINE"
git -C "$ENGINE" remote set-url origin https://github.com/Simpliigence/adlc-accelerator
echo "ADLC engine at $(git -C "$ENGINE" rev-parse --short HEAD) ($REF)"
cd "$ENGINE" && uv sync --quiet --frozen --no-dev
export PATH="$ENGINE/.venv/bin:$PATH"
mkdir -p "$ADLC_HOME" "$CODE_DIR"
exec python3 /app/worker.py
