 'use strict';

 const fs = require('fs');
 const path = require('path');
 const { randomUUID } = require('crypto');

 const MAX_EVENTS_PER_FILE = 50;

 function cloneRecord(record) {
   return {
     ...record,
     events: Array.isArray(record.events) ? record.events.slice(-MAX_EVENTS_PER_FILE) : []
   };
 }

 /**
  * Per-file download statistics.
  *
  * The in-memory counters are the authoritative hot path. `recordDownload()`
  * mutates a Map synchronously, so two finish events from concurrent downloads
  * can never perform a read-modify-write race through async JSON writes.
  * The JSON file is a best-effort durable snapshot written atomically.
  */
 class DownloadStatsStore {
   constructor(file) {
     this.file = file;
     this.records = new Map();
     // uploader token -> set of bucket ids owned by that token
     this.tokenSids = new Map();
     this.saveTimer = null;
     this.saveQueue = Promise.resolve();
   }

   init() {
     let data = null;
     try {
       data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
     } catch (err) {
       if (err.code !== 'ENOENT') {
         console.error(`Failed to load download stats ${this.file}: ${err.message}`);
       }
       return this;
     }

     if (!data || typeof data !== 'object') return this;

     if (data.files && typeof data.files === 'object') {
       for (const [fid, record] of Object.entries(data.files)) {
         if (!record || typeof record !== 'object') continue;
         const count = Number.isInteger(record.downloadCount) && record.downloadCount > 0
           ? record.downloadCount
           : 0;
         this.records.set(fid, {
           fid,
           sid: record.sid || String(fid).split('++')[0],
           key: record.key || String(fid).split('++')[1] || '',
           name: record.name || '',
           downloadCount: count,
           firstDownloadAt: Number.isFinite(record.firstDownloadAt) ? record.firstDownloadAt : null,
           lastDownloadAt: Number.isFinite(record.lastDownloadAt) ? record.lastDownloadAt : null,
           lastDownload: Number.isFinite(record.lastDownload) ? record.lastDownload : null,
           uploaderToken: record.uploaderToken || null,
           notifyUploader: Boolean(record.notifyUploader),
           notifyUrl: typeof record.notifyUrl === 'string' ? record.notifyUrl : null,
           events: Array.isArray(record.events) ? record.events.slice(-MAX_EVENTS_PER_FILE) : [],
         });
       }
     }

     if (data.tokens && typeof data.tokens === 'object') {
       for (const [token, sids] of Object.entries(data.tokens)) {
         if (Array.isArray(sids)) {
           this.tokenSids.set(token, new Set(sids.filter(Boolean)));
         } else if (typeof sids === 'string' && sids) {
           this.tokenSids.set(token, new Set([sids]));
         }
       }
     }

     // Rebuild token ownership from records for files created before token index.
     for (const record of this.records.values()) {
       if (record.uploaderToken) this.rememberToken(record.uploaderToken, record.sid, false);
     }

     return this;
   }

   rememberToken(token, sid, schedule = true) {
     if (typeof token !== 'string' || token.length < 16 || !sid) return;
     let sids = this.tokenSids.get(token);
     if (!sids) {
       sids = new Set();
       this.tokenSids.set(token, sids);
     }
     if (!sids.has(sid)) {
       sids.add(sid);
       if (schedule) this.scheduleSave();
     }
   }

   tokenSidsFor(token) {
     const sids = this.tokenSids.get(token);
     return sids ? Array.from(sids) : [];
   }

   tokenForSid(sid) {
     for (const [token, sids] of this.tokenSids) {
       if (sids.has(sid)) return token;
     }
     for (const record of this.records.values()) {
       if (record.sid === sid && record.uploaderToken) return record.uploaderToken;
     }
     return null;
   }

   resolveToken(token) {
     if (typeof token !== 'string' || token.length < 16) return null;
     if (this.tokenSids.has(token)) return token;
     for (const record of this.records.values()) {
       if (record.uploaderToken === token) {
         this.rememberToken(token, record.sid);
         return token;
       }
     }
     return null;
   }

   scheduleSave(delayMs = 100) {
     if (this.saveTimer) return;
     this.saveTimer = setTimeout(() => {
       this.saveTimer = null;
       this.save().catch(err => console.error('Failed to persist download stats:', err));
     }, delayMs);
   }

   async flush() {
     if (this.saveTimer) {
       clearTimeout(this.saveTimer);
       this.saveTimer = null;
     }
     await this.saveQueue;
     await this.save();
   }

   async _writeFile() {
     const dir = path.dirname(this.file);
     await fs.promises.mkdir(dir, { recursive: true });
     const payload = {
       version: 1,
       updatedAt: Date.now(),
       files: Object.fromEntries(Array.from(this.records, ([fid, record]) => [fid, cloneRecord(record)])),
       tokens: Object.fromEntries(Array.from(this.tokenSids, ([token, sids]) => [token, Array.from(sids)])),
     };
     const tmp = `${this.file}.${randomUUID()}.tmp`;
     try {
       await fs.promises.writeFile(tmp, JSON.stringify(payload), 'utf8');
       await fs.promises.rename(tmp, this.file);
     } catch (err) {
       await fs.promises.unlink(tmp).catch(() => {});
       throw err;
     }
   }

   save() {
     this.saveQueue = this.saveQueue.then(() => this._writeFile());
     return this.saveQueue;
   }

   /**
    * Atomically count one completed download.
    * Must remain synchronous up to the Map mutation; callers rely on this for
    * concurrent downloads in the same Node process.
    */
   recordDownload(input) {
     const now = Date.now();
     const fid = input.fid;
     let record = this.records.get(fid);

     if (!record) {
       record = {
         fid,
         sid: input.sid,
         key: input.key,
         name: input.name || '',
         downloadCount: 0,
         firstDownloadAt: null,
         lastDownloadAt: null,
         lastDownload: null,
         uploaderToken: input.uploaderToken || null,
         notifyUploader: false,
         notifyUrl: null,
         events: [],
       };
       this.records.set(fid, record);
     }

     record.sid = input.sid || record.sid;
     record.key = input.key || record.key;
     if (input.name) record.name = input.name;
     record.downloadCount = (Number.isInteger(record.downloadCount) ? record.downloadCount : 0) + 1;
     record.firstDownloadAt = record.firstDownloadAt || now;
     record.lastDownloadAt = now;
     record.lastDownload = now;

     if (input.uploaderToken) {
       record.uploaderToken = input.uploaderToken;
       this.rememberToken(input.uploaderToken, record.sid, false);
     }
     if (input.notifyUploader !== undefined && input.notifyUploader !== null) {
       record.notifyUploader = Boolean(input.notifyUploader);
     }
     if (typeof input.notifyUrl === 'string' && input.notifyUrl) {
       record.notifyUrl = input.notifyUrl.slice(0, 2048);
     }

     const event = {
       id: randomUUID(),
       at: now,
       count: record.downloadCount,
       name: record.name,
       fid,
       sid: record.sid,
       key: record.key,
     };
     record.events.push(event);
     if (record.events.length > MAX_EVENTS_PER_FILE) {
       record.events.splice(0, record.events.length - MAX_EVENTS_PER_FILE);
     }

     this.scheduleSave();
     return { record: cloneRecord(record), event };
   }

   get(fid) {
     const record = this.records.get(fid);
     return record ? cloneRecord(record) : null;
   }

   list() {
     return Array.from(this.records.values()).map(cloneRecord);
   }

   forToken(token) {
     if (!this.resolveToken(token)) return null;
     const sids = new Set(this.tokenSidsFor(token));
     return this.list()
       .filter(record => record.uploaderToken === token || sids.has(record.sid))
       .sort((a, b) => (b.lastDownloadAt || 0) - (a.lastDownloadAt || 0));
   }

   bucketSummary() {
     const buckets = new Map();
     for (const record of this.records.values()) {
       let summary = buckets.get(record.sid);
       if (!summary) {
         summary = {
           sid: record.sid,
           fileCount: 0,
           downloadCount: 0,
           lastDownloadAt: null,
           uploaderTokens: new Set(),
         };
         buckets.set(record.sid, summary);
       }
       summary.fileCount += 1;
       summary.downloadCount += record.downloadCount;
       if (record.lastDownloadAt && (!summary.lastDownloadAt || record.lastDownloadAt > summary.lastDownloadAt)) {
         summary.lastDownloadAt = record.lastDownloadAt;
       }
       if (record.uploaderToken) summary.uploaderTokens.add(record.uploaderToken);
     }
     return Array.from(buckets.values()).map(summary => ({
       ...summary,
       uploaderTokens: Array.from(summary.uploaderTokens),
     })).sort((a, b) => (b.lastDownloadAt || 0) - (a.lastDownloadAt || 0));
   }
 }

 module.exports = DownloadStatsStore;
