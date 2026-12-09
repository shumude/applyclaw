#!/bin/bash
# vm-cron-wrapper.sh — wraps any applyclaw cron job on the VM.
# Usage: vm-cron-wrapper.sh <command and args>
#
# Behavior:
#   1. cd to repo
#   2. git pull (rebase + autostash)
#   3. run the command
#   4. if anything changed: commit + push
#   5. on any step failure: ping Telegram

set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

# Make sure node + claude are on PATH for cron
export PATH=$PATH:/usr/bin:/usr/local/bin:$HOME/.npm-global/bin

JOB_NAME="${CRON_JOB_NAME:-$(basename "$1")}"
LOG_TAG="[vm-cron $(date +%F\ %H:%M) $JOB_NAME]"

# Pause flag — UI button writes this file. When present, skip the job
# entirely, indefinitely, until the flag is explicitly removed (UI Resume
# button or `rm data/.cron-paused`). NO auto-expiry: a pause means paused
# until the user says otherwise. Stop must mean stop.
PAUSE_FILE="$REPO/data/.cron-paused"
if [ -f "$PAUSE_FILE" ]; then
  AGE_SECS=$(( $(date +%s) - $(stat -c %Y "$PAUSE_FILE" 2>/dev/null || echo 0) ))
  echo "$LOG_TAG paused (flag age $((AGE_SECS / 3600))h) — skipping until explicitly resumed" >&2
  exit 0
fi

notify_fail() {
  local msg="$1"
  node scripts/notify.mjs "❌ <b>${JOB_NAME}</b>: ${msg}" 2>/dev/null || echo "$LOG_TAG telegram notify failed: $msg" >&2
}

# Step 1: pull
if ! git pull --quiet --rebase --autostash origin main 2>/dev/null; then
  notify_fail "git pull conflict — manual intervention needed"
  exit 1
fi

# Step 2: run the actual job. Disable set -e for the call so we can capture
# the real exit code; the `if ! cmd; then` pattern swallows $? (because $?
# becomes the exit of the `!` expression, which is 0 if the command failed).
echo "$LOG_TAG starting" >&2
set +e
"$@"
EXIT=$?
set -e
if [ "$EXIT" -ne 0 ]; then
  notify_fail "command failed (exit $EXIT): $*"
  exit "$EXIT"
fi

# Step 3: commit + push if dirty
if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git commit -m "auto: $(date +%F\ %H:%M) from VM ($JOB_NAME)" --quiet
  if ! git push --quiet origin main; then
    notify_fail "git push failed"
    exit 1
  fi
fi

echo "$LOG_TAG done" >&2
