#!/usr/bin/env node
/**
 * app-drafter.mjs — Daily application drafter.
 *
 * Reads:
 *   - data/digests/{today}.md   (today's fresh listings)
 *   - data/applications.md      (already-applied dedup)
 *   - cv.md, modes/_profile.md, data/application-answers.md  (context — Claude reads at runtime)
 *
 * Picks: top N (default 5) listings using simple heuristics:
 *   - Company exclusion list (re-applied as defense-in-depth)
 *   - Recency (last 24h preferred)
 *   - Title contains AI / ML / Data / SWE / Product / Forward Deployed keywords
 *   - Not already in applications.md
 *
 * Writes:
 *   - data/queue/{today}.md     ← markdown checkbox file
 *
 * Telegrams:
 *   - "5 ready to review at <link to queue file in GitHub>"
 *
 * NOTE: This script does NOT call Claude. It just *picks* candidates and writes a
 * skeleton queue file. The actual cover-letter / answer drafting is done by `claude -p`
 * invoked separately (see app-drafter-llm.mjs in step 2 of this build).
 *
 * Phase 1 (this file): pick + skeleton + Telegram.
 * Phase 2 (next): pipe each picked role through `claude -p` to fill in answers.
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
const TOP_N = parseInt(process.env.APP_DRAFTER_TOP_N || '5', 10);

// === Excluded companies (config/profile.yml → preferences.excluded_companies) ===
const EXCLUDED = EXCLUDED_COMPANIES;
const isExcluded = co => EXCLUDED.some(k => co.toLowerCase().includes(k));

// === Title fit scoring ===
const TIER_1_KEYWORDS = [
  /\b(ml|machine learning) engineer\b/i,
  /\bapplied ai\b/i,
  /\bai engineer\b/i,
  /\bdata scientist\b/i,
  /\b(forward deployed|deployed) engineer\b/i,
  /\bproduct (engineer|manager).+ai\b/i,
];
const TIER_2_KEYWORDS = [
  /\b(software|product) engineer\b/i,
  /\bdata (engineer|analyst)\b/i,
  /\bassociate.+(engineer|scientist)\b/i,
  /\bnew grad\b/i,
  /\b(early career|junior)\b/i,
];
const SENIOR = /\b(senior|sr\.?|staff|principal|lead|director|head of|vp |chief|manager,)\b/i;

const scoreTitle = title => {
  if (SENIOR.test(title)) return 0;
  if (TIER_1_KEYWORDS.some(r => r.test(title))) return 3;
  if (TIER_2_KEYWORDS.some(r => r.test(title))) return 2;
  return 1;
};

// === Already-applied dedup ===
const appliedKeys = new Set();
const appsPath = `${REPO}/data/applications.md`;
if (existsSync(appsPath)) {
  for (const line of readFileSync(appsPath, 'utf-8').split('\n')) {
    const m = line.match(/\|\s*\d+\s*\|[^|]+\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    if (m) appliedKeys.add(`${m[1].toLowerCase()}::${m[2].toLowerCase()}`);
  }
}

// === Read scan history for fresh ===
const HISTORY = `${REPO}/data/scan-history.tsv`;
const candidates = [];
if (existsSync(HISTORY)) {
  for (const line of readFileSync(HISTORY, 'utf-8').split('\n').slice(1)) {
    const [url, date, portal, title, company, status] = line.split('\t');
    if (!url || status !== 'added') continue;
    if (date < cutoff) continue;
    if (isExcluded(company)) continue;
    if (appliedKeys.has(`${company.toLowerCase()}::${title.toLowerCase()}`)) continue;
    const score = scoreTitle(title);
    if (score === 0) continue;
    candidates.push({ url, date, title, company, score });
  }
}

// === Sort and pick ===
candidates.sort((a, b) => b.score - a.score || a.company.localeCompare(b.company));
const picked = candidates.slice(0, TOP_N);

// === Write queue file ===
const queueDir = `${REPO}/data/queue`;
if (!existsSync(queueDir)) mkdirSync(queueDir, { recursive: true });
const queuePath = `${queueDir}/${today}.md`;

const lines = [];
lines.push(`# Application Queue — ${today}`);
lines.push('');
lines.push(`**${picked.length} ready to review.** Edit answers in place. Check the Submit box to send.`);
lines.push('');
lines.push('Confidence: 🟢 high (canonical answer) · 🟡 medium (review carefully) · 🔴 needs your rewrite');
lines.push('');
lines.push('---');
lines.push('');

picked.forEach((p, i) => {
  lines.push(`## ${i + 1}. ${p.company} — ${p.title}`);
  lines.push('');
  lines.push(`- **URL:** ${p.url}`);
  lines.push(`- **Tier score:** ${p.score}/3`);
  lines.push(`- **First seen:** ${p.date}`);
  lines.push(`- [ ] **Submit**`);
  lines.push('');
  lines.push('### Drafted answers');
  lines.push('');
  lines.push('_Phase 2 of automation will populate these via `claude -p`. For now, this is a placeholder — open the URL, look at the form, and use `data/application-answers.md` as your starting points._');
  lines.push('');
  lines.push('Suggested seeds from your canonical answers:');
  lines.push('- 🟢 "Why this company / role?" → `application-answers.md` § Why this company');
  lines.push('- 🟢 "Tell us about a project" → `application-answers.md` § Tell us about a project (default: your flagship project)');
  lines.push('- 🟡 "Tell us about a time you handled ambiguity" → § Ambiguity story');
  lines.push('- 🔴 "Strongly held opinion you\'ve changed your mind about?" → § flagged RED');
  lines.push('');
  lines.push('---');
  lines.push('');
});

writeFileSync(queuePath, lines.join('\n'), 'utf-8');

// === Telegram ===
const repoUrl = process.env.DATA_REPO_URL || ''; // your private data repo, for links in notifications
const queueUrl = `${repoUrl}/blob/main/data/queue/${today}.md`;
const tgMsg = picked.length === 0
  ? `📋 <b>App Queue ${today}</b>\n\nNo candidates worth surfacing today. Quiet day — focus on outreach instead.`
  : `📋 <b>App Queue ${today}</b>\n\n${picked.length} ready to review:\n\n${picked.map((p, i) => `${i + 1}. <b>${p.company}</b> — ${p.title}`).join('\n')}\n\nReview: ${queueUrl}`;

try {
  execSync(`node ${__dirname}/notify.mjs ${JSON.stringify(tgMsg)}`, { stdio: 'inherit' });
} catch (e) {
  console.error('Telegram notify failed:', e.message);
}

console.log(`✓ Queue written: ${queuePath} (${picked.length} candidates)`);
