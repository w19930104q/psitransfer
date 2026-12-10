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
const debug = require('debug')('psitransfer:main');
const { hashPassword, verifyPassword } = require('./passwordHash');
const { AccountStore, authMiddleware } = require('./accounts');
const { ShareStore } = require('./shares');
const { createApiRouter } = require('./api');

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
const consolePage = pug.compileFile(path.join(__dirname, '../public/pug/console.pug'), { pretty: true });

const store = new Store(config.uploadDir);
const Db = require('./db');
const { createGzip } = require("zlib");
const httpErrors = require("http-errors");
const db = new Db(config.uploadDir, store);
db.init();
const accounts = new AccountStore({
  file: path.join(config.uploadDir, 'accounts.json'),
  config,
}).init();
const shares = new ShareStore({
  file: path.join(config.uploadDir, 'shares.json'),
  config,
}).init();

function redactUrl(url) {
  return String(url || '').replace(/([?&](?:share|session|token)=)[^&]*/gi, '$1[REDACTED]');
}

morgan.token('url', req => redactUrl(req.originalUrl || req.url));

function bucketOwnerId(sid) {
  const bucket = db.get(sid);
  if (!bucket) return null;
  return bucket.find(file => file.metadata?.ownerId)?.metadata.ownerId || null;
}

function shareTokenFromRequest(req) {
  if (typeof req.query?.share === 'string' && req.query.share) return req.query.share;
  const headerToken = req.get('x-share-token');
  return headerToken ? headerToken.trim() : null;
}

function canAccessBucket(req, sid) {
  if (config.accountsEnabled === false) return { allowed: true };
  if (req.user?.role === 'admin') return { allowed: true };
  const ownerId = bucketOwnerId(sid);
  if (req.user && ownerId && ownerId === req.user.id) return { allowed: true };
  const token = shareTokenFromRequest(req);
  const share = shares.getValid(token);
  if (share && share.kind === 'bucket' && share.sid === sid) return { allowed: true, share };
  return { allowed: false };
}

function canAccessFile(req, info) {
  if (config.accountsEnabled === false) return { allowed: true };
  if (req.user?.role === 'admin') return { allowed: true };
  const ownerId = info.metadata?.ownerId || null;
  if (req.user && ownerId && ownerId === req.user.id) return { allowed: true };
  const token = shareTokenFromRequest(req);
  const share = shares.getValid(token);
  if (share && share.sid === info.metadata.sid && (share.kind === 'bucket' || share.fid === `${info.metadata.sid}++${info.key}`)) {
    return { allowed: true, share };
  }
  return { allowed: false };
}

function permissionFailure(req, res, access) {
  const anonymous = !req.user;
  const providedShare = Boolean(shareTokenFromRequest(req));
  const status = anonymous && !providedShare ? 401 : 403;
  const message = providedShare
    ? 'Share link is invalid, expired, revoked, or has reached its download limit'
    : anonymous
      ? 'Sign in required'
      : 'You do not have permission to download this file';
  if (req.path.startsWith('/api/') || req.accepts('application/json') && !req.accepts('text/html')) {
    res.status(status).json({ error: message, code: anonymous ? 'AUTH_REQUIRED' : 'FORBIDDEN' });
  } else {
    res.status(status).send(errorPage({
      ...pugVars,
      error: message,
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
  return false;
}

const app = express();

app.disable('x-powered-by');
app.use(compression());
app.use(express.json());

app.use(async (req, res, next) => {
  try {
    await accounts.ready;
    next();
  } catch (error) {
    next(error);
  }
});
app.use(authMiddleware(accounts, config));
app.use(`${config.baseUrl}api`, createApiRouter({ config, accounts, shares, db }));
app.accounts = accounts;
app.shares = shares;
app.db = db;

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
  const frontendConfig = {
    retentions: config.retentions,
    defaultRetention: config.defaultRetention,
    mailTemplate: config.mailTemplate,
    requireBucketPassword: config.requireBucketPassword,
    maxFileSize: config.maxFileSize,
    maxBucketSize: config.maxBucketSize,
    disableQrCode: config.disableQrCode,
    accountsEnabled: true,
    allowRegistration: config.allowRegistration !== false,
    sessionCookieName: config.sessionCookieName,
  };

  eventBus.emit('getFrontendConfig', frontendConfig);

  res.json(frontendConfig);
});

app.get(`${ config.baseUrl }console`, (req, res) => {
  res.send(consolePage({ ...pugVars, lang: req.translations }));
});

app.get(`${ config.baseUrl }admin`, (req, res) => {
  res.send(consolePage({ ...pugVars, lang: req.translations, adminTab: true }));
});

app.get(`${ config.baseUrl }admin/data.json`, async (req, res) => {
  const legacyPassword = req.get('x-passwd');
  if (req.user?.role !== 'admin') {
    // Compatibility with the legacy Vue admin bundle. New clients use the
    // session cookie or Authorization bearer token from /api/auth/login.
    if (legacyPassword && config.adminPass) {
      try {
        await accounts.authenticate(config.adminUsername || 'admin', legacyPassword, req.ip || 'unknown');
      } catch {
        return setTimeout(() => res.status(403).send('Forbidden'), 500);
      }
    } else {
      return res.status(401).json({ error: 'Administrator authentication required', code: 'ADMIN_AUTH_REQUIRED' });
    }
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

  res.json(result);
});

// Controlled share links: /s/<random-token>
app.get(`${ config.baseUrl }s/:token`, (req, res) => {
  const share = shares.getValid(req.params.token);
  if (!share) {
    return res.status(404).send(errorPage({
      ...pugVars,
      error: 'Share link is invalid, expired, revoked, or has reached its download limit.',
      lang: req.translations,
      uploadAppPath: config.uploadAppPath || config.baseUrl,
    }));
  }
  if (share.kind === 'file') {
    return res.redirect(302, `${ config.baseUrl }files/${ encodeURIComponent(share.fid) }?share=${ encodeURIComponent(share.token) }`);
  }
  res.redirect(302, `${ config.baseUrl }${ encodeURIComponent(share.sid) }?share=${ encodeURIComponent(share.token) }`);
});


// List files / Download App
app.get(`${ config.baseUrl }:sid`, async (req, res, next) => {
  if (req.path.endsWith('.json')) {
    const sid = req.params.sid.substr(0, req.params.sid.length - 5);
    if (!db.get(sid)) return res.status(404).end();

    const bucketAccess = canAccessBucket(req, sid);
    if (!bucketAccess.allowed) return permissionFailure(req, res, bucketAccess);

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

    const archiveAccess = canAccessBucket(req, sid);
    if (!archiveAccess.allowed) return permissionFailure(req, res, archiveAccess);
    req.authorizedShare = archiveAccess.share || null;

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
        if (req.authorizedShare) shares.noteDownload(req.authorizedShare.token);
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

    const fileAccess = canAccessFile(req, info);
    if (!fileAccess.allowed) return permissionFailure(req, res, fileAccess);
    req.authorizedShare = fileAccess.share || null;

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
        if (req.authorizedShare) shares.noteDownload(req.authorizedShare.token);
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
    // Account-based upload authorization. Session tokens are validated by the
    // O(1) middleware above; Argon2 is only used while creating a session.
    if (config.accountsEnabled !== false && !req.user) {
      return res.status(401).json({ error: 'Login is required before uploading', code: 'AUTH_REQUIRED' });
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
      const lockOwnerId = bucketOwnerId(fid);
      if (config.accountsEnabled !== false && lockOwnerId && req.user && lockOwnerId !== req.user.id) {
        return res.status(403).end('Forbidden');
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
          const uploadOwnerId = info.metadata?.ownerId || null;
          if (config.accountsEnabled !== false && uploadOwnerId && req.user && uploadOwnerId !== req.user.id) {
            return res.status(403).end('Forbidden');
          }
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

        const existingBucketOwnerId = bucketOwnerId(meta.sid);
        if (config.accountsEnabled !== false && existingBucketOwnerId && req.user && existingBucketOwnerId !== req.user.id) {
          return res.status(403).json({ message: 'This bucket belongs to another user.' });
        }

        meta.uploadLength = uploadLength;
        meta.key = randomUUID();
        meta.createdAt = Date.now().toString();
        if (req.user) {
          meta.ownerId = req.user.id;
          meta.ownerName = req.user.username;
        }

        if (typeof meta.password === 'string' && meta.password.length > 0) {
          meta.password = await hashPassword(meta.password);
        } else {
          delete meta.password;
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
