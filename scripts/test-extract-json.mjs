#!/usr/bin/env node
/**
 * Test harness for the JSON-extractor used in fetch-page.mjs and triage.mjs.
 * Tests every realistic and adversarial output Haiku/Sonnet might produce.
 * Run: node scripts/test-extract-json.mjs
 */

// Inline copy of the extractor under test (matches fetch-page.mjs).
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

// Realistic test corpus. `expect`: "ok" expects parse success with the
// fields listed; "fail" expects null or no parse; "salvage" means
// extractor finds nothing and caller's plain-text fallback should kick in.
const TESTS = [
  // ── Happy paths ──
  {
    name: 'plain JSON, no surroundings',
    input: '{"title":"Engineer","jd_body":"Test","posted_at":"2026-04-30"}',
    expect: { ok: true, fields: { title: 'Engineer', jd_body: 'Test', posted_at: '2026-04-30' } },
  },
  {
    name: 'minified single-line JSON',
    input: '{"title":"X","jd_body":"Y","posted_at":""}',
    expect: { ok: true, fields: { title: 'X', jd_body: 'Y', posted_at: '' } },
  },
  {
    name: 'pretty-printed multi-line JSON',
    input: `{
  "title": "Senior Eng",
  "jd_body": "Build cool stuff",
  "posted_at": "2026-04-29"
}`,
    expect: { ok: true, fields: { title: 'Senior Eng', jd_body: 'Build cool stuff', posted_at: '2026-04-29' } },
  },

  // ── Preamble cases (Haiku adding "Sure!" / "Here is the JSON:") ──
  {
    name: 'short preamble',
    input: 'Sure! {"title":"E","jd_body":"D","posted_at":""}',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },
  {
    name: 'long preamble with line break',
    input: 'I\'ve read the page. Here is the extracted information:\n\n{"title":"E","jd_body":"D","posted_at":"2026-04-30"}',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D', posted_at: '2026-04-30' } },
  },
  {
    name: 'preamble using "Absolutely"',
    input: 'Absolutely, here it is: {"title":"E","jd_body":"D"}',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },

  // ── Code-fence wrappers ──
  {
    name: 'fenced ```json',
    input: '```json\n{"title":"E","jd_body":"D"}\n```',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },
  {
    name: 'fenced bare ```',
    input: '```\n{"title":"E","jd_body":"D"}\n```',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },
  {
    name: 'preamble + fenced',
    input: 'Here is the result:\n\n```json\n{"title":"E","jd_body":"D"}\n```',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },

  // ── Nested objects inside string fields ──
  {
    name: 'literal { in jd_body string',
    input: '{"title":"E","jd_body":"Tech stack: {Python, Node, React}"}',
    expect: { ok: true, fields: { title: 'E', jd_body: 'Tech stack: {Python, Node, React}' } },
  },
  {
    name: 'multiple { } pairs in jd_body',
    input: '{"title":"E","jd_body":"Day 1: {orientation}. Day 2: {coding}. Day 3: {{deep work}}"}',
    expect: { ok: true, fields: { jd_body: 'Day 1: {orientation}. Day 2: {coding}. Day 3: {{deep work}}' } },
  },
  {
    name: 'preamble + nested + complete',
    input: 'Here it is: {"jd_body":"Stack: {Python}","title":"E","posted_at":"2026-04-30"}',
    expect: { ok: true, fields: { jd_body: 'Stack: {Python}', title: 'E', posted_at: '2026-04-30' } },
  },

  // ── Escaped quotes in fields ──
  {
    name: 'escaped quotes inside jd_body',
    input: '{"title":"E","jd_body":"They said \\"hello\\" to the team"}',
    expect: { ok: true, fields: { jd_body: 'They said "hello" to the team' } },
  },
  {
    name: 'escaped backslash + quote',
    input: '{"title":"E","jd_body":"path: C:\\\\Users\\\\test"}',
    expect: { ok: true, fields: { jd_body: 'path: C:\\Users\\test' } },
  },

  // ── Unicode / emoji ──
  {
    name: 'emoji in fields',
    input: '{"title":"AI Engineer 🤖","jd_body":"Build stuff 🚀"}',
    expect: { ok: true, fields: { title: 'AI Engineer 🤖', jd_body: 'Build stuff 🚀' } },
  },
  {
    name: 'em dash + non-ascii',
    input: '{"title":"Engineer — AI/ML","jd_body":"Café résumé naïve"}',
    expect: { ok: true, fields: { title: 'Engineer — AI/ML', jd_body: 'Café résumé naïve' } },
  },

  // ── Trailing content after the JSON ──
  {
    name: 'trailing prose',
    input: '{"title":"E","jd_body":"D"} Hope this helps!',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },
  {
    name: 'preamble + JSON + trailing',
    input: 'Here: {"title":"E","jd_body":"D"} Let me know if you need more.',
    expect: { ok: true, fields: { title: 'E', jd_body: 'D' } },
  },

  // ── Empty / falsy fields ──
  {
    name: 'all empty strings',
    input: '{"title":"","jd_body":"","posted_at":""}',
    expect: { ok: true, fields: { title: '', jd_body: '', posted_at: '' } },
  },
  {
    name: 'NO_DESCRIPTION_FOUND sentinel',
    input: '{"title":"","jd_body":"NO_DESCRIPTION_FOUND","posted_at":""}',
    expect: { ok: true, fields: { jd_body: 'NO_DESCRIPTION_FOUND' } },
  },

  // ── Adversarial cases (should fail gracefully, not crash) ──
  {
    name: 'no JSON at all (pure prose)',
    input: 'I cannot find a description on this page.',
    expect: { ok: false },  // extractor returns null; salvage path takes over
  },
  {
    name: 'unbalanced — missing close brace',
    input: '{"title":"E","jd_body":"D"',
    expect: { ok: false },
  },
  {
    name: 'unbalanced — missing open brace',
    input: '"title":"E","jd_body":"D"}',
    expect: { ok: false },
  },
  {
    name: 'opens but never closes',
    input: '{ this looks like JSON but never closes',
    expect: { ok: false },
  },
  {
    name: 'multiple separate JSON objects (takes first)',
    input: '{"a":1} {"b":2}',
    expect: { ok: true, fields: { /* should be {"a":1}, not {"b":2} */ } },
    extra: parsed => parsed.a === 1 && parsed.b === undefined,
  },
  {
    name: 'JSON with comment before (fails strict, salvage handles)',
    input: '// note\n{"title":"E"}',
    expect: { ok: true, fields: { title: 'E' } },
  },
  {
    name: 'curly brace inside escaped-quote string',
    input: '{"jd_body":"They said \\"close the {form}\\" to me","title":"E"}',
    expect: { ok: true, fields: { jd_body: 'They said "close the {form}" to me', title: 'E' } },
  },

  // ── Realistic Sonnet/Haiku failure modes ──
  {
    name: 'Haiku acknowledges instead of returning JSON',
    input: 'Done. Returned the JSON object as requested.',
    expect: { ok: false },
  },
  {
    name: 'Haiku invents a different schema',
    input: '{"description":"the real JD","date":"2026-04-30","role":"Engineer"}',
    expect: { ok: true, fields: {} },  // parses but our fields are empty
    extra: parsed => parsed.description === 'the real JD',
  },
  {
    name: 'Haiku adds an "items" wrapper (triage-style)',
    input: '{"items":[{"title":"E","jd_body":"D"}]}',
    expect: { ok: true, fields: {} },
    extra: parsed => Array.isArray(parsed.items) && parsed.items[0].title === 'E',
  },

  // ── Whitespace / tab / newline edge cases ──
  {
    name: 'leading whitespace + tabs',
    input: '\t\t   \n{"title":"E","jd_body":"D"}',
    expect: { ok: true, fields: { title: 'E' } },
  },
  {
    name: 'extra newlines inside the JSON values',
    input: '{"title":"E","jd_body":"line1\\nline2\\nline3"}',
    expect: { ok: true, fields: { jd_body: 'line1\nline2\nline3' } },
  },

  // ── Date validation (separate concern but exercised together) ──
  {
    name: 'malformed posted_at gets rejected upstream',
    input: '{"title":"E","jd_body":"D","posted_at":"posted today"}',
    expect: { ok: true, fields: { posted_at: 'posted today' } },
    // Note: validation happens in the caller, not extractor. Extractor just
    // returns whatever string was there. The caller's /^\d{4}-\d{2}-\d{2}$/
    // check rejects this.
  },
];

let pass = 0, fail = 0;
const failures = [];

for (const t of TESTS) {
  const obj = extractJsonObject(t.input);
  let parsed = null;
  if (obj) { try { parsed = JSON.parse(obj); } catch {} }

  const actuallyOk = parsed !== null;
  const expectedOk = t.expect.ok;

  let ok = actuallyOk === expectedOk;
  // If expecting fields, verify they match
  if (ok && expectedOk && t.expect.fields) {
    for (const [k, v] of Object.entries(t.expect.fields)) {
      if (parsed[k] !== v) { ok = false; break; }
    }
  }
  // If extra predicate provided
  if (ok && t.extra && parsed) {
    if (!t.extra(parsed)) ok = false;
  }

  if (ok) {
    pass++;
    console.log(`✓ ${t.name}`);
  } else {
    fail++;
    failures.push({ name: t.name, expected: t.expect, parsed });
    console.log(`✗ ${t.name}`);
    console.log(`    input:  ${JSON.stringify(t.input).slice(0, 120)}`);
    console.log(`    parsed: ${parsed === null ? 'null' : JSON.stringify(parsed).slice(0, 120)}`);
    console.log(`    expect: ok=${expectedOk}${t.expect.fields ? ' fields=' + JSON.stringify(t.expect.fields).slice(0, 80) : ''}`);
  }
}

console.log(`\n${pass}/${pass + fail} passed`);
if (fail > 0) process.exit(1);
