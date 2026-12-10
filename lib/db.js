'use strict';
const fsp = require('fs-promise');
const path = require('path');
const { randomUUID } = require('crypto');
const debug = require('debug')('psitransfer:db');
const config = require('../config');

module.exports = class DB {

  constructor(uploadDir, store) {
    this.initialized = false;
    this.db = {};
    // fids of one-time files with a running download
    this.claims = new Set();
    // sid -> number of consumed downloads (download-limit feature)
    this.downloadCounts = new Map();
    this._countsFile = path.resolve(uploadDir, '.download-counts.json');
    this._countsSaveTimer = null;

    this.uploadDir = uploadDir;
    this.store = store;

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
      this._loadCounts();
      this._sync();
    } catch(e) {
      this.initialized = false;
      e.message = `db initialization failed with error ${e.message}`;
      throw e;
    }
  }


  /**
   * Restore persisted download counts, tolerate a missing or corrupt file
   * @private
   */
  _loadCounts() {
    let counts;
    try {
      counts = fsp.readJsonSync(this._countsFile);
    } catch(e) {
      return;
    }
    for (const [sid, count] of Object.entries(counts || {})) {
      if (Number.isInteger(count) && count > 0) this.downloadCounts.set(sid, count);
    }
  }


  _scheduleCountsSave() {
    if (this._countsSaveTimer) return;
    this._countsSaveTimer = setTimeout(() => {
      this._countsSaveTimer = null;
      this._saveCounts().catch(e => console.error('Failed to persist download counts:', e));
    }, 250);
    this._countsSaveTimer.unref();
  }


  /**
   * Persist the counts via temp file and rename, so a crash never
   * leaves a partially written file behind
   * @private
   */
  async _saveCounts() {
    const tmp = `${ this._countsFile }.${ randomUUID() }.tmp`;
    try {
      await fsp.writeJson(tmp, Object.fromEntries(this.downloadCounts));
      await fsp.rename(tmp, this._countsFile);
    } catch (e) {
      await fsp.unlink(tmp).catch(() => {});
      throw e;
    }
  }


  /**
   * Per-bucket download limit from the file metadata, null means unlimited
   */
  downloadLimit(sid) {
    const bucket = this.get(sid);
    if(!bucket) return null;
    for (const file of bucket) {
      const limit = parseInt(file.metadata.downloadLimit, 10);
      if (Number.isInteger(limit) && limit > 0) return limit;
    }
    return null;
  }


  downloadCount(sid) {
    return this.downloadCounts.get(sid) || 0;
  }


  isDownloadLimitReached(sid) {
    const limit = this.downloadLimit(sid);
    return limit !== null && this.downloadCount(sid) >= limit;
  }


  /**
   * Atomically consume one download slot for a bucket.
   * Must stay synchronous: no await between check and increment,
   * so concurrent downloads are all counted and never exceed the limit.
   * @returns {boolean} false if the download limit is already reached
   */
  consumeDownload(sid) {
    if (this.isDownloadLimitReached(sid)) return false;
    this.downloadCounts.set(sid, this.downloadCount(sid) + 1);
    this._scheduleCountsSave();
    return true;
  }


  /**
   * Give back a consumed slot, eg when a download aborts before completion
   */
  releaseDownload(sid) {
    const count = this.downloadCount(sid);
    if (count <= 1) this.downloadCounts.delete(sid);
    else this.downloadCounts.set(sid, count - 1);
    this._scheduleCountsSave();
  }


  resetDownloadCount(sid) {
    this.downloadCounts.delete(sid);
    this._scheduleCountsSave();
  }


  /**
   * Set or clear (limit === null) the download limit of a bucket
   */
  async setDownloadLimit(sid, limit) {
    const bucket = this.get(sid);
    if(!bucket) return false;
    const downloadLimit = limit === null ? '' : String(limit);
    await Promise.all(bucket.map(file =>
      this.updateMetadata(sid, file.key, { downloadLimit })
    ));
    return true;
  }


  /**
   * Download-limit statistics for all buckets, eg for the admin UI
   */
  shareStats() {
    const stats = {};
    for (const sid of Object.keys(this.db)) {
      const limit = this.downloadLimit(sid);
      const count = this.downloadCount(sid);
      stats[sid] = {
        limit,
        count,
        remaining: limit === null ? null : Math.max(0, limit - count),
        exhausted: limit !== null && count >= limit,
      };
    }
    return stats;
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
      if(this.downloadCounts.delete(sid)) this._scheduleCountsSave();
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
    data.metadata.lastDownload = Date.now();
    await this.store.update(`${sid}++${key}`, data);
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
