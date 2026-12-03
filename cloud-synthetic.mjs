import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { slotTime } from './scheduled-time.mjs';
import { gzipSync } from 'node:zlib';
import { validPayload } from './collector.mjs';

const interval = 30 * 60_000;
const grace = 10 * 60_000;
const slots = 336;
export function gitLedger(cwd, remote, production = false) {
  const ref = production ? 'refs/heads/cloud-production-state' : 'refs/heads/cloud-synthetic-state';
  const git = (args, input) => execFileSync('git', args, {
    cwd, input, encoding: 'utf8', timeout: 25_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  function head() {
    const line = git(['ls-remote', '--exit-code', remote, ref]);
    const [sha, name] = line.split('\t');
    if (!/^[0-9a-f]{40}$/.test(sha) || name !== ref) throw new Error('Missing authority');
    return sha;
  }
  return {
    read() {
      const sha = head();
      git(['fetch', '--no-tags', ...(production ? ['--depth=1', '--filter=blob:none'] : []), remote, ref]);
      if (git(['rev-parse', 'FETCH_HEAD']) !== sha) throw new Error('Authority changed during read');
      return { sha, state: JSON.parse(git(['show', sha + ':state.json'])) };
    },
    replace(expected, state, snapshot) {
      const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(state));
      const entries = ['100644 blob ' + blob + '\tstate.json'];
      if (production && expected) {
        entries.push(...git(['ls-tree', expected]).split('\n').filter(line => line.endsWith('.txt.gz')));
      }
      if (production && snapshot) {
        const gzip = git(['hash-object', '-w', '--stdin'], snapshot.bytes);
        entries.push('100644 blob ' + gzip + '\t' + snapshot.slot + '.txt.gz');
      }
      // A filtered production fetch already verified the inherited tree entries.
      const tree = git(production ? ['mktree', '--missing'] : ['mktree'], entries.join('\n') + '\n');
      const parent = expected ? ['-p', expected] : [];
      const label = production ? 'Production cloud state' : 'Synthetic cloud state';
      const sha = git(['commit-tree', tree, ...parent, '-m', label + ' ' + randomUUID()]);
      git(['push', '--force-with-lease=' + ref + ':' + expected, remote, sha + ':' + ref]);
      if (head() !== sha) throw new Error('Commit could not be confirmed');
      return sha;
    },
  };
}

// The sole request here is generated inline. The public ref is fixture-only.
export function runSyntheticSlot(ledger, { start, slot, now = Date.now, fixture = 'ok' }) {
  const { sha, state } = ledger.read();
  if (state.version !== 1 || state.synthetic !== true || state.start !== start ||
      !Array.isArray(state.attempts) || state.attempts.length > slots ||
      ![null, 403, 429, 'uncertain'].includes(state.halt) ||
      state.attempts.some(row => !Number.isSafeInteger(row.slot) ||
        !['pending', 'ok', 'http_error', 'uncertain'].includes(row.status) ||
        (row.status !== 'pending' && !Number.isSafeInteger(row.finished)))) {
    throw new Error('Invalid synthetic authority');
  }
  if (state.halt || state.attempts.some(row => row.status === 'pending')) return 'halted';
  if (state.attempts.some(row => row.slot === slot)) return 'already_attempted';
  const deadline = slot + grace;
  const current = now();
  if (current < slot || current >= deadline) return 'outside_window';
  if (state.attempts.some(row => current - row.finished < interval + 1000)) return 'spacing_guard';

  const pending = { ...state, attempts: [...state.attempts, { slot, status: 'pending' }] };
  let claim;
  try { claim = ledger.replace(sha, pending); } catch { return 'commit_uncertain'; }
  if (now() < current || now() >= deadline || fixture === 'interrupted') return 'pending';

  const http = fixture === '403' ? 403 : fixture === '429' ? 429 : 200;
  const bytes = Buffer.from('1,A,ZZ,,42,,,,,,ZZZ,,,,,,,,,\n');
  if (http === 200 && !validPayload(bytes)) throw new Error('Invalid fixture');
  const finished = now();
  if (finished < current || finished >= deadline) return 'pending';
  const result = { slot, finished, http, status: http === 200 ? 'ok' : 'http_error' };
  if (http === 200) result.gzip = gzipSync(bytes).toString('base64');
  const complete = { ...state, halt: http === 200 ? null : http, attempts: [...state.attempts, result] };
  try { ledger.replace(claim, complete); } catch { return 'commit_uncertain'; }
  return result.status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { start, slot } = slotTime(process.env.TRIAL_START, process.env.SCHEDULED_SLOT);
  const status = runSyntheticSlot(gitLedger(process.cwd(), 'origin'), { start, slot });
  console.log(JSON.stringify({ status }));
  if (status === 'commit_uncertain' || status === 'pending' || status === 'halted') {
    process.exitCode = 1;
  }
}
