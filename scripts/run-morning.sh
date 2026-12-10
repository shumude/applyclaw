#!/bin/bash
# run-morning.sh: the daily run. Scan, optional extra discovery, digest, triage.
# Works on macOS and Linux. Run it by hand (npm run today), from a schedule, or
# from the "Run scan" button in the review page.
#
# On a server that syncs a private data repo, wrap it:
#   scripts/vm-cron-wrapper.sh scripts/run-morning.sh

set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"
export PATH=$PATH:/opt/homebrew/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.npm-global/bin:$HOME/.local/bin

# True when NAME is set in the environment or has a value in .env
has_setting() {
  [ -n "${!1}" ] && return 0
  [ -f .env ] && grep -Eq "^[[:space:]]*$1=[\"']?[^\"'[:space:]#]" .env
}

# "Pause daily run" in the review page writes this file. Scheduled runs skip
# while it exists; pressing "Run scan" yourself still works.
if [ -f data/.cron-paused ] && [ -z "$RUN_FROM_UI" ]; then
  echo "[$(date +%F\ %H:%M)] daily run is paused, skipping"
  exit 0
fi

stamp() { echo "[$(date +%F\ %H:%M)] morning chain: $1"; }

stamp scan
node scripts/scan.mjs

if has_setting BRIGHTDATA_API_KEY; then
  stamp discover-bd
  node scripts/discover-bd.mjs || echo "  discover-bd failed (non-fatal)"
fi

if has_setting HANDSHAKE_SCHOOL_SLUG; then
  stamp scan-handshake
  if command -v xvfb-run >/dev/null 2>&1 && [ -z "$DISPLAY" ]; then
    xvfb-run --auto-servernum node scripts/scan-handshake.mjs || echo "  scan-handshake failed (non-fatal)"
  else
    node scripts/scan-handshake.mjs || echo "  scan-handshake failed (non-fatal)"
  fi
fi

stamp digest
# digest sends its own Telegram; suppress with NOTIFY_SILENT to avoid double-ping
NOTIFY_SILENT=1 node scripts/daily-digest.mjs || echo "  digest failed (non-fatal)"

stamp triage
node scripts/triage.mjs

echo "[$(date +%F\ %H:%M)] morning chain done"
