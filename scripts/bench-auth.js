#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const USER_COUNT = Number(process.env.BENCH_USERS || 1000);
const PAYLOAD = Buffer.alloc(256, 0x61);
const TUS = { 'Tus-Resumable': '1.0.0' };

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[index].toFixed(2));
}

function runAllModes() {
  const results = {};
  for (const mode of ['baseline', 'auth']) {
    const child = spawnSync(process.execPath, [__filename, `--mode=${ mode }`], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
      env: process.env,
      timeout: 180_000,
    });
    if (child.status !== 0) {
      process.stderr.write(child.stderr || child.stdout || 'benchmark child failed\n');
      process.exit(child.status || 1);
    }
    const jsonStart = child.stdout.indexOf('{');
    if (jsonStart === -1) throw new Error(`benchmark ${ mode } produced no JSON output`);
    results[mode] = JSON.parse(child.stdout.slice(jsonStart));
  }

  const overheadRatio = results.auth.uploadWallMs / results.baseline.uploadWallMs;
  const mixedRatio = results.auth.mixedLoginUploadWallMs / results.baseline.uploadWallMs;
  const report = {
    generatedAt: new Date().toISOString(),
    userCount: USER_COUNT,
    comparison: '1000 concurrent small Tus uploads; baseline has no account session, auth uses a real login token on every request',
    baseline: results.baseline,
    auth: results.auth,
    uploadWallOverheadRatio: Number(overheadRatio.toFixed(3)),
    mixedLoginUploadOverheadRatio: Number(mixedRatio.toFixed(3)),
    limit: 2,
    pass: overheadRatio <= 2 && mixedRatio <= 2,
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.pass ? 0 : 2);
}

async function runMode(mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `psi-auth-bench-${ mode }-`));
  process.env.PSITRANSFER_UPLOAD_DIR = root;
  process.env.PSITRANSFER_ACCESS_LOG = '';

  const config = require('../config');
  const tusMeta = require('../lib/tusboy/tus-metadata');
  const { hashPassword } = require('../lib/passwordHash');

  if (mode === 'baseline') config.accountsEnabled = false;

  if (mode === 'auth') {
    // All benchmark users may share one password hash; each username and session
    // is still independent. This keeps setup fast while exercising real Argon
    // verification for every concurrent login.
    const passwordHash = await hashPassword('bench-pass-123');
    const users = Array.from({ length: USER_COUNT }, (_, index) => {
      const username = `user${ String(index + 1).padStart(4, '0') }`;
      return {
        id: randomUUID(),
        username,
        usernameLower: username,
        displayName: username,
        role: 'user',
        passwordHash,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        disabled: false,
      };
    });
    fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify({ version: 1, users }));
  }

  const app = require('../lib/endpoints');
  const agent = new http.Agent({ keepAlive: true, maxSockets: USER_COUNT * 2, maxFreeSockets: 64 });

  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;

  function request(method, requestPath, { headers = {}, body = null } = {}) {
    const started = performance.now();
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        method,
        path: requestPath,
        headers,
        agent,
      }, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          ms: performance.now() - started,
        }));
      });
      req.on('error', reject);
      if (body != null) req.write(body);
      req.end();
    });
  }

  const report = { mode, users: USER_COUNT, payloadBytes: PAYLOAD.length };

  try {
    let tokens = new Array(USER_COUNT);
    if (mode === 'auth') {
      const loginLatencies = new Array(USER_COUNT);
      const loginStarted = performance.now();
      await Promise.all(Array.from({ length: USER_COUNT }, async (_, index) => {
        const username = `user${ String(index + 1).padStart(4, '0') }`;
        const res = await request('POST', '/api/auth/login', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'bench-pass-123' }),
        });
        if (res.status !== 200) throw new Error(`login ${ username } failed: ${ res.status } ${ res.body.toString() }`);
        const data = JSON.parse(res.body.toString());
        tokens[index] = data.token;
        loginLatencies[index] = res.ms;
      }));
      report.loginWallMs = Number((performance.now() - loginStarted).toFixed(2));
      report.loginThroughputRps = Number((USER_COUNT / (report.loginWallMs / 1000)).toFixed(2));
      report.loginLatencyMs = {
        p50: percentile(loginLatencies, 50),
        p95: percentile(loginLatencies, 95),
        p99: percentile(loginLatencies, 99),
        max: Number(Math.max(...loginLatencies).toFixed(2)),
      };

      const sampleToken = tokens[0];
      const iterations = 200_000;
      let started = performance.now();
      for (let i = 0; i < iterations; i += 1) app.accounts.getSession(sampleToken);
      report.sessionLookupNs = Number(((performance.now() - started) * 1e6 / iterations).toFixed(1));

      started = performance.now();
      for (let i = 0; i < iterations; i += 1) app.accounts.sessions.get(sampleToken);
      report.plainMapGetNs = Number(((performance.now() - started) * 1e6 / iterations).toFixed(1));
    }

    const uploadLatencies = new Array(USER_COUNT);
    const uploadStarted = performance.now();
    await Promise.all(Array.from({ length: USER_COUNT }, async (_, index) => {
      const userIndex = String(index + 1).padStart(4, '0');
      const sid = `bench-${ mode }-${ userIndex }`;
      const token = mode === 'auth' ? tokens[index] : null;
      const totalStarted = performance.now();
      const createHeaders = {
        ...TUS,
        'Upload-Length': String(PAYLOAD.length),
        'Upload-Metadata': tusMeta.encode({
          name: `file-${ userIndex }.bin`,
          sid,
          retention: '3600',
          type: 'application/octet-stream',
        }),
      };
      if (token) createHeaders.Authorization = `Bearer ${ token }`;

      const created = await request('POST', '/files/', { headers: createHeaders });
      if (created.status !== 201) throw new Error(`create upload ${ sid } failed: ${ created.status } ${ created.body.toString() }`);
      const fid = decodeURIComponent(created.headers.location.split('/').pop());

      const patchHeaders = {
        ...TUS,
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      };
      if (token) patchHeaders.Authorization = `Bearer ${ token }`;
      const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
        headers: patchHeaders,
        body: PAYLOAD,
      });
      if (patched.status !== 204) throw new Error(`patch upload ${ fid } failed: ${ patched.status } ${ patched.body.toString() }`);
      uploadLatencies[index] = performance.now() - totalStarted;
    }));

    report.uploadWallMs = Number((performance.now() - uploadStarted).toFixed(2));
    report.uploadThroughputRps = Number((USER_COUNT / (report.uploadWallMs / 1000)).toFixed(2));
    report.uploadLatencyMs = {
      p50: percentile(uploadLatencies, 50),
      p95: percentile(uploadLatencies, 95),
      p99: percentile(uploadLatencies, 99),
      max: Number(Math.max(...uploadLatencies).toFixed(2)),
    };

    if (mode === 'auth') {
      const mixedLatencies = new Array(USER_COUNT);
      const mixedStarted = performance.now();
      await Promise.all(Array.from({ length: USER_COUNT }, async (_, index) => {
        const userIndex = String(index + 1).padStart(4, '0');
        const username = `user${ userIndex }`;
        const totalStarted = performance.now();
        const login = await request('POST', '/api/auth/login', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'bench-pass-123' }),
        });
        if (login.status !== 200) throw new Error(`mixed login ${ username } failed: ${ login.status } ${ login.body.toString() }`);
        const mixedToken = JSON.parse(login.body.toString()).token;
        const sid = `bench-mixed-${ userIndex }`;
        const created = await request('POST', '/files/', {
          headers: {
            ...TUS,
            'Upload-Length': String(PAYLOAD.length),
            'Upload-Metadata': tusMeta.encode({ name: `mixed-${ userIndex }.bin`, sid, retention: '3600', type: 'application/octet-stream' }),
            Authorization: `Bearer ${ mixedToken }`,
          },
        });
        if (created.status !== 201) throw new Error(`mixed create ${ sid } failed: ${ created.status }`);
        const fid = decodeURIComponent(created.headers.location.split('/').pop());
        const patched = await request('PATCH', `/files/${ encodeURIComponent(fid) }`, {
          headers: {
            ...TUS,
            'Upload-Offset': '0',
            'Content-Type': 'application/offset+octet-stream',
            Authorization: `Bearer ${ mixedToken }`,
          },
          body: PAYLOAD,
        });
        if (patched.status !== 204) throw new Error(`mixed patch ${ fid } failed: ${ patched.status }`);
        mixedLatencies[index] = performance.now() - totalStarted;
      }));
      report.mixedLoginUploadWallMs = Number((performance.now() - mixedStarted).toFixed(2));
      report.mixedLoginUploadThroughputRps = Number((USER_COUNT / (report.mixedLoginUploadWallMs / 1000)).toFixed(2));
      report.mixedLoginUploadLatencyMs = {
        p50: percentile(mixedLatencies, 50),
        p95: percentile(mixedLatencies, 95),
        p99: percentile(mixedLatencies, 99),
        max: Number(Math.max(...mixedLatencies).toFixed(2)),
      };
    }

    report.rssMb = Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1));
    return report;
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    agent.destroy();
    if (process.env.BENCH_KEEP_TMP === '1') {
      console.error(`benchmark data retained at ${ root }`);
    } else {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

const modeArg = process.argv[2] || 'all';
if (modeArg === 'all') {
  runAllModes();
} else if (modeArg.startsWith('--mode=')) {
  runMode(modeArg.slice('--mode='.length))
    .then(report => process.stdout.write(`${ JSON.stringify(report, null, 2) }\n`))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
} else {
  console.error('Usage: node scripts/bench-auth.js [all|--mode=baseline|--mode=auth]');
  process.exit(1);
}
