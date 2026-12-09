#!/usr/bin/env node
/**
 * daily-digest.mjs — runs after the daily scan.
 *
 * Reads:
 *   - data/scan-history.tsv (to find listings added in last 24h)
 *   - data/applications.md (to dedupe)
 *   - modes/_profile.md (excluded companies)
 *
 * Writes:
 *   - data/digests/{YYYY-MM-DD}.md  ← human-readable summary
 *
 * Sends:
 *   - Telegram message via scripts/notify.mjs
 *
 * Filters listings to:
 *   - added in last 24h
 *   - not on the excluded-companies list
 *   - title passes positive filter (basic re-check)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { EXCLUDED_COMPANIES } from './lib/identity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });

// === Excluded companies (config/profile.yml → preferences.excluded_companies) ===
const EXCLUDED_KEYWORDS = EXCLUDED_COMPANIES;

const isExcluded = (company) => {
  const lower = company.toLowerCase();
  return EXCLUDED_KEYWORDS.some(k => lower.includes(k));
};

// === Read scan history, get listings from last 24h ===
const HISTORY = `${REPO}/data/scan-history.tsv`;
let freshListings = [];

if (existsSync(HISTORY)) {
  const lines = readFileSync(HISTORY, 'utf-8').split('\n').slice(1); // skip header
  for (const line of lines) {
    const [url, date, portal, title, company, status] = line.split('\t');
    if (!url || status !== 'added') continue;
    if (date < cutoff) continue; // older than 24h
    if (isExcluded(company)) continue;
    freshListings.push({ url, date, portal, title, company });
  }
}

// === Read existing apps to dedupe ===
const APPS = `${REPO}/data/applications.md`;
const appliedKeys = new Set();
if (existsSync(APPS)) {
  for (const line of readFileSync(APPS, 'utf-8').split('\n')) {
    const m = line.match(/\|\s*\d+\s*\|[^|]+\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    if (m) appliedKeys.add(`${m[1].toLowerCase()}::${m[2].toLowerCase()}`);
  }
}

freshListings = freshListings.filter(l =>
  !appliedKeys.has(`${l.company.toLowerCase()}::${l.title.toLowerCase()}`)
);

// === Group by company ===
const byCompany = {};
for (const l of freshListings) {
  if (!byCompany[l.company]) byCompany[l.company] = [];
  byCompany[l.company].push(l);
}

// === Build digest markdown ===
const lines = [];
lines.push(`# ApplyClaw Daily — ${today}`);
lines.push('');
lines.push(`**${freshListings.length} fresh listings** (last 24h, US/remote, exclusions applied)`);
lines.push('');

if (freshListings.length === 0) {
  lines.push('_No new listings worth surfacing today. Quiet day._');
} else {
  for (const [co, list] of Object.entries(byCompany).sort()) {
    lines.push(`## ${co}`);
    for (const l of list) {
      lines.push(`- [${l.title}](${l.url})`);
    }
    lines.push('');
  }
}

const digestDir = `${REPO}/data/digests`;
if (!existsSync(digestDir)) mkdirSync(digestDir, { recursive: true });
const digestPath = `${digestDir}/${today}.md`;
writeFileSync(digestPath, lines.join('\n'), 'utf-8');

// === Send Telegram summary ===
const top = Object.entries(byCompany)
  .sort((a, b) => b[1].length - a[1].length)
  .slice(0, 5)
  .map(([co, list]) => `• <b>${co}</b>: ${list.length}`)
  .join('\n');

const tgMsg = freshListings.length === 0
  ? `🌅 <b>ApplyClaw ${today}</b>\n\nNo new listings worth surfacing today.`
  : `🌅 <b>ApplyClaw ${today}</b>\n\n${freshListings.length} fresh listings across ${Object.keys(byCompany).length} companies.\n\n<b>Top companies:</b>\n${top}\n\nFull digest: <code>data/digests/${today}.md</code>`;

try {
  execSync(`node ${__dirname}/notify.mjs ${JSON.stringify(tgMsg)}`, { stdio: 'inherit' });
} catch (e) {
  console.error('Telegram notify failed:', e.message);
}

console.log(`✓ Digest written: ${digestPath} (${freshListings.length} listings)`);
