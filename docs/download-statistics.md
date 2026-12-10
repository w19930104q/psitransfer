# Download statistics and uploader notifications

PsiTransfer records statistics for every uploaded file after a successful
download response. A normal file download with status `200` or `206` counts
once; a ZIP or tar.gz archive download counts every file contained in the
archive. HEAD requests, aborted transfers and failed responses do not count.

For each file the server keeps:

* `downloadCount` — number of completed downloads
* `lastDownloadAt` / `lastDownload` — timestamp of the most recent download
* `firstDownloadAt` — timestamp of the first recorded download
* recent download events

The counters are incremented synchronously in the Node.js event loop before
the asynchronous JSON snapshot is written. Two concurrent download finish
handlers therefore both update the same counter exactly once. The durable
snapshot is stored atomically in `.download-stats.json` inside the upload
directory and restored on startup.

## Uploader access

PsiTransfer has no account system. When an upload bucket is created, the
server generates a random uploader capability token. The Tus creation response
includes it in the `X-Uploader-Token` and `X-Owner-Token` response headers.
The uploaded Vue application stores it in the browser and shows a private
“Download statistics” link after upload completes.

Open the statistics page at:

```text
/uploader?token=<uploader-token>
```

The page lists every file owned by that token, its download count and its
last download time. It polls every few seconds and also uses Server-Sent
Events at `/uploader/events?token=<uploader-token>` for immediate updates.

The JSON API accepts the token through any of these:

* `?token=<token>`
* `?uploaderToken=<token>`
* `X-Uploader-Token: <token>`
* `Authorization: Bearer <token>`

Useful endpoints:

```text
GET /uploader/stats?token=<token>
GET /uploader/download-stats.json?token=<token>
GET /api/download-stats?token=<token>
GET /files/<sid>++<key>/download-stats
GET /files/<sid>++<key>/stats
```

The public bucket listing `GET /<sid>.json` still contains the active file
metadata, including `downloadCount` and `lastDownload`, but it never returns
the private uploader token or notification callback URL.

## Administrator access

When `adminPass` is configured, the admin page shows download counts in the
bucket and expanded file rows. The JSON API is:

```text
GET /admin/download-stats.json
GET /admin/downloads.json
GET /admin/stats.json
```

Send the admin password with the `x-passwd` request header, the same way the
existing `/admin/data.json` endpoint does.

## Optional uploader notification

The upload form has an optional “Notify me when a file is downloaded”
checkbox and a webhook URL field. The equivalent Tus metadata fields are:

```text
notifyUploader=true
notifyUrl=https://example.com/your-callback
```

Only `http` and `https` callback URLs are accepted. After a counted download,
the `uploader-download-notifications` plugin POSTs JSON similar to:

```json
{
  "event": "uploader.downloaded",
  "type": "file",
  "sid": "example-bucket",
  "fid": "example-bucket++00000000-0000-4000-8000-000000000001",
  "file": "report.pdf",
  "date": 1765432100000,
  "stats": {
    "downloadCount": 2,
    "lastDownloadAt": 1765432100000
  }
}
```

The server also emits EventBus events that integrations can subscribe to:

* `uploaderDownloaded` — one per counted file download, including archive members
* `downloadStatsUpdated` — aggregate statistics update
* the existing `fileDownloaded` and `archiveDownloaded` events now include
  the latest statistics payload

The global `fileDownloadedWebhook` and `fileUploadedWebhook` configuration
remains available for server-wide integrations.

## Performance

The uploader and admin statistics endpoints read from an in-memory index and
serialize only the requested records. A regression test seeds 10,000 files
and asserts that an uploader statistics query completes in under one second.
