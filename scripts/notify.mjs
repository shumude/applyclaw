#!/usr/bin/env node
/**
 * notify.mjs — Send a Telegram message via the ApplyClaw bot.
 *
 * Reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from .env (in repo root).
 *
 * Usage:
 *   node scripts/notify.mjs "Your message"
 *   echo "piped" | node scripts/notify.mjs
 *   node scripts/notify.mjs --file path/to/message.md
 *
 * Supports HTML formatting (Telegram-flavored):
 *   <b>bold</b> <i>italic</i> <code>mono</code> <a href="url">link</a>
 *
 * Exit codes: 0 OK, 1 missing config, 2 send failed.
 */

import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

// Load .env
const envPath = resolve(REPO_ROOT, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  }
}

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

if (!TOKEN || !CHAT_ID) {
  console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in .env');
  process.exit(1);
}

// Get message
let text;
const args = process.argv.slice(2);
if (args[0] === '--file') {
  text = readFileSync(args[1], 'utf-8');
} else if (args.length > 0) {
  text = args.join(' ');
} else if (!process.stdin.isTTY) {
  // Piped input
  text = readFileSync(0, 'utf-8');
} else {
  console.error('Usage: notify.mjs "message" | --file path | <piped stdin>');
  process.exit(1);
}

// Interpret literal \n / \t escape sequences as real characters.
// Many callers pass strings via the shell where real newlines get mangled;
// they write \\n in source which arrives here as the two characters '\n'.
text = text.replace(/\\n/g, '\n').replace(/\\t/g, '\t');

text = text.trim();
if (!text) {
  console.error('Empty message');
  process.exit(1);
}

// Telegram messages cap at 4096 chars
const MAX = 4000;
const chunks = [];
while (text.length > MAX) {
  // Break at a newline if we can
  let cut = text.lastIndexOf('\n', MAX);
  if (cut < MAX / 2) cut = MAX;
  chunks.push(text.slice(0, cut));
  text = text.slice(cut).trimStart();
}
if (text.length) chunks.push(text);

for (const chunk of chunks) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text: chunk,
      parse_mode: 'HTML',
      disable_web_page_preview: false,
      disable_notification: process.env.NOTIFY_SILENT === '1',
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    console.error(`Telegram error ${res.status}: ${body}`);
    process.exit(2);
  }
}

console.log(`✓ sent ${chunks.length} message(s) (${chunks.reduce((a, c) => a + c.length, 0)} chars)`);
