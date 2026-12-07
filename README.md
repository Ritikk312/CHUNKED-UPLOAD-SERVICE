# ChunkUpload — verified file transfers

ChunkUpload is a browser based upload and sharing platform. It splits files into independently retryable chunks, verifies each chunk, and checks the SHA-256 of the assembled file before sharing. The dashboard shows live throughput, latency, retries, a canvas chunk map, and the HTTP event stream.

The canonical frontend lives in app/templates and app/static. Flask serves both the interface and API from app/server.py.

## What changed

- Parallel uploads with 1–8 chunk workers, instant abort on pause or cancel, exponential retry, and a multi-file or folder queue.
- Worker based hashing and optional browser AES-256-GCM encryption. The encrypted share link carries the decryption key in its URL fragment; the server sees ciphertext only.
- Local disk storage with per-session locks and atomic metadata writes, or direct S3 multipart uploads with durable object-store session metadata.
- Upload capability tokens, separate share tokens with optional expiry and download limits, and an admin bearer token.
- Per-session chaos profiles for proxy uploads, with 409 checksum rejection and recovery.
- Dark and light themes, command palette, live telemetry, safe previews, QR links generated locally, and benchmark JSON/CSV export.
- Responsive sidebar dashboard, searchable local and server history, measured benchmark history, and a five-page workspace.

## Run locally

Python 3.11 or newer is recommended.

    python3 -m venv .venv
    . .venv/bin/activate
    pip install -r requirements.txt
    export ADMIN_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
    python3 run.py

Open http://127.0.0.1:5050. Local uploads are stored in storage/uploads and completed files in storage/files. Set UPLOAD_STORAGE_DIR to choose another durable directory. Flask debug mode is off by default; set FLASK_DEBUG=1 for local debugging.

Copy .env.example into your deployment environment and set secrets there. The example file is documentation; the app does not load it automatically.

## Storage and deployment

| Mode | STORAGE_DRIVER | Data path | Suitable host |
| --- | --- | --- | --- |
| Local disk | local, the default | UPLOAD_STORAGE_DIR/uploads and /files | A durable VM, Docker volume, or local development |
| S3 compatible | s3 | Browser PUTs go directly to S3, R2, or a compatible MinIO bucket | Serverless API plus a long-lived verification worker |
| Vercel Blob | blob, selected automatically on Vercel when a Blob store is connected | Private Blob objects for sessions, chunks, and completed files | Vercel serverless API |

For S3 mode set S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY. Set S3_ENDPOINT for R2 or MinIO; AWS S3 can use its normal endpoint. S3_REGION defaults to us-east-1; use auto for R2. S3_PREFIX defaults to chunked-upload, and S3_ADDRESSING_STYLE defaults to auto. The bucket must remain private. The object store must support conditional PutObject writes and SHA-256 checksummed multipart parts. Current AWS S3 and Cloudflare R2 do; test the chosen MinIO version before deployment.

Configure bucket CORS for the app origin. The browser needs PUT for direct parts and GET for encrypted downloads, the x-amz-checksum-sha256 request header, and access to the ETag response header:

    [
      {
        "AllowedOrigins": ["https://your-app.example"],
        "AllowedMethods": ["GET", "PUT", "HEAD"],
        "AllowedHeaders": ["x-amz-checksum-sha256", "Content-Type"],
        "ExposeHeaders": ["ETag"],
        "MaxAgeSeconds": 3600
      }
    ]

S3 multipart parts are at least 5 MiB except the last, with at most 10,000 parts. The browser chooses a uniform size for each upload session. The local proxy uses smaller parts; on Vercel it defaults to at most 4 MiB, below the default 4.5 MB function request limit. MAX_PROXY_CHUNK_BYTES can change the server-side proxy limit, but direct multipart is the intended large-file path.

S3 multipart SHA-256 is a composite checksum, not the SHA-256 of the complete byte stream. ChunkUpload streams the completed object once to verify its full SHA-256. S3_VERIFY_MODE=sync performs this in the request; S3_VERIFY_MODE=deferred returns a verifying status and requires a long-lived companion process:

    STORAGE_DRIVER=s3 python3 -m app.storage.verify --watch

The worker polls and leases pending sessions, recovers ambiguous multipart completion, verifies the file, and cleans abandoned uploads after UPLOAD_SESSION_TTL_HOURS (default 168). On Vercel, deferred mode is the default. Run the worker on a durable host with the same bucket credentials; without it, large uploads remain in verifying. Set S3_WORKER_POLL_SECONDS to change its polling interval.

For Vercel Blob, create a private Blob store in the Vercel project and connect it to the Production and Preview environments. Vercel sets BLOB_READ_WRITE_TOKEN automatically; leave STORAGE_DRIVER unset or set it to blob. The browser sends proxy chunks of at most 4 MiB on Vercel. Files are assembled and verified in a function request, so large uploads may need S3 and its verification worker instead. Blob session metadata uses last-writer-wins updates; simultaneous share rotations or download-limit requests are not guaranteed to be serialized across functions.

### Large uploads on a free storage allowance

The Vercel Hobby Blob allowance has 1 GB-month storage and 2,000 advanced operations per month. A 2.1 GB upload with hundreds of chunks can exhaust it and suspend the store; retrying cannot finish that upload. The API returns HTTP 507 with a clear message when Blob reports quota exhaustion, and the browser stops retrying that response. A suspended store can also make existing shared files unavailable until its usage resets or the plan changes.

Cloudflare R2 Standard has a 10 GB-month free storage allowance, but requires an R2 account/subscription and can bill for usage beyond the allowance. To use it for large files, create a private bucket, configure its CORS as above, and set `STORAGE_DRIVER=s3`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION=auto`, `S3_ADDRESSING_STYLE=path`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, and `S3_VERIFY_MODE=deferred` in Vercel Production and Preview. The credentials must stay in service settings, never in this repository. Old files in Vercel Blob do not move automatically and remain in that store.

Large R2 uploads require a verifier after multipart assembly. The included `.github/workflows/verify-r2.yml` can run it on a standard GitHub Actions runner in this public repository. Set repository variables `S3_BUCKET`, `S3_ENDPOINT`, `R2_VERIFY_ENABLED=true`, and repository secrets `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. It checks pending uploads every 10 minutes and can also be started manually. GitHub can disable scheduled workflows after 60 days without repository activity; re-enable it if uploads remain in `verifying`. No R2 credentials are bundled with the code, so enabling the workflow before configuring storage will not make a live upload work.

## Security model

A new session returns uploadId and a random uploadToken. Send X-Upload-Token for status, chunk upload, presign, completion, sharing, and chaos configuration. The browser keeps the token in local storage to resume the upload. The ID alone grants no access.

Completed files receive a different capability share token in the download URL. POST /api/uploads/:id/share can rotate the link and set expiresInSeconds or maxDownloads. Rotating invalidates the previous link. Admin endpoints require Authorization: Bearer followed by ADMIN_TOKEN; the UI stores that token only for the current browser tab. X-Role has no effect. CORS is same-origin by default; set CORS_ALLOWED_ORIGINS to a comma-separated explicit list for another frontend origin.

On S3, a valid share request redirects to a 60-second signed object URL. Expiry and maxDownloads are checked when issuing that redirect. The signed URL can be reused until its short expiry, so maxDownloads is not a strict one-time cap for S3. A gated download proxy is needed for strict enforcement.

For encrypted transfers, ChunkUpload generates a new AES-256-GCM key and nonce prefix in the browser, encrypts every chunk, and verifies the ciphertext SHA-256 on the server. Recipients use /share/:id to decrypt in their browser. The fragment key is never sent to Flask or the object store. Keep the full URL private: anyone holding it can decrypt while the share token is valid. Losing the fragment key makes recovery impossible.

## API

The original endpoint paths remain. Version 2 requires capability tokens for sensitive operations, so old clients must use the new token returned at session creation.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | /api/uploads | Create session with fileName, size, chunkSize, totalChunks, optional fileSha256 and encrypted |
| GET / DELETE | /api/uploads/:id | Read or cancel a session with X-Upload-Token |
| PUT | /api/uploads/:id/chunks/:n | Proxy a raw chunk with X-Chunk-SHA256 and X-Upload-Token |
| POST | /api/uploads/:id/chunks/:n/presign | Obtain a checksummed direct multipart PUT URL |
| POST | /api/uploads/:id/complete | Finalize with fileSha256; may return 202 verifying in S3 mode |
| GET / POST | /api/uploads/:id/share | Read or rotate a capability link |
| GET / PUT | /api/uploads/:id/chaos | Read or change this session's chaos profile |
| GET | /api/files/:id?token=... | Download after capability validation |
| GET | /api/health | Health, storage mode, and proxy limit |
| GET | /api/admin/auth | Validate admin bearer token |
| GET / DELETE | /api/admin/uploads[/:id] | Admin inventory or deletion |

The legacy /api/test/flaky route remains only with an uploadId and upload capability. It no longer changes global state.

Chaos fault injection applies to Flask proxy PUT requests. Direct S3 PUTs bypass Flask, so those faults do not affect direct object-store traffic. The object store still enforces the signed part checksum.

## Verification

    pytest -q
    pnpm install --frozen-lockfile
    pnpm exec playwright install chromium
    pnpm test:e2e

Python tests cover parallel out-of-order writes, checksum corruption and retry, per-session chaos isolation, capability auth, share limits, cleanup, and S3 multipart behavior with a fake object store. Browser tests cover upload and sharing, encrypted decryption, pause and resume, limited-share previews, the dashboard, local history, admin sessions, measured benchmarks, theme, command palette, and desktop/mobile rendering. The GitHub Actions workflow in .github/workflows/ci.yml runs both suites and uploads browser artifacts.

A real S3/R2 smoke test requires configured bucket credentials. The fake-object-store tests verify API logic and concurrency behavior, but cannot prove a provider's CORS or multipart settings.

## Credits

Originally built by Ritik Saini and Kanish as a college OJT resumable upload project. QR generation uses qrcodejs under the MIT license; local font files use the SIL Open Font License. License files are included beside those assets.
