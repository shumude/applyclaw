/**
 * queue.mjs — File-based FIFO queue for submissions.
 *
 * Item shape:
 *   {
 *     id: <uuid-ish>,
 *     slug: "acme-ml-engineer",
 *     date: "2026-04-28",
 *     company: "Acme",
 *     title: "Machine Learning Engineer",
 *     url: "https://...",
 *     status: "queued" | "submitting" | "waiting-user" | "done" | "failed",
 *     enqueuedAt: ISO,
 *     startedAt: ISO,
 *     finishedAt: ISO,
 *     unknownQuestion: { kind, question, context, raisedAt } | null,
 *       // kind: "unknown_question"     — generic mid-form question, user types an answer
 *       //       "verify_email_manually" — Workday signup pending email verification, user clicks "Resume" after verifying
 *     attempts: number,
 *     lastError: string | null,
 *     resumeRequested: boolean   // set by UI to ask the worker to re-queue a waiting-user item
 *   }
 *
 * Status semantics:
 *   queued       — ready to run, FIFO. Worker picks oldest first.
 *   submitting   — actively being processed by submitter.mjs / workday-submitter.mjs.
 *   waiting-user — paused. unknownQuestion.kind tells the UI what action is needed.
 *                  30-min timeout flips this to failed automatically (see submit-worker).
 *   done         — submitted successfully.
 *   failed       — terminal error. lastError holds the reason.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const QUEUE_PATH = `${REPO}/data/submit-queue.json`;
const LOG_PATH = `${REPO}/data/submission-log.jsonl`;

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function readQueue() {
  if (!existsSync(QUEUE_PATH)) return { version: 1, items: [] };
  return JSON.parse(readFileSync(QUEUE_PATH, 'utf-8'));
}

export function writeQueue(q) {
  writeFileSync(QUEUE_PATH, JSON.stringify(q, null, 2), 'utf-8');
}

export function logEvent(event, extra = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...extra }) + '\n';
  appendFileSync(LOG_PATH, line, 'utf-8');
}

export function enqueue({ slug, date, company, title, url }) {
  const q = readQueue();
  const existing = q.items.find(it => it.slug === slug && it.status !== 'done' && it.status !== 'failed');
  if (existing) return existing;
  const item = {
    id: genId(),
    slug, date, company, title, url,
    status: 'queued',
    enqueuedAt: new Date().toISOString(),
    attempts: 0,
    unknownQuestion: null,
    lastError: null,
  };
  q.items.push(item);
  writeQueue(q);
  logEvent('enqueued', { id: item.id, slug, company });
  return item;
}

export function nextRunnable(q = readQueue()) {
  // FIFO over queued items; also resume waiting-user items if their answer is now saved
  return q.items.find(it => it.status === 'queued') || null;
}

export function updateItem(id, patch) {
  const q = readQueue();
  const i = q.items.findIndex(it => it.id === id);
  if (i < 0) return null;
  q.items[i] = { ...q.items[i], ...patch };
  writeQueue(q);
  return q.items[i];
}

export function findBySlug(slug) {
  return readQueue().items.find(it => it.slug === slug && it.status !== 'done' && it.status !== 'failed');
}

export function recentItems(limit = 20) {
  return readQueue().items.slice(-limit).reverse();
}

export const Q = { readQueue, writeQueue, enqueue, nextRunnable, updateItem, findBySlug, recentItems, logEvent };
