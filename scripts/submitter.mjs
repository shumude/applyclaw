#!/usr/bin/env node
/**
 * submitter.mjs — Submit one draft via Playwright MCP + claude -p.
 *
 * Args:
 *   --slug <slug>   required
 *   --date <date>   required
 *
 * Behavior:
 *   1. Load draft JSON. Refuse if hasRed.
 *   2. Spawn `claude -p` with Playwright MCP attached + persistent Chrome profile.
 *   3. Claude is given: cv.md, _profile.md, application-answers.md, learned-answers.json,
 *      the draft, and an instruction to fill + submit the form.
 *   4. If Claude reports an unknown question, write it to the queue item and exit waiting-user.
 *   5. Hard timeout: 5 min total. 30 sec per action enforced inside MCP config.
 *
 * Exits:
 *   0 — submitted successfully
 *   1 — refused (red answers)
 *   2 — paused for unknown question (queue item set to waiting-user)
 *   3 — fatal error / hang timeout
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { Q, logEvent } from './queue.mjs';
import { bailIfChromeOpen } from './chrome-guard.mjs';
import { acquireProfileLock } from './profile-lock.mjs';
import { ME, UI_PUBLIC_URL } from './lib/identity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
// Dedicated Playwright profile dir (seeded with cookies from real profile).
const PROFILE_DIR = `${process.env.HOME}/.cache/applyclaw-pw-profile`;
const TOTAL_TIMEOUT_MS = 30 * 60 * 1000;  // 30 min hard wall (was 25, then 15 — needs to fit ~8 min email-verify poll)

function getArg(name) {
  const idx = process.argv.indexOf('--' + name);
  return idx > -1 ? process.argv[idx + 1] : null;
}
const SLUG = getArg('slug');
const DATE = getArg('date');

if (!SLUG || !DATE) {
  console.error('Usage: submitter.mjs --slug <slug> --date <YYYY-MM-DD>');
  process.exit(3);
}

const DRAFT_PATH = `${REPO}/data/queue/${DATE}/${SLUG}.json`;

function notify(message) {
  try {
    execSync(`node ${__dirname}/notify.mjs`, { input: message, stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {}
}

// Record a submit attempt back into the draft JSON so the UI can show it.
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

if (draft.hasRed) {
  console.error(`Refused: red answers exist`);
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

// Refuse if Chrome is already open with the same profile
const guardErr = bailIfChromeOpen(PROFILE_DIR, 'submitter');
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
// so we don't SIGTERM a live drafter when we kick off our pre-flight cleanup.
console.log('Acquiring profile lock...');
try {
  await acquireProfileLock(`submitter:${SLUG}`, { waitMs: 15 * 60 * 1000 });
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

// Defensive: kill orphan Playwright-launched Chromes and remove stale Singleton
// locks. chrome-guard catches the user's regular Chrome but Playwright children
// from a previously-killed run can linger on PROFILE_DIR and trigger
// "Browser is already in use" / GPU init errors on the next launch. Mirrors
// the pre-flight in workday-submitter.mjs.
try {
  const stale = execSync(`pgrep -af "user-data-dir=${PROFILE_DIR}" 2>/dev/null || true`, { encoding: 'utf-8' })
    .split('\n').filter(line => line && !line.includes('crashpad'))
    .map(line => parseInt(line.split(/\s+/)[0], 10))
    .filter(pid => Number.isFinite(pid) && pid !== process.pid);
  if (stale.length) {
    console.log(`Killing ${stale.length} orphan Chrome process(es) holding ${PROFILE_DIR}`);
    for (const pid of stale) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    execSync('sleep 2');
  }
} catch (e) {
  console.error('orphan kill scan failed (non-fatal):', e.message.slice(0, 100));
}
for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
  const p = `${PROFILE_DIR}/${lock}`;
  if (existsSync(p)) {
    try { unlinkSync(p); console.log(`Removed stale lock: ${lock}`); } catch {}
  }
}

logEvent('submit-started', { slug: SLUG, company: draft.company, url: draft.url });
Q.updateItem(queueItem.id, { status: 'submitting', startedAt: new Date().toISOString(), attempts: queueItem.attempts + 1 });

mkdirSync(`${REPO}/data/submissions`, { recursive: true });
const detailedLogPath = `${REPO}/data/submissions/${SLUG}-${DATE}.log`;

// Build the prompt for Claude
const prompt = `
You are submitting a job application for ${ME.name}.

Role: ${draft.title} at ${draft.company}
URL: ${draft.url}

You have access to a real Chrome browser via the Playwright MCP server. The browser is already
launched with persistent cookies (${ME.first} is logged into Jobright, Handshake, LinkedIn, etc).

## Step 1: Navigate
Use playwright tools to navigate to the URL. Wait for the page to load.

## Step 2: Apply
Look for the Apply button (text like "Apply", "Apply now", "Apply for this job"). Click it. The
page may redirect to the application form.

## Step 2b: USE JOBRIGHT AUTOFILL IF PRESENT (preferred, not mandatory)

The Jobright Autofill extension USUALLY injects a sidebar on the right side
of every job application page. When it loads, it looks like:

  - A "Jobright" header with the company logo
  - A match percentage (e.g. "74%")
  - A big GREEN button labeled "Autofill"
  - Sub-sections for "Your Autofill Information" and "Upload Resume"

If Jobright is there, click Autofill — it'll fill the standard fields in 1
second instead of you typing each one.

How to find and click it:
  1. Wait ~8 seconds after page load for the extension to inject. Use
     browser_wait_for if you can; otherwise just call browser_snapshot
     after a short pause.
  2. Look for an element with text exactly "Autofill" (button or div) in
     the right sidebar (NOT in the main form)
  3. If found: browser_click on it, then wait 5-10s for fields to populate.
     Continue to Step 2c.
  4. If NOT found on first snapshot: take ONE more snapshot 5+ seconds
     later. The extension can be slow to inject on cold starts.
  5. If still not found after the second snapshot, **proceed to manual
     fill** (Step 3). Do NOT exit. The drafted answers below have
     everything needed for a manual fill — that's why they're drafted.

DO NOT exit with jobright_button_not_found unless the page itself failed
to load (login wall, 404, 500). A missing Jobright sidebar alone is NOT a
blocker.

## Step 2c: Verify Jobright filled fields

After clicking Autofill, take another browser_snapshot. Most standard fields (Full Name, Email,
Phone, Resume, LinkedIn, GitHub, work authorization radios, etc.) should now be populated.

Only proceed to fill REMAINING empty or required fields in Step 3.

## Step 3: Fill remaining standard fields
From config/profile.yml use ${ME.first}'s:
- Full name: ${ME.name}
- Email: ${ME.email}
- LinkedIn: ${ME.linkedin}
- GitHub: ${ME.github}
- City: ${ME.location}
- Phone: ${ME.phone || '(none stored, leave blank)'}
- Work authorization / sponsorship: ${ME.workAuth || 'see config/profile.yml'}

Match these to form fields by label / placeholder / aria-label.

## Step 4: Match drafted answers to questions
The drafted answers for this role are:

${JSON.stringify(draft.answers, null, 2)}

For each free-text question on the form, find the best match from the drafted answers (loose
matching is fine — same intent counts) and fill it in.

You should also use these LEARNED ANSWERS from past edits (${ME.first}'s preferred phrasing for
common questions):

${(() => {
  try {
    const lb = JSON.parse(readFileSync(`${REPO}/data/learned-answers.json`, 'utf-8'));
    return JSON.stringify((lb.items || []).slice(0, 30), null, 2);
  } catch { return '[]'; }
})()}

If the cover letter field is asked for, paste:

${draft.coverLetter}

## Step 5: Handle resume upload
If there's a resume upload field, upload from this path:
  ${REPO}/output/cover-letters/${SLUG}-${DATE}.md
(Or if a real PDF exists at output/cv.pdf, use that.)
If no resume file is available, skip the upload and report it as an unknown question.

## Step 6: Unknown questions
If you encounter a question that:
  - Has no obvious match in drafted answers OR learned answers
  - Is opinion / vibe / narrative-sensitive
  - Has a checkbox / dropdown with options that aren't obvious from context

THEN STOP. Do NOT submit. Do NOT guess.

Output a JSON object on stdout with EXACTLY this format:
  {"status": "unknown_question", "question": "the exact question text", "context": "what you saw"}

Then exit. ${ME.first} will answer it via the UI and the submission will resume.

## Step 6b: Email verification gate
Some ATSes (notably Greenhouse on certain employers, and Ashby on certain
employers) gate submission behind a one-time email verification code. If you
land on a screen asking you to enter a code that was emailed to
${ME.email}, do NOT exit as unknown_question.

Instead:
  1. Use mcp__claude_ai_Gmail__search_threads with this query:
       "(from:greenhouse.io OR from:ashbyhq.com OR from:lever.co OR from:no-reply OR subject:verification OR subject:verify OR subject:code) after:${Math.floor((Date.now() - 12 * 60 * 1000) / 1000)}"
     Poll every 30s for up to 8 minutes. The code arrives within 1–2 min normally.
  2. Read the thread with mcp__claude_ai_Gmail__get_thread. Extract the 6-digit
     (sometimes 4 or 8 digit) numeric code from the body or subject.
  3. Paste the code into the form and submit it. Then continue with whatever
     post-verification step the page shows (which is usually the actual
     application form OR a final confirmation).

If after 8 minutes no code mail has arrived, OR if the Gmail MCP tools are
unavailable in this subprocess, output:
  {"status": "email_verification_required", "ats": "<greenhouse|ashby|lever|other>", "note": "what the page said"}
and exit. ${ME.first} will paste the code manually via the UI.

NEVER print the code itself in your reply — just confirm "code entered" once
you've used it.

## Step 7: Final submit
You MUST click the Submit / Send Application button. The user has explicitly authorized
submission — this is an automated submitter and the user does NOT want to review manually.
Do NOT stop at a Review page. Click Submit immediately once all fields are filled.
Wait for confirmation (URL change to a thank-you page, or a "Thanks for applying" message).

Then output:
  {"status": "submitted", "confirmation": "what the page said"}

## Step 8: Login walls (only if you hit one)
Vault CLI: \`node ${__dirname}/workday-account-store.mjs <cmd>\`. Commands:
\`--key-of <url>\` (prints VAULT_KEY), \`--get KEY\`, \`--save KEY EMAIL PWD\`,
\`--mark-verified KEY\`, \`--gen-password\`. Never print passwords or codes.

1. \`--key-of "${draft.url}"\` → VAULT_KEY. \`--get VAULT_KEY\` → account or null.
2. Account exists + verifiedAt: log in, resume from Step 1.
3. No account: click Create Account / Sign Up. Fill email=${ME.email},
   password=\`--gen-password\` output, name from config/profile.yml. \`--save\`
   BEFORE submitting (so a crash mid-verify doesn't lose the password).
4. After signup, poll Gmail every 30s for up to 8 min:
   \`mcp__claude_ai_Gmail__search_threads\` with query
   \`(subject:verify OR subject:confirm OR subject:activate) after:${Math.floor((Date.now() - 12 * 60 * 1000) / 1000)} to:${ME.email}\`.
   Read the thread, click the link or paste the 4-8 digit code, then \`--mark-verified VAULT_KEY\`. Resume from Step 1.

Exit cleanly with one of these instead of \`auth_required\` when applicable:
- \`{"status":"phone_verification_required","site":"<key>"}\` — SMS-only verify.
- \`{"status":"account_created_pending_verify","site":"<key>"}\` — no verify mail in 8 min.
- \`{"status":"verification_failed","reason":"<short>"}\` — link/code rejected.
- \`{"status":"signup_failed","reason":"<short>"}\` — signup form rejected us.

Only \`auth_required\` if there's no email-password option AT ALL (SSO-only).

## CRITICAL RULES
- NEVER use em dashes ("—") or en dashes ("–") in any text you fill into the form.
- NEVER guess on questions you don't have an answer for. STOP and report unknown_question.
- NEVER submit if any required field is empty.
- NEVER click submit twice. After clicking once, wait and verify.
- NEVER print passwords, verification codes, or verify URLs in your reply.
- If the form has a CAPTCHA or any human verification, output:
    {"status": "blocked", "reason": "captcha"}
  and exit without submitting.
- If you hit a login wall, attempt the Step 8 flow before exiting auth_required.
`;

// Spawn claude -p with Playwright MCP
const claudeBin = process.env.CLAUDE_BIN || 'claude';
const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';

// Cloudflare Turnstile on Handshake blocks the stock @playwright/mcp browser.
// For Handshake submissions we swap to playwright-stealth-mcp (patchright-
// backed, fingerprint-patched) which keeps the same persistent profile so
// the user's Handshake login survives. Other ATSes use stock @playwright/mcp.
const NEEDS_STEALTH = /joinhandshake\.com/i.test(draft.url || '');
// Handshake Cloudflare challenges the HEADLESS browser even with patchright,
// but waves through a HEADED one on a real X display. Run the stealth MCP
// headed on the VM's :0 display (the one x11vnc serves). See draft-one.mjs.
const HANDSHAKE_DISPLAY = process.env.HANDSHAKE_DISPLAY || ':0';
const mcpConfig = {
  mcpServers: {
    playwright: NEEDS_STEALTH
      ? {
          command: 'node',
          args: [
            `${REPO}/scripts/playwright-stealth-mcp.mjs`,
            '--user-data-dir', PROFILE_DIR,
            '--viewport-size', '1280,900',
            '--headed',
            // Per-slug log file so we can see tool calls (and stalls) in
            // real time when a submitter mysteriously dies after 30 min.
            '--log-file', `${REPO}/data/submissions/${SLUG}-${DATE}.mcp.log`,
          ],
          env: { ...process.env, DISPLAY: HANDSHAKE_DISPLAY },
        }
      : {
          command: 'npx',
          args: [
            '@playwright/mcp@latest',
            '--browser=chrome',
            `--user-data-dir=${PROFILE_DIR}`,
            '--viewport-size=1280,900',
          ],
        },
  },
};
const mcpConfigPath = `${REPO}/data/.mcp-submitter-${SLUG}.json`;
writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig), 'utf-8');

console.log(`Spawning claude -p for ${draft.company}...`);
console.log(`MCP: ${NEEDS_STEALTH ? 'STEALTH (patchright via playwright-stealth-mcp)' : 'stock @playwright/mcp'}`);
console.log(`Detailed log: ${detailedLogPath}`);

const child = spawn(claudeBin, [
  '-p', prompt,
  '--model', claudeModel,
  '--mcp-config', mcpConfigPath,
  // NOTE: NO --strict-mcp-config. The Gmail tools come from the parent
  // process's claude.ai connector layer (mcp__claude_ai_Gmail__*), not
  // from our --mcp-config file. --strict-mcp-config would block them and
  // the email-verify path in Step 8 would silently fail with no Gmail
  // tools to call.
  // stream-json + --verbose: emit one NDJSON event per tool call / model
  // message / result so the operator can tail the detailed log to watch what
  // claude is actually doing. Plain --output-format json buffers everything
  // until run-end, which made past hangs invisible (empty log file even
  // when claude was actively calling tools).
  '--output-format', 'stream-json',
  '--verbose',
  // Bash + Read are needed for the credential vault CLI and reading
  // cv.md/profile.yml during signup flows. Gmail read-only tools are for
  // grabbing email verification codes/links.
  '--allowed-tools', 'mcp__playwright__browser_navigate,mcp__playwright__browser_snapshot,mcp__playwright__browser_click,mcp__playwright__browser_type,mcp__playwright__browser_fill_form,mcp__playwright__browser_select_option,mcp__playwright__browser_file_upload,mcp__playwright__browser_press_key,mcp__playwright__browser_wait_for,mcp__playwright__browser_evaluate,mcp__claude_ai_Gmail__search_threads,mcp__claude_ai_Gmail__get_thread,Bash,Read',
  '--dangerously-skip-permissions',
], {
  cwd: REPO,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
let lineBuf = '';
// finalResultText is set by the [result] event handler at end of run.
// lastAssistantText is the most recent assistant text block — used as
// fallback for the status parser if the result event never fires.
let finalResultText = '';
let lastAssistantText = '';

// Cleanup cascade: kill MCP + Chrome on any exit
const killCascade = (signal = 'SIGTERM') => {
  try { child.kill(signal); } catch {}
  setTimeout(() => {
    try { execSync(`pkill -9 -f "playwright-mcp.*${SLUG}\|--user-data-dir=${PROFILE_DIR}"`, { stdio: 'ignore' }); } catch {}
  }, 1500);
};
process.on('SIGTERM', () => killCascade('SIGTERM'));
process.on('SIGINT',  () => killCascade('SIGINT'));
process.on('exit',    () => killCascade('SIGKILL'));

// Truncate the detailed log up front so successive runs don't bleed into
// each other. We write the file by appending one event-summary line at a
// time, so the log is human-readable even mid-run (tail -f friendly).
try { writeFileSync(detailedLogPath, `# ${new Date().toISOString()} ${SLUG}\n`, 'utf-8'); } catch {}
function logAppend(line) {
  try { appendFileSync(detailedLogPath, line.endsWith('\n') ? line : line + '\n', 'utf-8'); } catch {}
}

// Stuck-detection: if no NDJSON event arrives for STUCK_IDLE_MS, the inner
// claude -p has stopped emitting tool calls / messages — that's a real
// deadlock signal with stream-json (every tool call produces an event in
// real time). Reset on each parsed event.
const STUCK_IDLE_MS = 4 * 60 * 1000;
let stuckTimer = null;
function armStuckTimer() {
  if (stuckTimer) clearTimeout(stuckTimer);
  stuckTimer = setTimeout(() => {
    const msg = `STUCK: no stream events for ${STUCK_IDLE_MS / 1000}s — killing`;
    console.error(msg);
    logAppend(`-- ${msg} --`);
    try { child.kill('SIGKILL'); } catch {}
  }, STUCK_IDLE_MS);
}
armStuckTimer();

// Parse a single NDJSON event from claude's stream and write a one-line
// human-readable summary to the detailed log. Lifted from workday-submitter.mjs.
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
          logAppend(`[text] ${b.text.slice(0, 240)}${b.text.length > 240 ? '…' : ''}`);
        } else if (b.type === 'tool_use') {
          const argSummary = (() => {
            try {
              const a = b.input || {};
              if (a.url) return `url=${String(a.url).slice(0, 100)}`;
              if (a.query) return `query="${String(a.query).slice(0, 80)}"`;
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
    armStuckTimer();
    try {
      handleStreamEvent(JSON.parse(line));
    } catch {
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

// Hang prevention — kill the whole thing after TOTAL_TIMEOUT_MS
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
  notify(`⏱ <b>Timeout: ${draft.company}</b>\n\nSubmission ran past ${Math.round(TOTAL_TIMEOUT_MS / 60000)} min and was killed.`);
  process.exit(3);
}, TOTAL_TIMEOUT_MS);

child.on('close', (code) => {
  clearTimeout(killTimer);
  if (stuckTimer) clearTimeout(stuckTimer);
  // Strip MCP config
  try { execSync(`rm -f ${mcpConfigPath}`); } catch {}

  // Parse claude's final output for our status JSON.
  // With stream-json, finalResultText is set by the [result] event handler.
  // Fall back to lastAssistantText if the result event never fired (eg.
  // SIGKILL from stuck-detection or the wall timer). Final fallback: search
  // the raw stdout buffer.
  let result = null;
  let resultText = finalResultText || lastAssistantText || stdout;

  // Try multiple JSON-extraction strategies, broadest to narrowest, so we
  // don't fail just because Claude reordered keys or wrapped the JSON in
  // markdown fences.
  //
  // Strategy 1: Brace-balanced scan starting at the first `{`. Handles
  //   keys-in-any-order, fenced code blocks, embedded JSON, JSON with
  //   nested objects/arrays. This is the most forgiving parser.
  // Strategy 2: The original `"status"` regex as a fallback (keeps existing
  //   behavior intact for the common case).
  function extractBalancedJson(text) {
    const candidates = [];
    for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
      let depth = 0, inStr = false, esc = false;
      for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (c === '\\') { esc = true; continue; }
          if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') { inStr = true; continue; }
        if (c === '{') depth++;
        else if (c === '}') {
          depth--;
          if (depth === 0) {
            const candidate = text.slice(start, i + 1);
            try {
              const obj = JSON.parse(candidate);
              // Only accept objects with a status field — that's the
              // contract the prompt demands; anything else is unrelated JSON
              // (e.g. Claude quoting a sample object from the JD).
              if (obj && typeof obj === 'object' && typeof obj.status === 'string') {
                candidates.push(obj);
              }
            } catch {}
            break;
          }
        }
      }
    }
    // Prefer the LAST candidate — Claude often shows an example object
    // earlier in its prose then emits the real answer at the end.
    return candidates.length ? candidates[candidates.length - 1] : null;
  }

  result = extractBalancedJson(resultText);
  if (!result) {
    // Strategy 2: original regex (status-first only)
    const m = resultText.match(/\{\s*"status"\s*:\s*"[^"]+"[\s\S]*?\}/);
    if (m) { try { result = JSON.parse(m[0]); } catch {} }
  }

  // Fallback: Claude often forgets to return JSON when the task feels done.
  // Detect intent from the plain-text result.
  if (!result && resultText) {
    const lower = resultText.toLowerCase();
    if (/(application\s+(was\s+)?(successfully\s+)?submitted|submission\s+(was\s+)?successful|thank\s+you\s+for\s+applying|thanks\s+for\s+applying|your\s+application\s+(has\s+been|was)\s+(submitted|received))/i.test(lower)) {
      // Extract the confirmation message between quotes if present
      const conf = resultText.match(/(["“][^"”]{10,200}["”])/);
      result = { status: 'submitted', confirmation: conf ? conf[1].replace(/["“”]/g, '').trim() : resultText.slice(0, 200) };
      console.log('Parsed plain-text result as submitted (fallback)');
    } else if (/captcha|human\s+verification|i\s+am\s+not\s+a\s+robot/i.test(lower)) {
      result = { status: 'blocked', reason: 'captcha (parsed from text)' };
    } else if (/please\s+log\s+in|sign\s+in\s+to\s+continue|session\s+expired|authentication\s+required/i.test(lower)) {
      result = { status: 'auth_required' };
    } else if (/cannot\s+proceed|unable\s+to\s+(submit|fill)|don't\s+have\s+(an\s+)?answer/i.test(lower)) {
      result = { status: 'unknown_question', question: resultText.slice(0, 400), context: 'parsed from plain-text result' };
    } else if (/stop\s+(here\s+)?before\s+(clicking\s+)?submit|let\s+(the\s+)?user\s+review|ready\s+(for|to)\s+review|review\s+(page|step|screen)\s+(is\s+)?loaded/i.test(lower)) {
      result = { status: 'waiting-user', question: 'Application ready for review — submit manually', context: 'parsed from plain-text result' };
      console.log('Parsed plain-text result as waiting-user (review ready)');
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
      logEvent('submitted', { slug: SLUG, confirmation: result.confirmation });
      Q.updateItem(queueItem.id, {
        status: 'done',
        finishedAt: new Date().toISOString(),
        confirmation: result.confirmation,
      });
      // Append to applications.md
      try {
        const apps = readFileSync(`${REPO}/data/applications.md`, 'utf-8');
        const nextNum = (apps.match(/^\| \d+ \|/gm) || []).length + 1;
        const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
        const line = `| ${nextNum} | ${today} | ${draft.company} | ${draft.title} | — | Applied | ✅ | [auto](data/submissions/${SLUG}-${DATE}.log) | Auto-submitted via applyclaw |\n`;
        writeFileSync(`${REPO}/data/applications.md`, apps + line, 'utf-8');
      } catch (e) { console.error('failed to append to applications.md:', e.message); }
      recordSubmitAttempt({ outcome: 'submitted', confirmation: result.confirmation });
      notify(`✅ <b>Submitted: ${draft.company}</b>\n\n${draft.title}\n\n${result.confirmation || 'Application sent.'}`);
      process.exit(0);

    case 'unknown_question':
      logEvent('unknown-question', { slug: SLUG, question: result.question });
      Q.updateItem(queueItem.id, {
        status: 'waiting-user',
        unknownQuestion: { question: result.question, context: result.context, raisedAt: new Date().toISOString() },
      });
      recordSubmitAttempt({ outcome: 'waiting-user', question: result.question });
      notify(`❓ <b>${draft.company} needs your input</b>\n\nUnknown question:\n<i>${result.question}</i>\n\nGo to ${UI_PUBLIC_URL}/?focus=${SLUG} to answer. Submission resumes after you save.`);
      process.exit(2);

    case 'email_verification_required': {
      logEvent('submit-email-verification', { slug: SLUG, ats: result.ats });
      const note = result.note || `${result.ats || 'ATS'} sent a verification code; the agent could not pull it from Gmail in time.`;
      Q.updateItem(queueItem.id, {
        status: 'waiting-user',
        unknownQuestion: {
          kind: 'email_verification',
          question: `Paste the email verification code from ${result.ats || 'the ATS'} (sent to your inbox).`,
          context: note,
          raisedAt: new Date().toISOString(),
        },
      });
      recordSubmitAttempt({ outcome: 'waiting-user', error: 'email verification required' });
      notify(`📧 <b>${draft.company}: verify email</b>\n\n${note}\n\nGrab the code from Gmail, then re-queue ${SLUG}.`);
      process.exit(2);
    }

    case 'account_created_pending_verify': {
      logEvent('submit-pending-verify', { slug: SLUG, site: result.site });
      Q.updateItem(queueItem.id, {
        status: 'waiting-user',
        unknownQuestion: {
          kind: 'verify_email_manually',
          question: `Account created on ${result.site || draft.company}. Verify the email manually in Gmail, then re-queue.`,
          context: `Signup completed but the verification mail didn't arrive in 8 min, or Gmail MCP was unavailable. The credential is stored in the vault.`,
          raisedAt: new Date().toISOString(),
        },
      });
      recordSubmitAttempt({ outcome: 'waiting-user', error: 'pending email verification' });
      notify(`📧 <b>${draft.company}: verify the email</b>\n\nAccount created on ${result.site || 'the site'}. The verify mail didn't land in 8 min. Open Gmail, click the link, then re-queue.`);
      process.exit(2);
    }

    case 'verification_failed':
      logEvent('submit-verify-failed', { slug: SLUG, reason: result.reason });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `verification_failed: ${result.reason || 'unknown'}`,
      });
      recordSubmitAttempt({ outcome: 'failed', error: `verification_failed: ${result.reason || 'unknown'}` });
      notify(`❌ <b>${draft.company}: verification failed</b>\n\n${result.reason || 'unknown'}\n\nThe credential is still in the vault; try re-queueing.`);
      process.exit(2);

    case 'signup_failed':
      logEvent('submit-signup-failed', { slug: SLUG, reason: result.reason });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `signup_failed: ${result.reason || 'unknown'}`,
      });
      recordSubmitAttempt({ outcome: 'failed', error: `signup_failed: ${result.reason || 'unknown'}` });
      notify(`❌ <b>${draft.company}: signup failed</b>\n\n${result.reason || 'unknown'}\n\nMight need a manual signup; try the URL in a browser.`);
      process.exit(2);

    case 'phone_verification_required':
      logEvent('submit-phone-required', { slug: SLUG, site: result.site });
      Q.updateItem(queueItem.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `phone verification required at ${result.site || 'site'}`,
      });
      recordSubmitAttempt({ outcome: 'failed', error: 'phone verification required' });
      notify(`📱 <b>${draft.company}: phone verification</b>\n\n${result.site || 'The site'} required SMS-based verification, which the agent can't handle. Apply manually.`);
      process.exit(2);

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
      notify(`🔑 <b>Auth needed</b>\n\nThe browser session expired. Log back in via the VM browser-setup script, then re-queue ${draft.company}.`);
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
