// Make the worker import-safe: skip the polling loop, the start log, and
// the SIGTERM handlers when this test imports the module. The env var must
// be set BEFORE the worker module is evaluated; dynamic import() guarantees
// that order, since static `import` statements are hoisted above runtime
// statements in an ES module.
process.env.SUBMIT_WORKER_NO_START = '1';

import { test } from 'node:test';
import { strict as assert } from 'node:assert';

const { pickSubmitter } = await import('./submit-worker.mjs');

test('pickSubmitter routes Workday tenants to workday-submitter', () => {
  assert.equal(
    pickSubmitter('https://initech.wd5.myworkdayjobs.com/InitechCareers/job/x'),
    'workday-submitter.mjs'
  );
  assert.equal(
    pickSubmitter('https://acme.wd1.myworkdayjobs.com/AcmeCareers/job/y'),
    'workday-submitter.mjs'
  );
});

test('pickSubmitter routes non-Workday ATS to the generic submitter', () => {
  assert.equal(pickSubmitter('https://jobs.ashbyhq.com/replit/abc'), 'submitter.mjs');
  assert.equal(pickSubmitter('https://jobs.lever.co/spotify/abc'), 'submitter.mjs');
  assert.equal(pickSubmitter('https://boards.greenhouse.io/anthropic/jobs/123'), 'submitter.mjs');
});

test('pickSubmitter is case-insensitive on the Workday host', () => {
  assert.equal(
    pickSubmitter('https://Initech.WD5.MYWORKDAYJOBS.COM/x'),
    'workday-submitter.mjs'
  );
});

test('pickSubmitter returns the safe default for empty/missing URLs', () => {
  assert.equal(pickSubmitter(''), 'submitter.mjs');
  assert.equal(pickSubmitter(null), 'submitter.mjs');
  assert.equal(pickSubmitter(undefined), 'submitter.mjs');
});
