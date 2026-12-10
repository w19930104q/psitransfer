'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const batch = require('../../lib/adminBatch');

const NOW = 1_700_000_000_000;

function fakeDb() {
  const buckets = {
    files: [
      {
        key: 'old-small',
        size: 10,
        metadata: { name: 'old-small.bin', createdAt: NOW - 10 * 86400_000, retention: '3600' },
      },
      {
        key: 'new-large',
        size: 5000,
        metadata: { name: 'new-large.bin', createdAt: NOW - 60_000, retention: '86400' },
      },
      {
        key: 'explicit-extended',
        size: 100,
        metadata: {
          name: 'extended.bin',
          createdAt: NOW - 5 * 86400_000,
          retention: '3600',
          expiresAt: NOW + 86400_000,
        },
      },
    ],
    other: [
      { key: 'other', size: 20, metadata: { createdAt: NOW, retention: '3600' } },
    ],
  };
  return {
    db: buckets,
    get(sid) { return buckets[sid]; },
  };
}

test('normalizeFilter accepts time and byte aliases and validates ranges', () => {
  const filter = batch.normalizeFilter({
    uploadedAfter: '2026-01-01T00:00:00Z',
    createdTo: 1767225600000,
    sizeMin: '1.5',
    sizeMax: 1024,
    bucket: 'files',
    onlyExpired: true,
  });
  assert.strictEqual(filter.createdAfter, Date.parse('2026-01-01T00:00:00Z'));
  assert.strictEqual(filter.createdBefore, 1767225600000);
  assert.strictEqual(filter.minSize, 1.5);
  assert.strictEqual(filter.maxSize, 1024);
  assert.strictEqual(filter.sid, 'files');
  assert.strictEqual(filter.expiredOnly, true);

  assert.throws(() => batch.normalizeFilter({ minSize: 100, maxSize: 10 }), /minSize/);
  assert.throws(() => batch.normalizeFilter({ createdAfter: 'not-a-date' }), /createdAfter/);
  assert.throws(() => batch.normalizeFilter({ minSize: -1 }), /minSize/);
  assert.throws(() => batch.normalizeFilter({ sid: '../etc' }), /sid/);
});

test('collectFilterTargets filters by upload time and size and sorts deterministically', () => {
  const db = fakeDb();
  const filter = batch.normalizeFilter({
    createdAfter: NOW - 11 * 86400_000,
    createdBefore: NOW - 50_000,
    minSize: 10,
    maxSize: 1000,
  });
  const targets = batch.collectFilterTargets(db, filter, NOW);
  assert.deepStrictEqual(targets.map(target => target.fid), [
    'files++old-small',
    'files++explicit-extended',
  ]);
});

test('sid filter and expiredOnly use explicit extension expiry', () => {
  const db = fakeDb();
  const bySid = batch.resolveSelection(db, { filter: { sid: 'other' } }, NOW);
  assert.deepStrictEqual(bySid.targets.map(target => target.fid), ['other++other']);

  const expired = batch.resolveSelection(db, { filter: { expiredOnly: true } }, NOW);
  // old-small's legacy one-hour retention is expired; explicit extension is not.
  assert.deepStrictEqual(expired.targets.map(target => target.fid), ['files++old-small']);
});

test('resolveSelection accepts explicit fids or sid/key objects and reports missing', () => {
  const db = fakeDb();
  const byFids = batch.resolveSelection(db, {
    fids: ['files++new-large', 'files++missing', 'other++other'],
  }, NOW);
  assert.deepStrictEqual(byFids.targets.map(target => target.fid), [
    'files++new-large',
    'other++other',
  ]);
  assert.deepStrictEqual(byFids.missing, ['files++missing']);

  const byObjects = batch.resolveSelection(db, {
    targets: [{ sid: 'files', key: 'old-small' }],
  }, NOW);
  assert.deepStrictEqual(byObjects.targets.map(target => target.fid), ['files++old-small']);
});

test('explicit target references reject path-like ids', () => {
  const db = fakeDb();
  assert.throws(
    () => batch.resolveSelection(db, { targets: ['../etc++passwd'] }, NOW),
    /Invalid file reference|invalid sid/
  );
  assert.throws(
    () => batch.resolveSelection(db, { targets: ['files++a++b'] }, NOW),
    /Invalid file reference/
  );
});

test('normalizeExtendOptions supports additive seconds and configured retention keys', () => {
  assert.deepStrictEqual(batch.normalizeExtendOptions({ extensionSeconds: 3600 }), {
    extendSeconds: 3600,
  });
  assert.deepStrictEqual(batch.normalizeExtendOptions({ retention: '86400' }), {
    retentionSeconds: 86400,
  });
  assert.throws(() => batch.normalizeExtendOptions({}), /Provide extendSeconds/);
  assert.throws(() => batch.normalizeExtendOptions({ seconds: 0 }), /extendSeconds/);
  assert.throws(() => batch.normalizeExtendOptions({ retention: 'one-time' }), /one-time/);
});

test('getFileExpiresAt prefers explicit expiry and re-based retention', () => {
  assert.strictEqual(
    batch.getFileExpiresAt({ metadata: { createdAt: 1, retention: '3600', expiresAt: 12345 } }, NOW),
    12345
  );
  assert.strictEqual(
    batch.getFileExpiresAt(
      { metadata: { createdAt: 1, retention: '3600', retentionBaseAt: NOW } },
      NOW
    ),
    NOW + 3600_000
  );
  assert.strictEqual(
    batch.getFileExpiresAt({ metadata: { createdAt: NOW, retention: '3600' } }, NOW),
    NOW + 3600_000
  );
});

test('summarizeSelection counts bytes and bounds returned samples', () => {
  const targets = Array.from({ length: 120 }, (_, i) => ({
    fid: `b++k${i}`, sid: 'b', key: `k${i}`, size: i + 1, createdAt: i, expiresAt: i,
    file: { metadata: { name: `f${i}` } },
  }));
  const summary = batch.summarizeSelection(targets);
  assert.strictEqual(summary.count, 120);
  assert.strictEqual(summary.totalSize, 7260);
  assert.strictEqual(summary.files.length, 50);
  assert.strictEqual(summary.createdAtMin, 0);
  assert.strictEqual(summary.createdAtMax, 119);
});
