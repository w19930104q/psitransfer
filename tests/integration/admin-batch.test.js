'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-admin-batch-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'admin-batch-pass';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const tusMeta = require('../../lib/tusboy/tus-metadata');

const TUS = { 'Tus-Resumable': '1.0.0' };
const ADMIN = { 'x-passwd': 'admin-batch-pass' };
const PERF_COUNT = 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function seedFile(sid, key, options = {}) {
  const {
    size = 1,
    createdAt = Date.now(),
    retention = '3600',
    metadata = {},
    content = null,
  } = options;
  const dir = path.join(tmpDir, sid);
  fs.mkdirSync(dir, { recursive: true });
  const data = content || Buffer.alloc(size, String(key).slice(0, 1) || 'x');
  fs.writeFileSync(path.join(dir, key), data);
  fs.writeFileSync(path.join(dir, `${ key }.json`), JSON.stringify({
    metadata: {
      sid,
      key,
      name: `${ key }.bin`,
      retention,
      uploadLength: String(data.length),
      createdAt: String(createdAt),
      ...metadata,
    },
  }));
}

// Seed the performance bucket before the app imports its data directory.
for (let i = 0; i < PERF_COUNT; i++) {
  seedFile('perf1000', `perf-${ String(i).padStart(4, '0') }`, {
    size: 1,
    createdAt: Date.now() - i * 1000,
  });
}
seedFile('filtertime', 'old-file', { createdAt: Date.now() - 10 * 86400_000 });
seedFile('filtertime', 'new-file', { createdAt: Date.now() - 60_000 });
seedFile('filtersize', 'small', { size: 10, content: Buffer.alloc(10, 'a') });
seedFile('filtersize', 'large', { size: 1000, content: Buffer.alloc(1000, 'b') });
seedFile('extendcase', 'expired-old', {
  createdAt: Date.now() - 2 * 3600_000,
  retention: '3600',
});
seedFile('targetcase', 'delete-me', { size: 3 });
seedFile('targetcase', 'keep-me', { size: 4 });

// Load the app only after seeded files exist; DB scans the data directory once.
const app = require('../../lib/endpoints');

let server;
let port;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function adminRequest(method, route, payload, headers = {}) {
  const body = payload === undefined ? null : JSON.stringify(payload);
  return request(method, route, {
    ...ADMIN,
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  }, body);
}

async function adminPreview(filter) {
  const res = await adminRequest('POST', '/admin/batch/preview', { filter });
  assert.strictEqual(res.status, 200, res.body.toString());
  return JSON.parse(res.body.toString());
}

async function waitForCount(filter, expected, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await adminPreview(filter);
    if (last.count >= expected) return last;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${ expected } files, last count=${ last && last.count }`);
}

async function upload(sid, content, retention = '3600') {
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode({ name: 'race.bin', sid, retention }),
  });
  assert.strictEqual(created.status, 201, created.body.toString());
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204, patched.body.toString());
  return fid;
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

before(async () => {
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  await waitForCount({ sid: 'perf1000' }, PERF_COUNT);
});

after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('batch preview requires the admin password and validates filters', async () => {
  const noAuth = await request('POST', '/admin/batch/preview', { 'Content-Type': 'application/json' },
    JSON.stringify({ filter: {} }));
  assert.strictEqual(noAuth.status, 401);

  const wrongPass = await adminRequest('POST', '/admin/batch/preview', { filter: {} }, {
    'x-passwd': 'wrong-password',
  });
  assert.strictEqual(wrongPass.status, 403);

  const invalid = await adminRequest('POST', '/admin/batch/preview', {
    filter: { minSize: 100, maxSize: 10 },
  });
  assert.strictEqual(invalid.status, 400);
  assert.match(invalid.body.toString(), /minSize/);

  const badDate = await adminRequest('POST', '/admin/batch/preview', {
    filter: { createdAfter: 'not-a-date' },
  });
  assert.strictEqual(badDate.status, 400);
});

test('preview counts upload-time and size filters before an operation', async () => {
  const timeFilter = {
    sid: 'filtertime',
    createdAfter: Date.now() - 5 * 86400_000,
    createdBefore: Date.now() + 86400_000,
  };
  const timePreview = await adminPreview(timeFilter);
  assert.strictEqual(timePreview.count, 1);
  assert.strictEqual(timePreview.files[0].key, 'new-file');

  const sizePreview = await adminPreview({ sid: 'filtersize', minSize: 100 });
  assert.strictEqual(sizePreview.count, 1);
  assert.strictEqual(sizePreview.files[0].key, 'large');
  assert.strictEqual(sizePreview.totalSize, 1000);

  const getPreview = await request(
    'GET',
    '/admin/batch/preview?sid=filtersize&minSize=100',
    ADMIN
  );
  assert.strictEqual(getPreview.status, 200);
  const getBody = JSON.parse(getPreview.body.toString());
  assert.strictEqual(getBody.count, 1);
  assert.strictEqual(getBody.files[0].key, 'large');

  const noMatch = await adminPreview({ sid: 'filtersize', minSize: 10_000 });
  assert.strictEqual(noMatch.count, 0);
  assert.strictEqual(noMatch.totalSize, 0);
});

test('batch extension moves expiry forward and persists explicit expiresAt', async () => {
  const before = await adminPreview({ sid: 'extendcase' });
  assert.strictEqual(before.count, 1);
  const original = JSON.parse(fs.readFileSync(path.join(tmpDir, 'extendcase', 'expired-old.json'), 'utf8'));
  assert.ok(Date.now() - Number(original.metadata.createdAt) > 3600_000);

  const res = await adminRequest('POST', '/admin/batch/extend', {
    filter: { sid: 'extendcase' },
    extendSeconds: 86400,
  });
  assert.strictEqual(res.status, 200, res.body.toString());
  const body = JSON.parse(res.body.toString());
  assert.strictEqual(body.updated, 1);
  assert.strictEqual(body.failed.length, 0);
  assert.ok(body.files[0].expiresAt > Date.now() + 80_000_000);

  const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, 'extendcase', 'expired-old.json'), 'utf8'));
  assert.strictEqual(persisted.metadata.expiresAt, body.files[0].expiresAt);

  const stillExpiredFilter = await adminPreview({ sid: 'extendcase', expiredOnly: true });
  assert.strictEqual(stillExpiredFilter.count, 0);
});

test('explicit target selection deletes only referenced files', async () => {
  const res = await adminRequest('POST', '/admin/batch/delete', {
    targets: [
      { sid: 'targetcase', key: 'delete-me' },
      { sid: 'targetcase', key: 'missing' },
    ],
  });
  assert.strictEqual(res.status, 200, res.body.toString());
  const body = JSON.parse(res.body.toString());
  assert.strictEqual(body.requested, 2);
  assert.strictEqual(body.deleted, 1);
  assert.deepStrictEqual(body.missing, ['targetcase++missing']);

  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'targetcase', 'delete-me')), false);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'targetcase', 'delete-me.json')), false);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'targetcase', 'keep-me')), true);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'targetcase', 'keep-me.json')), true);
});

test('deleting 1000 filtered files completes within 5 seconds', async () => {
  await waitForCount({ sid: 'perf1000' }, PERF_COUNT);
  const started = performance.now();
  const res = await adminRequest('POST', '/admin/batch/delete', { filter: { sid: 'perf1000' } });
  const elapsed = performance.now() - started;
  assert.strictEqual(res.status, 200, res.body.toString());
  const body = JSON.parse(res.body.toString());
  assert.strictEqual(body.requested, PERF_COUNT);
  assert.strictEqual(body.deleted, PERF_COUNT);
  assert.strictEqual(body.failed.length, 0);
  assert.ok(body.durationMs < 5000, `server batch duration ${ body.durationMs }ms`);
  assert.ok(elapsed < 5000, `HTTP batch elapsed ${ elapsed.toFixed(1) }ms`);

  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'perf1000')), false);
  const leftovers = walkFiles(tmpDir).filter(file => /\.tmp$/.test(file) || file.includes('perf1000'));
  assert.deepStrictEqual(leftovers, []);

  const preview = await adminPreview({ sid: 'perf1000' });
  assert.strictEqual(preview.count, 0);
});

test('batch deletion cancels an active download explicitly and removes the files', { timeout: 15000 }, async () => {
  const sid = 'downloadrace';
  const content = Buffer.alloc(128 * 1024 * 1024, 'a');
  const fid = await upload(sid, content);
  const dataPath = path.join(tmpDir, sid, fid.split('++')[1]);
  assert.ok(fs.existsSync(dataPath));

  let resolveFirstData;
  const firstData = new Promise(resolve => { resolveFirstData = resolve; });
  let firstChunkSeen = false;
  let raceRequest;
  const downloadOutcome = new Promise(resolve => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: `/files/${ fid }`,
      headers: { 'Accept-Encoding': 'identity' },
      agent: false,
    }, res => {
      assert.strictEqual(res.statusCode, 200);
      res.on('data', () => {
        if (firstChunkSeen) return;
        firstChunkSeen = true;
        resolveFirstData();
      });
      res.on('end', () => resolve({ outcome: 'completed', status: res.statusCode }));
      res.on('error', error => resolve({ outcome: 'stream-error', error: error.code }));
      res.on('close', () => resolve({
        outcome: res.complete ? 'completed' : 'closed-before-end',
        status: res.statusCode,
        complete: res.complete,
      }));
    });
    raceRequest = req;
    req.on('error', error => resolve({ outcome: 'request-error', error: error.code }));
    req.on('close', () => resolve({ outcome: 'request-closed' }));
  });

  await firstData;

  const deleteRes = await adminRequest('POST', '/admin/batch/delete', { filter: { sid } });
  assert.strictEqual(deleteRes.status, 200, deleteRes.body.toString());
  const deleted = JSON.parse(deleteRes.body.toString());
  assert.strictEqual(deleted.deleted, 1);
  assert.ok(deleted.canceledDownloads >= 1, `expected tracker cancellation, got ${ deleted.canceledDownloads }`);

  const outcome = await Promise.race([
    downloadOutcome,
    sleep(5000).then(() => ({ outcome: 'client-timeout' })),
  ]);
  raceRequest?.destroy();
  assert.ok(
    ['completed', 'closed-before-end', 'request-closed', 'stream-error', 'request-error'].includes(outcome.outcome)
      || ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED'].includes(outcome.error),
    `unexpected download outcome ${ JSON.stringify(outcome) }`
  );
  if (outcome.outcome === 'stream-error' || outcome.outcome === 'request-error') {
    assert.ok(['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED'].includes(outcome.error));
  }

  assert.strictEqual(fs.existsSync(dataPath), false);
  assert.strictEqual(fs.existsSync(`${ dataPath }.json`), false);
  const temps = walkFiles(tmpDir).filter(file => /\.tmp$/.test(file));
  assert.deepStrictEqual(temps, []);

  const after = await request('GET', `/files/${ fid }`);
  assert.strictEqual(after.status, 404);
});

test('batch operations return an empty successful result for no matches', async () => {
  const deleteRes = await adminRequest('POST', '/admin/batch/delete', {
    filter: { sid: 'does-not-exist' },
  });
  assert.strictEqual(deleteRes.status, 200);
  const deleted = JSON.parse(deleteRes.body.toString());
  assert.strictEqual(deleted.deleted, 0);
  assert.strictEqual(deleted.requested, 0);

  const extendRes = await adminRequest('POST', '/admin/batch/extend', {
    filter: { sid: 'does-not-exist' },
    extendSeconds: 3600,
  });
  assert.strictEqual(extendRes.status, 200);
  assert.strictEqual(JSON.parse(extendRes.body.toString()).updated, 0);
});
