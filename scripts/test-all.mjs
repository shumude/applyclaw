#!/usr/bin/env node

/**
 * scripts/test-all.mjs — Comprehensive test suite for applyclaw
 *
 * Run before merging any PR or pushing changes.
 * Tests: syntax, scripts, dashboard, data contract, leaks (paths/keys), modes.
 *
 * Usage:
 *   node scripts/test-all.mjs           # Run all tests
 *   node scripts/test-all.mjs --quick   # Skip dashboard build (faster)
 */

import { execSync, execFileSync } from 'child_process';
import { readFileSync, existsSync, readdirSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const QUICK = process.argv.includes('--quick');

let passed = 0;
let failed = 0;
let warnings = 0;

function pass(msg) { console.log(`  ✅ ${msg}`); passed++; }
function fail(msg) { console.log(`  ❌ ${msg}`); failed++; }
function warn(msg) { console.log(`  ⚠️  ${msg}`); warnings++; }

function run(cmd, args = [], opts = {}) {
  try {
    if (Array.isArray(args) && args.length > 0) {
      return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf-8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'], ...opts }).trim();
    }
    return execSync(cmd, { cwd: ROOT, encoding: 'utf-8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'], ...opts }).trim();
  } catch (e) {
    return null;
  }
}

function fileExists(path) { return existsSync(join(ROOT, path)); }
function readFile(path) { return readFileSync(join(ROOT, path), 'utf-8'); }

console.log('\n🧪 applyclaw test suite\n');

// ── 1. SYNTAX CHECKS ────────────────────────────────────────────

console.log('1. Syntax checks');

// Every .mjs under scripts/ (including scripts/lib/) and ui/.
const mjsFiles = [];
for (const dir of ['scripts', 'scripts/lib', 'ui']) {
  if (!fileExists(dir)) continue;
  for (const f of readdirSync(join(ROOT, dir))) {
    if (f.endsWith('.mjs')) mjsFiles.push(`${dir}/${f}`);
  }
}
for (const f of mjsFiles) {
  const result = run('node', ['--check', f]);
  if (result !== null) {
    pass(`${f} syntax OK`);
  } else {
    fail(`${f} has syntax errors`);
  }
}

// ── 2. SCRIPT EXECUTION ─────────────────────────────────────────

console.log('\n2. Script execution (graceful on empty data)');

const scripts = [
  { name: 'scripts/cv-sync-check.mjs', expectExit: 1, allowFail: true }, // fails without cv.md (normal in repo)
  { name: 'scripts/verify-pipeline.mjs', expectExit: 0 },
  { name: 'scripts/normalize-statuses.mjs', expectExit: 0 },
  { name: 'scripts/dedup-tracker.mjs', expectExit: 0 },
  { name: 'scripts/merge-tracker.mjs', expectExit: 0 },
];

for (const { name, allowFail } of scripts) {
  const result = run('node', name.split(' '), { stdio: ['pipe', 'pipe', 'pipe'] });
  if (result !== null) {
    pass(`${name} runs OK`);
  } else if (allowFail) {
    warn(`${name} exited with error (expected without user data)`);
  } else {
    fail(`${name} crashed`);
  }
}

// ── 3. LIVENESS CLASSIFICATION ──────────────────────────────────

console.log('\n3. Liveness classification');

try {
  const { classifyLiveness } = await import(pathToFileURL(join(ROOT, 'scripts', 'liveness-core.mjs')).href);

  const expiredChromeApply = classifyLiveness({
    finalUrl: 'https://example.com/jobs/closed-role',
    bodyText: 'Company Careers\nApply\nThe job you are looking for is no longer open.',
    applyControls: [],
  });
  if (expiredChromeApply.result === 'expired') {
    pass('Expired pages are not revived by nav/footer "Apply" text');
  } else {
    fail(`Expired page misclassified as ${expiredChromeApply.result}`);
  }

  const activeWorkdayPage = classifyLiveness({
    finalUrl: 'https://example.workday.com/job/123',
    bodyText: [
      '663 JOBS FOUND',
      'Senior AI Engineer',
      'Join our applied AI team to ship production systems, partner with customers, and own delivery across evaluation, deployment, and reliability.',
    ].join('\n'),
    applyControls: ['Apply for this Job'],
  });
  if (activeWorkdayPage.result === 'active') {
    pass('Visible apply controls still keep real job pages active');
  } else {
    fail(`Active job page misclassified as ${activeWorkdayPage.result}`);
  }
} catch (e) {
  fail(`Liveness classification tests crashed: ${e.message}`);
}

// ── 4. DASHBOARD BUILD ──────────────────────────────────────────

if (!QUICK && run('go', ['version']) === null) {
  console.log('\n4. Dashboard build (skipped: Go not installed)');
} else if (!QUICK) {
  console.log('\n4. Dashboard build');
  const goBuild = run('cd dashboard && go build -o /tmp/applyclaw-dashboard-test . 2>&1');
  if (goBuild !== null) {
    pass('Dashboard compiles');
  } else {
    fail('Dashboard build failed');
  }
} else {
  console.log('\n4. Dashboard build (skipped --quick)');
}

// ── 5. DATA CONTRACT ────────────────────────────────────────────

console.log('\n5. Data contract validation');

// Check system files exist
const systemFiles = [
  'CLAUDE.md', 'package.json', 'docs/DATA_CONTRACT.md', '.env.example',
  'docs/CONTRIBUTING.md', 'docs/CODE_OF_CONDUCT.md', 'docs/LEGAL_DISCLAIMER.md',
  'docs/examples/README.md', 'scripts/ops/applyclaw-ui.service',
  'templates/fonts/dm-sans-latin.woff2', 'templates/fonts/space-grotesk-latin.woff2',
  'scripts/generate-pdf.mjs', 'scripts/scan.mjs', 'scripts/merge-tracker.mjs', 'scripts/liveness-core.mjs',
  'modes/_shared.md', 'modes/_profile.template.md',
  'modes/oferta.md', 'modes/pdf.md', 'modes/scan.md',
  'templates/states.yml', 'templates/cv-template.html',
  '.claude/skills/applyclaw/SKILL.md',
];

for (const f of systemFiles) {
  if (fileExists(f)) {
    pass(`System file exists: ${f}`);
  } else {
    fail(`Missing system file: ${f}`);
  }
}

// Check user files are NOT tracked (gitignored)
const userFiles = [
  'config/profile.yml', 'modes/_profile.md', 'portals.yml',
];
for (const f of userFiles) {
  const tracked = run('git', ['ls-files', f]);
  if (tracked === '') {
    pass(`User file gitignored: ${f}`);
  } else if (tracked === null) {
    pass(`User file gitignored: ${f}`);
  } else {
    fail(`User file IS tracked (should be gitignored): ${f}`);
  }
}

// ── 6. PERSONAL DATA / SECRET LEAK CHECK ────────────────────────

console.log('\n6. Personal data and secret leak check');

// Generic checks only: nothing here embeds anyone's personal data.
// Scans tracked files (git grep) so untracked scratch and gitignored data
// cannot trigger false positives. Outside a git checkout this is skipped.
const scanExtensions = ['md', 'yml', 'html', 'mjs', 'sh', 'go', 'json', 'service', 'toml'];
const grepPathspec = scanExtensions.map(e => `'*.${e}'`).join(' ');
const inGit = run('git rev-parse --is-inside-work-tree') === 'true';

const leakChecks = [
  // Absolute home-directory paths of a specific user. Placeholders such as
  // YOUR_USER, <user>, $HOME and ~ are fine.
  { label: 'absolute /Users/<name>/ path', re: '/Users/[A-Za-z0-9._-]+/', allow: /^\/Users\/(YOUR_USER|USER|USERNAME|you|me)\/$/ },
  { label: 'absolute /home/<name>/ path', re: '/home/[A-Za-z0-9._-]+/', allow: /^\/home\/(YOUR_USER|USER|USERNAME|you|me)\/$/ },
  { label: 'private key block', re: '-----BEGIN [A-Z ]*PRIVATE KEY-----', redact: true },
  { label: 'API-key-looking token', re: '(sk-ant-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[abp]-[0-9A-Za-z-]{20,}|ghp_[A-Za-z0-9]{30,}|key-[0-9a-f]{32})', redact: true },
  { label: 'Telegram bot token', re: '[0-9]{8,10}:[A-Za-z0-9_-]{35}', redact: true },
];

if (!inGit) {
  warn('Not a git checkout; leak check skipped');
} else {
  let leakFound = false;
  for (const { label, re, allow, redact } of leakChecks) {
    // -o prints only the matched text, so each match is judged on its own.
    const result = run(`git grep -noE "${re}" -- ${grepPathspec} ':!scripts/test-all.mjs' 2>/dev/null`);
    if (!result) continue;
    for (const line of result.split('\n').filter(Boolean)) {
      const [file, lineNo, ...rest] = line.split(':');
      const match = rest.join(':');
      if (allow && allow.test(match)) continue;
      fail(redact ? `${label}: ${file}:${lineNo}` : `${label}: ${file}:${lineNo} ${match.slice(0, 80)}`);
      leakFound = true;
    }
  }
  if (!leakFound) {
    pass('No absolute user paths, keys, or tokens in tracked files');
  }
}

// ── 7. MODE FILE INTEGRITY ──────────────────────────────────────

console.log('\n7. Mode file integrity');

const expectedModes = [
  '_shared.md', '_profile.template.md', 'oferta.md', 'pdf.md', 'scan.md',
  'batch.md', 'apply.md', 'auto-pipeline.md', 'contacto.md', 'deep.md',
  'ofertas.md', 'pipeline.md', 'project.md', 'tracker.md', 'training.md',
];

for (const mode of expectedModes) {
  if (fileExists(`modes/${mode}`)) {
    pass(`Mode exists: ${mode}`);
  } else {
    fail(`Missing mode: ${mode}`);
  }
}

// Check _shared.md references _profile.md
const shared = readFile('modes/_shared.md');
if (shared.includes('_profile.md')) {
  pass('_shared.md references _profile.md');
} else {
  fail('_shared.md does NOT reference _profile.md');
}

// ── 8. CLAUDE.md INTEGRITY ──────────────────────────────────────

console.log('\n8. CLAUDE.md integrity');

const claude = readFile('CLAUDE.md');
const requiredSections = [
  'Data Contract', 'Ethical Use',
  'Offer Verification', 'Canonical States', 'TSV Format',
  'First Run', 'Onboarding',
];

for (const section of requiredSections) {
  if (claude.includes(section)) {
    pass(`CLAUDE.md has section: ${section}`);
  } else {
    fail(`CLAUDE.md missing section: ${section}`);
  }
}

// ── 9. VERSION (package.json) ───────────────────────────────────

console.log('\n9. Version');

try {
  const version = JSON.parse(readFile('package.json')).version;
  if (/^\d+\.\d+\.\d+$/.test(version)) {
    pass(`package.json version is valid semver: ${version}`);
  } else {
    fail(`package.json version is not valid semver: "${version}"`);
  }
} catch (e) {
  fail(`package.json unreadable: ${e.message}`);
}

if (!fileExists('VERSION')) {
  pass('No stray VERSION file (package.json is the single source)');
} else {
  warn('VERSION file exists at root; package.json carries the version');
}

// ── SUMMARY ─────────────────────────────────────────────────────

console.log('\n' + '='.repeat(50));
console.log(`📊 Results: ${passed} passed, ${failed} failed, ${warnings} warnings`);

if (failed > 0) {
  console.log('🔴 TESTS FAILED — do NOT push/merge until fixed\n');
  process.exit(1);
} else if (warnings > 0) {
  console.log('🟡 Tests passed with warnings — review before pushing\n');
  process.exit(0);
} else {
  console.log('🟢 All tests passed — safe to push/merge\n');
  process.exit(0);
}
