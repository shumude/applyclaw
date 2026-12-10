#!/usr/bin/env node
/**
 * triage.mjs — Replaces the dumb keyword scoring in app-drafter.mjs.
 *
 * One claude -p call. Reads:
 *   - data/digests/{today}.md  (last 24h fresh listings)
 *   - cv.md
 *   - modes/_profile.md
 *   - data/applications.md  (already-applied dedup)
 *
 * For each fresh listing, asks Claude:
 *   - Score 1-5
 *   - One-line reason
 *   - Comp estimate if findable from JD/title
 *   - Recommended action: draft / skip / verify-first
 *
 * Writes:
 *   - data/triage/{today}.md   (human-readable, for direct viewing)
 *   - data/triage/{today}.json (UI-consumable)
 *
 * Telegrams summary.
 *
 * Cost: ~$0.30 with Sonnet, ~$0.10 with Haiku.
 *
 * Hard caps to keep cost bounded:
 *   - Max 50 listings sent to Claude per run (top 50 by tier-score pre-filter)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

// Use the host's local TZ so triage files are dated by when the user
// would call it 'today' — not by UTC, which rolls over at 8pm EDT and
// causes triage written before midnight UTC to be unreachable to the
// next morning. Same convention as ui/server.mjs.
const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000).toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
// No hard cap by default — let pre-filters be the only gate. Was 50; that
// was bounding cost back when triage felt risky. Now a busy day costs
// ~$1.20/run worst case, which is fine. Set TRIAGE_MAX_INPUT=N to cap.
const MAX_INPUT = parseInt(process.env.TRIAGE_MAX_INPUT || '500', 10);

// JD bodies captured by scripts/scan.mjs (keyed by url).
const JD_BODIES_PATH = `${REPO}/data/jd-bodies.json`;
let jdBodies = {};
if (existsSync(JD_BODIES_PATH)) {
  try { jdBodies = JSON.parse(readFileSync(JD_BODIES_PATH, 'utf-8')); } catch { jdBodies = {}; }
}

// Hardcoded senior-trigger detector. Runs against JD body text.
// We only match explicit senior titles in the description (e.g., "Senior
// Engineer", "Staff Architect").
const SENIOR_BODY = /\b(?:senior|staff|principal|lead|director)\s+(?:engineer|scientist|analyst|architect|manager|developer)\b/i;

function senioritySignal(body) {
  if (!body) return null;
  const m = body.match(SENIOR_BODY);
  return m ? m[0] : null;
}

// === Hard-disqualifier pre-filter (skips LLM for obvious nos) ===
//
// Catches the cases the LLM was wasting time on:
//   - "Minimum 3+ years" / "at least 5 years" / "3-5 years experience"
//   - "Must have X years of professional experience" where X >= 3
//   - Non-US sentinel phrases the location-list missed
//   - Foreign-language fluency requirements
//
// "Years of experience" detection is conservative: only fires when the
// number lives next to an experience/work word, so phrases like "10 years
// of company growth" / "5 years until IPO" don't false-positive. If the
// match is ambiguous we let Sonnet decide instead.
const YEARS_RE = /\b(\d+)\+?\s*(?:to\s*\d+\s*)?(?:-\s*\d+\s*)?(?:years?|yrs?)\b[^.]*?\b(?:experience|exp\.?|professional|industry|work(?:ing)?|relevant|of\s+(?:experience|relevant|hands-on))/i;
const YEARS_RE_FRONT = /\b(?:minimum|min\.?|at\s+least|required?|requires?|require|with|need(?:ed)?|hav(?:e|ing))\s*[:\-]?\s*(\d+)\+?\s*(?:years?|yrs?)\b/i;
const LANG_FLUENCY = /\b(?:native|fluent|fluency|professional)\s+(?:in\s+)?(?:japanese|mandarin|chinese|cantonese|korean|german|french|spanish|portuguese|hebrew|hindi|arabic)\b/i;
const NONUS_BODY = /\b(?:must\s+be\s+(?:authorized|eligible)\s+to\s+work\s+in\s+(?:the\s+)?(?:uk|united\s+kingdom|canada|germany|france|japan|singapore|australia|india|israel|brazil|spain|netherlands|sweden|denmark|ireland|poland|emea|apac|eu))\b/i;
const VISA_NO_SPONSOR_INVERTED = /\b(?:visa\s+sponsorship\s+(?:is\s+)?not\s+available|not\s+(?:offer|offering|provide|providing)\s+(?:visa\s+)?sponsorship|no\s+visa\s+sponsorship)\b/i; // not a disqualifier here but tracked for completeness

// Returns { kind, signal } if the JD body has a hard disqualifier, else null.
// Kind explains which filter fired so the log + skipped-list groups them.
function hardDisqualifier(body) {
  if (!body) return null;
  // Senior-title body match (existing logic, kept here for grouping)
  const senior = senioritySignal(body);
  if (senior) return { kind: 'senior-title', signal: senior };

  // Years-of-experience floor — requires explicit "X+ years (of) (experience|work|professional)"
  for (const re of [YEARS_RE, YEARS_RE_FRONT]) {
    const m = body.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      // Tuned for a new-grad search. 2+ years is the floor; 3+ is unambiguous.
      // We only auto-skip at 3+ to avoid clobbering "2+ years" roles where the JD
      // says "internships count" elsewhere — Sonnet handles the ambiguous bucket.
      if (n >= 3) return { kind: 'years-floor', signal: `${n}+ years required (matched: "${m[0].slice(0, 60)}")` };
    }
  }

  // Non-US authorization clause
  const nonus = body.match(NONUS_BODY);
  if (nonus) return { kind: 'non-us-auth', signal: nonus[0].slice(0, 80) };

  // Foreign-language fluency
  const lang = body.match(LANG_FLUENCY);
  if (lang) return { kind: 'foreign-lang', signal: lang[0] };

  return null;
}

// Truncate a body to N chars at a word boundary for the Claude prompt.
function snip(s, n) {
  if (!s) return '';
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const last = cut.lastIndexOf(' ');
  return (last > n * 0.8 ? cut.slice(0, last) : cut) + '…';
}

// Like snip but keeps both ends. Long JDs put marketing fluff up top and
// disqualifiers (years required, location, language fluency, citizenship)
// at the bottom in the Basic Qualifications / Requirements section. A
// straight head-only snip misses those. headTailSnip keeps ~60% from the
// head and ~40% from the tail with a separator. Returns full body if it
// already fits.
function headTailSnip(s, n) {
  if (!s) return '';
  if (s.length <= n) return s;
  const headChars = Math.floor(n * 0.6);
  const tailChars = n - headChars - 32; // reserve for separator
  const head = s.slice(0, headChars);
  const tail = s.slice(s.length - tailChars);
  // Trim ragged word boundaries
  const headEnd = head.lastIndexOf(' ');
  const tailStart = tail.indexOf(' ');
  const cleanHead = headEnd > headChars * 0.8 ? head.slice(0, headEnd) : head;
  const cleanTail = tailStart >= 0 && tailStart < tailChars * 0.2 ? tail.slice(tailStart + 1) : tail;
  return `${cleanHead}\n   …[${s.length - cleanHead.length - cleanTail.length} chars elided]…\n   ${cleanTail}`;
}

// Single-path fallback: if a role's JD body wasn't captured at scan time,
// fetch via Bright Data Web Unlocker. Same path for Greenhouse / Ashby /
// Lever / Workday / iCIMS / SuccessFactors / custom careers pages — Web
// Unlocker handles JS rendering + bot detection uniformly.
//
// Replaces the previous two-path setup (webFetchBody using Claude WebFetch
// for non-Workday, workdayFetchBody using Playwright for Workday) which had
// a sequential bottleneck (Chrome profile lock) and a per-run cap on
// Workday fetches. Web Unlocker fetches in parallel.
import { fetchPage } from './fetch-page.mjs';
import { ME, EXCLUDED_COMPANIES, UI_PUBLIC_URL } from './lib/identity.mjs';

// === Excluded companies (config/profile.yml → preferences.excluded_companies) ===
const EXCLUDED = EXCLUDED_COMPANIES;
const isExcluded = co => EXCLUDED.some(k => co.toLowerCase().includes(k));

// === Pre-filter: scan-history fresh, US, not-excluded, not-applied ===
const HISTORY = `${REPO}/data/scan-history.tsv`;
const APPS = `${REPO}/data/applications.md`;

const appliedKeys = new Set();
if (existsSync(APPS)) {
  for (const line of readFileSync(APPS, 'utf-8').split('\n')) {
    const m = line.match(/\|\s*\d+\s*\|[^|]+\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    if (m) appliedKeys.add(`${m[1].toLowerCase()}::${m[2].toLowerCase()}`);
  }
}

const SENIOR = /\b(senior|sr\.?|staff|principal|lead|director|head of|vp |chief|engineering manager)\b/i;
const NONUS = /(paris|london|berlin|munich|amsterdam|stockholm|madrid|barcelona|dublin|tokyo|seoul|singapore|sydney|toronto|montreal|bangalore|hyderabad|mumbai|shanghai|beijing|emea|apac|brasil|brazil|china\b|france|germany|spain|netherlands|sweden|denmark|poland|ireland|united kingdom|england|scotland|japan|korea|australia|israel|uae|saudi)/i;

// Freshness cutoff: drop roles older than STALE_THRESHOLD_DAYS. Default
// raised from 2 → 7 because the strict 2-day cutoff was dropping ~450
// roles per run that scripts/scan.mjs couldn't tag with a precise posted_at.
// Sonnet itself downgrades stale roles in scoring, so we're not leaking
// stale junk into drafts — we're just letting Sonnet see more candidates.
const STALE_THRESHOLD_DAYS = parseInt(process.env.STALE_THRESHOLD_DAYS || '7', 10);
const STALE_MS = STALE_THRESHOLD_DAYS * 24 * 60 * 60 * 1000;
// Unknown-age roles (mostly Workday list-API results without a precise
// date, plus some scan-history rows from before posted_at capture) now
// pass through to Sonnet by default. Set STALE_ALLOW_UNKNOWN_AGE=0 to
// restore the strict drop.
const ALLOW_UNKNOWN_AGE = process.env.STALE_ALLOW_UNKNOWN_AGE !== '0';

const candidates = [];
if (existsSync(HISTORY)) {
  for (const line of readFileSync(HISTORY, 'utf-8').split('\n').slice(1)) {
    const cols = line.split('\t');
    const [url, date, portal, title, company, status, posted_at] = cols;
    if (!url || status !== 'added') continue;
    if (date < cutoff) continue;
    if (isExcluded(company)) continue;
    if (SENIOR.test(title)) continue;
    const cachedLoc = jdBodies[url]?.location || '';
    if (NONUS.test((company + ' ' + title + ' ' + url + ' ' + cachedLoc).toLowerCase())) continue;
    if (appliedKeys.has(`${company.toLowerCase()}::${title.toLowerCase()}`)) continue;

    // Compute age in days from posted_at if we have it
    let ageDays = null;
    if (posted_at && posted_at.trim()) {
      const t = new Date(posted_at).getTime();
      if (!isNaN(t)) {
        ageDays = Math.floor((Date.now() - t) / (24 * 60 * 60 * 1000));
        // Filter out very stale roles
        if (Date.now() - t > STALE_MS) continue;
      }
    }
    // Workday: no posted_at, but list API returns a postedOn label like "Posted Today".
    // We saved the label in jd-bodies.json. Map "Today"/"Yesterday" to 0/1 days; anything
    // else (e.g., "Posted 3 Days Ago", "30+ Days Ago") is treated as stale under 48h policy.
    if (ageDays == null) {
      const label = jdBodies[url]?.posted_label || '';
      if (/posted\s+today/i.test(label)) ageDays = 0;
      else if (/posted\s+yesterday/i.test(label)) ageDays = 1;
      else if (/posted\s+(\d+)\+?\s*days?\s+ago/i.test(label)) {
        const n = parseInt(label.match(/posted\s+(\d+)/i)[1], 10);
        ageDays = n;
        if (n * 24 * 60 * 60 * 1000 > STALE_MS) continue;
      }
    }
    // Fallback: if posted_at is genuinely unknown but we have a first_seen
    // date (date column from scan-history.tsv), use days-since-first-seen
    // as a best-guess age. The role was at least visible to us starting
    // first_seen, so treating it as posted-then is conservative — we'll
    // drop it after STALE_THRESHOLD_DAYS regardless.
    //
    // ageFromFirstSeen lets us mark this in the candidate so triage's
    // Sonnet prompt and the UI can show "discovered Nd ago" instead of a
    // claimed precise post date.
    let ageFromFirstSeen = false;
    if (ageDays == null && date && date.trim()) {
      const firstSeenMs = new Date(date + 'T00:00:00Z').getTime();
      if (!isNaN(firstSeenMs)) {
        const elapsed = Date.now() - firstSeenMs;
        if (elapsed > STALE_MS) continue;  // discovered > N days ago, drop
        ageDays = Math.floor(elapsed / (24 * 60 * 60 * 1000));
        ageFromFirstSeen = true;
      }
    }
    // Truly nothing usable? Drop unless explicitly allowed.
    if (ageDays == null && !ALLOW_UNKNOWN_AGE) continue;

    // Location, if scan stored one in jd-bodies.json. Used by the prompt
    // to catch non-US roles whose location isn't in the JD body itself
    // (a US company's Singapore office was the canonical miss).
    const cachedLocation = jdBodies[url]?.location || null;
    candidates.push({ url, date, title, company, posted_at: posted_at || null, ageDays, ageFromFirstSeen, portal: portal || '', location: cachedLocation });
  }
}

if (candidates.length === 0) {
  console.log('No candidates to triage.');
  const empty = { date: today, count: 0, items: [] };
  const dir = `${REPO}/data/triage`;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${today}.json`, JSON.stringify(empty, null, 2), 'utf-8');
  writeFileSync(`${dir}/${today}.md`, `# Triage — ${today}\n\nNo candidates today.\n`, 'utf-8');
  try {
    execSync(`node ${__dirname}/notify.mjs "🌅 <b>Triage ${today}</b>\\n\\nNo new US entry-level roles in last 48h."`, { stdio: 'inherit' });
  } catch {}
  process.exit(0);
}

// === Cap input to MAX_INPUT (oldest first dropped) ===
candidates.sort((a, b) => b.date.localeCompare(a.date));
const sliced = candidates.slice(0, MAX_INPUT);

// === Enrich with JD body + filter out senior roles ===
// 1. Pull body from scan-captured store (fast path, free).
// 2. For misses, fan out parallel fetches via Web Unlocker (handles
//    Greenhouse / Ashby / Lever / Workday / iCIMS / custom — uniformly).
// Concurrency-limited to UNLOCKER_CONCURRENCY (default 10) to be polite to
// Bright Data and to bound peak memory. No hard cap on total fetches now —
// at PAYG ~$0.003/successful fetch, even 1000 misses costs ~$3.
const UNLOCKER_CONCURRENCY = parseInt(process.env.UNLOCKER_CONCURRENCY || '10', 10);
const skippedSenior = [];
let fetchedUnlocker = 0;

// Login-wall sentinel — same logic as discover-bd.mjs/donut.mjs. A cached
// "body" that's actually a Handshake login page is treated as a cache miss
// so Bright Data refetches it (the next scan-handshake.mjs run will replace
// it with a real logged-in body).
const looksLikeLoginWall = (body) => {
  if (!body) return false;
  if (/\bSign In \| Handshake\b/i.test(body)) return true;
  if (body.length < 250 && /\b(?:Log in to (?:Handshake|continue|view)|No account\? Sign up here)\b/i.test(body)) return true;
  return false;
};
const hasUsableBody = (c) => !!(jdBodies[c.url]?.body) && !looksLikeLoginWall(jdBodies[c.url].body);

const missing = sliced.filter(c => !hasUsableBody(c));
const cached = sliced.filter(c => hasUsableBody(c));

// Hydrate cached candidates in-place
for (const c of cached) c.jd_body = jdBodies[c.url].body;

if (missing.length > 0) {
  console.log(`Fetching ${missing.length} missing JD bodies via Web Unlocker (concurrency=${UNLOCKER_CONCURRENCY})...`);
  let i = 0;
  async function worker() {
    while (i < missing.length) {
      const idx = i++;
      const c = missing[idx];
      try {
        const r = await fetchPage(c.url);
        if (r.ok && r.jd_body) {
          c.jd_body = r.jd_body;
          jdBodies[c.url] = {
            body: r.jd_body,
            posted_label: r.posted_label || jdBodies[c.url]?.posted_label || null,
            captured_at: new Date().toISOString(),
            source: 'unlocker',
          };
          fetchedUnlocker++;
        } else {
          c.jd_body = '';
        }
      } catch {
        c.jd_body = '';
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(UNLOCKER_CONCURRENCY, missing.length) }, worker));
}

// Run all hard-disqualifier pre-filters against the JD body. Anything that
// matches gets auto-classified as skip without spending an LLM call.
const triageInput = [];
const preFiltered = { 'senior-title': [], 'years-floor': [], 'non-us-auth': [], 'foreign-lang': [] };
for (const c of sliced) {
  const body = c.jd_body || '';
  const hit = hardDisqualifier(body);
  if (hit) {
    if (hit.kind === 'senior-title') skippedSenior.push({ ...c, signal: hit.signal });
    (preFiltered[hit.kind] ||= []).push({ ...c, signal: hit.signal, kind: hit.kind });
    continue;
  }
  triageInput.push(c);
}

// Persist newly-fetched bodies so we don't refetch on the next run.
try {
  if (fetchedUnlocker > 0) {
    writeFileSync(JD_BODIES_PATH, JSON.stringify(jdBodies, null, 2), 'utf-8');
  }
} catch {}

const totalPreFiltered = Object.values(preFiltered).reduce((a, b) => a + b.length, 0);
if (totalPreFiltered) {
  console.log(`Pre-filtered ${totalPreFiltered} role(s) from LLM batch (no Claude call):`);
  for (const kind of Object.keys(preFiltered)) {
    const arr = preFiltered[kind];
    if (!arr.length) continue;
    console.log(`  [${kind}] ${arr.length}:`);
    for (const s of arr) console.log(`    - [${s.company}] ${s.title} — ${s.signal}`);
  }
}

if (triageInput.length === 0) {
  console.log('No candidates left after JD-body senior filter.');
  const empty = { date: today, count: 0, items: [], filtered_senior: skippedSenior.length };
  const dir = `${REPO}/data/triage`;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${today}.json`, JSON.stringify(empty, null, 2), 'utf-8');
  writeFileSync(`${dir}/${today}.md`, `# Triage — ${today}\n\nNo candidates today (after senior filter dropped ${skippedSenior.length}).\n`, 'utf-8');
  try {
    execSync(`node ${__dirname}/notify.mjs "🌅 <b>Triage ${today}</b>\\n\\nNo new entry-level US roles in last 48h${skippedSenior.length ? ` (${skippedSenior.length} senior pre-filtered)` : ''}."`, { stdio: 'inherit' });
  } catch {}
  process.exit(0);
}

// Skip URLs we already triaged within the last TRIAGE_REDO_DAYS. Saves the
// biggest chunk of morning Claude usage on days when scan-history surfaces
// the same long-tail of stale roles (Workday list APIs are particularly
// aggressive about resurfacing).
const TRIAGE_REDO_DAYS = parseInt(process.env.TRIAGE_REDO_DAYS || '5', 10);
const previouslyTriagedByUrl = new Map(); // url → prior item (latest wins)
try {
  const triageDir = `${REPO}/data/triage`;
  if (existsSync(triageDir)) {
    const cutoffMs = Date.now() - TRIAGE_REDO_DAYS * 24 * 60 * 60 * 1000;
    const files = readdirSync(triageDir)
      .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f !== `${today}.json`)
      .sort()
      .reverse()
      .slice(0, TRIAGE_REDO_DAYS + 1);
    for (const f of files) {
      const dateStr = f.replace('.json', '');
      const dMs = new Date(dateStr + 'T00:00:00Z').getTime();
      if (isNaN(dMs) || dMs < cutoffMs) continue;
      try {
        const data = JSON.parse(readFileSync(`${triageDir}/${f}`, 'utf-8'));
        const list = Array.isArray(data) ? data : (data.items || []);
        for (const t of list) {
          if (t.url && !previouslyTriagedByUrl.has(t.url)) previouslyTriagedByUrl.set(t.url, { ...t, triageDate: dateStr });
        }
      } catch {}
    }
  }
} catch {}

const carryForward = [];
const fresh = [];
for (const c of triageInput) {
  const prior = previouslyTriagedByUrl.get(c.url);
  if (prior) {
    // Re-emit the prior triage result rather than spending a Claude call on it.
    carryForward.push({ ...prior, ageDays: c.ageDays ?? prior.ageDays, ageFromFirstSeen: c.ageFromFirstSeen ?? prior.ageFromFirstSeen });
  } else {
    fresh.push(c);
  }
}

if (carryForward.length) {
  console.log(`Carry-forward: ${carryForward.length} role(s) already triaged in last ${TRIAGE_REDO_DAYS}d (no LLM call).`);
}

// If everything was carry-forward, skip the LLM entirely and ship the merged set.
if (fresh.length === 0) {
  console.log('No fresh URLs to triage — all roles already evaluated this week.');
  const allItems = [...carryForward];
  // Also include any pre-filtered skip items so the UI shows them.
  for (const kind of Object.keys(preFiltered)) {
    for (const c of preFiltered[kind]) {
      allItems.push({
        url: c.url, company: c.company, title: c.title,
        score: 1, reason: `pre-filtered (${kind}): ${c.signal}`,
        action: 'skip', comp_estimate: null, archetype: null, summary: '',
        ageDays: c.ageDays, ageFromFirstSeen: c.ageFromFirstSeen,
        portal: c.portal || '', posted_at: c.posted_at || null,
        preFiltered: true,
      });
    }
  }
  allItems.sort((a, b) => (b.score || 0) - (a.score || 0));
  const dir = `${REPO}/data/triage`;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${today}.json`, JSON.stringify({
    date: today, count: allItems.length, items: allItems,
    filtered_senior: skippedSenior.length,
    pre_filtered: totalPreFiltered,
    pre_filtered_breakdown: Object.fromEntries(Object.entries(preFiltered).map(([k, v]) => [k, v.length])),
    carry_forward: carryForward.length,
    fresh_llm_triaged: 0,
  }, null, 2), 'utf-8');
  writeFileSync(`${dir}/${today}.md`, `# Triage — ${today}\n\nNo fresh roles today (all ${carryForward.length} candidates carried forward from prior days, ${totalPreFiltered} pre-filtered).\n`, 'utf-8');
  try {
    execSync(`node ${__dirname}/notify.mjs "🌅 <b>Triage ${today}</b>\\n\\nNo fresh roles, ${carryForward.length} carried forward, ${totalPreFiltered} pre-filtered. No Claude usage."`, { stdio: 'inherit' });
  } catch {}
  process.exit(0);
}

// Replace triageInput with just the fresh ones; carry-forward gets merged
// back in at the end.
triageInput.length = 0;
triageInput.push(...fresh);

// === Load candidate profile context (cv.md + relevant _profile.md sections) ===
//
// Without this, the triage model only sees the prompt's hardcoded headline
// line and has to guess at stack fit. Inlining cv.md
// and the load-bearing _profile.md sections lets the model judge each role
// as the real candidate would.
// Costs ~7KB extra per batch but Anthropic's
// prompt cache amortizes after the first call.
function loadProfileContext() {
  let cv = '';
  try { cv = readFileSync(`${REPO}/cv.md`, 'utf-8'); } catch {}
  let profile = '';
  try { profile = readFileSync(`${REPO}/modes/_profile.md`, 'utf-8'); } catch {}

  // Pull the three load-bearing sections from _profile.md by header.
  // The other sections (writing rules, hard filters, target roles list,
  // adaptive framing) are already covered by triage's own scoring rubric
  // or the pre-filter, so don't double-count them.
  function section(md, title) {
    const re = new RegExp(`^##\\s+${title.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\n([\\s\\S]*?)(?=^##\\s+|$)`, 'm');
    const m = md.match(re);
    return m ? m[1].trim() : '';
  }
  const stackReality = section(profile, 'Stack reality \\(IMPORTANT — be honest about this\\)') ||
                       section(profile, 'Stack reality');
  const lookingFor = section(profile, 'Canonical "What I\'m looking for / Avoiding"');
  const advantage = section(profile, 'Your Cross-cutting Advantage');

  return { cv, stackReality, lookingFor, advantage };
}
const PROFILE_CTX = loadProfileContext();

// === Batched claude -p calls ===
//
// Split into two parts:
//   buildSystemPrompt() — static across all batches today (CV, profile, rules,
//                          output schema, hard-disqualifier guidance). Passed
//                          via --system-prompt-file so Anthropic prompt-caching
//                          hits across all 25 batches in this run.
//   buildUserPrompt(batch) — just the listings for this batch. Small, dynamic.
//
// Combined with --bare, this strips the per-machine context (cwd, env, memory
// paths, git status) that would otherwise bust the cache across runs.

function buildSystemPrompt() {
  return `You are triaging job listings FOR ${ME.name} (${ME.headline}). Read their CV and self-assessment below, then judge each role from their perspective.

## CV (verbatim — these are the projects and experience they can actually defend in an interview)

\`\`\`
${PROFILE_CTX.cv || '(cv.md not available — fall back to generic new-grad framing)'}
\`\`\`

## Stack reality (their own honest assessment of what they're actually good at)

${PROFILE_CTX.stackReality || '(stack reality not available)'}

## What they're looking for / what they want to avoid

${PROFILE_CTX.lookingFor || ''}

## Their cross-cutting advantage

${PROFILE_CTX.advantage || ''}

# YOUR JOB

For each listing the user sends, score 1-5 based on whether THIS candidate has a realistic shot at the role's actual day-to-day work — not just whether they meet the years floor.

Important framing:

- Named entry programs ("New Grad", "Early Career", "University Hire", "Apprentice", "STEP", "Accelerator" for grads) are designed for ramp-up. Score on archetype + comp + maturity. Don't downgrade for stack mismatch.
- Generic "SWE I/II/Engineer" titles WITHOUT named-program framing ARE subject to stack-fit.
- Roles that explicitly accept AI-assisted dev bump up. Roles expecting from-scratch fluency in stacks their Stack reality calls out as bad-fit bump down.
- Operational maturity (code review, on-call, ramp programs, Series B+ or profitable or public) gets a small positive bump. Crunch signals ("founding engineer", "wear many hats") are neutral.

Score guide:
  5 = strong fit on stack AND archetype AND day-to-day, apply first
  4 = solid fit, apply
  3 = stretch, title fine but day-to-day skews from their strengths
  2 = weak fit, probably skip
  1 = bad fit (years/location/title disqualifier OR pure-SWE in non-Python stack with no AI-tooling allowance)

Action: "draft" if score >= 4, "verify" if score = 3, "skip" if score <= 2.

HARD DISQUALIFIERS — score 1, action "skip", quote the exact phrase in "reason":

- YEARS: They have internships only. Skip if floor >= 2 years professional experience. Even with "or equivalent experience" language. 0-1 years / "new grad" / "early career" / "entry level" / "1+ years OK" → fine.
- TITLE: "Senior", "Staff", "Principal", "Lead", "Architect", "Director" → skip.
- LOCATION: US-based, cannot relocate internationally. A US company's Tokyo/London/Bangalore office is still non-US. Foreign-language fluency (Japanese, German, Mandarin, etc.) is a strong non-US signal.
- SENIOR-ONLY STACK: "10+ years building X", "deep expertise in <obscure framework>" → skip.

(Note: the upstream pipeline pre-filtered the most obvious cases via regex, so listings reaching you should be ambiguous enough to need judgment — but apply these rules if you find a clear violation.)

OUTPUT: ENTIRE reply must be a single JSON object — nothing else. No preamble, no "Here is the JSON:", no markdown fences. Begin with "{" and end with "}".

Schema:
{
  "items": [
    {
      "url": "<url>",
      "company": "<company>",
      "title": "<title>",
      "score": 4.5,
      "reason": "one short line — what's the hook or what's the concern",
      "action": "draft|verify|skip",
      "comp_estimate": "rough $/range if inferable, else null",
      "archetype": "which archetype from _profile.md fits best",
      "summary": "one tight sentence (under 200 chars) describing what the role actually does"
    }
  ]
}

In the "reason" field, do NOT use em dashes ("—") or en dashes ("–"). Use commas, periods, semicolons, or hyphens.

All listings the user sends are recent enough that freshness should not bias the score.`;
}

function buildUserPrompt(batch) {
  return `Triage these ${batch.length} listings:

${batch.map((c, i) => {
  const ageStr = c.ageDays != null
    ? (c.ageFromFirstSeen ? `discovered ${c.ageDays}d ago (post date unknown)` : `${c.ageDays}d old`)
    : 'age unknown';
  // 8000 matches the on-disk JD_BODY_CHARS cap, so almost every JD is sent
  // in full (no elision). Head/tail split only kicks in for the rare JD
  // that exceeds 8000.
  const body = c.jd_body ? headTailSnip(c.jd_body, 8000) : '(JD body not captured)';
  const locLine = c.location ? `\n   location: ${c.location}` : '';
  return `${i + 1}. [${c.company}] ${c.title}\n   ${c.url}\n   posted: ${c.posted_at || '(unknown)'} (${ageStr})${locLine}\n   JD: ${body}`;
}).join('\n\n')}`;
}

// Extract the first balanced JSON object from possibly-prosey text. Sonnet
// sometimes prefaces its reply with "I've read..." despite the prompt
// asking for JSON only. We scan for the first '{' and find its matching
// '}' by counting brace depth (string-aware).
function extractJsonObject(text) {
  if (!text) return null;
  // Strip code fences first
  text = text.replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '');
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// Resolve claude binary absolutely — non-interactive shells don't have
// ~/.npm-global/bin in PATH (same fix as fetch-page.mjs).
function resolveClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const home = process.env.HOME || '';
  const candidates = [
    `${home}/.npm-global/bin/claude`,
    `${home}/.nvm/versions/node/lts/bin/claude`,
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ];
  for (const c of candidates) {
    try { if (existsSync(c)) return c; } catch {}
  }
  return 'claude';
}
const claudeBin = resolveClaudeBin();
// Default model: Sonnet 4.6. Override via TRIAGE_MODEL or legacy CLAUDE_MODEL.
// Bump to claude-opus-4-7 if a triage round drifts on instruction following
// (the recent location/years tightening + 8000-char JD body fed both models
// well in testing; Sonnet is the cheaper baseline now).
const claudeModel = process.env.TRIAGE_MODEL || process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';

// Batch size: 20 candidates per claude -p call. Was 50; dropped because
// Opus's 50-item batches drifted on JSON adherence past ~item 35 and we
// lost a third of today's run to mid-array parse error. 20 keeps the
// per-batch output well under the drift threshold.
const BATCH_SIZE = parseInt(process.env.TRIAGE_BATCH_SIZE || '20', 10);
// Concurrency: how many claude -p calls run in parallel. 3 is conservative
// — stays well under Anthropic rate limits and bounded VM RAM impact.
const TRIAGE_CONCURRENCY = parseInt(process.env.TRIAGE_CONCURRENCY || '3', 10);

// Split into batches of BATCH_SIZE.
const batches = [];
for (let i = 0; i < triageInput.length; i += BATCH_SIZE) {
  batches.push(triageInput.slice(i, i + BATCH_SIZE));
}

console.log(`Triaging ${triageInput.length} fresh candidate(s) in ${batches.length} batch(es) of up to ${BATCH_SIZE} (model=${claudeModel}, concurrency=${TRIAGE_CONCURRENCY}). [pre-filter: ${totalPreFiltered} skipped, ${carryForward.length} carried forward from prior triage, ${fetchedUnlocker} Web-Unlocker fetches]`);

const debugDir = `${REPO}/data/triage`;
if (!existsSync(debugDir)) mkdirSync(debugDir, { recursive: true });

// Write the static system prompt once. All batches share this file via
// --system-prompt-file, so Anthropic prompt-caching can hit across batches.
const systemPromptPath = `${debugDir}/${today}.system-prompt.txt`;
try { writeFileSync(systemPromptPath, buildSystemPrompt(), 'utf-8'); } catch {}

// Run a single batch through claude -p. Returns { items: [...], raw } or
// throws. spawn (not spawnSync) so multiple batches can run concurrently.
async function runBatch(batch, batchIdx) {
  const { spawn } = await import('child_process');
  const userPrompt = buildUserPrompt(batch);
  return new Promise((resolveP, rejectP) => {
    const child = spawn(claudeBin, [
      '-p',
      // NOTE: do NOT use --bare here. --bare forces ANTHROPIC_API_KEY auth
      // and bypasses OAuth/keychain. You're on the Anthropic plan, so
      // --bare = "Not logged in · Please run /login" and all batches fail.
      // The system-prompt-file alone still gets us most of the cache win
      // since the file is byte-identical across batches.
      '--system-prompt-file', systemPromptPath,
      // --exclude-dynamic-system-prompt-sections moves cwd/env/git/memory
      // paths out of the default system prompt so cache hits more reliably.
      // Has no effect once --system-prompt-file is set (it overrides the
      // default system prompt entirely), but harmless if set; left in for
      // documentation.
      '--exclude-dynamic-system-prompt-sections',
      '--model', claudeModel,
      '--output-format', 'json',
    ], {
      cwd: REPO,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    child.stdin.write(userPrompt);
    child.stdin.end();
    let out = '', err = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', e => rejectP(new Error(`spawn failed (batch ${batchIdx}): ${e.message}`)));
    child.on('close', code => {
      // Persist raw output per batch for debugging.
      try { writeFileSync(`${debugDir}/${today}.batch${batchIdx}.raw.json`, out, 'utf-8'); } catch {}
      if (code !== 0) return rejectP(new Error(`claude exited ${code} (batch ${batchIdx}): ${err.slice(0, 300)}`));
      let wrapped;
      try { wrapped = JSON.parse(out); }
      catch (e) { return rejectP(new Error(`outer JSON parse failed (batch ${batchIdx}): ${e.message}`)); }
      const text = wrapped.result || out;
      let parsed = null;
      try {
        const stripped = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '').trim();
        parsed = JSON.parse(stripped);
      } catch {
        const obj = extractJsonObject(text);
        if (!obj) return rejectP(new Error(`no JSON object in batch ${batchIdx} reply (see ${debugDir}/${today}.batch${batchIdx}.raw.json)`));
        try { parsed = JSON.parse(obj); }
        catch (e) { return rejectP(new Error(`extracted-JSON parse failed (batch ${batchIdx}): ${e.message}`)); }
      }
      // Permissive shape coercion
      if (Array.isArray(parsed)) {
        parsed = { items: parsed };
      } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed.items)) {
        const arrayKey = Object.keys(parsed).find(k => Array.isArray(parsed[k]) && parsed[k].length > 0 && typeof parsed[k][0] === 'object');
        if (arrayKey) parsed = { items: parsed[arrayKey] };
        else return rejectP(new Error(`batch ${batchIdx} has no items array. Keys: ${Object.keys(parsed).join(', ')}`));
      }
      if (!parsed || !Array.isArray(parsed.items)) {
        return rejectP(new Error(`batch ${batchIdx} has no items array after coercion`));
      }
      resolveP(parsed.items);
    });
  });
}

// Run batches with bounded concurrency. We don't fail-fast — if one batch
// fails we still want the others to land. Failures are logged + counted.
let parsed = { items: [] };
const batchResults = new Array(batches.length);
const batchErrors = [];
let nextIdx = 0;
async function batchWorker() {
  while (nextIdx < batches.length) {
    const i = nextIdx++;
    const t0 = Date.now();
    try {
      const items = await runBatch(batches[i], i);
      const dt = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`  batch ${i + 1}/${batches.length} ✓ ${items.length} items (${dt}s)`);
      batchResults[i] = items;
    } catch (e) {
      const dt = ((Date.now() - t0) / 1000).toFixed(1);
      console.error(`  batch ${i + 1}/${batches.length} ✗ ${e.message.slice(0, 200)} (${dt}s)`);
      batchResults[i] = [];
      batchErrors.push(e.message);
    }
  }
}

try {
  await Promise.all(Array.from({ length: Math.min(TRIAGE_CONCURRENCY, batches.length) }, batchWorker));
  parsed.items = batchResults.flat();
  if (parsed.items.length === 0 && batchErrors.length > 0) {
    throw new Error(`all ${batches.length} batches failed: ${batchErrors[0]}`);
  }
  if (batchErrors.length > 0) {
    console.warn(`⚠ ${batchErrors.length}/${batches.length} batches failed but ${parsed.items.length} items captured from successful batches; continuing.`);
  }
} catch (e) {
  console.error(`triage failed: ${e.message.slice(0, 500)}`);
  try {
    execSync(`node ${__dirname}/notify.mjs "❌ <b>Triage failed</b>\\n\\n${e.message.slice(0, 200).replace(/"/g, "'")}"`, { stdio: 'inherit' });
  } catch {}
  process.exit(1);
}

// === Sort by score ===
// Enrich Claude's items with our scan-history posted_at + ageDays + portal +
// ageFromFirstSeen flag so the UI can show "discovered Nd ago" vs "Nd old"
// distinctly. ageFromFirstSeen=true means we couldn't get a real post date
// and used scan-history's first_seen as a fallback.
const metaByUrl = new Map(triageInput.map(c => [c.url, {
  posted_at: c.posted_at,
  ageDays: c.ageDays,
  ageFromFirstSeen: !!c.ageFromFirstSeen,
  portal: c.portal,
}]));
for (const it of parsed.items) {
  const a = metaByUrl.get(it.url);
  if (a) {
    if (!it.posted_at) it.posted_at = a.posted_at;
    if (it.ageDays == null) it.ageDays = a.ageDays;
    if (it.ageFromFirstSeen == null) it.ageFromFirstSeen = a.ageFromFirstSeen;
    if (!it.portal) it.portal = a.portal;
  }
}
parsed.items.sort((a, b) => b.score - a.score);

// === Write JSON twin (UI-consumable) ===
// Merge with any existing triage from earlier today (e.g. morning cron +
// manual "scan now" in the UI). Dedup by URL, keeping the newer result.
const dir = `${REPO}/data/triage`;
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
const jsonPath = `${dir}/${today}.json`;
if (existsSync(jsonPath)) {
  try {
    const prev = JSON.parse(readFileSync(jsonPath, 'utf-8'));
    const newUrls = new Set(parsed.items.map(it => it.url));
    const kept = (prev.items || []).filter(it => !newUrls.has(it.url));
    parsed.items = [...parsed.items, ...kept];
    parsed.items.sort((a, b) => b.score - a.score);
  } catch {}
}
// Synthesize triage items for the pre-filtered candidates so the UI / digest
// see them as canonical skips (instead of silently dropping). action="skip",
// score=1, reason cites which filter fired. These never went through the LLM.
const preFilteredItems = [];
for (const kind of Object.keys(preFiltered)) {
  for (const c of preFiltered[kind]) {
    preFilteredItems.push({
      url: c.url,
      company: c.company,
      title: c.title,
      score: 1,
      reason: `pre-filtered (${kind}): ${c.signal}`,
      action: 'skip',
      comp_estimate: null,
      archetype: null,
      summary: '',
      ageDays: c.ageDays,
      ageFromFirstSeen: c.ageFromFirstSeen,
      portal: c.portal || '',
      posted_at: c.posted_at || null,
      preFiltered: true,
    });
  }
}
// Merge: fresh LLM triage + pre-filtered skips + carry-forward from prior days.
// Carry-forward items are already in the right shape; just include them.
const allItems = [...parsed.items, ...preFilteredItems, ...carryForward];
// Dedupe by url just in case (carry-forward should not overlap with fresh, but be safe).
const seenUrls = new Set();
const deduped = [];
for (const it of allItems) {
  if (!it.url) { deduped.push(it); continue; }
  if (seenUrls.has(it.url)) continue;
  seenUrls.add(it.url);
  deduped.push(it);
}
deduped.sort((a, b) => (b.score || 0) - (a.score || 0));
writeFileSync(jsonPath, JSON.stringify({
  date: today,
  count: deduped.length,
  items: deduped,
  filtered_senior: skippedSenior.length,
  pre_filtered: totalPreFiltered,
  pre_filtered_breakdown: Object.fromEntries(Object.entries(preFiltered).map(([k, v]) => [k, v.length])),
  carry_forward: carryForward.length,
  fresh_llm_triaged: parsed.items.length,
}, null, 2), 'utf-8');

// === Write markdown (for git/phone GitHub viewing) ===
const lines = [];
lines.push(`# Triage — ${today}`);
lines.push('');
const counts = { draft: 0, verify: 0, skip: 0 };
for (const it of deduped) counts[it.action] = (counts[it.action] || 0) + 1;
const efficiencyBits = [
  parsed.items.length ? `${parsed.items.length} LLM` : null,
  carryForward.length ? `${carryForward.length} carry-fwd` : null,
  totalPreFiltered ? `${totalPreFiltered} pre-filtered` : null,
].filter(Boolean).join(' · ');
lines.push(`**${deduped.length} triaged** (${efficiencyBits}): ${counts.draft || 0} draft · ${counts.verify || 0} verify · ${counts.skip || 0} skip`);
lines.push('');
lines.push(`Open the UI to act: ${UI_PUBLIC_URL}`);
lines.push('');
lines.push('---');
lines.push('');
for (const it of deduped) {
  const icon = it.action === 'draft' ? '✅' : it.action === 'verify' ? '👀' : '⏭️';
  lines.push(`## ${icon} ${it.score.toFixed(1)} — ${it.company} — ${it.title}`);
  lines.push('');
  lines.push(`- **Why:** ${it.reason}`);
  if (it.comp_estimate) lines.push(`- **Comp est:** ${it.comp_estimate}`);
  if (it.archetype) lines.push(`- **Archetype:** ${it.archetype}`);
  if (it.ageDays != null) {
    const tag = it.ageDays <= 7 ? '🔥 fresh' : it.ageDays <= 30 ? 'recent' : '⚠️ stale';
    const label = it.ageFromFirstSeen
      ? `discovered ${it.ageDays}d ago, post date unknown`
      : `${it.ageDays}d ago`;
    lines.push(`- **Posted:** ${label} (${tag})`);
  }
  lines.push(`- **Action:** ${it.action}`);
  lines.push(`- **URL:** ${it.url}`);
  lines.push('');
}
writeFileSync(`${dir}/${today}.md`, lines.join('\n'), 'utf-8');

// === Telegram summary ===
const top5 = parsed.items.filter(i => i.action === 'draft').slice(0, 5);
const tgLines = [`🌅 <b>Triage ${today}</b>`, ''];
tgLines.push(`${parsed.items.length} triaged: ${counts.draft || 0} draft · ${counts.verify || 0} verify · ${counts.skip || 0} skip${skippedSenior.length ? ` · ${skippedSenior.length} pre-filtered senior` : ''}`);
if (top5.length) {
  tgLines.push('');
  tgLines.push('<b>Top draft picks:</b>');
  for (const it of top5) {
    tgLines.push(`• ${it.score.toFixed(1)} <b>${it.company}</b> — ${it.title}`);
  }
}
tgLines.push('');
tgLines.push(`Review: <code>data/triage/${today}.md</code>`);
const tgMsg = tgLines.join('\n');

try {
  execSync(`node ${__dirname}/notify.mjs ${JSON.stringify(tgMsg)}`, { stdio: 'inherit' });
} catch {}

console.log(`✓ Triage written: ${jsonPath} (${parsed.items.length} items)`);
