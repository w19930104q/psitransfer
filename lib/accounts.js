 'use strict';

 const fs = require('node:fs');
 const path = require('node:path');
 const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
 const { hashPassword, verifyPassword } = require('./passwordHash');

 const USERNAME_RE = /^[A-Za-z0-9_.@+\-]{3,64}$/;
const PASSWORD_MIN_LENGTH = 1;
 const PASSWORD_MAX_LENGTH = 128;

 function normalizeUsername(username) {
   return String(username == null ? '' : username).trim().toLowerCase();
 }

 function parseCookies(header) {
   const cookies = {};
   for (const part of String(header || '').split(';')) {
     const separator = part.indexOf('=');
     if (separator === -1) continue;
     const key = part.slice(0, separator).trim();
     const value = part.slice(separator + 1).trim();
     if (!key) continue;
     try {
       cookies[key] = decodeURIComponent(value);
     } catch {
       cookies[key] = value;
     }
   }
   return cookies;
 }

 function publicUser(user) {
   if (!user) return null;
   return {
     id: user.id,
     username: user.username,
     displayName: user.displayName || user.username,
     role: user.role === 'admin' ? 'admin' : 'user',
     createdAt: user.createdAt || null,
     updatedAt: user.updatedAt || null,
     disabled: Boolean(user.disabled),
   };
 }

 function httpError(status, message, code) {
   const error = new Error(message);
   error.status = status;
   error.code = code;
   return error;
 }

 class AccountStore {
   constructor({ file, config = {} }) {
     this.file = file;
     this.config = config;
     this.users = [];
     this.byId = new Map();
     this.byUsername = new Map();
     this.sessions = new Map();
     this.loginFailures = new Map();
     this.ipFailures = new Map();
     this.ready = Promise.resolve();
     this._saveQueue = Promise.resolve();
     this._saveTimer = null;
     this.cleanupTimer = setInterval(() => this.cleanup(), 60 * 1000);
     if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
   }

   init() {
     fs.mkdirSync(path.dirname(this.file), { recursive: true });

     let data = { version: 1, users: [] };
     try {
       data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
     } catch (error) {
       if (error.code !== 'ENOENT') throw error;
     }

     if (!data || !Array.isArray(data.users)) data.users = [];
     this.users = data.users.map(user => ({
       ...user,
       usernameLower: normalizeUsername(user.username),
       role: user.role === 'admin' ? 'admin' : 'user',
       disabled: Boolean(user.disabled),
     }));
     this._reindex();

     if (this.users.length === 0 && this.config.adminPass) {
       this.ready = this.createUser({
         username: this.config.adminUsername || 'admin',
         password: String(this.config.adminPass),
         role: 'admin',
         bootstrap: true,
       }).catch(error => console.error('Failed to seed administrator account:', error));
     }

     return this;
   }

   _reindex() {
     this.byId.clear();
     this.byUsername.clear();
     for (const user of this.users) {
       this.byId.set(user.id, user);
       this.byUsername.set(user.usernameLower || normalizeUsername(user.username), user);
     }
   }

   async _writeFile() {
     const payload = { version: 1, users: this.users };
     const temporary = `${this.file}.${randomUUID()}.tmp`;
     await fs.promises.writeFile(temporary, JSON.stringify(payload, null, 2), 'utf8');
     await fs.promises.rename(temporary, this.file);
   }

   save() {
     this._saveQueue = this._saveQueue.then(() => this._writeFile()).catch((error) => {
       console.error('Failed to persist accounts:', error);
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

  validateCredentialsInput({ username, password }, minPasswordLength = PASSWORD_MIN_LENGTH) {
     const normalized = normalizeUsername(username);
     if (!USERNAME_RE.test(normalized)) {
       throw httpError(400, 'Username must be 3-64 characters and may contain letters, numbers, . _ @ + -', 'INVALID_USERNAME');
     }
    if (typeof password !== 'string' || password.length < minPasswordLength || password.length > PASSWORD_MAX_LENGTH) {
      throw httpError(400, `Password must be ${minPasswordLength}-${PASSWORD_MAX_LENGTH} characters`, 'INVALID_PASSWORD');
     }
     return normalized;
   }

  async createUser({ username, password, displayName = '', role = 'user', bootstrap = false }) {
    const minPasswordLength = bootstrap ? 1 : Number(this.config.passwordMinLength ?? 6);
    const usernameLower = this.validateCredentialsInput({ username, password }, minPasswordLength);
     if (this.byUsername.has(usernameLower)) {
       throw httpError(409, 'Username already exists', 'USER_EXISTS');
     }

     const passwordHash = await hashPassword(password);
     const now = Date.now();
     const user = {
       id: randomUUID(),
       username: usernameLower,
       usernameLower,
       displayName: String(displayName || usernameLower).slice(0, 100),
       role: role === 'admin' ? 'admin' : 'user',
       passwordHash,
       createdAt: now,
       updatedAt: now,
       disabled: false,
     };

     this.users.push(user);
     this.byId.set(user.id, user);
     this.byUsername.set(usernameLower, user);
     await this.save();
     return publicUser(user);
   }

   getUserById(id) {
     return this.byId.get(id) || null;
   }

   listUsers() {
     return this.users.map(publicUser);
   }

   async updateUser(id, patch = {}) {
     const user = this.byId.get(id);
     if (!user) throw httpError(404, 'User not found', 'USER_NOT_FOUND');

     if (patch.displayName !== undefined) {
       user.displayName = String(patch.displayName || user.username).slice(0, 100);
     }
     if (patch.role !== undefined) {
       if (!['admin', 'user'].includes(patch.role)) throw httpError(400, 'Invalid role', 'INVALID_ROLE');
       user.role = patch.role;
     }
     if (patch.disabled !== undefined) {
       user.disabled = Boolean(patch.disabled);
       if (user.disabled) this.revokeUserSessions(user.id);
     }
     if (patch.password !== undefined && patch.password !== null && patch.password !== '') {
      const minPasswordLength = Number(this.config.passwordMinLength ?? 6);
      if (typeof patch.password !== 'string' || patch.password.length < minPasswordLength || patch.password.length > PASSWORD_MAX_LENGTH) {
        throw httpError(400, `Password must be ${minPasswordLength}-${PASSWORD_MAX_LENGTH} characters`, 'INVALID_PASSWORD');
       }
       user.passwordHash = await hashPassword(patch.password);
       this.revokeUserSessions(user.id);
     }
     user.updatedAt = Date.now();
     await this.save();
     return publicUser(user);
   }

   async deleteUser(id) {
     const user = this.byId.get(id);
     if (!user) throw httpError(404, 'User not found', 'USER_NOT_FOUND');
     this.revokeUserSessions(id);
     this.users = this.users.filter(item => item.id !== id);
     this._reindex();
     await this.save();
     return true;
   }

   _failurePolicy() {
     return {
       maxFailures: Math.max(1, Number(this.config.loginMaxFailures ?? 5)),
       ipMaxFailures: Math.max(1, Number(this.config.loginIpMaxFailures ?? 20)),
       windowMs: Math.max(1, Number(this.config.loginFailureWindow ?? 900)) * 1000,
       lockMs: Math.max(1, Number(this.config.loginLockout ?? 900)) * 1000,
     };
   }

   _pruneFailureMap(map, key, now, windowMs) {
     const record = map.get(key);
     if (!record) return;
     if (record.lockedUntil && record.lockedUntil <= now) {
       map.delete(key);
     } else if (!record.lockedUntil && now - record.lastAt > windowMs) {
       map.delete(key);
     }
   }

   _failureLockError(record) {
     const retryAfter = Math.max(1, Math.ceil((record.lockedUntil - Date.now()) / 1000));
     return httpError(429, 'Too many failed login attempts. Please try again later.', 'LOGIN_LOCKED', );
   }

   _recordFailure(map, key, maxFailures, policy, now) {
     let record = map.get(key);
     if (!record || (record.lockedUntil && record.lockedUntil <= now) || now - record.lastAt > policy.windowMs) {
       record = { count: 0, firstAt: now, lastAt: now, lockedUntil: 0 };
     }
     record.count += 1;
     record.lastAt = now;
     if (record.count >= maxFailures) record.lockedUntil = now + policy.lockMs;
     map.set(key, record);
     return record;
   }

   async authenticate(username, password, ip = 'unknown') {
     const usernameLower = normalizeUsername(username);
     if (!usernameLower || typeof password !== 'string') {
       throw httpError(400, 'Username and password are required', 'INVALID_LOGIN');
     }

     const policy = this._failurePolicy();
     const now = Date.now();
     this._pruneFailureMap(this.loginFailures, usernameLower, now, policy.windowMs);
     this._pruneFailureMap(this.ipFailures, ip, now, policy.windowMs);

     const usernameFailure = this.loginFailures.get(usernameLower);
     if (usernameFailure?.lockedUntil > now) {
       const error = this._failureLockError(usernameFailure);
       error.retryAfter = Math.ceil((usernameFailure.lockedUntil - now) / 1000);
       throw error;
     }
     const ipFailure = this.ipFailures.get(ip);
     if (ipFailure?.lockedUntil > now) {
       const error = this._failureLockError(ipFailure);
       error.retryAfter = Math.ceil((ipFailure.lockedUntil - now) / 1000);
       throw error;
     }

     const user = this.byUsername.get(usernameLower);
     let valid = false;
     if (user && !user.disabled) {
       try {
         valid = await verifyPassword(user.passwordHash, password);
      } catch (error) {
         valid = false;
       }
     } else {
       // Spend comparable verification work for unknown/disabled accounts.
       await verifyPassword('$argon2id$v=19$m=8192,t=3,p=1$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa$0000000000000000000000000000000000000000000000000000000000000000', password).catch(() => false);
     }

     if (!valid) {
       this._recordFailure(this.loginFailures, usernameLower, policy.maxFailures, policy, now);
       this._recordFailure(this.ipFailures, ip, policy.ipMaxFailures, policy, now);
       throw httpError(401, 'Invalid username or password', 'INVALID_CREDENTIALS');
     }

     if (user.disabled) {
       throw httpError(403, 'Account is disabled', 'ACCOUNT_DISABLED');
     }

     this.loginFailures.delete(usernameLower);
     this.ipFailures.delete(ip);
     return this.issueSession(user);
   }

   issueSession(user) {
     const token = randomBytes(32).toString('hex');
     const ttlMs = Math.max(60, Number(this.config.sessionTtl ?? 43200)) * 1000;
     const now = Date.now();
     const session = {
       token,
       userId: user.id,
       createdAt: now,
       lastSeen: now,
       expiresAt: now + ttlMs,
     };
     this.sessions.set(token, session);
     return { token, expiresAt: session.expiresAt, user: publicUser(user) };
   }

   getSession(token) {
     if (typeof token !== 'string' || token.length < 32) return null;
     const session = this.sessions.get(token);
     if (!session) return null;
     const now = Date.now();
     if (session.expiresAt <= now) {
       this.sessions.delete(token);
       return null;
     }
     const user = this.byId.get(session.userId);
     if (!user || user.disabled) {
       this.sessions.delete(token);
       return null;
     }
     session.lastSeen = now;
     const ttlMs = Math.max(60, Number(this.config.sessionTtl ?? 43200)) * 1000;
     if (session.expiresAt - now < ttlMs / 2) session.expiresAt = now + ttlMs;
     return { session, user: publicUser(user) };
   }

   revokeSession(token) {
     return this.sessions.delete(token);
   }

   revokeUserSessions(userId) {
     for (const [token, session] of this.sessions) {
       if (session.userId === userId) this.sessions.delete(token);
     }
   }

   cleanup() {
     const now = Date.now();
     for (const [token, session] of this.sessions) {
       if (session.expiresAt <= now) this.sessions.delete(token);
     }
     for (const map of [this.loginFailures, this.ipFailures]) {
       for (const [key, record] of map) {
         if ((record.lockedUntil && record.lockedUntil <= now) || now - record.lastAt > 15 * 60 * 1000) {
           map.delete(key);
         }
       }
     }
   }
 }

 function extractToken(req, config = {}) {
   const authorization = String(req.get('authorization') || '');
   if (authorization.startsWith('Bearer ')) return authorization.slice(7).trim();
  const headerToken = req.get('x-session-token')
    || req.get('x-auth-token')
    || req.get('x-access-token')
    || req.get('x-user-token');
   if (headerToken) return headerToken.trim();
   if (req.query && typeof req.query.session === 'string' && req.query.session) return req.query.session;
   const cookieName = config.sessionCookieName || 'psit_session';
  const cookies = parseCookies(req.headers.cookie);
  return cookies[cookieName] || cookies.psit_session || cookies.token || cookies.session || null;
 }

 function authenticateRequest(store, req, config) {
   const token = extractToken(req, config);
   if (!token) return null;
   return store.getSession(token);
 }

 function authMiddleware(store, config) {
   return (req, res, next) => {
     try {
       const result = authenticateRequest(store, req, config);
       if (result) {
         req.user = result.user;
         req.session = result.session;
         req.sessionToken = result.session.token;
       }
       next();
     } catch (error) {
       next(error);
     }
   };
 }

 function requireAuth(store, config) {
   return (req, res, next) => {
     const result = authenticateRequest(store, req, config);
     if (!result) {
       res.set('WWW-Authenticate', 'Bearer');
       return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
     }
     req.user = result.user;
     req.session = result.session;
     req.sessionToken = result.session.token;
     next();
   };
 }

 function requireAdmin(req, res, next) {
   if (req.user?.role !== 'admin') {
     return res.status(403).json({ error: 'Administrator role required', code: 'ADMIN_REQUIRED' });
   }
   next();
 }

 module.exports = {
   AccountStore,
   publicUser,
   normalizeUsername,
   parseCookies,
   extractToken,
   authenticateRequest,
   authMiddleware,
   requireAuth,
   requireAdmin,
   httpError,
 };
