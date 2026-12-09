#!/usr/bin/env node
/**
 * submit-worker.mjs — Long-running worker that processes the submit queue.
 *
 * Polls data/submit-queue.json every POLL_MS for queued items.
 * Runs them through submitter.mjs one at a time (sequential, FIFO).
 * Also handles waiting-user resumption when the answer comes back.
 *
 * Run as a systemd user service (applyclaw-submit-worker.service).
 */

import { spawn, execSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { Q, logEvent } from './queue.mjs';
import { activeHolder } from './profile-lock.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const POLL_MS = 2000;
const WAITING_USER_TIMEOUT_MS = 30 * 60 * 1000;  // 30 min
// Stuck-detection: an item in 'submitting' for longer than this without a
// final-state update is treated as orphaned and marked failed. Must stay
// strictly above the submitter's TOTAL_TIMEOUT_MS (currently 30 min for
// generic, 35 for Workday) so a slow-but-legit run doesn't get falsely
// orphaned mid-flight. 40 min keeps a 5-10 min cushion. Override via env.
const SUBMITTING_STUCK_TIMEOUT_MS = parseInt(
  process.env.SUBMITTING_STUCK_TIMEOUT_MS || String(40 * 60 * 1000), 10
);

// Workday URLs need the specialized submitter (per-tenant credential vault,
// signup, Gmail-based email verification, "Apply Manually" landing page).
// Everything else goes to the generic Ashby/Lever/Greenhouse submitter.
// Exported so scripts/submit-worker.test.mjs can hit it without importing
// the whole module (which has top-level side effects: setInterval, logEvent).
export function pickSubmitter(url) {
  return /myworkdayjobs\.com/i.test(url || '')
    ? 'workday-submitter.mjs'
    : 'submitter.mjs';
}

let busy = false;

// Importing this module to test pickSubmitter shouldn't start the polling
// loop or write a worker-started event. Runtime invocation (systemd service,
// `node scripts/submit-worker.mjs`) goes through the normal path; tests set
// SUBMIT_WORKER_NO_START=1 to make the module import-safe.
const NO_START = process.env.SUBMIT_WORKER_NO_START === '1';

// On startup, scan for items left in 'submitting' state from a previous
// worker run that crashed or was killed. Anything older than the stuck
// timeout gets marked failed so the queue UI is accurate from boot.
function cleanupOnStartup() {
  try {
    const queue = Q.readQueue();
    let cleaned = 0;
    for (const item of queue.items) {
      if (item.status !== 'submitting') continue;
      const startedAt = item.startedAt ? new Date(item.startedAt).getTime() : 0;
      if (!startedAt) continue;
      const elapsed = Date.now() - startedAt;
      if (elapsed > SUBMITTING_STUCK_TIMEOUT_MS) {
        // Same race guard as the per-tick cleanup below.
        const fresh = Q.readQueue();
        const liveItem = fresh.items.find(x => x.id === item.id);
        if (!liveItem || liveItem.status !== 'submitting') continue;
        const minutes = Math.round(elapsed / 60000);
        Q.updateItem(item.id, {
          status: 'failed',
          finishedAt: new Date().toISOString(),
          lastError: `cleaned on worker restart: was stuck in submitting for ${minutes} min`,
        });
        cleaned++;
      }
    }
    if (cleaned > 0) console.log(`startup cleanup: marked ${cleaned} stuck 'submitting' item(s) as failed`);
  } catch (e) {
    console.error('startup cleanup failed:', e.message);
  }
}

if (!NO_START) {
  console.log(`applyclaw submit-worker started, polling every ${POLL_MS}ms`);
  cleanupOnStartup();
  logEvent('worker-started');
}

async function tick() {
  if (busy) return;
  const queue = Q.readQueue();

  // Check waiting-user items for: (a) timeout, (b) answer-now-available (resume)
  for (const item of queue.items) {
    if (item.status !== 'waiting-user') continue;
    const raised = new Date(item.unknownQuestion?.raisedAt || item.startedAt || 0).getTime();
    const elapsed = Date.now() - raised;

    // Timeout: 30 min → mark failed, telegram
    if (elapsed > WAITING_USER_TIMEOUT_MS) {
      logEvent('waiting-user-timeout', { slug: item.slug });
      Q.updateItem(item.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: 'waiting-user timeout (30 min)',
      });
      try {
        const { execSync } = await import('child_process');
        execSync(`node ${__dirname}/notify.mjs`, {
          input: `⏱ <b>Timeout: ${item.company}</b>\n\nNo answer in 30 min. Marked failed-needs-manual. Submit by hand or re-queue when you're back.`,
          stdio: ['pipe', 'inherit', 'inherit'],
        });
      } catch {}
      continue;
    }

    // Resume detection: did the user save the answer to the draft?
    // We check by reading the draft and seeing if the unknown question now has a matching saved answer.
    // The simplest signal: a "resume" hint added by the UI to the queue item.
    if (item.resumeRequested) {
      logEvent('resume-requested', { slug: item.slug });
      Q.updateItem(item.id, {
        status: 'queued',
        resumeRequested: false,
        unknownQuestion: null,
      });
    }
  }

  // Stuck-state detection: an item left in 'submitting' state for longer
  // than SUBMITTING_STUCK_TIMEOUT_MS without a final transition is
  // orphaned (worker crashed mid-run, submitter killed without exit
  // handler firing, etc.). Mark it failed so it doesn't sit forever in
  // the UI. This complements the per-spawn child.on('close') cleanup,
  // which handles in-process crashes; this handles cross-restart crashes.
  for (const item of queue.items) {
    if (item.status !== 'submitting') continue;
    const startedAt = item.startedAt ? new Date(item.startedAt).getTime() : 0;
    if (!startedAt) continue;
    const elapsed = Date.now() - startedAt;
    if (elapsed > SUBMITTING_STUCK_TIMEOUT_MS) {
      // Race guard: the cached `queue` snapshot was taken at the top of
      // tick(). Re-read to confirm the item is STILL stuck before
      // overwriting. One run hit this: the submitter
      // wrote `status: done` cleanly, then the next tick's cached
      // snapshot still showed `submitting` and clobbered the success
      // back to `failed` 65 min later. Cheap fix: one fresh read here.
      const fresh = Q.readQueue();
      const liveItem = fresh.items.find(x => x.id === item.id);
      if (!liveItem || liveItem.status !== 'submitting') continue;
      const minutes = Math.round(elapsed / 60000);
      logEvent('submitting-stuck-cleanup', { id: item.id, slug: item.slug, elapsedMin: minutes });
      Q.updateItem(item.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `worker timeout: stuck in submitting for ${minutes} min (max ${Math.round(SUBMITTING_STUCK_TIMEOUT_MS / 60000)} min)`,
      });
      try {
        execSync(`node ${__dirname}/notify.mjs`, {
          input: `⏱ <b>${item.company}: orphaned submission</b>\n\nThe submitter for ${item.title} was stuck in 'submitting' for ${minutes} min. Marked failed. Re-queue from the UI to retry.`,
          stdio: ['pipe', 'inherit', 'inherit'],
        });
      } catch {}
    }
  }

  // Now find the next runnable
  const next = Q.nextRunnable();
  if (!next) return;

  // Cross-process gate: the drafter (in ui/server.mjs) shares the same Chrome
  // profile. If it's holding the lock right now, spawning a submitter just
  // makes the submitter wait 15 min on the profile-lock then die — that's the
  // root cause of the 06-02 Handshake cliff. Defer to the next tick instead;
  // the item stays queued and the drafter gets to finish cleanly.
  const holder = activeHolder();
  if (holder && holder.pid !== process.pid) {
    logEvent('worker-deferred-profile-busy', { id: next.id, slug: next.slug, holder: holder.label, holderPid: holder.pid });
    return;
  }

  busy = true;

  const submitterScript = pickSubmitter(next.url);

  console.log(`Processing ${next.id}: ${next.company} - ${next.title} [${submitterScript}]`);
  logEvent('worker-picked', { id: next.id, slug: next.slug, submitter: submitterScript });

  const child = spawn('node', [
    `${__dirname}/${submitterScript}`,
    '--slug', next.slug,
    '--date', next.date,
  ], {
    cwd: REPO,
    env: {
      ...process.env,
      DISPLAY: process.env.DISPLAY || ':0',
      XAUTHORITY: process.env.XAUTHORITY || '/run/user/1000/gdm/Xauthority',
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${process.getuid?.() || 1000}/bus`,
      CLAUDE_BIN: process.env.CLAUDE_BIN || `${process.env.HOME}/.npm-global/bin/claude`,
    },
  });

  child.stdout.on('data', d => process.stdout.write(`  [submitter] ${d}`));
  child.stderr.on('data', d => process.stderr.write(`  [submitter] ${d}`));

  child.on('close', code => {
    console.log(`Submitter exited with code ${code} for ${next.slug}`);
    logEvent('worker-finished', { id: next.id, slug: next.slug, exitCode: code });
    busy = false;

    // Defensive: re-read the queue and check that the item has a final status.
    // Submitter is supposed to set status to 'done', 'failed', or 'waiting-user'
    // before exiting. If it crashed or was killed mid-run, the status might be
    // stuck at 'submitting'. Mark it failed so it doesn't block the queue or
    // confuse the UI.
    const q = Q.readQueue();
    const i = q.items.findIndex(it => it.id === next.id);
    if (i >= 0 && q.items[i].status === 'submitting') {
      Q.updateItem(next.id, {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        lastError: `submitter exited with code ${code} without setting final status`,
      });
      logEvent('worker-cleaned-stuck-state', { id: next.id, slug: next.slug, exitCode: code });
      // Telegram so user knows
      try {
        execSync(`node ${__dirname}/notify.mjs`, {
          input: `⚠️ <b>${next.company} submission ended unexpectedly</b>\n\nThe submitter exited with code ${code} without reporting a final state. Marked failed. Check the log: data/submissions/${next.slug}-${next.date}.log`,
          stdio: ['pipe', 'inherit', 'inherit'],
        });
      } catch {}
    }
  });
}

if (!NO_START) {
  setInterval(tick, POLL_MS);

  // Heartbeat: prove the event loop is alive. If this stops appearing in the
  // worker log, the tick loop has hung and a restart is needed. Goes to
  // stdout (caught by /tmp/applyclaw-submit-worker.log) every 5 min.
  setInterval(() => {
    const q = Q.readQueue();
    const counts = q.items.reduce((acc, it) => {
      acc[it.status] = (acc[it.status] || 0) + 1;
      return acc;
    }, {});
    console.log(`[heartbeat ${new Date().toISOString()}] busy=${busy} queue=${JSON.stringify(counts)}`);
  }, 5 * 60 * 1000);

  // Graceful shutdown
  const shutdown = (sig) => {
    console.log(`\nGot ${sig}, shutting down...`);
    logEvent('worker-stopped', { signal: sig });
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
