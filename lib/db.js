'use strict';
const fsp = require('fs-promise');
const path = require('path');
const { randomBytes } = require('crypto');
const debug = require('debug')('psitransfer:db');
const config = require('../config');
const DownloadStatsStore = require('./download-stats');

function isValidUploaderToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(token);
}

function metadataFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  return false;
}

module.exports = class DB {

  constructor(uploadDir, store) {
    this.initialized = false;
    this.db = {};
    // fids of one-time files with a running download
    this.claims = new Set();

    this.uploadDir = uploadDir;
    this.store = store;
    this.downloadStats = new DownloadStatsStore(path.resolve(uploadDir, '.download-stats.json'));

    // delete expired files
    const gc = () => {
      let sid,f,expires;
      for (sid of Object.keys(this.db)) {
        for (f of this.db[sid]) {
          // expire on maxAge
          expires = (+f.metadata.createdAt) + (config.maxAge * 1000) - Date.now();

          // respect one-time downloads
          if(expires > 0 && Number.isInteger(+f.metadata.retention)) {
            expires = (+f.metadata.createdAt) + (+f.metadata.retention * 1000) - Date.now();
          }

          if(expires <= 0) {
            debug(`Expired ${sid}++${f.key}`);
            this.remove(sid, f.key).catch(e => console.error(e));
          }
        }
      }
    };
    setInterval(gc, 60 * 1000).unref();

  }


  init() {
    if(this.initialized) return;
    this.initialized = true;

    try {
      this.downloadStats.init();
      this._sync();
    } catch(e) {
      this.initialized = false;
      e.message = `db initialization failed with error ${e.message}`;
      throw e;
    }
  }

  getUploaderToken(sid) {
    const bucket = this.get(sid);
    if(bucket) {
      for(const file of bucket) {
        const token = file.metadata && (file.metadata.uploaderToken || file.metadata.ownerToken);
        if(isValidUploaderToken(token)) return token;
      }
    }
    return this.downloadStats.tokenForSid(sid);
  }

  createUploaderToken(sid) {
    const token = `ut_${randomBytes(24).toString('base64url')}`;
    this.downloadStats.rememberToken(token, sid);
    this.downloadStats.scheduleSave();
    return token;
  }

  getOrCreateUploaderToken(sid) {
    return this.getUploaderToken(sid) || this.createUploaderToken(sid);
  }

  resolveUploaderToken(token) {
    if(!isValidUploaderToken(token)) return null;
    return this.downloadStats.resolveToken(token);
  }

  getUploaderStats(token) {
    const files = this.downloadStats.forToken(token);
    if(!files) return null;
    const totals = files.reduce((sum, file) => {
      sum.files += 1;
      sum.downloads += file.downloadCount || 0;
      if(file.lastDownloadAt && (!sum.lastDownloadAt || file.lastDownloadAt > sum.lastDownloadAt)) {
        sum.lastDownloadAt = file.lastDownloadAt;
      }
      return sum;
    }, { files: 0, downloads: 0, lastDownloadAt: null });
    return { token, files, totals, generatedAt: Date.now() };
  }

  getAllDownloadStats() {
    return Object.fromEntries(this.downloadStats.list().map(record => [record.fid, record]));
  }

  getDownloadStatsArray() {
    return this.downloadStats.list();
  }

  getDownloadBucketStats() {
    return this.downloadStats.bucketSummary();
  }

  getFileDownloadStats(sidOrFid, maybeKey) {
    const fid = maybeKey ? `${sidOrFid}++${maybeKey}` : sidOrFid;
    return this.downloadStats.get(fid);
  }

  async flushDownloadStats() {
    await this.downloadStats.flush();
  }

  /**
   * Record one completed download for a file. The Map increment is synchronous
   * inside DownloadStatsStore; concurrent finish handlers therefore both count.
   */
  recordDownload(sid, key, options = {}) {
    const fid = `${sid}++${key}`;
    const file = this.get(sid)?.find(item => item.key === key);
    const metadata = file?.metadata || {};
    const uploaderToken = options.uploaderToken
      || metadata.uploaderToken
      || metadata.ownerToken
      || null;
    const notifyEnabled = options.notifyUploader !== undefined
      ? metadataFlag(options.notifyUploader)
      : metadataFlag(metadata.notifyUploader ?? metadata.downloadNotifications);
    const notifyUrl = options.notifyUrl
      || metadata.notifyUrl
      || metadata.uploaderNotifyUrl
      || metadata.callbackUrl
      || metadata.webhookUrl
      || null;

    const result = this.downloadStats.recordDownload({
      fid,
      sid,
      key,
      name: options.name || metadata.name || key,
      uploaderToken,
      notifyUploader: notifyEnabled,
      notifyUrl,
    });

    if(file) {
      file.metadata.downloadCount = result.record.downloadCount;
      file.metadata.downloads = result.record.downloadCount;
      file.metadata.lastDownload = result.record.lastDownloadAt;
      file.metadata.lastDownloadAt = result.record.lastDownloadAt;
      file.metadata.lastDownloadTime = result.record.lastDownloadAt;
    }
    return result;
  }


  /**
   * @private
   */
  _sync() {
    fsp.ensureDirSync(this.uploadDir);

    fsp.readdirSync(this.uploadDir).forEach((sid) => {
      this._import(sid);
    });
  }


  /**
   * @private
   */
  _import(sid) {
    const p = path.resolve(this.uploadDir, sid);
    const stat = fsp.statSync(p);
    if(!stat.isDirectory()) return;

    fsp.readdirSync(p).forEach(async (key) => {
      if(path.extname(key) !== '') {
        return Promise.resolve();
      }
      try {
        let info = await this.store.info(`${sid}++${key}`);
        this.add(sid, key, info);
      } catch(e) {
        console.error(e);
      }
    });
  }


  add(sid, key, data) {
    if(!this.initialized) throw new Error('DB not initialized_');
    if(!this.db[sid]) this.db[sid] = [];
    data.key = key;
    const old = this.db[sid].findIndex(i => i.key === key);
    if(old !== -1) {
      this.db[sid].splice(old, 1, data);
      debug(`Updated ${sid}++${key}`);
    } else {
      this.db[sid].push(data);
      debug(`Added ${sid}++${key}`);
    }
  }


  async remove(sid, key) {
    if(!this.initialized) throw new Error('DB not initialized');
    debug(`Remove ${sid}++${key}`);
    await this.store.del(sid + '++' + key);
    // tolerate concurrent removal of the same file
    const bucket = this.get(sid);
    if(!bucket) return;
    const i = bucket.findIndex(item => item.key === key);
    if(i === -1) return;
    bucket.splice(i, 1);
    if(bucket.length === 0) {
      delete this.db[sid];
      try {
        await fsp.rmdir(path.resolve(this.uploadDir, sid));
      } catch(e) {
        if(e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e;
      }
    }
  }


  /**
   * Atomically claim a file for a one-time download.
   * Must stay synchronous: no await between check and set.
   * @returns {boolean} false if already claimed or not (anymore) in the db
   */
  claim(sid, key) {
    const fid = `${sid}++${key}`;
    if(this.claims.has(fid)) return false;
    const bucket = this.get(sid);
    if(!bucket || !bucket.some(item => item.key === key)) return false;
    this.claims.add(fid);
    return true;
  }


  release(sid, key) {
    this.claims.delete(`${sid}++${key}`);
  }


  isClaimed(sid, key) {
    return this.claims.has(`${sid}++${key}`);
  }


  async updateLastDownload(sid, key) {
    debug(`Update last download ${sid}++${key}`);
    const data = this.get(sid).find(item => item.key === key);
    if(!data) return;
    const { record } = this.recordDownload(sid, key);
    data.metadata.lastDownload = record.lastDownloadAt;
    data.metadata.downloadCount = record.downloadCount;
    await this.store.update(`${sid}++${key}`, data);
    return record;
  }


  async updateMetadata(sid, key, data) {
    debug(`Update metadata ${ sid }++${ key }`);
    const file = this.get(sid).find(item => item.key === key);
    if (!file) return;
    file.metadata = { ...file.metadata, ...data };
    await this.store.update(`${ sid }++${ key }`, file);
  }

  async lock(sid) {
    const files = this.get(sid);
    if(!files) return;
    await Promise.all(files.map(async file => {
      await this.updateMetadata(sid, file.key, { buckedLocked: true });
    }));
  }

  isLocked(sid) {
    const files = this.get(sid);
    if(!files) return false;
    return files.some(file => file.metadata.buckedLocked);
  }

  get(sid) {
    return this.db[sid];
  }

  bucketSize(sid) {
    const bucket = this.get(sid);
    if(!bucket) return 0;
    return bucket.reduce((v, file) => v + +file.metadata.uploadLength, 0);
  }

};
