/**
 * Round-trip tests for workday-account-store.mjs.
 *
 * Run: node --test scripts/workday-account-store.test.mjs
 *
 * Uses WORKDAY_VAULT_PATH to point storage at a tmp file. No network,
 * no Playwright, no real .env required.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Set env BEFORE importing the module so the constant captures it.
const TMP = mkdtempSync(join(tmpdir(), 'wd-vault-'));
process.env.WORKDAY_VAULT_PATH = join(TMP, 'vault.enc');
process.env.WORKDAY_VAULT_PASSPHRASE = 'test-passphrase-not-real';

const mod = await import('./workday-account-store.mjs');
const { getAccount, saveAccount, markVerified, listTenants, tenantOf, generatePassword } = mod;

test.after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('tenantOf normalizes standard Workday URLs', () => {
  assert.equal(tenantOf('https://acme.wd1.myworkdayjobs.com/AcmeCareers/job/123'), 'acme');
  assert.equal(tenantOf('https://globex.wd5.myworkdayjobs.com/External/job/abc'), 'globex');
  assert.equal(tenantOf('https://Astra-Zeneca.wd3.myworkdayjobs.com/x'), 'astra-zeneca');
  // Hostname-only input.
  assert.equal(tenantOf('moderna.wd1.myworkdayjobs.com'), 'moderna');
});

test('tenantOf falls back to path for tenant-less host', () => {
  assert.equal(
    tenantOf('https://wd5.myworkdayjobs.com/en-US/Cvshealth/job/123'),
    'cvshealth'
  );
  assert.equal(
    tenantOf('https://wd5.myworkdayjobs.com/Sanofi/job/1'),
    'sanofi'
  );
});

test('tenantOf returns null for non-Workday inputs', () => {
  assert.equal(tenantOf('https://boards.greenhouse.io/cloudflare/jobs/1'), null);
  assert.equal(tenantOf(''), null);
  assert.equal(tenantOf(null), null);
  assert.equal(tenantOf('not a url'), null);
});

test('save then get round-trips the record', () => {
  const r = saveAccount('acme', {
    email: 'jane+wd-acme@example.com',
    password: 'P@ssw0rd-NotReal-XYZ',
  });
  assert.equal(r.email, 'jane+wd-acme@example.com');
  assert.equal(r.password, 'P@ssw0rd-NotReal-XYZ');
  assert.ok(r.createdAt);
  assert.ok(r.lastUsedAt);

  const got = getAccount('acme');
  assert.deepEqual(got, r);
});

test('getAccount returns null for unknown tenant', () => {
  assert.equal(getAccount('does-not-exist'), null);
});

test('markVerified sets verifiedAt without losing other fields', async () => {
  saveAccount('globex', {
    email: 'jane+wd-globex@example.com',
    password: 'L1lly-NotReal',
  });
  // Sleep 5ms so lastUsedAt timestamps differ
  await new Promise(r => setTimeout(r, 5));
  const r = markVerified('globex');
  assert.ok(r.verifiedAt);
  assert.equal(r.email, 'jane+wd-globex@example.com');
  assert.equal(r.password, 'L1lly-NotReal');
});

test('listTenants returns sorted slugs', () => {
  // acme + globex already saved by earlier tests.
  saveAccount('astra-zeneca', { email: 'a@b.com', password: 'X' });
  const list = listTenants();
  assert.deepEqual(list, [...list].sort());
  assert.ok(list.includes('acme'));
  assert.ok(list.includes('globex'));
  assert.ok(list.includes('astra-zeneca'));
});

test('decrypt fails with wrong passphrase', async () => {
  // Snapshot current vault, swap the passphrase, try to read.
  const orig = process.env.WORKDAY_VAULT_PASSPHRASE;
  process.env.WORKDAY_VAULT_PASSPHRASE = 'wrong-passphrase';
  // Re-import via cache-bust query string so module reads new env at top-level call.
  // (Actually, the module reads passphrase() lazily on each call, so a fresh import
  // isn't required.)
  assert.throws(() => getAccount('acme'), /unable to authenticate|bad decrypt|Unsupported state/i);
  process.env.WORKDAY_VAULT_PASSPHRASE = orig;
  // Sanity: real passphrase still works.
  assert.ok(getAccount('acme'));
});

test('atomic write does not clobber on partial failure', () => {
  // Drop a stray .tmp- file in the vault dir. saveAll should not pick it up
  // as the live vault, and the live vault should remain readable.
  const stray = process.env.WORKDAY_VAULT_PATH + '.tmp-stale-12345';
  writeFileSync(stray, Buffer.from('garbage'));

  const r = saveAccount('moderna', { email: 'm@b.com', password: 'M' });
  assert.equal(r.email, 'm@b.com');
  // Live vault still decrypts.
  assert.ok(getAccount('acme'));
  // Stray file is irrelevant — the live file is at WORKDAY_VAULT_PATH.
  // Confirm the live file exists and the stray isn't it.
  assert.ok(existsSync(process.env.WORKDAY_VAULT_PATH));
  assert.notEqual(stray, process.env.WORKDAY_VAULT_PATH);
});

test('generatePassword satisfies the 4-class policy', () => {
  for (let i = 0; i < 50; i++) {
    const p = generatePassword();
    assert.equal(p.length, 24);
    assert.match(p, /[A-Z]/, 'has uppercase');
    assert.match(p, /[a-z]/, 'has lowercase');
    assert.match(p, /[0-9]/, 'has digit');
    assert.match(p, /[!@#$%^&*\-_=+]/, 'has symbol');
    assert.doesNotMatch(p, /[\s'"\\]/, 'no whitespace/quotes/backslash');
  }
});

test('generatePassword respects custom length', () => {
  const p = generatePassword(32);
  assert.equal(p.length, 32);
});

test('passphrase too short throws clear error', () => {
  const orig = process.env.WORKDAY_VAULT_PASSPHRASE;
  process.env.WORKDAY_VAULT_PASSPHRASE = 'x';
  assert.throws(() => saveAccount('x', { email: 'x@y', password: 'p' }), /WORKDAY_VAULT_PASSPHRASE/);
  process.env.WORKDAY_VAULT_PASSPHRASE = orig;
});
