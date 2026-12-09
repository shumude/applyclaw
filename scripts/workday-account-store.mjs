#!/usr/bin/env node
/**
 * workday-account-store.mjs — encrypted per-tenant credential store for Workday.
 *
 * On disk: data/workday-accounts.json.enc (AES-256-GCM, single file, atomic writes).
 * Passphrase: WORKDAY_VAULT_PASSPHRASE in .env. No passphrase, no decrypt.
 *
 * Library use:
 *   import { getAccount, saveAccount, listTenants, tenantOf } from './workday-account-store.mjs';
 *
 * CLI use (for shelling out from a claude -p prompt without exposing the file):
 *   node workday-account-store.mjs --get <tenant>
 *   node workday-account-store.mjs --save <tenant> <email> <password>
 *   node workday-account-store.mjs --mark-verified <tenant>
 *   node workday-account-store.mjs --list
 *   node workday-account-store.mjs --gen-password
 */

import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'fs';
import {
  createCipheriv, createDecipheriv, randomBytes, scryptSync, randomInt,
} from 'crypto';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
// Allow tests to redirect storage. Production code never sets this.
const STORE_PATH = process.env.WORKDAY_VAULT_PATH || `${REPO}/data/workday-accounts.json.enc`;

const KEY_LEN = 32;       // AES-256
const SALT_LEN = 16;
const IV_LEN = 12;        // GCM standard
const TAG_LEN = 16;
const FILE_VERSION = 1;

function passphrase() {
  const p = process.env.WORKDAY_VAULT_PASSPHRASE;
  if (!p || p.length < 8) {
    throw new Error('WORKDAY_VAULT_PASSPHRASE missing or too short (min 8 chars). Set it in .env.');
  }
  return p;
}

function deriveKey(salt) {
  return scryptSync(passphrase(), salt, KEY_LEN);
}

function encrypt(plaintext) {
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = deriveKey(salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([FILE_VERSION]), salt, iv, tag, ct]);
}

function decrypt(buf) {
  if (buf.length < 1 + SALT_LEN + IV_LEN + TAG_LEN) {
    throw new Error('vault file is too short / corrupt');
  }
  const ver = buf[0];
  if (ver !== FILE_VERSION) {
    throw new Error(`unsupported vault file version: ${ver}`);
  }
  let off = 1;
  const salt = buf.subarray(off, off += SALT_LEN);
  const iv = buf.subarray(off, off += IV_LEN);
  const tag = buf.subarray(off, off += TAG_LEN);
  const ct = buf.subarray(off);
  const key = deriveKey(salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf-8');
}

function loadAll() {
  if (!existsSync(STORE_PATH)) return {};
  const enc = readFileSync(STORE_PATH);
  const txt = decrypt(enc);
  const obj = JSON.parse(txt);
  if (!obj || typeof obj !== 'object') return {};
  return obj;
}

function saveAll(obj) {
  mkdirSync(dirname(STORE_PATH), { recursive: true });
  const tmp = STORE_PATH + '.tmp-' + process.pid + '-' + Date.now();
  const enc = encrypt(JSON.stringify(obj));
  writeFileSync(tmp, enc, { mode: 0o600 });
  renameSync(tmp, STORE_PATH);  // atomic on POSIX same-fs
}

/**
 * Normalize a Workday URL or hostname to a stable tenant key.
 *
 * Workday URL shapes:
 *   https://acme.wd1.myworkdayjobs.com/AcmeCareers/job/...
 *   https://globex.wd5.myworkdayjobs.com/External/job/...
 *   https://wd5.myworkdayjobs.com/en-US/External/job/...   (rare, no tenant in subdomain)
 *
 * Returns the tenant slug (e.g. "acme", "globex"). For the rare
 * tenant-less form, returns the path segment after /en-US/ as a fallback.
 */
export function tenantOf(urlOrHost) {
  if (!urlOrHost) return null;
  let host, path = '';
  try {
    const u = new URL(urlOrHost);
    host = u.hostname.toLowerCase();
    path = u.pathname;
  } catch {
    host = String(urlOrHost).toLowerCase();
  }
  // Strip trailing dot, lowercase already done.
  host = host.replace(/\.$/, '');

  // Standard form: <tenant>.wd<N>.myworkdayjobs.com
  const m = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (m) return m[1];

  // Tenant-less form: wd<N>.myworkdayjobs.com — try to recover from path.
  // /en-US/<tenant>/job/... or /<tenant>/job/...
  if (/^wd\d+\.myworkdayjobs\.com$/.test(host)) {
    const segs = path.split('/').filter(Boolean);
    // Drop locale prefix if present (en-US, en, etc).
    if (segs.length && /^[a-z]{2}(-[A-Z]{2})?$/.test(segs[0])) segs.shift();
    if (segs.length) return segs[0].toLowerCase();
  }

  // Anything else: bail. Caller should treat null as "not a Workday URL".
  if (!host.includes('myworkdayjobs.com')) return null;
  return null;
}

export function getAccount(tenant) {
  if (!tenant) return null;
  const all = loadAll();
  return all[tenant] || null;
}

export function saveAccount(tenant, record) {
  if (!tenant) throw new Error('tenant required');
  if (!record || !record.email || !record.password) {
    throw new Error('record must include email and password');
  }
  const all = loadAll();
  const existing = all[tenant] || {};
  all[tenant] = {
    ...existing,
    ...record,
    createdAt: existing.createdAt || record.createdAt || new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  };
  saveAll(all);
  return all[tenant];
}

export function markVerified(tenant) {
  const all = loadAll();
  if (!all[tenant]) throw new Error(`no account for tenant: ${tenant}`);
  all[tenant].verifiedAt = new Date().toISOString();
  all[tenant].lastUsedAt = new Date().toISOString();
  saveAll(all);
  return all[tenant];
}

export function listTenants() {
  return Object.keys(loadAll()).sort();
}

/**
 * Normalize ANY application URL to a stable vault key.
 *
 * For Workday URLs, returns the same tenant key as tenantOf() so the
 * existing per-tenant entries (acme, globex, initech) stay backward-compatible.
 *
 * For non-Workday URLs, returns the registrable hostname (eTLD+1 best-effort,
 * since we don't bundle a PSL — strip leading "www." and obvious "jobs."/
 * "careers." subdomains so that, e.g., careers.amazon.com and amazon.com map
 * to the same key). Examples:
 *   https://www.amazon.jobs/...                  → "amazon.jobs"
 *   https://jobs.ashbyhq.com/lovable/...         → "jobs.ashbyhq.com"
 *   https://job-boards.greenhouse.io/x/jobs/...  → "greenhouse.io"
 *   https://boards.greenhouse.io/x/...           → "greenhouse.io"
 *   https://careers.airbnb.com/positions/...     → "airbnb.com"
 *
 * Note: ATS hosts (greenhouse, ashby, lever) are usually multi-tenant; using
 * the bare ATS host as the key means one shared account across all employers
 * on that ATS, which is intentional — those ATSes work that way IRL too.
 */
export function domainKeyOf(urlOrHost) {
  if (!urlOrHost) return null;
  // First try the Workday tenant extractor for backward compat.
  const t = tenantOf(urlOrHost);
  if (t) return t;

  let host;
  try { host = new URL(urlOrHost).hostname.toLowerCase(); }
  catch { host = String(urlOrHost).toLowerCase(); }
  host = host.replace(/\.$/, '').replace(/^www\./, '');

  // Strip common job-portal subdomains so different careers entrypoints for
  // the same employer share a vault entry.
  host = host.replace(/^(jobs|careers|job-boards|boards|apply|work)\./, '');

  // For known multi-tenant ATSes, collapse to the bare ATS host. Otherwise
  // keep the (subdomain-stripped) host as-is.
  const ATS_HOSTS = ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'workable.com', 'jobvite.com', 'smartrecruiters.com'];
  for (const ats of ATS_HOSTS) {
    if (host === ats || host.endsWith('.' + ats)) return ats;
  }
  return host;
}

/**
 * Generate a password Workday will accept. Workday's published policy varies
 * per tenant but the common floor is 8+ chars with at least one upper, lower,
 * digit, and symbol. We use 24 chars from a curated alphabet that excludes
 * characters that tend to break form validators (quotes, backslash, space).
 */
export function generatePassword(len = 24) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digit = '23456789';
  const sym = '!@#$%^&*-_=+';
  const all = upper + lower + digit + sym;
  // Guarantee at least one of each class.
  const required = [
    upper[randomInt(0, upper.length)],
    lower[randomInt(0, lower.length)],
    digit[randomInt(0, digit.length)],
    sym[randomInt(0, sym.length)],
  ];
  const rest = Array.from({ length: Math.max(0, len - required.length) },
    () => all[randomInt(0, all.length)]);
  // Fisher-Yates shuffle so the required chars aren't always at the front.
  const arr = [...required, ...rest];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function isMain() {
  return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  const [, , cmd, ...rest] = process.argv;
  try {
    switch (cmd) {
      case '--get': {
        const tenant = rest[0];
        if (!tenant) { console.error('usage: --get <tenant>'); process.exit(2); }
        const a = getAccount(tenant);
        if (!a) { console.log('null'); process.exit(0); }
        console.log(JSON.stringify(a));
        break;
      }
      case '--save': {
        const [tenant, email, password] = rest;
        if (!tenant || !email || !password) {
          console.error('usage: --save <tenant> <email> <password>');
          process.exit(2);
        }
        const r = saveAccount(tenant, { email, password });
        console.log(JSON.stringify(r));
        break;
      }
      case '--mark-verified': {
        const tenant = rest[0];
        if (!tenant) { console.error('usage: --mark-verified <tenant>'); process.exit(2); }
        const r = markVerified(tenant);
        console.log(JSON.stringify(r));
        break;
      }
      case '--list': {
        console.log(JSON.stringify(listTenants()));
        break;
      }
      case '--key-of': {
        const url = rest[0];
        if (!url) { console.error('usage: --key-of <url>'); process.exit(2); }
        const k = domainKeyOf(url);
        if (!k) { console.log('null'); process.exit(0); }
        console.log(k);
        break;
      }
      case '--gen-password': {
        console.log(generatePassword());
        break;
      }
      case '--tenant-of': {
        const u = rest[0];
        if (!u) { console.error('usage: --tenant-of <url>'); process.exit(2); }
        console.log(tenantOf(u) || '');
        break;
      }
      default:
        console.error('commands: --get | --save | --mark-verified | --list | --gen-password | --tenant-of');
        process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
