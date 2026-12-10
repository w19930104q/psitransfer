const pug = require('pug');
const express = require('express');
const morgan = require('morgan');
const compression = require('compression');
const path = require('path');
const fs = require("fs");
const assert = require('assert');
const { createHash, randomUUID } = require('node:crypto');
const tar = require('tar-stream');
const config = require('../config');
const eventBus = require('./eventBus');
const tusboy = require('./tusboy');
const Store = require('./store');
const tusMeta = require('./tusboy/tus-metadata');
const utils = require('./utils');
const {
  QuotaStore,
  DEFAULT_USER_ID,
  normalizeUserId,
  formatBytes,
  formatDuration,
} = require('./quotas');
const debug = require('debug')('psitransfer:main');
const { hashPassword, verifyPassword } = require('./passwordHash');

function toAsciiFallbackFilename(name, fallback = 'file') {
  const safe = utils.toSafeBasename(name, fallback);
  const normalized = safe.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const ascii = normalized.replace(/[^\x20-\x7E]+/g, '').trim();
  const cleaned = ascii.replace(/["\\]/g, '_');
  if (cleaned) return cleaned;
  const fallbackSafe = utils.toSafeBasename(fallback, 'file');
  return fallbackSafe.replace(/[^\x20-\x7E]+/g, '').trim() || 'file';
}

function contentDispositionUtf8Filename(name, fallback = 'file') {
  const safe = utils.toSafeBasename(name, fallback);
  const asciiFallback = toAsciiFallbackFilename(safe, fallback);
  const encoded = encodeURIComponent(safe)
    .replace(/['()]/g, c => `%${ c.charCodeAt(0).toString(16).toUpperCase() }`)
    .replace(/\*/g, '%2A');
  return `attachment; filename="${ asciiFallback }"; filename*=UTF-8''${ encoded }`;
}

function md5Hex(input) {
  return createHash('md5').update(input).digest('hex');
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/** Decoded path segment under the /files mount (must match req.params used by tusboy). */
function decodedUploadPathSegment(req) {
  const raw = req.path.startsWith('/') ? req.path.slice(1) : req.path;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const pugVars = {
  baseUrl: config.baseUrl
};

const errorPage = pug.compileFile(path.join(__dirname, '../public/pug/error.pug'), { pretty: true });
const adminPage = pug.compileFile(path.join(__dirname, '../public/pug/admin.pug'), { pretty: true });
const uploadPage = pug.compileFile(path.join(__dirname, '../public/pug/upload.pug'), { pretty: true });
const downloadPage = pug.compileFile(path.join(__dirname, '../public/pug/download.pug'), { pretty: true });

const store = new Store(config.uploadDir);
const Db = require('./db');
const { createGzip } = require("zlib");
const httpErrors = require("http-errors");
const db = new Db(config.uploadDir, store);
db.init();
db.ready.catch(error => console.error('Database initialization failed:', error));
const app = express();
const quotaStore = new QuotaStore({
  file: path.join(config.uploadDir, config.userQuotaFile || '.user-quotas.json'),
  defaults: {
    storageLimit: config.defaultUserStorageLimit ?? null,
    retentionLimit: config.defaultUserRetentionLimit ?? null,
  },
});
app.db = db;
app.quotaStore = quotaStore;

function resolveUserId(req, meta = null, explicitId = null) {
  const lowerMeta = {};
  if (meta && typeof meta === 'object') {
    for (const [key, value] of Object.entries(meta)) lowerMeta[String(key).toLowerCase()] = value;
  }
  const candidates = [
    explicitId,
    req.query && req.query.userId,
    req.query && req.query.user,
    req.query && req.query.uid,
    req.query && req.query.username,
    req.get('x-user-id'),
    req.get('x-user'),
    req.get('x-uid'),
    req.get('x-username'),
    lowerMeta.userid,
    lowerMeta.user_id,
    lowerMeta['user-id'],
    lowerMeta.uid,
    lowerMeta.username,
    lowerMeta.user,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const userId = normalizeUserId(candidate);
    if (userId) return userId;
    // A present but malformed identity must not silently fall back to anonymous.
    return null;
  }
  return DEFAULT_USER_ID;
}

function quotaView(userId) {
  const id = normalizeUserId(userId) || 'anonymous';
  const policy = quotaStore.policy(id);
  const usage = db.userUsage(id);
  const storageLimit = policy.storageLimit == null ? null : Number(policy.storageLimit);
  const usedBytes = usage.bytes;
  const availableBytes = storageLimit == null ? null : Math.max(0, storageLimit - usedBytes);
  return {
    ...policy,
    userId: id,
    usedBytes,
    fileCount: usage.files,
    storageLimit,
    retentionLimit: policy.retentionLimit == null ? null : Number(policy.retentionLimit),
    availableBytes,
    usagePercent: storageLimit ? Math.min(100, Math.round((usedBytes / storageLimit) * 10000) / 100) : null,
    exceeded: storageLimit != null && usedBytes >= storageLimit,
  };
}

function adminQuotaMap() {
  const ids = new Set([...quotaStore.knownUserIds(), ...Object.keys(db.allUserUsage())]);
  const result = {};
  for (const id of ids) result[id] = quotaView(id);
  return result;
}

function quotaErrorMessage(req, error) {
  const translations = req.translations || {};
  const details = error.details || {};
  if (error.code === 'USER_STORAGE_QUOTA_EXCEEDED') {
    const template = translations.userStorageQuotaExceeded
      || 'User "%%" storage quota exceeded: %% used plus %% requested exceeds the %% storage limit.';
    return template
      .replace('%%', details.userId || 'unknown')
      .replace('%%', formatBytes(details.usedBytes || 0))
      .replace('%%', formatBytes(details.requestedBytes || 0))
      .replace('%%', formatBytes(details.limitBytes || 0));
  }
  if (error.code === 'USER_RETENTION_LIMIT_EXCEEDED') {
    const template = translations.userRetentionLimitExceeded
      || 'User "%%" retention %% exceeds the maximum allowed retention of %%.';
    return template
      .replace('%%', details.userId || 'unknown')
      .replace('%%', details.retentionLabel || formatDuration(details.retentionSeconds))
      .replace('%%', details.limitLabel || formatDuration(details.limitSeconds));
  }
  return error.message || 'Quota check failed.';
}

function adminAuthorized(req, res) {
  const bfTimeout = 500;
  if (!req.get('x-passwd')) {
    setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
    return false;
  }
  if (req.get('x-passwd') !== config.adminPass) {
    setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
    return false;
  }
  return true;
}

function parseQuotaPatch(body = {}) {
  const patch = {};
  if (body.storageLimit !== undefined) patch.storageLimit = body.storageLimit;
  if (body.storageLimitBytes !== undefined) patch.storageLimitBytes = body.storageLimitBytes;
  if (body.storageLimitGb !== undefined) patch.storageLimitGb = body.storageLimitGb;
  if (body.retentionLimit !== undefined) patch.retentionLimit = body.retentionLimit;
  if (body.retentionLimitSeconds !== undefined) patch.retentionLimitSeconds = body.retentionLimitSeconds;
  if (body.retentionLimitDays !== undefined) patch.retentionLimitDays = body.retentionLimitDays;
  if (Object.keys(patch).length === 0) {
    const error = new Error('Provide storageLimit and/or retentionLimit. Use null for unlimited.');
    error.status = 400;
    error.code = 'INVALID_QUOTA_PATCH';
    throw error;
  }
  return patch;
}
app.disable('x-powered-by');
app.use(compression());
app.use(express.json());

if (config.accessLog) {
  app.use(morgan(config.accessLog));
}

if (config.trustProxy) {
  app.set('trust proxy', config.trustProxy);
}

if (config.forceHttps) {
  app.enable('trust proxy');
  app.use(function(req, res, next) {
    if (req.secure) return next();
    const target = config.forceHttps === 'true' ? 'https://' + req.headers.host : config.forceHttps;
    res.redirect(target + req.url);
  });
}

// Static files
app.use(`${ config.baseUrl }app`, express.static(path.join(__dirname, '../public/app')));
app.use(`${ config.baseUrl }assets`, express.static(path.join(__dirname, '../public/assets')));

// Resolve language
app.use((req, res, next) => {
  const lang = req.acceptsLanguages(...Object.keys(config.languages)) || config.defaultLanguage;
  req.translations = config.languages[lang];
  next();
});

// robots.txt
app.get(`${ config.baseUrl }robots.txt`, (req, res) => {
  res.sendFile(path.join(__dirname, '../public/robots.txt'));
});

// Init plugins
config.plugins.forEach(pluginName => {
  require('../plugins/' + pluginName)(eventBus, app, config, db);
});

// Upload App
app.get(config.uploadAppPath, (req, res) => {
  res.send(uploadPage({
    ...pugVars,
    baseUrl: config.baseUrl,
    uploadAppPath: config.uploadAppPath,
    lang: req.translations
  }));
});

// Return translations
app.get(`${ config.baseUrl }lang.json`, (req, res) => {
  eventBus.emit('getLang', req.translations);
  res.json(req.translations);
});

// Config
app.get(`${ config.baseUrl }config.json`, (req, res) => {
  // Upload password protection
  if (config.uploadPass) {
    const bfTimeout = 200;
    if (!req.get('x-passwd')) {
      setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
      return;
    }
    if (req.get('x-passwd') !== config.uploadPass) {
      setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
      return;
    }
  }

  const frontendConfig = {
    retentions: config.retentions,
    defaultRetention: config.defaultRetention,
    mailTemplate: config.mailTemplate,
    requireBucketPassword: config.requireBucketPassword,
    maxFileSize: config.maxFileSize,
    maxBucketSize: config.maxBucketSize,
    disableQrCode: config.disableQrCode,
    userQuotaEnabled: config.userQuotaEnabled !== false,
    quota: {
      enabled: config.userQuotaEnabled !== false,
      defaultStorageLimit: config.defaultUserStorageLimit ?? null,
      defaultRetentionLimit: config.defaultUserRetentionLimit ?? null,
    },
    userQuotas: {
      defaultStorageLimit: config.defaultUserStorageLimit ?? null,
      defaultRetentionLimit: config.defaultUserRetentionLimit ?? null,
      userQuotaFile: config.userQuotaFile,
    },
  };

  eventBus.emit('getFrontendConfig', frontendConfig);

  res.json(frontendConfig);
});

// User-visible quota usage. Identity can be supplied by query/header or by the
// userId metadata sent with a Tus upload. The same response is available under
// several conventional API paths so integrations can use either style.
async function sendUserQuota(req, res, explicitId = null) {
  await db.ready.catch(() => {});
  const userId = resolveUserId(req, null, explicitId);
  if (!userId) {
    return res.status(400).json({
      code: 'INVALID_USER_ID',
      message: 'A valid user ID is required via userId query, x-user-id header, or upload metadata.',
    });
  }
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.json(quotaView(userId));
}

app.get(`${ config.baseUrl }quota.json`, (req, res) => sendUserQuota(req, res));
app.get(`${ config.baseUrl }api/quota`, (req, res) => sendUserQuota(req, res));
app.get(`${ config.baseUrl }api/quota/:userId`, (req, res) => sendUserQuota(req, res, req.params.userId));
app.get(`${ config.baseUrl }api/users/:userId/quota`, (req, res) => sendUserQuota(req, res, req.params.userId));
app.get(`${ config.baseUrl }user/quota.json`, (req, res) => sendUserQuota(req, res));
app.get(`${ config.baseUrl }user/:userId/quota`, (req, res) => sendUserQuota(req, res, req.params.userId));

app.get(`${ config.baseUrl }admin`, (req, res, next) => {
  if (!config.adminPass) return next();
  res.send(adminPage({ ...pugVars, lang: req.translations }));
});

app.get(`${ config.baseUrl }admin/data.json`, (req, res, next) => {
  if (!config.adminPass) return next();

  const bfTimeout = 500;
  if (!req.get('x-passwd')) {
    // delay answer to make brute force attacks more difficult
    setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
    return;
  }
  if (req.get('x-passwd') !== config.adminPass) {
    setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
    return;
  }

  let result = JSON.parse(JSON.stringify(db.db));
  Object.values(result).forEach(bucket => {
    bucket.forEach(file => {
      if (file.metadata.password) {
        file.metadata._password = true;
        delete file.metadata.password;
        delete file.metadata.key;
        delete file.key;
        delete file.url;
      }
    });
  });

  setTimeout(() => res.json(result), bfTimeout);
});

// Administrative per-user quota management.
app.get(`${ config.baseUrl }admin/user-quotas.json`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  db.ready.catch(() => {}).then(() => {
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.json(adminQuotaMap());
  });
});

app.get(`${ config.baseUrl }admin/quotas.json`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  db.ready.catch(() => {}).then(() => {
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.json({ defaults: quotaStore.defaults, users: adminQuotaMap() });
  });
});

app.get(`${ config.baseUrl }admin/quotas`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  db.ready.catch(() => {}).then(() => res.json({ defaults: quotaStore.defaults, users: adminQuotaMap() }));
});

app.get(`${ config.baseUrl }admin/users/quotas`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  db.ready.catch(() => {}).then(() => res.json(adminQuotaMap()));
});

app.get(`${ config.baseUrl }admin/users/:userId/quota`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  const userId = normalizeUserId(req.params.userId);
  if (!userId) return res.status(400).json({ code: 'INVALID_USER_ID', message: 'Invalid user ID.' });
  db.ready.catch(() => {}).then(() => res.json(quotaView(userId)));
});

app.get(`${ config.baseUrl }admin/user-quota/:userId`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  const userId = normalizeUserId(req.params.userId);
  if (!userId) return res.status(400).json({ code: 'INVALID_USER_ID', message: 'Invalid user ID.' });
  db.ready.catch(() => {}).then(() => res.json(quotaView(userId)));
});

async function handleAdminQuotaUpdate(req, res) {
  const userId = normalizeUserId(req.params.userId);
  if (!userId) {
    return res.status(400).json({ code: 'INVALID_USER_ID', message: 'Invalid user ID.' });
  }
  await db.ready.catch(() => {});
  try {
    const patch = parseQuotaPatch(req.body);
    await quotaStore.setUserQuota(userId, patch);
    res.json(quotaView(userId));
  } catch (e) {
    res.status(e.status || 400).json({
      code: e.code || 'QUOTA_UPDATE_FAILED',
      message: e.message || 'Unable to update quota.',
    });
  }
}

app.post(`${ config.baseUrl }admin/users/:userId/quota`, async (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  await handleAdminQuotaUpdate(req, res);
});

app.post(`${ config.baseUrl }admin/user-quotas/:userId`, async (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  await handleAdminQuotaUpdate(req, res);
});

app.post(`${ config.baseUrl }admin/quota/users/:userId`, async (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorized(req, res)) return;
  await handleAdminQuotaUpdate(req, res);
});

for (const method of ['put', 'patch']) {
  app[method](`${ config.baseUrl }admin/users/:userId/quota`, async (req, res, next) => {
    if (!config.adminPass) return next();
    if (!adminAuthorized(req, res)) return;
    await handleAdminQuotaUpdate(req, res);
  });
  app[method](`${ config.baseUrl }admin/user-quotas/:userId`, async (req, res, next) => {
    if (!config.adminPass) return next();
    if (!adminAuthorized(req, res)) return;
    await handleAdminQuotaUpdate(req, res);
  });
  app[method](`${ config.baseUrl }admin/quota/users/:userId`, async (req, res, next) => {
    if (!config.adminPass) return next();
    if (!adminAuthorized(req, res)) return;
    await handleAdminQuotaUpdate(req, res);
  });
}


// List files / Download App
app.get(`${ config.baseUrl }:sid`, async (req, res, next) => {
  if (req.url.endsWith('.json')) {
    const sid = req.params.sid.substr(0, req.params.sid.length - 5);
    if (!db.get(sid)) return res.status(404).end();

    const downloadPassword = req.get('x-download-pass');
    const items = db.get(sid).map(item => ({
      ...item,
      url: `${ config.baseUrl }files/${ sid }++${ item.key }`
    }));

    res.header('Cache-control', 'private, max-age=0, no-cache, no-store, must-revalidate');

    // Currently, every item in a bucket must have the same password
    try {
      const pass = downloadPassword || '';
      for (const item of items) {
        if (!item.metadata.password) continue;
        const ok = await verifyPassword(item.metadata.password, pass);
        if (!ok) {
          setTimeout(() => res.status(401).send('Unauthorized'), 500);
          return;
        }
      }
    } catch (e) {
      console.error(e);
      setTimeout(() => res.status(401).send('Unauthorized'), 500);
      return;
    }

    const keyList = items.map(item => item.key).join();
    const archiveToken = sha256Hex(keyList).slice(0, 32);

    res.json({
      items,
      archiveToken,
      config: {
        maxPreviewSize: config.maxPreviewSize
      }
    });
  } else {
    if (!db.get(req.params.sid)) return next();
    res.send(downloadPage({ ...pugVars, lang: req.translations }));
  }
});


// Download files
app.get(`${ config.baseUrl }files/:fid`, async (req, res, next) => {
  // let tusboy handle HEAD requests with Tus Header
  if (req.method === 'HEAD' && req.get('Tus-Resumable')) return next();

  // Disable HTTP transport compression for file downloads.
  // Archives already handle their own compression (zip/gzip), and for single
  // files this preserves Content-Length and Range request support needed for
  // resumable downloads of large files.
  res.set('Cache-Control', 'no-transform');

  const sid = req.params.fid.split('++')[0];

  // Download all files
  if (req.params.fid.match(/^[a-z0-9+]+\.(tar\.gz|zip)$/)) {
    const format = req.params.fid.endsWith('.zip') ? 'zip' : 'tar.gz';
    const bucket = db.get(sid);

    if (!bucket) return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Download bucket not found.',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));

    const keyList = bucket.map(f => f.key).join();
    const legacyMd5 = md5Hex(keyList);
    const newSha256 = sha256Hex(keyList).slice(0, 32);
    const expectedLegacy = `${ sid }++${ legacyMd5 }.${ format }`;
    const expectedNew = `${ sid }++${ newSha256 }.${ format }`;

    if (req.params.fid !== expectedLegacy && req.params.fid !== expectedNew) {
      res.status(404).send(errorPage({
        ...pugVars,
        error: 'Invalid link',
        uploadAppPath: config.uploadAppPath || config.baseUrl,
        lang: req.translations,
      }));
      return;
    }
    debug(`Download Bucket ${ sid }`);

    const isHead = req.method === 'HEAD';
    const files = bucket.slice();

    // atomically claim all one-time files; HEAD neither claims nor consumes
    const claimed = [];
    const release = () => claimed.splice(0).forEach(info => db.release(sid, info.key));
    for (const info of files.filter(info => info.metadata.retention === 'one-time')) {
      if (isHead ? db.isClaimed(sid, info.key) : !db.claim(sid, info.key)) {
        release();
        return res.status(404).send(errorPage({
          ...pugVars,
          error: 'File not found',
          lang: req.translations,
          uploadAppPath: config.uploadAppPath || config.baseUrl,
        }));
      }
      if (!isHead) claimed.push(info);
    }

    const filename = `${ sid }.${ format }`;
    res.header('Content-Disposition', `attachment; filename="${ filename }"`);

    // release the claims on aborted downloads
    res.on('close', () => {
      if (!res.writableFinished) release();
    });

    // remove one-time files after download
    res.on('finish', async () => {
      if (isHead || res.statusCode !== 200) return release();
      let removeFailed = false;
      try {
        await Promise.all(files.map(info => info.metadata.retention === 'one-time'
          ? db.remove(info.metadata.sid, info.metadata.key)
          : db.updateLastDownload(info.metadata.sid, info.metadata.key)
        ));

        eventBus.emit('archiveDownloaded', {
          sid,
          file: filename,
          metadata: files[0].metadata,
          bucket: files,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
      }
      catch (e) {
        console.error(e);
        removeFailed = true;
      }
      // keep the claims if removal failed to prevent further downloads
      if (!removeFailed) release();
    });

    if(format === 'zip') {
      res.header('ContentType', 'application/zip');
      const { ZipArchive } = await import('archiver');
      const archive = new ZipArchive();
      archive.on('error', function(err) {
        console.error(err);
      });
      archive.pipe(res);

      const usedNames = new Map();
      const uniqueName = (rawName, fallback) => {
        const base = utils.toSafeBasename(rawName, fallback);
        const prev = usedNames.get(base) || 0;
        usedNames.set(base, prev + 1);
        if (prev === 0) return base;
        const ext = path.extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        return `${ stem } (${ prev + 1 })${ ext }`;
      };

      for (const info of bucket) {
        await new Promise((resolve, reject) => {
          const stream = fs.createReadStream(store.getFilename(info.metadata.sid + '++' + info.key));
          stream.on('end', resolve);
          archive.append(stream, { name: uniqueName(info.metadata.name, info.key) });
        });
      }

      await archive.finalize();
    } else {
      res.header('ContentType', 'application/x-gtar');
      const pack = tar.pack();
      pack.pipe(createGzip()).pipe(res);

      const usedNames = new Map();
      const uniqueName = (rawName, fallback) => {
        const base = utils.toSafeBasename(rawName, fallback);
        const prev = usedNames.get(base) || 0;
        usedNames.set(base, prev + 1);
        if (prev === 0) return base;
        const ext = path.extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        return `${ stem } (${ prev + 1 })${ ext }`;
      };

      for (const info of bucket) {
        await new Promise((resolve, reject) => {
          const readStream = fs.createReadStream(store.getFilename(info.metadata.sid + '++' + info.key));
          const entry = pack.entry({ name: uniqueName(info.metadata.name, info.key), size: info.size });
          readStream.on('error', reject);
          entry.on('error', reject);
          entry.on('finish',resolve);
          readStream.pipe(entry);
        });
      }
      pack.finalize();
    }

    return;
  }

  // Download single file
  debug(`Download ${ req.params.fid }`);
  try {
    if (req.params.fid.includes('++') && !utils.isSafeTusUploadId(req.params.fid)) {
      return res.status(404).send(errorPage({
        ...pugVars,
        error: 'Invalid link',
        lang: req.translations,
        uploadAppPath: config.uploadAppPath || config.baseUrl,
      }));
    }
    const info = await store.info(req.params.fid); // throws on 404
    const contentDisposition = contentDispositionUtf8Filename(utils.toSafeBasename(info.metadata.name, info.key), info.key);
    const isHead = req.method === 'HEAD';
    const oneTime = info.metadata.retention === 'one-time';

    // atomically claim one-time files; HEAD neither claims nor consumes
    let claimed = false;
    if (oneTime) {
      claimed = !isHead && db.claim(info.metadata.sid, info.metadata.key);
      if (isHead ? db.isClaimed(info.metadata.sid, info.metadata.key) : !claimed) {
        return res.status(404).send(errorPage({
          ...pugVars,
          error: 'File not found',
          lang: req.translations,
          uploadAppPath: config.uploadAppPath || config.baseUrl,
        }));
      }
    }
    const release = () => {
      if (!claimed) return;
      claimed = false;
      db.release(info.metadata.sid, info.metadata.key);
    };

    res.set('Content-Disposition', contentDisposition);
    res.sendFile(store.getFilename(req.params.fid), err => {
      if (!err) return;
      release();
      if (!res.headersSent) next(err);
    });

    // release the claim on aborted downloads
    res.on('close', () => {
      if (!res.writableFinished) release();
    });

    // remove one-time files after download
    res.on('finish', async () => {
      if (isHead || ![200, 206].includes(res.statusCode)) return release();
      let removeFailed = false;
      try {
        if (oneTime) {
          await db.remove(info.metadata.sid, info.metadata.key);
        } else {
          await db.updateLastDownload(info.metadata.sid, info.metadata.key);
        }

        eventBus.emit('fileDownloaded', {
          sid,
          file: info.metadata.name,
          metadata: info.metadata,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
      }
      catch (e) {
        console.error(e);
        removeFailed = oneTime;
      }
      // keep the claim if removal failed to prevent further downloads
      if (!removeFailed) release();
    });
  }
  catch (e) {
    res.status(404).send(errorPage({
      ...pugVars,
      error: e.message,
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
});


// Upload file
app.use(`${ config.uploadAppPath }files`,
  async function(req, res, next) {
    // Upload password protection
    if (config.uploadPass) {
      const bfTimeout = 500;
      if (!req.get('x-passwd')) {
        setTimeout(() => res.status(401).send('Unauthorized'), bfTimeout);
        return;
      }
      if (req.get('x-passwd') !== config.uploadPass) {
        setTimeout(() => res.status(403).send('Forbidden'), bfTimeout);
        return;
      }
    }

    if (req.method === 'GET') return res.status(405).end();

    const fid = decodedUploadPathSegment(req);
    if (fid === null) {
      return res.status(400).end('Invalid path encoding');
    }

    // Lock bucket by PATCH /files/:sid?lock=yes
    if (fid && !fid.includes('++') && req.method === 'PATCH' && req.query.lock) {
      if (!utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      await db.lock(fid);
      return res.status(204).end('Bucket locked');
    }

    if (['POST', 'PATCH'].includes(req.method)) {
      if (fid && !fid.includes('++') && !utils.isSafeBucketFid(fid)) {
        return res.status(400).end('Invalid bucket id');
      }
      if (fid && !fid.includes('++') && db.isLocked(fid)) {
        return res.status(400).end('Bucket locked');
      }
      if (fid) {
        if (fid.includes('++') && !utils.isSafeTusUploadId(fid)) {
          return res.status(400).end('Invalid upload id');
        }
        if (fid.includes('++') && db.isLocked(fid.split('++')[0])) {
          return res.status(400).end('Bucket locked');
        }
        try {
          const info = await store.info(fid);
          if (!info.isPartial) {
            return res.status(400).end('Upload already completed');
          }
        } catch (e) {
          if (!(e instanceof httpErrors.NotFound)) {
            console.error(e);
            return next(e);
          }
        }
      }
    }

    if (req.method === 'POST') {
      // validate meta-data
      // !! tusMeta.encode supports only strings !!
      const meta = tusMeta.decode(req.get('Upload-Metadata'));

      try {
        assert(meta.name, 'tus meta prop missing: name');
        assert(meta.sid, 'tus meta prop missing: sid');
        if (!utils.isSafeBasename(meta.sid)) {
          return res.status(400).end('Invalid bucket id');
        }
        assert(meta.retention, 'tus meta prop missing: retention');
        assert(Object.keys(config.retentions).indexOf(meta.retention) >= 0,
          `invalid tus meta prop retention. Value ${ meta.retention } not in [${ Object.keys(config.retentions).join(',') }]`);

        const userId = resolveUserId(req, meta);
        if (!userId) {
          return res.status(400).json({
            code: 'INVALID_USER_ID',
            message: 'Invalid user ID. Use letters, numbers, spaces, . _ - @ + and at most 128 characters.',
          });
        }
        meta.userId = userId;

        // Prevent ZipSlip/tar path traversal by requiring a safe basename at upload time.
        // Policy (flat archive): no directories, no absolute paths, no traversal, no control chars.
        if (!utils.isSafeBasename(meta.name)) {
          return res.status(400).end('Invalid file name');
        }

        const uploadLength = req.get('Upload-Length');
        assert(uploadLength, 'missing Upload-Length header');

        // Restrict creating new files for locked buckets
        if(db.isLocked(meta.sid)) {
          return res.status(400).end('Bucket locked');
        }

        meta.uploadLength = uploadLength;
        meta.key = randomUUID();
        meta.createdAt = Date.now().toString();

        if (typeof meta.password === 'string' && meta.password.length > 0) {
          meta.password = await hashPassword(meta.password);
        } else {
          delete meta.password;
        }

        if (config.userQuotaEnabled !== false) {
          // Startup imports finish before accounting is read. The check itself is
          // synchronous and uses the declared length; PATCH streaming is untouched.
          await db.ready.catch(() => {});
          const usage = db.userUsage(userId);
          try {
            const policy = quotaStore.assertUpload({
              userId,
              length: uploadLength,
              retention: meta.retention,
              usageBytes: usage.bytes,
            });
            if (meta.retention === 'one-time' && Number.isInteger(policy.retentionLimit)) {
              meta.retentionCapSeconds = String(policy.retentionLimit);
            }
          } catch (quotaError) {
            return res.status(quotaError.status || 400).json({
              code: quotaError.code || 'QUOTA_CHECK_FAILED',
              message: quotaErrorMessage(req, quotaError),
              details: quotaError.details || {},
              ...(quotaError.details || {}),
            });
          }
        }

        // limit file and bucket size
        // no await from here to db.add(), concurrent POSTs would pass the bucket size check
        if (config.maxFileSize && config.maxFileSize < +uploadLength) {
          return res
            .status(413)
            .json({ message: `File exceeds maximum upload size ${ config.maxFileSize }.` });
        } else if (config.maxBucketSize && db.bucketSize(meta.sid) + +uploadLength > config.maxBucketSize) {
          return res
            .status(413)
            .json({ message: `Bucket exceeds maximum upload size ${ config.maxBucketSize }.` });
        }

        // store changed metadata for tusboy
        req.headers['upload-metadata'] = tusMeta.encode(meta);
        // for tusboy getKey()
        req.FID = meta.sid + '++' + meta.key;

        db.add(meta.sid, meta.key, {
          "isPartial": true,
          metadata: meta
        });
      }
      catch (e) {
        console.error(e);
        return res.status(400).end(e.message);
      }
    }

    next();
  },

  // let tusboy handle the upload
  tusboy(store, {
    getKey: req => req.FID,
    maxUploadLength: config.maxFileSize || Infinity,
    afterComplete: (req, upload, fid) => {
      db.add(upload.metadata.sid, upload.metadata.key, upload);
      debug(`Completed upload ${ fid }, size=${ upload.size } name=${ upload.metadata.name }`);
      eventBus.emit('fileUploaded', upload);
    },
  })
);

app.use((req, res, next) => {
  if (req.url === config.baseUrl) {
    return res.redirect(config.uploadAppPath);
  }

  res.status(404).send(errorPage({
    ...pugVars,
    error: 'Download bucket not found.',
    uploadAppPath: config.uploadAppPath || config.baseUrl,
    lang: req.translations
  }));
});

module.exports = app;
