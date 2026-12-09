#!/usr/bin/env node
/**
 * workday-submitter.mjs — Workday-specialized submitter.
 *
 * Mirrors submitter.mjs but adds:
 *   - Per-tenant account creation (data/workday-accounts.json.enc)
 *   - Email verification via the Gmail MCP (or paused for manual verify)
 *   - Login-with-stored-credential when an account already exists
 *
 * Args: --slug <slug> --date <YYYY-MM-DD>   (same as submitter.mjs)
 *
 * Exits:
 *   0 — submitted successfully
 *   1 — refused (red answers, blocked)
 *   2 — paused for user (unknown question, verify-email manual, auth_required)
 *   3 — fatal error / hang timeout / parse failure
 *
 * Routing: scripts/submit-worker.mjs picks this script when the draft URL
 * matches myworkdayjobs.com. If you call this script with a non-Workday URL
 * it bails out cleanly with exit 3.
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { Q, logEvent } from './queue.mjs';
import { bailIfChromeOpen } from './chrome-guard.mjs';
import { acquireProfileLock } from './profile-lock.mjs';
import { ME, UI_PUBLIC_URL } from './lib/identity.mjs';
import {
  tenantOf, getAccount, saveAccount, markVerified, generatePassword,
} from './workday-account-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const PROFILE_DIR = `${process.env.HOME}/.cache/applyclaw-pw-profile`;

// Load .env into process.env. systemd's worker unit doesn't EnvironmentFile=
// the repo's .env, and workday-account-store.mjs needs WORKDAY_VAULT_PASSPHRASE
// to decrypt the vault. Match the pattern ui/server.mjs uses.
const envPath = `${REPO}/.env`;
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  }
}
// Workday flow: signup (~1m) + email-verification poll (up to 10m) + form fill
// + submit. Hard wall a few minutes past the worst case so an unattended run
// can't get stuck forever, but generous enough that the 10-min email wait isn't
// the limiting factor.
const TOTAL_TIMEOUT_MS = 35 * 60 * 1000;

function getArg(name) {
  const idx = process.argv.indexOf('--' + name);
  return idx > -1 ? process.argv[idx + 1] : null;
}
const SLUG = getArg('slug');
const DATE = getArg('date');

if (!SLUG || !DATE) {
  console.error('Usage: workday-submitter.mjs --slug <slug> --date <YYYY-MM-DD>');
  process.exit(3);
}

const DRAFT_PATH = `${REPO}/data/queue/${DATE}/${SLUG}.json`;

function notify(message) {
  try {
    execSync(`node ${__dirname}/notify.mjs`, { input: message, stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {}
}

function recordSubmitAttempt({ outcome, error, confirmation, question }) {
  try {
    if (!existsSync(DRAFT_PATH)) return;
    const draftNow = JSON.parse(readFileSync(DRAFT_PATH, 'utf-8'));
    draftNow.lastSubmitAttempt = {
      at: new Date().toISOString(),
      outcome,
      error: error || null,
      confirmation: confirmation || null,
      pendingQuestion: question || null,
    };
    if (!draftNow.submitHistory) draftNow.submitHistory = [];
    draftNow.submitHistory.push(draftNow.lastSubmitAttempt);
    if (draftNow.submitHistory.length > 10) draftNow.submitHistory = draftNow.submitHistory.slice(-10);
    writeFileSync(DRAFT_PATH, JSON.stringify(draftNow, null, 2), 'utf-8');
  } catch (e) {
    console.error('recordSubmitAttempt failed:', e.message);
  }
}

if (!existsSync(DRAFT_PATH)) {
  console.error(`Draft not found: ${DRAFT_PATH}`);
  logEvent('submit-failed', { slug: SLUG, reason: 'draft-not-found' });
  process.exit(3);
}
const draft = JSON.parse(readFileSync(DRAFT_PATH, 'utf-8'));

// ─── Workday-specific gate ──────────────────────────────────────────────────
const tenant = tenantOf(draft.url);
if (!tenant) {
  console.error(`Not a Workday URL: ${draft.url}`);
  console.error('Use scripts/submitter.mjs for non-Workday tenants.');
  recordSubmitAttempt({ outcome: 'failed', error: 'wrong submitter (not Workday)' });
  process.exit(3);
}

if (draft.hasRed) {
  console.error('Refused: red answers exist');
  logEvent('submit-refused', { slug: SLUG, reason: 'red-answers' });
  recordSubmitAttempt({ outcome: 'failed', error: 'has 🔴 answers, edit them first' });
  notify(`⚠️ <b>Refused: ${draft.company}</b>\n\nThe draft still has 🔴 answers. Edit them in the UI first.`);
  process.exit(1);
}

const queueItem = Q.findBySlug(SLUG);
if (!queueItem) {
  console.error(`No queue item for ${SLUG}`);
  recordSubmitAttempt({ outcome: 'failed', error: 'no queue item found' });
  process.exit(3);
}

const guardErr = bailIfChromeOpen(PROFILE_DIR, 'workday-submitter');
if (guardErr) {
  logEvent('submit-blocked-chrome-open', { slug: SLUG });
  Q.updateItem(queueItem.id, {
    status: 'failed',
    finishedAt: new Date().toISOString(),
    lastError: guardErr,
  });
  recordSubmitAttempt({ outcome: 'failed', error: 'Chrome already open on VM' });
  notify(`⚠️ <b>${draft.company} skipped</b>\n\n${guardErr}\n\nClose Chrome on the VM, then re-queue.`);
  process.exit(2);
}

// Acquire the shared profile lock — coordinates with the UI's draft queue
// and the regular submitter so we don't SIGTERM a live Chrome on cleanup.
console.log('Acquiring profile lock...');
try {
  await acquireProfileLock(`workday-submitter:${SLUG}`, { waitMs: 15 * 60 * 1000 });
  console.log('Profile lock acquired');
} catch (e) {
  console.error(`Profile lock failed: ${e.message}`);
  Q.updateItem(queueItem.id, {
    status: 'failed',
    finishedAt: new Date().toISOString(),
    lastError: `profile lock timeout: ${e.message.slice(0, 200)}`,
  });
  recordSubmitAttempt({ outcome: 'failed', error: 'profile lock timeout' });
  process.exit(2);
}

// Defensive: kill any orphan Chrome processes still holding the profile.
// The chrome-guard above scans the user's regular Chrome (not Playwright-
// launched). Playwright-spawned Chrome from a previous killed run can
// linger and trigger "Browser is already in use" errors on the next run.
// We do this by full pgrep on the user-data-dir path, then SIGKILL.
try {
  const stale = execSync(`pgrep -af "user-data-dir=${PROFILE_DIR}" 2>/dev/null || true`, { encoding: 'utf-8' })
    .split('\n').filter(line => line && !line.includes('crashpad'))
    .map(line => parseInt(line.split(/\s+/)[0], 10))
    .filter(pid => Number.isFinite(pid) && pid !== process.pid);
  if (stale.length) {
    console.log(`Killing ${stale.length} orphan Chrome process(es) holding ${PROFILE_DIR}`);
    for (const pid of stale) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    // Wait a moment for the kernel to clean up.
    execSync('sleep 2');
  }
} catch (e) {
  console.error('orphan kill scan failed (non-fatal):', e.message.slice(0, 100));
}

// Clean up stale Singleton locks. If chrome-guard passed (no live Chrome on
// this profile), any leftover SingletonLock/Cookie/Socket files are from a
// previously-killed Chrome process and will block new launches with
// "GPU process exiting" / "Emulation.setDeviceMetricsOverride" errors.
// Remove them defensively before spawning Playwright.
for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
  const p = `${PROFILE_DIR}/${lock}`;
  if (existsSync(p)) {
    try { unlinkSync(p); console.log(`Removed stale lock: ${lock}`); } catch {}
  }
}

// ─── Read profile.yml for the email-base (alias derivation) ─────────────────
function getEmailBase() {
  // Prefer env override, then config/profile.yml, then a hardcoded fallback.
  if (process.env.WORKDAY_VAULT_EMAIL_BASE) return process.env.WORKDAY_VAULT_EMAIL_BASE;
  const profilePath = `${REPO}/config/profile.yml`;
  if (existsSync(profilePath)) {
    const txt = readFileSync(profilePath, 'utf-8');
    const m = txt.match(/^\s*email\s*:\s*["']?([^"'\s#]+)["']?/m);
    if (m && m[1] && m[1].includes('@')) return m[1];
  }
  throw new Error('No candidate.email in config/profile.yml and WORKDAY_VAULT_EMAIL_BASE unset');
}

function aliasFor(emailBase, tenantSlug) {
  const [local, domain] = emailBase.split('@');
  const safeTenant = tenantSlug.replace(/[^a-z0-9-]/g, '');
  return `${local}+wd-${safeTenant}@${domain}`;
}

// ─── Resolve or create the per-tenant credential BEFORE spawning Claude ─────
let account = getAccount(tenant);
let isNewAccount = false;
if (!account) {
  // Generate the credential up front so the LLM never has to. Persist
  // immediately so a verify-step crash doesn't strand the password.
  const emailBase = getEmailBase();
  const newRecord = {
    email: aliasFor(emailBase, tenant),
    password: generatePassword(24),
  };
  try {
    account = saveAccount(tenant, newRecord);
    isNewAccount = true;
    logEvent('workday-account-prepared', { slug: SLUG, tenant });
    console.log(`Prepared new credential for tenant=${tenant} email=${account.email}`);
  } catch (e) {
    console.error(`Failed to prepare credential vault: ${e.message}`);
    Q.updateItem(queueItem.id, {
      status: 'failed',
      finishedAt: new Date().toISOString(),
      lastError: `vault unavailable: ${e.message}`,
    });
    recordSubmitAttempt({ outcome: 'failed', error: `vault unavailable: ${e.message}` });
    notify(`❌ <b>${draft.company} blocked</b>\n\nCould not open the Workday account vault: ${e.message.slice(0, 200)}`);
    process.exit(3);
  }
}

logEvent('submit-started', { slug: SLUG, company: draft.company, url: draft.url, tenant, isNewAccount });
Q.updateItem(queueItem.id, {
  status: 'submitting',
  startedAt: new Date().toISOString(),
  attempts: queueItem.attempts + 1,
});

mkdirSync(`${REPO}/data/submissions`, { recursive: true });
const detailedLogPath = `${REPO}/data/submissions/${SLUG}-${DATE}.log`;
// Truncate the log at the start of each run so a tail -f gives a clean view.
writeFileSync(detailedLogPath, `--- workday-submitter ${SLUG} @ ${new Date().toISOString()} ---\n`, 'utf-8');

// ─── Build the Claude prompt ────────────────────────────────────────────────
//
// Prompt-size policy (2026-04-29 fix):
// We DO NOT inline draft.answers, draft.coverLetter, or learned-answers.json
// into the prompt anymore. Those are large multi-paragraph blobs and they
// pushed the prompt over a threshold where Sonnet would enter a long thinking
// phase before the first tool call — with --output-format json, the operator
// sees nothing for many minutes (Chrome sits, no log file, no output) and
// assumes the run is hung.
//
// Instead the agent reads them with the Read tool when it needs them. The
// Read tool is already in allowedTools. The agent gets the file paths in the
// prompt and an explicit instruction to fetch them on demand.

// Gmail's relative-time operator (newer_than:Xm) is months, not minutes — so we
// can't use it for "last 10 min". Use after:<unix-seconds> instead. Computed
// here at spawn time so the LLM doesn't have to do clock math. The window is
// 12 min: a hair wider than the 10-min poll budget below, so the search
// filter never expires before the poll loop ends. Still tight enough that
// stale Workday mail from prior signups on the same tenant won't match.
const verifySearchAfter = Math.floor((Date.now() - 12 * 60 * 1000) / 1000);

// Dry-run mode: do everything except click the final Submit button. Used for
// smoke tests where you want to verify signup + verify + form-fill end-to-end
// without spending a real application. Set WORKDAY_DRY_RUN=1 in the env.
const DRY_RUN = process.env.WORKDAY_DRY_RUN === '1';

const prompt = `
You are submitting a job application for ${ME.name} on a Workday-hosted form.

Role: ${draft.title} at ${draft.company}
URL: ${draft.url}
Workday tenant: ${tenant}

You have access to a real Chrome browser via the Playwright MCP server. The browser is already
launched with persistent cookies (${ME.first} is logged into Jobright). On Workday tenants the
application form is gated by per-tenant signup, so this script also gives you Gmail (read-only)
and a Bash credential vault.

## Step 1: Navigate
Use playwright tools to navigate to the URL. Wait for the page to load. Click "Apply" / "Apply Now".

## Step 2: Sign in or sign up (Workday-specific)
The credential for this tenant is stored. Fetch it via Bash:
  node ${__dirname}/workday-account-store.mjs --get ${tenant}
That returns {"email","password","createdAt","verifiedAt"}. Never print these in your reply.

After clicking Apply you'll see one of:
  (a) Application form (already logged in) → skip to Step 3.
  (b) Sign In form. If verifiedAt is set, fill email+password and sign in → Step 3.
      If verifiedAt is null, click "Create Account" instead.
  (c) Create Account form. Fill: email + password (from vault), verify password (same),
      first/last name (read config/profile.yml). Submit. Then verify email:

      Use mcp__claude_ai_Gmail__search_threads with query:
        "(from:workday.com OR from:myworkdayjobs.com OR subject:verify) after:${verifySearchAfter} to:<vault email>"
      Poll every 30s for up to 10 min. Read the thread, extract the verify link,
      navigate the browser to it. Then sign in with the same credential. Save:
        node ${__dirname}/workday-account-store.mjs --mark-verified ${tenant}

      If 10 min pass with no mail: output {"status":"account_created_pending_verify","tenant":"${tenant}"} and exit.

isNewAccount per the spawning script: ${isNewAccount}.

## Step 3: Click "Apply Manually" on the landing page (Workday-specific)
After login, Workday shows a "Start Your Application" page with several buttons.
Click "Apply Manually". Do NOT click "Autofill with Resume" (that's Workday's native
parser, which fights with Jobright). The empty form mounts after this click.

## Step 4: ALWAYS USE JOBRIGHT AUTOFILL FIRST (MANDATORY)
The Jobright Autofill extension injects a sidebar with a green "Autofill" button.
On Workday it's inside a closed shadow root, so browser_snapshot won't see it.
Click it via mcp__playwright__browser_evaluate:

  () => {
    const host = document.getElementById('jobright-helper-plugin');
    if (!host?.shadowRoot) return 'not_present';
    const btn = host.shadowRoot.querySelector('button.auto-fill-button');
    if (!btn) return 'button_missing';
    if (btn.disabled) return 'button_disabled';
    btn.click();
    return 'clicked';
  }

If "clicked", wait ~10 seconds for fields to populate. If "not_present" after 2 retries
(3s apart), proceed to manual fill — Jobright isn't injecting on this tenant.

## Step 5: Fill remaining standard fields
From config/profile.yml: name (${ME.name}), email (${ME.email}),
LinkedIn (${ME.linkedin}), GitHub (${ME.github}),
city (${ME.location}), work authorization / sponsorship: ${ME.workAuth || 'see config/profile.yml'}.
Match by label / placeholder / aria-label.

## Step 6: Match drafted + learned answers (read on demand)
Don't read these up front. When you hit a free-text or radio/select question with no
obvious answer, then Read these files:
  - Draft (this role): ${DRAFT_PATH}
    Shape: { answers: [{question, answer, color, ...}], coverLetter: "..." }
    Loose-match the form question against the answers array.
  - Learned answers: ${REPO}/data/learned-answers.json
    Shape: { items: [{question, answer, normalizedLabel, ...}] }
    ${ME.first}'s preferred phrasing for common questions. Prefer these over inventing.
If the form has a cover-letter field, paste draft.coverLetter into it.

## Step 7: Resume upload
Upload ${REPO}/output/cv.pdf when there's a resume field. NEVER upload a .md file.
If cv.pdf is missing: output {"status":"unknown_question","question":"cv.pdf is missing","context":"..."} and exit.

## Step 8: Unknown questions
If a question has no obvious match in drafted answers OR learned answers, OR is opinion-sensitive,
OR has dropdown options that aren't obvious from context, STOP. Do NOT guess. Output:
  {"status":"unknown_question","question":"the exact question text","context":"what you saw"}
and exit.

## Step 9: Final submit
${DRY_RUN ? `
DRY-RUN MODE IS ON. Once every required field is filled and you're on the Review page,
STOP before clicking the final Submit. Output:
  {"status":"dry_run_complete","note":"filled the form, stopped before final submit"}
` : `
Click the Submit button ("Submit Application" usually). Wait for the confirmation page.
Output:
  {"status":"submitted","confirmation":"what the page said"}
`}

## Critical rules
- NEVER use em dashes ("—") or en dashes ("–") in form text.
- NEVER guess on unknown questions — STOP and report unknown_question.
- NEVER submit if any required field is empty.
- NEVER click submit twice.
- NEVER print the password or verification URL/token in your reply.
- If you hit a CAPTCHA: output {"status":"blocked","reason":"captcha"} and exit.
- If you hit "session expired" mid-form: output {"status":"auth_required"} and exit.
`;

// ─── MCP config: Playwright (only) ──────────────────────────────────────────
//
// Playwright MCP: same shape as submitter.mjs. Real Chrome with the dedicated
// applyclaw profile.
//
// Version pin: @playwright/mcp@0.0.69 ships with playwright@1.59.0-alpha,
// matching the playwright@1.59.1 already installed in the repo.
//
// Display mode (WORKDAY_USE_XVFB env var):
//   unset / 0  → headed Chrome on $DISPLAY (default :0). Visible in user's
//                RDP session IF the desktop is unlocked. Fails if :0 is at
//                the GDM lock screen.
//   1          → wrap with xvfb-run, Chrome renders to a virtual framebuffer
//                that always works regardless of GDM state. NOT visible via
//                RDP. Extensions still load (real Chrome, just under Xvfb).
const useXvfb = process.env.WORKDAY_USE_XVFB === '1';
const hasXvfb = (() => {
  try { execSync('which xvfb-run', { stdio: 'ignore' }); return true; } catch { return false; }
})();
if (useXvfb && !hasXvfb) {
  console.error('WORKDAY_USE_XVFB=1 but xvfb-run not installed. Aborting.');
  process.exit(3);
}

// Playwright MCP launch — match scripts/submitter.mjs exactly.
//
// We previously used @playwright/mcp@0.0.69 with a JSON config file that set
// browserName=chromium and a launchOptions.args list (--disable-gpu etc.).
// That combination produced "Browser.getWindowForTarget: Browser window not
// found" on every navigate, in both headed-on-:0 and Xvfb modes — Playwright
// could spawn Chrome but couldn't attach a window handle to it.
//
// The generic submitter never has this problem. It uses @playwright/mcp@latest
// with three flag args (--browser=chrome, --user-data-dir=..., --viewport-size).
// No JSON config file. No browserName=chromium override. Mirroring that
// exactly is the safest fix.
//
// Optional Xvfb wrap (WORKDAY_USE_XVFB=1) keeps the same flag args and just
// runs them under xvfb-run for GDM-state-independence.
const playwrightArgs = [
  '@playwright/mcp@latest',
  '--browser=chrome',
  `--user-data-dir=${PROFILE_DIR}`,
  '--viewport-size=1280,900',
];

// Gmail: NOT a local MCP. We rely on the claude.ai connector layer (the
// mcp__claude_ai_Gmail__* tools) which is delivered through the user's
// claude.ai login, not through --mcp-config. To make those tools survive into
// the subprocess we DO NOT pass --strict-mcp-config (see spawn args below).
const mcpConfig = {
  mcpServers: {
    playwright: useXvfb
      ? {
          command: 'xvfb-run',
          args: [
            '-a',
            '--server-args=-screen 0 1280x900x24',
            'npx',
            ...playwrightArgs,
          ],
        }
      : {
          command: 'npx',
          args: playwrightArgs,
        },
  },
};
console.log(`Playwright MCP launch mode: ${useXvfb ? 'xvfb-run (invisible to RDP, GDM-state-independent)' : `headed on $DISPLAY=${process.env.DISPLAY || ':0'} (RDP-visible if desktop is unlocked)`}`);
const mcpConfigPath = `${REPO}/data/.mcp-wd-submitter-${SLUG}.json`;
writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig), { mode: 0o600 });

console.log(`Spawning claude -p for ${draft.company} (Workday tenant=${tenant})...`);
console.log(`Detailed log: ${detailedLogPath}`);

const claudeBin = process.env.CLAUDE_BIN || 'claude';
// Default to Sonnet 4.6 — Opus 4.7 was used during debugging while we
// chased the Playwright/Chrome handshake bug. Now that the real fix landed
// (matching the generic submitter's MCP launch shape), Sonnet handles the
// flow fine and is ~5× cheaper. CLAUDE_MODEL env var still overrides.
const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';

const allowedTools = [
  // Playwright
  'mcp__playwright__browser_navigate',
  'mcp__playwright__browser_snapshot',
  'mcp__playwright__browser_take_screenshot',
  'mcp__playwright__browser_click',
  'mcp__playwright__browser_type',
  'mcp__playwright__browser_fill_form',
  'mcp__playwright__browser_select_option',
  'mcp__playwright__browser_file_upload',
  'mcp__playwright__browser_press_key',
  'mcp__playwright__browser_wait_for',
  'mcp__playwright__browser_evaluate',
  // Gmail (claude.ai connector). Only the two read-side tools we need.
  // The connector exposes more (create_draft, label_*, etc.) but we
  // explicitly do NOT allow those — the submitter only needs to find and
  // read the verification mail.
  'mcp__claude_ai_Gmail__search_threads',
  'mcp__claude_ai_Gmail__get_thread',
  // Read for cv.md / profile.yml; Bash for the workday-account-store.mjs CLI.
  'Read',
  'Bash',
].join(',');

// NOTE: NO --strict-mcp-config. We need the claude.ai connectors (specifically
// the Gmail one) to flow through into this subprocess. --strict-mcp-config
// strips them. The --allowed-tools list above pins exactly what the model
// can call, so the wider connector surface is enumerated-but-not-callable.
//
// stream-json output: emits NDJSON events (system / assistant / user / result)
// in real time so the operator can tail the detailed log to watch tool calls
// fire. The earlier --output-format json buffered everything until run-end,
// which made hangs invisible — operator saw no log file even when the model
// was actively calling tools. --verbose surfaces system + tool_use blocks.
const child = spawn(claudeBin, [
  '-p', prompt,
  '--model', claudeModel,
  '--mcp-config', mcpConfigPath,
  '--output-format', 'stream-json',
  '--verbose',
  '--allowed-tools', allowedTools,
  '--dangerously-skip-permissions',
], {
  cwd: REPO,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
let lineBuf = '';
// The final assistant text we'll parse for {"status":...}. Captured from the
// terminal stream-json "result" event, or fallback: last assistant text block.
let finalResultText = '';
let lastAssistantText = '';

const killCascade = (signal = 'SIGTERM') => {
  try { child.kill(signal); } catch {}
  setTimeout(() => {
    try { execSync(`pkill -9 -f "playwright-mcp.*${SLUG}\\|--user-data-dir=${PROFILE_DIR}"`, { stdio: 'ignore' }); } catch {}
  }, 1500);
};
process.on('SIGTERM', () => killCascade('SIGTERM'));
process.on('SIGINT',  () => killCascade('SIGINT'));
process.on('exit',    () => killCascade('SIGKILL'));

// Append a line to the detailed log. Each call O(1) — appends, doesn't rewrite.
function logAppend(line) {
  try { appendFileSync(detailedLogPath, line.endsWith('\n') ? line : line + '\n', 'utf-8'); } catch {}
}

// Parse a single NDJSON event from claude's stream and write a one-line
// human-readable summary to the detailed log. We keep the raw stdout buffer
// for the end-of-run parser, but we no longer rewrite the whole log on every
// chunk (the old json-output handler did that and produced 30 MB log files).
function handleStreamEvent(evt) {
  switch (evt.type) {
    case 'system': {
      logAppend(`[system] ${evt.subtype || 'init'} model=${evt.model || claudeModel} session=${evt.session_id || '?'}`);
      break;
    }
    case 'assistant': {
      const msg = evt.message || {};
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) {
          lastAssistantText = b.text;
          // Only log first 240 chars per text block — the model may write long thinking-y prose.
          logAppend(`[text] ${b.text.slice(0, 240)}${b.text.length > 240 ? '…' : ''}`);
        } else if (b.type === 'tool_use') {
          const argSummary = (() => {
            try {
              const a = b.input || {};
              if (a.url) return `url=${String(a.url).slice(0, 100)}`;
              if (a.command) return `cmd=${String(a.command).slice(0, 100)}`;
              if (a.element) return `el="${String(a.element).slice(0, 60)}"`;
              if (a.text) return `text="${String(a.text).slice(0, 60)}"`;
              if (a.code) return `code="${String(a.code).slice(0, 80).replace(/\n/g, ' ')}"`;
              return JSON.stringify(a).slice(0, 100);
            } catch { return ''; }
          })();
          logAppend(`[tool] ${b.name} ${argSummary}`);
        } else if (b.type === 'thinking' && b.thinking) {
          logAppend(`[thinking] ${b.thinking.slice(0, 200)}${b.thinking.length > 200 ? '…' : ''}`);
        }
      }
      break;
    }
    case 'user': {
      // Tool-result echoes. Just log whether each was an error, with a short snippet.
      const msg = evt.message || {};
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const isErr = !!b.is_error;
          let snippet = '';
          if (typeof b.content === 'string') snippet = b.content;
          else if (Array.isArray(b.content)) {
            const t = b.content.find(c => c.type === 'text');
            if (t) snippet = t.text || '';
          }
          logAppend(`[tool-result${isErr ? ' ERROR' : ''}] ${snippet.slice(0, 200).replace(/\n/g, ' ')}`);
        }
      }
      break;
    }
    case 'result': {
      finalResultText = evt.result || lastAssistantText || '';
      logAppend(`[result] subtype=${evt.subtype || '?'} cost_usd=${evt.total_cost_usd ?? '?'} duration_ms=${evt.duration_ms ?? '?'} turns=${evt.num_turns ?? '?'}`);
      logAppend(`[result-text] ${finalResultText.slice(0, 500)}${finalResultText.length > 500 ? '…' : ''}`);
      break;
    }
    default: {
      // partial / stream_event / anything else — log the type only, no payload.
      logAppend(`[${evt.type}]`);
    }
  }
}

child.stdout.on('data', d => {
  const chunk = d.toString();
  stdout += chunk;
  lineBuf += chunk;
  let nl;
  while ((nl = lineBuf.indexOf('\n')) >= 0) {
    const line = lineBuf.slice(0, nl);
    lineBuf = lineBuf.slice(nl + 1);
    if (!line.trim()) continue;
    try {
      handleStreamEvent(JSON.parse(line));
    } catch {
      // not JSON (claude can still emit setup-time prose) — log raw, truncated.
      logAppend(`[raw] ${line.slice(0, 200)}`);
    }
  }
});
child.stderr.on('data', d => {
  const chunk = d.toString();
  stderr += chunk;
  for (const line of chunk.split('\n')) {
    if (line.trim()) logAppend(`[stderr] ${line.slice(0, 240)}`);
  }
});

const killTimer = setTimeout(() => {
  console.error(`HANG TIMEOUT after ${TOTAL_TIMEOUT_MS}ms`);
  try { child.kill('SIGKILL'); } catch {}
  logEvent('submit-timeout', { slug: SLUG });
  Q.updateItem(queueItem.id, {
    status: 'failed',
    finishedAt: new Date().toISOString(),
    lastError: 'hang timeout',
  });
  recordSubmitAttempt({ outcome: 'failed', error: `hang timeout (${Math.round(TOTAL_TIMEOUT_MS / 60000)}min)` });
  notify(`⏱ <b>Timeout: ${draft.company}</b>\n\nWorkday submission ran past ${Math.round(TOTAL_TIMEOUT_MS / 60000)} min and was killed.`);
  process.exit(3);
}, TOTAL_TIMEOUT_MS);

child.on('close', (code) => {
  clearTimeout(killTimer);
  try { execSync(`rm -f ${mcpConfigPath}`); } catch {}

  // With stream-json, finalResultText is set by the [result] event handler.
  // Fall back to lastAssistantText if the result event never fired (eg. SIGTERM).
  // Final fallback: search the raw stdout buffer for a status JSON, in case
  // claude emitted text that wasn't wrapped in a stream event we recognized.
  let result = null;
  let resultText = finalResultText || lastAssistantText || stdout;
  const m = resultText.match(/\{\s*"status"\s*:\s*"[^"]+"[\s\S]*?\}/);
  if (m) {
    try { result = JSON.parse(m[0]); } catch {}
  }

  // Plain-text fallback parsing (Claude often forgets the JSON when it feels done).
  if (!result && resultText) {
    const lower = resultText.toLowerCase();
    if (/(application\s+(was\s+)?(successfully\s+)?submitted|submission\s+(was\s+)?successful|thank\s+you\s+for\s+applying|thanks\s+for\s+applying|your\s+application\s+(has\s+been|was)\s+(submitted|received))/i.test(lower)) {
      const conf = resultText.match(/(["“][^"”]{10,200}["”])/);
      result = { status: 'submitted', confirmation: conf ? conf[1].replace(/["“”]/g, '').trim() : resultText.slice(0, 200) };
    } else if (/captcha|human\s+verification|i\s+am\s+not\s+a\s+robot/i.test(lower)) {
      result = { status: 'blocked', reason: 'captcha (parsed from text)' };
    } else if (/please\s+log\s+in|sign\s+in\s+to\s+continue|session\s+expired|authentication\s+required/i.test(lower)) {
      result = { status: 'auth_required' };
    } else if (/no\s+verification\s+(mail|email)|verification\s+mail\s+not\s+received/i.test(lower)) {
      result = { status: 'account_created_pending_verify', tenant, note: 'parsed from text' };
    } else if (/verification\s+(failed|expired|invalid)/i.test(lower)) {
      result = { status: 'verification_failed', reason: 'parsed from text' };
    }
  }

  if (!result) {
    console.error(`Could not parse status from claude output. Exit code ${code}.`);
    logEvent('submit-parse-failed', { slug: SLUG, exitCode: code });
    Q.updateItem(queueItem.id, {
      status: 'failed',
      finishedAt: new Date().toISOString(),
      lastError: `parse failed (exit ${code})`,
    });
    recordSubmitAttempt({ outcome: 'failed', error: `parse failed (exit ${code})` });
    notify(`❌ <b>Submit unclear: ${draft.company}</b>\n\nCould not parse Claude's output. Check the detailed log on the VM.`);
    process.exit(3);
  }

  switch (result.status) {
    case 'submitted':
      logEvent('submitted', { slug: SLUG, confirmation: result.confirmation, tenant });
      // The submit flow already implies the account is verified — Workday won't
      // accept a submission otherwise. Mark verified defensively in case the
      // verify-step JSON didn't fire markVerified.
      try { markVerified(tenant); } catch {}
      Q.updateItem(queueItem.id, {
        status: 'done',
        finishedAt: new Date().toISOString(),
        confirmation: result.confirmation,
      });
      try {
        const apps = readFileSync(`${REPO}/data/applications.md`, 'utf-8');
        const nextNum = (apps.match(/^\| \d+ \|/gm) || []).length + 1;
        const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
        const line = `| ${nextNum} | ${today} | ${draft.company} | ${draft.title} | — | Applied | ✅ | [auto](data/submissions/${SLUG}-${DATE}.log) | Auto-submitted via applyclaw (Workday) |\n`;
        writeFileSync(`${REPO}/data/applications.md`, apps + line, 'utf-8');
      } catch (e) { console.error('failed to append to applications.md:', e.message); }
      recordSubmitAttempt({ outcome: 'submitted', confirmation: result.confirmation });
      notify(`✅ <b>Submitted: ${draft.company}</b>\n\n${draft.title}\n\n${result.confirmation || 'Application sent.'}`);
      process.exit(0);

    case 'dry_run_complete':
      logEvent('workday-dry-run-complete', { slug: SLUG, tenant, note: result.note });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: 'dry-run complete: form filled, did not click Submit',
      });
      recordSubmitAttempt({ outcome: 'failed', error: 'dry-run (form filled, no submit)' });
      notify(`🧪 <b>${draft.company} dry-run done</b>\n\n${draft.title}\n\nForm filled, no application sent. Inspect Chrome on the VM, then re-queue without WORKDAY_DRY_RUN to commit.`);
      process.exit(0);

    case 'unknown_question':
      logEvent('unknown-question', { slug: SLUG, question: result.question });
      Q.updateItem(queueItem.id, {
        status: 'waiting-user',
        unknownQuestion: {
          kind: 'unknown_question',
          question: result.question,
          context: result.context,
          raisedAt: new Date().toISOString(),
        },
      });
      recordSubmitAttempt({ outcome: 'waiting-user', question: result.question });
      notify(`❓ <b>${draft.company} needs your input</b>\n\nUnknown question:\n<i>${result.question}</i>\n\nGo to ${UI_PUBLIC_URL}/?focus=${SLUG} to answer. Submission resumes after you save.`);
      process.exit(2);

    case 'account_created_pending_verify':
      logEvent('workday-pending-verify', { slug: SLUG, tenant });
      Q.updateItem(queueItem.id, {
        status: 'waiting-user',
        unknownQuestion: {
          kind: 'verify_email_manually',
          question: `Verify the Workday account for ${tenant}. Open Gmail, find the verification mail sent to ${account.email}, click the link, then re-queue.`,
          context: result.note || null,
          raisedAt: new Date().toISOString(),
        },
      });
      recordSubmitAttempt({ outcome: 'waiting-user', error: 'pending email verification' });
      notify(`📧 <b>${draft.company}: verify the email</b>\n\nAccount created for ${tenant}. The verification mail didn't arrive in 10 min, or Gmail MCP is unavailable. Open Gmail (alias: ${account.email}), click the link, then re-queue this draft.`);
      process.exit(2);

    case 'verification_failed':
      logEvent('workday-verify-failed', { slug: SLUG, tenant, reason: result.reason });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `verification_failed: ${result.reason || 'unknown'}`,
      });
      recordSubmitAttempt({ outcome: 'failed', error: `verification_failed: ${result.reason || 'unknown'}` });
      notify(`❌ <b>${draft.company}: verification failed</b>\n\n${result.reason || 'unknown'}\n\nThe credential is still in the vault. You can retry by re-queueing.`);
      process.exit(1);

    case 'blocked':
      logEvent('submit-blocked', { slug: SLUG, reason: result.reason });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `blocked: ${result.reason}`,
      });
      recordSubmitAttempt({ outcome: 'blocked', error: result.reason });
      notify(`🚫 <b>Blocked: ${draft.company}</b>\n\n${result.reason}\n\nDo this one manually.`);
      process.exit(1);

    case 'auth_required':
      logEvent('submit-auth-required', { slug: SLUG });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: 'auth_required',
      });
      recordSubmitAttempt({ outcome: 'failed', error: 'auth_required' });
      notify(`🔑 <b>${draft.company}: session expired mid-flow</b>\n\nWorkday kicked the session. The credential is in the vault — re-queue and the submitter will log in fresh.`);
      process.exit(2);

    default:
      logEvent('submit-unknown-status', { slug: SLUG, status: result.status });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `unknown status: ${result.status}`,
      });
      recordSubmitAttempt({ outcome: 'failed', error: `unknown status: ${result.status}` });
      notify(`❌ <b>${draft.company}: unexpected result</b>\n\nClaude returned status='${result.status}'. Check the log.`);
      process.exit(3);
  }
});
