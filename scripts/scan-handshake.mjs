#!/usr/bin/env node
/**
 * scan-handshake.mjs — Scrapes Handshake job listings using Playwright.
 *
 * Runs multiple search passes (configurable queries + recommended), extracts
 * job cards, then opens each new job's detail page to grab the full JD body.
 * Outputs to scan-history.tsv + jd-bodies.json like the main scripts/scan.mjs.
 *
 * Usage:
 *   node scripts/scan-handshake.mjs [--pages N]
 *
 * Env:
 *   HANDSHAKE_SCHOOL_SLUG  — subdomain (your school's Handshake subdomain, e.g. "myschool")
 *   HANDSHAKE_PAGES        — pages per search pass (default: 2)
 *   PW_PROFILE             — Playwright profile path
 */

import { chromium } from 'playwright';
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

const SCAN_HISTORY_PATH = `${REPO}/data/scan-history.tsv`;
const JD_BODIES_PATH = `${REPO}/data/jd-bodies.json`;
const PW_PROFILE = process.env.PW_PROFILE || `${process.env.HOME}/.cache/applyclaw-pw-profile`;

const SCHOOL_SLUG = process.env.HANDSHAKE_SCHOOL_SLUG || 'app';
const BASE_URL = `https://${SCHOOL_SLUG}.joinhandshake.com`;
const PER_PAGE = 50;

const args = process.argv.slice(2);
const pagesArg = args.indexOf('--pages') >= 0 ? parseInt(args[args.indexOf('--pages') + 1], 10) : null;
const MAX_PAGES = pagesArg || parseInt(process.env.HANDSHAKE_PAGES || '2', 10);
// --single-url mode: refetch one specific Handshake URL on demand (used by
// the donut research-refresh path when a fresh applied role hasn't been
// picked up by the morning crawl yet).
const singleUrlArg = args.indexOf('--single-url') >= 0 ? args[args.indexOf('--single-url') + 1] : null;

const SEARCH_QUERIES = [
  'machine learning engineer',
  'AI engineer',
  'data scientist',
  'data analyst',
  'data engineer',
  'applied AI',
  'MLOps',
  'software engineer AI',
  'research engineer',
  'GenAI',
  'AI product',
  'analytics engineer',
  // New-grad-coded variants (added 2026-05-11) — Handshake recommended
  // pass is too loose; targeted new-grad queries surface entry-level
  // roles the senior-coded titles miss.
  'new grad data scientist',
  'new grad machine learning',
  'new grad AI engineer',
  'entry level data scientist',
  'entry level machine learning',
  '2026 graduate data',
  'early career AI',
  'associate data scientist',
  'junior machine learning',
];

const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });

function loadSeenUrls() {
  const seen = new Set();
  if (existsSync(SCAN_HISTORY_PATH)) {
    for (const line of readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n').slice(1)) {
      const url = line.split('\t')[0];
      if (url) seen.add(url);
    }
  }
  return seen;
}

function parseAge(ageStr) {
  if (!ageStr) return null;
  const m = ageStr.match(/(\d+)\s*(d|wk|mo)/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = m[2];
  const days = unit === 'd' ? n : unit === 'wk' ? n * 7 : n * 30;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function extractCards(page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-hook^="job-result-card"]')];
    return cards.map(card => {
      const link = card.querySelector('a[href*="/job-search/"]');
      const href = link ? link.getAttribute('href') || '' : '';
      const jobId = (href.match(/job-search\/(\d{7,})/) || [])[1] || '';

      const leaves = [...card.querySelectorAll('*')]
        .filter(el => el.children.length === 0 && el.textContent.trim())
        .map(el => el.textContent.trim())
        .filter(t => t !== '∙');
      const company = leaves[0] || '';
      const title = leaves[1] || '';
      const comp = leaves.find(t => /\$[\d,]+/.test(t)) || '';
      const age = leaves.find(t => /\d+\s*(d|wk|mo)\s+ago/.test(t)) || '';
      const locIdx = leaves.findIndex(t => /,\s*[A-Z]{2}(\s*\+\s*\d+)?$/.test(t) || t === 'Remote');
      const location = locIdx >= 0 ? leaves[locIdx] : '';
      return { jobId, company, title, comp, location, age };
    });
  });
}

function dismissOverlays(page) {
  return page.evaluate(() => {
    document.querySelector('[data-hook="update-preferences-notification"]')?.remove();
    document.querySelectorAll('[role="dialog"], [class*="Popover"], [class*="Tooltip"]').forEach(el => el.remove());
    document.querySelectorAll('div[id]').forEach(el => {
      const s = getComputedStyle(el);
      if ((s.position === 'fixed' || s.position === 'absolute') && s.zIndex > 100
          && el.textContent?.length < 500) el.remove();
    });
  });
}

function ageDays(ageStr) {
  const m = ageStr?.match(/(\d+)\s*(d|wk|mo)/);
  if (!m) return null;
  return m[2] === 'd' ? parseInt(m[1]) : m[2] === 'wk' ? parseInt(m[1]) * 7 : parseInt(m[1]) * 30;
}

async function collectFromListing(page, label, { maxPages = MAX_PAGES } = {}) {
  const collected = [];
  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    if (pageNum > 1) {
      const url = new URL(page.url());
      url.searchParams.set('page', String(pageNum));
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
      const hasCards = await page.waitForSelector('[data-hook^="job-result-card"]', { timeout: 10000 }).catch(() => null);
      if (!hasCards) {
        console.log(`    No more pages after page ${pageNum - 1}`);
        break;
      }
      await page.waitForTimeout(1500);
    }

    const jobs = await extractCards(page);
    const valid = jobs.filter(j => j.jobId);
    const unique = [...new Map(valid.map(j => [j.jobId, j])).values()];
    const fresh = unique.filter(j => {
      const d = ageDays(j.age);
      return d === null || d <= 2;
    });
    console.log(`    Page ${pageNum}: ${unique.length} cards, ${fresh.length} ≤2 days`);
    collected.push(...fresh);
  }
  return collected;
}

const JD_CONCURRENCY = 2;
const JD_BATCH_COOLDOWN_MS = 3000;

async function fetchJobBodyOnce(browserCtx, jobId) {
  const tab = await browserCtx.newPage();
  try {
    await tab.goto(`${BASE_URL}/jobs/${jobId}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await tab.waitForTimeout(2000);

    const rateLimited = await tab.evaluate(() =>
      document.body.innerText.includes('retry later') || document.body.innerText.includes('rate limit')
    );
    if (rateLimited) return { body: '', rateLimited: true };

    // Click "More" to expand truncated JD
    const moreBtn = tab.locator('button:has-text("More"), a:has-text("More")').first();
    if (await moreBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      await moreBtn.click({ force: true });
      await tab.waitForTimeout(1000);
    }

    const body = await tab.evaluate(() => {
      const text = document.body.innerText;
      const jdStart = text.indexOf('Job description');
      if (jdStart < 0) return '';
      const afterJd = text.substring(jdStart + 'Job description'.length).trim();
      const cutoffs = ['Save\n', 'Apply\n', 'Apply externally', 'What your school says',
                       'About the employer', 'Similar jobs'];
      let end = afterJd.length;
      for (const c of cutoffs) {
        const idx = afterJd.indexOf(c);
        if (idx > 0 && idx < end) end = idx;
      }
      return afterJd.substring(0, end).trim();
    });
    return { body, rateLimited: false };
  } catch {
    return { body: '', rateLimited: false };
  } finally {
    await tab.close();
  }
}

async function fetchJobBody(browserCtx, jobId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { body, rateLimited } = await fetchJobBodyOnce(browserCtx, jobId);
    if (!rateLimited) return body;
    const backoff = (attempt + 1) * 10000;
    console.log(`    Rate limited, waiting ${backoff / 1000}s...`);
    await sleep(backoff);
  }
  return '';
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchBodiesConcurrent(browserCtx, jobs) {
  const results = new Array(jobs.length).fill('');
  for (let i = 0; i < jobs.length; i += JD_CONCURRENCY) {
    if (i > 0) await sleep(JD_BATCH_COOLDOWN_MS);
    const batch = jobs.slice(i, i + JD_CONCURRENCY);
    const promises = batch.map(async (j, idx) => {
      const body = await fetchJobBody(browserCtx, j.jobId);
      results[i + idx] = body;
      const label = `${j.company} — ${j.title}`;
      console.log(`  [${i + idx + 1}/${jobs.length}] ${label}: ${body ? body.length + ' chars' : '(no body)'}`);
    });
    await Promise.all(promises);
  }
  return results;
}

async function run() {
  console.log(`Handshake scanner: school=${SCHOOL_SLUG}, pages=${MAX_PAGES}, queries=${SEARCH_QUERIES.length}`);

  const browser = await chromium.launchPersistentContext(PW_PROFILE, {
    headless: false,
    args: ['--disable-blink-features=AutomationControlled'],
    viewport: { width: 1400, height: 900 },
  });

  const page = browser.pages()[0] || await browser.newPage();

  // Auth check
  await page.goto(`${BASE_URL}/job-search?per_page=${PER_PAGE}&sort=posted_date_desc&page=1`, {
    waitUntil: 'domcontentloaded', timeout: 30000,
  });
  if (page.url().includes('/login')) {
    console.error('Not logged in — authenticate manually in the Playwright profile first.');
    await browser.close();
    process.exit(1);
  }

  await page.waitForSelector('[data-hook^="job-result-card"]', { timeout: 15000 });
  await dismissOverlays(page);
  await page.waitForTimeout(300);

  const allJobs = new Map(); // jobId → job object, deduped across passes

  // Search passes (all via URL params — /job-search/0 trick triggers the SPA search)
  for (const query of SEARCH_QUERIES) {
    await sleep(2000);
    console.log(`\n  Pass: search "${query}"`);
    const q = encodeURIComponent(query);
    await page.goto(`${BASE_URL}/job-search/0?query=${q}&per_page=${PER_PAGE}&sort=posted_date_desc&page=1`, {
      waitUntil: 'domcontentloaded', timeout: 30000,
    });
    const hasResults = await page.waitForSelector('[data-hook^="job-result-card"]', { timeout: 10000 }).catch(() => null);
    if (!hasResults) {
      console.log(`    No results for "${query}"`);
      continue;
    }
    await dismissOverlays(page);
    const jobs = await collectFromListing(page, query);
    for (const j of jobs) if (j.jobId) allJobs.set(j.jobId, j);
  }

  // Recommended pass (profile defaults, sorted by newest so age cutoff works)
  await sleep(2000);
  console.log('\n  Pass: recommended');
  await page.goto(`${BASE_URL}/job-search/0?per_page=${PER_PAGE}&page=1`, {
    waitUntil: 'domcontentloaded', timeout: 30000,
  });
  const hasRec = await page.waitForSelector('[data-hook^="job-result-card"]', { timeout: 10000 }).catch(() => null);
  if (hasRec) {
    await dismissOverlays(page);
    const recJobs = await collectFromListing(page, 'recommended', { maxPages: 2 });
    for (const j of recJobs) if (j.jobId) allJobs.set(j.jobId, j);
  } else {
    console.log('    No recommended results');
  }

  console.log(`\n${allJobs.size} unique jobs across all passes`);

  // Dedup against scan-history
  const seenUrls = loadSeenUrls();
  const newJobs = [...allJobs.values()].filter(j => !seenUrls.has(`${BASE_URL}/jobs/${j.jobId}`));
  console.log(`${newJobs.length} new (not in scan-history)`);

  if (newJobs.length === 0) {
    console.log('No new listings found.');
    await browser.close();
    process.exit(0);
  }

  // Fetch full JD bodies concurrently (5 tabs at a time)
  console.log(`\nFetching JD bodies for ${newJobs.length} new jobs (${JD_CONCURRENCY} concurrent)...`);
  const bodies = await fetchBodiesConcurrent(browser, newJobs);
  for (let i = 0; i < newJobs.length; i++) newJobs[i].body = bodies[i];

  await browser.close();

  // Write scan-history.tsv
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tposted_at\n', 'utf-8');
  }
  const tsvLines = newJobs.map(j => {
    const url = `${BASE_URL}/jobs/${j.jobId}`;
    const postedAt = parseAge(j.age) || '';
    return `${url}\t${today}\thandshake\t${j.title}\t${j.company}\tadded\t${postedAt}`;
  }).join('\n') + '\n';
  appendFileSync(SCAN_HISTORY_PATH, tsvLines, 'utf-8');

  // Write jd-bodies.json
  let jdBodies = {};
  if (existsSync(JD_BODIES_PATH)) {
    try { jdBodies = JSON.parse(readFileSync(JD_BODIES_PATH, 'utf-8')); } catch {}
  }
  for (const j of newJobs) {
    const url = `${BASE_URL}/jobs/${j.jobId}`;
    jdBodies[url] = {
      body: j.body || '',
      location: j.location || null,
      comp: j.comp || null,
      captured_at: new Date().toISOString(),
      source: 'handshake',
    };
  }
  writeFileSync(JD_BODIES_PATH, JSON.stringify(jdBodies, null, 2), 'utf-8');

  // Summary
  const companies = [...new Set(newJobs.map(j => j.company))];
  const withBody = newJobs.filter(j => j.body).length;
  console.log(`\nAdded ${newJobs.length} new listings (${withBody} with JD body) from ${companies.length} companies:`);
  const counts = {};
  for (const j of newJobs) counts[j.company] = (counts[j.company] || 0) + 1;
  Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 15)
    .forEach(([co, n]) => console.log(`  ${co}: ${n}`));
}

// Single-URL refetch: opens the logged-in profile, fetches one job's body,
// writes to jd-bodies.json, exits. Used by the donut UI's research-refresh
// button to pull a fresh Handshake JD on demand without running the full
// morning scan.
async function runSingleUrl(url) {
  // Extract the numeric jobId from the URL — supports both /jobs/<id> and
  // /jobs/<id>?... forms. Other Handshake URL shapes are rejected.
  const m = url.match(/joinhandshake\.com\/(?:jobs|stu\/jobs)\/(\d+)/);
  if (!m) {
    console.error(`Not a Handshake job URL: ${url}`);
    process.exit(1);
  }
  const jobId = m[1];
  console.log(`single-url refetch: ${url} (jobId=${jobId})`);

  const browser = await chromium.launchPersistentContext(PW_PROFILE, {
    headless: false,
    args: ['--disable-blink-features=AutomationControlled'],
    viewport: { width: 1400, height: 900 },
  });

  // Auth check — same as the full run, just on the landing page.
  const probe = browser.pages()[0] || await browser.newPage();
  await probe.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (probe.url().includes('/login')) {
    console.error('Not logged in — authenticate manually in the Playwright profile first.');
    await browser.close();
    process.exit(1);
  }
  await probe.close().catch(() => {});

  const body = await fetchJobBody(browser, jobId);
  await browser.close();

  if (!body || body.length < 50) {
    console.error(`Fetched empty/short body (${(body || '').length} chars) for ${url} — not writing`);
    process.exit(2);
  }

  // Write to jd-bodies.json — same shape as the full scan does.
  let jdBodies = {};
  if (existsSync(JD_BODIES_PATH)) {
    try { jdBodies = JSON.parse(readFileSync(JD_BODIES_PATH, 'utf-8')); } catch {}
  }
  jdBodies[url] = {
    body,
    posted_label: null,
    captured_at: new Date().toISOString(),
    source: 'scan-handshake-single',
  };
  writeFileSync(JD_BODIES_PATH, JSON.stringify(jdBodies, null, 2), 'utf-8');
  console.log(`✓ wrote ${body.length} chars to jd-bodies.json for ${url}`);
}

// Dispatch: single-url path bypasses the search/scroll loop entirely.
if (singleUrlArg) {
  runSingleUrl(singleUrlArg).catch(e => {
    console.error('scan-handshake --single-url failed:', e.message);
    process.exit(1);
  });
} else {
  run().catch(e => {
    console.error('scan-handshake failed:', e.message);
    process.exit(1);
  });
}
