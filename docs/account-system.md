# Accounts, ownership and controlled sharing

PsiTransfer now supports an account-based file model in addition to the
original Tus upload and bucket download flows. The account console is available
at `/console`; `/admin` opens the same console with the administrator views.

## Access model

* Uploading requires a valid account session.
* Every completed upload stores `ownerId` and `ownerName` in its metadata.
* A bucket (`sid`) is owned by the account that created it. Other users cannot
  add files to that bucket or lock it.
* A file or bucket is downloadable by its owner and by administrators.
* Other people can access a file only through an unguessable controlled share
  link. Share links can expire, be limited to a number of downloads, and be
  revoked.
* Administrators can list, download, and delete every file and can create,
  disable, reset passwords for, and delete accounts.

Account records are stored in `accounts.json` inside `PSITRANSFER_UPLOAD_DIR`
(default `./data`). Passwords are hashed with Argon2id. Sessions are random
256-bit tokens kept in memory and can be supplied through the
`psit_session` cookie, `Authorization: Bearer <token>`, or
`X-Session-Token`.

## First administrator

If `PSITRANSFER_ADMIN_PASS` is set and no account file exists, PsiTransfer
seeds an administrator named `admin` with that password.

```bash
PSITRANSFER_ADMIN_PASS='change-me' npm start
```

If no administrator password is configured, the first account registered
through `/api/auth/register` becomes the bootstrap administrator. After that,
self-registration is controlled by `allowRegistration`
(`PSITRANSFER_ALLOW_REGISTRATION=false` disables it). Administrators can always
create users from the console or `POST /api/admin/users`.

For HTTPS deployments behind a reverse proxy, set
`PSITRANSFER_COOKIE_SECURE=true` and configure `trustProxy` as described in
[configuration.md](./configuration.md).

## Login failure limit

The default policy allows five failed login attempts for a username within a
15-minute rolling window, then locks that username for 15 minutes. A separate
IP counter uses a higher threshold (20 failures) to avoid locking shared NAT
users.

Relevant configuration keys:

| Key | Environment variable | Default |
| --- | --- | --- |
| `loginMaxFailures` | `PSITRANSFER_LOGIN_MAX_FAILURES` | `5` |
| `loginIpMaxFailures` | `PSITRANSFER_LOGIN_IP_MAX_FAILURES` | `20` |
| `loginFailureWindow` | `PSITRANSFER_LOGIN_FAILURE_WINDOW` | `900` seconds |
| `loginLockout` | `PSITRANSFER_LOGIN_LOCKOUT` | `900` seconds |
| `sessionTtl` | `PSITRANSFER_SESSION_TTL` | `43200` seconds |

A locked login returns HTTP `429` with a `Retry-After` header.

## HTTP API

All JSON APIs are mounted under `/api`.

```bash
# Login (also available at POST /api/login)
curl -sS -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"change-me"}'

# Current user
curl -sS -b cookies.txt http://localhost:3000/api/auth/me

# Create a user as administrator
curl -sS -b cookies.txt -X POST http://localhost:3000/api/admin/users \
  -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"alice-password","role":"user"}'

# List the current user's files
curl -sS -b cookies.txt http://localhost:3000/api/files

# Create a controlled file share (default TTL is 7 days)
curl -sS -b cookies.txt -X POST \
  http://localhost:3000/api/files/alice-bucket%2B%2B<uuid>/shares \
  -H 'Content-Type: application/json' \
  -d '{"ttlSeconds":3600}'

# Anonymous download through the share token
curl -L 'http://localhost:3000/files/alice-bucket++<uuid>?share=<token>'

# Revoke a share
curl -sS -b cookies.txt -X DELETE http://localhost:3000/api/shares/<token>

# Administrator views and deletion
curl -sS -b cookies.txt http://localhost:3000/api/admin/files
curl -sS -b cookies.txt -X DELETE \
  http://localhost:3000/api/admin/files/alice-bucket%2B%2B<uuid>
```

Share records are persisted in `shares.json` in the upload directory. The
public short link is `/s/<token>`; it redirects to the protected file or bucket
URL with the share token attached.

## Performance check

Session validation is an in-memory map lookup plus user/session checks; Argon2
password verification runs only when creating a session. The repository includes
a 1000-user benchmark:

```bash
npm run bench:auth
```

It starts isolated baseline and authenticated servers, seeds 1000 users with a
shared Argon2id hash, runs 1000 concurrent logins, and then runs 1000 concurrent
small Tus uploads. It also runs a mixed wave where every user logs in and
uploads concurrently. The command exits non-zero if the authenticated upload
wall time is more than twice the unauthenticated baseline.

A final local container run on Node 20 reported:

* 1000 concurrent logins: about 1.74 s wall time.
* Authenticated 1000-upload wall time / baseline: `0.935`.
* Mixed login-plus-upload wall time / baseline upload: `1.187`.
* Single session lookup: about 79 ns.

These numbers are hardware- and load-dependent; the threshold assertion in the
script is the reproducible check.

## Legacy mode

The default is account enforcement. Setting
`PSITRANSFER_ACCOUNTS_ENABLED=false` restores the original open upload/download
behavior for trusted isolated deployments. This mode is not appropriate for an
internet-facing file circulation service.
