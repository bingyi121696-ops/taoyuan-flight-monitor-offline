export const d1SnapshotBytes = 500_000;
export const d1TrialBytes = 336 * d1SnapshotBytes;
export const gitSnapshotBytes = 1_000_000;
const stateLimit = 65_536;

export function workerClient(base, token, request = fetch) {
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || !token) throw new Error('Invalid production Worker configuration');
  return async (path, body) => {
    const response = await request(new URL(path, url), {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { authorization: 'Bearer ' + token },
      body, signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error('Production Worker HTTP ' + response.status);
    return response.json();
  };
}

export function d1Ledger(call) {
  return {
    read: () => call('/state'),
    async replace(expected, state, snapshot) {
      const meta = Buffer.from(JSON.stringify({ expected, state, slot: snapshot?.slot }));
      if (meta.length > stateLimit) throw new Error('State too large');
      const size = Buffer.alloc(4);
      size.writeUInt32BE(meta.length);
      const { sha } = await call('/replace', Buffer.concat([size, meta, snapshot?.bytes ?? Buffer.alloc(0)]));
      if (!/^[a-f0-9-]{36}$/.test(sha)) throw new Error('Missing D1 write confirmation');
      return sha;
    },
  };
}

const update = `UPDATE authority SET revision=?, state=?, bytes=bytes+?
  WHERE id=1 AND revision=? AND bytes+?<=? AND bytes+?=?
    AND json_extract(state, '$.start')=? AND json_extract(state, '$.limit')=?`;
const insert = 'INSERT INTO snapshot(slot, gzip) SELECT ?, unhex(?) WHERE EXISTS (SELECT 1 FROM authority WHERE id=1 AND revision=?)';
const response = (value, status = 200) => Response.json(value, {
  status, headers: { 'cache-control': 'no-store' },
});

export async function productionIO(request, env) {
  if (env.IO_ENABLED !== '1' || request.method !== 'POST' ||
      !env.IO_TOKEN || request.headers.get('authorization') !== 'Bearer ' + env.IO_TOKEN) {
    return response({}, 404);
  }
  const route = new URL(request.url).pathname;
  if (route === '/clock') return response({ utc: Date.now() });
  if (env.STORAGE_MODE !== 'd1' || !env.DB) return response({}, 404);
  try {
    if (route === '/state') {
      const row = await env.DB.prepare('SELECT revision AS sha, state, bytes FROM authority WHERE id=1').first();
      if (!row) return response({}, 409);
      const state = JSON.parse(row.state);
      if (state.bytes !== row.bytes) return response({}, 409);
      return response({ sha: row.sha, state });
    }
    if (route !== '/replace') return response({}, 404);
    const limit = Number(env.D1_TRIAL_BYTES);
    if (!Number.isSafeInteger(limit) || limit < d1SnapshotBytes || limit > d1TrialBytes) return response({}, 409);
    const length = Number(request.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length < 5 || length > 4 + stateLimit + d1SnapshotBytes) return response({}, 413);
    const body = await request.arrayBuffer();
    if (body.byteLength !== length) return response({}, 400);
    const size = new DataView(body).getUint32(0);
    if (!size || size > stateLimit || size + 4 > length) return response({}, 400);
    const { expected, state, slot } = JSON.parse(new TextDecoder().decode(new Uint8Array(body, 4, size)));
    const bytes = new Uint8Array(body, 4 + size);
    if (!/^[a-f0-9-]{36}$/.test(expected) || state?.mode !== 'd1' || state.limit !== limit ||
        (bytes.length ? !Number.isSafeInteger(slot) : slot !== undefined) ||
        !Number.isSafeInteger(state.start) || !Number.isSafeInteger(state.bytes) ||
        bytes.length > d1SnapshotBytes) return response({}, 400);
    const sha = crypto.randomUUID();
    const statements = [env.DB.prepare(update).bind(sha, JSON.stringify(state), bytes.length, expected,
      bytes.length, limit, bytes.length, state.bytes, state.start, limit)];
    if (bytes.length) statements.push(env.DB.prepare(insert).bind(slot, bytes.toHex(), sha));
    const results = await env.DB.batch(statements);
    if (results.some(result => !result.success) || results[0].meta.changes !== 1 ||
        (bytes.length && results[1].meta.changes !== 1)) return response({}, 409);
    return response({ sha });
  } catch {
    // Do not return SQL errors, state or payload bytes to the runner log.
    return response({}, 503);
  }
}
