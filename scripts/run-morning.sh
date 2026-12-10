#!/bin/bash
# run-morning.sh — chains scan → digest → triage in one cron call.
# Wrap with vm-cron-wrapper.sh to get pull/push behavior.
#
# Usage from cron:
#   ~/applyclaw/scripts/vm-cron-wrapper.sh ~/applyclaw/scripts/run-morning.sh

set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"
export PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.npm-global/bin

echo "[$(date +%F\ %H:%M)] morning chain: scan"
node "$REPO"/scripts/scan.mjs

echo "[$(date +%F\ %H:%M)] morning chain: discover-bd"
node "$REPO"/scripts/discover-bd.mjs || echo "  discover-bd failed (non-fatal)"

echo "[$(date +%F\ %H:%M)] morning chain: scan-handshake"
xvfb-run --auto-servernum node "$REPO"/scripts/scan-handshake.mjs || echo "  scan-handshake failed (non-fatal)"

echo "[$(date +%F\ %H:%M)] morning chain: digest"
# digest sends its own Telegram; suppress with NOTIFY_SILENT to avoid double-ping
NOTIFY_SILENT=1 node "$REPO"/scripts/daily-digest.mjs

echo "[$(date +%F\ %H:%M)] morning chain: triage"
node "$REPO"/scripts/triage.mjs

echo "[$(date +%F\ %H:%M)] morning chain done"
