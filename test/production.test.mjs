import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { cloudAllowed, clockSample, initialState, runProductionSlot } from '../cloud-collection.mjs';
import { gitLedger } from '../cloud-synthetic.mjs';
import { d1Ledger, d1SnapshotBytes, productionIO, workerClient } from '../production-storage.mjs';

const start = Date.parse('2026-12-04T00:00:00+08:00');
const step = 30 * 60_000;
const fixture = Buffer.from('1,A,ZZ,,42,,,,,,ZZZ,,,,,,,,,\n');

function options(state, slot = start, time = slot + 10_000) {
  return {
    start, mode: state.mode, limit: state.limit, slot,
    sample: async () => () => ({ lower: time - 2_000, upper: time + 2_000 }),
    fetchOnce: async () => ({ http: 200, bytes: fixture }),
  };
}

test('production authorization and clock uncertainty fail closed', async () => {
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'bingyi121696-ops/taoyuan-flight-monitor-offline',
    RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main', FLIGHT_MONITOR_JOB: 'cloud-collection', FLIGHT_MONITOR_SOURCE_APPROVED: '1',
    FLIGHT_MONITOR_CLOCK_APPROVED: '1', REPO_PRIVATE: 'false', STORAGE_MODE: 'public-git', PUBLIC_GIT_APPROVED: '1',
  };
  assert.equal(cloudAllowed(env), true);
  assert.equal(cloudAllowed({ ...env, FLIGHT_MONITOR_OFFLINE: '1' }), false);
  assert.equal(cloudAllowed({ ...env, REPO_PRIVATE: 'true' }), false);
  assert.equal(cloudAllowed({ ...env, STORAGE_MODE: 'd1', PRIVATE_D1_APPROVED: '1' }), false);
  let monotonic = 0;
  const sample = await clockSample(async () => ({ utc: start }), () => monotonic, () => start + 500);
  assert.ok(sample().lower < start && sample().upper > start);
  monotonic = 30_001;
  assert.throws(sample, /expired/);
  await assert.rejects(clockSample(async () => ({ utc: start }), () => 0, () => start + 3_000), /confidence/);
});

test('Git publishes gzip and completion together, with spacing protection across fresh clones', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'production-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const remote = join(dir, 'authority.git');
  git(dir, 'init', '--bare', remote);
  git(remote, 'config', 'uploadpack.allowFilter', 'true');
  const origin = pathToFileURL(remote).href;
  function clone(name) {
    const cwd = join(dir, name);
    git(dir, 'clone', origin, cwd);
    git(cwd, 'config', 'user.name', 'Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    return gitLedger(cwd, 'origin', true);
  }
  const first = clone('first');
  const state = initialState(start, 'public-git');
  first.replace('', state);
  const second = clone('second');
  const third = clone('third');
  const read = second.read();
  assert.equal(await runProductionSlot(first, options(state)), 'ok');
  assert.throws(() => second.replace(read.sha, read.state));
  assert.equal(await runProductionSlot(second, {
    ...options(state, start + step), fetchOnce: assert.fail,
  }), 'spacing_guard');
  const different = Buffer.from(fixture.toString().replace('42', '43'));
  assert.equal(await runProductionSlot(third, {
    ...options(state, start + step, start + step + 20_000),
    fetchOnce: async () => ({ http: 200, bytes: different }),
  }), 'ok');
  const ref = 'refs/heads/cloud-production-state';
  assert.deepEqual(gunzipSync(git(remote, 'show', ref + ':' + start + '.txt.gz')), fixture);
  assert.deepEqual(gunzipSync(git(remote, 'show', ref + ':' + (start + step) + '.txt.gz')), different);
  assert.throws(() => git(remote, 'show-ref', '--verify', 'refs/heads/cloud-synthetic-state'));
  assert.equal(await runProductionSlot(third, options(state, start + 336 * step)), 'outside_window');
});

function database(t, state) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL('../production-d1.sql', import.meta.url), 'utf8'));
  sql.prepare('INSERT INTO authority VALUES (1, ?, ?, 0)').run(crypto.randomUUID(), JSON.stringify(state));
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        first: () => statement.get(),
        bind: (...params) => () => ({ success: true, meta: { changes: statement.run(...params).changes } }),
      };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(run => run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { DB, IO_ENABLED: '1', IO_TOKEN: 'fixture', STORAGE_MODE: 'd1', D1_TRIAL_BYTES: String(state.limit) };
  const call = workerClient('https://fixture.invalid', 'fixture', (url, init) =>
    productionIO(new Request(url, {
      ...init, headers: { ...init.headers, 'content-length': String(init.body?.length ?? 0) },
    }), env));
  return { sql, ledger: d1Ledger(call), env };
}

test('D1 BLOB stays private and budget exhaustion stops before another request', async t => {
  const state = initialState(start, 'd1', d1SnapshotBytes);
  const { sql, ledger, env } = database(t, state);
  const unauthorized = await productionIO(new Request('https://fixture.invalid/state', { method: 'POST' }), env);
  assert.equal(unauthorized.status, 404);
  assert.equal(await runProductionSlot(ledger, options(state)), 'ok');
  assert.deepEqual(gunzipSync(sql.prepare('SELECT gzip FROM snapshot').get().gzip), fixture);
  const loaded = await ledger.read();
  assert.ok(loaded.state.bytes > 0);
  assert.equal(await runProductionSlot(ledger, {
    ...options(state, start + step, start + step + 20_000), fetchOnce: assert.fail,
  }), 'capacity');
  assert.equal((await ledger.read()).state.halt, 'capacity');
  await assert.rejects(ledger.replace(loaded.sha, loaded.state), /409/);
});

test('D1 rejects a failed atomic final write and subsequent invocations see pending', async t => {
  const state = initialState(start, 'd1');
  const { sql, ledger } = database(t, state);
  sql.exec("CREATE TRIGGER full BEFORE INSERT ON snapshot BEGIN SELECT RAISE(ABORT, 'injected quota failure'); END;");
  await assert.rejects(runProductionSlot(ledger, options(state)), /503/);
  const { state: saved } = await ledger.read();
  assert.equal(saved.bytes, 0);
  assert.equal(saved.attempts[0].status, 'pending');
  assert.equal(await runProductionSlot(ledger, {
    ...options(state, start + step), fetchOnce: assert.fail,
  }), 'pending');
});

test('oversized gzip seals the trial without storing a partial snapshot', async t => {
  const state = initialState(start, 'd1');
  const { sql, ledger } = database(t, state);
  const bytes = Buffer.from(fixture.toString().replace('ZZ,,', 'ZZ,' + randomBytes(550_000).toString('base64') + ','));
  assert.equal(await runProductionSlot(ledger, {
    ...options(state), fetchOnce: async () => ({ http: 200, bytes }),
  }), 'capacity');
  assert.equal(sql.prepare('SELECT count(*) AS count FROM snapshot').get().count, 0);
  assert.equal((await ledger.read()).state.halt, 'capacity');
});

for (const http of [403, 429]) {
  test(`production ${http} stops subsequent runners`, async t => {
    const state = initialState(start, 'd1');
    const { ledger } = database(t, state);
    assert.equal(await runProductionSlot(ledger, { ...options(state), fetchOnce: async () => ({ http }) }), 'http_error');
    assert.equal((await ledger.read()).state.halt, http);
    assert.equal(await runProductionSlot(ledger, {
      ...options(state, start + step), fetchOnce: assert.fail,
    }), 'halted');
  });
}
