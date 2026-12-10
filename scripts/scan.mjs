#!/usr/bin/env node

/**
 * scan.mjs — Zero-token portal scanner
 *
 * Fetches Greenhouse, Ashby, and Lever APIs directly, applies title
 * filters from portals.yml, deduplicates against existing history,
 * and appends new offers to pipeline.md + scan-history.tsv.
 *
 * Zero Claude API tokens — pure HTTP + JSON.
 *
 * Usage:
 *   node scripts/scan.mjs                  # scan all enabled companies
 *   node scripts/scan.mjs --dry-run        # preview without writing files
 *   node scripts/scan.mjs --company Cohere # scan a single company
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
const parseYaml = yaml.load;

// ── Config ──────────────────────────────────────────────────────────

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORTALS_PATH = resolve(ROOT, 'portals.yml');
const SCAN_HISTORY_PATH = resolve(ROOT, 'data/scan-history.tsv');
const PIPELINE_PATH = resolve(ROOT, 'data/pipeline.md');
const APPLICATIONS_PATH = resolve(ROOT, 'data/applications.md');
const JD_BODIES_PATH = resolve(ROOT, 'data/jd-bodies.json');

// Ensure required directories exist (fresh setup)
mkdirSync(resolve(ROOT, 'data'), { recursive: true });

// Cap stored JD body length so the file doesn't balloon. The cap matters:
// disqualifiers (years required, location, citizenship, language fluency)
// usually live at the END of long JDs, in the Basic Qualifications /
// Requirements section. The marketing fluff is at the top. 4000 was cutting
// off the requirements on Amazon, Stripe, Flatiron etc., so the triage
// model couldn't see "3+ years" or "Tokyo, Japan" or "Japanese required".
// 8000 covers virtually every JD we've seen end-to-end.
const JD_BODY_CHARS = 8000;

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

function stripHtml(s) {
  if (!s) return '';
  // Greenhouse double-encodes (&lt;p&gt;), so decode first, then strip tags,
  // then decode any remaining entities in the visible text.
  return decodeEntities(decodeEntities(s))
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CONCURRENCY = 10;
const FETCH_TIMEOUT_MS = 10_000;

// ── API detection ───────────────────────────────────────────────────

function detectApi(company) {
  // Workday: explicit provider hint or myworkdayjobs.com URL
  if (company.api_provider === 'workday' || (company.api && company.api.includes('myworkdayjobs.com'))) {
    return { type: 'workday', url: company.api };
  }

  // Amazon Jobs (bespoke): explicit provider hint or amazon.jobs URL
  if (company.api_provider === 'amazon-jobs' || (company.api && company.api.includes('amazon.jobs'))) {
    return { type: 'amazon-jobs', url: company.api };
  }

  // Eightfold ATS (Netflix uses this; many other tenants 403 on the public endpoint).
  // Detected via api_provider hint or .eightfold.ai / explore.jobs.* hosts.
  if (company.api_provider === 'eightfold' || (company.api && /eightfold\.ai|explore\.jobs\./i.test(company.api))) {
    return { type: 'eightfold', url: company.api };
  }

  // Greenhouse: explicit api field
  if (company.api && company.api.includes('greenhouse')) {
    return { type: 'greenhouse', url: ensureContentParam(company.api) };
  }

  const url = company.careers_url || '';

  // Ashby
  const ashbyMatch = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (ashbyMatch) {
    return {
      type: 'ashby',
      url: `https://api.ashbyhq.com/posting-api/job-board/${ashbyMatch[1]}?includeCompensation=true`,
    };
  }

  // Lever
  const leverMatch = url.match(/jobs\.lever\.co\/([^/?#]+)/);
  if (leverMatch) {
    return {
      type: 'lever',
      url: `https://api.lever.co/v0/postings/${leverMatch[1]}`,
    };
  }

  // Greenhouse EU boards
  const ghEuMatch = url.match(/job-boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/);
  if (ghEuMatch && !company.api) {
    return {
      type: 'greenhouse',
      url: `https://boards-api.greenhouse.io/v1/boards/${ghEuMatch[1]}/jobs?content=true`,
    };
  }

  return null;
}

// Greenhouse list endpoint omits j.content unless ?content=true is set.
function ensureContentParam(u) {
  if (!u) return u;
  if (u.includes('content=true')) return u;
  return u + (u.includes('?') ? '&' : '?') + 'content=true';
}

// ── API parsers ─────────────────────────────────────────────────────

// Coerce any reasonable date input into ISO 8601 (or null)
function toIso(v) {
  if (!v) return null;
  // Lever uses unix ms numbers. Greenhouse + Ashby use ISO strings.
  const d = typeof v === 'number' ? new Date(v) : new Date(v);
  if (isNaN(d.getTime())) return null;
  return d.toISOString();
}

function parseGreenhouse(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.absolute_url || '',
    company: companyName,
    location: j.location?.name || '',
    // first_published is the original posting date (true age).
    // updated_at is "last edited", which can be misleading.
    posted_at: toIso(j.first_published) || toIso(j.updated_at) || null,
    // j.content is HTML when ?content=true is on the URL; strip + truncate for triage.
    jd_body: stripHtml(j.content || '').slice(0, JD_BODY_CHARS),
  }));
}

function parseAshby(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.jobUrl || '',
    company: companyName,
    location: j.location || '',
    posted_at: toIso(j.publishedAt) || null,
    jd_body: (j.descriptionPlain || stripHtml(j.descriptionHtml || '')).slice(0, JD_BODY_CHARS),
  }));
}

function parseLever(json, companyName) {
  if (!Array.isArray(json)) return [];
  return json.map(j => ({
    title: j.text || '',
    url: j.hostedUrl || '',
    company: companyName,
    location: j.categories?.location || '',
    posted_at: toIso(j.createdAt) || null,
    jd_body: (j.descriptionPlain || stripHtml(j.description || '')).slice(0, JD_BODY_CHARS),
  }));
}

function parseWorkday(json, companyName, baseUrl) {
  const jobs = json.jobPostings || [];
  const m = baseUrl.match(/^(https:\/\/[^/]+)\/wday\/cxs\/[^/]+\/([^/]+)\/jobs/);
  const host = m?.[1] || '';
  const site = m?.[2] || '';
  return jobs.map(j => ({
    title: j.title || '',
    url: j.externalPath ? `${host}/${site}${j.externalPath}` : '',
    company: companyName,
    location: j.locationsText || j.bulletFields?.[0] || '',
    // Workday postedOn is a relative string like "Posted Today" or "Posted 30+ Days Ago"
    // We can't compute a precise ISO date from it, so we just store the raw label.
    posted_at: null,
    posted_label: j.postedOn || null,
    // The list-page response has no JD body. Triage falls back to WebFetch.
    jd_body: '',
  }));
}

// Amazon's bespoke jobs API. posted_date is a human string ("April 29, 2026")
// — we let Date.parse() handle it via toIso(). job_path is relative; prefix
// with the canonical host. Amazon caps results at 10,000; we walk pages.
function parseAmazonJobs(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.job_path ? `https://www.amazon.jobs${j.job_path}` : '',
    company: companyName,
    location: j.location || j.normalized_location || '',
    posted_at: toIso(j.posted_date) || null,
    // Amazon splits text across description / basic_qualifications /
    // preferred_qualifications. Concat for the JD body so triage sees
    // the full requirements.
    jd_body: stripHtml(
      [j.description, j.basic_qualifications, j.preferred_qualifications]
        .filter(Boolean).join('\n\n')
    ).slice(0, JD_BODY_CHARS),
  }));
}

// Eightfold ATS. t_create is unix seconds. canonicalPositionUrl is the
// public posting URL. job_description is HTML.
function parseEightfold(json, companyName) {
  const positions = json.positions || [];
  return positions.map(p => ({
    title: p.name || '',
    url: p.canonicalPositionUrl || '',
    company: companyName,
    location: p.location || (Array.isArray(p.locations) ? p.locations.join('; ') : ''),
    // t_create is unix seconds; toIso multiplies → ms via Date constructor.
    posted_at: p.t_create ? toIso(p.t_create * 1000) : null,
    jd_body: stripHtml(p.job_description || '').slice(0, JD_BODY_CHARS),
  }));
}

const PARSERS = {
  greenhouse: parseGreenhouse,
  ashby: parseAshby,
  lever: parseLever,
  workday: parseWorkday,
  'amazon-jobs': parseAmazonJobs,
  eightfold: parseEightfold,
};

// ── Fetch with timeout ──────────────────────────────────────────────

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Amazon Jobs paginates via offset + result_limit. Cap at 2000 to keep scans
// bounded — even with the title filter, larger walks return mostly noise.
async function fetchAmazonAll(baseUrl) {
  const MAX = 2000;
  const PAGE = 100;
  const all = [];
  let offset = 0;
  // Amazon URLs from portals.yml may already have query params; we strip
  // any existing offset/result_limit and re-set per page.
  const u = new URL(baseUrl);
  u.searchParams.delete('offset');
  u.searchParams.delete('result_limit');
  while (offset < MAX) {
    u.searchParams.set('offset', String(offset));
    u.searchParams.set('result_limit', String(PAGE));
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(u.toString(), { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const page = json.jobs || [];
      all.push(...page);
      if (page.length < PAGE) break;
      offset += PAGE;
    } finally {
      clearTimeout(t);
    }
  }
  return { jobs: all };
}

// Eightfold paginates via start + num. Probed 2026-04-29: Netflix's tenant
// silently caps the page size at 10 regardless of `num`, but `count` in the
// response gives us the true total — we use that as the stop condition
// instead of "page returned fewer than requested." Cap at 2000 same as Workday.
async function fetchEightfoldAll(baseUrl) {
  const MAX = 2000;
  const PAGE = 10;  // Eightfold's actual server-side cap, observed empirically
  const all = [];
  let start = 0;
  let total = Infinity;
  const u = new URL(baseUrl);
  u.searchParams.delete('start');
  u.searchParams.delete('num');
  while (start < MAX && start < total) {
    u.searchParams.set('start', String(start));
    u.searchParams.set('num', String(PAGE));
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(u.toString(), { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const page = json.positions || [];
      if (typeof json.count === 'number') total = json.count;
      all.push(...page);
      if (page.length === 0) break;
      start += page.length;
    } finally {
      clearTimeout(t);
    }
  }
  return { positions: all };
}

async function fetchWorkdayAll(url) {
  // Walk pages of 20 until a page returns fewer than the limit (true end signal).
  // Some Workday tenants report total: 0 incorrectly, so we don't trust it.
  // Cap at 2000 listings to keep scans bounded for huge tenants like CVS.
  const MAX = 2000;
  const PAGE = 20;
  const all = [];
  let offset = 0;

  while (offset < MAX) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: PAGE, offset, searchText: '' }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const page = json.jobPostings || [];
      all.push(...page);
      if (page.length < PAGE) break;
      offset += PAGE;
    } finally {
      clearTimeout(timer);
    }
  }

  return { jobPostings: all };
}

// ── Title filter ────────────────────────────────────────────────────

function buildTitleFilter(titleFilter) {
  const positive = (titleFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());

  return (title) => {
    const lower = title.toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const hasNegative = negative.some(k => lower.includes(k));
    return hasPositive && !hasNegative;
  };
}

// ── Dedup ───────────────────────────────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();

  // scan-history.tsv
  if (existsSync(SCAN_HISTORY_PATH)) {
    const lines = readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n');
    for (const line of lines.slice(1)) { // skip header
      const url = line.split('\t')[0];
      if (url) seen.add(url);
    }
  }

  // pipeline.md — extract URLs from checkbox lines
  if (existsSync(PIPELINE_PATH)) {
    const text = readFileSync(PIPELINE_PATH, 'utf-8');
    for (const match of text.matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)) {
      seen.add(match[1]);
    }
  }

  // applications.md — extract URLs from report links and any inline URLs
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    for (const match of text.matchAll(/https?:\/\/[^\s|)]+/g)) {
      seen.add(match[0]);
    }
  }

  return seen;
}

function loadSeenCompanyRoles() {
  const seen = new Set();
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    // Parse markdown table rows: | # | Date | Company | Role | ...
    for (const match of text.matchAll(/\|[^|]+\|[^|]+\|\s*([^|]+)\s*\|\s*([^|]+)\s*\|/g)) {
      const company = match[1].trim().toLowerCase();
      const role = match[2].trim().toLowerCase();
      if (company && role && company !== 'company') {
        seen.add(`${company}::${role}`);
      }
    }
  }
  return seen;
}

// ── Pipeline writer ─────────────────────────────────────────────────

function appendToPipeline(offers) {
  if (offers.length === 0) return;

  let text = readFileSync(PIPELINE_PATH, 'utf-8');

  // Find "## Pendientes" section and append after it
  const marker = '## Pendientes';
  const idx = text.indexOf(marker);
  if (idx === -1) {
    // No Pendientes section — append at end before Procesadas
    const procIdx = text.indexOf('## Procesadas');
    const insertAt = procIdx === -1 ? text.length : procIdx;
    const block = `\n${marker}\n\n` + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}`
    ).join('\n') + '\n\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    // Find the end of existing Pendientes content (next ## or end)
    const afterMarker = idx + marker.length;
    const nextSection = text.indexOf('\n## ', afterMarker);
    const insertAt = nextSection === -1 ? text.length : nextSection;

    const block = '\n' + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}`
    ).join('\n') + '\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  }

  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

function appendToScanHistory(offers, date) {
  // 7-column TSV: url, first_seen, portal, title, company, status, posted_at
  // (older rows may have 6 columns; readers should tolerate missing 7th column)
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tposted_at\n', 'utf-8');
  }

  const lines = offers.map(o =>
    `${o.url}\t${date}\t${o.source}\t${o.title}\t${o.company}\tadded\t${o.posted_at || ''}`
  ).join('\n') + '\n';

  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf-8');
}

// JD bodies stored in a separate JSON map keyed by URL so triage can read
// real description text for level/years-required detection. We keep this out
// of the TSV because multi-line bodies would corrupt tab-separated parsing.
function appendToJdBodies(offers) {
  // Persist anything with body content, posted_label, OR location.
  // Location matters: some JDs don't mention the city in the description
  // (e.g. Cognition's Ashby pages put it only in the page metadata),
  // so triage's Sonnet/Opus call can miss non-US locations without it.
  const useful = offers.filter(o => (o.jd_body && o.jd_body.length > 0) || o.posted_label || o.location);
  if (useful.length === 0) return;

  let store = {};
  if (existsSync(JD_BODIES_PATH)) {
    try { store = JSON.parse(readFileSync(JD_BODIES_PATH, 'utf-8')); } catch { store = {}; }
  }
  for (const o of useful) {
    store[o.url] = {
      body: o.jd_body || '',
      posted_label: o.posted_label || null,
      location: o.location || null,
      captured_at: new Date().toISOString(),
    };
  }
  writeFileSync(JD_BODIES_PATH, JSON.stringify(store, null, 2), 'utf-8');
}

// ── Parallel fetch with concurrency limit ───────────────────────────

async function parallelFetch(tasks, limit) {
  const results = [];
  let i = 0;

  async function next() {
    while (i < tasks.length) {
      const task = tasks[i++];
      results.push(await task());
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => next());
  await Promise.all(workers);
  return results;
}

// ── Main ────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const companyFlag = args.indexOf('--company');
  const filterCompany = companyFlag !== -1 ? args[companyFlag + 1]?.toLowerCase() : null;

  // 1. Read portals.yml
  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found. Run onboarding first.');
    process.exit(1);
  }

  const config = parseYaml(readFileSync(PORTALS_PATH, 'utf-8'));
  const companies = config.tracked_companies || [];
  const titleFilter = buildTitleFilter(config.title_filter);

  // 2. Filter to enabled companies with detectable APIs
  const targets = companies
    .filter(c => c.enabled !== false)
    .filter(c => !filterCompany || c.name.toLowerCase().includes(filterCompany))
    .map(c => ({ ...c, _api: detectApi(c) }))
    .filter(c => c._api !== null);

  const skippedCount = companies.filter(c => c.enabled !== false).length - targets.length;

  console.log(`Scanning ${targets.length} companies via API (${skippedCount} skipped — no API detected)`);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // 3. Load dedup sets
  const seenUrls = loadSeenUrls();
  const seenCompanyRoles = loadSeenCompanyRoles();

  // 4. Fetch all APIs
  const date = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
  let totalFound = 0;
  let totalFiltered = 0;
  let totalDupes = 0;
  const newOffers = [];
  const errors = [];

  const tasks = targets.map(company => async () => {
    const { type, url } = company._api;
    try {
      let json;
      if (type === 'workday') json = await fetchWorkdayAll(url);
      else if (type === 'amazon-jobs') json = await fetchAmazonAll(url);
      else if (type === 'eightfold') json = await fetchEightfoldAll(url);
      else json = await fetchJson(url);
      const jobs = type === 'workday'
        ? parseWorkday(json, company.name, url)
        : PARSERS[type](json, company.name);
      totalFound += jobs.length;

      for (const job of jobs) {
        if (!titleFilter(job.title)) {
          totalFiltered++;
          continue;
        }
        if (seenUrls.has(job.url)) {
          totalDupes++;
          continue;
        }
        const key = `${job.company.toLowerCase()}::${job.title.toLowerCase()}`;
        if (seenCompanyRoles.has(key)) {
          totalDupes++;
          continue;
        }
        // Mark as seen to avoid intra-scan dupes
        seenUrls.add(job.url);
        seenCompanyRoles.add(key);
        newOffers.push({ ...job, source: `${type}-api` });
      }
    } catch (err) {
      errors.push({ company: company.name, error: err.message });
    }
  });

  await parallelFetch(tasks, CONCURRENCY);

  // 5. Write results
  if (!dryRun && newOffers.length > 0) {
    appendToPipeline(newOffers);
    appendToScanHistory(newOffers, date);
    appendToJdBodies(newOffers);
  }

  // 6. Print summary
  console.log(`\n${'━'.repeat(45)}`);
  console.log(`Portal Scan — ${date}`);
  console.log(`${'━'.repeat(45)}`);
  console.log(`Companies scanned:     ${targets.length}`);
  console.log(`Total jobs found:      ${totalFound}`);
  console.log(`Filtered by title:     ${totalFiltered} removed`);
  console.log(`Duplicates:            ${totalDupes} skipped`);
  console.log(`New offers added:      ${newOffers.length}`);

  if (errors.length > 0) {
    console.log(`\nErrors (${errors.length}):`);
    for (const e of errors) {
      console.log(`  ✗ ${e.company}: ${e.error}`);
    }
  }

  if (newOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of newOffers) {
      console.log(`  + ${o.company} | ${o.title} | ${o.location || 'N/A'}`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log(`\nResults saved to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}`);
    }
  }

  console.log(`\n→ Run /applyclaw pipeline to evaluate new offers.`);
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
