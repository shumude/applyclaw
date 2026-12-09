/**
 * chrome-guard.mjs — Refuse to launch a Playwright Chrome session if a regular
 * Chrome is already running with the same profile. This avoids profile-lock
 * crashes and silent fights for the same user-data-dir.
 */

import { execSync } from 'child_process';

export function chromeIsUsingProfile(profileDir) {
  try {
    // pgrep returns lines for each matching process; we look for any chrome process
    // that owns the default profile (the one we're about to use).
    // We match the process name "chrome" and exclude playwright-launched ones via cwd.
    const out = execSync('pgrep -af google-chrome 2>/dev/null || true', { encoding: 'utf-8' });
    const lines = out.trim().split('\n').filter(Boolean);
    // A regular user Chrome on this profile typically has --user-data-dir=...google-chrome
    // explicitly OR no --user-data-dir at all (defaulting to ~/.config/google-chrome).
    // Playwright Chrome always has an explicit --user-data-dir= pointing at SOMETHING.
    for (const line of lines) {
      if (line.includes('crashpad_handler')) continue;
      // Match the parent chrome process (no --type=)
      if (line.includes('--type=')) continue;
      // If the line includes our profile dir explicitly, that's another Playwright (race).
      if (line.includes(`--user-data-dir=${profileDir}`)) return true;
      // If it includes /opt/google/chrome/chrome with no --user-data-dir flag,
      // it's the user's regular Chrome on the default profile.
      if (line.includes('/opt/google/chrome/chrome') && !line.includes('--user-data-dir=')) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function bailIfChromeOpen(profileDir, label = 'task') {
  if (chromeIsUsingProfile(profileDir)) {
    const msg = `Chrome is already open with the profile at ${profileDir}. ` +
      `Close Chrome on the VM before running the ${label}. ` +
      `Playwright cannot share a profile with a live Chrome session.`;
    console.error(msg);
    return msg;
  }
  return null;
}
