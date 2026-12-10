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

function isValidUploaderToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(token);
}

function parseOptionalBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  return false;
}

function normalizeNotificationUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  const url = new URL(String(value));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('notifyUrl must use http or https');
  }
  return String(value).slice(0, 2048);
}

function parseArchiveDownloadId(fid) {
  if (typeof fid !== 'string') return null;
  const match = fid.match(/^(.+?)\+\+([0-9a-f]{32})\.(tar\.gz|zip)$/i);
  if (!match) return null;
  const [, sid, archiveToken, format] = match;
  if (!utils.isSafeBucketFid(sid)) return null;
  return { sid, archiveToken, format };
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
const uploaderStatsPage = pug.compileFile(path.join(__dirname, '../public/pug/uploader-stats.pug'), { pretty: true });

const store = new Store(config.uploadDir);
const Db = require('./db');
const { createGzip } = require("zlib");
const httpErrors = require("http-errors");
const db = new Db(config.uploadDir, store);
db.init();
const app = express();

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
  };

  eventBus.emit('getFrontendConfig', frontendConfig);

  res.json(frontendConfig);
});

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


function adminAuthorizedForStats(req, res) {
  if (!config.adminPass) return false;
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

function extractUploaderToken(req) {
  const authorization = req.get('authorization') || '';
  const bearer = authorization.match(/^Bearer\s+([A-Za-z0-9_.-]{16,128})$/i);
  const headerToken = req.get('x-uploader-token')
    || req.get('x-owner-token')
    || req.get('x-upload-token');
  const token = req.params.token
    || req.query.token
    || req.query.uploaderToken
    || req.query.ownerToken
    || req.query.uploader_token
    || headerToken
    || (bearer ? bearer[1] : '');
  return String(token || '').trim();
}

function publicUploaderFile(record) {
  return {
    fid: record.fid,
    sid: record.sid,
    key: record.key,
    name: record.name,
    downloadCount: record.downloadCount || 0,
    count: record.downloadCount || 0,
    downloads: record.downloadCount || 0,
    downloadsCount: record.downloadCount || 0,
    firstDownloadAt: record.firstDownloadAt || null,
    lastDownloadAt: record.lastDownloadAt || record.lastDownload || null,
    lastDownload: record.lastDownloadAt || record.lastDownload || null,
    lastDownloadTime: record.lastDownloadAt || record.lastDownload || null,
    notifyUploader: Boolean(record.notifyUploader),
    recentEvents: Array.isArray(record.events) ? record.events.slice(-10) : [],
    downloadUrl: `${config.baseUrl}files/${encodeURIComponent(record.fid)}`,
  };
}

function sendUploaderStats(req, res) {
  const token = extractUploaderToken(req);
  if (!db.resolveUploaderToken(token)) {
    res.set('Cache-Control', 'no-store');
    return res.status(401).json({
      error: 'A valid uploader statistics token is required.',
      code: 'UPLOADER_TOKEN_REQUIRED',
    });
  }

  const payload = db.getUploaderStats(token);
  if (!payload) {
    return res.status(404).json({ error: 'No statistics found for this uploader token.', code: 'STATS_NOT_FOUND' });
  }

  const files = payload.files.map(publicUploaderFile);
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.json({
    token,
    files,
    stats: files,
    items: files,
    totals: payload.totals,
    generatedAt: payload.generatedAt,
  });
}

// Uploader-facing statistics page. The token is a random capability URL;
// it is only returned to the browser that completed the upload.
app.get(`${ config.baseUrl }uploader`, (req, res) => {
  res.send(uploaderStatsPage({
    ...pugVars,
    lang: req.translations,
    uploaderToken: String(req.query.token || ''),
  }));
});

app.get(`${ config.baseUrl }uploader-stats`, (req, res) => {
  res.redirect(`${ config.baseUrl }uploader?token=${encodeURIComponent(String(req.query.token || ''))}`);
});

app.get(`${ config.baseUrl }uploader/stats/:token`, sendUploaderStats);
app.get(`${ config.baseUrl }uploader/stats`, sendUploaderStats);
app.get(`${ config.baseUrl }uploader/download-stats.json`, sendUploaderStats);
app.get(`${ config.baseUrl }upload-stats.json`, sendUploaderStats);
app.get(`${ config.baseUrl }api/uploader/stats`, sendUploaderStats);
app.get(`${ config.baseUrl }api/download-stats`, sendUploaderStats);

function sendFileDownloadStats(req, res) {
  const fid = req.params.fid;
  const stat = db.getFileDownloadStats(fid);
  const token = extractUploaderToken(req);
  const ownsFile = token
    && db.resolveUploaderToken(token)
    && stat
    && (stat.uploaderToken === token || db.downloadStats.tokenSidsFor(token).includes(stat.sid));

  if (!ownsFile) {
    res.set('Cache-Control', 'no-store');
    return res.status(401).json({
      error: 'A valid uploader token for this file is required.',
      code: 'UPLOADER_TOKEN_REQUIRED',
    });
  }

  const file = publicUploaderFile(stat);
  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.json({
    fid,
    downloadCount: file.downloadCount,
    lastDownloadAt: file.lastDownloadAt,
    file,
    stats: file,
  });
}

app.get(`${ config.baseUrl }files/:fid/download-stats`, sendFileDownloadStats);
app.get(`${ config.baseUrl }files/:fid/stats`, sendFileDownloadStats);
app.get(`${ config.baseUrl }api/files/:fid/download-stats`, sendFileDownloadStats);
app.get(`${ config.baseUrl }api/files/:fid/stats`, sendFileDownloadStats);

// Live download notifications for an open uploader statistics page.
app.get(`${ config.baseUrl }uploader/events`, (req, res) => {
  const token = extractUploaderToken(req);
  if (!db.resolveUploaderToken(token)) {
    return res.status(401).json({ error: 'A valid uploader statistics token is required.' });
  }

  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, token })}\n\n`);

  const listener = (payload) => {
    if (!payload || payload.uploaderToken !== token) return;
    res.write(`event: download\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  eventBus.on('uploaderDownloaded', listener);

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 25000);
  keepAlive.unref();

  req.on('close', () => {
    clearInterval(keepAlive);
    eventBus.off('uploaderDownloaded', listener);
  });
});

// Administrator-wide per-file download statistics.
function sendAdminDownloadStats(req, res, next) {
  if (!config.adminPass) return next();
  if (!adminAuthorizedForStats(req, res)) return;

  const files = db.getDownloadStatsArray().map(publicUploaderFile);
  const buckets = db.getDownloadBucketStats();
  const totals = files.reduce((sum, file) => {
    sum.downloads += file.downloadCount;
    if (file.lastDownloadAt && (!sum.lastDownloadAt || file.lastDownloadAt > sum.lastDownloadAt)) {
      sum.lastDownloadAt = file.lastDownloadAt;
    }
    return sum;
  }, { files: files.length, downloads: 0, lastDownloadAt: null });

  res.set('Cache-Control', 'private, max-age=0, no-cache, no-store, must-revalidate');
  res.json({ files, stats: Object.fromEntries(files.map(file => [file.fid, file])), buckets, totals, generatedAt: Date.now() });
}

app.get(`${ config.baseUrl }admin/download-stats.json`, sendAdminDownloadStats);
app.get(`${ config.baseUrl }admin/download-stats`, sendAdminDownloadStats);
app.get(`${ config.baseUrl }admin/downloads.json`, sendAdminDownloadStats);
app.get(`${ config.baseUrl }admin/stats.json`, sendAdminDownloadStats);

app.get(`${ config.baseUrl }admin/share-stats.json`, (req, res, next) => {
  if (!config.adminPass) return next();
  if (!adminAuthorizedForStats(req, res)) return;

  const files = db.getDownloadStatsArray();
  const stats = {};
  for (const bucket of db.getDownloadBucketStats()) {
    stats[bucket.sid] = {
      count: bucket.downloadCount,
      downloadCount: bucket.downloadCount,
      fileCount: bucket.fileCount,
      lastDownload: bucket.lastDownloadAt,
      lastDownloadAt: bucket.lastDownloadAt,
    };
  }
  for (const file of files) {
    stats[file.sid] = stats[file.sid] || { count: 0, downloadCount: 0, fileCount: 0, lastDownload: null };
  }
  res.json(stats);
});


// List files / Download App
app.get(`${ config.baseUrl }:sid`, async (req, res, next) => {
  if (req.url.endsWith('.json')) {
    const sid = req.params.sid.substr(0, req.params.sid.length - 5);
    if (!db.get(sid)) return res.status(404).end();

    const downloadPassword = req.get('x-download-pass');
    const items = db.get(sid).map(item => {
      const metadata = { ...(item.metadata || {}) };
      // The uploader capability token and callback details are private to the
      // uploader statistics link; the download list must not expose them.
      delete metadata.uploaderToken;
      delete metadata.ownerToken;
      delete metadata.uploaderNotifyUrl;
      delete metadata.notifyUrl;
      delete metadata.callbackUrl;
      delete metadata.webhookUrl;
      delete metadata.notificationUrl;
      delete metadata.mailOpts;
      return {
        ...item,
        metadata,
        url: `${ config.baseUrl }files/${ sid }++${ item.key }`
      };
    });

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
  const archiveDownload = parseArchiveDownloadId(req.params.fid);
  if (archiveDownload) {
    const sid = archiveDownload.sid;
    const format = archiveDownload.format;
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
        const downloadRecords = await Promise.all(files.map(async info => {
          const fileSid = info.metadata.sid;
          const fileKey = info.metadata.key;
          let record;
          if (info.metadata.retention === 'one-time') {
            record = db.recordDownload(fileSid, fileKey, { name: info.metadata.name }).record;
            await db.remove(fileSid, fileKey);
          } else {
            record = await db.updateLastDownload(fileSid, fileKey);
          }

          eventBus.emit('uploaderDownloaded', {
            type: 'archive',
            sid: fileSid,
            fid: `${ fileSid }++${ fileKey }`,
            file: info.metadata.name,
            metadata: info.metadata,
            stats: record,
            date: Date.now(),
            shareUrl: req.protocol + '://' + req.get('host') + req.originalUrl,
            uploaderToken: record?.uploaderToken || info.metadata.uploaderToken || null,
          });
          return record;
        }));

        eventBus.emit('archiveDownloaded', {
          sid,
          file: filename,
          metadata: files[0].metadata,
          bucket: files,
          downloadStats: downloadRecords,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
        eventBus.emit('downloadStatsUpdated', { sid, records: downloadRecords });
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
        let record;
        if (oneTime) {
          record = db.recordDownload(info.metadata.sid, info.metadata.key, {
            name: info.metadata.name,
          }).record;
          await db.remove(info.metadata.sid, info.metadata.key);
        } else {
          record = await db.updateLastDownload(info.metadata.sid, info.metadata.key);
        }

        eventBus.emit('fileDownloaded', {
          sid,
          file: info.metadata.name,
          metadata: info.metadata,
          stats: record,
          downloadCount: record?.downloadCount,
          lastDownloadAt: record?.lastDownloadAt,
          url: req.protocol + '://' + req.get('host') + req.originalUrl,
        });
        eventBus.emit('uploaderDownloaded', {
          type: 'file',
          sid: info.metadata.sid,
          fid: req.params.fid,
          file: info.metadata.name,
          metadata: info.metadata,
          stats: record,
          date: Date.now(),
          shareUrl: req.protocol + '://' + req.get('host') + req.originalUrl,
          uploaderToken: record?.uploaderToken || info.metadata.uploaderToken || null,
        });
        eventBus.emit('downloadStatsUpdated', {
          sid: info.metadata.sid,
          fid: req.params.fid,
          record,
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

        // Uploader capability token: the first upload in a bucket receives one
        // via the response header; the browser may reuse it for later sessions.
        const suppliedToken = meta.uploaderToken || meta.ownerToken;
        if (suppliedToken !== undefined && suppliedToken !== '') {
          if (!isValidUploaderToken(String(suppliedToken))) {
            return res.status(400).end('Invalid uploader token');
          }
          meta.uploaderToken = String(suppliedToken);
          db.downloadStats.rememberToken(meta.uploaderToken, meta.sid);
        } else {
          meta.uploaderToken = db.getOrCreateUploaderToken(meta.sid);
        }
        delete meta.ownerToken;
        res.setHeader('X-Uploader-Token', meta.uploaderToken);
        res.setHeader('X-Owner-Token', meta.uploaderToken);

        // Optional download notification for the uploader.
        const notificationFlag = meta.notifyUploader !== undefined
          ? meta.notifyUploader
          : meta.downloadNotifications;
        if (notificationFlag !== undefined && notificationFlag !== '') {
          meta.notifyUploader = parseOptionalBoolean(notificationFlag) ? 'true' : 'false';
        } else {
          delete meta.notifyUploader;
        }
        delete meta.downloadNotifications;

        try {
          const notifyUrl = normalizeNotificationUrl(meta.notifyUrl || meta.uploaderNotifyUrl || meta.callbackUrl);
          if (notifyUrl) {
            meta.notifyUrl = notifyUrl;
            meta.notifyUploader = meta.notifyUploader || 'true';
          } else {
            delete meta.notifyUrl;
            delete meta.uploaderNotifyUrl;
            delete meta.callbackUrl;
          }
        } catch (e) {
          return res.status(400).end('Invalid notification URL');
        }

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
module.exports.db = db;
