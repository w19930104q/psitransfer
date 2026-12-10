 'use strict';

 const fs = require('node:fs');
 const path = require('node:path');
 const { randomBytes, randomUUID } = require('node:crypto');

 function shareError(status, message, code) {
   const error = new Error(message);
   error.status = status;
   error.code = code;
   return error;
 }

 function normalizeTtlSeconds(value, defaultValue, maxValue) {
   if (value === undefined || value === null || value === '') return defaultValue;
   const seconds = Number(value);
   if (!Number.isFinite(seconds) || seconds < 60) {
     throw shareError(400, 'Share TTL must be at least 60 seconds', 'INVALID_SHARE_TTL');
   }
   return Math.min(Math.floor(seconds), maxValue);
 }

 class ShareStore {
   constructor({ file, config = {} }) {
     this.file = file;
     this.config = config;
     this.shares = new Map();
     this._saveQueue = Promise.resolve();
     this._saveTimer = null;
     this.cleanupTimer = setInterval(() => this.cleanup(), 60 * 1000);
     if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
   }

   init() {
     fs.mkdirSync(path.dirname(this.file), { recursive: true });
     let data = { version: 1, shares: [] };
     try {
       data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
     } catch (error) {
       if (error.code !== 'ENOENT') throw error;
     }
     if (!data || !Array.isArray(data.shares)) data.shares = [];
     this.shares = new Map(data.shares.map(record => [record.token, record]));
     return this;
   }

   async _writeFile() {
     const payload = { version: 1, shares: Array.from(this.shares.values()) };
     const temporary = `${this.file}.${randomUUID()}.tmp`;
     await fs.promises.writeFile(temporary, JSON.stringify(payload, null, 2), 'utf8');
     await fs.promises.rename(temporary, this.file);
   }

   save() {
     this._saveQueue = this._saveQueue.then(() => this._writeFile()).catch((error) => {
       console.error('Failed to persist shares:', error);
     });
     return this._saveQueue;
   }

   scheduleSave() {
     if (this._saveTimer) clearTimeout(this._saveTimer);
     this._saveTimer = setTimeout(() => {
       this._saveTimer = null;
       this.save();
     }, 250);
     if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
   }

   async create({ kind = 'file', sid, key = null, fid = null, ownerId, ownerName, ttlSeconds, maxDownloads = null }) {
     if (!['file', 'bucket'].includes(kind)) throw shareError(400, 'Invalid share scope', 'INVALID_SHARE_SCOPE');
     if (!sid || typeof sid !== 'string') throw shareError(400, 'Missing bucket id', 'MISSING_SID');
     if (kind === 'file' && (!key || !fid)) throw shareError(400, 'Missing file id', 'MISSING_FID');
     if (!ownerId) throw shareError(401, 'Authentication required', 'AUTH_REQUIRED');

     const defaultTtl = Number(this.config.shareDefaultTtl ?? 604800);
     const maxTtl = Number(this.config.shareMaxTtl ?? 31536000);
     const ttl = normalizeTtlSeconds(ttlSeconds, defaultTtl, maxTtl);
     const now = Date.now();
     let limit = null;
     if (maxDownloads !== undefined && maxDownloads !== null && maxDownloads !== '') {
       limit = Number(maxDownloads);
       if (!Number.isInteger(limit) || limit < 1 || limit > 1_000_000) {
         throw shareError(400, 'maxDownloads must be a positive integer', 'INVALID_MAX_DOWNLOADS');
       }
     }

     let token;
     do {
       token = randomBytes(24).toString('base64url');
     } while (this.shares.has(token));

     const record = {
       token,
       kind,
       sid,
       key: kind === 'file' ? key : null,
       fid: kind === 'file' ? fid : null,
       ownerId,
       ownerName: ownerName || '',
       createdAt: now,
       expiresAt: now + ttl * 1000,
       ttlSeconds: ttl,
       maxDownloads: limit,
       downloads: 0,
       revoked: false,
     };
     this.shares.set(token, record);
     await this.save();
     return this.publicRecord(record);
   }

   publicRecord(record) {
     if (!record) return null;
     return { ...record };
   }

   get(token) {
     if (typeof token !== 'string' || token.length < 20) return null;
     return this.shares.get(token) || null;
   }

   getValid(token) {
     const record = this.get(token);
     if (!record || record.revoked) return null;
     const now = Date.now();
     if (record.expiresAt && record.expiresAt <= now) return null;
     if (record.maxDownloads && record.downloads >= record.maxDownloads) return null;
     return record;
   }

   noteDownload(token) {
     const record = this.get(token);
     if (!record || record.revoked) return;
     record.downloads += 1;
     this.scheduleSave();
   }

   async revoke(token, actor) {
     const record = this.get(token);
     if (!record) throw shareError(404, 'Share link not found', 'SHARE_NOT_FOUND');
     if (actor?.role !== 'admin' && record.ownerId !== actor?.id) {
       throw shareError(403, 'You do not own this share link', 'FORBIDDEN');
     }
     record.revoked = true;
     record.revokedAt = Date.now();
     await this.save();
     return this.publicRecord(record);
   }

   listForOwner(user) {
     return Array.from(this.shares.values())
       .filter(record => user?.role === 'admin' || record.ownerId === user?.id)
       .map(record => this.publicRecord(record))
       .sort((a, b) => b.createdAt - a.createdAt);
   }

   listForFile(fid, sid) {
     return Array.from(this.shares.values())
       .filter(record => record.fid === fid || (record.kind === 'bucket' && record.sid === sid))
       .map(record => this.publicRecord(record))
       .sort((a, b) => b.createdAt - a.createdAt);
   }

   async removeForFid(fid) {
     let changed = false;
     for (const [token, record] of this.shares) {
       if (record.fid === fid) {
         this.shares.delete(token);
         changed = true;
       }
     }
     if (changed) await this.save();
   }

   cleanup() {
     const now = Date.now();
     for (const [token, record] of this.shares) {
       if (record.revoked || (record.expiresAt && record.expiresAt <= now - 24 * 3600 * 1000)) {
         this.shares.delete(token);
       }
     }
   }
 }

 module.exports = { ShareStore };
