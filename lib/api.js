 'use strict';

 const express = require('express');
 const utils = require('./utils');
 const { requireAuth, requireAdmin, httpError } = require('./accounts');
 const { verifyPassword } = require('./passwordHash');

 function asyncRoute(handler) {
   return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
 }

 function cookiePath(config) {
   return config.baseUrl === '/' ? '/' : String(config.baseUrl).replace(/\/$/, '');
 }

 function setSessionCookie(req, res, token, expiresAt, config) {
   res.cookie(config.sessionCookieName || 'psit_session', token, {
     httpOnly: true,
     sameSite: 'lax',
     secure: Boolean(config.cookieSecure) || Boolean(req.secure),
     path: cookiePath(config),
     expires: new Date(expiresAt),
   });
 }

 function clearSessionCookie(req, res, config) {
   res.clearCookie(config.sessionCookieName || 'psit_session', { path: cookiePath(config) });
 }

 function flattenFiles(db, config = {}) {
   const base = config.baseUrl || '/';
   const files = [];
   for (const [sid, bucket] of Object.entries(db.db)) {
     for (const file of bucket || []) {
       const metadata = file.metadata || {};
       files.push({
         fid: `${sid}++${file.key}`,
         sid,
         key: file.key,
         name: metadata.name || file.key,
         size: file.size || 0,
         createdAt: Number(metadata.createdAt) || null,
         lastDownload: metadata.lastDownload || null,
         retention: metadata.retention || null,
         ownerId: metadata.ownerId || null,
         ownerName: metadata.ownerName || null,
         bucketLocked: Boolean(metadata.buckedLocked),
         hasDownloadPassword: Boolean(metadata.password),
         url: `${base}files/${sid}++${file.key}`,
       });
     }
   }
   return files.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
 }

 function findOwnedFile(db, fid, user, { allowAdmin = true } = {}) {
   if (typeof fid !== 'string' || !utils.isSafeTusUploadId(fid)) {
     throw httpError(400, 'Invalid file id', 'INVALID_FID');
   }
   const [sid, key] = fid.split('++');
   const bucket = db.get(sid);
   const file = bucket?.find(item => item.key === key);
   if (!file) throw httpError(404, 'File not found', 'FILE_NOT_FOUND');
   const ownerId = file.metadata?.ownerId || null;
   const isOwner = ownerId === user.id;
   const isAdmin = allowAdmin && user.role === 'admin';
   if (!isOwner && !isAdmin) throw httpError(403, 'You do not own this file', 'FORBIDDEN');
   return { sid, key, file, isOwner, isAdmin };
 }

 function createApiRouter({ config, accounts, shares, db }) {
   const router = express.Router();
   const auth = requireAuth(accounts, config);
   const adminOnly = [auth, requireAdmin];

   router.post(['/auth/register', '/register'], asyncRoute(async (req, res) => {
     const body = req.body || {};
     const bootstrap = accounts.users.length === 0;
     if (!bootstrap && config.allowRegistration === false) {
       throw httpError(403, 'Self-service registration is disabled', 'REGISTRATION_DISABLED');
     }
     const user = await accounts.createUser({
       username: body.username,
       password: body.password,
       displayName: body.displayName,
       role: bootstrap ? 'admin' : 'user',
     });
     const session = accounts.issueSession(accounts.getUserById(user.id));
     setSessionCookie(req, res, session.token, session.expiresAt, config);
     res.status(201).json({ ...session, baseUrl: config.baseUrl, bootstrap });
   }));

   router.post(['/auth/login', '/login'], asyncRoute(async (req, res) => {
     const body = req.body || {};
     const ip = req.ip || req.socket?.remoteAddress || 'unknown';
     const session = await accounts.authenticate(body.username, body.password, ip);
     setSessionCookie(req, res, session.token, session.expiresAt, config);
     res.json({ ...session, baseUrl: config.baseUrl });
   }));

   router.get('/auth/me', auth, (req, res) => {
     res.json({ user: req.user, expiresAt: req.session?.expiresAt || null });
   });

   router.post('/auth/logout', auth, (req, res) => {
     if (req.sessionToken) accounts.revokeSession(req.sessionToken);
     clearSessionCookie(req, res, config);
     res.json({ ok: true });
   });

   router.post('/auth/change-password', auth, asyncRoute(async (req, res) => {
     const body = req.body || {};
     const userRecord = accounts.getUserById(req.user.id);
     const currentValid = await verifyPassword(userRecord?.passwordHash, body.currentPassword);
     if (!currentValid) throw httpError(401, 'Current password is incorrect', 'INVALID_CURRENT_PASSWORD');
     await accounts.updateUser(req.user.id, { password: body.newPassword });
     const session = accounts.issueSession(accounts.getUserById(req.user.id));
     setSessionCookie(req, res, session.token, session.expiresAt, config);
     res.json({ ok: true, ...session });
   }));

   router.get('/files', auth, (req, res) => {
     const files = flattenFiles(db, config).filter(file => file.ownerId === req.user.id);
     res.json({ files });
   });

   router.delete('/files/:fid', auth, asyncRoute(async (req, res) => {
     const { sid, key } = findOwnedFile(db, req.params.fid, req.user);
     await db.remove(sid, key);
     await shares.removeForFid(`${sid}++${key}`);
     res.json({ ok: true });
   }));

   router.get('/files/:fid/shares', auth, (req, res) => {
     const { sid } = findOwnedFile(db, req.params.fid, req.user);
     res.json({ shares: shares.listForFile(req.params.fid, sid) });
   });

   router.post('/files/:fid/shares', auth, asyncRoute(async (req, res) => {
     const { sid, key, file } = findOwnedFile(db, req.params.fid, req.user);
     const body = req.body || {};
     const scope = body.scope === 'bucket' ? 'bucket' : 'file';
     const share = await shares.create({
       kind: scope,
       sid,
       key: scope === 'file' ? key : null,
       fid: scope === 'file' ? `${sid}++${key}` : null,
       ownerId: req.user.id,
       ownerName: req.user.username,
       ttlSeconds: body.ttlSeconds ?? body.expiresInSeconds,
       maxDownloads: body.maxDownloads,
     });
     const path = `${config.baseUrl}s/${share.token}`;
     res.status(201).json({
       share,
       path,
       url: `${req.protocol}://${req.get('host')}${path}`,
     });
   }));

   router.delete('/shares/:token', auth, asyncRoute(async (req, res) => {
     const share = await shares.revoke(req.params.token, req.user);
     res.json({ ok: true, share });
   }));

   router.get('/shares/mine', auth, (req, res) => {
     res.json({ shares: shares.listForOwner(req.user) });
   });

   router.get('/shares', auth, (req, res) => {
     res.json({ shares: shares.listForOwner(req.user) });
   });

   router.post('/shares', auth, asyncRoute(async (req, res) => {
     const body = req.body || {};
     const fid = body.fid || body.fileId || body.file_id || body.file;
     if (!fid) throw httpError(400, 'Missing file id', 'MISSING_FID');
     const { sid, key } = findOwnedFile(db, fid, req.user);
     const scope = body.scope === 'bucket' ? 'bucket' : 'file';
     const share = await shares.create({
       kind: scope,
       sid,
       key: scope === 'file' ? key : null,
       fid: scope === 'file' ? `${ sid }++${ key }` : null,
       ownerId: req.user.id,
       ownerName: req.user.username,
       ttlSeconds: body.ttlSeconds ?? body.expiresInSeconds,
       maxDownloads: body.maxDownloads,
     });
     const path = `${ config.baseUrl }s/${ share.token }`;
     res.status(201).json({
       share,
       path,
       url: `${ req.protocol }://${ req.get('host') }${ path }`,
     });
   }));

   router.get('/admin/users', ...adminOnly, (req, res) => {
     res.json({ users: accounts.listUsers() });
   });

   router.post('/admin/users', ...adminOnly, asyncRoute(async (req, res) => {
     const body = req.body || {};
     const user = await accounts.createUser({
       username: body.username,
       password: body.password,
       displayName: body.displayName,
       role: body.role === 'admin' ? 'admin' : 'user',
     });
     res.status(201).json({ user });
   }));

   router.patch('/admin/users/:id', ...adminOnly, asyncRoute(async (req, res) => {
     const body = req.body || {};
     if (req.params.id === req.user.id) {
       if (body.disabled === true) throw httpError(400, 'An administrator cannot disable their own account', 'SELF_DISABLE_FORBIDDEN');
       if (body.role && body.role !== 'admin') throw httpError(400, 'An administrator cannot remove their own admin role', 'SELF_ROLE_FORBIDDEN');
     }
     const user = await accounts.updateUser(req.params.id, {
       displayName: body.displayName,
       role: body.role,
       disabled: body.disabled,
       password: body.password,
     });
     res.json({ user });
   }));

   router.delete('/admin/users/:id', ...adminOnly, asyncRoute(async (req, res) => {
     if (req.params.id === req.user.id) {
       throw httpError(400, 'An administrator cannot delete their own account', 'SELF_DELETE_FORBIDDEN');
     }
     await accounts.deleteUser(req.params.id);
     res.json({ ok: true });
   }));

   router.get('/admin/files', ...adminOnly, (req, res) => {
     res.json({ files: flattenFiles(db, config), users: accounts.listUsers() });
   });

   router.delete('/admin/files/:fid', ...adminOnly, asyncRoute(async (req, res) => {
     if (typeof req.params.fid !== 'string' || !utils.isSafeTusUploadId(req.params.fid)) {
       throw httpError(400, 'Invalid file id', 'INVALID_FID');
     }
     const [sid, key] = req.params.fid.split('++');
     if (!db.get(sid)?.some(item => item.key === key)) {
       throw httpError(404, 'File not found', 'FILE_NOT_FOUND');
     }
     await db.remove(sid, key);
     await shares.removeForFid(req.params.fid);
     res.json({ ok: true });
   }));

   router.get('/admin/shares', ...adminOnly, (req, res) => {
     res.json({ shares: shares.listForOwner(req.user) });
   });

   router.use((error, req, res, next) => {
     if (res.headersSent) return next(error);
     const status = Number(error.status) || 500;
     if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
     if (status >= 500) console.error(error);
     res.status(status).json({ error: error.message || 'Internal server error', code: error.code || 'INTERNAL_ERROR' });
   });

   return router;
 }

 module.exports = { createApiRouter, flattenFiles, findOwnedFile, setSessionCookie, clearSessionCookie };
