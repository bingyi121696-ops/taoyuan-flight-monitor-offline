import { createHash } from 'node:crypto';
import { get } from 'node:https';
import { uptime } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';

const SOURCE = 'https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt';
const STEP = 30 * 60_000;
const GRACE = 10 * 60_000;
const COUNT = 336;
const LIMIT = 8 * 1024 * 1024;
const STATES = new Set(['pending', 'ok', 'http_error', 'invalid_payload', 'download_error', 'uncertain']);

export function open(path, start, initialize = false) {
  if (!Number.isSafeInteger(start) || start % STEP) throw new Error('Invalid trial start');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    if (initialize) db.exec(`
      CREATE TABLE IF NOT EXISTS trial (id INTEGER PRIMARY KEY CHECK(id=1), start INTEGER NOT NULL, halt TEXT);
      CREATE TABLE IF NOT EXISTS payload (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS slot (
        time INTEGER PRIMARY KEY, attempted INTEGER NOT NULL, finished INTEGER,
        state TEXT NOT NULL, http INTEGER, digest TEXT REFERENCES payload(digest)
      );
    `);
    if (initialize) db.prepare('INSERT OR IGNORE INTO trial VALUES (1, ?, NULL)').run(start);
    if (db.prepare('SELECT start FROM trial WHERE id=1').get()?.start !== start) {
      throw new Error('Missing or different trial');
    }
    db.exec('CREATE TABLE IF NOT EXISTS request_clock (id INTEGER PRIMARY KEY CHECK(id=1), finished_uptime INTEGER NOT NULL)');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the original SQLite error. */ }
    throw error;
  }
}

export function validPayload(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > LIMIT) return false;
  // Check ASCII framing without guessing the encoding of names and status fields.
  const text = bytes.toString('latin1');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return false;
  const rows = text.replace(/\r?\n$/, '').split(/\r?\n/);
  return rows.every(row => {
    const fields = row.split(',');
    return fields.length === 20 && /^[12]$/.test(fields[0].trim()) &&
      /^[AD]$/.test(fields[1].trim()) && /^[A-Z0-9]{2}$/.test(fields[2].trim()) &&
      /^[A-Z0-9]{1,4}$/.test(fields[4].trim()) && /^[A-Z]{3}$/.test(fields[10].trim()) &&
      !/[\r<>]/.test(row);
  });
}

export function parseScheduledTime(text) {
  const format = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/;
  if (!format.test(text)) throw new Error('Expected ISO time with explicit time zone');
  const time = Date.parse(text);
  const calendar = text.slice(0, 10);
  if (!Number.isFinite(time) || Number(text.slice(11, 13)) > 23 ||
      new Date(Date.parse(calendar + 'T00:00:00Z')).toISOString().slice(0, 10) !== calendar) {
    throw new Error('Invalid ISO time');
  }
  return time;
}

export async function runSlot(db, scheduled, { now, uptimeMs = () => Math.floor(uptime()) * 1000, fetchOnce }) {
  const claim = transaction(db, () => {
    const { start, halt } = db.prepare('SELECT start, halt FROM trial WHERE id=1').get();
    const attempted = now();
    if (!Number.isSafeInteger(scheduled) || scheduled % STEP || scheduled < start ||
        scheduled >= start + COUNT * STEP || attempted < scheduled || attempted >= scheduled + GRACE) {
      return 'outside_window';
    }
    if (halt) return 'halted';
    if (db.prepare("SELECT 1 FROM slot WHERE state='pending'").get()) return 'pending';
    if (db.prepare('SELECT 1 FROM slot WHERE time=?').get(scheduled)) return 'already_attempted';
    const { finished } = db.prepare('SELECT MAX(finished) AS finished FROM slot').get();
    const clock = db.prepare('SELECT finished_uptime FROM request_clock WHERE id=1').get();
    const elapsed = uptimeMs();
    // Leave a second for uptime rounding. After reboot, wait out the same
    // interval from boot even if the wall clock has jumped forward.
    if (!Number.isSafeInteger(elapsed) || elapsed < STEP + 1000 ||
        (finished !== null && (!clock || attempted - finished < STEP ||
          (elapsed >= clock.finished_uptime && elapsed - clock.finished_uptime < STEP + 1000)))) {
      return 'spacing_guard';
    }
    db.prepare("INSERT INTO slot(time, attempted, state) VALUES (?, ?, 'pending')").run(scheduled, attempted);
    return 'claimed';
  });
  if (claim !== 'claimed') return claim;

  let response;
  try { response = await fetchOnce(scheduled + GRACE); } catch { response = {}; }
  const http = Number.isInteger(response.http) ? response.http : null;
  const state = http === 200 ? (validPayload(response.bytes) ? 'ok' : 'invalid_payload')
    : (http === null ? 'download_error' : 'http_error');

  return transaction(db, () => {
    const finished = now();
    const finishedUptime = uptimeMs();
    if (!Number.isSafeInteger(finishedUptime) || finishedUptime < 0) throw new Error('Invalid uptime');
    db.prepare('INSERT OR REPLACE INTO request_clock VALUES (1, ?)').run(finishedUptime);
    let digest = null;
    if (state === 'ok') {
      digest = createHash('sha256').update(response.bytes).digest('hex');
      db.prepare('INSERT OR IGNORE INTO payload VALUES (?, ?)').run(digest, gzipSync(response.bytes));
    }
    if (http === 403 || http === 429) db.prepare('UPDATE trial SET halt=? WHERE id=1').run(String(http));
    const updated = db.prepare("UPDATE slot SET state=?, finished=?, http=?, digest=? WHERE time=? AND state='pending'")
      .run(state, finished, http, digest, scheduled);
    if (updated.changes !== 1) throw new Error('Pending claim changed');
    return state;
  });
}

export function recover(db, scheduled, { now, workerStopped, provenHttp }) {
  if (workerStopped !== true || ![undefined, 403, 429].includes(provenHttp)) {
    throw new Error('Recovery requires an exclusive maintenance window');
  }
  transaction(db, () => {
    const result = db.prepare("UPDATE slot SET state='uncertain', finished=?, http=? WHERE time=? AND state='pending'")
      .run(now(), provenHttp ?? null, scheduled);
    if (result.changes !== 1) throw new Error('No matching pending slot');
    db.prepare('UPDATE trial SET halt=COALESCE(halt, ?) WHERE id=1')
      .run(provenHttp === undefined ? 'uncertain' : String(provenHttp));
  });
}

export function publicReport(db, now) {
  const { start, halt } = db.prepare('SELECT start, halt FROM trial WHERE id=1').get();
  const rows = new Map(db.prepare('SELECT time, state FROM slot').all().map(row => [row.time, row.state]));
  const slots = Array.from({ length: COUNT }, (_, index) => {
    const time = start + index * STEP;
    const state = rows.get(time) ?? (now >= time + GRACE ? 'missing' : 'waiting');
    if (!STATES.has(state) && !['missing', 'waiting'].includes(state)) throw new Error('Unknown slot state');
    return { utc: new Date(time).toISOString(), state };
  });
  if (![null, '403', '429', 'uncertain'].includes(halt)) throw new Error('Unknown halt reason');
  return { halt, slots };
}

// The fixture test workflow always sets the offline flag. A future dedicated
// workflow would need the self-hosted runner and explicit rollout profile.
export function liveAllowed(config, env = process.env) {
  if (config.enabled !== true || config.network_enabled !== true || env.FLIGHT_MONITOR_OFFLINE === '1') return false;
  if (env.GITHUB_ACTIONS === 'true') {
    return config.profile === 'self-hosted' && env.RUNNER_ENVIRONMENT === 'self-hosted' &&
      env.FLIGHT_MONITOR_JOB === 'collection';
  }
  return config.profile === 'local';
}

async function download(cutoff) {
  const remaining = cutoff - Date.now();
  if (remaining <= 0) return {};
  const response = await new Promise((done, reject) => {
    get(SOURCE, {
      agent: false,
      headers: { Accept: 'text/plain, application/octet-stream', 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(Math.min(15_000, remaining)),
    }, done).on('error', reject);
  });
  const http = response.statusCode;
  if (http !== 200 || !/^(text\/plain|application\/octet-stream)(?:\s*;|$)/i.test(response.headers['content-type'] ?? '') ||
      !/^identity$/i.test(response.headers['content-encoding'] ?? 'identity')) {
    response.destroy();
    return { http };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > LIMIT) break;
    chunks.push(chunk);
  }
  return { http, bytes: size <= LIMIT ? Buffer.concat(chunks) : undefined };
}

async function main([command, path, startText, slotText]) {
  // Deliberately compiled off in this candidate. Changing it needs a reviewed release.
  const config = { enabled: false, network_enabled: false, profile: 'local' };
  if ((!command || command === 'collect') && !liveAllowed(config)) return { status: 'disabled' };
  if (!['collect', 'init', 'report'].includes(command)) throw new Error('Expected init, report or collect');
  if (!path || !isAbsolute(path)) throw new Error('Expected absolute database path');
  if (command !== 'init') {
    // Check before SQLite can implicitly create a new empty database.
    const { statSync } = await import('node:fs');
    if (!statSync(path).isFile()) throw new Error('Missing persistent database');
  }
  const start = parseScheduledTime(startText);
  const db = open(path, start, command === 'init');
  try {
    if (command === 'init') return { status: 'initialized' };
    if (command === 'report') return publicReport(db, Date.now());
    return { status: await runSlot(db, parseScheduledTime(slotText), { now: Date.now, fetchOnce: download }) };
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
