# Per-user quotas

PsiTransfer now supports a lightweight per-user quota layer without requiring a
full account system. Each upload is associated with a stable user ID. The upload
page generates and stores a user ID in `localStorage`; users can also enter a
different ID. API and integrations can supply the same identity through Tus
metadata or an HTTP header.

## Identity

The server resolves the user ID in this order:

1. Explicit route parameter, for example `/api/users/alice/quota`.
2. `userId`, `user`, `uid`, or `username` query parameter.
3. `x-user-id`, `x-user`, `x-uid`, or `x-username` request header.
4. Lower-cased Tus metadata keys `userId`, `user-id`, `user_id`, `uid`,
   `username`, or `user`.

If no identity is supplied, uploads and quota reads use the `anonymous` user.
IDs may contain Unicode letters and numbers, spaces, `.`, `_`, `-`, `@`, and
`+`, up to 128 characters. A present but malformed ID is rejected with `400`.

## Default limits

The defaults are configured in `config.js` and can be overridden with environment
variables:

| Configuration key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `defaultUserStorageLimit` | `PSITRANSFER_DEFAULT_USER_STORAGE_LIMIT` | `107374182400` (100 GiB) | Maximum reserved bytes per user; `null` disables the default |
| `defaultUserRetentionLimit` | `PSITRANSFER_DEFAULT_USER_RETENTION_LIMIT` | `4838400` (8 weeks) | Maximum numeric retention in seconds; `null` disables the default |
| `userQuotaEnabled` | `PSITRANSFER_USER_QUOTA_ENABLED` | `true` | Set to `false` to skip enforcement |
| `userQuotaFile` | `PSITRANSFER_USER_QUOTA_FILE` | `.user-quotas.json` | Policy file inside `uploadDir` |

Per-user administrator settings override these defaults. Quota policies are
persisted atomically in `<uploadDir>/.user-quotas.json`.

## User-visible usage

The upload page shows the current user ID, used bytes, storage limit, remaining
capacity, and effective retention cap. It refreshes after a successful upload.

The same data is available as JSON:

```bash
curl 'http://localhost:3000/quota.json?userId=alice'
curl -H 'x-user-id: alice' 'http://localhost:3000/quota.json'
curl 'http://localhost:3000/api/users/alice/quota'
```

Response example:

```json
{
  "userId": "alice",
  "storageLimit": 5368709120,
  "retentionLimit": 2592000,
  "source": "user",
  "usedBytes": 104857600,
  "fileCount": 3,
  "availableBytes": 5263851520,
  "usagePercent": 2,
  "exceeded": false
}
```

`usedBytes` is quota accounting based on declared `Upload-Length` values and
known file sizes. In-progress uploads reserve their declared length, which prevents
concurrent uploads from overcommitting the quota.

## Administrator API

Set `adminPass` (or `PSITRANSFER_ADMIN_PASS`) to enable `/admin`. The Admin page
contains a user quota table with editable storage limits in GB and retention
limits in days.

List all users and usage:

```bash
curl -H 'x-passwd: secret' \
  http://localhost:3000/admin/user-quotas.json
```

Adjust one user. Send `null` for either field to make that dimension unlimited:

```bash
curl -X POST \
  -H 'x-passwd: secret' \
  -H 'Content-Type: application/json' \
  http://localhost:3000/admin/users/alice/quota \
  -d '{"storageLimit": 5368709120, "retentionLimit": 2592000}'
```

The API also accepts human-friendly units:

```json
{ "storageLimitGb": 20, "retentionLimitDays": 7 }
```

Alternative aliases are supported:

- `GET /admin/quotas.json` returns `{ defaults, users }`.
- `GET /admin/quotas` returns the same payload without the `.json` suffix.
- `GET /admin/users/quotas` returns the user map.
- `GET /admin/users/:userId/quota` returns one user view.
- `POST /admin/user-quotas/:userId`
- `POST /admin/quota/users/:userId`

The three update paths also accept `PUT` and `PATCH`.

Administrator requests require the same `x-passwd` header as `/admin/data.json`;
missing and incorrect passwords return `401` and `403` respectively.

## Upload enforcement

Quota checks run when a Tus upload is created (`POST /files/`) and use the
`Upload-Length` header. The server compares the user's current reserved usage plus
the new upload length against the storage limit. Retention metadata is checked
against the user's maximum retention seconds.

Storage violations return `413` with a JSON body containing a stable code and
clear message:

```json
{
  "code": "USER_STORAGE_QUOTA_EXCEEDED",
  "message": "User \"alice\" storage quota exceeded: 100 MiB used plus 2 GiB requested exceeds the 1 GiB storage limit.",
  "details": {
    "userId": "alice",
    "usedBytes": 104857600,
    "requestedBytes": 2147483648,
    "limitBytes": 1073741824
  }
}
```

Retention violations return `400` with `USER_RETENTION_LIMIT_EXCEEDED` and the
requested/allowed durations. The Tus browser client displays the server `message`
in the file error row.

For `one-time` retention, the selected download semantics remain unchanged. When
a finite user retention cap exists, the upload records `retentionCapSeconds`;
the existing expiration GC honors that cap as an upper bound for the file's
lifetime.

## Streaming and performance

The quota check does not read or hash the request body and does not call `stat`
or walk the upload directory. It uses an in-memory per-user byte/count index
updated synchronously when records are added or removed. The large-file PATCH
streaming path remains the existing piped stream implementation; quota work is
limited to O(1) map lookups and arithmetic at upload creation. This keeps quota
overhead independent of file size and avoids adding per-chunk work.

The integration suite includes a 3,000-user index/admin-response check and a
2 MiB streamed upload through the same Tus PATCH path used by very large files.
