import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, runSlot, recover, publicReport, validPayload, liveAllowed } from '../collector.mjs';

const start = Date.parse('2026-12-04T00:00:00+08:00');
const step = 30 * 60_000;
const bytes = Buffer.from(['1','A','ZZ','測試','0001','','','','','','ZZZ','','','','','','','','',''].join(','));
const ok = async () => ({ http: 200, bytes });

const worker = `
  import { open, parseScheduledTime, runSlot } from ${JSON.stringify(new URL('../collector.mjs', import.meta.url).href)};
  const [path, initial, originalSlot, started, elapsed, fixture] = process.argv.slice(1);
  const db = open(path, parseScheduledTime(initial));
  try {
    const status = await runSlot(db, parseScheduledTime(originalSlot), {
      now: () => parseScheduledTime(started),
      uptimeMs: () => Number(elapsed),
      fetchOnce() {
        if (fixture === 'blocked') throw new Error('Unexpected fixture dispatch');
        console.log('fixture dispatched');
        if (fixture === 'exit') process.exit(73);
        return { http: Number(fixture), bytes: Buffer.from(${JSON.stringify(bytes.toString())}) };
      },
    });
    console.log(status);
  } finally { db.close(); }
`;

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
  const held = runSlot(first, start, { now: () => start, uptimeMs: () => (start) * 2, fetchOnce: () => new Promise(done => { finish = done; }) });
  assert.equal(await runSlot(other, start, { now: () => start, uptimeMs: () => (start) * 2, fetchOnce: assert.fail }), 'pending');
  finish(await ok());
  assert.equal(await held, 'ok');
  first.close();
  other.close();
  const db = reopen();
  assert.equal(await runSlot(db, start, { now: () => start, uptimeMs: () => (start) * 2, fetchOnce: assert.fail }), 'already_attempted');
  assert.equal(await runSlot(db, start + step, { now: () => start + step, uptimeMs: () => (start + step) * 2, fetchOnce: ok }), 'ok');
  assert.equal(db.prepare('SELECT count(*) AS n FROM payload').get().n, 1);
});

for (const http of [403, 429]) {
  test(`${http} persists across separate runs`, async t => {
    const reopen = database(t);
    const db = reopen(true);
    assert.equal(await runSlot(db, start, { now: () => start, uptimeMs: () => (start) * 2, fetchOnce: async () => ({ http }) }), 'http_error');
    db.close();
    const next = reopen();
    assert.equal(await runSlot(next, start + step, { now: () => start + step, uptimeMs: () => (start + step) * 2, fetchOnce: assert.fail }), 'halted');
    assert.equal(publicReport(next, start).halt, String(http));
  });
}

test('failed final transaction leaves pending, and recovery seals the trial', async t => {
  const reopen = database(t);
  const db = reopen(true);
  db.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON slot BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
  await assert.rejects(runSlot(db, start, { now: () => start, uptimeMs: () => (start) * 2, fetchOnce: async () => ({ http: 429 }) }), /injected/);
  db.exec('DROP TRIGGER fail_update');
  db.close();
  const next = reopen();
  assert.equal(await runSlot(next, start + step, { now: () => start + step, uptimeMs: () => (start + step) * 2, fetchOnce: assert.fail }), 'pending');
  assert.throws(() => recover(next, start, { now: () => start }), /exclusive/);
  recover(next, start, { now: () => start + step, workerStopped: true });
  assert.equal(publicReport(next, start).halt, 'uncertain');
  assert.equal(publicReport(next, start).slots[0].state, 'uncertain');
  assert.equal(await runSlot(next, start, { now: () => start, uptimeMs: () => (start) * 2, fetchOnce: assert.fail }), 'halted');
});

test('late invocation never shifts slots and produces 336 report rows', async t => {
  const db = database(t)(true);
  const run = (slot, time, fetchOnce) => runSlot(db, slot, { now: () => time, uptimeMs: () => (time) * 2, fetchOnce });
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
      now: () => scheduled + index * 1000,
      uptimeMs: () => scheduled + index * 1000,
      fetchOnce: () => { calls++; return ok(); },
    }), 'ok');
  }
  assert.equal(calls, 336);
  assert.ok(publicReport(db, start + 336 * step).slots.every(slot => slot.state === 'ok'));
});

test('original slot survives process launch, restart, delay and clock shifts', t => {
  const db = database(t)(true);
  const path = db.location();
  db.close();
  const send = (slot, time, elapsed, fixture = '200') => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', worker,
      path, '2026-12-04T00:00:00+08:00', slot, new Date(time).toISOString(), String(elapsed), fixture],
    { encoding: 'utf8', env: { ...process.env, FLIGHT_MONITOR_OFFLINE: '1' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split(/\r?\n/);
  };
  const first = '2026-12-04T00:00:00+08:00';
  assert.deepEqual(send(first, start + 9 * 60_000, 9_000_000), ['fixture dispatched', 'ok']);
  assert.deepEqual(send(first, start + step, 10_260_000), ['outside_window']);
  assert.deepEqual(send('2026-12-04T00:30:00+08:00', start + step, 10_260_000), ['spacing_guard']);
  assert.deepEqual(send('2026-12-04T01:00:00+08:00', start + 2 * step, 9_500_000), ['spacing_guard']);
  assert.deepEqual(send('2026-12-04T01:00:00+08:00', start + 2 * step, 1000), ['spacing_guard']);
  assert.deepEqual(send('2026-12-04T01:00:00+08:00', start + 2 * step, 1_801_000), ['fixture dispatched', 'ok']);
  const next = open(path, start);
  try {
    assert.deepEqual(publicReport(next, start + 3 * step).slots.slice(0, 3).map(slot => slot.state),
      ['ok', 'missing', 'ok']);
  } finally { next.close(); }
});

test('abrupt child exit persists pending, and a quiescent backup preserves the sealed trial', async t => {
  const reopen = database(t);
  const db = reopen(true);
  const path = db.location();
  db.close();
  const slot = new Date(start).toISOString();
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', worker,
    path, slot, slot, slot, '9000000', 'exit'], { encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);
  assert.equal(child.stdout.trim(), 'fixture dispatched');
  const next = reopen();
  const options = { now: () => start + step, uptimeMs: () => 11_000_000, fetchOnce: assert.fail };
  assert.equal(await runSlot(next, start + step, options), 'pending');
  recover(next, start, { ...options, workerStopped: true });
  const expected = publicReport(next, options.now());
  next.close();

  const backup = path + '.backup';
  const restored = path + '.restored';
  copyFileSync(path, backup);
  copyFileSync(backup, restored);
  const restoredDb = open(restored, start);
  try {
    assert.equal(restoredDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(publicReport(restoredDb, options.now()), expected);
    assert.equal(await runSlot(restoredDb, start + step, options), 'halted');
  } finally { restoredDb.close(); }
});

test('failed reservation dispatches nothing and an old completed trial fails closed', async t => {
  const db = database(t)(true);
  const options = { now: () => start, uptimeMs: () => 9_000_000, fetchOnce: assert.fail };
  db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON slot BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
  await assert.rejects(runSlot(db, start, options), /injected/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM slot').get().n, 0);
  db.exec('DROP TRIGGER fail_insert');
  db.prepare("INSERT INTO slot(time, attempted, finished, state) VALUES (?, ?, ?, 'ok')").run(start, start, start);
  assert.equal(await runSlot(db, start + step, { ...options, now: () => start + step }), 'spacing_guard');
});
