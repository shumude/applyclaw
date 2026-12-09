#!/usr/bin/env node
/**
 * hs-login.mjs — Refresh the Handshake (school SSO) session in the
 * persistent profile that the drafter/submitter use.
 *
 * Handshake sessions lapse every few days. When they do, the profile loses
 * its `_handshake_session` cookie and every Handshake draft/submit fails at
 * the Cloudflare → school SSO wall, even on the stealth browser. This
 * script opens a HEADED patchright browser (stealth, so it clears Cloudflare)
 * against the same profile so you can complete the school SSO once.
 *
 * Because the VM is headless, run it under Xvfb + x11vnc and connect with a
 * VNC viewer. See the printed instructions, or:
 *
 *   # On the VM (one terminal):
 *   Xvfb :100 -screen 0 1440x900x24 &
 *   x11vnc -display :100 -localhost -rfbport 5900 -nopw -forever &
 *   DISPLAY=:100 node scripts/hs-login.mjs
 *
 *   # On your laptop:
 *   ssh -L 5900:localhost:5900 user@<vm>     # tunnel VNC
 *   # then open a VNC viewer at localhost:5900, log in, watch the terminal.
 *
 * The script polls the cookie store and exits automatically once the
 * `_handshake_session` cookie appears — no need to Ctrl+C.
 */
import { chromium } from 'patchright';

const PW_PROFILE = process.env.PW_PROFILE || process.env.HOME + '/.cache/applyclaw-pw-profile';
const HS_BASE = `https://${process.env.HANDSHAKE_SCHOOL_SLUG || 'app'}.joinhandshake.com`;
const LOGIN_URL = process.env.HS_LOGIN_URL || `${HS_BASE}/login`;

if (!process.env.DISPLAY) {
  console.error('No DISPLAY set. Start Xvfb + x11vnc first, then run with DISPLAY=:100.');
  console.error('See the header of this file for the exact commands.');
  process.exit(1);
}

const context = await chromium.launchPersistentContext(PW_PROFILE, {
  headless: false,
  viewport: { width: 1440, height: 900 },
});
const page = context.pages()[0] || await context.newPage();
await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

console.log('Browser open at Handshake login (stealth profile).');
console.log('Complete the school SSO in the VNC window.');
console.log('Waiting for the _handshake_session cookie to appear...');

// Poll for the auth cookie. Exit automatically when it lands.
const TIMEOUT_MIN = parseInt(process.env.HS_LOGIN_TIMEOUT_MIN || '30', 10);
const deadline = Date.now() + TIMEOUT_MIN * 60 * 1000; // time to finish login
let done = false;
async function pollLogin() {
  while (Date.now() < deadline && !done) {
    const cookies = await context.cookies(HS_BASE).catch(() => []);
    const session = cookies.find(c => /^_handshake_session/i.test(c.name));
    if (session) {
      console.log(`\n✅ Logged in — _handshake_session cookie set (expires ${session.expires > 0 ? new Date(session.expires * 1000).toISOString() : 'session'}).`);
      // Hit a real job page to confirm we get past Cloudflare + auth.
      try {
        await page.goto(`${HS_BASE}/stu/postings`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const title = await page.title();
        console.log(`Verified postings page loaded: "${title}"`);
      } catch (e) {
        console.log(`(Could not verify postings page: ${e.message})`);
      }
      done = true;
      break;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  if (!done) console.log('\n⏱ Timed out waiting for login. Closing.');
  await context.close();
  process.exit(done ? 0 : 2);
}

process.on('SIGINT', async () => { try { await context.close(); } catch {} process.exit(0); });
await pollLogin();
