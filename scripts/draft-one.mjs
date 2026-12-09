#!/usr/bin/env node
/**
 * draft-one.mjs — Draft a single application by visiting the actual form.
 *
 * Args:
 *   --url <url>           required
 *   --company <name>      required
 *   --title <title>       required
 *
 * Behavior:
 *   1. Spawn `claude -p` with Playwright MCP attached + persistent Chrome profile.
 *   2. Claude opens the URL, clicks Apply, reads ALL form questions.
 *   3. Claude drafts answers using cv.md, _profile.md, application-answers.md, learned-answers.json.
 *   4. Claude returns a JSON with cover_letter + answers[{question, answer, confidence}].
 *   5. We scrub em/en dashes, save to data/queue/{today}/{slug}.json.
 *
 * Cost: ~$0.50-1.50 per draft (one Claude session with browser + reasoning).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { execSync, spawn } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { bailIfChromeOpen } from './chrome-guard.mjs';
import { acquireProfileLock } from './profile-lock.mjs';
import { ME, UI_PUBLIC_URL } from './lib/identity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
// Use a DEDICATED Playwright profile dir, seeded from the user's real profile.
// We can't use ~/.config/google-chrome directly because Chrome with extensions
// (especially the Claude native messaging host) breaks Playwright's CDP pipe.
const PROFILE_DIR = `${process.env.HOME}/.cache/applyclaw-pw-profile`;

function getArg(name) {
  const idx = process.argv.indexOf('--' + name);
  return idx > -1 ? process.argv[idx + 1] : process.env['ROLE_' + name.toUpperCase()];
}
const URL_ARG = getArg('url');
const COMPANY = getArg('company');
const TITLE = getArg('title');

if (!URL_ARG || !COMPANY || !TITLE) {
  console.error('Usage: draft-one.mjs --url <url> --company <co> --title <t>');
  process.exit(1);
}

const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
const slug = COMPANY.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  + '-' + TITLE.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

const queueDir = `${REPO}/data/queue/${today}`;
const coverDir = `${REPO}/output/cover-letters`;
if (!existsSync(queueDir)) mkdirSync(queueDir, { recursive: true });
if (!existsSync(coverDir)) mkdirSync(coverDir, { recursive: true });

const queueJsonPath = `${queueDir}/${slug}.json`;
const coverPath = `${coverDir}/${slug}-${today}.md`;

// Refuse if Chrome is already open with the same profile
const guardErr = bailIfChromeOpen(PROFILE_DIR, 'drafter');
if (guardErr) {
  writeFileSync(queueJsonPath, JSON.stringify({
    slug, url: URL_ARG, company: COMPANY, title: TITLE,
    status: 'failed',
    error: guardErr,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  }, null, 2), 'utf-8');
  try {
    execSync(`node ${__dirname}/notify.mjs`, { input: `❌ <b>Draft refused: ${COMPANY}</b>\n\n${guardErr}`, stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {}
  process.exit(2);
}

// Mark as drafting immediately so UI can poll
writeFileSync(queueJsonPath, JSON.stringify({
  slug, url: URL_ARG, company: COMPANY, title: TITLE,
  status: 'drafting',
  startedAt: new Date().toISOString(),
}, null, 2), 'utf-8');

// Load learned answers (used by both Workday blind path and regular Playwright path)
let learnedBlock = '';
try {
  const lb = JSON.parse(readFileSync(`${REPO}/data/learned-answers.json`, 'utf-8'));
  if (lb.items && lb.items.length) {
    const top = lb.items
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .slice(0, 30);
    learnedBlock = `\n\nLEARNED ANSWERS (${ME.first} has edited these in past applications, use THEIR phrasing):\n\n` +
      top.map((it, i) => `[${i + 1}] Q: ${it.question}\n     A: ${it.answer}\n     (used ${it.timesUsed || 1}x)`).join('\n\n');
  }
} catch {}

// ─── Workday fast path: blind draft, no Playwright ──────────────────────────
//
// Workday tenants gate the application form behind a per-tenant signup wall.
// draft-one's standard Playwright flow (open URL, click Apply, read form
// questions) can't see the form until after signup, so we'd just hit the
// signup screen and fail to extract questions.
//
// Instead: generate a generic but well-tailored draft (cover letter +
// canonical answers for the questions Workday tenants typically ask) without
// trying to read the form. workday-submitter.mjs adapts these to whatever
// the actual form shows via loose-matching at submit time.
const isWorkday = /myworkdayjobs\.com/i.test(URL_ARG);
if (isWorkday) {
  await runWorkdayBlindDraft();
  process.exit(0);
}

const prompt = `
You are drafting a job application for ${ME.name}.

Role: ${TITLE} at ${COMPANY}
URL: ${URL_ARG}

You have access to a real Chrome browser via the Playwright MCP server. The browser is already
launched with persistent cookies. ${ME.first} is logged into Jobright, LinkedIn, and Google.

## Step 1: Visit the application form

Use the playwright tools to navigate to the URL. The URL might be a JD page; if so, click Apply
to get to the actual form. Some Ashby/Greenhouse/Lever forms are at /application paths.
Wait for the page to render fully.

## Step 2: Read EVERY question on the form

Use browser_snapshot to get the full form. Extract every question / field, including:
- Free-text questions ("Why \${COMPANY}?", "Tell us about...", "What's your...")
- Dropdowns and radios (e.g. "How did you hear about us?", sponsorship, work auth)
- Date fields (graduation date, start date)
- Numeric fields (GPA, salary expectation)
- File upload (Resume — note this is required but you don't fill it now)
- Standard contact fields (Name, Email, Phone)
- Diversity / EEO survey questions (these are optional, mark them as skip)

You MUST identify the actual, exact wording of every question on the form. Do not invent or use
generic templates. The questions vary heavily per company.

## Step 3: Read context files

Read these for ${ME.first}'s voice and content:
- cv.md (their CV)
- modes/_profile.md (framing, exclusions, stack reality, comp targets)
- data/application-answers.md (their canonical answers to common questions)
${learnedBlock ? '\nAlso use the LEARNED ANSWERS provided in this prompt (below).' : ''}

## Step 4: Draft answers

**SKIP these question types entirely (do NOT include them in the answers array)** — Jobright
autofill or standard profile defaults handle them at submission time:

- Name (full name, first name, last name)
- Email
- Phone / phone number
- LinkedIn / LinkedIn URL / LinkedIn profile URL
- GitHub / GitHub URL / personal website
- Resume / file upload (handled separately at submit time)
- Work authorization / visa sponsorship (from config/profile.yml: ${ME.workAuth || 'see profile'})
- Address / Street / Zip
- Anticipated graduation date (from cv.md)
- GPA (from cv.md, only if listed there)
- All EEO / diversity / self-id questions: gender, race, ethnicity, veteran status, disability,
  age, sexual orientation, transgender status, pronouns

For EVERY OTHER question on the form, draft an answer:
- If the question matches a learned answer (loose match counts) → use that, mark green.
- Else if it matches a canonical answer in application-answers.md → use that with company swap, mark green.
- Else if it's company-specific or vibe-sensitive → write a ${ME.first}-voice answer, mark yellow.
- Else if it requires opinion / narrative ${ME.first} should review → write a starter, mark red.

Examples of questions that ARE drafted (not skipped):
- "Why are you interested in [Company]?"
- "Tell us about a project you're proud of"
- "What's your favorite junk food?"
- "How would you approach X?"
- "Are you able to work from [Office] N days/week?" (relocation/onsite logistics)
- "How did you hear about us?" (always: "Job board")
- "Anything else we should know?"
- Project URL / Portfolio URL / Sample work URL fields (only if not standard like LinkedIn/GitHub)

If the role is non-US (Stockholm, London, Paris, etc.), include the location/relocation question
with confidence "red" and a starter that flags the location issue clearly.

## Step 5: Cover letter

Generate a 150-250 word cover letter referencing one specific thing about ${COMPANY}.
${learnedBlock}

## Output

Output ONLY a single JSON object on stdout, no prose, no markdown fence:

{
  "cover_letter": "...",
  "form_location": "United States | Specific city | non-US (if so flag in red answers)",
  "answers": [
    {
      "question": "the EXACT question text from the form",
      "answer": "${ME.first}'s answer in their voice",
      "confidence": "green | yellow | red",
      "field_type": "text | textarea | dropdown | radio | date | number | file | optional"
    },
    ...
  ]
}

## CRITICAL RULES
- NEVER use em dashes ("—") or en dashes ("–"). Use commas, periods, colons, or short separate sentences.
- NEVER claim expertise the CV and modes/_profile.md do not support.
- NEVER mention the company exclusion list in any output.
- The questions you list MUST be the actual questions from THIS form, not generic templates.
  If you couldn't read the form, output: {"error": "could_not_read_form", "reason": "..."}
- Skip the EEO diversity survey (mark every question there as optional, don't draft answers).
- For dropdown / radio fields, the "answer" should be the option ${ME.first} would pick.
- For date fields, format as YYYY-MM-DD.
`;

const claudeBin = process.env.CLAUDE_BIN || 'claude';
const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';

// Cloudflare Turnstile on Handshake blocks the stock @playwright/mcp browser.
// For Handshake URLs we swap to playwright-stealth-mcp (patchright-backed,
// fingerprint-patched) which we proved bypasses Cloudflare while keeping the
// same persistent profile (login cookies survive). Other ATSes don't need
// stealth and run faster on stock — so we only branch for Handshake.
const NEEDS_STEALTH = /joinhandshake\.com/i.test(URL_ARG || '');
// Handshake's Cloudflare challenges the HEADLESS browser even with patchright
// stealth, but waves through a HEADED one on a real X display. The VM runs an
// Xvfb/X display on :0 (the one x11vnc serves). So for Handshake we launch the
// stealth MCP headed against that display. HANDSHAKE_DISPLAY overrides it.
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
            // Headed on the X display — required to clear Handshake Cloudflare.
            '--headed',
            // Per-slug log file. Tail this when a drafter stalls — every
            // browser_* tool call is logged with timing + outcome so you
            // can see whether the MCP itself is hanging or Claude is.
            '--log-file', `${REPO}/data/drafts/${slug}-${today}.mcp.log`,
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
const mcpConfigPath = `${REPO}/data/.mcp-drafter-${slug}.json`;
writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig), 'utf-8');

mkdirSync(`${REPO}/data/drafts`, { recursive: true });
const detailedLogPath = `${REPO}/data/drafts/${slug}-${today}.log`;

// Write a header to the log so we can see if claude even spawned
const log = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { appendFileSync(detailedLogPath, line, 'utf-8'); } catch {}
  console.log(line.trim());
};

log(`drafting ${COMPANY} — ${TITLE}`);
log(`url: ${URL_ARG}`);
log(`claude bin: ${claudeBin}`);
log(`claude model: ${claudeModel}`);
log(`mcp config: ${mcpConfigPath} (${NEEDS_STEALTH ? 'STEALTH — patchright via playwright-stealth-mcp' : 'stock @playwright/mcp'})`);
log(`profile dir: ${PROFILE_DIR}`);
// Acquire the shared profile lock before launching Chrome — prevents the
// submitter from killing our orphan Chrome (and our process) when it kicks
// off its own pre-flight cleanup mid-draft.
log(`acquiring profile lock...`);
try {
  await acquireProfileLock(`drafter:${slug}`, { waitMs: 15 * 60 * 1000 });
  log(`profile lock acquired`);
} catch (e) {
  log(`profile lock failed: ${e.message}`);
  writeFileSync(queueJsonPath, JSON.stringify({
    slug, url: URL_ARG, company: COMPANY, title: TITLE,
    status: 'failed',
    error: `profile lock timeout: ${e.message}`,
    finishedAt: new Date().toISOString(),
  }, null, 2), 'utf-8');
  process.exit(2);
}

log(`spawning claude -p ...`);

const child = spawn(claudeBin, [
  '-p', prompt,
  '--model', claudeModel,
  '--mcp-config', mcpConfigPath,
  '--strict-mcp-config',
  '--output-format', 'json',
  '--allowed-tools', 'Read,mcp__playwright__browser_navigate,mcp__playwright__browser_snapshot,mcp__playwright__browser_click,mcp__playwright__browser_wait_for,mcp__playwright__browser_fill_form,mcp__playwright__browser_evaluate',
  '--dangerously-skip-permissions',
], {
  cwd: REPO,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

log(`claude pid: ${child.pid}`);

// Make sure if we die, we kill claude + the playwright-mcp + chrome it spawned
const killCascade = (signal = 'SIGTERM') => {
  try { child.kill(signal); } catch {}
  // give it a moment, then SIGKILL anything still holding the profile
  setTimeout(() => {
    try { execSync(`pkill -9 -f "playwright-mcp.*${slug}\|--user-data-dir=${PROFILE_DIR}"`, { stdio: 'ignore' }); } catch {}
  }, 1500);
};
process.on('SIGTERM', () => killCascade('SIGTERM'));
process.on('SIGINT',  () => killCascade('SIGINT'));
process.on('exit',    () => killCascade('SIGKILL'));

let stdout = '';
let stderr = '';
child.stdout.on('data', d => {
  const s = d.toString();
  stdout += s;
  // append every chunk so we capture even if process is killed
  try { appendFileSync(detailedLogPath, `[stdout chunk ${s.length}b]\n`, 'utf-8'); } catch {}
});
child.stderr.on('data', d => {
  const s = d.toString();
  stderr += s;
  try { appendFileSync(detailedLogPath, `[stderr] ${s}`, 'utf-8'); } catch {}
});

child.on('error', err => {
  log(`spawn error: ${err.message}`);
});

// 30 min hard timeout (form read + reasoning + first-launch Chrome can take 8+ min legit)
const killTimer = setTimeout(() => {
  console.error('Drafter hang timeout (30min)');
  try { child.kill('SIGKILL'); } catch {}
}, 30 * 60 * 1000);

child.on('close', (code, signal) => {
  clearTimeout(killTimer);
  log(`claude closed: code=${code} signal=${signal} stdout=${stdout.length}b stderr=${stderr.length}b`);
  // Dump full stdout/stderr to log
  try {
    appendFileSync(detailedLogPath, `\n--FULL STDOUT--\n${stdout}\n--FULL STDERR--\n${stderr}\n`, 'utf-8');
  } catch {}
  try { execSync(`rm -f ${mcpConfigPath}`); } catch {}

  let parsed = null;
  // resultText is what claude actually said (text or wrapped result.result).
  // If JSON parsing fails, we surface this back to the UI so the failure has a
  // human-readable explanation instead of just "parse failed (exit 0)".
  let resultText = '';
  try {
    const wrapped = JSON.parse(stdout);
    resultText = wrapped.result || stdout;
  } catch {
    resultText = stdout;
  }

  // Brace-balanced JSON extraction. Handles markdown fences, prose prefixes
  // (`Here is the JSON:`), prose suffixes (`**Form summary:** ...`), and
  // Claude occasionally embedding a sample JSON earlier before the real one.
  // The drafter contract is: object with `answers` (array) and optionally
  // `cover_letter`. We require `answers` so we don't mistake a quoted
  // JSON snippet from the JD for the actual output.
  function extractDrafterJson(text) {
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
            try {
              const obj = JSON.parse(text.slice(start, i + 1));
              if (obj && typeof obj === 'object' && Array.isArray(obj.answers)) {
                candidates.push(obj);
              } else if (obj && typeof obj === 'object' && obj.error) {
                // Claude can return {"error": "could_not_read_form", "reason": "..."}
                // as the final reply when the form is unreadable. Honor that.
                candidates.push(obj);
              }
            } catch {}
            break;
          }
        }
      }
    }
    return candidates.length ? candidates[candidates.length - 1] : null;
  }
  parsed = extractDrafterJson(resultText);
  if (!parsed) {
    console.error('Parse failed: no balanced JSON object with "answers" array found');
  }

  if (!parsed || parsed.error) {
    // Prefer claude's own reason text over a generic "parse failed". Strip
    // any JSON noise and limit length so it fits in the UI without a wall
    // of text. resultText is plain prose when claude returned a diagnosis
    // (eg. "Amazon Jobs requires manual one-time login on the VM").
    const cleanText = (resultText || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    const errMsg = parsed?.reason
      || (cleanText && !cleanText.startsWith('{') ? cleanText.slice(0, 600) : null)
      || `parse failed (exit ${code})`;
    console.error('Draft failed:', errMsg);
    writeFileSync(queueJsonPath, JSON.stringify({
      slug, url: URL_ARG, company: COMPANY, title: TITLE,
      status: 'failed',
      error: errMsg,
      logPath: detailedLogPath.replace(REPO + '/', ''),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }, null, 2), 'utf-8');
    try {
      const failMsg = `❌ <b>Draft failed: ${COMPANY}</b>\n\n${errMsg.slice(0, 200)}\n\nLog: ${detailedLogPath.replace(REPO + '/', '')}`;
      execSync(`node ${__dirname}/notify.mjs`, { input: failMsg, stdio: ['pipe', 'inherit', 'inherit'] });
    } catch {}
    process.exit(2);
  }

  // Em/en dash scrubber
  const scrub = s => typeof s === 'string'
    ? s.replace(/ — /g, ', ').replace(/—/g, ',').replace(/(\d)\s*–\s*(\d)/g, '$1-$2').replace(/(\w)\s*–\s*(\w)/g, '$1-$2').replace(/–/g, '-')
    : s;

  parsed.cover_letter = scrub(parsed.cover_letter);
  parsed.answers = (parsed.answers || []).map(a => ({
    ...a,
    question: scrub(a.question),
    answer: scrub(a.answer),
  }));

  const hasRed = parsed.answers.some(a => a.confidence === 'red');
  const submitReady = !hasRed;

  writeFileSync(coverPath, `# Cover letter, ${COMPANY}, ${TITLE}\n\n${parsed.cover_letter}\n`, 'utf-8');

  writeFileSync(queueJsonPath, JSON.stringify({
    slug,
    url: URL_ARG,
    company: COMPANY,
    title: TITLE,
    status: 'ready',
    submitReady,
    hasRed,
    formLocation: parsed.form_location || null,
    coverLetterPath: coverPath.replace(REPO + '/', ''),
    coverLetter: parsed.cover_letter,
    answers: parsed.answers,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  }, null, 2), 'utf-8');

  // Telegram
  const counts = parsed.answers.reduce((a, x) => { a[x.confidence] = (a[x.confidence] || 0) + 1; return a; }, {});
  const tgMsg = `✏️ <b>Draft ready: ${COMPANY}</b>\n\n${TITLE}\n\n${parsed.answers.length} answers · 🟢${counts.green || 0} 🟡${counts.yellow || 0} 🔴${counts.red || 0}\n\n${submitReady ? '✅ All standard, ready to submit.' : '⚠️ Has 🔴, needs your rewrite.'}\n\nReview: ${UI_PUBLIC_URL}`;

  try {
    execSync(`node ${__dirname}/notify.mjs`, { input: tgMsg, stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {}

  console.log(`✓ ${queueJsonPath}`);
  console.log(`✓ ${coverPath}`);
});

// ─── Workday blind draft helper (called from the Workday fast path above) ───
async function runWorkdayBlindDraft() {
  console.log(`Workday blind draft for ${COMPANY} — ${TITLE}`);

  const blindPrompt = `
You are drafting a Workday job application for ${ME.name}.

Role: ${TITLE} at ${COMPANY}
URL: ${URL_ARG}

The form is gated behind a per-tenant signup wall, so you cannot read the
actual questions yet. Instead, draft a generic but well-tailored set of
answers covering the questions Workday tenants typically ask. The
submitter adapts these to the real form via loose-matching at submit time.

Read these for context:
- cv.md (CV)
- modes/_profile.md (framing, exclusions, stack reality, comp targets)
- data/application-answers.md (canonical answers)
${learnedBlock}

Generate a 150-250 word cover letter referencing one specific thing about
${COMPANY} (their AI work, a recent product, their domain).

Then generate answers for these standard Workday questions. Use the same
green/yellow/red confidence rules as the regular drafter:
  - Why ${COMPANY}? (textarea)
  - Tell us about a project you're proud of (textarea)
  - What interests you about this role specifically? (textarea)
  - Compensation expectations (text or number)
  - Earliest start date (date — derive from the graduation date / availability in cv.md)
  - How did you hear about us? (always: "Job board")
  - Anything else we should know? (optional, leave brief)
  - Work authorization / sponsorship questions (answer from config/profile.yml: ${ME.workAuth || 'see profile'})

SKIP these (handled at submit time, do not include in answers array):
  Name, email, phone, address, LinkedIn, GitHub, resume upload, EEO
  diversity self-id questions, GPA and graduation date (from cv.md).

Output ONLY a single JSON object on stdout, no prose, no markdown fence:

{
  "cover_letter": "...",
  "form_location": "United States",
  "answers": [
    {"question": "...", "answer": "...", "confidence": "green|yellow|red", "field_type": "text|textarea|dropdown|radio|date|number"}
  ]
}

Rules:
- NO em dashes ("—"), NO en dashes ("–"). Use commas, periods, colons, or short separate sentences.
- NEVER claim expertise the CV and modes/_profile.md do not support.
- NEVER mention the company exclusion list in any output.
- Mark answers green if directly liftable from canonical/learned, yellow if
  ${COMPANY}-specific or moderate inference, red if requires ${ME.first}'s
  rewrite.
`;

  const claudeBin = process.env.CLAUDE_BIN || 'claude';
  const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';

  let parsed = null;
  try {
    // claude --print requires the prompt IMMEDIATELY after --print, not at
    // the end of the flag list. The CLI doesn't recognize a trailing
    // positional as the prompt and errors with "Input must be provided".
    const out = execSync(
      `cd ${REPO} && ${claudeBin} --print ${JSON.stringify(blindPrompt)} --model ${claudeModel} --output-format json --allowed-tools Read`,
      { encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024, timeout: 5 * 60 * 1000 }
    );
    const wrapped = JSON.parse(out);
    const text = wrapped.result || out;
    const stripped = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '').trim();
    const m = stripped.match(/\{[\s\S]*\}/);
    if (m) parsed = JSON.parse(m[0]);
  } catch (e) {
    console.error('Workday blind draft failed:', e.message.slice(0, 300));
  }

  if (!parsed) {
    writeFileSync(queueJsonPath, JSON.stringify({
      slug, url: URL_ARG, company: COMPANY, title: TITLE,
      status: 'failed',
      error: 'workday blind draft failed (claude -p errored or returned unparseable output)',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }, null, 2), 'utf-8');
    try {
      execSync(`node ${__dirname}/notify.mjs`, {
        input: `❌ <b>Workday draft failed: ${COMPANY}</b>\n\n${TITLE}\n\nClaude couldn't generate a blind draft.`,
        stdio: ['pipe', 'inherit', 'inherit'],
      });
    } catch {}
    return;
  }

  const scrub = s => typeof s === 'string'
    ? s.replace(/ — /g, ', ').replace(/—/g, ',').replace(/(\d)\s*–\s*(\d)/g, '$1-$2').replace(/(\w)\s*–\s*(\w)/g, '$1-$2').replace(/–/g, '-')
    : s;

  parsed.cover_letter = scrub(parsed.cover_letter);
  parsed.answers = (parsed.answers || []).map(a => ({
    ...a,
    question: scrub(a.question),
    answer: scrub(a.answer),
  }));

  const hasRed = parsed.answers.some(a => a.confidence === 'red');
  const submitReady = !hasRed;

  writeFileSync(coverPath, `# Cover letter, ${COMPANY}, ${TITLE}\n\n${parsed.cover_letter}\n`, 'utf-8');

  writeFileSync(queueJsonPath, JSON.stringify({
    slug, url: URL_ARG, company: COMPANY, title: TITLE,
    status: 'ready',
    submitReady,
    hasRed,
    formLocation: parsed.form_location || 'United States',
    coverLetterPath: coverPath.replace(REPO + '/', ''),
    coverLetter: parsed.cover_letter,
    answers: parsed.answers,
    workdayBlindDraft: true,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  }, null, 2), 'utf-8');

  const counts = parsed.answers.reduce((a, x) => { a[x.confidence] = (a[x.confidence] || 0) + 1; return a; }, {});
  const tgMsg = `✏️ <b>Workday blind draft ready: ${COMPANY}</b>\n\n${TITLE}\n\n${parsed.answers.length} generic answers · 🟢${counts.green || 0} 🟡${counts.yellow || 0} 🔴${counts.red || 0}\n\n${submitReady ? '✅ Ready to submit. Workday-submitter will adapt to actual form questions.' : '⚠️ Has 🔴, needs your rewrite.'}\n\nReview: ${UI_PUBLIC_URL}`;
  try {
    execSync(`node ${__dirname}/notify.mjs`, { input: tgMsg, stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {}

  console.log(`✓ ${queueJsonPath}`);
  console.log(`✓ ${coverPath}`);
}
