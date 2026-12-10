 'use strict';

 const fs = require('node:fs');
 const path = require('node:path');
 const { randomUUID } = require('node:crypto');

 const DEFAULT_USER_ID = 'anonymous';
 const USER_ID_RE = /^[\p{L}\p{N} _.\-@+]{1,128}$/u;
 const SECOND = 1000;

 class QuotaError extends Error {
   constructor(status, code, message, details = {}) {
     super(message);
     this.name = 'QuotaError';
     this.status = status;
     this.code = code;
     this.details = details;
   }
 }

 function normalizeUserId(value) {
   if (value == null) return null;
   let id = String(value).trim();
   if (!id) return null;
   if (id.length > 128) id = id.slice(0, 128);
   return USER_ID_RE.test(id) ? id : null;
 }

 function normalizeLimit(value, { integer = true, min = 0 } = {}) {
   if (value === undefined) return undefined;
   if (value === null || value === '') return null;

   let number = typeof value === 'number' ? value : Number(String(value).trim());
   if (!Number.isFinite(number)) {
     throw new QuotaError(400, 'INVALID_QUOTA_LIMIT', 'Quota limit must be a number or null.');
   }
   if (integer && !Number.isInteger(number)) {
     throw new QuotaError(400, 'INVALID_QUOTA_LIMIT', 'Quota limit must be an integer.');
   }
   if (number < min) {
     throw new QuotaError(400, 'INVALID_QUOTA_LIMIT', `Quota limit must be at least ${ min }.`);
   }
   if (number > Number.MAX_SAFE_INTEGER) {
     throw new QuotaError(400, 'INVALID_QUOTA_LIMIT', 'Quota limit is too large.');
   }
   return number;
 }

 function gigabytesToBytes(value) {
   if (value === undefined || value === null || value === '') return undefined;
   const gb = Number(value);
   if (!Number.isFinite(gb) || gb < 0) {
     throw new QuotaError(400, 'INVALID_QUOTA_LIMIT', 'Storage limit in GB must be a non-negative number.');
   }
   return Math.round(gb * 1024 ** 3);
 }

 function daysToSeconds(value) {
   if (value === undefined || value === null || value === '') return undefined;
   const days = Number(value);
   if (!Number.isFinite(days) || days <= 0) {
     throw new QuotaError(400, 'INVALID_QUOTA_LIMIT', 'Retention limit in days must be a positive number.');
   }
   return Math.round(days * 24 * 60 * 60);
 }

 function formatBytes(bytes) {
   const value = Number(bytes);
   if (!Number.isFinite(value) || value < 0) return '0 B';
   if (value < 1024) return `${ value } B`;
   const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
   let size = value / 1024;
   let unit = 0;
   while (size >= 1024 && unit < units.length - 1) {
     size /= 1024;
     unit += 1;
   }
   return `${ size.toFixed(size >= 100 ? 0 : 2) } ${ units[unit] }`;
 }

 function formatDuration(seconds) {
   const value = Number(seconds);
   if (!Number.isInteger(value) || value < 0) return String(seconds);
   if (value === 0) return '0 seconds';
   const days = Math.floor(value / 86400);
   const hours = Math.floor((value % 86400) / 3600);
   const minutes = Math.floor((value % 3600) / 60);
   const parts = [];
   if (days) parts.push(`${ days } day${ days === 1 ? '' : 's' }`);
   if (hours) parts.push(`${ hours } hour${ hours === 1 ? '' : 's' }`);
   if (minutes && days === 0) parts.push(`${ minutes } minute${ minutes === 1 ? '' : 's' }`);
   return parts.join(' ') || `${ value } seconds`;
 }

 /**
  * Persistent per-user quota policies. Usage itself is maintained by DB so
  * upload checks can stay synchronous and O(1) on the hot POST path.
  */
 class QuotaStore {
   constructor({ file, defaults = {} } = {}) {
     if (!file) throw new Error('QuotaStore requires a file path');
     this.file = file;
     this.defaults = {
       storageLimit: normalizeLimit(defaults.storageLimit, { min: 0 }) ?? null,
       retentionLimit: normalizeLimit(defaults.retentionLimit, { min: 1 }) ?? null,
     };
     this.users = new Map();
     this._saveQueue = Promise.resolve();
     this.load();
   }

   load() {
     let data = {};
     try {
       data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
     } catch (error) {
       if (error.code !== 'ENOENT') throw error;
       return this;
     }

     const users = data && typeof data === 'object' && data.users && typeof data.users === 'object'
       ? data.users
       : data && typeof data === 'object' ? data : {};

     for (const [rawId, record] of Object.entries(users)) {
       const userId = normalizeUserId(rawId);
       if (!userId || !record || typeof record !== 'object') continue;
       this.users.set(userId, {
         userId,
         storageLimit: record.storageLimit === undefined ? undefined : normalizeLimit(record.storageLimit, { min: 0 }),
         retentionLimit: record.retentionLimit === undefined ? undefined : normalizeLimit(record.retentionLimit, { min: 1 }),
         createdAt: Number(record.createdAt) || Date.now(),
         updatedAt: Number(record.updatedAt) || Date.now(),
       });
     }
     return this;
   }

   async save() {
     const payload = {
       version: 1,
       updatedAt: Date.now(),
       users: Object.fromEntries(this.users),
     };
     this._saveQueue = this._saveQueue.then(async () => {
       fs.mkdirSync(path.dirname(this.file), { recursive: true });
       const temporary = `${ this.file }.${ randomUUID() }.tmp`;
       try {
         await fs.promises.writeFile(temporary, JSON.stringify(payload, null, 2), 'utf8');
         await fs.promises.rename(temporary, this.file);
       } catch (error) {
         await fs.promises.unlink(temporary).catch(() => {});
         throw error;
       }
     });
     return this._saveQueue;
   }

   knownUserIds() {
     return [...this.users.keys()];
   }

   policy(userId) {
     const id = normalizeUserId(userId) || DEFAULT_USER_ID;
     const record = this.users.get(id);
     return {
       userId: id,
       storageLimit: record && record.storageLimit !== undefined
         ? record.storageLimit
         : this.defaults.storageLimit,
       retentionLimit: record && record.retentionLimit !== undefined
         ? record.retentionLimit
         : this.defaults.retentionLimit,
       source: record ? 'user' : 'default',
       createdAt: record?.createdAt || null,
       updatedAt: record?.updatedAt || null,
     };
   }

   async setUserQuota(userId, patch = {}) {
     const id = normalizeUserId(userId);
     if (!id) {
       throw new QuotaError(400, 'INVALID_USER_ID', 'User ID must be 1-128 characters and may contain letters, numbers, spaces, . _ - @ +.');
     }

     const now = Date.now();
     const current = this.users.get(id) || { userId: id, createdAt: now };
     const next = { ...current, userId: id, updatedAt: now };

     if (Object.prototype.hasOwnProperty.call(patch, 'storageLimit')) {
       next.storageLimit = normalizeLimit(patch.storageLimit, { min: 0 });
     } else if (Object.prototype.hasOwnProperty.call(patch, 'storageLimitBytes')) {
       next.storageLimit = normalizeLimit(patch.storageLimitBytes, { min: 0 });
     } else if (Object.prototype.hasOwnProperty.call(patch, 'storageLimitGb')) {
       next.storageLimit = gigabytesToBytes(patch.storageLimitGb);
     }

     if (Object.prototype.hasOwnProperty.call(patch, 'retentionLimit')) {
       next.retentionLimit = normalizeLimit(patch.retentionLimit, { min: 1 });
     } else if (Object.prototype.hasOwnProperty.call(patch, 'retentionLimitSeconds')) {
       next.retentionLimit = normalizeLimit(patch.retentionLimitSeconds, { min: 1 });
     } else if (Object.prototype.hasOwnProperty.call(patch, 'retentionLimitDays')) {
       next.retentionLimit = daysToSeconds(patch.retentionLimitDays);
     }

     this.users.set(id, next);
     await this.save();
     return this.policy(id);
   }

   /**
    * Synchronous quota decision for upload creation. It uses declared and
    * already-reserved bytes from the in-memory DB index; it never stats the
    * incoming stream or scans the filesystem.
    */
   assertUpload({ userId, length, retention, usageBytes = 0 } = {}) {
     const policy = this.policy(userId);
     const requestedBytes = Number(length);
     const usedBytes = Math.max(0, Number(usageBytes) || 0);

     if (!Number.isInteger(requestedBytes) || requestedBytes < 0) {
       throw new QuotaError(400, 'INVALID_UPLOAD_LENGTH', 'Upload-Length must be a non-negative integer.');
     }

     if (policy.storageLimit !== null && policy.storageLimit !== undefined) {
       const limitBytes = policy.storageLimit;
       if (usedBytes + requestedBytes > limitBytes) {
         throw new QuotaError(413, 'USER_STORAGE_QUOTA_EXCEEDED',
           `User "${ policy.userId }" storage quota exceeded`, {
             userId: policy.userId,
             kind: 'storage',
             usedBytes,
             requestedBytes,
             limitBytes,
             totalAfter: usedBytes + requestedBytes,
             availableBytes: Math.max(0, limitBytes - usedBytes),
           });
       }
     }

     if (policy.retentionLimit !== null && policy.retentionLimit !== undefined
       && retention !== 'one-time') {
       const retentionSeconds = Number(retention);
       const limitSeconds = policy.retentionLimit;
       if (!Number.isInteger(retentionSeconds) || retentionSeconds <= 0 || retentionSeconds > limitSeconds) {
         throw new QuotaError(400, 'USER_RETENTION_LIMIT_EXCEEDED',
           `User "${ policy.userId }" retention limit exceeded`, {
             userId: policy.userId,
             kind: 'retention',
             retentionSeconds: Number.isInteger(retentionSeconds) ? retentionSeconds : null,
             limitSeconds,
             retentionLabel: formatDuration(retentionSeconds),
             limitLabel: formatDuration(limitSeconds),
           });
       }
     }

     return policy;
   }
 }

 module.exports = {
   DEFAULT_USER_ID,
   QuotaError,
   QuotaStore,
   normalizeUserId,
   normalizeLimit,
   gigabytesToBytes,
   daysToSeconds,
   formatBytes,
   formatDuration,
 };
