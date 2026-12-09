#!/bin/bash
# browser-setup.sh — open Google Chrome with the persistent applyclaw profile
# so the candidate can log into Jobright / Handshake / LinkedIn / company SSOs once.
#
# Cookies + auth state persist in ~/.cache/applyclaw-browser/
# After this, the submitter reuses the same profile (headed) via Playwright.
#
# Run on the VM ONLY. Needs a display (x11vnc/xrdp/etc).

set -e
PROFILE_DIR="$HOME/.cache/applyclaw-pw-profile"
mkdir -p "$PROFILE_DIR"

CHROME=$(command -v google-chrome || command -v google-chrome-stable || echo "")
if [ -z "$CHROME" ]; then
  echo "Google Chrome not found. Install it first:"
  echo "  wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
  echo "  sudo apt install ./google-chrome-stable_current_amd64.deb"
  exit 1
fi

echo ""
echo "ApplyClaw browser setup"
echo "========================"
echo ""
echo "Profile dir: $PROFILE_DIR"
echo "Browser:     $CHROME"
echo ""
echo "Log into:"
echo "  1. Jobright (jobright.ai)"
echo "  2. Handshake (joinhandshake.com)"
echo "  3. LinkedIn (linkedin.com)"
echo "  4. Any company SSOs you use (Greenhouse / Workday / etc.)"
echo ""
echo "Close the browser when done. The submitter reuses this profile."
echo ""

exec "$CHROME" \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  https://jobright.ai
