 'use strict';

 const fs = require('fs');
 const path = require('path');
 const os = require('os');
 const http = require('node:http');

 const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-download-stats-'));
 process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
 process.env.PSITRANSFER_ADMIN_PASS = 'test-admin-pass';

 // Seed a large statistics index before the app and DB are loaded.
 const SEEDED = 10000;
 const PERF_TOKEN = 'perf-token-0123456789abcdef';
 const seededFiles = {};
 for (let i = 0; i < SEEDED; i += 1) {
   const sid = 'perfsid';
   const key = `key${String(i).padStart(6, '0')}`;
   const fid = `${sid}++${key}`;
   seededFiles[fid] = {
     fid,
     sid,
     key,
     name: 'perf.bin',
     downloadCount: i % 7,
     firstDownloadAt: 1700000000000 + i,
     lastDownloadAt: 1700000001000 + i,
     lastDownload: 1700000001000 + i,
     uploaderToken: PERF_TOKEN,
     notifyUploader: false,
     notifyUrl: null,
     events: [],
   };
 }
 fs.writeFileSync(path.join(tmpDir, '.download-stats.json'), JSON.stringify({
   version: 1,
   files: seededFiles,
   tokens: { [PERF_TOKEN]: ['perfsid'] },
 }));

 const { test, before, after } = require('node:test');
 const assert = require('node:assert');

 const tusMeta = require('../../lib/tusboy/tus-metadata');
 const app = require('../../lib/endpoints');

 const TUS = { 'Tus-Resumable': '1.0.0' };
 const ADMIN = { 'x-passwd': 'test-admin-pass' };
 const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

 let server;
 let port;
 let notifyServer;
 let notifyPort;
 const notifications = [];

 function request(method, pathname, headers = {}, body = null) {
   return new Promise((resolve, reject) => {
     const req = http.request(
       { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
       (res) => {
         const chunks = [];
         res.on('data', chunk => chunks.push(chunk));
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

 async function uploadFile(sid, content, options = {}) {
   const meta = {
     name: options.name || 'file.bin',
     sid,
     retention: options.retention || '3600',
   };
   if (options.token) meta.uploaderToken = options.token;
   if (options.notify) {
     meta.notifyUploader = 'true';
     meta.notifyUrl = `http://127.0.0.1:${notifyPort}/hook`;
   }

   const created = await request('POST', '/files/', {
     ...TUS,
     'Upload-Length': String(content.length),
     'Upload-Metadata': tusMeta.encode(meta),
   });
   assert.strictEqual(created.status, 201, created.body.toString());

   const token = created.headers['x-uploader-token'] || created.headers['x-owner-token'];
   assert.ok(token, 'upload creation response must return an uploader token');
   const fid = decodeURIComponent(created.headers.location.split('/').pop());

   const patched = await request('PATCH', `/files/${encodeURIComponent(fid)}`, {
     ...TUS,
     'Upload-Offset': '0',
     'Content-Type': 'application/offset+octet-stream',
   }, content);
   assert.strictEqual(patched.status, 204, patched.body.toString());
   return { fid, token };
 }

 async function getUploaderStats(token, headers = {}) {
   const res = await request('GET', `/uploader/stats?token=${encodeURIComponent(token)}`, headers);
   assert.strictEqual(res.status, 200, res.body.toString());
   return JSON.parse(res.body.toString());
 }

 async function waitForStats(token, predicate, timeoutMs = 5000) {
   const deadline = Date.now() + timeoutMs;
   let payload;
   while (Date.now() < deadline) {
     payload = await getUploaderStats(token);
     if (predicate(payload)) return payload;
     await sleep(25);
   }
   return payload;
 }

 before(async () => {
   notifyServer = http.createServer((req, res) => {
     const chunks = [];
     req.on('data', chunk => chunks.push(chunk));
     req.on('end', () => {
       notifications.push({
         headers: req.headers,
         body: Buffer.concat(chunks).toString('utf8'),
       });
       res.writeHead(200, { 'Content-Type': 'application/json' });
       res.end('{"ok":true}');
     });
   });
   await new Promise(resolve => notifyServer.listen(0, '127.0.0.1', resolve));
   notifyPort = notifyServer.address().port;

   server = http.createServer(app);
   await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
   port = server.address().port;
 });

 after(async () => {
   server.closeAllConnections();
   await new Promise(resolve => server.close(resolve));
   notifyServer.closeAllConnections();
   await new Promise(resolve => notifyServer.close(resolve));
   await app.db.flushDownloadStats().catch(() => {});
   fs.rmSync(tmpDir, { recursive: true, force: true });
 });

 test('two concurrent downloads of one file are both counted', async () => {
   const sid = 'stats-parallel';
   const { fid, token } = await uploadFile(sid, Buffer.alloc(256 * 1024, 'a'));

   const results = await Promise.all([
     request('GET', `/files/${encodeURIComponent(fid)}`),
     request('GET', `/files/${encodeURIComponent(fid)}`),
   ]);
   assert.deepStrictEqual(results.map(result => result.status), [200, 200]);

   const stats = await waitForStats(token, payload => payload.files[0]?.downloadCount === 2);
   assert.strictEqual(stats.totals.downloads, 2);
   assert.strictEqual(stats.files[0].fid, fid);
   assert.ok(stats.files[0].lastDownloadAt > 0);

   await app.db.flushDownloadStats();
   const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, '.download-stats.json'), 'utf8'));
   assert.strictEqual(persisted.files[fid].downloadCount, 2);
 });

 test('sequential downloads update count and last download time, and public list hides the token', async () => {
   const sid = 'stats-sequential';
   const { fid, token } = await uploadFile(sid, Buffer.from('sequential'));

   assert.strictEqual((await request('GET', `/files/${encodeURIComponent(fid)}`)).status, 200);
   const first = await waitForStats(token, payload => payload.files[0]?.downloadCount === 1);
   const firstAt = first.files[0].lastDownloadAt;
   await sleep(20);

   assert.strictEqual((await request('GET', `/files/${encodeURIComponent(fid)}`)).status, 200);
   const second = await waitForStats(token, payload => payload.files[0]?.downloadCount === 2);
   const secondAt = second.files[0].lastDownloadAt;
   assert.ok(secondAt >= firstAt);

   const listRes = await request('GET', `/${sid}.json`);
   assert.strictEqual(listRes.status, 200);
   const list = JSON.parse(listRes.body.toString());
   const item = list.items.find(candidate => candidate.key === fid.split('++')[1]);
   assert.ok(item);
   assert.strictEqual(item.metadata.downloadCount, 2);
   assert.ok(item.metadata.lastDownload > 0);
   assert.ok(!('uploaderToken' in item.metadata));
   assert.ok(!('ownerToken' in item.metadata));
   assert.ok(!('notifyUrl' in item.metadata));
 });

 test('uploader token is required and admin can query all statistics', async () => {
   const sid = 'stats-auth';
   const { fid, token } = await uploadFile(sid, Buffer.from('auth'));
   assert.strictEqual((await request('GET', `/files/${encodeURIComponent(fid)}`)).status, 200);
   await waitForStats(token, payload => payload.files[0]?.downloadCount === 1);

   assert.strictEqual((await request('GET', '/uploader/stats')).status, 401);
   assert.strictEqual((await request('GET', '/uploader/stats?token=not-a-valid-token')).status, 401);

   const byHeader = await getUploaderStats('', { 'x-uploader-token': token });
   assert.strictEqual(byHeader.files[0].downloadCount, 1);

   const fileStatsPath = `/files/${encodeURIComponent(fid)}/download-stats`;
   assert.strictEqual((await request('GET', fileStatsPath)).status, 401);
   const fileStatsRes = await request('GET', fileStatsPath, { 'x-uploader-token': token });
   assert.strictEqual(fileStatsRes.status, 200, fileStatsRes.body.toString());
   const fileStats = JSON.parse(fileStatsRes.body.toString());
   assert.strictEqual(fileStats.fid, fid);
   assert.strictEqual(fileStats.downloadCount, 1);

   assert.strictEqual((await request('GET', '/admin/download-stats.json')).status, 401);
   assert.strictEqual((await request('GET', '/admin/download-stats.json', { 'x-passwd': 'wrong' })).status, 403);
   const adminRes = await request('GET', '/admin/download-stats.json', ADMIN);
   assert.strictEqual(adminRes.status, 200);
   const admin = JSON.parse(adminRes.body.toString());
   assert.ok(admin.files.some(file => file.fid === fid && file.downloadCount === 1));
   assert.ok(admin.buckets.some(bucket => bucket.sid === sid && bucket.downloadCount === 1));
 });

 test('archive downloads count every file in the bucket', async () => {
   const sid = 'stats-archive';
   const first = await uploadFile(sid, Buffer.from('first-file'));
   const second = await uploadFile(sid, Buffer.from('second-file'));
   assert.strictEqual(first.token, second.token);

   const listRes = await request('GET', `/${sid}.json`);
   const archiveToken = JSON.parse(listRes.body.toString()).archiveToken;
   const archive = await request('GET', `/files/${sid}++${archiveToken}.zip`);
   assert.strictEqual(archive.status, 200);
   assert.ok(archive.body.length > 0);

   const stats = await waitForStats(first.token, payload => (
     payload.files.length === 2 && payload.totals.downloads === 2
   ));
   assert.deepStrictEqual(stats.files.map(file => file.downloadCount).sort(), [1, 1]);
   assert.ok(stats.files.every(file => file.lastDownloadAt > 0));
 });

 test('an opted-in uploader receives a download callback', async () => {
   const sid = 'stats-notify';
   const { fid, token } = await uploadFile(sid, Buffer.from('notify-me'), { notify: true });
   assert.strictEqual((await request('GET', `/files/${encodeURIComponent(fid)}`)).status, 200);

   const deadline = Date.now() + 5000;
   while (notifications.length === 0 && Date.now() < deadline) await sleep(25);
   assert.ok(notifications.length >= 1, 'notification callback was not received');

   const notification = notifications[0];
   assert.strictEqual(notification.headers['x-psitransfer-event'], 'uploader.downloaded');
   const body = JSON.parse(notification.body);
   assert.strictEqual(body.event, 'uploader.downloaded');
   assert.strictEqual(body.fid, fid);
   assert.strictEqual(body.stats.downloadCount, 1);

   const stats = await waitForStats(token, payload => payload.files[0]?.notifyUploader === true);
   assert.strictEqual(stats.files[0].notifyUploader, true);
 });

 test('uploader statistics query over 10k files returns within one second', async () => {
   await app.db.flushDownloadStats();
   const start = performance.now();
   const res = await request('GET', `/uploader/stats?token=${PERF_TOKEN}`);
   const duration = performance.now() - start;
   assert.strictEqual(res.status, 200);
   const payload = JSON.parse(res.body.toString());
   assert.strictEqual(payload.files.length, SEEDED);
   assert.ok(duration < 1000, `statistics query took ${duration.toFixed(1)}ms, expected < 1000ms`);
 });
