"""S3-compatible durable metadata and direct multipart uploads.

Metadata updates use conditional PutObject (ETag compare-and-swap); this requires an
object store with atomic If-Match/If-None-Match writes, as supported by S3 and R2.
The full SHA-256 is verified by streaming the completed object through the server.
For very large files, run verification in a long-lived worker rather than a
serverless request (S3_VERIFY_MODE=deferred and `python -m app.storage.verify`).
"""
import base64
import hashlib
import json
import mimetypes
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from werkzeug.utils import secure_filename
from .base import StorageBackend


def _utcnow():
    return datetime.now(timezone.utc).isoformat()


def _is_missing(exc):
    response = getattr(exc, "response", {})
    return response.get("Error", {}).get("Code") in ("NoSuchKey", "404", "NotFound", "NoSuchUpload")


def _is_conflict(exc):
    response = getattr(exc, "response", {})
    return response.get("ResponseMetadata", {}).get("HTTPStatusCode") in (409, 412)


class S3CompatibleStorage(StorageBackend):
    name = "s3"

    def __init__(self, client=None, bucket=None, prefix=None):
        self.bucket = bucket or os.environ.get("S3_BUCKET")
        if not self.bucket:
            raise RuntimeError("S3_BUCKET is required when STORAGE_DRIVER=s3")
        self.prefix = (prefix if prefix is not None else os.environ.get("S3_PREFIX", "chunked-upload")).strip("/")
        if client is None:
            try:
                import boto3
                from botocore.config import Config
            except ImportError as exc:
                raise RuntimeError("Install boto3 to use STORAGE_DRIVER=s3") from exc
            client = boto3.client(
                "s3",
                endpoint_url=os.environ.get("S3_ENDPOINT") or None,
                region_name=os.environ.get("S3_REGION", "us-east-1"),
                aws_access_key_id=os.environ.get("S3_ACCESS_KEY_ID") or None,
                aws_secret_access_key=os.environ.get("S3_SECRET_ACCESS_KEY") or None,
                config=Config(signature_version="s3v4", s3={"addressing_style": os.environ.get("S3_ADDRESSING_STYLE", "auto")}),
            )
        self.client = client

    def _key(self, *parts):
        path = "/".join(parts)
        return f"{self.prefix}/{path}" if self.prefix else path

    def meta_key(self, upload_id):
        return self._key("sessions", f"{upload_id}.json")

    def data_key(self, meta):
        return meta.get("objectKey") or self._key("files", f'{meta["uploadId"]}_{secure_filename(meta["fileName"])}')

    def _read_with_etag(self, upload_id):
        try:
            obj = self.client.get_object(Bucket=self.bucket, Key=self.meta_key(upload_id))
        except Exception as exc:
            if _is_missing(exc):
                return None, None
            raise
        return json.loads(obj["Body"].read()), obj.get("ETag")

    def get(self, upload_id):
        meta, _ = self._read_with_etag(upload_id)
        if meta and meta.get("status") == "completing" and self._completed_object_exists(meta):
            meta = self._mark_verifying(upload_id)
        return meta

    def _completed_object_exists(self, meta):
        try:
            self.client.head_object(Bucket=self.bucket, Key=self.data_key(meta))
            return True
        except Exception as exc:
            if _is_missing(exc):
                return False
            raise

    def _mark_verifying(self, upload_id):
        def change(current):
            if current.get("status") == "completing":
                current["status"] = "verifying"
        return self.mutate(upload_id, change)

    def _put_meta(self, meta, **condition):
        self.client.put_object(
            Bucket=self.bucket,
            Key=self.meta_key(meta["uploadId"]),
            Body=json.dumps(meta, separators=(",", ":")).encode(),
            ContentType="application/json",
            **condition,
        )

    def create(self, meta):
        key = self.data_key(meta)
        meta["objectKey"] = key
        content_type = mimetypes.guess_type(meta["fileName"])[0] or "application/octet-stream"
        created = self.client.create_multipart_upload(
            Bucket=self.bucket, Key=key, ContentType=content_type,
            ChecksumAlgorithm="SHA256", ChecksumType="COMPOSITE",
        )
        meta["s3UploadId"] = created["UploadId"]
        try:
            self._put_meta(meta, IfNoneMatch="*")
        except Exception:
            self.client.abort_multipart_upload(Bucket=self.bucket, Key=key, UploadId=meta["s3UploadId"])
            raise
        return meta

    def mutate(self, upload_id, change):
        for _ in range(12):
            meta, etag = self._read_with_etag(upload_id)
            if meta is None:
                return None
            change(meta)
            meta["updatedAt"] = _utcnow()
            try:
                self._put_meta(meta, IfMatch=etag)
                return meta
            except Exception as exc:
                if not _is_conflict(exc):
                    raise
        raise RuntimeError("Concurrent session update could not be committed; retry the request.")

    def _parts(self, meta):
        if meta.get("status") in ("complete", "completing", "verifying", "checksum_failed"):
            return []
        parts = []
        marker = 0
        while True:
            page = self.client.list_parts(
                Bucket=self.bucket, Key=self.data_key(meta), UploadId=meta["s3UploadId"],
                PartNumberMarker=marker,
            )
            parts.extend(page.get("Parts", []))
            if not page.get("IsTruncated"):
                break
            marker = page["NextPartNumberMarker"]
        return parts

    def _valid_parts(self, meta):
        valid = []
        for part in self._parts(meta):
            index = part["PartNumber"] - 1
            if index < 0 or index >= meta["totalChunks"]:
                continue
            expected_size = min(meta["chunkSize"], meta["size"] - index * meta["chunkSize"])
            if part.get("Size") != expected_size:
                continue
            provider_digest = part.get("ChecksumSHA256")
            if not provider_digest:
                continue
            valid.append(part)
        return valid

    def received(self, meta):
        if meta.get("status") in ("complete", "completing", "verifying", "checksum_failed"):
            return list(meta.get("received", []))
        return sorted(part["PartNumber"] - 1 for part in self._valid_parts(meta))

    def save_chunk(self, meta, index, data, sha256):
        # Proxy endpoint remains available for small, single-part legacy clients.
        if self.get(meta["uploadId"])["status"] != "uploading":
            raise ValueError("Upload session is not accepting parts.")
        digest = base64.b64encode(bytes.fromhex(sha256)).decode()
        self.client.upload_part(
            Bucket=self.bucket, Key=self.data_key(meta), UploadId=meta["s3UploadId"],
            PartNumber=index + 1, Body=data, ChecksumSHA256=digest,
        )
        return self.get(meta["uploadId"])

    def presign(self, meta, index, sha256):
        digest = base64.b64encode(bytes.fromhex(sha256)).decode()
        current = self.get(meta["uploadId"])
        if current["status"] != "uploading":
            raise ValueError("Upload session is not accepting parts.")
        url = self.client.generate_presigned_url(
            "upload_part",
            Params={"Bucket": self.bucket, "Key": self.data_key(current), "UploadId": current["s3UploadId"],
                    "PartNumber": index + 1, "ChecksumSHA256": digest},
            ExpiresIn=900, HttpMethod="PUT",
        )
        return {"url": url, "method": "PUT", "headers": {"x-amz-checksum-sha256": digest}, "expiresIn": 900}

    def _hash_object(self, meta, heartbeat=None):
        obj = self.client.get_object(Bucket=self.bucket, Key=self.data_key(meta))
        hasher = hashlib.sha256()
        body = obj["Body"]
        try:
            blocks = 0
            while block := body.read(1024 * 1024):
                hasher.update(block)
                blocks += 1
                if heartbeat and blocks % 64 == 0:
                    heartbeat()
        finally:
            body.close()
        return hasher.hexdigest()

    def verify(self, upload_id):
        meta = self.get(upload_id)
        if not meta:
            raise ValueError("Upload session not found.")
        if meta.get("status") == "complete":
            return meta, {"status": "complete", "sha256": meta["mergedSha256"]}
        if meta.get("status") != "verifying":
            raise ValueError("Upload session is not awaiting verification.")
        owner = uuid.uuid4().hex
        claimed = False
        def claim(current):
            nonlocal claimed
            claimed = False
            lease = current.get("verificationLease") or {}
            until = lease.get("until")
            if current.get("status") != "verifying":
                return
            if until and datetime.fromisoformat(until) > datetime.now(timezone.utc):
                return
            current["verificationLease"] = {"owner": owner, "until": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()}
            claimed = True
        self.mutate(upload_id, claim)
        if not claimed:
            return self.get(upload_id), {"status": "verifying"}
        def heartbeat():
            def extend(current):
                lease = current.get("verificationLease") or {}
                if lease.get("owner") != owner or current.get("status") != "verifying":
                    raise RuntimeError("Verification lease was lost.")
                lease["until"] = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
            self.mutate(upload_id, extend)
        try:
            actual = self._hash_object(meta, heartbeat)
        except Exception:
            def release(current):
                if (current.get("verificationLease") or {}).get("owner") == owner:
                    current.pop("verificationLease", None)
            self.mutate(upload_id, release)
            raise
        expected = meta["fileSha256"]
        def change(current):
            if current.get("status") != "verifying" or (current.get("verificationLease") or {}).get("owner") != owner:
                raise ValueError("Verification state changed.")
            current["mergedSha256"] = actual
            current["status"] = "complete" if actual == expected else "checksum_failed"
            current.pop("verificationLease", None)
            if actual == expected:
                current["completedAt"] = _utcnow()
        saved = self.mutate(upload_id, change)
        if actual != expected:
            self.client.delete_object(Bucket=self.bucket, Key=self.data_key(meta))
            return saved, {"status": "checksum_failed", "expectedSha256": expected, "actualSha256": actual}
        return saved, {"status": "complete", "sha256": actual}

    def complete(self, meta, expected_sha256):
        if meta.get("status") == "complete":
            return meta, {"status": "complete", "sha256": meta["mergedSha256"]}
        if meta.get("status") == "verifying":
            if os.environ.get("S3_VERIFY_MODE", "deferred" if os.environ.get("VERCEL") else "sync").lower() == "deferred":
                return meta, {"status": "verifying"}
            return self.verify(meta["uploadId"])
        if meta.get("status") == "completing" and self._completed_object_exists(meta):
            marked = self._mark_verifying(meta["uploadId"])
            return self.complete(marked, expected_sha256)
        if meta.get("status") != "completing":
            parts = self._valid_parts(meta)
            if len(parts) != meta["totalChunks"] or [p["PartNumber"] for p in parts] != list(range(1, meta["totalChunks"] + 1)):
                raise ValueError("Cannot complete upload: missing or invalid parts.")
            complete_parts = [{"PartNumber": p["PartNumber"], "ETag": p["ETag"], "ChecksumSHA256": p["ChecksumSHA256"]} for p in parts]
            def start(current):
                if current.get("status") != "uploading":
                    raise ValueError("Upload is already completing or completed.")
                current["status"] = "completing"
                current["fileSha256"] = expected_sha256
                current["received"] = list(range(current["totalChunks"]))
                current["completionParts"] = complete_parts
            meta = self.mutate(meta["uploadId"], start)
        try:
            self.client.complete_multipart_upload(
                Bucket=self.bucket, Key=self.data_key(meta), UploadId=meta["s3UploadId"],
                MultipartUpload={"Parts": meta["completionParts"]}, IfNoneMatch="*", ChecksumType="COMPOSITE",
            )
        except Exception as exc:
            # A timeout can occur after the store commits the object. Leave the
            # intent durable and reconcile by HEAD on this or the next request.
            if not self._completed_object_exists(meta):
                code = getattr(exc, "response", {}).get("Error", {}).get("Code")
                if code in ("InvalidPart", "InvalidPartOrder", "EntityTooSmall", "BadDigest"):
                    def reopen(current):
                        if current.get("status") == "completing":
                            current["status"] = "uploading"
                            current.pop("completionParts", None)
                    self.mutate(meta["uploadId"], reopen)
                raise
        queued_meta = self._mark_verifying(meta["uploadId"])
        if os.environ.get("S3_VERIFY_MODE", "deferred" if os.environ.get("VERCEL") else "sync").lower() == "deferred":
            return queued_meta, {"status": "verifying"}
        return self.verify(meta["uploadId"])

    def download_url(self, meta, inline=False):
        name = secure_filename(meta["originalFileName"]) or "download"
        disposition = "inline" if inline else "attachment"
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        return self.client.generate_presigned_url(
            "get_object", Params={"Bucket": self.bucket, "Key": self.data_key(meta),
                                  "ResponseContentDisposition": f'{disposition}; filename="{name}"',
                                  "ResponseContentType": content_type},
            ExpiresIn=60, HttpMethod="GET",
        )

    def delete(self, upload_id):
        meta = self.get(upload_id)
        if not meta:
            return False
        if meta.get("status") not in ("complete", "checksum_failed", "verifying"):
            try:
                self.client.abort_multipart_upload(Bucket=self.bucket, Key=self.data_key(meta), UploadId=meta["s3UploadId"])
            except Exception:
                pass
        self.client.delete_object(Bucket=self.bucket, Key=self.data_key(meta))
        self.client.delete_object(Bucket=self.bucket, Key=self.meta_key(upload_id))
        return True

    def list_all(self):
        rows = []
        kwargs = {"Bucket": self.bucket, "Prefix": self._key("sessions", "")}
        while True:
            page = self.client.list_objects_v2(**kwargs)
            for obj in page.get("Contents", []):
                match = re.search(r"/([A-Za-z0-9_\-]+)\.json$", obj["Key"])
                if not match:
                    continue
                meta = self.get(match.group(1))
                if meta:
                    meta["storageUsed"] = meta.get("size", 0) if meta.get("status") == "complete" else 0
                    rows.append(meta)
            if not page.get("IsTruncated"):
                break
            kwargs["ContinuationToken"] = page["NextContinuationToken"]
        return sorted(rows, key=lambda item: item.get("createdAt", ""), reverse=True)

    def summary(self):
        total = count = 0
        kwargs = {"Bucket": self.bucket, "Prefix": self._key("files", "")}
        while True:
            page = self.client.list_objects_v2(**kwargs)
            for obj in page.get("Contents", []):
                total += obj["Size"]
                count += 1
            if not page.get("IsTruncated"):
                break
            kwargs["ContinuationToken"] = page["NextContinuationToken"]
        return {"totalBytes": total, "totalMB": round(total / 1048576, 2), "fileCount": count}

    def gc_abandoned(self, ttl_seconds):
        cutoff = datetime.now(timezone.utc).timestamp() - ttl_seconds
        deleted = 0
        for meta in self.list_all():
            if meta.get("status") in ("complete", "verifying", "completing"):
                continue
            try:
                updated = datetime.fromisoformat(meta["updatedAt"]).timestamp()
            except (KeyError, ValueError):
                continue
            if updated < cutoff and self.delete(meta["uploadId"]):
                deleted += 1
        return deleted
