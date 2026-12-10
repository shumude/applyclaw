#!/usr/bin/env node
/**
 * donut.mjs — worker for the donut pipeline.
 *
 * Spawns Claude Code with --dangerously-skip-permissions against the donut
 * mode (~/.claude/skills/applyclaw/modes/donut.md) and writes results to
 * donuts/<slug>/.
 *
 * Phases (one invocation = one phase):
 *   --phase research   Research the team + propose ideas in one pass. Writes notes.md
 *                      with Team / Contacts / What they ship / Ideas / Recommendation.
 *   --phase ideate     Re-ideate ONLY — reads existing notes.md (preserves Team/Contacts/
 *                      What they ship sections) plus optional .regen-hint.md, and rewrites
 *                      just the Ideas + Recommendation sections. Used by "Regenerate ideas".
 *                      No web fetches; takes 30s instead of 5min.
 *   --phase build      Build the chosen donut, deploy to Netlify, screenshot.
 *                      Reads decision.md, writes build/, appends to notes.md.
 *   --phase drafts     Draft hm.md + recruiter.md emails into emails/.
 *
 * Operational features (mirrors submitter.mjs):
 *   - stream-json output → live event log to <phase>.log (tail-friendly)
 *   - per-phase stuck timer: SIGKILL if no stream events for STUCK_IDLE_MS
 *   - per-phase hard timeout: SIGKILL after totalTimeoutMs
 *   - sandbox: --add-dir limits Edit/Write to the donut folder + jd-bodies
 *   - stub notes.md written immediately so UI labels work even on early failure
 *   - on failure: notes.md gets a `## Failure` section explaining why
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { spawn, execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ME, OUTREACH_FROM, OUTREACH_REPLY_TO } from './lib/identity.mjs';

// Telegram notification helper. Uses the existing notify.mjs CLI which reads
// TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID from .env. Fire-and-forget; never
// throws — phone notifications shouldn't block the worker.
function notify(msg) {
  try {
    execSync(`node ${__dirname}/notify.mjs`, { input: msg, stdio: ['pipe', 'ignore', 'ignore'], timeout: 8000 });
  } catch {}
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

function getArg(name) {
  const idx = process.argv.indexOf('--' + name);
  return idx > -1 ? process.argv[idx + 1] : process.env['DONUT_' + name.toUpperCase()];
}

const PHASE = getArg('phase');
const SLUG = getArg('slug');
const COMPANY = getArg('company');
const ROLE = getArg('role');
const URL_ARG = getArg('url');
const REPORT_PATH = getArg('report');

if (!PHASE || !SLUG) {
  console.error('Usage: donut.mjs --phase <research|build|drafts> --slug <slug> [--company X --role Y --url Z --report P]');
  process.exit(1);
}
if (!['research', 'ideate', 'build', 'refine', 'drafts'].includes(PHASE)) {
  console.error(`Unknown phase: ${PHASE}`);
  process.exit(1);
}

const donutDir = `${REPO}/donuts/${SLUG}`;
mkdirSync(donutDir, { recursive: true });
mkdirSync(`${donutDir}/emails`, { recursive: true });

const detailedLogPath = `${donutDir}/${PHASE}.log`;
// Truncate the log on each new run so re-runs don't bleed into each other.
try { writeFileSync(detailedLogPath, `# ${new Date().toISOString()} ${SLUG} ${PHASE}\n`, 'utf-8'); } catch {}
function logAppend(line) {
  try { appendFileSync(detailedLogPath, line.endsWith('\n') ? line : line + '\n', 'utf-8'); } catch {}
}
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  logAppend(line);
  console.log(line);
}

// Sidecar metadata so the UI always knows the original company/role/url
// regardless of whether notes.md exists or what state it's in. Updated on
// every phase invocation so the latest input always wins.
const metaPath = `${donutDir}/.meta.json`;
let meta = {};
if (existsSync(metaPath)) {
  try { meta = JSON.parse(readFileSync(metaPath, 'utf-8')); } catch {}
}
if (COMPANY) meta.company = COMPANY;
if (ROLE) meta.role = ROLE;
if (URL_ARG) meta.url = URL_ARG;
meta.slug = SLUG;
meta.lastPhase = PHASE;
meta.lastPhaseStartedAt = new Date().toISOString();
try { writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8'); } catch {}

// Stub notes.md immediately if research phase and no notes yet — gives the
// UI a sensible title even if Claude never starts. Same idea as draft-one's
// queue JSON skeleton.
const notesPath = `${donutDir}/notes.md`;
if (PHASE === 'research' && meta.company && meta.role && !existsSync(notesPath)) {
  const stub = `# Donut: ${meta.company} — ${meta.role}\n\n_Research in progress. Started ${new Date().toISOString()}._\n`;
  try { writeFileSync(notesPath, stub, 'utf-8'); } catch {}
}

// Read the donut mode file once so we can inline it in the prompt.
const repoModePath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'modes', 'donut.md');
const modePath = existsSync(repoModePath) ? repoModePath : `${process.env.HOME}/.claude/skills/applyclaw/modes/donut.md`;
let modeBody = '';
try { modeBody = readFileSync(modePath, 'utf-8'); }
catch (e) {
  failHard(`Cannot read donut mode at ${modePath}: ${e.message}`);
  process.exit(1);
}

// CV + profile context, inlined like triage does.
const cvBody = existsSync(`${REPO}/cv.md`) ? readFileSync(`${REPO}/cv.md`, 'utf-8') : '';
const profileBody = existsSync(`${REPO}/modes/_profile.md`) ? readFileSync(`${REPO}/modes/_profile.md`, 'utf-8') : '';

// ---------- per-phase prompt ----------

function researchPrompt() {
  if (!COMPANY || !ROLE) {
    failHard('research phase needs --company and --role');
    process.exit(1);
  }
  const reportSection = REPORT_PATH && existsSync(`${REPO}/${REPORT_PATH}`)
    ? `\n## Existing eval report\n\n${readFileSync(`${REPO}/${REPORT_PATH}`, 'utf-8')}\n`
    : '';

  // If the user clicked "Regenerate ideas" with a constraint hint, the UI
  // wrote it to .regen-hint.md. Inline it as a hard requirement for this
  // research pass and remove the file so it doesn't bleed into future runs.
  let regenHintSection = '';
  const regenHintPath = `${donutDir}/.regen-hint.md`;
  if (existsSync(regenHintPath)) {
    try {
      const hint = readFileSync(regenHintPath, 'utf-8');
      regenHintSection = `\n## User constraint for this research pass (HIGHEST PRIORITY)\n\nThe previous research output was rejected. The user wants the next pass to honor this constraint:\n\n${hint}\n\nApply this constraint when proposing ideas. If it conflicts with the four playbook tests, surface the conflict in your output rather than silently ignoring it.\n`;
      try { execSync(`rm -f ${JSON.stringify(regenHintPath)}`); } catch {}
    } catch {}
  }

  // Login-wall sentinel — same logic as discover-bd.mjs/triage.mjs. A
  // "body" that looks like a Handshake login page is treated as a cache
  // miss so we don't feed Claude garbage. Cleaned up centrally on the next
  // scan-handshake.mjs run.
  const looksLikeLoginWall = (body) => {
    if (!body) return false;
    if (/\bSign In \| Handshake\b/i.test(body)) return true;
    if (body.length < 250 && /\b(?:Log in to (?:Handshake|continue|view)|No account\? Sign up here)\b/i.test(body)) return true;
    return false;
  };

  // JD body — must come from the local cache (data/jd-bodies.json), populated
  // by scripts/scan.mjs / scan-handshake.mjs / dropin. We do not pass URLs to Claude
  // and ask it to fetch, because Handshake (and other auth-walled portals)
  // require a session Claude doesn't have. Cache miss = research without JD body.
  let jdSection = '';
  if (URL_ARG) {
    const bodiesPath = `${REPO}/data/jd-bodies.json`;
    if (existsSync(bodiesPath)) {
      try {
        const store = JSON.parse(readFileSync(bodiesPath, 'utf-8'));
        const entry = store[URL_ARG];
        // Reject login-wall scrapes — handshake auth pages slip into the cache
        // when an unauth path (Bright Data) overwrote the entry. We let the
        // prompt fall through to its "do not WebFetch, work from company +
        // role" branch instead of feeding "Sign In | Handshake..." to Claude.
        if (entry && entry.body && !looksLikeLoginWall(entry.body)) {
          jdSection = `\n## Job description (cached from ${entry.captured_at || 'earlier'})\n\nSource: ${URL_ARG}\n\n${entry.body}\n`;
        }
      } catch {}
    }
  }
  if (!jdSection) {
    const isHandshake = URL_ARG && /joinhandshake/i.test(URL_ARG);
    jdSection = URL_ARG
      ? `\n## Job description\n\nPosting URL: ${URL_ARG} (not cached locally${isHandshake ? ' — Handshake postings are auth-walled and Web Unlocker captured only a login page' : ''})\n\n${isHandshake
          ? "This is a Handshake URL and is auth-walled — do NOT WebFetch it; work from company + role and sibling postings on the company's public careers page instead."
          : 'WebFetch this URL to read the full JD before proposing donut ideas.'}\n`
      : `\n## Job description\n\nNo URL provided. Work from company + role; search the company careers page for sibling postings on the same team.\n`;
  }

  return `You are running the donut mode for an already-applied role. Follow the mode definition exactly.

# Mode definition

${modeBody}

# Inputs

- Company: ${COMPANY}
- Role: ${ROLE}
- Output folder: donuts/${SLUG}/
- Notes file to write: donuts/${SLUG}/notes.md
${jdSection}${reportSection}${regenHintSection}

## Candidate CV

${cvBody}

## Candidate profile

${profileBody}

# Task — Phase 1: research + propose

Do the research+propose phase per the mode. WebSearch is available; use it to identify the specific team (not just the company), what they ship, what they say is hard, who the HM and recruiter are, and 1–3 donut candidates validated by the four tests.

Write ONE file: donuts/${SLUG}/notes.md.

Structure it with sections in this order:
- # Donut: ${COMPANY} — ${ROLE}
- ## Team
- ## Contacts (HM + recruiter, with name, title, why-this-person, direct email if findable)
- ## What they ship / complain about / brag about (with links)
- ## Ideas (1–3, each with: pitch, why-this-team, format, four-test results, build budget)
- ## Recommendation (which idea + reasoning)

Halt after writing notes.md. Do not proceed to build. Do not pad.`;
}

function ideatePrompt() {
  if (!existsSync(notesPath)) {
    failHard('No notes.md — run research phase first');
    process.exit(1);
  }
  const notesBody = readFileSync(notesPath, 'utf-8');

  // Pull the regen hint if user provided one
  let hintSection = '';
  const regenHintPath = `${donutDir}/.regen-hint.md`;
  if (existsSync(regenHintPath)) {
    try {
      const hint = readFileSync(regenHintPath, 'utf-8');
      hintSection = `\n## User constraint (HIGHEST PRIORITY)\n\nThe previous ideas were rejected. The user wants this re-ideation pass to honor:\n\n${hint}\n`;
      try { execSync(`rm -f ${JSON.stringify(regenHintPath)}`); } catch {}
    } catch {}
  }

  return `You are re-ideating a donut. Research has already been done — the notes.md below has Team / Contacts / What they ship / Ideas / Recommendation sections already populated.

Your job: rewrite ONLY the "## Ideas" and "## Recommendation" sections of notes.md. Preserve everything above (Team, Contacts, What they ship). Do NOT do new research — work entirely from the existing notes.

# Mode definition

${modeBody}

# Existing notes.md

${notesBody}
${hintSection}

# Task

1. Read the existing Team + Contacts + What they ship sections to understand the team.
2. Note the prior ideas (under existing "## Ideas") — do NOT propose the same ideas again. Take a different angle.
3. Apply the user's constraint above (if any) as a hard requirement.
4. Apply the four playbook tests (not-generic, screenshot, cool-about-their-work, build budget) to the new candidates.
5. Use the Edit tool to replace the existing "## Ideas" and "## Recommendation" sections with new ones. Do NOT touch the other sections. Do NOT delete the file. Do NOT rewrite from scratch.

The replacement sections must be:
- ## Ideas (1–3 candidates, each with: pitch, why-this-team, format, four-test results, build budget)
- ## Recommendation (which idea + reasoning)

Halt after writing. Do not proceed to build.`;
}

function buildPrompt() {
  const decisionPath = `${donutDir}/decision.md`;
  if (!existsSync(notesPath)) {
    failHard(`No notes.md at ${notesPath} — run research phase first`);
    process.exit(1);
  }
  if (!existsSync(decisionPath)) {
    failHard(`No decision.md at ${decisionPath} — user has not picked an idea yet`);
    process.exit(1);
  }
  const notesBody = readFileSync(notesPath, 'utf-8');
  const decisionBody = readFileSync(decisionPath, 'utf-8');

  return `You are running the donut mode build phase. Follow the mode definition exactly.

# Mode definition

${modeBody}

# Inputs

- Slug: ${SLUG}
- Folder: donuts/${SLUG}/
- Build dir to create: donuts/${SLUG}/build/
- Existing research notes:

${notesBody}

# User's decision

${decisionBody}

# Task — Phase 3: build

Build the chosen donut per the mode. **Use the frontend-design skill** — non-negotiable; the screenshot is half the value.

Steps:
1. Scaffold in donuts/${SLUG}/build/ — pick the stack that ships fastest for this idea.
2. Implement the spec.
3. **Create a NEW Netlify site dedicated to this donut.** Each donut MUST have its own permanent URL — never share a site with another donut, never let netlify pick one for you. The donut folder is the unit of state. Run from inside donuts/${SLUG}/build/:

   netlify sites:create --name donut-${SLUG} --json

   Constraints:
   - The site name becomes a subdomain (\`<name>.netlify.app\`); Netlify caps it at 63 chars. If \`donut-${SLUG}\` is longer, truncate the slug portion to keep total ≤57 chars before adding a 4-char suffix.
   - The name may already be taken globally — if you get a 422 / "already exists" error, append a random 4-char hex suffix (\`donut-${SLUG.slice(0, 53)}-xxxx\`) and retry. Up to 3 retries.
   - The command returns JSON with \`site_id\` and \`ssl_url\`; capture both. It also writes \`.netlify/state.json\` in the cwd, linking the build dir to the new site so future \`netlify deploy\` calls go to the same URL.

4. **Deploy to the new site.** Still inside donuts/${SLUG}/build/:

   netlify deploy --prod --dir=<output> --json

   Capture the deployed URL from the JSON output. Verify it matches the format \`https://donut-${SLUG}*.netlify.app\`. If it doesn't (Netlify picked a different site somehow), HALT and append the mismatch to notes.md — do not proceed.

5. Take a headline screenshot of the deployed URL using the Playwright MCP (NOT bash + npx playwright — use the MCP tools directly):
   - mcp__playwright__browser_resize → 1280×900 (desktop)
   - mcp__playwright__browser_navigate → deployed URL
   - mcp__playwright__browser_wait_for → wait 2 seconds
   - mcp__playwright__browser_take_screenshot → save to donuts/${SLUG}/screenshot-desktop.png
   - mcp__playwright__browser_resize → 390×844 (iPhone-sized)
   - mcp__playwright__browser_take_screenshot → save to donuts/${SLUG}/screenshot-mobile.png
   - mcp__playwright__browser_close
   The screenshot is half the value of the donut — if it looks broken, halt and append a failure note.

6. Append to donuts/${SLUG}/notes.md a new "## Artifact" section with: deployed URL, **Netlify site_id**, screenshot paths, deploy timestamp, and the pre-send checklist results (loads <3s, no placeholder, headline screenshot good, etc).

If any pre-send check fails, append the failure to notes.md and halt — do not proceed to drafts.`;
}

function refinePrompt() {
  if (!existsSync(notesPath)) {
    failHard('No notes.md — refine needs prior research + build');
    process.exit(1);
  }
  const buildDir = `${donutDir}/build`;
  if (!existsSync(buildDir)) {
    failHard('No build/ dir — refine requires a prior build');
    process.exit(1);
  }
  const notesBody = readFileSync(notesPath, 'utf-8');

  // Pull the refine hint (always present — server writes it before spawning)
  let hintBody = '';
  const hintPath = `${donutDir}/.refine-hint.md`;
  if (existsSync(hintPath)) {
    try {
      hintBody = readFileSync(hintPath, 'utf-8');
      try { execSync(`rm -f ${JSON.stringify(hintPath)}`); } catch {}
    } catch {}
  }
  if (!hintBody.trim()) {
    failHard('refine needs a hint — none provided');
    process.exit(1);
  }

  return `You are refining an already-built and deployed donut. The build dir, deployed URL, and screenshots already exist. The user has reviewed the deployed donut and wants targeted changes — NOT a rebuild from scratch.

# Mode definition

${modeBody}

# Existing notes.md (research + artifact)

${notesBody}

# User's refinement request (HIGHEST PRIORITY)

${hintBody}

# Task — Phase: refine

1. Read the existing files in donuts/${SLUG}/build/ to understand the current implementation.
2. Apply the user's refinement request as targeted Edit calls — preserve the parts that work; modify only what the request actually asks for. **Use the frontend-design skill** for any UI/copy changes — output must clear the "would I screenshot this and forward it" bar.
3. **Re-deploy to the SAME Netlify site.** The build dir already has \`.netlify/state.json\` linking it to a dedicated site from the initial build — that's why this works. From inside donuts/${SLUG}/build/:

   netlify deploy --prod --dir=<output> --json

   Capture the deployed URL. Verify it matches what was in the prior "## Artifact" section of notes.md. If the URL changed (state file lost, site relinked, anything weird), HALT and append the mismatch to notes.md — do not silently switch URLs. The whole point of refine is that the same URL the user has been linking gets updated content.
4. Re-take the headline screenshots using the Playwright MCP:
   - mcp__playwright__browser_resize → 1280×900
   - mcp__playwright__browser_navigate → deployed URL
   - mcp__playwright__browser_wait_for → 2 seconds
   - mcp__playwright__browser_take_screenshot → save to donuts/${SLUG}/screenshot-desktop.png (overwrite)
   - mcp__playwright__browser_resize → 390×844
   - mcp__playwright__browser_take_screenshot → save to donuts/${SLUG}/screenshot-mobile.png (overwrite)
   - mcp__playwright__browser_close
5. Update the existing "## Artifact" section in notes.md (use Edit, do NOT append a new section). Add a "Refined: <timestamp>" line and a one-sentence summary of what changed in response to the hint.

Constraints:
- Do NOT delete and re-scaffold the project. The user wants iteration, not a rewrite.
- Do NOT change the URL or create a new Netlify site.
- Do NOT alter sections of notes.md other than ## Artifact.
- If the request is ambiguous, prefer the smaller change.

Halt after redeploying + re-screenshotting + updating the artifact section.`;
}

function draftsPrompt() {
  if (!existsSync(notesPath)) {
    failHard(`No notes.md at ${notesPath} — run research + build first`);
    process.exit(1);
  }
  const notesBody = readFileSync(notesPath, 'utf-8');
  if (!/## Artifact/.test(notesBody)) {
    failHard(`notes.md has no Artifact section — build phase has not completed`);
    process.exit(1);
  }

  return `You are running the donut mode drafts phase. Follow the mode definition exactly.

# Mode definition

${modeBody}

# Inputs

- Slug: ${SLUG}
- Notes (research + artifact already written):

${notesBody}

# Task — Phase 4: drafts

Output a SINGLE JSON object on stdout, NO prose, NO markdown code fences, just the JSON. Schema:

{
  "hm": {
    "to": "<email address; '' if not found>",
    "to_confidence": "high|medium|low|guessed",
    "to_name": "<recipient first name or full name>",
    "subject": "<subject line>",
    "body": "<email body — plain text, ≤7 sentences, signed '${ME.first}'>",
    "linkedin_dm": "<≤300 char LinkedIn DM variant>",
    "linkedin_url": "<linkedin.com/in/... if known, else ''>",
    "specific_reference": "<the one specific thing from research being referenced — keeps you honest>"
  },
  "recruiter": {
    "to": "<email address; '' if not found>",
    "to_confidence": "high|medium|low|guessed",
    "to_name": "<recipient name or 'team' if unknown>",
    "subject": "<subject line>",
    "body": "<email body — plain text, ≤4 sentences, signed '${ME.first}'>",
    "linkedin_dm": "<≤300 char LinkedIn DM variant>",
    "linkedin_url": "<linkedin.com/in/... if known, else ''>",
    "specific_reference": "<the one specific thing being referenced>"
  },
  "halt_reason": "<empty if drafts succeeded; otherwise explain why no specific reference could be found>"
}

Rules for body content:
- Each email must reference ONE specific thing from the research (a post, talk, commit, paper, blog) — not generic flattery. Put what it is in 'specific_reference'.
- Recruiter body: ≤4 sentences. Name role + apply date, link the donut, ask who to reach out to.
- HM body: ≤7 sentences. Reference the specific thing, one-line what the donut does, link, soft out, optional 15-min ask.
- Banned phrases anywhere: "just checking in", "circling back", "touching base", "passionate about", "would love the opportunity", "synergy".
- One outbound link only in the body (the donut URL from the Artifact section). Optional second link allowed only if it's a Loom. Never three links.
- LinkedIn DM ≤300 chars, also references the specific thing.
- If no recruiter exists (e.g. small startup, founder hires direct, or no public TA staff), write the HM email anyway and leave ALL recruiter fields empty strings. Do NOT set halt_reason for this case — it's a normal outcome on small companies. The HM email alone is a complete result.
- Only set halt_reason if BOTH emails cannot be produced (e.g. no specific reference found for HM, OR no plausible contact at all). Even then, populate whichever email you CAN — halt_reason is for explaining the gap, not blocking the working email.

Do not Write any files. Just print the JSON object as your final reply. The orchestrator will write the files from the JSON.`;
}

const prompt = PHASE === 'research' ? researchPrompt()
             : PHASE === 'ideate'   ? ideatePrompt()
             : PHASE === 'build'    ? buildPrompt()
             : PHASE === 'refine'   ? refinePrompt()
             : draftsPrompt();

// Helper to mark a hard failure in notes.md so the UI sees something useful
// instead of a stub with no explanation. Also fires a Telegram notification.
let failHardNotified = false;
function failHard(reason) {
  log(`FAIL: ${reason}`);
  try {
    if (existsSync(notesPath)) {
      appendFileSync(notesPath, `\n\n## Failure (${PHASE})\n\n_${new Date().toISOString()}_ — ${reason}\n`, 'utf-8');
    } else {
      writeFileSync(notesPath, `# Donut: ${SLUG}\n\n## Failure (${PHASE})\n\n_${new Date().toISOString()}_ — ${reason}\n`, 'utf-8');
    }
  } catch {}
  // Status file so server can show failure cause.
  try {
    writeFileSync(`${donutDir}/.${PHASE}-status.json`, JSON.stringify({
      phase: PHASE, slug: SLUG, status: 'failed',
      finishedAt: new Date().toISOString(),
      reason,
    }, null, 2), 'utf-8');
  } catch {}
  // Notify exactly once per worker (the close handler also notifies on failed
  // paths; we suppress that one if we already did here).
  if (!failHardNotified) {
    failHardNotified = true;
    const t = (typeof titleForNotify !== 'undefined') ? titleForNotify : SLUG;
    try { notify(`❌ <b>Donut ${PHASE} failed</b>\n${t}\n\n${String(reason).slice(0, 300)}`); } catch {}
  }
}

// Parse the JSON Claude prints in the drafts phase and write the four
// per-recipient files: <which>.md (sendable), <which>-linkedin.md (DM),
// <which>.meta.md (briefing). Plus a HALT.md if Claude couldn't find a
// specific reference.
//
// Returns { success: bool, error?: string }.
function writeDraftFilesFromJson(rawText) {
  if (!rawText) return { success: false, error: 'empty result text' };
  const stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const m = stripped.match(/\{[\s\S]*\}/);
  if (!m) return { success: false, error: 'no JSON object found in result' };
  let parsed;
  try { parsed = JSON.parse(m[0]); }
  catch (e) { return { success: false, error: `JSON.parse: ${e.message.slice(0, 200)}` }; }

  const emailsDir = `${donutDir}/emails`;
  mkdirSync(emailsDir, { recursive: true });

  // Always write whichever emails Claude produced — don't let halt_reason
  // block a valid HM email just because the recruiter slot was empty (e.g.
  // small startup with no recruiter). HALT.md is informational, not a gate.
  let wroteAny = false;
  for (const which of ['hm', 'recruiter']) {
    const e = parsed[which];
    if (!e || typeof e !== 'object') continue;
    if (!e.subject || !e.body) continue; // skip empty entries (halt-style)
    wroteAny = true;

    // Sendable email: the format /api/donut/:slug/send parses.
    const headers = [
      `Subject: ${e.subject}`,
      `To: ${e.to || ''}`,
      `From: ${OUTREACH_FROM}`,
      `Reply-To: ${OUTREACH_REPLY_TO}`,
    ].join('\n');
    writeFileSync(`${emailsDir}/${which}.md`, `${headers}\n\n${String(e.body).trim()}\n`, 'utf-8');

    // LinkedIn DM variant — separate file.
    if (e.linkedin_dm) {
      writeFileSync(`${emailsDir}/${which}-linkedin.md`, String(e.linkedin_dm).trim() + '\n', 'utf-8');
    }

    // Briefing sidecar — recipient confidence, LinkedIn URL, what's being referenced.
    const meta = [
      `# ${which === 'hm' ? 'Hiring Manager' : 'Recruiter'} briefing`,
      ``,
      `**Recipient name:** ${e.to_name || '(unknown)'}`,
      `**Email:** ${e.to || '(none)'} (${e.to_confidence || 'unknown'} confidence)`,
      `**LinkedIn:** ${e.linkedin_url || '(none)'}`,
      `**References:** ${e.specific_reference || '(unspecified)'}`,
      ``,
      `_Send window: Tue–Thu, 8–10am Pacific. Use email if confidence ≥ medium; otherwise prefer LinkedIn DM._`,
    ].join('\n');
    writeFileSync(`${emailsDir}/${which}.meta.md`, meta + '\n', 'utf-8');
  }

  // HALT.md is informational only — write it if Claude flagged a gap, but
  // never as a replacement for the email files. If we wrote at least one
  // real email, the user should still be able to send it.
  if (parsed.halt_reason && String(parsed.halt_reason).trim()) {
    writeFileSync(`${emailsDir}/HALT.md`, `# Drafts halted (informational)\n\n${parsed.halt_reason}\n`, 'utf-8');
  } else if (!wroteAny) {
    // Truly nothing produced — escalate so the UI shows the failure.
    writeFileSync(`${emailsDir}/HALT.md`, `# Drafts halted\n\nClaude produced no email content. Re-run drafts after fixing the research notes.\n`, 'utf-8');
  }
  return { success: true };
}

// ---------- spawn claude with sandbox + stream-json + stall timer ----------

const claudeBin = process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`;
const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';

// Per-phase tools allowlist. Tightest possible.
//   - research: web + filesystem (write notes.md)
//   - ideate:   filesystem only — rewrites notes.md sections from existing context
//   - build:    bash (npm/netlify) + filesystem + web + playwright MCP for screenshots
//   - drafts:   read-only + write to emails/
const toolsByPhase = {
  research: 'WebSearch,WebFetch,Read,Write,Edit,Glob,Grep',
  ideate:   'Read,Edit,Glob,Grep',
  build:    'Read,Write,Edit,Bash,Glob,Grep,WebFetch,mcp__playwright__browser_navigate,mcp__playwright__browser_snapshot,mcp__playwright__browser_take_screenshot,mcp__playwright__browser_resize,mcp__playwright__browser_wait_for,mcp__playwright__browser_close',
  refine:   'Read,Write,Edit,Bash,Glob,Grep,WebFetch,mcp__playwright__browser_navigate,mcp__playwright__browser_snapshot,mcp__playwright__browser_take_screenshot,mcp__playwright__browser_resize,mcp__playwright__browser_wait_for,mcp__playwright__browser_close',
  drafts:   'Read,Glob,Grep',
};

// Build phase needs Playwright MCP for headline screenshots of the deployed
// donut. Research/drafts don't — they'd just enable LinkedIn auth temptation
// or pointless browser automation. Use a fresh per-slug profile dir to avoid
// chrome-guard collisions with the drafter/submitter.
const playwrightProfileDir = `${process.env.HOME}/.cache/applyclaw-donut-pw-${SLUG}`;
let mcpConfigPath = null;
if (PHASE === 'build' || PHASE === 'refine') {
  mcpConfigPath = `${donutDir}/.mcp-donut-${PHASE}.json`;
  writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: {
      playwright: {
        command: 'npx',
        args: [
          '@playwright/mcp@latest',
          '--browser=chrome',
          `--user-data-dir=${playwrightProfileDir}`,
          '--viewport-size=1280,900',
        ],
      },
    },
  }), 'utf-8');
}

// Sandbox: --add-dir restricts Edit/Write to these paths. Without this, claude
// could overwrite anything in REPO. We allow only the donut folder, plus
// jd-bodies.json (read) and data/applications.md (read) which the prompt may
// reference.
//
// NOTE: --dangerously-skip-permissions still lets Bash do anything. The bash
// allowlist is mitigated by being phase-scoped (only build phase gets Bash)
// and by cwd being the donut build dir.
const addDirs = PHASE === 'build' || PHASE === 'refine'
  ? [`${donutDir}`, `${REPO}/data`, `${process.env.HOME}/.npm`, `${process.env.HOME}/.cache`]
  : PHASE === 'drafts' || PHASE === 'ideate'
    ? [`${donutDir}`]
    : [`${donutDir}`, `${REPO}/data`];

// Per-phase stall + total timeouts.
//   research: stalls fast (only web tools), 4 min stall, 20 min total
//   ideate:   rewrites notes sections; sonnet can think 2-3 min between
//             stream events on the rewrite, so 4 min stall / 10 min total
//             matches drafts. (2 min stall was killing legit thinking.)
//   build:    npm install can take minutes silently, 10 min stall, 60 min total
//   refine:   targeted edits + redeploy + screenshot, 5 min stall, 20 min total
//   drafts:   pure text, 4 min stall, 10 min total
const STALL_MS = { research: 4 * 60 * 1000, ideate: 4 * 60 * 1000, build: 10 * 60 * 1000, refine: 5 * 60 * 1000, drafts: 4 * 60 * 1000 }[PHASE];
const TOTAL_MS = { research: 20 * 60 * 1000, ideate: 10 * 60 * 1000, build: 60 * 60 * 1000, refine: 20 * 60 * 1000, drafts: 10 * 60 * 1000 }[PHASE];

log(`donut phase=${PHASE} slug=${SLUG}`);
log(`claude bin: ${claudeBin}`);
log(`claude model: ${claudeModel}`);
log(`sandbox dirs: ${addDirs.join(' , ')}`);
log(`tools: ${toolsByPhase[PHASE]}`);
log(`stall=${STALL_MS / 60000}min total=${TOTAL_MS / 60000}min`);
log(`spawning claude (cwd=${PHASE === 'build' ? donutDir : REPO})…`);

const titleForNotify = (meta.company && meta.role) ? `${meta.company} — ${meta.role}` : SLUG;
const phaseEmoji = PHASE === 'research' ? '🔎' : PHASE === 'ideate' ? '💡' : PHASE === 'build' ? '🛠' : PHASE === 'refine' ? '🔧' : '✉️';
notify(`${phaseEmoji} <b>Donut ${PHASE} started</b>\n${titleForNotify}`);

const args = [
  '-p', prompt,
  '--model', claudeModel,
  '--output-format', 'stream-json',
  '--verbose',
  '--allowed-tools', toolsByPhase[PHASE],
  '--dangerously-skip-permissions',
];
if (mcpConfigPath) {
  args.push('--mcp-config', mcpConfigPath);
  args.push('--strict-mcp-config'); // only the playwright server, no inherited MCPs
}
for (const d of addDirs) { args.push('--add-dir', d); }

const child = spawn(claudeBin, args, {
  // Build runs inside the donut folder so any rogue Bash like `rm -rf .` only
  // hits the donut folder, not REPO. Other phases stay in REPO so they can
  // read cv.md / profile easily.
  cwd: (PHASE === 'build' || PHASE === 'refine') ? donutDir : REPO,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

log(`claude pid: ${child.pid}`);

const killCascade = (signal = 'SIGTERM') => { try { child.kill(signal); } catch {} };
process.on('SIGTERM', () => killCascade('SIGTERM'));
process.on('SIGINT',  () => killCascade('SIGINT'));
process.on('exit',    () => killCascade('SIGKILL'));

// Stall detection: if no stream event arrives for STALL_MS, kill.
let stuckTimer = null;
let stuckReason = null;
function armStuckTimer() {
  if (stuckTimer) clearTimeout(stuckTimer);
  stuckTimer = setTimeout(() => {
    stuckReason = `stall: no stream events for ${STALL_MS / 60000} min`;
    log(`STUCK: ${stuckReason} — killing`);
    try { child.kill('SIGKILL'); } catch {}
  }, STALL_MS);
}
armStuckTimer();

// Hard total timeout
let totalKilled = false;
const totalTimer = setTimeout(() => {
  totalKilled = true;
  stuckReason = `total timeout: phase ran > ${TOTAL_MS / 60000} min`;
  log(`HANG TIMEOUT: ${stuckReason} — killing`);
  try { child.kill('SIGKILL'); } catch {}
}, TOTAL_MS);

let lineBuf = '';
let lastAssistantText = '';
let finalResultText = '';

// Parse + log stream events. Lifted from submitter.mjs.
function handleStreamEvent(evt) {
  switch (evt.type) {
    case 'system':
      logAppend(`[system] ${evt.subtype || 'init'} model=${evt.model || claudeModel}`);
      break;
    case 'assistant': {
      const blocks = Array.isArray(evt.message?.content) ? evt.message.content : [];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) {
          lastAssistantText = b.text;
          logAppend(`[text] ${b.text.slice(0, 240)}${b.text.length > 240 ? '…' : ''}`);
        } else if (b.type === 'tool_use') {
          const arg = (() => {
            try {
              const a = b.input || {};
              if (a.url) return `url=${String(a.url).slice(0, 100)}`;
              if (a.query) return `query="${String(a.query).slice(0, 80)}"`;
              if (a.file_path) return `file=${a.file_path}`;
              if (a.command) return `cmd="${String(a.command).slice(0, 100).replace(/\n/g, ' ')}"`;
              return JSON.stringify(a).slice(0, 100);
            } catch { return ''; }
          })();
          logAppend(`[tool] ${b.name} ${arg}`);
        } else if (b.type === 'thinking' && b.thinking) {
          logAppend(`[thinking] ${b.thinking.slice(0, 200)}${b.thinking.length > 200 ? '…' : ''}`);
        }
      }
      break;
    }
    case 'user': {
      const blocks = Array.isArray(evt.message?.content) ? evt.message.content : [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          let snippet = '';
          if (typeof b.content === 'string') snippet = b.content;
          else if (Array.isArray(b.content)) {
            const t = b.content.find(c => c.type === 'text');
            if (t) snippet = t.text || '';
          }
          logAppend(`[tool-result${b.is_error ? ' ERROR' : ''}] ${snippet.slice(0, 200).replace(/\n/g, ' ')}`);
        }
      }
      break;
    }
    case 'result':
      finalResultText = evt.result || lastAssistantText || '';
      logAppend(`[result] subtype=${evt.subtype || '?'} cost=${evt.total_cost_usd ?? '?'} dur=${evt.duration_ms ?? '?'}ms turns=${evt.num_turns ?? '?'}`);
      logAppend(`[result-text] ${finalResultText.slice(0, 500)}${finalResultText.length > 500 ? '…' : ''}`);
      break;
    default:
      logAppend(`[${evt.type}]`);
  }
}

child.stdout.on('data', d => {
  lineBuf += d.toString();
  let nl;
  while ((nl = lineBuf.indexOf('\n')) >= 0) {
    const line = lineBuf.slice(0, nl);
    lineBuf = lineBuf.slice(nl + 1);
    if (!line.trim()) continue;
    armStuckTimer();
    try { handleStreamEvent(JSON.parse(line)); }
    catch { logAppend(`[raw] ${line.slice(0, 200)}`); }
  }
});

child.stderr.on('data', d => {
  for (const line of d.toString().split('\n')) {
    if (line.trim()) logAppend(`[stderr] ${line.slice(0, 240)}`);
  }
});

child.on('error', err => log(`spawn error: ${err.message}`));

child.on('close', (code, signal) => {
  clearTimeout(totalTimer);
  if (stuckTimer) clearTimeout(stuckTimer);

  log(`claude closed: code=${code} signal=${signal}`);

  // Cleanup: kill any leftover playwright-mcp + chrome processes for this slug,
  // and remove the MCP config file. The chrome profile dir is preserved so a
  // re-run can reuse it (cookies, cache).
  if (mcpConfigPath) {
    try { execSync(`pkill -9 -f "playwright-mcp.*${SLUG}\\|--user-data-dir=${playwrightProfileDir}"`, { stdio: 'ignore' }); } catch {}
    try { execSync(`rm -f ${mcpConfigPath}`); } catch {}
  }

  let status, reason;
  if (totalKilled || stuckReason) {
    status = 'failed';
    reason = stuckReason;
  } else if (code === 0) {
    status = 'done';
    reason = null;
  } else {
    status = 'failed';
    reason = `exit code ${code}${signal ? ` (signal ${signal})` : ''}`;
    if (lastAssistantText) reason += `: ${lastAssistantText.slice(0, 200)}`;
  }

  // Drafts phase: parse the JSON Claude printed and write clean files.
  // Strict format (Subject:/To:/From:/Reply-To:/blank/body) is what the
  // /api/donut/:slug/send endpoint expects. Anything else goes into a sidecar
  // .meta.md briefing so the user has the recipient confidence + linkedin url
  // available without polluting the email body.
  if (PHASE === 'drafts' && status === 'done') {
    const ok = writeDraftFilesFromJson(finalResultText || lastAssistantText);
    if (!ok.success) {
      status = 'failed';
      reason = `drafts JSON parse failed: ${ok.error}`;
      failHard(reason);
    }
  }

  // If failed, surface to notes.md
  if (status === 'failed' && PHASE !== 'drafts') failHard(reason);
  // (drafts already called failHard above on parse-fail path)

  writeFileSync(`${donutDir}/.${PHASE}-status.json`, JSON.stringify({
    phase: PHASE, slug: SLUG, status,
    exitCode: code, signal,
    finishedAt: new Date().toISOString(),
    reason,
    summary: (finalResultText || lastAssistantText || '').slice(0, 2000),
  }, null, 2), 'utf-8');

  // Telegram notification on phase end. failHard already notifies on the
  // failed paths; only notify here for clean done OR for the rare close-with-
  // bad-exit-code path that didn't go through failHard.
  if (status === 'done') {
    const nextStep = PHASE === 'research'
      ? '👉 Pick an idea in the UI to start the build.'
      : PHASE === 'ideate'
        ? '👉 New ideas ready — pick or regenerate again in the UI.'
        : PHASE === 'build'
          ? '👉 Click "Draft outreach emails" in the UI.'
          : PHASE === 'refine'
            ? '👉 Donut refined + redeployed. Re-check the live URL.'
            : '👉 Drafts ready — review + send via the UI.';
    notify(`✅ <b>Donut ${PHASE} done</b>\n${titleForNotify}\n\n${nextStep}`);
  } else if (!failHardNotified) {
    notify(`❌ <b>Donut ${PHASE} failed</b>\n${titleForNotify}\n\n${(reason || 'unknown').slice(0, 300)}\n\nLog: donuts/${SLUG}/${PHASE}.log`);
  }

  process.exit(status === 'done' ? 0 : 2);
});
