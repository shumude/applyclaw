#!/usr/bin/env node
/**
 * app-drafter-llm.mjs — Phase 2 of the application drafter.
 *
 * Reads the queue file written by app-drafter.mjs and pipes each role through
 * `claude -p` to generate:
 *   - tailored cover letter at output/cover-letters/{co}-{date}.md
 *   - per-question answers populated into the queue file
 *
 * Each `claude -p` worker is given:
 *   - The role's URL + title + company
 *   - cv.md
 *   - modes/_profile.md
 *   - data/application-answers.md
 *   - reports/{NNN}-{co}-{date}.md if it exists
 *
 * The worker outputs JSON like:
 *   {
 *     "cover_letter": "...",
 *     "answers": [
 *       { "question": "Why this company?", "answer": "...", "confidence": "green" },
 *       ...
 *     ]
 *   }
 *
 * This script then injects the JSON into the queue file in place of the placeholder.
 *
 * Cost: ~$0.50 per role with Sonnet, so ~$2.50 for 5 candidates.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ME } from './lib/identity.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

const today = new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/New_York' });
const QUEUE = `${REPO}/data/queue/${today}.md`;
const OUT = `${REPO}/output/cover-letters`;

if (!existsSync(QUEUE)) {
  console.log(`No queue file at ${QUEUE} — run app-drafter.mjs first.`);
  process.exit(0);
}
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

const queueText = readFileSync(QUEUE, 'utf-8');

// Parse role headers — "## N. Company — Title" with metadata block
const roleRegex = /## (\d+)\. ([^—]+) — ([^\n]+)\n\n- \*\*URL:\*\* (\S+)/g;
const roles = [];
let m;
while ((m = roleRegex.exec(queueText))) {
  roles.push({
    n: parseInt(m[1], 10),
    company: m[2].trim(),
    title: m[3].trim(),
    url: m[4].trim(),
  });
}

if (roles.length === 0) {
  console.log('No roles parsed from queue.');
  process.exit(0);
}

console.log(`Drafting ${roles.length} roles via claude -p...`);

// Per-role prompt template
const buildPrompt = role => `
You are drafting an application for ${ME.name}.

Role: ${role.title} at ${role.company}
URL: ${role.url}

Read these files for context:
- cv.md (their CV)
- modes/_profile.md (framing, exclusions, stack reality)
- data/application-answers.md (their canonical answers)
- reports/ (any matching company report)

Output ONLY a single JSON object (no prose, no markdown fence) with this exact shape:

{
  "cover_letter": "150-250 words, conversational tone, references one specific thing about ${role.company}",
  "answers": [
    {"question": "Why ${role.company}?", "answer": "...", "confidence": "green|yellow|red"},
    {"question": "Tell us about a project you're proud of", "answer": "...", "confidence": "green"},
    {"question": "Tell us about a time you handled ambiguity", "answer": "...", "confidence": "yellow"},
    {"question": "What's your superpower?", "answer": "...", "confidence": "green"},
    {"question": "Strongly held opinion you've changed your mind about?", "answer": "starter — needs your rewrite", "confidence": "red"}
  ]
}

Rules:
- Use ${ME.first}'s voice from data/application-answers.md as the seed
- Inject ONE specific reference to ${role.company} in the cover letter and Q1
- Confidence rules:
  * green = direct lift from canonical with company swap
  * yellow = canonical + 1-2 company-specific lines
  * red = vibe-sensitive (opinions, narratives) — flag for rewrite
- NEVER mention the company exclusion list in any output
- NEVER claim expertise the CV and modes/_profile.md do not support.
- If you cannot find a specific company reference, set confidence to "yellow" not "green"

WRITING RULES (CRITICAL):
- NO em dashes anywhere ("—" U+2014). Not one. In cover letter or any answer.
- NO en dashes anywhere ("–" U+2013).
- Use periods, commas, colons, parentheses, or two short sentences instead.
- Hyphens in compound words like "full-stack" are fine.
- This is non-negotiable. Em dashes read as AI-generated and get the application rejected.
`;

// Em/en-dash scrubber (safety net)
function scrubDashes(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/ — /g, ', ')
    .replace(/—/g, ',')
    .replace(/(\d)\s*–\s*(\d)/g, '$1-$2')
    .replace(/(\w)\s*–\s*(\w)/g, '$1-$2')
    .replace(/–/g, '-');
}

// Process each role
let updatedText = queueText;
for (const role of roles) {
  const slug = role.company.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  console.log(`\n--- Drafting #${role.n}: ${role.company} — ${role.title}`);

  let json;
  try {
    const prompt = buildPrompt(role);
    const claudeBin = process.env.CLAUDE_BIN || 'claude';
    const claudeModel = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';
    const cmd = `cd ${REPO} && ${claudeBin} -p --model ${claudeModel} --output-format json ${JSON.stringify(prompt)}`;
    const out = execSync(cmd, { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
    // claude -p with --output-format json returns wrapping JSON; the actual content is in .result
    const wrapped = JSON.parse(out);
    const text = wrapped.result || wrapped.content?.[0]?.text || out;
    // strip any markdown fence
    const stripped = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '').trim();
    json = JSON.parse(stripped);
  } catch (e) {
    console.error(`  failed: ${e.message.slice(0, 200)}`);
    continue;
  }

  // Scrub em/en dashes (safety net)
  json.cover_letter = scrubDashes(json.cover_letter);
  json.answers = (json.answers || []).map(a => ({ ...a, answer: scrubDashes(a.answer), question: scrubDashes(a.question) }));

  // Write cover letter
  const coverPath = `${OUT}/${slug}-${today}.md`;
  writeFileSync(coverPath, `# Cover letter, ${role.company}, ${role.title}\n\n${json.cover_letter}\n`, 'utf-8');
  console.log(`  ✓ cover letter → ${coverPath}`);

  // Replace placeholder block in queue
  const placeholderRegex = new RegExp(
    `(## ${role.n}\\. ${role.company.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')} — [^\\n]+[\\s\\S]*?### Drafted answers\\n\\n)([\\s\\S]*?)(?=\\n---\\n)`,
    'm'
  );
  const answerBlock = json.answers.map(a => {
    const emoji = a.confidence === 'green' ? '🟢' : a.confidence === 'yellow' ? '🟡' : '🔴';
    return `**${emoji} ${a.question}**\n\n> ${a.answer.replace(/\n/g, '\n> ')}\n`;
  }).join('\n');
  const newBlock = `**Cover letter:** [\`${coverPath.replace(REPO + '/', '')}\`](${coverPath.replace(REPO + '/', '')})\n\n${answerBlock}\n`;
  updatedText = updatedText.replace(placeholderRegex, `$1${newBlock}`);
  console.log(`  ✓ answers (${json.answers.length})`);
}

writeFileSync(QUEUE, updatedText, 'utf-8');
console.log(`\n✓ Queue updated: ${QUEUE}`);

// Telegram
try {
  execSync(
    `node ${__dirname}/notify.mjs "✏️ <b>Drafts ready</b>\\n\\n${roles.length} application drafts populated in <code>data/queue/${today}.md</code>. Cover letters in <code>output/cover-letters/</code>."`,
    { stdio: 'inherit' }
  );
} catch (e) {}
