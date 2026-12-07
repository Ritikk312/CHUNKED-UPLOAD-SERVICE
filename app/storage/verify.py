"""Long-lived verification and cleanup worker for direct S3 uploads.

Use `python -m app.storage.verify --watch` alongside the Flask application,
or `--once` from a scheduled job.
For a one-off retry, pass an upload ID instead.
"""
import os
import sys
import time
from . import get_storage_backend


def _run_one(backend, upload_id):
    meta = backend.get(upload_id)
    if not meta:
        raise ValueError("Upload session not found.")
    if meta.get("status") == "completing":
        _, result = backend.complete(meta, meta["fileSha256"])
    elif meta.get("status") == "verifying":
        _, result = backend.verify(upload_id)
    else:
        result = {"status": meta.get("status")}
    return result


def main(argv=None):
    args = argv if argv is not None else sys.argv[1:]
    backend = get_storage_backend()
    if backend.name != "s3":
        raise SystemExit("STORAGE_DRIVER=s3 is required")
    if args == ["--watch"]:
        interval = max(5, int(os.environ.get("S3_WORKER_POLL_SECONDS", "20")))
        ttl = int(os.environ.get("UPLOAD_SESSION_TTL_HOURS", "168")) * 3600
        while True:
            for meta in backend.list_all():
                if meta.get("status") in ("completing", "verifying"):
                    try:
                        _run_one(backend, meta["uploadId"])
                    except Exception as exc:
                        print(f"Verification retry for {meta['uploadId']}: {exc}", file=sys.stderr, flush=True)
            if ttl > 0:
                backend.gc_abandoned(ttl)
            time.sleep(interval)
    if args == ["--once"]:
        failed = 0
        for meta in backend.list_all():
            if meta.get("status") not in ("completing", "verifying"):
                continue
            try:
                result = _run_one(backend, meta["uploadId"])
                print(f"{meta['uploadId']}: {result['status']}", flush=True)
                if result["status"] not in ("complete", "verifying"):
                    failed += 1
            except Exception as exc:
                failed += 1
                print(f"Verification retry for {meta['uploadId']}: {exc}", file=sys.stderr, flush=True)
        return 1 if failed else 0
    if len(args) != 1:
        raise SystemExit("Usage: python -m app.storage.verify --watch | --once | <upload-id>")
    result = _run_one(backend, args[0])
    print(result)
    return 0 if result["status"] == "complete" else 1


if __name__ == "__main__":
    raise SystemExit(main())
