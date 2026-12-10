 'use strict';

 const fs = require('fs');
 const path = require('path');
 const os = require('os');
 const http = require('node:http');
 const { performance } = require('node:perf_hooks');

 const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-user-quota-'));
 process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
 process.env.PSITRANSFER_ADMIN_PASS = 'quota-admin-pass';
 process.env.PSITRANSFER_DEFAULT_USER_STORAGE_LIMIT = String(2000);
 process.env.PSITRANSFER_DEFAULT_USER_RETENTION_LIMIT = '3600';

 const { test, before, after } = require('node:test');
 const assert = require('node:assert');

 const tusMeta = require('../../lib/tusboy/tus-metadata');
 const app = require('../../lib/endpoints');
 const { QuotaStore } = require('../../lib/quotas');

 const TUS = { 'Tus-Resumable': '1.0.0' };
 const PATCH_HEADERS = { ...TUS, 'Content-Type': 'application/offset+octet-stream' };
 const ADMIN = { 'x-passwd': 'quota-admin-pass' };
 const ADMIN_JSON = { ...ADMIN, 'Content-Type': 'application/json' };

 let server;
 let port;

 function request(method, pathname, headers = {}, body = null) {
   return new Promise((resolve, reject) => {
     const req = http.request(
       { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
       (res) => {
         const chunks = [];
         res.on('data', chunk => chunks.push(chunk));
         res.on('end', () => {
           const raw = Buffer.concat(chunks);
           let json = null;
           if (raw.length) {
             try { json = JSON.parse(raw.toString('utf8')); } catch {}
           }
           resolve({ status: res.statusCode, headers: res.headers, body: raw, json });
         });
       }
     );
     req.on('error', reject);
     if (body != null) req.write(body);
     req.end();
   });
 }

 async function getQuota(userId, headers = {}) {
   const query = userId ? `?userId=${ encodeURIComponent(userId) }` : '';
   const res = await request('GET', `/quota.json${ query }`, headers);
   assert.strictEqual(res.status, 200, res.body.toString());
   return res.json;
 }

 async function createUpload(options = {}) {
   const {
     sid = `sid-${ Math.random().toString(16).slice(2) }`,
     userId = 'alice',
     length = 10,
     retention = '3600',
     metadata = {},
     headers = {},
   } = options;
   const meta = { name: 'file.bin', sid, retention, ...metadata };
   if (userId !== null && userId !== undefined) meta.userId = userId;
   return request('POST', '/files/', {
     ...TUS,
     'Upload-Length': String(length),
     'Upload-Metadata': tusMeta.encode(meta),
     ...headers,
   });
 }

 async function uploadFile(options = {}) {
   const content = options.content || Buffer.alloc(options.length || 10, 'a');
   const created = await createUpload({ ...options, length: content.length });
   if (created.status !== 201) return { created };
   const fid = decodeURIComponent(created.headers.location.split('/').pop());
   const patch = await request(
     'PATCH',
     `/files/${ encodeURIComponent(fid) }`,
     { ...PATCH_HEADERS, 'Upload-Offset': '0' },
     content
   );
   return { created, patch, fid };
 }

 before(async () => {
   server = http.createServer(app);
   await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
   port = server.address().port;
 });

 after(async () => {
   server.closeAllConnections();
   await new Promise(resolve => server.close(resolve));
   fs.rmSync(tmpDir, { recursive: true, force: true });
 });

 test('users can read their effective quota and admin endpoints require the password', async () => {
   const quota = await getQuota('alice');
   assert.strictEqual(quota.userId, 'alice');
   assert.strictEqual(quota.storageLimit, 2000);
   assert.strictEqual(quota.retentionLimit, 3600);
   assert.strictEqual(quota.usedBytes, 0);
   assert.strictEqual(quota.fileCount, 0);
   assert.strictEqual(quota.availableBytes, 2000);

   const alias = await request('GET', '/api/users/alice/quota');
   assert.strictEqual(alias.status, 200);
   assert.strictEqual(alias.json.storageLimit, 2000);

   assert.strictEqual((await request('GET', '/admin/user-quotas.json')).status, 401);
   assert.strictEqual((await request('GET', '/admin/user-quotas.json', { 'x-passwd': 'wrong' })).status, 403);
   const list = await request('GET', '/admin/user-quotas.json', ADMIN);
   assert.strictEqual(list.status, 200);
   assert.deepStrictEqual(list.json, {});
 });

 test('a successful upload counts against the user storage quota', async () => {
   const result = await uploadFile({
     sid: 'quota-basic',
     userId: 'alice',
     content: Buffer.alloc(1000, 'a'),
   });
   assert.strictEqual(result.created.status, 201, result.created.body.toString());
   assert.strictEqual(result.patch.status, 204, result.patch.body.toString());

   const quota = await getQuota('alice', { 'x-user-id': 'alice' });
   assert.strictEqual(quota.fileCount, 1);
   assert.ok(quota.usedBytes >= 1000, `usedBytes=${ quota.usedBytes }`);
   assert.strictEqual(quota.availableBytes, 1000);
   assert.strictEqual(quota.exceeded, false);
 });

 test('upload exceeding storage quota is rejected with an explicit JSON error and creates nothing', async () => {
   const sid = 'quota-over-limit';
   const blocked = await createUpload({ sid, userId: 'alice', length: 1500 });
   assert.strictEqual(blocked.status, 413);
   assert.strictEqual(blocked.json.code, 'USER_STORAGE_QUOTA_EXCEEDED');
   assert.match(blocked.json.message, /quota/i);
  assert.match(blocked.json.message, /(?:2000|KiB)/i);
   assert.strictEqual(blocked.json.details.usedBytes, 1000);
   assert.strictEqual(blocked.json.details.requestedBytes, 1500);
   assert.strictEqual(blocked.json.details.limitBytes, 2000);
   assert.ok(!blocked.headers.location);
   assert.ok(!fs.existsSync(path.join(tmpDir, sid)));

   const quota = await getQuota('alice');
   assert.strictEqual(quota.fileCount, 1);
   assert.strictEqual(quota.usedBytes, 1000);
 });

 test('retention above the user maximum is rejected', async () => {
   const blocked = await createUpload({
     sid: 'quota-retention-limit',
     userId: 'bob',
     length: 10,
     retention: '86400',
   });
   assert.strictEqual(blocked.status, 400);
   assert.strictEqual(blocked.json.code, 'USER_RETENTION_LIMIT_EXCEEDED');
   assert.match(blocked.json.message, /retention/i);
   assert.strictEqual(blocked.json.details.retentionSeconds, 86400);
   assert.strictEqual(blocked.json.details.limitSeconds, 3600);
   assert.ok(!blocked.headers.location);
 });

 test('admin can raise storage and retention limits and the new policy applies immediately', async () => {
   const update = await request(
     'POST',
     '/admin/users/alice/quota',
     ADMIN_JSON,
     JSON.stringify({ storageLimit: 5000, retentionLimit: 86400 })
   );
   assert.strictEqual(update.status, 200, update.body.toString());
   assert.strictEqual(update.json.userId, 'alice');
   assert.strictEqual(update.json.storageLimit, 5000);
   assert.strictEqual(update.json.retentionLimit, 86400);
   assert.strictEqual(update.json.source, 'user');

   const result = await uploadFile({
     sid: 'quota-admin-raised',
     userId: 'alice',
     content: Buffer.alloc(1500, 'b'),
     retention: '86400',
   });
   assert.strictEqual(result.created.status, 201, result.created.body.toString());
   assert.strictEqual(result.patch.status, 204, result.patch.body.toString());

   const quota = await getQuota('alice');
   assert.strictEqual(quota.fileCount, 2);
   assert.strictEqual(quota.usedBytes, 2500);
   assert.strictEqual(quota.availableBytes, 2500);
   assert.strictEqual(quota.retentionLimit, 86400);
 });

 test('admin validates quota values and can clear limits', async () => {
   const invalidStorage = await request(
     'POST', '/admin/users/alice/quota', ADMIN_JSON, JSON.stringify({ storageLimit: -1 })
   );
   assert.strictEqual(invalidStorage.status, 400);
   assert.strictEqual(invalidStorage.json.code, 'INVALID_QUOTA_LIMIT');

   const invalidRetention = await request(
     'POST', '/admin/users/alice/quota', ADMIN_JSON, JSON.stringify({ retentionLimit: 0 })
   );
   assert.strictEqual(invalidRetention.status, 400);

   const emptyPatch = await request('POST', '/admin/users/alice/quota', ADMIN_JSON, '{}');
   assert.strictEqual(emptyPatch.status, 400);

   const cleared = await request(
     'POST', '/admin/users/alice/quota', ADMIN_JSON,
     JSON.stringify({ storageLimit: null, retentionLimit: null })
   );
   assert.strictEqual(cleared.status, 200, cleared.body.toString());
   assert.strictEqual(cleared.json.storageLimit, null);
   assert.strictEqual(cleared.json.retentionLimit, null);

   const result = await uploadFile({
     sid: 'quota-cleared',
     userId: 'alice',
     content: Buffer.alloc(10240, 'c'),
     retention: '4838400',
   });
   assert.strictEqual(result.created.status, 201, result.created.body.toString());
   assert.strictEqual(result.patch.status, 204, result.patch.body.toString());
 });

 test('user identity can come from headers or alternative metadata keys', async () => {
   const byHeader = await uploadFile({
     sid: 'quota-header-identity',
     userId: null,
     headers: { 'x-user-id': 'header-user' },
     content: Buffer.from('header identity'),
   });
   assert.strictEqual(byHeader.created.status, 201, byHeader.created.body.toString());
   assert.strictEqual(byHeader.patch.status, 204);
   const headerQuota = await getQuota(null, { 'x-user-id': 'header-user' });
   assert.strictEqual(headerQuota.userId, 'header-user');
   assert.ok(headerQuota.usedBytes >= Buffer.byteLength('header identity'));

   const byMetadataAlias = await uploadFile({
     sid: 'quota-metadata-alias',
     userId: null,
     metadata: { user: 'meta-user' },
     content: Buffer.from('metadata alias'),
   });
   assert.strictEqual(byMetadataAlias.created.status, 201, byMetadataAlias.created.body.toString());
   assert.strictEqual(byMetadataAlias.patch.status, 204);
   const metaQuota = await getQuota('meta-user');
   assert.strictEqual(metaQuota.userId, 'meta-user');
   assert.ok(metaQuota.fileCount === 1);

   const invalid = await createUpload({
     sid: 'quota-invalid-id',
     userId: '../evil',
     length: 1,
   });
   assert.strictEqual(invalid.status, 400);
   assert.strictEqual(invalid.json.code, 'INVALID_USER_ID');
 });

 test('quota policies persist across QuotaStore reloads and appear in the admin map', async () => {
   const policyFile = path.join(tmpDir, '.user-quotas.json');
   const saved = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
   assert.strictEqual(saved.version, 1);
   assert.ok(saved.users.alice);
   assert.strictEqual(saved.users.alice.storageLimit, null);
   assert.strictEqual(saved.users.alice.retentionLimit, null);

   const reloaded = new QuotaStore({
     file: policyFile,
     defaults: { storageLimit: 2000, retentionLimit: 3600 },
   });
   assert.strictEqual(reloaded.policy('alice').storageLimit, null);
   assert.strictEqual(reloaded.policy('alice').retentionLimit, null);
   assert.strictEqual(reloaded.policy('unknown-user').storageLimit, 2000);

   const list = await request('GET', '/admin/user-quotas.json', ADMIN);
   assert.strictEqual(list.status, 200);
   assert.ok(list.json.alice);
   assert.ok(list.json['header-user']);
   assert.ok(list.json['meta-user']);
   assert.ok(list.json.alice.fileCount >= 3);
 });

 test('REST aliases for quota reads and updates work', async () => {
   const put = await request(
     'PUT',
     '/admin/users/bob/quota',
     ADMIN_JSON,
     JSON.stringify({ storageLimit: 3000, retentionLimit: 3600 })
   );
   assert.strictEqual(put.status, 200, put.body.toString());
   assert.strictEqual(put.json.storageLimit, 3000);
   assert.strictEqual(put.json.retentionLimit, 3600);

   const singular = await request('GET', '/admin/user-quota/bob', ADMIN);
   assert.strictEqual(singular.status, 200);
   assert.strictEqual(singular.json.userId, 'bob');

   const bundle = await request('GET', '/admin/quotas', ADMIN);
   assert.strictEqual(bundle.status, 200);
   assert.strictEqual(bundle.json.users.bob.storageLimit, 3000);

   const userAlias = await request('GET', '/api/quota/bob');
   assert.strictEqual(userAlias.status, 200);
   assert.strictEqual(userAlias.json.storageLimit, 3000);
 });

 test('quota accounting is O(1) and does not add per-chunk work to a large streamed upload', async () => {
   const seededUsers = 3000;
   const seedStart = performance.now();
   for (let i = 0; i < seededUsers; i += 1) {
     const userId = `perf${ String(i).padStart(5, '0') }`;
     app.db.add(`perf-bucket-${ i }`, `perf-key-${ i }`, {
       metadata: { userId, uploadLength: '1', retention: '3600' },
       size: 1,
     });
   }
   assert.ok(performance.now() - seedStart < 1000);

   assert.strictEqual(app.db.userUsage('perf00000').bytes, 1);
   assert.strictEqual(app.db.userUsage('perf02999').files, 1);

   const statsStart = performance.now();
   const stats = await request('GET', '/admin/user-quotas.json', ADMIN);
   assert.strictEqual(stats.status, 200);
   assert.ok(performance.now() - statsStart < 1000);
   assert.strictEqual(stats.json.perf00000.usedBytes, 1);
   assert.strictEqual(Object.keys(stats.json).length >= seededUsers, true);

   // A 2 MiB upload exercises the same streaming PATCH path used by hundreds-GiB files.
   const largeContent = Buffer.alloc(2 * 1024 * 1024, 'q');
   const uploadStart = performance.now();
   const result = await uploadFile({
     sid: 'quota-large-stream',
     userId: 'alice',
     content: largeContent,
     retention: '3600',
   });
   const uploadMs = performance.now() - uploadStart;
   assert.strictEqual(result.created.status, 201, result.created.body.toString());
   assert.strictEqual(result.patch.status, 204, result.patch.body.toString());
   assert.ok(uploadMs < 10000, `2 MiB quota upload took ${ uploadMs.toFixed(0) }ms`);
 });
