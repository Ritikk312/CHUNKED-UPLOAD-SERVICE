"""Durable private Vercel Blob storage for the serverless upload API.

Each proxy chunk is a separate object. Session metadata is stored in Blob too,
so uploads survive separate Vercel function instances and deployments.
"""
import hashlib
import json
import mimetypes
import os
import re
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import quote

from werkzeug.utils import secure_filename

from .base import StorageBackend


def _now():
    return datetime.now(timezone.utc).isoformat()


class _DigestMismatch(Exception):
    def __init__(self, actual):
        self.actual = actual


class VercelBlobStorage(StorageBackend):
    name = "blob"

    def __init__(self, client=None, prefix=None):
        if client is None:
            if not os.environ.get("BLOB_READ_WRITE_TOKEN"):
                raise RuntimeError("BLOB_READ_WRITE_TOKEN is required for private Blob storage.")
            from vercel.blob import sync
            client = sync
        self.client = client
        self.prefix = (prefix if prefix is not None else os.environ.get("BLOB_PREFIX", "chunked-upload")).strip("/")

    def _path(self, *parts):
        path = "/".join(parts)
        return f"{self.prefix}/{path}" if self.prefix else path

    def _meta_path(self, upload_id):
        return self._path("sessions", f"{upload_id}.json")

    def _meta_prefix(self, upload_id):
        return self._path("sessions", upload_id, "")

    def _write_meta(self, meta):
        # Blob delivery can serve the previous body after an overwrite, even
        # when the catalog has a new ETag. Give every metadata state its own URL.
        path = self._meta_prefix(meta["uploadId"]) + f"{time.time_ns():020d}-{uuid.uuid4().hex}.json"
        self.client.put_blob(path, json.dumps(meta).encode(), access="private",
                             content_type="application/json")

    def _part_path(self, upload_id, index):
        return self._path("parts", upload_id, f"{index:08d}")

    def _file_path(self, meta):
        return self._path("files", f'{meta["uploadId"]}_{secure_filename(meta["fileName"])}')

    def _versioned_url(self, path):
        # Blob delivery URLs are cached. Read the latest catalog ETag first and
        # use it as a cache key after overwriting session metadata or a chunk.
        head = self.client.head_blob(path)
        separator = "&" if "?" in head.url else "?"
        return f"{head.url}{separator}v={quote(head.etag, safe='')}"

    def _read(self, upload_id):
        from vercel.blob import BlobNotFoundError
        versions = list(self.client.query_blobs(prefix=self._meta_prefix(upload_id)))
        if versions:
            latest = max(versions, key=lambda item: (item.uploaded_at, item.pathname))
            return json.loads(self.client.get_blob(latest.url, access="private").body)
        # Read sessions created before metadata versioning was introduced.
        try:
            result = self.client.get_blob(self._versioned_url(self._meta_path(upload_id)), access="private")
        except BlobNotFoundError:
            return None
        return json.loads(result.body)

    def create(self, meta):
        meta["blobPath"] = self._file_path(meta)
        self._write_meta(meta)
        return meta

    def get(self, upload_id):
        return self._read(upload_id)

    def mutate(self, upload_id, change):
        meta = self._read(upload_id)
        if meta is None:
            return None
        change(meta)
        meta["updatedAt"] = _now()
        self._write_meta(meta)
        return meta

    def received(self, meta):
        if meta.get("status") in ("complete", "completing", "checksum_failed"):
            return list(meta.get("received", []))
        prefix = self._path("parts", meta["uploadId"], "")
        return sorted(int(item.pathname.rsplit("/", 1)[-1])
                      for item in self.client.query_blobs(prefix=prefix)
                      if re.fullmatch(r"\d{8}", item.pathname.rsplit("/", 1)[-1]))

    def save_chunk(self, meta, index, data, sha256):
        current = self.get(meta["uploadId"])
        if not current or current["status"] != "uploading":
            raise ValueError("Upload session is not accepting chunks.")
        self.client.put_blob(self._part_path(meta["uploadId"], index), data,
                             access="private", content_type="application/octet-stream",
                             allow_overwrite=True)
        return self.get(meta["uploadId"])

    def _file_exists(self, meta):
        from vercel.blob import BlobNotFoundError
        try:
            self.client.head_blob(meta["blobPath"])
            return True
        except BlobNotFoundError:
            return False

    def _verify_existing(self, meta, expected):
        digest = hashlib.sha256()
        with self.client.stream_blob(self._versioned_url(meta["blobPath"]), access="private") as stream:
            for block in stream:
                digest.update(block)
        actual = digest.hexdigest()
        if actual != expected:
            self.client.delete_blob(meta["blobPath"])
        return actual

    def _finish_meta(self, meta, actual, expected):
        def finish(current):
            if current.get("status") != "completing":
                raise ValueError("Upload completion state changed.")
            current["mergedSha256"] = actual
            current["status"] = "complete" if actual == expected else "checksum_failed"
            if actual == expected:
                current["completedAt"] = _now()
        saved = self.mutate(meta["uploadId"], finish)
        if actual != expected:
            return saved, {"status": "checksum_failed", "expectedSha256": expected, "actualSha256": actual}
        try:
            parts = [item.pathname for item in self.client.query_blobs(
                prefix=self._path("parts", meta["uploadId"], ""))]
            if parts:
                self.client.delete_blob(parts)
        except Exception:
            # Cleanup can be retried separately without undoing a verified file.
            pass
        return saved, {"status": "complete", "sha256": actual}

    def complete(self, meta, expected_sha256):
        if meta["status"] == "complete":
            return meta, {"status": "complete", "sha256": meta["mergedSha256"]}
        if meta["status"] == "completing" and self._file_exists(meta):
            return self._finish_meta(meta, self._verify_existing(meta, expected_sha256), expected_sha256)
        if meta["status"] not in ("uploading", "completing"):
            raise ValueError("Upload is not accepting completion.")
        if meta["status"] == "uploading":
            received = self.received(meta)
            if received != list(range(meta["totalChunks"])):
                raise ValueError("Cannot complete upload: missing chunks.")

            def claim(current):
                if current["status"] != "uploading":
                    raise ValueError("Upload is already completing or completed.")
                current["status"] = "completing"
                current["fileSha256"] = expected_sha256
                current["received"] = received
            meta = self.mutate(meta["uploadId"], claim)
        if self._file_exists(meta):
            return self._finish_meta(meta, self._verify_existing(meta, expected_sha256), expected_sha256)

        digest = hashlib.sha256()
        content_type = mimetypes.guess_type(meta["fileName"])[0] or "application/octet-stream"
        try:
            with self.client.multipart_upload_blob(meta["blobPath"], access="private",
                                                   content_type=content_type) as upload:
                buffer = bytearray()
                for index in range(meta["totalChunks"]):
                    part = self.client.get_blob(
                        self._versioned_url(self._part_path(meta["uploadId"], index)), access="private").body
                    expected_size = min(meta["chunkSize"], meta["size"] - index * meta["chunkSize"])
                    if len(part) != expected_size:
                        raise ValueError(f"Stored chunk {index} has an invalid size.")
                    digest.update(part)
                    buffer.extend(part)
                    if len(buffer) >= 8 * 1024 * 1024:
                        upload.upload_part(bytes(buffer))
                        buffer.clear()
                actual = digest.hexdigest()
                if actual != expected_sha256:
                    raise _DigestMismatch(actual)
                if buffer:
                    upload.upload_part(bytes(buffer))
        except _DigestMismatch as exc:
            return self._finish_meta(meta, exc.actual, expected_sha256)
        return self._finish_meta(meta, actual, expected_sha256)

    def open_file(self, meta):
        with self.client.stream_blob(self._versioned_url(meta["blobPath"]), access="private") as stream:
            yield from stream

    def delete(self, upload_id):
        meta = self.get(upload_id)
        if not meta:
            return False
        paths = [item.pathname for item in self.client.query_blobs(prefix=self._path("parts", upload_id, ""))]
        paths.extend(item.pathname for item in self.client.query_blobs(prefix=self._meta_prefix(upload_id)))
        paths.extend([meta["blobPath"], self._meta_path(upload_id)])
        self.client.delete_blob(paths)
        return True

    def list_all(self):
        rows = []
        upload_ids = set()
        for item in self.client.query_blobs(prefix=self._path("sessions", "")):
            relative = item.pathname.removeprefix(self._path("sessions", ""))
            match = re.fullmatch(r"(u_[0-9a-f]{32})(?:\.json|/\d{20}-[0-9a-f]{32}\.json)", relative)
            if match:
                upload_ids.add(match.group(1))
        for upload_id in upload_ids:
            meta = self.get(upload_id)
            if meta:
                meta["storageUsed"] = meta["size"] if meta.get("status") == "complete" else 0
                rows.append(meta)
        return sorted(rows, key=lambda row: row.get("createdAt", ""), reverse=True)

    def summary(self):
        objects = list(self.client.query_blobs(prefix=self._path("files", "")))
        total = sum(item.size for item in objects)
        return {"totalBytes": total, "totalMB": round(total / 1048576, 2), "fileCount": len(objects)}
