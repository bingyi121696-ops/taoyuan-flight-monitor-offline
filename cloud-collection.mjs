import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { download, validPayload } from './collector.mjs';
import { gitLedger } from './cloud-synthetic.mjs';
import { d1Ledger, d1SnapshotBytes, d1TrialBytes, gitSnapshotBytes, workerClient } from './production-storage.mjs';
import { slotTime } from './scheduled-time.mjs';

const step = 30 * 60_000;
const window = 10 * 60_000;
const slotCount = 336;
// Natural dispatch starts on or after the slot. Leave one minute of the
// five-minute job for collection, confirmation and the final D1 write.
const waitCutoff = 4 * 60_000;
const claimMargin = 10_000;
const repository = 'bingyi121696-ops/taoyuan-flight-monitor-offline';
const snapshotCap = { 'public-git': gitSnapshotBytes, d1: d1SnapshotBytes };

export function initialState(start, mode, limit = slotCount * snapshotCap[mode]) {
  if (!Object.hasOwn(snapshotCap, mode) || !Number.isSafeInteger(start) || start % step ||
      !Number.isSafeInteger(limit) || limit < snapshotCap[mode] || limit > slotCount * snapshotCap[mode]) {
    throw new Error('Invalid production trial configuration');
  }
  return { version: 1, start, mode, limit, bytes: 0, halt: null, attempts: [] };
}

function validateState(state, config) {
  const { start, mode, limit } = config;
  if (state?.version !== 1 || state.start !== start || state.mode !== mode || state.limit !== limit ||
      !Array.isArray(state.attempts) || state.attempts.length > slotCount ||
      ![null, 403, 429, 'capacity'].includes(state.halt)) throw new Error('Invalid production authority');
  let previous = start - step;
  let finished = 0;
  let bytes = 0;
  for (const [index, row] of state.attempts.entries()) {
    if (!Number.isSafeInteger(row.slot) || row.slot <= previous || (row.slot - start) % step ||
        row.slot >= start + slotCount * step) throw new Error('Invalid saved slot');
    previous = row.slot;
    if (row.status === 'pending' && index === state.attempts.length - 1 && !state.halt) continue;
    if (!['ok', 'http_error', 'invalid_payload', 'download_error', 'capacity'].includes(row.status) ||
        !Number.isSafeInteger(row.finished) || row.finished < row.slot || row.finished < finished ||
        !Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > snapshotCap[mode] ||
        (row.status === 'ok') !== (row.bytes > 0) ||
        ([403, 429].includes(row.http) && state.halt !== row.http) ||
        (row.status === 'capacity' && state.halt !== 'capacity')) throw new Error('Invalid saved attempt');
    finished = row.finished;
    bytes += row.bytes;
  }
  if (state.bytes !== bytes || bytes > limit) throw new Error('Invalid saved storage total');
}

// Round-trip and clock error are included in the interval. A monotonic clock
// projects a sample only within this process and is never written to storage.
export async function clockSample(call, monotonic = () => performance.now(), wall = Date.now) {
  const before = monotonic();
  const { utc } = await call('/clock');
  const after = monotonic();
  const rtt = Math.ceil(after - before);
  if (!Number.isSafeInteger(utc) || rtt < 0 || rtt > 2_000 ||
      Math.abs(wall() - utc) > 2_000 + rtt) throw new Error('Clock confidence unavailable');
  return () => {
    const elapsed = monotonic() - after;
    if (elapsed < 0 || elapsed > 30_000) throw new Error('Clock sample expired');
    const drift = Math.ceil(1 + elapsed * 0.001);
    return {
      lower: utc - 2_000 + Math.floor(elapsed) - drift,
      upper: utc + 2_000 + rtt + Math.ceil(elapsed) + drift,
    };
  };
}

export async function runProductionSlot(ledger, { start, mode, limit, slot, sample, fetchOnce, wait }) {
  initialState(start, mode, limit);
  if (!Number.isSafeInteger(slot) || slot < start || (slot - start) % step ||
      slot >= start + slotCount * step) return 'outside_window';
  const deadline = slot + window;
  const within = time => time.lower >= slot && time.upper < deadline;
  let waited = false;
  let state, clock, claim;
  for (;;) {
    const revision = await ledger.read();
    const { sha } = revision;
    state = revision.state;
    if (!sha) throw new Error('Missing production revision');
    validateState(state, { start, mode, limit });
    if (state.halt) return 'halted';
    const last = state.attempts.at(-1);
    if (last?.status === 'pending') return 'pending';
    if (last?.slot >= slot) return 'already_attempted';

    clock = await sample();
    const current = clock();
    if (!within(current)) return 'outside_window';
    if (last && current.lower - last.finished < step) {
      // Allow for variation between independent clock samples. A fresh lower
      // bound must still prove the full interval before we claim the slot.
      const delay = last.finished + step - current.lower + 5_000;
      if (!wait || waited || current.upper + delay + 2 * claimMargin >= slot + waitCutoff) {
        return 'spacing_guard';
      }
      await wait(delay);
      waited = true;
      continue;
    }
    if (state.bytes + snapshotCap[mode] > limit) {
      await ledger.replace(sha, { ...state, halt: 'capacity' });
      return 'capacity';
    }
    if (waited && current.upper + claimMargin >= slot + waitCutoff) return 'spacing_guard';

    claim = await ledger.replace(sha, {
      ...state, attempts: [...state.attempts, { slot, status: 'pending' }],
    });
    const claimed = clock();
    if (!within(claimed) || claimed.lower < current.lower ||
        (waited && claimed.upper >= slot + waitCutoff)) return 'pending';
    break;
  }

  let response;
  try { response = await fetchOnce(deadline, slot, () => clock().upper); } catch { response = {}; }
  const finished = clock();
  const confirmed = (await sample())();
  if (confirmed.upper < finished.lower || confirmed.lower > clock().upper) return 'pending';
  const http = Number.isInteger(response.http) ? response.http : null;
  let status = http === 200 ? 'invalid_payload' : http === null ? 'download_error' : 'http_error';
  let halt = [403, 429].includes(http) ? http : null;
  let snapshot;
  if (http === 200 && validPayload(response.bytes)) {
    const bytes = gzipSync(response.bytes);
    if (bytes.length > snapshotCap[mode]) {
      status = halt = 'capacity';
    } else {
      snapshot = { slot, bytes };
      status = 'ok';
    }
  }
  const bytes = snapshot?.bytes.length ?? 0;
  const result = { slot, status, http, finished: Math.max(finished.upper, confirmed.upper), bytes };
  await ledger.replace(claim, {
    ...state, halt, bytes: state.bytes + bytes, attempts: [...state.attempts, result],
  }, snapshot);
  return status;
}

export function cloudAllowed(env) {
  return env.FLIGHT_MONITOR_OFFLINE !== '1' && env.GITHUB_ACTIONS === 'true' &&
    env.GITHUB_REPOSITORY === repository &&
    env.RUNNER_ENVIRONMENT === 'github-hosted' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_REF === 'refs/heads/main' &&
    env.FLIGHT_MONITOR_JOB === 'cloud-collection' &&
    env.FLIGHT_MONITOR_CLOCK_APPROVED === '1' && (
      (env.STORAGE_MODE === 'public-git' && env.FLIGHT_MONITOR_SOURCE_APPROVED === '1' && env.REPO_PRIVATE === 'false' && env.PUBLIC_GIT_APPROVED === '1') ||
      (env.STORAGE_MODE === 'd1' && env.FLIGHT_MONITOR_RESEARCH_SOURCE_DECISION === '1' && env.PRIVATE_D1_APPROVED === '1' && env.D1_FREE_CONFIRMED === '1'));
}

async function main(env, [command, startText, mode, limitText]) {
  if (command === 'initial-state' || command === 'init-public') {
    const { start } = slotTime(startText, startText);
    const state = initialState(start, mode, limitText === undefined ? undefined : Number(limitText));
    if (command === 'initial-state') return state;
    if (mode !== 'public-git' || env.PUBLIC_GIT_APPROVED !== '1') throw new Error('Public Git approval required');
    return { sha: gitLedger(process.cwd(), 'origin', true).replace('', state) };
  }
  if (!cloudAllowed(env)) return { status: 'disabled' };
  if (!env.TRIAL_START || env.TRIAL_START !== env.DISPATCH_TRIAL_START) throw new Error('Trial mismatch');
  const { start, slot } = slotTime(env.TRIAL_START, env.SCHEDULED_SLOT);
  const call = workerClient(env.PRODUCTION_WORKER_URL, env.PRODUCTION_IO_TOKEN);
  const d1 = env.STORAGE_MODE === 'd1';
  const limit = d1 ? Number(env.D1_TRIAL_BYTES) : slotCount * gitSnapshotBytes;
  if (d1 && (!Number.isSafeInteger(limit) || limit > d1TrialBytes)) throw new Error('Invalid D1 budget');
  const ledger = d1 ? d1Ledger(call) : gitLedger(process.cwd(), 'origin', true);
  const status = await runProductionSlot(ledger, {
    start, slot, mode: env.STORAGE_MODE, limit, sample: () => clockSample(call), fetchOnce: download,
    wait: d1 ? sleep : undefined,
  });
  if (['pending', 'halted', 'capacity'].includes(status)) process.exitCode = 1;
  return { status };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await main(process.env, process.argv.slice(2)))); }
  catch { console.error('Production collection stopped. Inspect the authoritative state before any retry.'); process.exitCode = 1; }
}
