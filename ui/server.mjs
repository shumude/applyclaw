#!/usr/bin/env node
/**
 * ui/server.mjs — ApplyClaw review UI.
 *
 * Binds 127.0.0.1:3000 by default (UI_HOST to change). See docs/AGENT_SETUP.md for remote access.
 *
 * Endpoints:
 *   GET  /                  — main HTML (HTMX-driven)
 *   GET  /api/triage        — today's triage as JSON
 *   GET  /api/queue         — today's queue as JSON
 *   POST /api/draft/:slug   — fire drafter for one role
 *   POST /api/submit/:slug  — fire submitter for one role (TBD)
 *   GET  /api/job/:jobId    — poll a running job for status
 *
 * Files are the source of truth (data/triage/{date}.json, data/queue/{date}.md, etc.).
 * The UI just reads and triggers.
 *
 * Auth: a single shared HTTP basic password from .env (UI_PASSWORD).
 *   If UI_PASSWORD is unset there is no auth; only do that on a private network.
 */

import express from 'express';
import { spawn, execSync } from 'child_process';
import { activeHolder } from '../scripts/profile-lock.mjs';
import { ME, OUTREACH_FROM, OUTREACH_REPLY_TO, UI_PUBLIC_URL } from '../scripts/lib/identity.mjs';
import { readFileSync, existsSync, writeFileSync, readdirSync, statSync, unlinkSync, appendFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const PORT = parseInt(process.env.UI_PORT || '3000', 10);

// Load .env
const envPath = `${REPO}/.env`;
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  }
}

const app = express();
app.use(express.json());

// Optional basic auth
if (process.env.UI_PASSWORD) {
  app.use((req, res, next) => {
    const hdr = req.headers.authorization || '';
    const m = hdr.match(/^Basic\s+(.+)$/);
    if (!m) {
      res.set('WWW-Authenticate', 'Basic realm="applyclaw"');
      return res.status(401).send('Auth required');
    }
    const [, b64] = m;
    const [user, pass] = Buffer.from(b64, 'base64').toString('utf-8').split(':');
    if (pass !== process.env.UI_PASSWORD) {
      res.set('WWW-Authenticate', 'Basic realm="applyclaw"');
      return res.status(401).send('Wrong password');
    }
    next();
  });
}

// === In-memory job tracking ===
const jobs = new Map(); // jobId → {status, startedAt, finishedAt, log, role}
let nextJobId = 1;

function startJob(scriptPath, args, env, role) {
  const jobId = String(nextJobId++);
  const job = {
    id: jobId,
    role,
    status: 'running',
    startedAt: new Date().toISOString(),
    log: '',
  };
  jobs.set(jobId, job);

  const child = spawn('node', [scriptPath, ...args], {
    cwd: REPO,
    env: { ...process.env, ...env },
  });
  child.stdout.on('data', d => job.log += d.toString());
  child.stderr.on('data', d => job.log += d.toString());
  child.on('close', code => {
    job.status = code === 0 ? 'done' : 'failed';
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
  });
  return jobId;
}

// === Helpers ===
// Use the host's local timezone (set on the VM to America/New_York), not
// UTC. toISOString() gives UTC date which rolls over at 8pm EDT — that
// causes the triage file written at 7:40pm EDT (still 'today' to the user)
// to be unreachable an hour later because the server is already looking
// for tomorrow. en-CA formats as YYYY-MM-DD natively.
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function toSlug(company, title) {
  const co = slugify(company);
  const ti = slugify(title).slice(0, 40);
  return `${co}-${ti}`;
}

function getPipelineStatus(company, title) {
  const slug = toSlug(company, title);
  // 1. Currently drafting or queued to draft
  const activeId = activeDrafts.get(slug);
  if (activeId) {
    const j = jobs.get(activeId);
    if (j && j.status === 'running') return 'drafting';
  }
  if (draftQueue.some(d => d.slug === slug)) return 'drafting';
  // 2. Check submit queue
  try {
    const sq = SubmitQ.readQueue();
    const sqItem = sq.items.find(i => i.slug === slug);
    if (sqItem) {
      if (sqItem.status === 'submitting') return 'submitting';
      if (sqItem.status === 'done') return 'submitted';
    }
  } catch {}
  // 3. Check draft files for submitted status or existence
  const queueDir = `${REPO}/data/queue`;
  if (existsSync(queueDir)) {
    try {
      const dates = readdirSync(queueDir).sort().reverse();
      for (const d of dates) {
        const p = `${queueDir}/${d}/${slug}.json`;
        if (existsSync(p)) {
          const draft = JSON.parse(readFileSync(p, 'utf-8'));
          if (draft.lastSubmitAttempt?.outcome === 'submitted') return 'submitted';
          return 'drafted';
        }
      }
    } catch {}
  }
  return null;
}

// === Routes ===
app.get('/', (req, res) => {
  res.sendFile(`${__dirname}/public/index.html`);
});

app.get('/api/triage', (req, res) => {
  if (req.query.date) {
    const path = `${REPO}/data/triage/${req.query.date}.json`;
    if (!existsSync(path)) return res.json({ date: req.query.date, count: 0, items: [] });
    return res.json(JSON.parse(readFileSync(path, 'utf-8')));
  }
  // Default: merge last 2 triage dates so yesterday's items don't vanish
  // when today's scan yields only a handful of new roles.
  const dir = `${REPO}/data/triage`;
  if (!existsSync(dir)) return res.json({ date: today(), count: 0, items: [], dates: [] });
  const dates = readdirSync(dir)
    .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map(f => f.replace('.json', ''))
    .sort()
    .reverse()
    .slice(0, 2);
  if (!dates.length) return res.json({ date: today(), count: 0, items: [], dates: [] });
  const merged = [];
  for (const d of dates) {
    const data = JSON.parse(readFileSync(`${dir}/${d}.json`, 'utf-8'));
    for (const it of (data.items || [])) {
      merged.push({ ...it, triageDate: d });
    }
  }
  // Dedup: if the same URL appears in both dates (re-triaged), keep the newer one
  const seen = new Set();
  const deduped = [];
  for (const it of merged) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    deduped.push(it);
  }
  // Enrich with pipeline status so the UI can show drafting/drafted/submitting/submitted tags
  for (const it of deduped) {
    it.pipelineStatus = getPipelineStatus(it.company, it.title);
  }
  res.json({ date: dates[0], dates, count: deduped.length, items: deduped });
});

app.get('/api/triage-dates', (req, res) => {
  const dir = `${REPO}/data/triage`;
  if (!existsSync(dir)) return res.json({ dates: [] });
  const dates = readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => f.replace('.json', ''))
    .sort()
    .reverse();
  res.json({ dates });
});

app.get('/api/queue', (req, res) => {
  // New format: data/queue/{date}/{slug}.json (one file per role)
  const dir = `${REPO}/data/queue`;
  if (!existsSync(dir)) return res.json({ items: [] });
  const items = [];

  for (const entry of readdirSync(dir)) {
    const fullPath = `${dir}/${entry}`;
    let isDir = false;
    try { isDir = statSync(fullPath).isDirectory(); } catch { continue; }
    if (!isDir) continue;
    // entry is a date dir
    for (const f of readdirSync(fullPath).filter(x => x.endsWith('.json'))) {
      try {
        const data = JSON.parse(readFileSync(`${fullPath}/${f}`, 'utf-8'));
        // Skip files that aren't real draft entries — eg. stray
        // intermediate dumps from the drafter (mcp-drafter-*.json).
        // Real drafts always have a slug. Without this guard the UI
        // renders ghost cards with `?` company/title that can't be
        // cancelled.
        if (!data.slug || !data.company) continue;
        items.push({ ...data, date: entry });
      } catch {}
    }
  }

  // Hide successfully-submitted drafts by default — they live in
  // applications.md and don't need to clutter the Drafts tab. Pass
  // ?include=submitted to surface them (eg. for a future history view).
  const includeSubmitted = req.query.include === 'submitted';
  const visible = includeSubmitted
    ? items
    : items.filter(it => it.lastSubmitAttempt?.outcome !== 'submitted');

  // Sort newest first by startedAt
  visible.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  res.json({ items: visible });
});

app.get('/api/queue/:date/:slug', (req, res) => {
  const path = `${REPO}/data/queue/${req.params.date}/${req.params.slug}.json`;
  if (!existsSync(path)) return res.status(404).json({ error: 'not found' });
  res.json(JSON.parse(readFileSync(path, 'utf-8')));
});

// Auto-push helper — runs git add/commit/push after a UI-triggered save.
// Debounced so rapid edits batch into one push.
let pushTimer = null;
let pendingPushReason = '';
function schedulePush(reason = 'ui edit') {
  // Opt-in: only for a PRIVATE data repo you own. Off by default.
  if (process.env.UI_GIT_SYNC !== '1') return;
  pendingPushReason = reason;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const msg = pendingPushReason;
    pendingPushReason = '';
    spawn('bash', ['-c', `cd ${REPO} && git add -A && git diff --cached --quiet || (git commit -m "ui: ${msg}" --quiet && git push --quiet)`], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  }, 2500); // 2.5s debounce
}

// Normalize a question for matching
function normalizeQuestion(q) {
  return String(q || '')
    .toLowerCase()
    .replace(/[^\w\s?]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Append (or update) a learned answer
function recordLearnedAnswer({ question, answer, company, role, originalConfidence }) {
  const path = `${REPO}/data/learned-answers.json`;
  let bank;
  try {
    bank = existsSync(path)
      ? JSON.parse(readFileSync(path, 'utf-8'))
      : { version: 1, items: [] };
  } catch {
    bank = { version: 1, items: [] };
  }
  if (!bank.items) bank.items = [];

  const norm = normalizeQuestion(question);
  // If we have an existing item with the same normalized question, update it (most recent edit wins)
  const idx = bank.items.findIndex(it => normalizeQuestion(it.question) === norm);
  const entry = {
    question,
    normalized: norm,
    answer,
    confidence: 'yellow',  // user-edited answers default to yellow (reusable seed)
    sources: idx >= 0
      ? [...(bank.items[idx].sources || []), { company, role, date: new Date().toISOString() }]
      : [{ company, role, date: new Date().toISOString() }],
    originalConfidence: idx >= 0 ? bank.items[idx].originalConfidence : originalConfidence,
    timesUsed: idx >= 0 ? (bank.items[idx].timesUsed || 0) + 1 : 1,
    addedAt: idx >= 0 ? bank.items[idx].addedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  if (idx >= 0) bank.items[idx] = entry;
  else bank.items.push(entry);

  writeFileSync(path, JSON.stringify(bank, null, 2), 'utf-8');
  return entry;
}

// === Edit a single answer in a queue draft ===
// Rewrite a draft answer from scratch using Claude. Returns the new answer
// text — does NOT save it (caller decides whether to keep). Pulls JD + CV +
// other approved answers from the same draft for tone consistency.
app.post('/api/queue/:date/:slug/redraft-answer', async (req, res) => {
  const path = `${REPO}/data/queue/${req.params.date}/${req.params.slug}.json`;
  if (!existsSync(path)) return res.status(404).json({ error: 'draft not found' });
  const aidx = parseInt((req.body || {}).aidx, 10);
  if (isNaN(aidx)) return res.status(400).json({ error: 'need integer aidx' });

  const draft = JSON.parse(readFileSync(path, 'utf-8'));
  const ans = (draft.answers || [])[aidx];
  if (!ans) return res.status(404).json({ error: 'answer index OOB' });
  if (!ans.question) return res.status(400).json({ error: 'answer has no question — nothing to draft against' });

  // Gather context
  const cv = existsSync(`${REPO}/cv.md`) ? readFileSync(`${REPO}/cv.md`, 'utf-8') : '';
  const profile = existsSync(`${REPO}/modes/_profile.md`) ? readFileSync(`${REPO}/modes/_profile.md`, 'utf-8') : '';
  let jdBody = '';
  if (draft.url) {
    try {
      const store = JSON.parse(readFileSync(`${REPO}/data/jd-bodies.json`, 'utf-8'));
      jdBody = store[draft.url]?.body || '';
    } catch {}
  }
  // Other approved answers (not the one being rewritten) as tone reference
  const otherAnswers = (draft.answers || [])
    .filter((_, i) => i !== aidx)
    .filter(a => a.answer && a.answer.length > 30 && a.confidence !== 'red')
    .slice(0, 5);

  const prompt = `You are rewriting one job-application answer for ${ME.name} (${ME.headline}). They weren't satisfied with the existing answer and asked for a fresh take. Use the same question, but write something better.

# Question being answered

${ans.question}

# Their current answer (they didn't like this — write something different, NOT a tweak)

${ans.answer || '(empty)'}

# Company + role

Company: ${draft.company || '(unknown)'}
Role:    ${draft.title || '(unknown)'}

# Job description

${jdBody ? jdBody.slice(0, 6000) : '(no JD body cached — work from company + role)'}

# the candidate's CV

${cv}

# the candidate's profile / self-assessment

${profile.slice(0, 4000)}

# Other answers they already approved on this same application (tone reference)

${otherAnswers.length
  ? otherAnswers.map(a => `Q: ${a.question}\nA: ${a.answer}\n`).join('\n')
  : '(none — match the tone of their profile)'}

# Your task

Write a single fresh answer to the question. Rules:

- First person, ${ME.first}'s voice. Match the tone of their other answers if any.
- Specific to THIS company + role + JD. Reference one concrete thing from the JD or company that maps to one concrete thing in their CV / profile.
- Take a different angle than their current draft — don't just polish the same approach.
- No banned phrases: "passionate about", "would love the opportunity", "perfect fit", "thrilled", "honored", "synergy".
- No em dashes ("—") or en dashes ("–"). Use commas, periods, semicolons.
- Length: 80–200 words unless the question implies more or less.
- If the question has a length limit visible, stay well under it.
- Don't restate the question. Just answer.
- Plain text only — no markdown, headers, or bullets unless the question explicitly asks.

Output ONLY the answer text. No preamble, no commentary.`;

  const claudeBin = process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`;
  const { spawn } = await import('child_process');
  const child = spawn(claudeBin, [
    '-p', prompt,
    '--model', process.env.CLAUDE_MODEL || 'claude-sonnet-4-6',
    '--output-format', 'json',
    '--allowed-tools', 'Read',
    '--dangerously-skip-permissions',
  ], { cwd: REPO, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });

  let out = '', err = '';
  child.stdout.on('data', d => { out += d.toString(); });
  child.stderr.on('data', d => { err += d.toString(); });

  // 3 min cap — these prompts are bigger than the unknown-q version because
  // they include other-answers + the existing draft, so allow more headroom.
  let timedOut = false;
  const killTimer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, 3 * 60 * 1000);

  child.on('close', (code, signal) => {
    clearTimeout(killTimer);
    if (code !== 0) {
      const reason = timedOut ? 'timed out after 3 min' : `exit ${code}${signal ? ` (signal ${signal})` : ''}`;
      return res.status(502).json({ error: `claude ${reason}${err ? ': ' + err.slice(0, 200) : ''}` });
    }
    let answer = '';
    try {
      const wrapped = JSON.parse(out);
      answer = (wrapped.result || out).trim();
    } catch { answer = out.trim(); }
    answer = answer.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
    res.json({ ok: true, answer });
  });
});

app.put('/api/queue/:date/:slug/answer/:aidx', (req, res) => {
  const path = `${REPO}/data/queue/${req.params.date}/${req.params.slug}.json`;
  if (!existsSync(path)) return res.status(404).json({ error: 'draft not found' });
  const aidx = parseInt(req.params.aidx, 10);
  const newAnswer = (req.body || {}).answer;
  if (typeof newAnswer !== 'string') return res.status(400).json({ error: 'need answer string' });

  const data = JSON.parse(readFileSync(path, 'utf-8'));
  if (!data.answers || !data.answers[aidx]) return res.status(404).json({ error: 'answer index OOB' });

  const a = data.answers[aidx];
  const oldAnswer = a.answer;
  const oldConfidence = a.confidence;

  // Update the answer
  a.answer = newAnswer;
  if (a.confidence === 'red') {
    a.confidence = 'yellow';
  }
  a.userEdited = true;

  // Recompute submit readiness
  data.hasRed = data.answers.some(x => x.confidence === 'red');
  data.submitReady = !data.hasRed;
  data.lastEditedAt = new Date().toISOString();
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8');

  // Record to learned-answers if the answer actually changed.
  // Skip whitespace-only diffs.
  let learned = null;
  if (newAnswer.trim() !== (oldAnswer || '').trim()) {
    try {
      learned = recordLearnedAnswer({
        question: a.question,
        answer: newAnswer,
        company: data.company,
        role: data.title,
        originalConfidence: oldConfidence,
      });
    } catch (e) {
      // non-fatal
      console.error('learned-answers write failed:', e.message);
    }
  }

  schedulePush(`answer edit, ${data.company} Q${aidx + 1}`);
  res.json({ ok: true, submitReady: data.submitReady, hasRed: data.hasRed, learned });
});

// Endpoint for the drafter / debugging: get learned answers
app.get('/api/learned-answers', (req, res) => {
  const path = `${REPO}/data/learned-answers.json`;
  if (!existsSync(path)) return res.json({ items: [] });
  res.json(JSON.parse(readFileSync(path, 'utf-8')));
});

// Edit cover letter
app.put('/api/queue/:date/:slug/cover', (req, res) => {
  const path = `${REPO}/data/queue/${req.params.date}/${req.params.slug}.json`;
  if (!existsSync(path)) return res.status(404).json({ error: 'draft not found' });
  const newCover = (req.body || {}).coverLetter;
  if (typeof newCover !== 'string') return res.status(400).json({ error: 'need coverLetter string' });
  const data = JSON.parse(readFileSync(path, 'utf-8'));
  data.coverLetter = newCover;
  data.lastEditedAt = new Date().toISOString();
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8');
  // Also rewrite the cover letter MD file if we track its path
  if (data.coverLetterPath) {
    const fullPath = `${REPO}/${data.coverLetterPath}`;
    try {
      writeFileSync(fullPath, `# Cover letter, ${data.company}, ${data.title}\n\n${newCover}\n`, 'utf-8');
    } catch {}
  }
  schedulePush(`cover letter edit, ${data.company}`);
  res.json({ ok: true });
});

// Cancel/delete a draft entirely. Removes data/queue/{date}/{slug}.json,
// and also cancels any pending submit-queue item for the same slug so the
// worker doesn't pick it up. Idempotent — missing draft returns 404 once,
// then 404 forever (which is fine).
app.delete('/api/queue/:date/:slug', (req, res) => {
  const { date, slug } = req.params;
  const path = `${REPO}/data/queue/${date}/${slug}.json`;
  if (!existsSync(path)) return res.status(404).json({ error: 'draft not found' });

  let company = slug;
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8'));
    company = data.company || slug;
  } catch {}

  // Cancel any pending submit-queue entry for this slug, and hide any
  // already-failed entries so the cancelled draft doesn't keep showing up
  // in the Submit Queue's "Recent" section.
  let cancelledQueueItems = 0;
  let hiddenQueueItems = 0;
  try {
    const q = SubmitQ.readQueue();
    for (const it of q.items) {
      if (it.slug !== slug) continue;
      if (it.status === 'queued' || it.status === 'submitting' || it.status === 'waiting-user') {
        SubmitQ.updateItem(it.id, {
          status: 'failed',
          finishedAt: new Date().toISOString(),
          lastError: 'draft cancelled by user',
          hidden: true,
        });
        cancelledQueueItems++;
      } else if (it.status === 'failed' || it.status === 'done') {
        // Hide stale rows tied to this cancelled draft so they vanish from
        // the UI's Recent section.
        SubmitQ.updateItem(it.id, { hidden: true });
        hiddenQueueItems++;
      }
    }
  } catch (e) {
    console.error('failed to cancel submit-queue items:', e.message);
  }

  // Delete the draft file.
  try {
    unlinkSync(path);
  } catch (e) {
    return res.status(500).json({ error: `failed to delete draft: ${e.message}` });
  }

  schedulePush(`cancel draft, ${company}`);
  res.json({ ok: true, cancelledQueueItems });
});

// Skip drafting on a failed draft and enqueue for auto-submission.
// The draft has no answers — the submitter falls through to live form-fill
// from cv.md / profile.yml and will pause on each unknown question. Used
// when re-drafting will fail the same way (eg. Amazon login wall) but a
// live form-fill might succeed because the submitter handles auth flows
// the drafter doesn't.
app.post('/api/queue/:date/:slug/skip-draft', (req, res) => {
  const { date, slug } = req.params;
  const path = `${REPO}/data/queue/${date}/${slug}.json`;
  if (!existsSync(path)) return res.status(404).json({ error: 'draft not found' });

  let draft;
  try { draft = JSON.parse(readFileSync(path, 'utf-8')); }
  catch (e) { return res.status(500).json({ error: `read failed: ${e.message}` }); }

  // Reset the failed state so /api/submit's hasRed check doesn't trip and
  // the queue.enqueue() dedupe sees the slug as a fresh candidate.
  draft.status = 'ready';
  draft.hasRed = false;
  draft.skipDraft = true; // marker so the submitter knows answers are intentionally empty
  if (!draft.answers) draft.answers = [];
  if (!draft.coverLetter) draft.coverLetter = '';

  try { writeFileSync(path, JSON.stringify(draft, null, 2), 'utf-8'); }
  catch (e) { return res.status(500).json({ error: `write failed: ${e.message}` }); }

  const item = SubmitQ.enqueue({
    slug, date,
    company: draft.company,
    title: draft.title,
    url: draft.url,
  });
  schedulePush(`skip-draft + enqueue ${draft.company}`);
  res.json({ ok: true, item });
});

app.get('/api/applications', (req, res) => {
  const path = `${REPO}/data/applications.md`;
  if (!existsSync(path)) return res.json({ items: [] });
  const text = readFileSync(path, 'utf-8');
  const items = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\|\s*(\d+)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    if (m) items.push({ n: m[1], date: m[2], company: m[3], role: m[4], score: m[5], status: m[6].trim() });
  }
  // Attach the original posting URL by joining with the submit-queue
  // (matched on company+role) so the Submitted UI panel can show an
  // "Open posting" link. applications.md doesn't store the URL itself.
  try {
    const sq = SubmitQ.readQueue();
    const urlByKey = new Map();
    for (const it of sq.items || []) {
      if (!it.url || !it.company || !it.title) continue;
      const key = `${it.company.toLowerCase()}::${it.title.toLowerCase()}`;
      // Prefer the most recent (last write wins).
      urlByKey.set(key, it.url);
    }
    for (const a of items) {
      const k = `${(a.company || '').toLowerCase()}::${(a.role || '').toLowerCase()}`;
      const u = urlByKey.get(k);
      if (u) a.url = u;
    }
  } catch {}

  // Attach the triage-generated one-line summary for each row. Scans the
  // last ~14 triage JSON snapshots and builds a lookup. Latest wins. Keyed
  // by both url and company::title so we hit even when the URL drifted
  // (e.g. handshake redirect after submit).
  try {
    const triageDir = `${REPO}/data/triage`;
    if (existsSync(triageDir)) {
      const files = readdirSync(triageDir)
        .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
        .sort()
        .slice(-14); // last 2 weeks is plenty for the Submitted view
      const summaryByUrl = new Map();
      const summaryByKey = new Map();
      for (const f of files) {
        try {
          const data = JSON.parse(readFileSync(`${triageDir}/${f}`, 'utf-8'));
          const list = Array.isArray(data) ? data : (data.items || []);
          for (const t of list) {
            if (!t || !t.summary) continue;
            if (t.url) summaryByUrl.set(t.url, t.summary);
            const k = `${(t.company || '').toLowerCase()}::${((t.title || t.role) || '').toLowerCase()}`;
            if (k !== '::') summaryByKey.set(k, t.summary);
          }
        } catch {}
      }
      for (const a of items) {
        const k = `${(a.company || '').toLowerCase()}::${(a.role || '').toLowerCase()}`;
        a.summary = (a.url && summaryByUrl.get(a.url)) || summaryByKey.get(k) || '';
      }
    }
  } catch {}

  res.json({ items });
});

app.get('/api/applications/:company/:role/draft', (req, res) => {
  const co = decodeURIComponent(req.params.company).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const ti = decodeURIComponent(req.params.role).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const slug = `${co}-${ti}`;
  // Search all date dirs for this slug
  const queueDir = `${REPO}/data/queue`;
  if (!existsSync(queueDir)) return res.json({ found: false });
  try {
    const dates = readdirSync(queueDir).sort().reverse();
    for (const d of dates) {
      const p = `${queueDir}/${d}/${slug}.json`;
      if (existsSync(p)) {
        const draft = JSON.parse(readFileSync(p, 'utf-8'));
        return res.json({ found: true, date: d, slug, answers: draft.answers || [], coverLetter: draft.coverLetter || null });
      }
    }
  } catch {}
  res.json({ found: false });
});

// Track active draft jobs by slug to dedupe rapid taps
const activeDrafts = new Map(); // slug → jobId

// Serial draft queue — one drafter at a time to avoid browser profile collisions.
const draftQueue = [];
let draftBusy = false;

// Periodic re-drain: when the queue was held back because a submitter was
// running, drainDraftQueue() returns silently and never gets re-invoked
// (enqueue is event-driven, child.on('close') only fires after we actually
// start a draft). Poll every 3s so we pick up where we left off once the
// submitter releases the profile lock.
setInterval(() => { drainDraftQueue(); }, 3000).unref();

function enqueueDraft(job, slug, url, company, title) {
  draftQueue.push({ job, slug, url, company, title });
  drainDraftQueue();
}

function drainDraftQueue() {
  if (draftBusy || draftQueue.length === 0) return;
  // Cross-process gate: submit-worker shares the same Chrome profile via
  // profile-lock.mjs. If a submitter is mid-flight, don't spawn a drafter —
  // it would wait 15 min on the lock then die. Defer; the poll below
  // re-drains every 3s, and the submitter's release will let us through.
  const holder = activeHolder();
  if (holder && holder.pid !== process.pid) return;
  draftBusy = true;
  const { job, slug, url, company, title } = draftQueue.shift();

  job.status = 'running';
  job.stage = 'drafting';

  const child = spawn(
    'node',
    [`${REPO}/scripts/draft-one.mjs`, '--url', url, '--company', company, '--title', title],
    {
      cwd: REPO,
      env: {
        ...process.env,
        CLAUDE_BIN: process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`,
      },
    }
  );

  child.stdout.on('data', d => { job.log += d.toString(); });
  child.stderr.on('data', d => { job.log += d.toString(); });
  child.on('close', code => {
    job.exitCode = code;
    job.status = code === 0 ? 'done' : 'failed';
    job.finishedAt = new Date().toISOString();
    if (activeDrafts.get(slug) === job.id) activeDrafts.delete(slug);
    draftBusy = false;
    drainDraftQueue();
  });
}

app.post('/api/draft', (req, res) => {
  const { url, company, title } = req.body || {};
  if (!url || !company || !title) {
    return res.status(400).json({ error: 'need url, company, title' });
  }

  const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    + '-' + title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

  // Dedup: if same slug already drafting or queued, return its existing jobId
  const existingId = activeDrafts.get(slug);
  if (existingId && jobs.get(existingId)?.status === 'running') {
    return res.json({ ok: true, jobId: existingId, slug, alreadyRunning: true });
  }

  const jobId = String(nextJobId++);
  const job = {
    id: jobId,
    role: { kind: 'draft', url, company, title, slug },
    status: 'queued',
    startedAt: new Date().toISOString(),
    log: '',
    stage: 'queued',
  };
  jobs.set(jobId, job);
  activeDrafts.set(slug, jobId);

  enqueueDraft(job, slug, url, company, title);

  res.json({ ok: true, jobId, slug, queued: draftQueue.length });
});

// Legacy stub for old fetch path — redirects to new endpoint
app.post('/api/draft/:slug', (req, res) => {
  // Old UI sent the role in body; just forward
  req.url = '/api/draft';
  app._router.handle(req, res);
});

// ── Drop-in URL pipeline ────────────────────────────────────────────
//
// User pastes any career-page URL they've already vetted. We Playwright-
// fetch the page (title/company/JD body via DOM extraction, no LLM
// reasoning), persist the JD body into jd-bodies.json so the drafter can
// read it, then immediately spawn draft-one.mjs. Result lands as a draft
// in the queue — ready to review and submit. Skips triage entirely
// (drop-ins are user-vetted by definition).
//
// Side-steps the "we don't have a parser for that ATS" problem — works on
// iCIMS, SAP SuccessFactors, Taleo, J&J careers, custom careers pages.
import { appendFileSync as _appendFileSync, readFileSync as _readFileSync } from 'fs';
import { fetchPage } from '../scripts/fetch-page.mjs';

const dropinJobs = new Map();
let nextDropinId = 1;

app.post('/api/dropin', async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return res.status(400).json({ error: 'need a valid http(s) url' });
  }

  const jobId = String(nextDropinId++);
  const job = {
    id: jobId,
    url,
    stage: 'fetching',  // fetching → drafting → done | failed
    status: 'running',
    startedAt: new Date().toISOString(),
    log: '',
  };
  dropinJobs.set(jobId, job);

  // Reply immediately so the UI can poll. Do the work async.
  res.json({ ok: true, jobId });

  // Stage 1: Web-Unlocker-fetch the page to extract title/company/JD body.
  // Direct in-process call — no subprocess spawn.
  let payload;
  try {
    payload = await fetchPage(url);
  } catch (e) {
    payload = { ok: false, error: `fetchPage threw: ${e.message}` };
  }

  if (!payload || !payload.ok) {
    job.status = 'failed';
    job.error = payload?.error || 'fetcher returned no payload';
    job.finishedAt = new Date().toISOString();
    return;
  }

  const finalUrl = payload.final_url || url;
  const title = (payload.title || 'Unknown role').replace(/\t/g, ' ').slice(0, 200);
  const company = (payload.company || 'Unknown company').replace(/\t/g, ' ').slice(0, 100);

  job.title = title;
  job.company = company;
  job.finalUrl = finalUrl;
  job.bodyLen = (payload.jd_body || '').length;
  job.fetchSource = payload.source;
  job.log += `[fetch] ok source=${payload.source} body=${job.bodyLen} title=${title.slice(0, 60)}\n`;

  // Persist the JD body into jd-bodies.json so the drafter (and any
  // future triage pass) can read it without re-fetching the page.
  try {
    const bodiesPath = `${REPO}/data/jd-bodies.json`;
    let store = {};
    if (existsSync(bodiesPath)) {
      try { store = JSON.parse(_readFileSync(bodiesPath, 'utf-8')); } catch { store = {}; }
    }
    store[finalUrl] = {
      body: payload.jd_body || '',
      posted_label: payload.posted_label || null,
      captured_at: new Date().toISOString(),
      source: 'dropin',
    };
    writeFileSync(bodiesPath, JSON.stringify(store, null, 2), 'utf-8');
  } catch (e) {
    // Non-fatal — drafter will just open the page itself if it needs the JD.
    job.log += `[warn] could not persist jd body: ${e.message}\n`;
  }

  // Stage 2: kick off draft-one with the extracted fields. Reuses the same
  // spawn pattern as /api/draft so the active-drafts map is shared.
  job.stage = 'drafting';
  const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    + '-' + title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  job.slug = slug;

  enqueueDraft(job, slug, finalUrl, company, title);
});

// Poll endpoint for the dropin job state (UI shows status / failure / done).
app.get('/api/dropin/:id', (req, res) => {
  const job = dropinJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'not found' });
  const { id, url, stage, status, error, title, company, slug, finalUrl, bodyLen, fetchSource, startedAt, finishedAt } = job;
  res.json({ id, url, stage, status, error, title, company, slug, finalUrl, bodyLen, fetchSource, startedAt, finishedAt });
});

app.get('/api/draft/active', (req, res) => {
  // Return all running draft jobs, keyed by slug, for UI to show spinners
  const active = {};
  for (const [slug, jobId] of activeDrafts.entries()) {
    const j = jobs.get(jobId);
    if (j && j.status === 'running') {
      active[slug] = { jobId, status: j.status, stage: j.stage, startedAt: j.startedAt };
    }
  }
  res.json({ active });
});

app.get('/api/draft-queue', (req, res) => {
  const running = [];
  for (const [slug, jobId] of activeDrafts.entries()) {
    const j = jobs.get(jobId);
    if (j && j.status === 'running') {
      // If draft-one logged "acquiring profile lock" but not "profile lock acquired"
      // yet, it's blocked waiting on a submitter (or another draft).
      const log = j.log || '';
      const waiting = /acquiring profile lock/.test(log) && !/profile lock acquired/.test(log);
      running.push({
        slug, jobId,
        company: j.role?.company,
        title: j.role?.title,
        startedAt: j.startedAt,
        waitingForLock: waiting,
      });
    }
  }
  const queued = draftQueue.map(d => ({
    slug: d.slug, company: d.job.role?.company || d.company, title: d.job.role?.title || d.title,
  }));
  // Also surface what currently holds the profile lock (if anything)
  let lockHolder = null;
  try {
    const lockPath = `${process.env.HOME}/.cache/applyclaw-pw-profile.lock`;
    if (existsSync(lockPath)) {
      lockHolder = JSON.parse(readFileSync(lockPath, 'utf-8'));
    }
  } catch {}
  res.json({ running, queued, busy: draftBusy, lockHolder });
});

// === Submit Queue API ===
// Lightweight import — queue.mjs is ESM
import { Q as SubmitQ } from '../scripts/queue.mjs';

app.post('/api/submit', (req, res) => {
  const { slug, date } = req.body || {};
  if (!slug || !date) return res.status(400).json({ error: 'need slug and date' });

  const draftPath = `${REPO}/data/queue/${date}/${slug}.json`;
  if (!existsSync(draftPath)) return res.status(404).json({ error: 'draft not found' });
  const draft = JSON.parse(readFileSync(draftPath, 'utf-8'));
  if (draft.hasRed) return res.status(400).json({ error: 'edit 🔴 answers first' });

  const item = SubmitQ.enqueue({
    slug, date,
    company: draft.company,
    title: draft.title,
    url: draft.url,
  });
  schedulePush(`enqueue ${draft.company}`);
  res.json({ ok: true, item });
});

// Legacy
app.post('/api/submit/:slug', (req, res) => { req.url = '/api/submit'; app._router.handle(req, res); });

// Queue status — for UI rendering
app.get('/api/submit-queue', (req, res) => {
  const q = SubmitQ.readQueue();
  // Filter out items hidden by a draft cancellation. Pass ?include=hidden to
  // see them (eg. for debugging).
  const showHidden = req.query.include === 'hidden';
  const items = showHidden ? q.items : q.items.filter(it => !it.hidden);
  res.json({ ...q, items });
});

// Resume a waiting-user item (UI calls this after user saves the answer)
app.post('/api/submit-queue/:id/resume', (req, res) => {
  const updated = SubmitQ.updateItem(req.params.id, { resumeRequested: true });
  if (!updated) return res.status(404).json({ error: 'queue item not found' });
  schedulePush(`resume ${updated.company}`);
  res.json({ ok: true, item: updated });
});

// Save the answer to an unknown question and resume submission.
// Body: { answer: "..." }
// Draft a tailored answer to a paused submission's unknown question. Reads
// the question + context from the queue item, plus cv.md + the JD (from
// jd-bodies.json) and any prior draft answers for tone/voice, then asks
// Claude to write a sample answer the user can edit before saving.
app.post('/api/submit-queue/:id/draft-answer', async (req, res) => {
  const queue = SubmitQ.readQueue();
  const item = queue.items.find(it => it.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'queue item not found' });
  if (!item.unknownQuestion) return res.status(400).json({ error: 'no unknown question pending' });

  // Gather context
  const cv = existsSync(`${REPO}/cv.md`) ? readFileSync(`${REPO}/cv.md`, 'utf-8') : '';
  const profile = existsSync(`${REPO}/modes/_profile.md`) ? readFileSync(`${REPO}/modes/_profile.md`, 'utf-8') : '';

  // JD body from cache (same source the rest of the pipeline uses)
  let jdBody = '';
  if (item.url) {
    try {
      const store = JSON.parse(readFileSync(`${REPO}/data/jd-bodies.json`, 'utf-8'));
      jdBody = store[item.url]?.body || '';
    } catch {}
  }

  // Prior answers from the same draft (so tone matches what the user already approved)
  let priorAnswers = [];
  const draftPath = `${REPO}/data/queue/${item.date}/${item.slug}.json`;
  if (existsSync(draftPath)) {
    try {
      const d = JSON.parse(readFileSync(draftPath, 'utf-8'));
      priorAnswers = (d.answers || []).filter(a => a.answer && a.answer.length > 30).slice(0, 5);
    } catch {}
  }

  const q = item.unknownQuestion;
  const prompt = `You are drafting a job-application answer FOR ${ME.name} (${ME.headline}). The submitter is filling out an application and got stuck on this question. Write a sample answer they can edit before submitting.

# Question

${q.question}

# Question context (from the form)

${(q.context || '').slice(0, 1500)}

# Company + role

Company: ${item.company || '(unknown)'}
Role:    ${item.title || '(unknown)'}

# Job description (verbatim from posting)

${jdBody ? jdBody.slice(0, 6000) : '(no JD body cached — work from company + role)'}

# the candidate's CV

${cv}

# the candidate's profile / self-assessment

${profile.slice(0, 4000)}

# Prior answers they've already approved on this same application

${priorAnswers.length
  ? priorAnswers.map(a => `Q: ${a.question}\nA: ${a.answer}\n`).join('\n')
  : '(none — this is the first free-text question)'}

# Your task

Write a single sample answer. Rules:

- First person, ${ME.first}'s voice. Match the tone of their prior answers if any.
- Specific to THIS company + this role + the JD. Reference one concrete thing from the JD or company that maps to one concrete thing in their CV / profile.
- No banned phrases: "passionate about", "would love the opportunity", "perfect fit", "thrilled", "honored", "synergy".
- No em dashes ("—") or en dashes ("–"). Use commas, periods, semicolons.
- Length: 80–200 words unless the question explicitly asks for more.
- If the question has a character limit visible in the context, stay well under it.
- Don't restate the question. Just answer.
- Plain text only — no markdown, no headers, no bullet points unless the question explicitly asks.

Output ONLY the answer text. No preamble, no commentary.`;

  const claudeBin = process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`;
  const { spawn } = await import('child_process');
  const child = spawn(claudeBin, [
    '-p', prompt,
    '--model', process.env.CLAUDE_MODEL || 'claude-sonnet-4-6',
    '--output-format', 'json',
    '--allowed-tools', 'Read',
    '--dangerously-skip-permissions',
  ], { cwd: REPO, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });

  let out = '', err = '';
  child.stdout.on('data', d => { out += d.toString(); });
  child.stderr.on('data', d => { err += d.toString(); });
  const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 90000);
  child.on('close', code => {
    clearTimeout(killTimer);
    if (code !== 0) return res.status(502).json({ error: `claude exited ${code}: ${err.slice(0, 300)}` });
    let answer = '';
    try {
      const wrapped = JSON.parse(out);
      answer = (wrapped.result || out).trim();
    } catch { answer = out.trim(); }
    // Strip accidental markdown code fences if Claude added them
    answer = answer.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();
    res.json({ ok: true, answer });
  });
});

app.post('/api/submit-queue/:id/answer-unknown', (req, res) => {
  const queue = SubmitQ.readQueue();
  const item = queue.items.find(it => it.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'queue item not found' });
  if (!item.unknownQuestion) return res.status(400).json({ error: 'no unknown question pending' });
  const answer = (req.body || {}).answer;
  if (typeof answer !== 'string' || !answer.trim()) {
    return res.status(400).json({ error: 'need non-empty answer string' });
  }

  // 1. Append the answer to the draft's answers array
  const draftPath = `${REPO}/data/queue/${item.date}/${item.slug}.json`;
  if (existsSync(draftPath)) {
    const draft = JSON.parse(readFileSync(draftPath, 'utf-8'));
    draft.answers = draft.answers || [];
    draft.answers.push({
      question: item.unknownQuestion.question,
      answer,
      confidence: 'yellow',
      userEdited: true,
      addedFromUnknown: true,
    });
    draft.lastEditedAt = new Date().toISOString();
    writeFileSync(draftPath, JSON.stringify(draft, null, 2), 'utf-8');
  }

  // 2. Save to learned-answers so future apps reuse it
  try {
    recordLearnedAnswer({
      question: item.unknownQuestion.question,
      answer,
      company: item.company,
      role: item.title,
      originalConfidence: 'red',
    });
  } catch {}

  // 3. Mark the queue item as resume-requested
  const updated = SubmitQ.updateItem(item.id, {
    resumeRequested: true,
    unknownQuestion: null,
    status: 'queued',
  });

  schedulePush(`answered unknown q for ${item.company}`);
  res.json({ ok: true, item: updated });
});

// Cancel a queue item
app.post('/api/submit-queue/:id/cancel', (req, res) => {
  const updated = SubmitQ.updateItem(req.params.id, {
    status: 'failed',
    finishedAt: new Date().toISOString(),
    lastError: 'user-cancelled',
  });
  if (!updated) return res.status(404).json({ error: 'queue item not found' });
  schedulePush(`cancel ${updated.company}`);
  res.json({ ok: true, item: updated });
});

app.post('/api/submit-queue/:id/mark-applied', (req, res) => {
  const updated = SubmitQ.updateItem(req.params.id, {
    status: 'done',
    finishedAt: new Date().toISOString(),
    lastError: null,
  });
  if (!updated) return res.status(404).json({ error: 'queue item not found' });
  try {
    const appsPath = `${REPO}/data/applications.md`;
    const apps = readFileSync(appsPath, 'utf-8');
    const nextNum = (apps.match(/^\| \d+ \|/gm) || []).length + 1;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
    const slug = updated.slug || 'unknown';
    const date = updated.date || today;
    const line = `| ${nextNum} | ${today} | ${updated.company || '?'} | ${updated.title || '?'} | — | Applied | ✅ | [auto](data/submissions/${slug}-${date}.log) | Manually marked applied |\n`;
    writeFileSync(appsPath, apps + line, 'utf-8');
  } catch (e) { console.error('failed to append to applications.md:', e.message); }
  // Update draft's lastSubmitAttempt so it gets hidden from the Drafts tab
  try {
    const draftPath = `${REPO}/data/queue/${updated.date}/${updated.slug}.json`;
    if (existsSync(draftPath)) {
      const draft = JSON.parse(readFileSync(draftPath, 'utf-8'));
      draft.lastSubmitAttempt = { outcome: 'submitted', at: new Date().toISOString(), confirmation: 'Manually marked applied' };
      writeFileSync(draftPath, JSON.stringify(draft, null, 2), 'utf-8');
    }
  } catch (e) { console.error('failed to update draft lastSubmitAttempt:', e.message); }
  schedulePush(`mark-applied ${updated.company}`);
  res.json({ ok: true, item: updated });
});

// Recent submission events (tail of submission-log.jsonl)
app.get('/api/submission-log', (req, res) => {
  const path = `${REPO}/data/submission-log.jsonl`;
  if (!existsSync(path)) return res.json({ events: [] });
  const lines = readFileSync(path, 'utf-8').trim().split('\n').slice(-100).reverse();
  const events = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  res.json({ events });
});

app.get('/api/job/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'not found' });
  res.json(job);
});

// === Run scan now (fires the morning chain) ===
let lastScanAt = 0;
let activeScanJobId = null;

app.post('/api/run-scan', (req, res) => {
  // Prevent overlapping runs
  if (activeScanJobId && jobs.get(activeScanJobId)?.status === 'running') {
    return res.json({ ok: true, jobId: activeScanJobId, alreadyRunning: true });
  }
  // Rate limit: 1 per 5 minutes
  const sinceLast = Date.now() - lastScanAt;
  const RATE_MS = 5 * 60 * 1000;
  if (sinceLast < RATE_MS) {
    return res.status(429).json({
      ok: false,
      retryInMs: RATE_MS - sinceLast,
      message: `Too soon. Wait ${Math.ceil((RATE_MS - sinceLast) / 1000)}s.`,
    });
  }
  lastScanAt = Date.now();

  const wrapper = `${process.env.HOME}/applyclaw/scripts/vm-cron-wrapper.sh`;
  const morningScript = `${process.env.HOME}/applyclaw/scripts/run-morning.sh`;

  const jobId = String(nextJobId++);
  const job = {
    id: jobId,
    role: { kind: 'run-scan' },
    status: 'running',
    startedAt: new Date().toISOString(),
    log: '',
    stage: 'starting',
  };
  jobs.set(jobId, job);
  activeScanJobId = jobId;

  // Spawn via the wrapper so git pull/push happens too
  const child = spawn('bash', [wrapper, 'bash', morningScript], {
    cwd: REPO,
    env: {
      ...process.env,
      CRON_JOB_NAME: 'run-scan-from-ui',
      CLAUDE_BIN: process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`,
    },
  });

  child.stdout.on('data', d => {
    const text = d.toString();
    job.log += text;
    if (text.includes('morning chain: scan')) job.stage = 'scanning';
    else if (text.includes('morning chain: digest')) job.stage = 'digesting';
    else if (text.includes('morning chain: triage')) job.stage = 'triaging';
    else if (text.includes('morning chain done')) job.stage = 'done';
  });
  child.stderr.on('data', d => job.log += d.toString());
  child.on('close', code => {
    job.status = code === 0 ? 'done' : 'failed';
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
    if (code === 0) job.stage = 'done';
    if (activeScanJobId === jobId) activeScanJobId = null;
  });

  res.json({ ok: true, jobId });
});

app.get('/api/run-scan/status', (req, res) => {
  if (!activeScanJobId) return res.json({ active: false });
  const job = jobs.get(activeScanJobId);
  if (!job) return res.json({ active: false });
  res.json({
    active: job.status === 'running',
    jobId: job.id,
    stage: job.stage,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    elapsedMs: Date.now() - new Date(job.startedAt).getTime(),
  });
});

// === Cron pause toggle ===
// Backed by a flag file at data/.cron-paused. vm-cron-wrapper.sh checks
// for this file and skips the job when present. The pause is INDEFINITE —
// it stays paused until the user explicitly resumes (UI Resume button or
// removing the file). No auto-expiry: stop means stop.
const CRON_PAUSE_FILE = `${REPO}/data/.cron-paused`;

app.get('/api/cron/status', (req, res) => {
  if (!existsSync(CRON_PAUSE_FILE)) return res.json({ paused: false });
  let stat;
  try { stat = statSync(CRON_PAUSE_FILE); }
  catch { return res.json({ paused: false }); }
  const ageMs = Date.now() - stat.mtimeMs;
  let reason = '';
  try { reason = readFileSync(CRON_PAUSE_FILE, 'utf-8').trim(); } catch {}
  res.json({
    paused: true,
    pausedAt: new Date(stat.mtimeMs).toISOString(),
    ageHours: Math.round(ageMs / (60 * 60 * 1000)),
    reason,
  });
});

app.post('/api/cron/toggle', (req, res) => {
  const { reason } = req.body || {};
  if (existsSync(CRON_PAUSE_FILE)) {
    try { unlinkSync(CRON_PAUSE_FILE); } catch {}
    schedulePush('cron resumed');
    return res.json({ ok: true, paused: false });
  }
  try {
    writeFileSync(CRON_PAUSE_FILE, `${new Date().toISOString()}\n${reason || 'paused via UI'}\n`, 'utf-8');
  } catch (e) {
    return res.status(500).json({ error: `failed to write pause file: ${e.message}` });
  }
  schedulePush('cron paused');
  res.json({ ok: true, paused: true });
});

// ── Donut pipeline ──────────────────────────────────────────────────
//
// Post-apply leverage: research a team, build a small custom artifact,
// draft + send outreach. Reads canonical mode from
// ~/.claude/skills/applyclaw/modes/donut.md and spawns scripts/donut.mjs
// per phase. State per donut lives in donuts/<slug>/notes.md plus
// emails/, build/, screenshots, and per-phase status JSON.

function donutSlug(company, role) {
  const co = (company || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const ro = (role || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return `${co}-${ro}`;
}

// Single source of truth for donut state. Active phase always wins over file
// inspection, because the worker writes a stub notes.md *before* it begins,
// and we don't want the UI to flip to "awaiting-pick" the instant research
// starts. The "research is done" signal is the presence of an ## Ideas
// section, not just any notes content.
function deriveDonutState({ notes, decision, hmEmail, halt, sentLog, activeRunning, activePhase, queued, notesHasIdeas }) {
  if (activeRunning) {
    if (activePhase === 'research') return 'researching';
    if (activePhase === 'ideate')   return 'ideating';
    if (activePhase === 'build')    return 'building';
    if (activePhase === 'refine')   return 'refining';
    if (activePhase === 'drafts')   return 'drafting';
  }
  // A `## Failure (phase)` marker in notes — and no active worker — means the
  // last spawn died. Surface it as `failed` so the UI shows the red pill +
  // retry banner instead of leaving it stuck on `researching` forever.
  if (/## Failure \(\w+\)/i.test(notes || '')) return 'failed';
  if (queued && !notes) return 'queued';
  if (queued && notesHasIdeas && !decision) return 'awaiting-pick'; // queued for build but waiting on user
  if (!notesHasIdeas) return 'researching'; // notes is just a stub or missing
  if (!decision) return 'awaiting-pick';
  if (decision && !/## Artifact/i.test(notes || '')) return 'building';
  if (/## Artifact/i.test(notes || '') && !hmEmail && !halt) return 'drafting';
  if (hmEmail || halt) return sentLog ? 'sent' : 'awaiting-send';
  return 'researching';
}

const activeDonuts = new Map();   // slug → jobId of currently-running phase (one per slug)
const donutQueue = [];            // [{ job, phase, slug, extraArgs }] — FIFO across slugs
let donutBusy = false;            // serial — one donut phase at a time across the whole VM

function enqueueDonutPhase({ phase, slug, extraArgs = [] }) {
  const jobId = String(nextJobId++);
  const job = {
    id: jobId,
    role: { kind: 'donut', phase, slug },
    status: 'queued',
    stage: phase,
    startedAt: new Date().toISOString(),
    log: '',
  };
  jobs.set(jobId, job);
  activeDonuts.set(slug, jobId);
  donutQueue.push({ job, phase, slug, extraArgs });
  drainDonutQueue();
  return { jobId };
}

function drainDonutQueue() {
  if (donutBusy || donutQueue.length === 0) return;
  donutBusy = true;
  const { job, phase, slug, extraArgs } = donutQueue.shift();

  job.status = 'running';
  job.startedAt = new Date().toISOString();

  // Detach the donut worker from this server's process group so a server
  // restart (systemctl restart applyclaw-ui) does NOT kill in-flight donut
  // research/build/draft phases. The worker logs to disk; we recover state
  // by reading those logs after a restart.
  const child = spawn(
    'node',
    [`${REPO}/scripts/donut.mjs`, '--phase', phase, '--slug', slug, ...extraArgs],
    {
      cwd: REPO,
      env: {
        ...process.env,
        CLAUDE_BIN: process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`,
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  // unref so server can exit cleanly without waiting on the worker. Combined
  // with detached:true, this makes the worker a session leader — survives
  // the server going away.
  child.unref();
  job.pid = child.pid;
  child.stdout.on('data', d => { job.log += d.toString(); });
  child.stderr.on('data', d => { job.log += d.toString(); });
  child.on('close', code => {
    job.exitCode = code;
    job.status = code === 0 ? 'done' : 'failed';
    job.finishedAt = new Date().toISOString();
    if (activeDonuts.get(slug) === job.id) activeDonuts.delete(slug);
    donutBusy = false;
    drainDonutQueue();
  });
}

// Back-compat alias for existing callers in this file.
function spawnDonutPhase(opts) { return enqueueDonutPhase(opts); }

// On server boot, reattach to any donut workers that survived a restart.
// We can't recover full job state (log buffer, pid → child handle), but we
// CAN mark slugs as actively running so the UI doesn't show them as orphaned.
// The worker will write its own .<phase>-status.json on exit; the next
// /api/donuts call will see status=done|failed and clear the active flag.
function recoverInFlightDonuts() {
  const root = `${REPO}/donuts`;
  if (!existsSync(root)) return;
  for (const slug of readdirSync(root)) {
    const dir = `${root}/${slug}`;
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch { continue; }
    for (const phase of ['research', 'ideate', 'build', 'refine', 'drafts']) {
      const logPath = `${dir}/${phase}.log`;
      const statusPath = `${dir}/.${phase}-status.json`;
      if (!existsSync(logPath)) continue;
      if (existsSync(statusPath)) continue; // already finished
      // Log exists but no status file → worker may still be running. Check
      // that the log was updated in the last 15 min as a heuristic.
      const ageMs = Date.now() - statSync(logPath).mtimeMs;
      if (ageMs > 15 * 60 * 1000) continue;

      // Synthesize a job entry so the UI shows it as active.
      const jobId = String(nextJobId++);
      const job = {
        id: jobId,
        role: { kind: 'donut', phase, slug },
        status: 'running',
        stage: phase,
        startedAt: new Date(statSync(logPath).birthtimeMs || Date.now()).toISOString(),
        log: '(detached worker — log on disk)',
        recovered: true,
      };
      jobs.set(jobId, job);
      activeDonuts.set(slug, jobId);
      // Also block the queue while we don't know whether this worker is alive
      donutBusy = true;
      console.log(`[donut] recovered in-flight worker for ${slug}/${phase} (log age ${Math.round(ageMs/1000)}s)`);

      // Poll the status file every 10s — when it appears the worker has finished.
      const poll = setInterval(() => {
        if (existsSync(statusPath)) {
          clearInterval(poll);
          let s = {};
          try { s = JSON.parse(readFileSync(statusPath, 'utf-8')); } catch {}
          job.status = s.status || 'done';
          job.exitCode = s.exitCode ?? null;
          job.finishedAt = s.finishedAt || new Date().toISOString();
          if (activeDonuts.get(slug) === jobId) activeDonuts.delete(slug);
          donutBusy = false;
          drainDonutQueue();
          console.log(`[donut] recovered worker ${slug}/${phase} finished: ${job.status}`);
        }
      }, 10000);
      break; // one phase per slug at a time
    }
  }
}
// Run recovery on boot
setTimeout(recoverInFlightDonuts, 1000);

// Expose donut queue snapshot for the UI Donut Queue panel.
app.get('/api/donut-queue', (req, res) => {
  const running = donutBusy && donutQueue.length === 0
    ? [] // running not in queue array — find via activeDonuts + jobs
    : [];
  // Walk activeDonuts to find the running one
  const runningJobs = [];
  for (const [slug, jobId] of activeDonuts.entries()) {
    const j = jobs.get(jobId);
    if (j && j.status === 'running') runningJobs.push({ slug, phase: j.role?.phase, jobId, startedAt: j.startedAt });
  }
  const queued = donutQueue.map(({ slug, phase, job }) => ({ slug, phase, jobId: job.id }));
  res.json({ running: runningJobs, queued });
});

// List all donuts (one per folder under donuts/), with inferred state and a brief
// summary pulled from notes.md so the UI Donuts panel can render rows.
app.get('/api/donuts', (req, res) => {
  const root = `${REPO}/donuts`;
  if (!existsSync(root)) return res.json({ items: [] });
  const slugs = readdirSync(root).filter(s => {
    try { return statSync(`${root}/${s}`).isDirectory(); } catch { return false; }
  });
  const items = [];
  for (const slug of slugs) {
    const dir = `${root}/${slug}`;
    const read = (p) => existsSync(p) ? readFileSync(p, 'utf-8') : null;
    const notes = read(`${dir}/notes.md`);
    const decision = read(`${dir}/decision.md`);
    const hmEmail = read(`${dir}/emails/hm.md`);
    const halt = read(`${dir}/emails/HALT.md`);
    const sentLog = read(`${dir}/sent.md`);

    const active = activeDonuts.get(slug);
    const activeJob = active ? jobs.get(active) : null;
    const activeRunning = activeJob && activeJob.status === 'running';
    const queued = donutQueue.some(q => q.slug === slug);
    const notesHasIdeas = /## Ideas\b/i.test(notes || '');

    let state = deriveDonutState({ notes, decision, hmEmail, halt, sentLog, activeRunning, activePhase: activeRunning ? activeJob.role?.phase : null, queued, notesHasIdeas });

    // Prefer the sidecar .meta.json (written by donut.mjs on every phase
    // invocation) over parsing the notes title. The sidecar is reliable even
    // when notes.md doesn't exist or is malformed.
    let company = '', role = '', title = slug;
    const metaP = `${dir}/.meta.json`;
    if (existsSync(metaP)) {
      try {
        const m = JSON.parse(readFileSync(metaP, 'utf-8'));
        company = m.company || '';
        role = m.role || '';
        if (company && role) title = `${company} — ${role}`;
      } catch {}
    }
    // Fallback: pull from notes title if no meta sidecar.
    if (!company || !role) {
      const titleMatch = (notes || '').match(/^# Donut:\s*(.+)$/m);
      if (titleMatch) {
        title = titleMatch[1].trim();
        const m = title.match(/^(.+?)\s+[—-]\s+(.+)$/);
        if (m) { company = m[1].trim(); role = m[2].trim(); }
      }
    }

    // Include the actual content (notes, decision, emails, sentLog) so the UI
    // can render the full card body from a single /api/donuts call. Without
    // this the card body would be empty until /api/donut/:slug is fetched
    // separately on click — and the picker / notes view show nothing.
    const recruiterEmail = read(`${dir}/emails/recruiter.md`);
    const hmMeta = read(`${dir}/emails/hm.meta.md`);
    const recruiterMeta = read(`${dir}/emails/recruiter.meta.md`);
    const hmLinkedIn = read(`${dir}/emails/hm-linkedin.md`);
    const recruiterLinkedIn = read(`${dir}/emails/recruiter-linkedin.md`);
    items.push({
      slug, state, title, company, role,
      hasNotes: !!notes,
      hasDecision: !!decision,
      hasArtifact: /## Artifact/.test(notes || ''),
      hasEmails: !!hmEmail,
      sent: !!sentLog,
      activePhase: activeRunning ? activeJob.role?.phase : null,
      queued,
      notes,
      decision,
      emails: {
        hm: hmEmail,
        recruiter: recruiterEmail,
        halt,
        hmMeta, recruiterMeta,
        hmLinkedIn, recruiterLinkedIn,
      },
      sentLog,
    });
  }
  // Sort: active first, then by state ordering (awaiting-pick before sent), then slug
  const stateOrder = { 'awaiting-pick': 0, 'awaiting-send': 1, researching: 2, building: 3, drafting: 4, failed: 5, sent: 6 };
  items.sort((a, b) => {
    if (!!b.activePhase - !!a.activePhase) return !!b.activePhase - !!a.activePhase;
    return (stateOrder[a.state] ?? 9) - (stateOrder[b.state] ?? 9);
  });
  res.json({ items });
});

// Start research phase for an applied row.
app.post('/api/donut/research', (req, res) => {
  const { company, role, url, report } = req.body || {};
  if (!company || !role) return res.status(400).json({ error: 'need company, role' });

  const slug = donutSlug(company, role);
  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.json({ ok: true, jobId: existing, slug, alreadyRunning: true });
  }

  const extra = [];
  extra.push('--company', company, '--role', role);
  if (url) extra.push('--url', url);
  if (report) extra.push('--report', report);

  const { jobId } = spawnDonutPhase({ phase: 'research', slug, extraArgs: extra });
  res.json({ ok: true, jobId, slug });
});

// Read state for a donut: notes.md content + which phases have completed.
app.get('/api/donut/:slug', (req, res) => {
  const slug = req.params.slug;
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found', slug });

  const read = (p) => existsSync(p) ? readFileSync(p, 'utf-8') : null;
  const notes = read(`${dir}/notes.md`);
  const decision = read(`${dir}/decision.md`);
  const hmEmail = read(`${dir}/emails/hm.md`);
  const recruiterEmail = read(`${dir}/emails/recruiter.md`);
  const halt = read(`${dir}/emails/HALT.md`);
  const hmMeta = read(`${dir}/emails/hm.meta.md`);
  const recruiterMeta = read(`${dir}/emails/recruiter.meta.md`);
  const hmLinkedIn = read(`${dir}/emails/hm-linkedin.md`);
  const recruiterLinkedIn = read(`${dir}/emails/recruiter-linkedin.md`);
  const sentLog = read(`${dir}/sent.md`);
  let meta = {};
  try { meta = JSON.parse(read(`${dir}/.meta.json`) || '{}'); } catch {}

  const phaseStatus = (p) => {
    const sp = `${dir}/.${p}-status.json`;
    if (!existsSync(sp)) return null;
    try { return JSON.parse(readFileSync(sp, 'utf-8')); } catch { return null; }
  };

  const active = activeDonuts.get(slug);
  const activeJob = active ? jobs.get(active) : null;
  const activeRunning = activeJob && activeJob.status === 'running';
  const queued = donutQueue.some(q => q.slug === slug);
  const notesHasIdeas = /## Ideas\b/i.test(notes || '');

  const state = deriveDonutState({ notes, decision, hmEmail, halt, sentLog, activeRunning, activePhase: activeRunning ? activeJob.role?.phase : null, queued, notesHasIdeas });

  res.json({
    slug,
    state,
    company: meta.company || '',
    role: meta.role || '',
    url: meta.url || '',
    notes,
    decision,
    emails: {
      hm: hmEmail, recruiter: recruiterEmail, halt,
      hmMeta, recruiterMeta, hmLinkedIn, recruiterLinkedIn,
    },
    sentLog,
    phases: {
      research: phaseStatus('research'),
      ideate: phaseStatus('ideate'),
      build: phaseStatus('build'),
      refine: phaseStatus('refine'),
      drafts: phaseStatus('drafts'),
    },
    activeJob: activeJob ? { id: activeJob.id, phase: activeJob.role?.phase, status: activeJob.status } : null,
  });
});

// Retry a failed phase. Strips the failure marker from notes.md, removes the
// .<phase>-status.json file, and re-enqueues the same phase. Idempotent — if
// the phase is already running, returns the existing job id.
app.post('/api/donut/:slug/retry/:phase', (req, res) => {
  const { slug, phase } = req.params;
  if (!['research', 'ideate', 'build', 'refine', 'drafts'].includes(phase)) return res.status(400).json({ error: 'bad phase' });
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });

  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.json({ ok: true, jobId: existing, slug, alreadyRunning: true });
  }

  // Strip the failure marker from notes so the state-derivation isn't confused.
  const notesPath = `${dir}/notes.md`;
  if (existsSync(notesPath)) {
    try {
      const cur = readFileSync(notesPath, 'utf-8');
      const cleaned = cur.replace(/\n*## Failure \(\w+\)[\s\S]*?(?=\n##\s|$)/g, '\n');
      if (cleaned !== cur) writeFileSync(notesPath, cleaned, 'utf-8');
    } catch {}
  }
  // Clear the previous status JSON for this phase
  const statusPath = `${dir}/.${phase}-status.json`;
  if (existsSync(statusPath)) {
    try { unlinkSync(statusPath); } catch {}
  }

  // Pull company/role/url from .meta.json so research can re-run with same args.
  let extraArgs = [];
  try {
    const meta = JSON.parse(readFileSync(`${dir}/.meta.json`, 'utf-8'));
    if (phase === 'research') {
      if (meta.company) extraArgs.push('--company', meta.company);
      if (meta.role)    extraArgs.push('--role', meta.role);
      if (meta.url)     extraArgs.push('--url', meta.url);
    }
  } catch {}

  const { jobId } = spawnDonutPhase({ phase, slug, extraArgs });
  res.json({ ok: true, jobId, slug, retried: phase });
});

// Delete an entire donut folder. Confirms with the user via the UI dialog.
app.delete('/api/donut/:slug', (req, res) => {
  const slug = req.params.slug;
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });
  // Don't delete if a worker is mid-run for this slug
  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.status(409).json({ error: 'phase is running — wait for it to finish or stall out' });
  }
  // Hard guard: only delete inside donuts/, never the parent
  if (!dir.startsWith(`${REPO}/donuts/`) || dir === `${REPO}/donuts/` || slug.includes('/') || slug.includes('..')) {
    return res.status(400).json({ error: 'unsafe path' });
  }
  try {
    execSync(`rm -rf ${JSON.stringify(dir)}`);
    res.json({ ok: true, deleted: slug });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Tail the most recent N lines of a phase log (research|build|drafts) so the
// UI can show Claude's live output without paying full-file transfer cost.
app.get('/api/donut/:slug/log/:phase', (req, res) => {
  const { slug, phase } = req.params;
  if (!['research', 'ideate', 'build', 'refine', 'drafts'].includes(phase)) return res.status(400).json({ error: 'bad phase' });
  const p = `${REPO}/donuts/${slug}/${phase}.log`;
  if (!existsSync(p)) return res.json({ slug, phase, lines: [], exists: false });
  try {
    const text = readFileSync(p, 'utf-8');
    const tail = parseInt(req.query.tail || '120', 10);
    const lines = text.split('\n').slice(-tail);
    res.json({ slug, phase, exists: true, lines, totalLines: text.split('\n').length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// User writes their idea pick. Numeric picks (1/2/3) get persisted; "regen"
// is a special signal: wipe the prior research output and re-run research,
// optionally with the user's notes as a constraint hint.
app.post('/api/donut/:slug/decide', (req, res) => {
  const slug = req.params.slug;
  const { pick, notes: userNotes } = req.body || {};
  if (!pick) return res.status(400).json({ error: 'need pick (1|2|3|regen)' });
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });

  if (pick === 'regen') {
    // Re-ideate ONLY. The notes.md research (Team / Contacts / What they ship)
    // is preserved — only the Ideas + Recommendation sections will be rewritten.
    // 30s phase, no web fetches, much cheaper than re-running full research.
    if (!existsSync(`${dir}/notes.md`)) {
      return res.status(400).json({ error: 'no notes.md to re-ideate from — run research first' });
    }
    // Wipe any stale decision so the state machine stops thinking the user has picked.
    try { unlinkSync(`${dir}/decision.md`); } catch {}
    // Wipe stale ideate-status if present so retry-detection works cleanly.
    try { unlinkSync(`${dir}/.ideate-status.json`); } catch {}
    if (userNotes && userNotes.trim()) {
      writeFileSync(`${dir}/.regen-hint.md`, `# Regen hint from user\n\n${userNotes.trim()}\n`, 'utf-8');
    }
    const { jobId } = spawnDonutPhase({ phase: 'ideate', slug });
    return res.json({ ok: true, slug, regen: true, jobId });
  }

  // Numeric pick — write decision.md so the build phase can read it
  if (!/^[1-9][0-9]*$/.test(String(pick))) {
    return res.status(400).json({ error: 'pick must be 1|2|3|… or regen' });
  }
  const body = `# Decision\n\nPick: ${pick}\n${userNotes ? `Notes: ${userNotes}\n` : ''}`;
  writeFileSync(`${dir}/decision.md`, body, 'utf-8');
  res.json({ ok: true, slug, pick });
});

// Kick off build phase (requires decision.md).
app.post('/api/donut/:slug/build', (req, res) => {
  const slug = req.params.slug;
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(`${dir}/decision.md`)) {
    return res.status(400).json({ error: 'no decision.md — pick an idea first' });
  }
  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.json({ ok: true, jobId: existing, slug, alreadyRunning: true });
  }
  const { jobId } = spawnDonutPhase({ phase: 'build', slug });
  res.json({ ok: true, jobId, slug });
});

// Refine an already-built and deployed donut. Reads existing build + notes,
// applies the user's hint as a targeted edit, redeploys + re-screenshots.
// Cheaper than retrying build from scratch — preserves the URL and the parts
// Refresh research: re-run the research phase against the latest cache. If
// the role's URL is Handshake (auth-walled), spawn scan-handshake.mjs
// --single-url first to pull a fresh JD with the logged-in profile, then
// kick off research. Idempotent: returns the running job id if already
// underway.
app.post('/api/donut/:slug/refresh-research', (req, res) => {
  const slug = req.params.slug;
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });

  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.json({ ok: true, jobId: existing, slug, alreadyRunning: true });
  }

  // Load the donut's meta to recover company/role/url
  let meta = {};
  try { meta = JSON.parse(readFileSync(`${dir}/.meta.json`, 'utf-8')); } catch {}
  if (!meta.company || !meta.role) {
    return res.status(400).json({ error: 'donut .meta.json missing company/role — cannot refresh' });
  }

  // Strip any prior failure markers + stale status so the state-machine restarts cleanly
  const notesPath = `${dir}/notes.md`;
  if (existsSync(notesPath)) {
    try {
      const cur = readFileSync(notesPath, 'utf-8');
      const cleaned = cur.replace(/\n*## Failure \(\w+\)[\s\S]*?(?=\n##\s|$)/g, '\n');
      if (cleaned !== cur) writeFileSync(notesPath, cleaned, 'utf-8');
    } catch {}
  }
  try { unlinkSync(`${dir}/.research-status.json`); } catch {}

  // For Handshake URLs, do an on-demand logged-in refetch BEFORE research
  // spawns, so the research worker reads a clean JD from jd-bodies.json. We
  // run it inline (not in the donut queue) because it's <30s and we want
  // the JD ready before research starts. Other URLs go straight to research.
  const isHandshake = meta.url && /joinhandshake\.com/i.test(meta.url);
  if (isHandshake) {
    // Spawn detached so a server restart doesn't kill it, but we wait for
    // exit because research depends on its output.
    try {
      execSync(`node ${REPO}/scripts/scan-handshake.mjs --single-url ${JSON.stringify(meta.url)}`, {
        cwd: REPO,
        env: { ...process.env, CLAUDE_BIN: process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude` },
        timeout: 120000,
        stdio: 'pipe',
      });
    } catch (e) {
      // Don't fail the whole refresh if the refetch fails — research can
      // still run with sparse context (company + role + sibling postings).
      console.warn(`[refresh-research] handshake refetch failed for ${slug}: ${e.message.slice(0, 200)}`);
    }
  }

  // Now spawn research with the same args as the first run.
  const extraArgs = ['--company', meta.company, '--role', meta.role];
  if (meta.url) extraArgs.push('--url', meta.url);
  const { jobId } = spawnDonutPhase({ phase: 'research', slug, extraArgs });
  res.json({ ok: true, jobId, slug, refetchedHandshake: !!isHandshake });
});

// ── Donut chat ───────────────────────────────────────────────────────
//
// Persistent Q&A thread per donut. The user can ask questions about the
// build (why a stack, what the function does, can you explain X) without
// triggering a worker phase. Claude runs synchronously in -p mode, reads
// notes.md + build/ source + thread history, and writes its answer to
// donuts/<slug>/chat.jsonl. Answers come back in ~10-30s.

function readChatThread(slug) {
  const p = `${REPO}/donuts/${slug}/chat.jsonl`;
  if (!existsSync(p)) return [];
  try {
    return readFileSync(p, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

function appendChatTurn(slug, turn) {
  const p = `${REPO}/donuts/${slug}/chat.jsonl`;
  appendFileSync(p, JSON.stringify(turn) + '\n', 'utf-8');
}

// Return the thread for the UI to render.
app.get('/api/donut/:slug/chat', (req, res) => {
  const slug = req.params.slug;
  if (!existsSync(`${REPO}/donuts/${slug}`)) return res.status(404).json({ error: 'not found' });
  res.json({ slug, turns: readChatThread(slug) });
});

// Wipe the thread. Useful when context gets long or off-track.
app.delete('/api/donut/:slug/chat', (req, res) => {
  const slug = req.params.slug;
  const p = `${REPO}/donuts/${slug}/chat.jsonl`;
  if (existsSync(p)) try { unlinkSync(p); } catch {}
  res.json({ ok: true, slug, cleared: true });
});

// Ask a question. Synchronous — waits for Claude to reply, then returns the
// new assistant turn. No worker queue, no Telegram, no file writes outside
// chat.jsonl. Build/ source + notes.md + the existing thread are all read-
// only context.
app.post('/api/donut/:slug/ask', async (req, res) => {
  const slug = req.params.slug;
  const { question } = req.body || {};
  if (!question || !String(question).trim()) return res.status(400).json({ error: 'need a question' });
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });

  // Record the user turn immediately so the UI can show it before Claude replies.
  const userTurn = { role: 'user', content: String(question).trim(), ts: new Date().toISOString() };
  appendChatTurn(slug, userTurn);

  // Gather context
  const notes = existsSync(`${dir}/notes.md`) ? readFileSync(`${dir}/notes.md`, 'utf-8') : '';
  const buildDir = `${dir}/build`;
  let buildManifest = '';
  if (existsSync(buildDir)) {
    // Just list the file tree + the top-level files inlined; full files would
    // blow the context. Claude can ask follow-up questions if it wants more.
    try {
      const listed = execSync(`cd ${JSON.stringify(buildDir)} && find . -type f -not -path "./node_modules/*" -not -path "./.git/*" -not -path "./dist/*" -not -path "./.next/*" | head -60`, { encoding: 'utf-8', stdio: 'pipe' });
      buildManifest = listed.trim();
    } catch {}
  }

  const thread = readChatThread(slug);

  // Build the prompt. System-y framing + thread history + the new question.
  const priorTurns = thread.slice(0, -1); // last entry IS the user question we just added
  const threadStr = priorTurns.length
    ? priorTurns.map(t => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`).join('\n\n')
    : '(no prior conversation)';

  const prompt = `You are answering questions about a deployed donut (a small custom artifact built for a job application). The user wants to understand what got built, why, and how it works.

Context — research notes for this donut:

${notes || '(no notes.md)'}

Build directory file manifest (donuts/${slug}/build/):

${buildManifest || '(no build dir or empty)'}

Prior conversation:

${threadStr}

New question from user:

${userTurn.content}

Answer the question directly and concisely. Reference specific files if relevant — you can read them via the Read tool if you need. Don't pad. If the question is about something not yet decided or built, say so honestly.`;

  // Spawn claude -p synchronously. Read-only tools — never modify build files
  // or notes from the ask path. Bash is excluded for safety.
  const claudeBin = process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`;
  const { spawn } = await import('child_process');
  // Do NOT use --bare here — it forces ANTHROPIC_API_KEY auth and bypasses
  // the OAuth/plan login. We're on the Anthropic plan, so --bare = "Not
  // logged in · Please run /login" and the ask fails immediately.
  const child = spawn(claudeBin, [
    '-p', prompt,
    '--model', process.env.CLAUDE_MODEL || 'claude-sonnet-4-6',
    '--output-format', 'json',
    '--allowed-tools', 'Read,Glob,Grep',
    '--add-dir', dir,
    '--dangerously-skip-permissions',
  ], { cwd: REPO, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });

  let out = '', err = '';
  child.stdout.on('data', d => { out += d.toString(); });
  child.stderr.on('data', d => { err += d.toString(); });

  // 5 min hard cap. Sonnet on a cold session sometimes takes 60-90s before
  // emitting its first token (longer when the context includes the donut's
  // notes.md + build manifest). The old 2-min limit clipped real answers
  // mid-stream and reported "exit null". 5 min covers the 99th percentile.
  const timeoutMs = 5 * 60 * 1000;
  let timedOut = false;
  const killTimer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch {}
  }, timeoutMs);

  child.on('close', (code, signal) => {
    clearTimeout(killTimer);
    let answer = '';
    if (code === 0) {
      try {
        const wrapped = JSON.parse(out);
        answer = wrapped.result || out;
      } catch { answer = out; }
    } else {
      // Build a human-readable failure that says WHAT happened (timeout vs
      // crash vs auth) instead of the opaque "exit null".
      let reason;
      if (timedOut) reason = `timed out after ${timeoutMs / 60000} min`;
      else if (signal === 'SIGKILL' || signal === 'SIGTERM') reason = `killed (${signal})`;
      else if (code === null) reason = 'process terminated abnormally (no exit code)';
      else reason = `exit ${code}`;
      // Pull a useful tail of stderr if Claude wrote something explanatory
      const errTail = (err || '').split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300);
      // Also include the tail of stdout — sometimes Claude emits a partial JSON wrapper
      // with an error before exit.
      const outTail = (out || '').slice(-200).replace(/\s+/g, ' ').trim();
      answer = `(ask failed: ${reason}${errTail ? `\nstderr: ${errTail}` : ''}${outTail && !errTail ? `\nstdout tail: ${outTail}` : ''})`;
    }
    const assistantTurn = { role: 'assistant', content: answer.trim(), ts: new Date().toISOString() };
    appendChatTurn(slug, assistantTurn);
    res.json({ ok: true, slug, userTurn, assistantTurn });
  });
});

// that work.
app.post('/api/donut/:slug/refine', (req, res) => {
  const slug = req.params.slug;
  const { hint } = req.body || {};
  if (!hint || !String(hint).trim()) {
    return res.status(400).json({ error: 'need a hint describing what to change' });
  }
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });
  if (!existsSync(`${dir}/build`)) {
    return res.status(400).json({ error: 'no build/ — refine requires a prior build' });
  }
  const notesPath = `${dir}/notes.md`;
  if (!existsSync(notesPath) || !/## Artifact/i.test(readFileSync(notesPath, 'utf-8'))) {
    return res.status(400).json({ error: 'no Artifact section in notes.md — build first' });
  }
  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.json({ ok: true, jobId: existing, slug, alreadyRunning: true });
  }
  // Write the hint where the worker reads it; clear stale refine status.
  writeFileSync(`${dir}/.refine-hint.md`, `# Refine hint from user\n\n${String(hint).trim()}\n`, 'utf-8');
  try { unlinkSync(`${dir}/.refine-status.json`); } catch {}
  const { jobId } = spawnDonutPhase({ phase: 'refine', slug });
  res.json({ ok: true, jobId, slug });
});

// Kick off drafts phase (requires Artifact section in notes.md).
app.post('/api/donut/:slug/drafts', (req, res) => {
  const slug = req.params.slug;
  const notesPath = `${REPO}/donuts/${slug}/notes.md`;
  if (!existsSync(notesPath) || !/## Artifact/.test(readFileSync(notesPath, 'utf-8'))) {
    return res.status(400).json({ error: 'no Artifact section — build first' });
  }
  const existing = activeDonuts.get(slug);
  if (existing && jobs.get(existing)?.status === 'running') {
    return res.json({ ok: true, jobId: existing, slug, alreadyRunning: true });
  }
  const { jobId } = spawnDonutPhase({ phase: 'drafts', slug });
  res.json({ ok: true, jobId, slug });
});

// Mark an email as sent without actually firing Mailgun — for when the user
// sent manually via Gmail / Instantly / wherever. Logs to sent.md so the
// followup mode picks up cadence the same as a real Mailgun send.
app.post('/api/donut/:slug/mark-sent', (req, res) => {
  const slug = req.params.slug;
  const { which, channel, recipient } = req.body || {};
  if (!['hm', 'recruiter'].includes(which)) {
    return res.status(400).json({ error: 'which must be hm|recruiter' });
  }
  const dir = `${REPO}/donuts/${slug}`;
  if (!existsSync(dir)) return res.status(404).json({ error: 'not found' });

  // Pull the recipient from the draft if not provided
  let to = recipient;
  if (!to) {
    const path = `${dir}/emails/${which}.md`;
    if (existsSync(path)) {
      const raw = readFileSync(path, 'utf-8');
      const m = raw.match(/^To:\s*(.+)$/m);
      if (m) to = m[1].trim();
    }
  }

  const stamp = new Date().toISOString();
  const ch = channel || 'manual';
  const logLine = `- ${stamp} — ${which} → ${to || '(unknown)'} via ${ch} (manual mark)\n`;
  appendFileSync(`${dir}/sent.md`, logLine, 'utf-8');
  res.json({ ok: true, slug, which, channel: ch, recipient: to });
});

// Save user edits to a draft email before sending. Body fields all optional;
// only provided fields are written. Useful for last-mile tweaks.
app.post('/api/donut/:slug/draft', (req, res) => {
  const slug = req.params.slug;
  const { which, subject, to, body } = req.body || {};
  if (!['hm', 'recruiter'].includes(which)) return res.status(400).json({ error: 'which must be hm|recruiter' });
  const path = `${REPO}/donuts/${slug}/emails/${which}.md`;
  if (!existsSync(path)) return res.status(404).json({ error: 'no draft' });
  // Parse current
  const cur = readFileSync(path, 'utf-8');
  const sepIdx = cur.indexOf('\n\n');
  const headerBlock = sepIdx >= 0 ? cur.slice(0, sepIdx) : cur;
  const curBody = sepIdx >= 0 ? cur.slice(sepIdx + 2) : '';
  const headers = {};
  for (const line of headerBlock.split('\n')) {
    const m = line.match(/^([A-Za-z-]+):\s*(.*)$/);
    if (m) headers[m[1]] = m[2];
  }
  if (subject !== undefined) headers['Subject'] = subject;
  if (to !== undefined) headers['To'] = to;
  if (!headers['From']) headers['From'] = OUTREACH_FROM;
  if (!headers['Reply-To']) headers['Reply-To'] = OUTREACH_REPLY_TO;
  const newBody = body !== undefined ? String(body).trim() : curBody.trim();
  const newHeaders = ['Subject', 'To', 'From', 'Reply-To'].map(k => `${k}: ${headers[k] || ''}`).join('\n');
  writeFileSync(path, `${newHeaders}\n\n${newBody}\n`, 'utf-8');
  res.json({ ok: true, slug, which });
});

// Send a drafted email via Mailgun API. Logs the send to sent.md so the
// followup mode can pick up cadence.
app.post('/api/donut/:slug/send', async (req, res) => {
  const slug = req.params.slug;
  const { which, testTo } = req.body || {};
  if (!['hm', 'recruiter'].includes(which)) {
    return res.status(400).json({ error: 'which must be hm|recruiter' });
  }
  const emailPath = `${REPO}/donuts/${slug}/emails/${which}.md`;
  if (!existsSync(emailPath)) return res.status(404).json({ error: 'no draft' });

  const apiKey = process.env.MAILGUN_API_KEY;
  const domain = process.env.MAILGUN_DOMAIN;
  if (!apiKey || !domain) {
    return res.status(500).json({ error: 'MAILGUN_API_KEY/MAILGUN_DOMAIN not set in env' });
  }

  // Parse the email file. Format: lines of "Header: value" until blank, then body.
  const raw = readFileSync(emailPath, 'utf-8');
  const sepIdx = raw.indexOf('\n\n');
  if (sepIdx < 0) return res.status(400).json({ error: 'malformed draft (no header/body separator)' });
  const headerBlock = raw.slice(0, sepIdx);
  const body = raw.slice(sepIdx + 2).trim();
  const headers = {};
  for (const line of headerBlock.split('\n')) {
    const m = line.match(/^([A-Za-z-]+):\s*(.*)$/);
    if (m) headers[m[1].toLowerCase()] = m[2].trim();
  }
  // testTo overrides the recipient for previewing in your own inbox; doesn't log a send.
  const to = (testTo === 'self' ? OUTREACH_REPLY_TO : testTo) || headers['to'];
  const from = headers['from'] || OUTREACH_FROM || `hello@${domain}`;
  const replyTo = headers['reply-to'] || OUTREACH_REPLY_TO;
  const subjectBase = headers['subject'];
  const subject = testTo ? `[TEST] ${subjectBase || '(no subject)'}` : subjectBase;
  if (!to || !subjectBase) return res.status(400).json({ error: 'draft missing To or Subject' });

  const form = new URLSearchParams({ from, to, subject, text: body, 'h:Reply-To': replyTo });
  const region = (process.env.MAILGUN_REGION || 'us').toLowerCase();
  const apiBase = region === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net';
  const mgRes = await fetch(`${apiBase}/v3/${domain}/messages`, {
    method: 'POST',
    headers: { 'Authorization': 'Basic ' + Buffer.from(`api:${apiKey}`).toString('base64') },
    body: form,
  });
  const mgJson = await mgRes.json().catch(() => ({}));
  if (!mgRes.ok) return res.status(502).json({ error: 'mailgun failed', mailgun: mgJson });

  // Only log REAL sends (skipped for tests) so followup cadence is accurate.
  if (!testTo) {
    const stamp = new Date().toISOString();
    const logLine = `- ${stamp} — ${which} → ${to} via mailgun (id: ${mgJson.id})\n`;
    appendFileSync(`${REPO}/donuts/${slug}/sent.md`, logLine, 'utf-8');
  }

  res.json({ ok: true, mailgun: mgJson, to, from, subject });
});

// ── Saved / bookmarked items ─────────────────────────────────────────
//
// Lightweight cross-view bookmarking. A user clicks the star on any row in
// Triage / Drafts / Submitted / Donuts and we record { source, key, label,
// meta, savedAt } in data/saved.json. The Saved tab lists them.
//
// `key` is whatever uniquely identifies the row inside its source:
//   - triage  → URL or "company::role"
//   - queue   → slug + date
//   - apps    → "company::role"
//   - donut   → slug
//
// We dedupe by (source, key) — re-saving the same thing is a no-op (returns
// the existing entry instead of duplicating).

const SAVED_PATH = `${REPO}/data/saved.json`;

function readSaved() {
  if (!existsSync(SAVED_PATH)) return { items: [] };
  try { return JSON.parse(readFileSync(SAVED_PATH, 'utf-8')); }
  catch { return { items: [] }; }
}

function writeSaved(data) {
  // Make sure data/ exists; harmless if it already does.
  try { execSync(`mkdir -p ${JSON.stringify(`${REPO}/data`)}`); } catch {}
  writeFileSync(SAVED_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

app.get('/api/saved', (req, res) => {
  res.json(readSaved());
});

app.post('/api/saved', (req, res) => {
  const { source, key, label, meta } = req.body || {};
  if (!source || !key) return res.status(400).json({ error: 'need source + key' });
  if (!['triage', 'queue', 'apps', 'donut'].includes(source)) {
    return res.status(400).json({ error: 'bad source' });
  }
  const data = readSaved();
  const existing = data.items.find(it => it.source === source && it.key === key);
  if (existing) return res.json({ ok: true, item: existing, alreadySaved: true });
  const item = {
    source, key,
    label: label || key,
    meta: meta || {},
    savedAt: new Date().toISOString(),
  };
  data.items.push(item);
  writeSaved(data);
  res.json({ ok: true, item });
});

app.delete('/api/saved', (req, res) => {
  // Body-style DELETE so we don't have to URL-encode keys with colons / slashes
  const { source, key } = req.body || {};
  if (!source || !key) return res.status(400).json({ error: 'need source + key' });
  const data = readSaved();
  const before = data.items.length;
  data.items = data.items.filter(it => !(it.source === source && it.key === key));
  if (data.items.length === before) return res.status(404).json({ error: 'not found' });
  writeSaved(data);
  res.json({ ok: true, removed: before - data.items.length });
});

app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

app.use(express.static(`${__dirname}/public`));

// Local-only by default. Set UI_HOST=0.0.0.0 to accept other machines directly
// (then also set UI_PASSWORD); with `tailscale serve` you can leave this alone.
const HOST = process.env.UI_HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`applyclaw UI on http://${HOST}:${PORT}  (public: ${UI_PUBLIC_URL})`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !process.env.UI_PASSWORD) {
    console.warn('WARNING: UI is reachable from other machines with no UI_PASSWORD set.');
  }
});
