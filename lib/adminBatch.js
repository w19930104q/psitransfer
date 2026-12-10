'use strict';

const config = require('../config');
const utils = require('./utils');

const MAX_EXTENSION_SECONDS = 10 * 365 * 24 * 60 * 60;

function firstDefined(...values) {
  return values.find(value => value !== undefined && value !== null && value !== '');
}

function parseTimestamp(value, fieldName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (value instanceof Date) {
    const time = value.getTime();
    if (!Number.isFinite(time)) throw new Error(`${fieldName} must be a valid date`);
    return time;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${fieldName} must be a valid timestamp`);
    return value;
  }
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be an ISO date or epoch milliseconds`);
  }

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`${fieldName} must be an ISO date or epoch milliseconds`);
  }
  return parsed;
}

function parseByteSize(value, fieldName) {
  if (value === undefined || value === null || value === '') return undefined;
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`${fieldName} must be a non-negative number of bytes`);
  }
  return size;
}

function parsePositiveSeconds(value, fieldName) {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_EXTENSION_SECONDS) {
    throw new Error(`${fieldName} must be a positive integer no larger than ${MAX_EXTENSION_SECONDS} seconds`);
  }
  return seconds;
}

/**
 * Normalize the admin filter accepted by the batch endpoints.
 * Time values are epoch milliseconds or ISO date strings; sizes are bytes.
 */
function normalizeFilter(input = {}) {
  if (input == null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('filter must be an object');
  }

  const filter = {};

  filter.createdAfter = parseTimestamp(
    firstDefined(input.createdAfter, input.uploadedAfter, input.createdFrom,
      input.createdAtFrom, input.from, input.uploadedFrom),
    'createdAfter'
  );
  filter.createdBefore = parseTimestamp(
    firstDefined(input.createdBefore, input.uploadedBefore, input.createdTo,
      input.createdAtTo, input.to, input.uploadedTo),
    'createdBefore'
  );
  filter.minSize = parseByteSize(
    firstDefined(input.minSize, input.sizeMin, input.sizeGte, input.size_min, input.size),
    'minSize'
  );
  filter.maxSize = parseByteSize(
    firstDefined(input.maxSize, input.sizeMax, input.sizeLte, input.size_max),
    'maxSize'
  );

  if (filter.minSize !== undefined && filter.maxSize !== undefined && filter.minSize > filter.maxSize) {
    throw new Error('minSize cannot be greater than maxSize');
  }

  const sid = firstDefined(input.sid, input.bucket, input.bucketId);
  if (sid !== undefined) {
    const normalizedSid = String(sid);
    if (!utils.isSafeBucketFid(normalizedSid)) {
      throw new Error('sid contains an invalid bucket id');
    }
    filter.sid = normalizedSid;
  }

  if (input.expiredOnly === true || input.expired === true || input.onlyExpired === true) {
    filter.expiredOnly = true;
  }

  return filter;
}

function fileSize(file) {
  return Number(file && file.size)
    || Number(file && file.metadata && file.metadata.size)
    || Number(file && file.metadata && file.metadata.uploadLength)
    || 0;
}

/**
 * Expiry is deliberately anchored to an explicit extension when present.
 * The legacy formula anchors timed retentions to upload time.
 */
function getFileExpiresAt(file, now = Date.now(), maxAgeSeconds = config.maxAge) {
  const metadata = (file && file.metadata) || {};
  const explicitExpiry = Number(metadata.expiresAt);
  if (Number.isFinite(explicitExpiry) && explicitExpiry > 0) return explicitExpiry;

  const createdAt = Number(metadata.createdAt) || 0;
  let expiresAt = createdAt + maxAgeSeconds * 1000;
  const retention = Number(metadata.retention);
  if (Number.isInteger(retention) && retention > 0) {
    const baseAt = Number(metadata.retentionBaseAt);
    const base = Number.isFinite(baseAt) && baseAt > 0 ? baseAt : createdAt;
    expiresAt = base + retention * 1000;
  }
  return expiresAt;
}

function makeTarget(sid, file, now = Date.now()) {
  return {
    sid,
    key: file.key,
    fid: `${sid}++${file.key}`,
    file,
    size: fileSize(file),
    createdAt: Number(file.metadata && file.metadata.createdAt) || 0,
    expiresAt: getFileExpiresAt(file, now),
  };
}

function matchesFilter(target, filter, now = Date.now()) {
  if (filter.sid && target.sid !== filter.sid) return false;
  if (filter.createdAfter !== undefined && target.createdAt < filter.createdAfter) return false;
  if (filter.createdBefore !== undefined && target.createdAt > filter.createdBefore) return false;
  if (filter.minSize !== undefined && target.size < filter.minSize) return false;
  if (filter.maxSize !== undefined && target.size > filter.maxSize) return false;
  if (filter.expiredOnly && target.expiresAt > now) return false;
  return true;
}

function collectFilterTargets(db, filter, now = Date.now()) {
  const targets = [];
  const buckets = (db && db.db) || {};
  for (const sid of Object.keys(buckets)) {
    if (filter.sid && sid !== filter.sid) continue;
    for (const file of buckets[sid] || []) {
      const target = makeTarget(sid, file, now);
      if (matchesFilter(target, filter, now)) targets.push(target);
    }
  }
  targets.sort((a, b) => a.createdAt - b.createdAt || a.fid.localeCompare(b.fid));
  return targets;
}

function normalizeTargetRef(item) {
  let sid;
  let key;
  let fid;

  if (typeof item === 'string') {
    fid = item;
    const parts = fid.split('++');
    if (parts.length !== 2) throw new Error(`Invalid file reference: ${fid}`);
    [sid, key] = parts;
  } else if (item && typeof item === 'object') {
    sid = item.sid || item.bucket || item.bucketId;
    key = item.key || item.fileKey || item.file;
    if (!sid || !key) throw new Error('Each target must include sid and key');
    fid = `${sid}++${key}`;
  } else {
    throw new Error('Targets must be file references or { sid, key } objects');
  }

  sid = String(sid);
  key = String(key);
  if (!utils.isSafeBasename(sid) || !utils.isSafeBasename(key) || key.includes('++')) {
    throw new Error('Target contains an invalid sid or key');
  }
  return { sid, key, fid };
}

function normalizeExplicitTargets(rawTargets) {
  const list = Array.isArray(rawTargets) ? rawTargets : [rawTargets];
  const targets = [];
  const seen = new Set();
  for (const item of list) {
    const target = normalizeTargetRef(item);
    if (seen.has(target.fid)) continue;
    seen.add(target.fid);
    targets.push(target);
  }
  return targets;
}

/**
 * Resolve either an explicit selection or a filter from an admin request body.
 */
function resolveSelection(db, body = {}, now = Date.now()) {
  if (!body || typeof body !== 'object') body = {};
  const explicitRaw = firstDefined(body.targets, body.items, body.files, body.ids, body.fids, body.selection);

  if (explicitRaw !== undefined) {
    const wanted = normalizeExplicitTargets(explicitRaw);
    const targets = [];
    const missing = [];
    const byFid = new Map();
    for (const sid of Object.keys(db.db || {})) {
      for (const file of db.get(sid) || []) {
        byFid.set(`${sid}++${file.key}`, makeTarget(sid, file, now));
      }
    }
    for (const ref of wanted) {
      const target = byFid.get(ref.fid);
      if (target) targets.push(target);
      else missing.push(ref.fid);
    }
    return { scope: 'targets', filter: null, targets, missing };
  }

  const filterInput = body.filter && typeof body.filter === 'object' ? body.filter : body;
  const filter = normalizeFilter(filterInput);
  return { scope: 'filter', filter, targets: collectFilterTargets(db, filter, now), missing: [] };
}

function normalizeExtendOptions(body = {}) {
  if (!body || typeof body !== 'object') body = {};
  const options = {};

  const extendRaw = firstDefined(
    body.extendSeconds, body.extensionSeconds, body.durationSeconds,
    body.addSeconds, body.extend, body.extension, body.duration, body.seconds
  );
  if (extendRaw !== undefined) {
    options.extendSeconds = parsePositiveSeconds(extendRaw, 'extendSeconds');
  }

  const retentionRaw = firstDefined(body.retention, body.retentionSeconds, body.retentionValue, body.ttlSeconds);
  if (retentionRaw !== undefined) {
    let retentionSeconds = retentionRaw;
    if (typeof retentionRaw === 'string' && Object.prototype.hasOwnProperty.call(config.retentions, retentionRaw)) {
      if (retentionRaw === 'one-time') {
        throw new Error('one-time retention cannot be used as an extension duration');
      }
      retentionSeconds = Number(retentionRaw);
    }
    options.retentionSeconds = parsePositiveSeconds(retentionSeconds, 'retention');
  }

  if (!options.extendSeconds && !options.retentionSeconds) {
    throw new Error('Provide extendSeconds or retention');
  }
  return options;
}

function summarizeTarget(target) {
  return {
    fid: target.fid,
    sid: target.sid,
    key: target.key,
    name: target.file && target.file.metadata && target.file.metadata.name ? target.file.metadata.name : target.key,
    size: target.size,
    createdAt: target.createdAt,
    expiresAt: target.expiresAt,
    retention: target.file && target.file.metadata ? target.file.metadata.retention : undefined,
  };
}

function summarizeSelection(targets, sampleSize = 50) {
  const summary = {
    count: targets.length,
    totalSize: targets.reduce((sum, target) => sum + target.size, 0),
    createdAtMin: targets.length ? Math.min(...targets.map(target => target.createdAt)) : null,
    createdAtMax: targets.length ? Math.max(...targets.map(target => target.createdAt)) : null,
    files: targets.slice(0, sampleSize).map(summarizeTarget),
  };
  return summary;
}

module.exports = {
  MAX_EXTENSION_SECONDS,
  parseTimestamp,
  parseByteSize,
  parsePositiveSeconds,
  normalizeFilter,
  getFileExpiresAt,
  makeTarget,
  collectFilterTargets,
  normalizeTargetRef,
  normalizeExplicitTargets,
  resolveSelection,
  normalizeExtendOptions,
  summarizeTarget,
  summarizeSelection,
};
