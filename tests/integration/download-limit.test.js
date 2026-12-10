'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-download-limit-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'test-admin-pass';

// Seed 10k share links on disk before the app (and its db) is loaded,
// used by the share-stats performance test
const SEEDED = 10000;
for (let i = 0; i < SEEDED; i++) {
  const sid = `seed${ String(i).padStart(6, '0') }`;
  const key = `key${ String(i).padStart(6, '0') }`;
  fs.mkdirSync(path.join(tmpDir, sid));
  fs.writeFileSync(path.join(tmpDir, sid, key), 'x');
  fs.writeFileSync(path.join(tmpDir, sid, `${ key }.json`), JSON.stringify({
    metadata: {
      sid,
      key,
      name: 'seed.bin',
      retention: '3600',
      uploadLength: '1',
      createdAt: String(Date.now()),
      downloadLimit: '3',
    }
  }));
}

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');

const TUS = { 'Tus-Resumable': '1.0.0' };
const ADMIN = { 'x-passwd': 'test-admin-pass' };
const PARALLEL = 10;

let server;
let port;

function request(method, pathname, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// Upload a file via Tus and return its fid (sid++key)
async function upload(sid, content, { retention = '3600', downloadLimit } = {}) {
  const meta = { name: 'file.bin', sid, retention };
  if (downloadLimit !== undefined) meta.downloadLimit = String(downloadLimit);
  const created = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': String(content.length),
    'Upload-Metadata': tusMeta.encode(meta),
  });
  assert.strictEqual(created.status, 201);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
    ...TUS,
    'Upload-Offset': '0',
    'Content-Type': 'application/offset+octet-stream',
  }, content);
  assert.strictEqual(patched.status, 204);
  return fid;
}

async function stats(sid) {
  const res = await request('GET', '/admin/share-stats.json', ADMIN);
  assert.strictEqual(res.status, 200);
  const all = JSON.parse(res.body.toString());
  return sid ? all[sid] : all;
}

// Wait until the server-side finish/close handlers have run
const tick = () => new Promise(resolve => setTimeout(resolve, 100));

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('download limit blocks downloads and the share page once reached', async () => {
  const sid = 'limitbasic';
  const fid = await upload(sid, Buffer.from('limited'), { downloadLimit: 2 });

  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
  await tick();
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
  await tick();

  // limit reached: downloads are refused with a clear message
  const third = await request('GET', `/files/${ fid }`);
  assert.strictEqual(third.status, 410);
  assert.match(third.body.toString(), /Download limit reached/);

  // the share page and its json representation are invalidated too
  const page = await request('GET', `/${ sid }`);
  assert.strictEqual(page.status, 410);
  assert.match(page.body.toString(), /Download limit reached/);
  const json = await request('GET', `/${ sid }.json`);
  assert.strictEqual(json.status, 410);
  assert.match(json.body.toString(), /Download limit reached/);

  const stat = await stats(sid);
  assert.strictEqual(stat.limit, 2);
  assert.strictEqual(stat.count, 2);
  assert.strictEqual(stat.remaining, 0);
  assert.strictEqual(stat.exhausted, true);
});

test('concurrent downloads are all counted and never exceed the limit', async () => {
  const sid = 'limitparallel';
  const fid = await upload(sid, Buffer.alloc(1024 * 1024, 'a'), { downloadLimit: 2 });

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () => request('GET', `/files/${ fid }`))
  );
  assert.strictEqual(results.filter(r => r.status === 200).length, 2);
  assert.strictEqual(results.filter(r => r.status === 410).length, PARALLEL - 2);

  await tick();
  const stat = await stats(sid);
  assert.strictEqual(stat.count, 2);
});

test('aborted downloads do not consume the limit', async () => {
  const sid = 'limitabort';
  const fid = await upload(sid, Buffer.alloc(32 * 1024 * 1024, 'a'), { downloadLimit: 1 });

  await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: `/files/${ fid }`, agent: false }, (res) => {
      assert.strictEqual(res.statusCode, 200);
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', (e) => e.code === 'ECONNRESET' ? resolve() : reject(e));
  });
  await tick();

  // the aborted download gave its slot back
  const stat = await stats(sid);
  assert.strictEqual(stat.count, 0);
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
});

test('HEAD requests do not consume the limit', async () => {
  const sid = 'limithead';
  const fid = await upload(sid, Buffer.from('head'), { downloadLimit: 1 });

  assert.strictEqual((await request('HEAD', `/files/${ fid }`)).status, 200);
  await tick();
  assert.strictEqual((await stats(sid)).count, 0);

  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
  await tick();
  assert.strictEqual((await request('HEAD', `/files/${ fid }`)).status, 410);
});

test('admin can reset the counter and modify the limit', async () => {
  const sid = 'limitadmin';
  const fid = await upload(sid, Buffer.from('admin'), { downloadLimit: 1 });

  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
  await tick();
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 410);

  // admin endpoints require the password
  assert.strictEqual((await request('POST', `/admin/share/${ sid }/reset`)).status, 401);
  assert.strictEqual((await request('POST', `/admin/share/${ sid }/reset`, { 'x-passwd': 'wrong' })).status, 403);

  // reset the counter: the link works again
  const reset = await request('POST', `/admin/share/${ sid }/reset`, ADMIN);
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(JSON.parse(reset.body.toString()).count, 0);
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
  await tick();
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 410);

  // raise the limit: more downloads become possible
  const raised = await request('POST', `/admin/share/${ sid }/limit`,
    { ...ADMIN, 'Content-Type': 'application/json' }, JSON.stringify({ limit: 3 }));
  assert.strictEqual(raised.status, 200);
  assert.deepStrictEqual(JSON.parse(raised.body.toString()),
    { limit: 3, count: 1, remaining: 2, exhausted: false });
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
  await tick();

  // invalid limits are rejected
  assert.strictEqual((await request('POST', `/admin/share/${ sid }/limit`,
    { ...ADMIN, 'Content-Type': 'application/json' }, JSON.stringify({ limit: -5 }))).status, 400);
  assert.strictEqual((await request('POST', `/admin/share/${ sid }/limit`,
    { ...ADMIN, 'Content-Type': 'application/json' }, JSON.stringify({ limit: 'abc' }))).status, 400);

  // clear the limit: unlimited downloads
  const cleared = await request('POST', `/admin/share/${ sid }/limit`,
    { ...ADMIN, 'Content-Type': 'application/json' }, JSON.stringify({ limit: null }));
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(JSON.parse(cleared.body.toString()).limit, null);
  for (let i = 0; i < 5; i++) {
    assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);
    await tick();
  }

  // unknown share link
  assert.strictEqual((await request('POST', '/admin/share/nope/reset', ADMIN)).status, 404);
  assert.strictEqual((await request('POST', '/admin/share/nope/limit',
    { ...ADMIN, 'Content-Type': 'application/json' }, JSON.stringify({ limit: 1 }))).status, 404);
});

test('invalid downloadLimit upload metadata is rejected', async () => {
  const meta = { name: 'file.bin', sid: 'limitinvalid', retention: '3600', downloadLimit: '1.5' };
  const res = await request('POST', '/files/', {
    ...TUS,
    'Upload-Length': '1',
    'Upload-Metadata': tusMeta.encode(meta),
  });
  assert.strictEqual(res.status, 400);
});

test('download counts survive a restart (persisted to disk)', async () => {
  const sid = 'limitpersist';
  const fid = await upload(sid, Buffer.from('persist'), { downloadLimit: 5 });
  assert.strictEqual((await request('GET', `/files/${ fid }`)).status, 200);

  // counts are persisted debounced
  await new Promise(resolve => setTimeout(resolve, 500));
  const counts = JSON.parse(fs.readFileSync(path.join(tmpDir, '.download-counts.json'), 'utf8'));
  assert.strictEqual(counts[sid], 1);
});

test('share-stats for 10k share links returns within 500ms', async () => {
  // wait until the db has imported all seeded buckets
  let all = {};
  const deadline = Date.now() + 60 * 1000;
  while (Date.now() < deadline) {
    all = await stats();
    if (Object.keys(all).length >= SEEDED) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(Object.keys(all).length >= SEEDED,
    `expected at least ${ SEEDED } share links, got ${ Object.keys(all).length }`);
  assert.deepStrictEqual(all['seed000000'], { limit: 3, count: 0, remaining: 3, exhausted: false });

  // warmup, then measure
  await stats();
  const start = performance.now();
  const res = await request('GET', '/admin/share-stats.json', ADMIN);
  const duration = performance.now() - start;
  assert.strictEqual(res.status, 200);
  assert.ok(Object.keys(JSON.parse(res.body.toString())).length >= SEEDED);
  assert.ok(duration < 500, `share-stats took ${ duration.toFixed(0) }ms, expected < 500ms`);
});
