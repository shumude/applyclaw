/**
 * profile-lock.mjs — File-based mutex for the shared Playwright profile dir.
 *
 * Drafter and submitter both launch Chrome against ~/.cache/applyclaw-pw-profile.
 * The submitter actively kills any Chrome process holding that profile when it
 * starts, which has SIGTERM'd live drafts. This lock serializes profile access
 * across separate processes (UI's draft queue + submit-worker systemd unit).
 *
 * Usage:
 *   const release = await acquireProfileLock('drafter:text-blaze', { waitMs: 600000 });
 *   try { ... launch Chrome ... } finally { release(); }
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, openSync, closeSync, fstatSync } from 'fs';
import { tmpdir } from 'os';

const LOCK_PATH = `${process.env.HOME || tmpdir()}/.cache/applyclaw-pw-profile.lock`;
const STALE_MS = 30 * 60 * 1000; // 30 min — drafts/submits longer than this are abandoned

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock() {
  if (!existsSync(LOCK_PATH)) return null;
  try {
    const raw = readFileSync(LOCK_PATH, 'utf-8');
    const data = JSON.parse(raw);
    return data;
  } catch {
    return null;
  }
}

function writeLock(label) {
  const data = { pid: process.pid, label, acquiredAt: new Date().toISOString() };
  writeFileSync(LOCK_PATH, JSON.stringify(data, null, 2), 'utf-8');
  return data;
}

function tryAcquire(label) {
  const cur = readLock();
  if (cur) {
    const ageMs = Date.now() - new Date(cur.acquiredAt).getTime();
    const alive = isPidAlive(cur.pid);
    if (alive && ageMs < STALE_MS) return null; // someone else owns it
    // Stale or dead — steal it
    console.error(`profile-lock: stealing stale lock from pid=${cur.pid} label=${cur.label} age=${Math.round(ageMs/1000)}s`);
  }
  return writeLock(label);
}

/**
 * Acquire the profile lock, waiting up to waitMs for it to free up.
 * Returns a release function. Throws if the lock can't be acquired in time.
 */
export async function acquireProfileLock(label, { waitMs = 600_000, pollMs = 1500 } = {}) {
  const deadline = Date.now() + waitMs;
  let firstWait = true;
  while (true) {
    const got = tryAcquire(label);
    if (got) {
      const release = () => {
        // Only delete if the lock still belongs to us
        const cur = readLock();
        if (cur && cur.pid === process.pid) {
          try { unlinkSync(LOCK_PATH); } catch {}
        }
      };
      // Release on common exit signals — important because the submit-worker
      // SIGTERMs orphan Chrome processes; if we exit without releasing, the
      // next process steals after STALE_MS which is way too long.
      const cleanup = () => { release(); };
      process.once('exit', cleanup);
      process.once('SIGTERM', () => { cleanup(); process.exit(143); });
      process.once('SIGINT',  () => { cleanup(); process.exit(130); });
      return release;
    }
    if (Date.now() >= deadline) {
      const cur = readLock();
      throw new Error(`profile-lock: timed out after ${waitMs}ms waiting for ${cur ? `${cur.label} (pid=${cur.pid})` : 'unknown holder'}`);
    }
    if (firstWait) {
      const cur = readLock();
      console.error(`profile-lock: waiting for ${cur ? `${cur.label} (pid=${cur.pid})` : 'lock holder'}…`);
      firstWait = false;
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
}

export function inspectLock() {
  return readLock();
}

/**
 * Non-blocking probe: returns the current holder (label/pid) if the lock is
 * actively held by a live process within the stale window, otherwise null.
 * Use this from dispatchers (UI drafter queue, submit-worker) to decide
 * "should I spawn right now, or come back next tick?" without blocking.
 */
export function activeHolder() {
  const cur = readLock();
  if (!cur) return null;
  const ageMs = Date.now() - new Date(cur.acquiredAt).getTime();
  if (!isPidAlive(cur.pid)) return null;
  if (ageMs >= STALE_MS) return null;
  return cur;
}
