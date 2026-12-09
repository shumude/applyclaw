#!/usr/bin/env node
/**
 * fetch-page.mjs — Universal job-page fetcher.
 *
 * Replaces fetch-via-unlocker.mjs. Same external interface (export
 * fetchPage(url) returns {ok, title, company, location, posted_at,
 * posted_label, jd_body, final_url, source, error?}) but a different
 * routing strategy:
 *
 *   1. Try local headless Playwright FIRST (free, fast, parallel-safe).
 *   2. On failure (Cloudflare, 403/429/503, timeout, empty body) escalate
 *      to Bright Data Web Unlocker (~$0.003/successful fetch).
 *   3. Once we have HTML, route extraction by host class:
 *        - known ATS host  → JSON-LD if present, else DOM extract
 *        - unknown host    → JSON-LD if present, else Haiku reads HTML
 *      No more brittle keyword-density heuristic.
 *
 * Concurrency: ephemeral Playwright contexts per call (no userDataDir,
 * no shared lock). Caller controls fan-out via Promise.all.
 *
 * Env (.env-loaded):
 *   BRIGHTDATA_API_KEY        — Web Unlocker fallback
 *   BRIGHTDATA_UNLOCKER_ZONE  — Web Unlocker fallback
 *   FETCH_PAGE_TIMEOUT_MS     — local Playwright timeout (default 25000)
 *   FETCH_PAGE_HAIKU_DISABLE  — if "1", skip Haiku for unknown hosts
 *
 * CLI usage:
 *   node scripts/fetch-page.mjs <url>
 */

import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { chromium } from 'playwright';
import { chromium as stealthChromium } from 'patchright';
import { acquireProfileLock, activeHolder } from './profile-lock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const TIMEOUT_MS = parseInt(process.env.FETCH_PAGE_TIMEOUT_MS || '25000', 10);
const JD_BODY_CHARS = 8000;

// Logged-in Chrome profile the drafter/submitter use — holds the Handshake
// session cookies. It's single-instance, so we coordinate access through the
// same profile-lock the drafter/submitter use (acquireProfileLock). If a
// draft/submit is mid-flight, the stealth fetch waits briefly, then gives up
// and falls through to vanilla/unlocker rather than blocking triage.
const STEALTH_PROFILE_DIR = `${process.env.HOME}/.cache/applyclaw-pw-profile`;

// Hosts that auth-wall their JDs and therefore need the logged-in stealth
// profile. Vanilla Playwright gets a Cloudflare/login page on these.
const STEALTH_HOSTS = /joinhandshake\.com/i;
const needsStealth = (url) => STEALTH_HOSTS.test(url || '');

// ── Load .env ───────────────────────────────────────────────────────
const envPath = `${REPO}/.env`;
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  }
}

const BD_KEY = process.env.BRIGHTDATA_API_KEY;
const BD_ZONE = process.env.BRIGHTDATA_UNLOCKER_ZONE;
const HAIKU_DISABLED = process.env.FETCH_PAGE_HAIKU_DISABLE === '1';

// ── Host class detection ───────────────────────────────────────────
//
// Known ATS hosts have predictable DOM structure. Extraction is reliable
// without an LLM. Unknown hosts (custom careers pages, weird ATSes) get
// routed through Haiku directly when JSON-LD is absent — safer and only
// ~$0.005/page.
const KNOWN_ATS_PATTERNS = [
  /(^|\.)greenhouse\.io$/i,
  /^job-boards(\.eu)?\.greenhouse\.io$/i,
  /(^|\.)ashbyhq\.com$/i,
  /(^|\.)lever\.co$/i,
  /(^|\.)myworkdayjobs\.com$/i,
  /(^|\.)eightfold\.ai$/i,
  /^explore\.jobs\.netflix\.net$/i,
  /^www\.amazon\.jobs$/i,
];

function isKnownAts(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return KNOWN_ATS_PATTERNS.some(re => re.test(h));
  } catch {
    return false;
  }
}

// ── HTML cleaning ───────────────────────────────────────────────────

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(
    html
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
      .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMainContent(html) {
  if (!html) return '';
  const patterns = [
    /<main[\s>][\s\S]*?<\/main>/i,
    /<article[\s>][\s\S]*?<\/article>/i,
    /<div[^>]*\b(?:role="main"|id=["']?(?:job-description|description|content|main)["']?|class=["'][^"']*\b(?:job-description|description-section|posting-content)\b)[^>]*>[\s\S]*?<\/div>/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[0].length > 500) return m[0];
  }
  return html;
}

// ── JSON-LD JobPosting extraction ───────────────────────────────────

// Find the BEST JSON-LD JobPosting on the page. Some sites (GSK Workday is
// the known culprit) emit multiple JobPosting blocks — first one is often
// company boilerplate ("About GSK") with empty title/datePosted, second
// is the actual role. Score each block by the data it carries and return
// the most useful one. Score = (has title) + (has datePosted) + log10(description length).
function extractJsonLdJobPosting(html) {
  if (!html) return null;
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  const found = [];
  while ((match = re.exec(html)) !== null) {
    let raw = match[1].trim();
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw);
      const candidates = Array.isArray(obj) ? obj : [obj];
      const expanded = candidates.flatMap(c => Array.isArray(c?.['@graph']) ? c['@graph'] : [c]);
      for (const c of expanded) {
        if (!c || typeof c !== 'object') continue;
        const t = c['@type'];
        const isJobPost = t === 'JobPosting' || (Array.isArray(t) && t.includes('JobPosting'));
        if (isJobPost) found.push(c);
      }
    } catch {}
  }
  if (found.length === 0) return null;
  if (found.length === 1) return found[0];
  // Multiple blocks — pick the one with the most useful data.
  const score = (c) => {
    const hasTitle = c.title && String(c.title).trim().length > 0 ? 10 : 0;
    const hasDate = c.datePosted ? 5 : 0;
    const descLen = (c.description || '').length;
    const descScore = descLen > 0 ? Math.log10(descLen) : 0;
    return hasTitle + hasDate + descScore;
  };
  return found.slice().sort((a, b) => score(b) - score(a))[0];
}

// ── Heuristic field extraction ──────────────────────────────────────

function extractMeta(html, name) {
  const re = new RegExp(
    `<meta\\s+(?:[^>]*?\\b(?:property|name)=["']${name}["'][^>]*?\\bcontent=["']([^"']+)["']|[^>]*?\\bcontent=["']([^"']+)["'][^>]*?\\b(?:property|name)=["']${name}["'])[^>]*?/?>`,
    'i'
  );
  const m = html.match(re);
  return m ? (m[1] || m[2] || '').trim() : null;
}

function extractTitle(html) {
  return extractMeta(html, 'og:title')
      || (html.match(/<title>([^<]+)<\/title>/i)?.[1] || '').trim()
      || (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '').replace(/<[^>]+>/g, '').trim()
      || '';
}

function extractCompany(html, url) {
  const ogSite = extractMeta(html, 'og:site_name') || extractMeta(html, 'application-name');
  if (ogSite) return ogSite;
  try {
    const u = new URL(url);
    const path = u.pathname;
    const ghPath = path.match(/^\/([^/]+)\/jobs\//);
    if (ghPath && /greenhouse\.io/i.test(u.host)) return ghPath[1];
    const slugPath = path.match(/^\/([^/]+)\/[a-f0-9-]{20,}/i);
    if (slugPath && /ashbyhq\.com/i.test(u.host)) return slugPath[1];
    if (slugPath && /lever\.co/i.test(u.host)) return slugPath[1];
    if (/myworkdayjobs\.com/i.test(u.host)) return u.host.split('.')[0];
    return u.hostname
      .replace(/^www\./, '').replace(/^careers\./, '').replace(/^jobs\./, '')
      .split('.')[0] || '';
  } catch { return ''; }
}

function extractLocation(text) {
  const m = text.match(/\b(?:Location|Office|Based in|Remote in|Work location)[:\s]+([A-Z][^\n,]{2,80})/);
  return m ? m[1].trim() : null;
}

function extractPostedLabel(text) {
  const m = text.match(/\b(?:Posted|Date posted|Posted on|Published)[:\s]+([A-Za-z0-9 ,/-]{4,30})/);
  return m ? m[1].trim() : null;
}

// Detect soft-404 / removed-posting pages. These render a 200 with the
// company's normal site chrome but no actual role data. GSK Workday is the
// canonical case ("The page you are looking for doesn't exist" inside the
// regular Workday template, with company-boilerplate JSON-LD intact).
function looksLike404(html) {
  if (!html) return true;
  // Take a slice of the visible text (cheaper than full strip)
  const visible = stripHtml(html).slice(0, 5000).toLowerCase();
  const NOT_FOUND_PHRASES = [
    "page you are looking for doesn't exist",
    'page you are looking for does not exist',
    'page not found',
    'job posting is no longer available',
    'this position is no longer accepting',
    'this job is no longer available',
    'role has been filled',
    'requisition is no longer active',
    'sorry, this job',
    "couldn't find that page",
    'could not find that page',
  ];
  for (const phrase of NOT_FOUND_PHRASES) {
    if (visible.includes(phrase)) return true;
  }
  return false;
}

// Normalize various ISO-ish date inputs to strict YYYY-MM-DD. Handles
// Amgen-style "2026-4-23" (single-digit month/day) and ISO datetimes
// "2026-04-23T15:30:00Z". Returns null if the input isn't a valid date.
function normalizeDate(s) {
  if (!s || typeof s !== 'string') return null;
  const trimmed = s.trim();
  if (!trimmed) return null;
  // Try Date.parse for ISO datetimes and most date strings.
  const t = Date.parse(trimmed);
  if (!isNaN(t)) {
    const d = new Date(t);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  // Fallback: regex for YYYY-M-D / YYYY-MM-DD with optional padding.
  const m = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const [, y, mo, d] = m;
    return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  return null;
}

// ── Local Playwright fetch ──────────────────────────────────────────
//
// Ephemeral context per call. No userDataDir → can run in parallel
// safely. Headless. Standard browser fingerprint. Returns rendered HTML
// or throws on any failure (caller falls through to Web Unlocker).
async function fetchHtmlLocal(url) {
  let browser, context, page;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
      ignoreHTTPSErrors: true,
    });
    page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
    if (!resp) throw new Error('no response');
    const status = resp.status();
    // 4xx/5xx → fall back. 401-403/429/503 are bot-blocking signals.
    if (status >= 400) throw new Error(`http ${status}`);
    // Brief wait for JS-rendered JD content (iCIMS, Taleo etc. need this).
    await page.waitForTimeout(1500);
    const html = await page.content();
    if (!html || html.length < 500) throw new Error(`tiny body (${html?.length || 0})`);
    if (/Just a moment|Verifying you are human|Checking your browser/i.test(html.slice(0, 5000))) {
      throw new Error('cloudflare challenge');
    }
    return { html, finalUrl: page.url() };
  } finally {
    try { await page?.close(); } catch {}
    try { await context?.close(); } catch {}
    try { await browser?.close(); } catch {}
  }
}

// ── Stealth fetch (logged-in profile) ───────────────────────────────
//
// patchright + the persistent profile that holds the Handshake session.
// Used for auth-walled hosts where vanilla Playwright sees only a login
// page. Launches HEADED on the VM's X display (:0) because Handshake's
// Cloudflare challenges headless Chromium even with patchright — only a
// headed browser on a real display clears it. Falls back to headless if no
// DISPLAY is available (it'll just hit Cloudflare and the caller falls
// through to vanilla/unlocker, same as before).
//
// The profile is single-instance (Chrome SingletonLock), so concurrent
// stealth launches collide. We serialize all stealth fetches through this
// promise chain — triage can keep its parallel worker pool; only the
// Handshake subset funnels through here one at a time.
const STEALTH_DISPLAY = process.env.HANDSHAKE_DISPLAY || process.env.DISPLAY || ':0';
let stealthChain = Promise.resolve();
function fetchHtmlStealthSerial(url) {
  const run = stealthChain.then(() => fetchHtmlStealth(url), () => fetchHtmlStealth(url));
  // Keep the chain alive regardless of this call's outcome.
  stealthChain = run.then(() => {}, () => {});
  return run;
}

async function fetchHtmlStealth(url) {
  // If a draft/submit already holds the profile, don't queue behind a
  // 30-min run — bail so the caller falls through to vanilla/unlocker.
  const holder = activeHolder();
  if (holder) throw new Error(`profile busy (${holder.label})`);
  // Acquire the lock with a short wait; another stealth fetch in our own
  // serial chain releases quickly, so 20s is plenty.
  const release = await acquireProfileLock('fetch-page:stealth', { waitMs: 20000, pollMs: 500 });
  let context, page;
  try {
    context = await stealthChromium.launchPersistentContext(STEALTH_PROFILE_DIR, {
      headless: false,
      env: { ...process.env, DISPLAY: STEALTH_DISPLAY },
      viewport: { width: 1280, height: 900 },
      ignoreHTTPSErrors: true,
    });
    page = context.pages()[0] || await context.newPage();
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
    if (!resp) throw new Error('no response');
    const status = resp.status();
    if (status >= 400) throw new Error(`http ${status}`);
    // Handshake is a SPA — wait for the JD to hydrate. networkidle caps at
    // the timeout for pages that never settle.
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1000);
    const html = await page.content();
    if (!html || html.length < 500) throw new Error(`tiny body (${html?.length || 0})`);
    if (/Just a moment|Verifying you are human|Checking your browser/i.test(html.slice(0, 5000))) {
      throw new Error('cloudflare challenge (stealth)');
    }
    return { html, finalUrl: page.url() };
  } finally {
    try { await page?.close(); } catch {}
    try { await context?.close(); } catch {}
    release();
  }
}

// ── Web Unlocker fallback ───────────────────────────────────────────

async function fetchHtmlUnlocker(url) {
  if (!BD_KEY || !BD_ZONE) {
    throw new Error('BRIGHTDATA_API_KEY and BRIGHTDATA_UNLOCKER_ZONE must be set in .env');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${BD_KEY}`,
        'Content-Type': 'application/json',
        'x-unblock-expect': JSON.stringify({ body: true }),
      },
      body: JSON.stringify({ zone: BD_ZONE, url, format: 'raw' }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`unlocker http ${res.status}: ${text.slice(0, 200)}`);
    }
    const html = await res.text();
    if (html.length < 500) throw new Error(`unlocker tiny body (${html.length})`);
    if (/Just a moment|Verifying you are human/i.test(html.slice(0, 5000))) {
      throw new Error('cloudflare even via unlocker');
    }
    let finalUrl = url;
    const canonical = html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i);
    if (canonical) finalUrl = canonical[1];
    return { html, finalUrl };
  } finally {
    clearTimeout(timer);
  }
}

// ── Haiku direct extraction ─────────────────────────────────────────
//
// For unknown hosts (custom careers pages) where JSON-LD isn't present,
// skip the brittle DOM regex entirely and let Haiku read the full HTML.
// Costs ~$0.005/page. Returns a string (the JD body) or empty on failure.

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

// Find the first balanced JSON object in possibly-prosey text. Brace-
// counting handles nested objects inside string fields (e.g. a jd_body
// that contains "{tech stack: Python}"). String-aware so braces inside
// quotes don't change depth.
function extractJsonObject(text) {
  if (!text) return null;
  text = text.replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '');
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, escape = false;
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

// Haiku reads the rendered HTML and returns three fields:
//   - jd_body: plain-text job description
//   - posted_at: ISO date when the job was posted (if visible)
//   - title: the role title from the page
// Each may be '' if not extractable.
async function haikuExtractJd(html, hint) {
  const claudeBin = resolveClaudeBin();
  const trimmed = html.slice(0, 80000);
  const prompt = `Below is the raw HTML of a job posting page. Extract three fields and return them as a single JSON object on one line. No markdown. No prose preamble. Begin your reply with "{" and end with "}".

Fields:
  "title": the job title shown on the page (e.g. "Analytics Engineer", "Senior Data Scientist"). If you cannot find one, set to "".
  "jd_body": plain-text job description (responsibilities, qualifications, requirements, what-you-will-do, about-the-role). Cap at 1000 words. If no real job description is on the page, set jd_body to "NO_DESCRIPTION_FOUND".
  "posted_at": ISO date (YYYY-MM-DD) when the job was posted, if visible on the page. Look for "Posted", "Date posted", "Published", or similar. If only relative ("3 days ago"), compute the absolute date assuming today is ${new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' })}. If not visible at all, set to "".

Hint about the role: ${hint || '(none)'}

HTML:
${trimmed}`;
  return new Promise((resolveP) => {
    const child = spawn(claudeBin, [
      '-p', prompt,
      '--model', 'claude-haiku-4-5-20251001',
      '--strict-mcp-config',
      '--output-format', 'json',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const empty = { jd_body: '', posted_at: '', title: '' };
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} resolveP(empty); }, 60000);
    child.stdout.on('data', d => { out += d.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        let text = (j.result || '').trim();
        if (!text) return resolveP(empty);
        text = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '').trim();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {
          // Brace-counting extractor handles preamble + nested objects.
          const obj = extractJsonObject(text);
          if (obj) { try { parsed = JSON.parse(obj); } catch {} }
        }
        if (parsed && typeof parsed === 'object') {
          const jd = (parsed.jd_body || '').toString();
          const date = (parsed.posted_at || '').toString().trim();
          const ttl = (parsed.title || '').toString().trim().slice(0, 200);
          const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(date);
          if (/NO_DESCRIPTION_FOUND/i.test(jd)) {
            return resolveP({ jd_body: '', posted_at: dateOk ? date : '', title: ttl });
          }
          return resolveP({ jd_body: jd.slice(0, JD_BODY_CHARS), posted_at: dateOk ? date : '', title: ttl });
        }
        // Haiku replied with plain text instead of JSON. Salvage as jd-only.
        if (/NO_DESCRIPTION_FOUND/i.test(text)) return resolveP(empty);
        resolveP({ jd_body: text.slice(0, JD_BODY_CHARS), posted_at: '', title: '' });
      } catch {
        resolveP(empty);
      }
    });
    child.on('error', () => { clearTimeout(timer); resolveP(empty); });
  });
}

// ── Main fetcher ────────────────────────────────────────────────────

export async function fetchPage(url) {
  const knownAts = isKnownAts(url);
  let html = '';
  let finalUrl = url;
  let fetchPath = '';  // 'stealth' | 'local' | 'unlocker'

  // Step 0: auth-walled hosts (Handshake) — go straight to the logged-in
  // stealth profile. Vanilla Playwright and the Web Unlocker both see only
  // the login page on these, so skip them. If stealth fails, still fall
  // through to local/unlocker (the JD might be public after a redirect).
  let stealthErr = null;
  if (needsStealth(url)) {
    try {
      const r = await fetchHtmlStealthSerial(url);
      html = r.html;
      finalUrl = r.finalUrl;
      fetchPath = 'stealth';
    } catch (e) {
      stealthErr = e;
    }
  }

  // Step 1: try local Playwright (skip if stealth already succeeded).
  if (!html) {
    try {
      const r = await fetchHtmlLocal(url);
      html = r.html;
      finalUrl = r.finalUrl;
      fetchPath = 'local';
    } catch (localErr) {
      // Step 2: fall back to Web Unlocker on any local failure.
      const stealthNote = stealthErr ? `stealth: ${stealthErr.message} | ` : '';
      if (!BD_KEY || !BD_ZONE) {
        return { ok: false, error: `${stealthNote}local fetch failed (${localErr.message}) and Unlocker not configured` };
      }
      try {
        const r = await fetchHtmlUnlocker(url);
        html = r.html;
        finalUrl = r.finalUrl;
        fetchPath = 'unlocker';
      } catch (unlockerErr) {
        return { ok: false, error: `${stealthNote}local: ${localErr.message} | unlocker: ${unlockerErr.message}` };
      }
    }
  }

  // Step 2.5: soft-404 detection.
  //
  // Some career pages (GSK Workday is the canonical case) render a 200
  // when the role is gone, with the company's normal site chrome but no
  // actual role data. Two detection paths:
  //   1. Visible text contains a clear "not found" phrase
  //   2. JSON-LD JobPosting exists but the title AND datePosted are both
  //      empty AND description is short (< 1500 chars). Real role pages
  //      always have at least one of these.
  if (looksLike404(html)) {
    return { ok: false, error: 'page not found / role removed', final_url: finalUrl };
  }
  // Pre-extract JSON-LD once for the 404 sniff (will be reused below).
  const jobPostingPreview = extractJsonLdJobPosting(html);
  if (jobPostingPreview) {
    const t = (jobPostingPreview.title || '').trim();
    const d = (jobPostingPreview.datePosted || '').trim();
    const descLen = (jobPostingPreview.description || '').length;
    if (!t && !d && descLen < 1500) {
      return {
        ok: false,
        error: 'role removed (empty JobPosting — boilerplate only)',
        final_url: finalUrl,
      };
    }
  }

  // Step 3: extract. Reuse jobPostingPreview from soft-404 sniff above.
  const jobPosting = jobPostingPreview;
  let title, company, location, posted_at, posted_label, jdText;
  let extractSource;

  if (knownAts) {
    // 3a — KNOWN ATS host: JSON-LD if present, else DOM regex.
    // Both are validated empirically (Workday/Greenhouse/Ashby/Lever/etc).
    if (jobPosting) {
      title = jobPosting.title || extractTitle(html);
      const org = jobPosting.hiringOrganization;
      let orgName = null;
      if (typeof org === 'string') orgName = org;
      else if (Array.isArray(org)) orgName = org[0]?.name || null;
      else if (org && typeof org === 'object') orgName = org.name || null;
      company = orgName || extractCompany(html, finalUrl);
      const locObj = Array.isArray(jobPosting.jobLocation) ? jobPosting.jobLocation[0] : jobPosting.jobLocation;
      const addr = locObj?.address;
      location = (addr?.addressLocality && addr?.addressRegion)
        ? `${addr.addressLocality}, ${addr.addressRegion}`
        : addr?.addressLocality || extractLocation(stripHtml(html));
      posted_at = normalizeDate(jobPosting.datePosted) || null;
      posted_label = posted_at;
      jdText = stripHtml(jobPosting.description || '').slice(0, JD_BODY_CHARS);
      extractSource = 'json-ld';
    } else {
      // Known ATS without JSON-LD — trust the DOM regex
      title = extractTitle(html);
      company = extractCompany(html, finalUrl);
      const mainHtml = extractMainContent(html);
      jdText = stripHtml(mainHtml).slice(0, JD_BODY_CHARS);
      const fullText = stripHtml(html);
      location = extractLocation(fullText);
      posted_label = extractPostedLabel(fullText);
      posted_at = null;
      extractSource = 'dom-known-ats';
    }
  } else {
    // 3b — UNKNOWN host: ALWAYS run Haiku, regardless of whether JSON-LD
    // is present. Some custom careers pages emit JSON-LD with truncated /
    // marketing-only descriptions while the real JD is elsewhere on the
    // page. We trust nothing about an unknown host's structure — Haiku
    // reads the full rendered HTML and extracts the JD by understanding it.
    //
    // We still parse JSON-LD here for STRUCTURED FIELDS (title, company,
    // location, datePosted) which are usually reliable even when the
    // description is sparse. Haiku owns only the description body.
    if (jobPosting) {
      title = jobPosting.title || extractTitle(html);
      const org = jobPosting.hiringOrganization;
      let orgName = null;
      if (typeof org === 'string') orgName = org;
      else if (Array.isArray(org)) orgName = org[0]?.name || null;
      else if (org && typeof org === 'object') orgName = org.name || null;
      company = orgName || extractCompany(html, finalUrl);
      const locObj = Array.isArray(jobPosting.jobLocation) ? jobPosting.jobLocation[0] : jobPosting.jobLocation;
      const addr = locObj?.address;
      location = (addr?.addressLocality && addr?.addressRegion)
        ? `${addr.addressLocality}, ${addr.addressRegion}`
        : addr?.addressLocality || extractLocation(stripHtml(html));
      posted_at = normalizeDate(jobPosting.datePosted) || null;
      posted_label = posted_at;
    } else {
      title = extractTitle(html);
      company = extractCompany(html, finalUrl);
      const fullText = stripHtml(html);
      location = extractLocation(fullText);
      posted_label = extractPostedLabel(fullText);
      posted_at = null;
    }

    if (HAIKU_DISABLED) {
      const mainHtml = extractMainContent(html);
      jdText = stripHtml(mainHtml).slice(0, JD_BODY_CHARS);
      extractSource = jobPosting ? 'jsonld-meta+dom-body-haiku-disabled' : 'dom-haiku-disabled';
    } else {
      const haikuResult = await haikuExtractJd(html, title);
      jdText = haikuResult.jd_body;
      // Fill gaps from Haiku — never overwrite trusted JSON-LD / og:title.
      // JSON-LD is more authoritative; Haiku is the rescue when those miss.
      if (!posted_at && haikuResult.posted_at) {
        posted_at = haikuResult.posted_at;
        if (!posted_label) posted_label = haikuResult.posted_at;
      }
      if ((!title || title.length < 3) && haikuResult.title) {
        title = haikuResult.title;
      }
      extractSource = jobPosting
        ? (jdText ? 'jsonld-meta+haiku-body' : 'jsonld-meta+haiku-empty')
        : (jdText ? 'haiku-direct' : 'haiku-empty');
      // Haiku returned nothing — fall back to whichever body source has
      // the most content (JSON-LD description or DOM main).
      if (!jdText) {
        const ldDesc = jobPosting ? stripHtml(jobPosting.description || '') : '';
        const mainHtml = extractMainContent(html);
        const domBody = stripHtml(mainHtml);
        jdText = (ldDesc.length > domBody.length ? ldDesc : domBody).slice(0, JD_BODY_CHARS);
      }
    }
  }

  return {
    ok: true,
    title: (title || '').slice(0, 200),
    company: (company || '').slice(0, 100),
    location,
    posted_at,
    posted_label,
    jd_body: jdText,
    final_url: finalUrl,
    fetch_path: fetchPath,
    source: extractSource,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.argv[2];
  if (!url) {
    console.log(JSON.stringify({ ok: false, error: 'usage: fetch-page.mjs <url>' }));
    process.exit(1);
  }
  const r = await fetchPage(url);
  console.log(JSON.stringify(r));
  process.exit(0);
}
