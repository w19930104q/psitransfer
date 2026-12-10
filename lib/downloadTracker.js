'use strict';

const { randomUUID } = require('node:crypto');

/**
 * Tracks in-flight HTTP downloads by the file fids they read.
 *
 * Batch deletion uses this registry to cancel responses that are still
 * streaming a selected file. A completed response is removed on finish;
 * an aborted response is removed on close.
 */
class DownloadTracker {
  constructor() {
    this.entries = new Map();
    this.entriesByFid = new Map();
  }

  register(fids, res, metadata = {}) {
    const id = randomUUID();
    const uniqueFids = [...new Set((fids || []).filter(Boolean))];
    const entry = {
      id,
      fids: uniqueFids,
      res,
      metadata,
      startedAt: Date.now(),
      closed: false,
    };

    this.entries.set(id, entry);
    for (const fid of uniqueFids) {
      let set = this.entriesByFid.get(fid);
      if (!set) {
        set = new Set();
        this.entriesByFid.set(fid, set);
      }
      set.add(entry);
    }

    const unregister = () => this._unregister(entry);
    res.once('finish', unregister);
    res.once('close', unregister);
    return entry;
  }

  _unregister(entry) {
    if (entry.closed) return;
    entry.closed = true;
    this.entries.delete(entry.id);
    for (const fid of entry.fids) {
      const set = this.entriesByFid.get(fid);
      if (!set) continue;
      set.delete(entry);
      if (set.size === 0) this.entriesByFid.delete(fid);
    }
  }

  entriesForFids(fids) {
    const byId = new Map();
    for (const fid of fids || []) {
      const set = this.entriesByFid.get(fid);
      if (!set) continue;
      for (const entry of set) byId.set(entry.id, entry);
    }
    return [...byId.values()];
  }

  activeCountForFids(fids) {
    return this.entriesForFids(fids).length;
  }

  /**
   * Cancel every active download touching one of fids and wait briefly for
   * the response close events. The timeout bounds deletion latency if a
   * client ignores the socket destruction.
   */
  async cancel(fids, options = {}) {
    const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : 1000;
    const reason = options.reason || 'Administrator batch deletion canceled this download';
    const entries = this.entriesForFids(fids);

    await Promise.all(entries.map(entry => new Promise(resolve => {
      if (entry.closed || !entry.res) return resolve();

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      entry.res.once('close', finish);
      const timer = setTimeout(finish, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      try {
        const res = entry.res;
        if (!res.headersSent && typeof res.status === 'function') {
            for (const header of ['Content-Disposition', 'Content-Type', 'Content-Length', 'Cache-Control']) {
              try { res.removeHeader(header); } catch (_) { /* header was not set */ }
            }
          res.status(409);
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({
            error: reason,
            code: 'ADMIN_BATCH_DELETE_CANCELED',
          }));
        } else {
            const socket = res.socket || (res.req && res.req.socket);
            if (socket && typeof socket.destroy === 'function') socket.destroy();
            else if (typeof res.destroy === 'function') res.destroy();
        }
      } catch (e) {
          try {
            const socket = entry.res.socket || (entry.res.req && entry.res.req.socket);
            if (socket) socket.destroy();
            else entry.res.destroy();
          } catch (_) { /* the socket is already gone */ }
      }
    })));

    return entries.length;
  }
}

module.exports = DownloadTracker;
