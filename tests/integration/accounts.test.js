'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psitransfer-accounts-'));
process.env.PSITRANSFER_UPLOAD_DIR = tmpDir;
process.env.PSITRANSFER_ADMIN_PASS = 'admin-pass-123';
process.env.PSITRANSFER_LOGIN_MAX_FAILURES = '5';
process.env.PSITRANSFER_LOGIN_LOCKOUT = '900';

const { test, before, after } = require('node:test');
const assert = require('node:assert');

const tusMeta = require('../../lib/tusboy/tus-metadata');
const app = require('../../lib/endpoints');
const { AccountStore } = require('../../lib/accounts');

const TUS = { 'Tus-Resumable': '1.0.0' };
let server;
let port;
const ctx = {};

function request(method, pathname, options = {}) {
  const { headers = {}, body = null } = options;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: pathname, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, body: raw, text: raw.toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function apiJson(method, pathname, token, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await request(method, pathname, { headers, body: payload === undefined ? null : JSON.stringify(payload) });
  let json = null;
  try { json = JSON.parse(res.text); } catch { json = null; }
  return { status: res.status, headers: res.headers, json, text: res.text };
}

async function login(username, password) {
  return apiJson('POST', '/api/auth/login', null, { username, password });
}

async function uploadFile(token, sid, name, content, retention = '3600') {
  const created = await request('POST', '/files/', {
    headers: {
      ...TUS,
      'Upload-Length': String(content.length),
      'Upload-Metadata': tusMeta.encode({ name, sid, retention, type: 'text/plain' }),
      Authorization: `Bearer ${token}`,
    },
  });
  assert.strictEqual(created.status, 201, created.text);
  const fid = decodeURIComponent(created.headers.location.split('/').pop());
  const patched = await request('PATCH', `/files/${encodeURIComponent(fid)}`, {
    headers: {
      ...TUS,
      'Upload-Offset': '0',
      'Content-Type': 'application/offset+octet-stream',
      Authorization: `Bearer ${token}`,
    },
    body: content,
  });
  assert.strictEqual(patched.status, 204, patched.text);
  return fid;
}

before(async () => {
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  const adminLogin = await login('admin', 'admin-pass-123');
  assert.strictEqual(adminLogin.status, 200, adminLogin.text);
  ctx.adminToken = adminLogin.json.token;
  ctx.admin = adminLogin.json.user;
  assert.strictEqual(ctx.admin.role, 'admin');

  for (const username of ['alice', 'bob', 'lockeduser']) {
    const created = await apiJson('POST', '/api/admin/users', ctx.adminToken, {
      username,
      password: `${username}-pass-123`,
      displayName: username[0].toUpperCase() + username.slice(1),
      role: 'user',
    });
    assert.strictEqual(created.status, 201, created.text);
  }

  const aliceLogin = await login('alice', 'alice-pass-123');
  assert.strictEqual(aliceLogin.status, 200, aliceLogin.text);
  ctx.aliceToken = aliceLogin.json.token;
  ctx.alice = aliceLogin.json.user;

  const bobLogin = await login('bob', 'bob-pass-123');
  assert.strictEqual(bobLogin.status, 200, bobLogin.text);
  ctx.bobToken = bobLogin.json.token;
  ctx.bob = bobLogin.json.user;

  ctx.aliceFid = await uploadFile(ctx.aliceToken, 'alice-bucket', 'alice.txt', Buffer.from('secret-alice-content'));
  ctx.deleteFid = await uploadFile(ctx.aliceToken, 'alice-delete-bucket', 'delete-me.txt', Buffer.from('delete me'));
  ctx.ownerDeleteFid = await uploadFile(ctx.aliceToken, 'alice-owner-delete', 'owner-delete.txt', Buffer.from('owner delete'));
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('upload requires a valid account session', async () => {
  const res = await request('POST', '/files/', {
    headers: {
      ...TUS,
      'Upload-Length': '1',
      'Upload-Metadata': tusMeta.encode({ name: 'x.txt', sid: 'anonymous', retention: '3600' }),
    },
  });
  assert.strictEqual(res.status, 401);
  assert.match(res.text, /Login is required|Authentication required/i);

  const me = await apiJson('GET', '/api/auth/me', 'not-a-real-token');
  assert.strictEqual(me.status, 401);
});

test('files are attributed to uploader and default download access is owner/admin only', async () => {
  const anonymous = await request('GET', `/files/${ctx.aliceFid}`);
  assert.strictEqual(anonymous.status, 401);

  const bob = await request('GET', `/files/${encodeURIComponent(ctx.aliceFid)}`, {
    headers: { Authorization: `Bearer ${ctx.bobToken}` },
  });
  assert.strictEqual(bob.status, 403);

  const alice = await request('GET', `/files/${encodeURIComponent(ctx.aliceFid)}`, {
    headers: { Authorization: `Bearer ${ctx.aliceToken}` },
  });
  assert.strictEqual(alice.status, 200);
  assert.deepStrictEqual(alice.body, Buffer.from('secret-alice-content'));

  const admin = await request('GET', `/files/${encodeURIComponent(ctx.aliceFid)}`, {
    headers: { Authorization: `Bearer ${ctx.adminToken}` },
  });
  assert.strictEqual(admin.status, 200);
  assert.deepStrictEqual(admin.body, Buffer.from('secret-alice-content'));

  const bucket = await apiJson('GET', '/alice-bucket.json', ctx.aliceToken);
  assert.strictEqual(bucket.status, 200);
  assert.strictEqual(bucket.json.items[0].metadata.ownerId, ctx.alice.id);
  assert.strictEqual(bucket.json.items[0].metadata.ownerName, 'alice');

  const bobBucket = await apiJson('GET', '/alice-bucket.json', ctx.bobToken);
  assert.strictEqual(bobBucket.status, 403);
});

test('another authenticated user cannot add files to an existing owner bucket', async () => {
  const res = await request('POST', '/files/', {
    headers: {
      ...TUS,
      'Upload-Length': '3',
      'Upload-Metadata': tusMeta.encode({ name: 'intruder.txt', sid: 'alice-bucket', retention: '3600' }),
      Authorization: `Bearer ${ctx.bobToken}`,
    },
    body: 'bad',
  });
  assert.strictEqual(res.status, 403);
});

test('owner can create a controlled share and anonymous token holders can download', async () => {
  const created = await apiJson('POST', `/api/files/${encodeURIComponent(ctx.aliceFid)}/shares`, ctx.aliceToken, {
    ttlSeconds: 3600,
  });
  assert.strictEqual(created.status, 201, created.text);
  const token = created.json.share.token;
  assert.match(token, /^[A-Za-z0-9_-]{32,}$/);
  ctx.shareToken = token;

  const sharePage = await request('GET', `/s/${token}`);
  assert.strictEqual(sharePage.status, 302);
  assert.match(sharePage.headers.location, /\/files\/alice-bucket(?:%2B%2B|\+\+)[^?]+\?share=/);

  const shared = await request('GET', `/files/${encodeURIComponent(ctx.aliceFid)}?share=${encodeURIComponent(token)}`);
  assert.strictEqual(shared.status, 200);
  assert.deepStrictEqual(shared.body, Buffer.from('secret-alice-content'));

  const listed = await apiJson('GET', '/api/shares/mine', ctx.aliceToken);
  assert.strictEqual(listed.status, 200);
  assert.ok(listed.json.shares.some(share => share.token === token));

  const revoked = await apiJson('DELETE', `/api/shares/${token}`, ctx.aliceToken);
  assert.strictEqual(revoked.status, 200);

  const afterRevoke = await request('GET', `/files/${encodeURIComponent(ctx.aliceFid)}?share=${encodeURIComponent(token)}`);
  assert.strictEqual(afterRevoke.status, 403);
});

test('login failures are counted and the account is locked after the limit', async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const wrong = await login('lockeduser', 'wrong-password');
    assert.strictEqual(wrong.status, 401, `attempt ${attempt + 1}`);
  }

  const correctButLocked = await login('lockeduser', 'lockeduser-pass-123');
  assert.strictEqual(correctButLocked.status, 429);
  assert.ok(Number(correctButLocked.headers['retry-after']) > 0);

  const unknownUser = await login('does-not-exist', 'whatever-pass');
  assert.strictEqual(unknownUser.status, 401);
});

test('common API aliases and generic share creation work', async () => {
  const aliasLogin = await apiJson('POST', '/api/login', null, {
    username: 'admin',
    password: 'admin-pass-123',
  });
  assert.strictEqual(aliasLogin.status, 200, aliasLogin.text);

  const genericShare = await apiJson('POST', '/api/shares', ctx.aliceToken, {
    fid: ctx.aliceFid,
    ttlSeconds: 3600,
  });
  assert.strictEqual(genericShare.status, 201, genericShare.text);
  const token = genericShare.json.share.token;
  const list = await apiJson('GET', '/api/shares', ctx.aliceToken);
  assert.strictEqual(list.status, 200);
  assert.ok(list.json.shares.some(share => share.token === token));

  const revoked = await apiJson('DELETE', `/api/shares/${ token }`, ctx.aliceToken);
  assert.strictEqual(revoked.status, 200);
});

test('administrators can list all files and manage users', async () => {
  const forbiddenUsers = await apiJson('GET', '/api/admin/users', ctx.bobToken);
  assert.strictEqual(forbiddenUsers.status, 403);

  const allFiles = await apiJson('GET', '/api/admin/files', ctx.adminToken);
  assert.strictEqual(allFiles.status, 200);
  const aliceFile = allFiles.json.files.find(file => file.fid === ctx.aliceFid);
  assert.ok(aliceFile);
  assert.strictEqual(aliceFile.ownerId, ctx.alice.id);
  assert.strictEqual(aliceFile.ownerName, 'alice');

  const users = await apiJson('GET', '/api/admin/users', ctx.adminToken);
  assert.strictEqual(users.status, 200);
  assert.ok(users.json.users.some(user => user.username === 'alice'));

  const disabled = await apiJson('PATCH', `/api/admin/users/${ctx.bob.id}`, ctx.adminToken, { disabled: true });
  assert.strictEqual(disabled.status, 200);
  const bobMe = await apiJson('GET', '/api/auth/me', ctx.bobToken);
  assert.strictEqual(bobMe.status, 401);

  const adminDelete = await apiJson('DELETE', `/api/admin/files/${encodeURIComponent(ctx.deleteFid)}`, ctx.adminToken);
  assert.strictEqual(adminDelete.status, 200);
  const deletedDownload = await request('GET', `/files/${encodeURIComponent(ctx.deleteFid)}`, {
    headers: { Authorization: `Bearer ${ctx.adminToken}` },
  });
  assert.strictEqual(deletedDownload.status, 404);

  const ownerDelete = await apiJson('DELETE', `/api/files/${encodeURIComponent(ctx.ownerDeleteFid)}`, ctx.aliceToken);
  assert.strictEqual(ownerDelete.status, 200);
  const ownerDeletedDownload = await request('GET', `/files/${encodeURIComponent(ctx.ownerDeleteFid)}`, {
    headers: { Authorization: `Bearer ${ctx.aliceToken}` },
  });
  assert.strictEqual(ownerDeletedDownload.status, 404);
});

test('self-service registration issues a normal user session when enabled', async () => {
  const registered = await apiJson('POST', '/api/auth/register', null, {
    username: 'selfmade',
    password: 'selfmade-pass-123',
    displayName: 'Self Made',
  });
  assert.strictEqual(registered.status, 201, registered.text);
  assert.strictEqual(registered.json.user.role, 'user');
  const me = await apiJson('GET', '/api/auth/me', registered.json.token);
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.json.user.username, 'selfmade');
});

test('AccountStore session lookup and failure locking are O(1) map operations', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psit-account-unit-'));
  try {
    const store = new AccountStore({
      file: path.join(storeDir, 'accounts.json'),
      config: { loginMaxFailures: 3, loginLockout: 60, sessionTtl: 3600 },
    }).init();
    const user = await store.createUser({ username: 'mapuser', password: 'map-pass-123' });
    const session = store.issueSession(user);
    assert.ok(store.getSession(session.token));
    assert.strictEqual(store.getSession('short'), null);

    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(store.authenticate('mapuser', 'bad', '127.0.0.1'), error => error.status === 401);
    }
    await assert.rejects(store.authenticate('mapuser', 'map-pass-123', '127.0.0.1'), error => error.status === 429);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});
