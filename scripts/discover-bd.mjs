#!/usr/bin/env node
/**
 * discover-bd.mjs — Bright Data SERP-based discovery lane.
 *
 * Replaces the earlier discover-cse.mjs (Google Programmable Search). Bright
 * Data has no per-site list maintenance — it queries the open Google index
 * directly via their SERP API. We keep the same set of `site:` filters in
 * the queries themselves to bias toward ATS hosts and known-careers domains.
 *
 * Flow:
 *   1. Run ~17 broad role+seniority Google queries via Bright Data SERP.
 *   2. Drop URLs from aggregator hosts (LinkedIn, Indeed, etc.) and
 *      landing-page URLs that aren't real postings.
 *   3. Dedupe result URLs against scan-history.tsv.
 *   4. For each new URL, call fetchPage (local Playwright primary, Web
 *      Unlocker fallback) in parallel batches.
 *   5. Append to scan-history.tsv + jd-bodies.json with portal=bd-discovery.
 *      Triage scores them on its next run.
 *
 * Cost:
 *   - SERP API: ~$0.45/month (300 requests/month at $1.50/1K).
 *   - Local Playwright fetch: $0 (free, runs on the VM).
 *   - Web Unlocker fallback: ~$0.003 each. Fires only when Playwright
 *     fails (Cloudflare, 4xx, timeout). Maybe 5/day → ~$0.45/month.
 *   - Haiku direct extract for unknown hosts without JSON-LD: ~$0.005
 *     each. Maybe 20/day → ~$3/month.
 *   - Total: ~$4-5/month for ~50 fetches/day.
 *
 * Env (loaded from .env):
 *   BRIGHTDATA_API_KEY   — Bright Data API token
 *   BRIGHTDATA_SERP_ZONE — SERP API zone name (e.g. "serp_api1")
 *
 * Usage:
 *   node scripts/discover-bd.mjs              # normal run
 *   node scripts/discover-bd.mjs --dry-run    # show URLs only, don't fetch
 *   node scripts/discover-bd.mjs --max 3      # cap fetches for testing
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'fs';
import { fetchPage } from './fetch-page.mjs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

// ── Load .env ───────────────────────────────────────────────────────
const envPath = `${REPO}/.env`;
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  }
}

const BD_KEY = process.env.BRIGHTDATA_API_KEY;
const BD_ZONE = process.env.BRIGHTDATA_SERP_ZONE;
if (!BD_KEY || !BD_ZONE) {
  console.error('BRIGHTDATA_API_KEY and BRIGHTDATA_SERP_ZONE must be set in .env');
  process.exit(1);
}

// ── Args ────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const maxArgIdx = args.indexOf('--max');
// Higher default: local Playwright is essentially free, and our VM has
// 9.6GB RAM / 8 cores so even 8 concurrent headless Chromes fit comfortably.
const MAX_FETCHES = maxArgIdx !== -1
  ? parseInt(args[maxArgIdx + 1] || '50', 10)
  : parseInt(process.env.DISCOVER_MAX_FETCHES || '50', 10);

// ── Queries ─────────────────────────────────────────────────────────
//
// Broad, role+seniority queries with NO site: filters. Covers all archetypes
// in modes/_profile.md. Drops the previous per-ATS allowlist so custom
// careers pages (Stripe, Anthropic, J&J, Apple, Google, etc.) surface
// alongside ATS-hosted roles. Aggregator URLs (LinkedIn, Indeed,
// Glassdoor) get filtered post-fetch via EXCLUDED_HOST_PATTERNS below.
const QUERIES = [
  // Core data/ML
  '"new grad" "data scientist" 2026',
  '"entry level" "data scientist" 2026',
  '"new graduate" "data scientist"',
  '"new grad" "machine learning engineer" 2026',
  '"early career" "machine learning"',
  '"new grad" "data analyst" 2026',
  '"junior" "data scientist" 2026',
  // AI Engineer / Applied AI
  '"new grad" "AI engineer" 2026',
  '"new grad" "applied AI" OR "applied ML"',
  '"entry level" "AI engineer" 2026',
  // Forward Deployed / SA / SE (explicit archetypes in _profile.md)
  '"new grad" "forward deployed engineer"',
  '"new grad" "solutions architect" OR "solutions engineer"',
  // Research engineer
  '"new grad" "research engineer" "machine learning"',
  // Product engineer with AI focus
  '"new grad" "AI product engineer" OR "product engineer" "AI"',
  // SWE new grad with AI / Python lean (adjacent archetype)
  '"new grad" "software engineer" "AI" 2026',
  // DevRel / GTM (already in portals.yml as queries, included here for
  // open-web discovery at companies we haven't enumerated)
  '"new grad" "developer advocate" OR "DevRel"',
  '"new grad" "GTM engineer"',
  // Healthcare AI (soft preference in _profile.md)
  '"new grad" "machine learning" "healthcare" OR "clinical" OR "biotech" 2026',
  // AI residency / fellowship programs (high-signal new-grad funnels)
  '"AI residency" OR "ML residency" OR "AI fellowship" 2026',
  // Named rotational / leadership programs for new grads
  '"new grad" "rotational" "data" OR "AI" OR "engineer" 2026',
];

// ── Excluded hosts ──────────────────────────────────────────────────
//
// LinkedIn excluded (saturated, low signal-per-applicant). Indeed and
// Glassdoor INCLUDED for now — their "fake post date" problem requires
// follow-up resolution to source ATS to verify freshness, but the volume
// is worth keeping for now. We can revisit if triage starts surfacing
// stale Indeed/Glassdoor postings.
//
// Also excluded: low-signal aggregators (Wellfound, BuiltIn, Dice etc.)
// and staffing-agency SEO farms (Otta, Hired, Triplebyte etc.).
const EXCLUDED_HOST_PATTERNS = [
  // LinkedIn — saturated, drop
  /(^|\.)linkedin\.com$/i,
  // Other aggregators
  /(^|\.)wellfound\.com$/i,
  /(^|\.)angel\.co$/i,
  /(^|\.)builtin\.com$/i,
  /(^|\.)builtinnyc\.com$/i,
  /(^|\.)dice\.com$/i,
  /(^|\.)monster\.com$/i,
  /(^|\.)careerbuilder\.com$/i,
  /(^|\.)simplyhired\.com$/i,
  /(^|\.)theladders\.com$/i,
  /(^|\.)ziprecruiter\.com$/i,
  // Recruiter / staffing-agency SEO farms
  /(^|\.)otta\.com$/i,
  /(^|\.)hired\.com$/i,
  /(^|\.)triplebyte\.com$/i,
  /(^|\.)remoterocketship\.com$/i,
  /(^|\.)remotive\.io$/i,
  /(^|\.)jobright\.ai$/i,
  // KEPT (revisit later, may need source-resolution to verify post date):
  //   indeed.com
  //   glassdoor.com
];

function isExcludedHost(url) {
  try {
    const h = new URL(url).hostname;
    return EXCLUDED_HOST_PATTERNS.some(re => re.test(h));
  } catch {
    return true;  // malformed URL — drop
  }
}

// ── Bright Data SERP API ────────────────────────────────────────────
//
// We force US geolocation so US new-grad roles rank correctly. The
// `brd_json=1` URL param tells Bright Data to return parsed JSON
// (Light JSON format, configured per-zone).
async function bdSearch(query) {
  const googleUrl = new URL('https://www.google.com/search');
  googleUrl.searchParams.set('q', query);
  googleUrl.searchParams.set('gl', 'us');      // geolocate to US
  googleUrl.searchParams.set('hl', 'en');      // language
  googleUrl.searchParams.set('num', '10');     // 10 results per query
  googleUrl.searchParams.set('brd_json', '1'); // parsed JSON
  // Time filter: only postings indexed in the last week. Triage's strict
  // 48h cutoff drops anything older anyway, so anything beyond ~7 days is
  // wasted query budget. qdr:w = past week, qdr:d = past day, qdr:m = past month.
  googleUrl.searchParams.set('tbs', process.env.DISCOVER_TBS || 'qdr:w');

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30_000);
  try {
    const res = await fetch('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${BD_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        zone: BD_ZONE,
        url: googleUrl.toString(),
        format: 'raw',  // we still get JSON because brd_json=1 in the URL
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(`BD SERP failed [${res.status}]: ${query}\n  ${text.slice(0, 200)}`);
      return [];
    }
    const j = await res.json();
    // Bright Data's Light JSON returns { organic: [{title, link, snippet}, ...] }.
    // Some response shapes also use `results` or `top_stories`. Defensive parse.
    const organic = j.organic || j.results || [];
    return organic.map(r => ({
      url: r.link || r.url,
      title: r.title || '',
      snippet: r.snippet || r.description || '',
      query,
    })).filter(r => r.url);
  } finally {
    clearTimeout(t);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────

// Heuristic: is this URL a real job posting, or an ATS landing/search page?
// Real postings on supported ATSes have an ID or slug after /jobs/ or /job/.
// Landing pages end in /jobs, /careers, or have query-only paths.
function isLikelyJobPosting(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    const path = u.pathname;
    // Greenhouse: /JOBS/<digits>?gh_jid=<digits> — real postings have the digits
    if (/greenhouse\.io/i.test(u.host)) {
      return /\/jobs\/\d/i.test(path);
    }
    // Ashby: /<co>/<uuid> — real postings have a UUID-like segment
    if (/ashbyhq\.com/i.test(u.host)) {
      return /\/[a-f0-9-]{20,}/i.test(path);
    }
    // Lever: /<co>/<uuid>
    if (/lever\.co/i.test(u.host)) {
      return /\/[a-f0-9-]{20,}/i.test(path);
    }
    // Workday: requires "/job/" segment
    if (/myworkdayjobs\.com/i.test(u.host)) {
      return /\/job\//i.test(path);
    }
    // iCIMS / SuccessFactors / Taleo and the rest: any /jobs/ or /job/ with content after
    if (/\/jobs?\/[^/]+/i.test(path)) return true;
    // Default: fall through as accepted, fetchPage will figure it out
    return true;
  } catch {
    return false;
  }
}

function loadSeenUrls() {
  const seen = new Set();
  const path = `${REPO}/data/scan-history.tsv`;
  if (!existsSync(path)) return seen;
  const lines = readFileSync(path, 'utf-8').split('\n');
  for (const line of lines.slice(1)) {
    const url = line.split('\t')[0];
    if (url) seen.add(url);
  }
  return seen;
}

// Direct in-process call into fetchPage. Local Playwright tries first;
// on bot-block / 4xx / Cloudflare / timeout, falls back to Web Unlocker.
async function fetchPageJd(url) {
  try {
    return await fetchPage(url);
  } catch (e) {
    return { ok: false, error: `fetchPage threw: ${e.message}` };
  }
}

function appendToScanHistory(rows) {
  const path = `${REPO}/data/scan-history.tsv`;
  if (!existsSync(path)) {
    writeFileSync(path, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tposted_at\n', 'utf-8');
  }
  const date = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
  const lines = rows.map(r =>
    `${r.url}\t${date}\tbd-discovery\t${(r.title || '').replace(/\t/g, ' ')}\t${(r.company || '').replace(/\t/g, ' ')}\tadded\t${r.posted_at || ''}`
  ).join('\n') + '\n';
  appendFileSync(path, lines, 'utf-8');
}

// Auth-walled portals where Web Unlocker only ever scrapes a login page.
// These URLs must come exclusively from logged-in scrapers (scan-handshake.mjs
// for Handshake). Writing them from an unauth path would clobber good data
// with "Sign In | Handshake..." junk. Add new patterns here as we discover
// more auth-walled domains.
const AUTH_WALLED_HOST = /joinhandshake\.com/i;

// Login-wall sentinel: phrases that prove the scraper hit a login page, not a
// JD. Anything matching is rejected at write time. Conservative — only fires
// on clear login-page markers, not on legitimately short JDs.
const LOGIN_WALL_SENTINELS = [
  /\bSign In \| Handshake\b/i,
  /\bLog in to (?:Handshake|continue|view)\b/i,
  /\bNo account\? Sign up here\b/i,
];
function looksLikeLoginWall(body) {
  if (!body) return false;
  if (body.length < 250) {
    // Login walls are short. Pair the length signal with a phrase check.
    if (LOGIN_WALL_SENTINELS.some(re => re.test(body))) return true;
  }
  // Even at >250 chars some login walls slip through. Match the most explicit
  // phrases regardless of length.
  if (/\bSign In \| Handshake\b/i.test(body)) return true;
  return false;
}

function appendToJdBodies(rows) {
  const path = `${REPO}/data/jd-bodies.json`;
  let store = {};
  if (existsSync(path)) {
    try { store = JSON.parse(readFileSync(path, 'utf-8')); } catch { store = {}; }
  }
  let skippedAuth = 0, skippedJunk = 0;
  for (const r of rows) {
    if (!r.jd_body) continue;
    // Never overwrite Handshake entries from an unauth path — those belong
    // exclusively to scan-handshake.mjs, which uses the logged-in profile.
    if (AUTH_WALLED_HOST.test(r.url)) { skippedAuth++; continue; }
    // Reject login-wall scrapes regardless of host.
    if (looksLikeLoginWall(r.jd_body)) { skippedJunk++; continue; }
    store[r.url] = {
      body: r.jd_body,
      posted_label: r.posted_label || null,
      captured_at: new Date().toISOString(),
      source: 'bd-discovery',
    };
  }
  writeFileSync(path, JSON.stringify(store, null, 2), 'utf-8');
  if (skippedAuth) console.log(`  jd-bodies: skipped ${skippedAuth} auth-walled URL(s) (Handshake — scan-handshake handles those)`);
  if (skippedJunk) console.log(`  jd-bodies: skipped ${skippedJunk} login-wall scrape(s) (no JD body captured)`);
}

// ── Main ────────────────────────────────────────────────────────────
async function main() {
  console.log(`Bright Data SERP discovery — ${QUERIES.length} queries, max ${MAX_FETCHES} fetches${dryRun ? ' (dry run)' : ''}`);

  const allHits = (await Promise.all(QUERIES.map(bdSearch))).flat();
  console.log(`  ${allHits.length} total hits across ${QUERIES.length} queries`);

  const seen = loadSeenUrls();
  const dedup = new Map();
  let droppedExcluded = 0;
  let droppedLanding = 0;
  for (const h of allHits) {
    if (seen.has(h.url)) continue;
    if (isExcludedHost(h.url)) { droppedExcluded++; continue; }
    if (!isLikelyJobPosting(h.url)) { droppedLanding++; continue; }
    if (!dedup.has(h.url)) dedup.set(h.url, h);
  }
  const fresh = [...dedup.values()];
  console.log(`  ${fresh.length} new URLs after dedup (dropped: ${droppedExcluded} aggregator/agency, ${droppedLanding} landing-page)`);

  if (fresh.length === 0) {
    console.log('Nothing new to fetch.');
    process.exit(0);
  }

  const toFetch = fresh.slice(0, MAX_FETCHES);
  if (fresh.length > MAX_FETCHES) {
    console.log(`  capped at ${MAX_FETCHES} (${fresh.length - MAX_FETCHES} more deferred to next run)`);
  }

  if (dryRun) {
    console.log('\nWould fetch:');
    for (const h of toFetch) console.log(`  - ${h.url}\n      ${h.title.slice(0, 80)}`);
    process.exit(0);
  }

  // Parallel fetches via Web Unlocker. Concurrency is bounded so we stay
  // polite to Bright Data and bound peak memory; otherwise this is the
  // bottleneck-free path (no shared Chrome profile lock anymore).
  // Concurrency: each headless Chrome eats ~250MB. VM has 9.6GB / 8 cores,
  // so 8 in parallel is safe and leaves room for triage / UI / submit-worker.
  const CONCURRENCY = parseInt(process.env.FETCH_CONCURRENCY || process.env.UNLOCKER_CONCURRENCY || '8', 10);
  const written = [];
  let done = 0;
  let i = 0;
  async function worker() {
    while (i < toFetch.length) {
      const idx = i++;
      const h = toFetch[idx];
      const r = await fetchPageJd(h.url);
      done++;
      const tag = `[${done}/${toFetch.length}]`;
      if (!r.ok) {
        console.log(`${tag} skip ${h.url} — ${r.error}`);
        continue;
      }
      const finalUrl = r.final_url || h.url;
      if (seen.has(finalUrl)) {
        console.log(`${tag} skip ${h.url} — redirected to known URL`);
        continue;
      }
      seen.add(finalUrl);
      written.push({
        url: finalUrl,
        title: r.title || h.title,
        company: r.company || '',
        posted_at: r.posted_at || '',
        posted_label: r.posted_label || null,
        jd_body: r.jd_body || '',
      });
      console.log(`${tag} + ${r.company || '?'} | ${(r.title || h.title).slice(0, 60)} [${r.source || 'dom'}]`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toFetch.length) }, worker));

  if (written.length > 0) {
    appendToScanHistory(written);
    appendToJdBodies(written);
    console.log(`\nWrote ${written.length} new roles to scan-history.tsv. Triage will score them on next run.`);
  } else {
    console.log('\nNo roles successfully fetched.');
  }
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
