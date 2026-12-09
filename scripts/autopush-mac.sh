#!/bin/bash
# autopush-mac.sh — runs every 5 min on your laptop via cron
# Pulls VM changes, commits any local edits, pushes back.
# Quiet on no-op (so cron doesn't spam logs).

set -e
cd "$(dirname "$0")/.."

# Pull first (fast-forward only — hard fail if conflict so we know to fix manually)
if ! git pull --quiet --ff-only origin main 2>/dev/null; then
  # If pull failed due to local changes, try with autostash
  git pull --quiet --rebase --autostash origin main 2>&1 || {
    echo "[$(date +%F\ %H:%M)] autopush: pull conflict, manual intervention needed" >&2
    node scripts/notify.mjs "⚠️ <b>autopush-mac</b>: git pull failed. Manual intervention needed on Mac." 2>/dev/null || true
    exit 1
  }
fi

# Bail if no changes
[ -z "$(git status --porcelain)" ] && exit 0

# Commit and push
git add -A
git commit -m "auto: $(date +%F\ %H:%M) from Mac" --quiet
git push --quiet origin main || {
  node scripts/notify.mjs "⚠️ <b>autopush-mac</b>: git push failed." 2>/dev/null || true
  exit 1
}
