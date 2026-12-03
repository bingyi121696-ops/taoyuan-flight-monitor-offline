import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { gitLedger, runSyntheticSlot } from '../cloud-synthetic.mjs';
import { slotTime } from '../scheduled-time.mjs';
import dispatcher, { dispatchBody } from '../cloud-dispatch.mjs';

const trial = process.env.TRIAL_START ?? '2026-12-01T00:00:00Z';
const original = process.env.SCHEDULED_SLOT ?? trial;
const first = slotTime(trial, original);
const start = first.start;
const slot = first.slot;
const interval = 1_800_000;
const ref = 'refs/heads/cloud-synthetic-state';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'flight-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  const remote = join(root, 'authority.git');
  git(root, 'init', '--bare', remote);
  const workers = ['a', 'b'].map(name => {
    const cwd = join(root, name);
    git(root, 'init', cwd);
    git(cwd, 'config', 'user.name', 'Synthetic Test');
    git(cwd, 'config', 'user.email', 'synthetic@example.invalid');
    return { cwd, ledger: gitLedger(cwd, '../authority.git') };
  });
  const a = workers[0].cwd;
  const seed = JSON.stringify({ version: 1, start, synthetic: true, attempts: [], halt: null });
  const object = (args, input) => execFileSync('git', args, { cwd: a, input, encoding: 'utf8' }).trim();
  const blob = object(['hash-object', '-w', '--stdin'], seed);
  const tree = object(['mktree'], '100644 blob ' + blob + '\tstate.json\n');
  const commit = git(a, 'commit-tree', tree, '-m', 'Initialize synthetic fixture').trim();
  git(a, 'push', '../authority.git', commit + ':' + ref);
  return workers.map(worker => worker.ledger);
}

test('original slot is explicit, timezone-aware and inside the trial', () => {
  assert.throws(() => slotTime(trial, '2026-12-01T00:00:00'));
  assert.throws(() => slotTime(trial, new Date(start + 336 * interval).toISOString()));
  assert.throws(() => slotTime(trial, new Date(start + 60_000).toISOString()));
  assert.equal(slotTime(trial, new Date(slot).toISOString()).slot, slot);
});

test('Git rejects two writers with the same parent and persists the compressed result', t => {
  const [a, b] = setup(t);
  const stale = b.read();
  assert.equal(runSyntheticSlot(a, { start, slot, now: () => slot + 1 }), 'ok');
  assert.throws(() => b.replace(stale.sha, stale.state));
  const [result] = b.read().state.attempts;
  assert.equal(result.slot, slot);
  assert.match(gunzipSync(Buffer.from(result.gzip, 'base64')).toString(), /^1,A,ZZ,/);
  assert.equal(runSyntheticSlot(b, { start, slot, now: () => slot + 2 }), 'already_attempted');
});

test('ambiguous reservation and result acknowledgements leave pending across fresh runners', t => {
  const faults = [
    (base, sha, state) => {
      base.replace(sha, state);
      throw new Error('reservation response lost');
    },
    (base, sha, state) => {
      if (state.attempts.at(-1).status === 'pending') return base.replace(sha, state);
      throw new Error('result never reached authority');
    },
  ];
  for (const fault of faults) {
    const [a, b] = setup(t);
    assert.equal(runSyntheticSlot({
      read: a.read,
      replace: (sha, state) => fault(a, sha, state),
    }, { start, slot, now: () => slot + 1 }), 'commit_uncertain');
    assert.equal(b.read().state.attempts[0].status, 'pending');
    assert.equal(runSyntheticSlot(b, { start, slot, now: () => slot + 2 }), 'halted');
  }
});

test('expired original slots, interruption, and 403/429 persist correctly', t => {
  for (const [fixture, expected] of [['interrupted', 'pending'], ['403', 'http_error'], ['429', 'http_error']]) {
    const [a, b] = setup(t);
    assert.equal(runSyntheticSlot(a, { start, slot, now: () => slot + interval }), 'outside_window');
    assert.equal(runSyntheticSlot(a, { start, slot, now: () => slot + 1, fixture }), expected);
    assert.equal(runSyntheticSlot(b, { start, slot, now: () => slot + 2 }), 'halted');
  }
});

test('an adjacent slot cannot run early after a late completion', t => {
  const [a, b] = setup(t);
  assert.equal(runSyntheticSlot(a, { start, slot: start, now: () => start + 60_000 }), 'ok');
  assert.equal(runSyntheticSlot(b, {
    start, slot: start + interval, now: () => start + interval,
  }), 'spacing_guard');
});

test('dispatch preserves platform scheduled time and is disabled before accessing credentials', async () => {
  assert.deepEqual(dispatchBody(trial, slot), {
    ref: 'main', inputs: { trial_start: trial, scheduled_slot: new Date(slot).toISOString() },
  });
  await dispatcher.scheduled(null, null);
});
test('two identical reservations from one parent cannot both get an acknowledgment', t => {
  const [a, b] = setup(t);
  const first = a.read();
  const second = b.read();
  assert.equal(first.sha, second.sha);
  const pending = { ...first.state, attempts: [{ slot, status: 'pending' }] };
  a.replace(first.sha, pending);
  assert.throws(() => b.replace(second.sha, pending));
});
