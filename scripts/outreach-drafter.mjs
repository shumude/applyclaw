#!/usr/bin/env node
/**
 * outreach-drafter.mjs — Daily outreach drafter.
 *
 * Reads:
 *   - data/outreach-targets.md (rolling list)
 *   - data/outreach.tsv (already-contacted dedup)
 *   - modes/_outreach.md (voice + templates)
 *   - cv.md (the candidate's profile)
 *
 * Picks: top N (default 5) entries with status: queued, sorted by priority.
 *
 * Pipes each through `claude -p` → personalized message in the channel's format.
 *
 * Writes:
 *   - data/outreach-drafts/{today}/{name-slug}.md
 *
 * Telegrams: "5 outreach drafts ready"
 *
 * NOTE: Drafts only. the candidate copy-pastes into LinkedIn/X/email themselves.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ME, EXCLUDED_COMPANIES } from './lib/identity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
const TOP_N = parseInt(process.env.OUTREACH_TOP_N || '5', 10);

const TARGETS = `${REPO}/data/outreach-targets.md`;
const TSV = `${REPO}/data/outreach.tsv`;
const OUT_DIR = `${REPO}/data/outreach-drafts/${today}`;

if (!existsSync(TARGETS)) {
  console.log('No outreach-targets.md — nothing to draft.');
  process.exit(0);
}

// === Parse YAML-ish blocks from outreach-targets.md ===
const text = readFileSync(TARGETS, 'utf-8');
const blocks = text.split(/^---$/m).map(b => b.trim()).filter(Boolean);

const targets = [];
for (const block of blocks) {
  const obj = {};
  for (const line of block.split('\n')) {
    const m = line.match(/^\s*([a-z_]+):\s*(.+?)\s*$/i);
    if (m) obj[m[1].toLowerCase()] = m[2].replace(/^["']|["']$/g, '');
  }
  if (obj.name && obj.company) targets.push(obj);
}

// === Already-contacted dedup ===
const contactedKeys = new Set();
if (existsSync(TSV)) {
  for (const line of readFileSync(TSV, 'utf-8').split('\n').slice(1)) {
    const cols = line.split('\t');
    if (cols.length >= 3) contactedKeys.add(`${cols[1].toLowerCase()}::${cols[2].toLowerCase()}`);
  }
}

// === Excluded companies (config/profile.yml → preferences.excluded_companies) ===
const EXCLUDED = EXCLUDED_COMPANIES;
const isExcluded = co => EXCLUDED.some(k => co.toLowerCase().includes(k));

// === Filter + sort ===
const PRI = { high: 3, medium: 2, low: 1 };
const candidates = targets
  .filter(t => (t.status || 'queued') === 'queued')
  .filter(t => !isExcluded(t.company))
  .filter(t => !contactedKeys.has(`${t.name.toLowerCase()}::${t.company.toLowerCase()}`))
  .sort((a, b) => (PRI[b.priority || 'medium'] - PRI[a.priority || 'medium']));

const picked = candidates.slice(0, TOP_N);

if (picked.length === 0) {
  console.log('No queued outreach targets.');
  // Still send a Telegram so the candidate knows the cron ran
  try {
    execSync(`node ${__dirname}/notify.mjs "💬 <b>Outreach ${today}</b>\\n\\nNo queued targets today. Add people to <code>data/outreach-targets.md</code>."`);
  } catch {}
  process.exit(0);
}

if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

const buildPrompt = t => `
You are drafting a cold outreach message for ${ME.name}.

Target: ${t.name}, ${t.role || '?'} at ${t.company}
Type: ${t.type || 'B'}  (A=post-app warm intro, B=cold learn-from-you, C=cold work-resonated, D=founder DM)
Channel: ${t.channel || 'linkedin'}
Hook: ${t.hook || `(none — flag this and ask ${ME.first} to add one)`}
CV connection: ${t.cv_connection || '(none — pick the most relevant from cv.md)'}

Read for context:
- modes/_outreach.md (voice + templates)
- cv.md (${ME.first}'s CV)
- modes/_profile.md (their framing)

Output ONLY a single JSON object:

{
  "subject": "(only for email — short and specific to the hook; otherwise empty string)",
  "message": "the actual message — under 600 chars for type A/B, under 300 for LinkedIn free DM",
  "trimmed_300": "if message > 300 chars, a trimmed version under 300 chars; else empty string",
  "confidence": "green|yellow|red",
  "notes": "any caveats ${ME.first} should know — e.g., 'verify the hook before sending', 'this person has been dormant on LinkedIn for 6mo'"
}

Rules:
- Use the 4-sentence formula from modes/_outreach.md
- NEVER use phrases: "I came across your profile", "I hope this finds you well", "I trust this email finds you well"
- Sign-off: "${ME.first}", first name only. Just "${ME.first}" on its own line is fine.
- For type D (founder DMs): mention your strongest shipped project (from cv.md) + that you are open to early-engineer roles
- For type A/B/C: NO ask in the first message
- Confidence: green if hook is verifiable; yellow if hook is somewhat assumed; red if hook is missing/weak

WRITING RULES (CRITICAL):
- NO em dashes anywhere ("—" U+2014). Not one.
- NO en dashes anywhere ("–" U+2013).
- Use periods, commas, colons, or short separate sentences instead.
- Hyphens in compound words ("full-stack", "long-term") are fine.
- Em dashes read as AI-generated. People immediately ignore the message.
`;

console.log(`Drafting ${picked.length} outreach messages...`);

for (const t of picked) {
  const slug = t.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  console.log(`\n--- ${t.name} (${t.company})`);

  let json;
  try {
    const prompt = buildPrompt(t);
    const claudeBin = process.env.CLAUDE_BIN || 'claude';
    const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';
    const cmd = `cd ${REPO} && ${claudeBin} -p --model ${claudeModel} --output-format json ${JSON.stringify(prompt)}`;
    const out = execSync(cmd, { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
    const wrapped = JSON.parse(out);
    const text = wrapped.result || out;
    const stripped = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '').trim();
    json = JSON.parse(stripped);
  } catch (e) {
    console.error(`  failed: ${e.message.slice(0, 200)}`);
    continue;
  }

  // Em/en-dash scrubber (safety net)
  const scrub = s => typeof s === 'string'
    ? s.replace(/ — /g, ', ').replace(/—/g, ',').replace(/(\d)\s*–\s*(\d)/g, '$1-$2').replace(/(\w)\s*–\s*(\w)/g, '$1-$2').replace(/–/g, '-')
    : s;
  json.message = scrub(json.message);
  json.trimmed_300 = scrub(json.trimmed_300);
  json.subject = scrub(json.subject);
  json.notes = scrub(json.notes);

  const emoji = json.confidence === 'green' ? '🟢' : json.confidence === 'yellow' ? '🟡' : '🔴';
  const md = [
    `# Outreach draft — ${t.name} @ ${t.company}`,
    '',
    `- **Type:** ${t.type || 'B'} · **Channel:** ${t.channel || 'linkedin'} · **Confidence:** ${emoji} ${json.confidence}`,
    `- **Profile:** ${t.link || '(no link in target)'}`,
    `- **Hook:** ${t.hook || '(missing)'}`,
    `- **CV connection:** ${t.cv_connection || '(missing)'}`,
    '',
  ];
  if (json.subject) md.push(`**Subject:** ${json.subject}`, '');
  md.push('## Message', '', json.message, '');
  if (json.trimmed_300) md.push('## Trimmed for LinkedIn free (≤300 chars)', '', json.trimmed_300, '');
  if (json.notes) md.push('## Notes', '', json.notes, '');
  writeFileSync(`${OUT_DIR}/${slug}.md`, md.join('\n'), 'utf-8');
  console.log(`  ✓ ${OUT_DIR}/${slug}.md`);
}

// Telegram
try {
  const list = picked.map((t, i) => `${i + 1}. ${t.name} (${t.company})`).join('\n');
  execSync(
    `node ${__dirname}/notify.mjs "💬 <b>Outreach drafts ${today}</b>\\n\\n${picked.length} ready in <code>data/outreach-drafts/${today}/</code>:\\n\\n${list}\\n\\nReview and copy-paste into LinkedIn/X/email."`
  );
} catch {}

console.log(`\n✓ ${picked.length} drafts written to ${OUT_DIR}`);
