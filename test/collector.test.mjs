import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, runSlot, recover, publicReport, validPayload, liveAllowed } from '../collector.mjs';

const start = Date.parse('2026-12-04T00:00:00+08:00');
const step = 30 * 60_000;
const bytes = Buffer.from(['1','A','ZZ','測試','0001','','','','','','ZZZ','','','','','','','','',''].join(','));
const ok = async () => ({ http: 200, bytes });

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flight-test-'));
  const path = join(dir, 'test.sqlite');
  const handles = [];
  t.after(() => {
    for (const db of handles.reverse()) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return (initialize = false) => {
    const db = open(path, start, initialize);
    handles.push(db);
    return db;
  };
}

test('fixture validation rejects HTML, wrong fields, controls and empty content', () => {
  assert.equal(validPayload(bytes), true);
  for (const input of ['', '<html>503</html>', '1,A,ZZ', bytes + '\n\0']) {
    assert.equal(validPayload(Buffer.from(input)), false);
  }
});

test('explicit host profile and offline override', () => {
  const cfg = { enabled: true, network_enabled: true, profile: 'self-hosted' };
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted', FLIGHT_MONITOR_JOB: 'collection' };
  assert.equal(liveAllowed(cfg, env), true);
  assert.equal(liveAllowed(cfg, { ...env, FLIGHT_MONITOR_OFFLINE: '1' }), false);
  assert.equal(liveAllowed(cfg, { ...env, RUNNER_ENVIRONMENT: 'github-hosted' }), false);
  assert.equal(liveAllowed({ ...cfg, enabled: false }, env), false);
});

test('serializes across database connections and persists deduplication across restarts', async t => {
  const reopen = database(t);
  const first = reopen(true);
  const other = reopen();
  let finish;
  const held = runSlot(first, start, { now: () => start, fetchOnce: () => new Promise(done => { finish = done; }) });
  assert.equal(await runSlot(other, start, { now: () => start, fetchOnce: assert.fail }), 'pending');
  finish(await ok());
  assert.equal(await held, 'ok');
  first.close();
  other.close();
  const db = reopen();
  assert.equal(await runSlot(db, start, { now: () => start, fetchOnce: assert.fail }), 'already_attempted');
  assert.equal(await runSlot(db, start + step, { now: () => start + step, fetchOnce: ok }), 'ok');
  assert.equal(db.prepare('SELECT count(*) AS n FROM payload').get().n, 1);
});

for (const http of [403, 429]) {
  test(`${http} persists across separate runs`, async t => {
    const reopen = database(t);
    const db = reopen(true);
    assert.equal(await runSlot(db, start, { now: () => start, fetchOnce: async () => ({ http }) }), 'http_error');
    db.close();
    const next = reopen();
    assert.equal(await runSlot(next, start + step, { now: () => start + step, fetchOnce: assert.fail }), 'halted');
    assert.equal(publicReport(next, start).halt, String(http));
  });
}

test('failed final transaction leaves pending, and recovery seals the trial', async t => {
  const reopen = database(t);
  const db = reopen(true);
  db.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON slot BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
  await assert.rejects(runSlot(db, start, { now: () => start, fetchOnce: async () => ({ http: 429 }) }), /injected/);
  db.exec('DROP TRIGGER fail_update');
  db.close();
  const next = reopen();
  assert.equal(await runSlot(next, start + step, { now: () => start + step, fetchOnce: assert.fail }), 'pending');
  assert.throws(() => recover(next, start, { now: () => start }), /exclusive/);
  recover(next, start, { now: () => start + step, workerStopped: true });
  assert.equal(publicReport(next, start).halt, 'uncertain');
  assert.equal(publicReport(next, start).slots[0].state, 'uncertain');
  assert.equal(await runSlot(next, start, { now: () => start, fetchOnce: assert.fail }), 'halted');
});

test('late invocation never shifts slots and produces 336 report rows', async t => {
  const db = database(t)(true);
  const run = (slot, time, fetchOnce) => runSlot(db, slot, { now: () => time, fetchOnce });
  assert.equal(await run(start, start - 1, assert.fail), 'outside_window');
  assert.equal(await run(start, start + 10 * 60_000, assert.fail), 'outside_window');
  assert.equal(await run(start, start + step, assert.fail), 'outside_window');
  assert.equal(await run(start + step, start + step + 9 * 60_000, ok), 'ok');
  assert.equal(await run(start + 336 * step, start + 336 * step, assert.fail), 'outside_window');
  const { slots } = publicReport(db, start + 336 * step);
  assert.equal(slots.length, 336);
  assert.equal(slots.filter(slot => slot.state === 'missing').length, 335);
  assert.deepEqual(Object.keys(slots[1]), ['utc', 'state']);
});

test('full seven-day fixture replay produces exactly 336 attempts', async t => {
  const db = database(t)(true);
  let calls = 0;
  for (let index = 0; index < 336; index++) {
    const scheduled = start + index * step;
    assert.equal(await runSlot(db, scheduled, {
      now: () => scheduled + 120_000,
      fetchOnce: () => { calls++; return ok(); },
    }), 'ok');
  }
  assert.equal(calls, 336);
  assert.ok(publicReport(db, start + 336 * step).slots.every(slot => slot.state === 'ok'));
});
