/**
 * identity.mjs — single source of who the pipeline is acting for.
 *
 * Everything personal comes from config/profile.yml (gitignored) or .env.
 * Scripts interpolate these values into prompts instead of hardcoding a name.
 *
 * Env overrides:
 *   OUTREACH_FROM      From: address for outreach email (default hello@$MAILGUN_DOMAIN)
 *   OUTREACH_REPLY_TO  Reply-To: address (default candidate.email)
 *   UI_PUBLIC_URL      Base URL of the review UI used in notifications
 */
import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Minimal .env loader (same semantics as ui/server.mjs): never overrides
// variables already present in the environment.
const envPath = `${REPO}/.env`;
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  }
}

let profile = {};
try {
  profile = yaml.load(readFileSync(`${REPO}/config/profile.yml`, 'utf-8')) || {};
} catch {
  // Not configured yet — fall through to placeholders so prompts still build.
}

const c = profile.candidate || {};
const withScheme = (u) => (!u ? '' : /^https?:\/\//.test(u) ? u : `https://${u}`);
const name = c.full_name || 'the candidate';

export const ME = {
  name,
  first: c.full_name ? c.full_name.trim().split(/\s+/)[0] : 'the candidate',
  email: c.email || '',
  phone: c.phone || '',
  location: c.location || '',
  linkedin: withScheme(c.linkedin),
  github: withScheme(c.github),
  headline: (profile.narrative && profile.narrative.headline) || 'job seeker',
  workAuth: (profile.location && profile.location.visa_status) || '',
};

export const OUTREACH_FROM =
  process.env.OUTREACH_FROM ||
  (process.env.MAILGUN_DOMAIN ? `hello@${process.env.MAILGUN_DOMAIN}` : '');
export const OUTREACH_REPLY_TO = process.env.OUTREACH_REPLY_TO || ME.email;
export const UI_PUBLIC_URL = (
  process.env.UI_PUBLIC_URL || `http://localhost:${process.env.UI_PORT || '3000'}`
).replace(/\/$/, '');

// Companies the user never wants surfaced, drafted or contacted. Substring
// match on the lowercased company name. Set in config/profile.yml:
//   preferences:
//     excluded_companies: ["acme corp", "globex"]
export const EXCLUDED_COMPANIES = (
  (profile.preferences && profile.preferences.excluded_companies) || []
).map((s) => String(s).toLowerCase());
