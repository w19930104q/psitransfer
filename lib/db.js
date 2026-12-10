'use strict';
const fsp = require('fs-promise');
const path = require('path');
const debug = require('debug')('psitransfer:db');
const config = require('../config');
const { getFileExpiresAt } = require('./adminBatch');

module.exports = class DB {

  constructor(uploadDir, store) {
    this.initialized = false;
    this.db = {};
    // fids of one-time files with a running download
    this.claims = new Set();
    // fids currently selected for an admin batch deletion
    this.deleting = new Set();

    this.uploadDir = uploadDir;
    this.store = store;

    // delete expired files
    const gc = () => {
      let sid,f,expires;
      for (sid of Object.keys(this.db)) {
        for (f of this.db[sid]) {
          // expire on maxAge
          expires = this.expiresAt(f) - Date.now();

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
      this._sync();
    } catch(e) {
      this.initialized = false;
      e.message = `db initialization failed with error ${e.message}`;
      throw e;
    }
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


  expiresAt(file, now = Date.now()) {
    return getFileExpiresAt(file, now, config.maxAge);
  }

  beginDeletion(fids) {
    for (const fid of fids || []) this.deleting.add(fid);
  }

  clearDeletion(fids) {
    for (const fid of fids || []) this.deleting.delete(fid);
  }

  isDeleting(fid) {
    return this.deleting.has(fid);
  }

  anyDeleting(fids) {
    return (fids || []).some(fid => this.deleting.has(fid));
  }

  /**
   * Delete many files with bounded filesystem concurrency, then update the
   * in-memory index once per successful item. Failures are reported per file
   * and leave that record and its artifacts untouched.
   */
  async removeMany(targets, { concurrency = 32 } = {}) {
    if(!this.initialized) throw new Error('DB not initialized');
    const startedAt = Date.now();
    const uniqueTargets = [];
    const seen = new Set();
    for (const target of targets || []) {
      const fid = target.fid || `${target.sid}++${target.key}`;
      if(seen.has(fid)) continue;
      seen.add(fid);
      uniqueTargets.push({ ...target, fid });
    }

    const deleted = [];
    const failed = [];
    let cursor = 0;
    const worker = async () => {
      while(cursor < uniqueTargets.length) {
        const target = uniqueTargets[cursor++];
        try {
          debug(`Batch remove ${target.fid}`);
          await this.store.del(target.fid);
          this.claims.delete(target.fid);
          deleted.push(target);
        } catch(e) {
          console.error(`Batch remove failed for ${target.fid}:`, e);
          failed.push({
            sid: target.sid,
            key: target.key,
            fid: target.fid,
            error: e.code || e.message,
          });
        }
      }
    };
    const workerCount = Math.max(1, Math.min(concurrency, uniqueTargets.length || 1));
    await Promise.all(Array.from({ length: workerCount }, worker));

    const removedBySid = new Map();
    for (const target of deleted) {
      if(!removedBySid.has(target.sid)) removedBySid.set(target.sid, new Set());
      removedBySid.get(target.sid).add(target.key);
    }

    for (const [sid, removedKeys] of removedBySid) {
      const bucket = this.get(sid);
      if(!bucket) continue;
      const remaining = bucket.filter(file => !removedKeys.has(file.key));
      if(remaining.length === bucket.length) continue;
      if(remaining.length === 0) {
        delete this.db[sid];
        try {
          await fsp.rmdir(path.resolve(this.uploadDir, sid));
        } catch(e) {
          if(e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') console.error(e);
        }
      } else {
        this.db[sid] = remaining;
      }
    }

    return {
      total: uniqueTargets.length,
      deleted: deleted.length,
      failed,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Extend many files. Additive extension stores an explicit expiresAt so
   * old upload timestamps do not make the extension ineffective. Replacing
   * retention also re-bases the timed retention at the operation time.
   */
  async extendMany(targets, options = {}) {
    if(!this.initialized) throw new Error('DB not initialized');
    const updated = [];
    const failed = [];
    let cursor = 0;
    const targetList = targets || [];
    const workerCount = Math.max(1, Math.min(8, targetList.length || 1));

    const worker = async () => {
      while(cursor < targetList.length) {
        const target = targetList[cursor++];
        const fid = target.fid || `${target.sid}++${target.key}`;
        try {
          const file = this.get(target.sid)?.find(item => item.key === target.key);
          if(!file) throw new Error('File is no longer present');

          const now = Date.now();
          const metadata = {};
          if(options.extendSeconds) {
            const currentExpiry = this.expiresAt(file, now);
            metadata.expiresAt = Math.max(currentExpiry, now) + options.extendSeconds * 1000;
            metadata.extendedAt = now;
            metadata.extensionSeconds = options.extendSeconds;
          } else if(options.retentionSeconds) {
            metadata.retention = String(options.retentionSeconds);
            metadata.retentionBaseAt = String(now);
            metadata.expiresAt = now + options.retentionSeconds * 1000;
          } else {
            throw new Error('No extension duration provided');
          }

          await this.updateMetadata(target.sid, target.key, metadata);
          updated.push({ ...target, fid, expiresAt: metadata.expiresAt });
        } catch(e) {
          console.error(`Batch extend failed for ${fid}:`, e);
          failed.push({ sid: target.sid, key: target.key, fid, error: e.code || e.message });
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, worker));
    return { updated: updated.length, targets: updated, failed };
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
