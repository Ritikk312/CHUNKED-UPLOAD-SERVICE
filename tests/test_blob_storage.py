"""Exercise a complete upload through the durable Blob storage contract."""
import hashlib
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from urllib.parse import urlsplit

from vercel.blob import BlobNotFoundError, BlobPreconditionFailedError
from vercel.blob.errors import BlobError, BlobStoreSuspendedError

from app.session import UploadSession
from app.storage.blob import VercelBlobStorage


class FakeMultipart:
    def __init__(self, api, path):
        self.api, self.path, self.parts = api, path, []

    def __enter__(self):
        return self

    def upload_part(self, body):
        self.parts.append(body)

    def __exit__(self, exc_type, *_):
        if exc_type is None:
            self.api.put_blob(self.path, b"".join(self.parts), access="private")


class FakeBlobAPI:
    def __init__(self):
        self.items = {}
        self.version = 0

    def put_blob(self, path, body, *, access, allow_overwrite=False, **_):
        assert access == "private"
        if path in self.items and not allow_overwrite:
            raise BlobPreconditionFailedError()
        self.version += 1
        self.items[path] = (bytes(body), str(self.version))

    def get_blob(self, path, *, access):
        assert access == "private"
        if path.startswith("https://"):
            path = urlsplit(path).path.lstrip("/")
        if path not in self.items:
            raise BlobNotFoundError()
        body, etag = self.items[path]
        return SimpleNamespace(body=body, metadata=SimpleNamespace(etag=etag))

    def head_blob(self, path):
        if path not in self.items:
            raise BlobNotFoundError()
        return SimpleNamespace(size=len(self.items[path][0]), etag=self.items[path][1],
                               url=f"https://test.private.blob.vercel-storage.com/{path}")

    def delete_blob(self, paths):
        for path in [paths] if isinstance(paths, str) else paths:
            self.items.pop(path, None)

    def query_blobs(self, *, prefix):
        for path, (body, _) in list(self.items.items()):
            if path.startswith(prefix):
                yield SimpleNamespace(pathname=path, size=len(body),
                                      uploaded_at=datetime.fromtimestamp(int(self.items[path][1]), timezone.utc),
                                      url=f"https://test.private.blob.vercel-storage.com/{path}")

    def multipart_upload_blob(self, path, *, access, **_):
        assert access == "private"
        return FakeMultipart(self, path)

    @contextmanager
    def stream_blob(self, path, *, access):
        assert access == "private"
        body = self.get_blob(path, access="private").body
        yield iter([body])


def test_blob_upload_resume_complete_and_delete():
    api = FakeBlobAPI()
    backend = VercelBlobStorage(client=api, prefix="test")
    data = b"a" * (2 * 1024 * 1024) + b"b" * 123
    digest = hashlib.sha256(data).hexdigest()
    session = UploadSession.create("sample.bin", len(data), chunk_size=2 * 1024 * 1024,
                                   file_sha256=digest, storage=backend)
    parts = [data[:2 * 1024 * 1024], data[2 * 1024 * 1024:]]
    session.save_chunk(1, parts[1], hashlib.sha256(parts[1]).hexdigest())
    resumed = UploadSession.get(session.upload_id, storage=backend)
    assert resumed.received == [1]
    resumed.save_chunk(0, parts[0], hashlib.sha256(parts[0]).hexdigest())
    assert resumed.received == [0, 1]
    result = resumed.complete(digest)
    assert result == {"status": "complete", "sha256": digest}
    assert len(list(api.query_blobs(prefix=backend._meta_prefix(session.upload_id)))) >= 3
    assert backend.list_all()[0]["status"] == "complete"
    assert api.get_blob(resumed.meta["blobPath"], access="private").body == data
    assert backend.summary()["fileCount"] == 1
    assert backend.delete(session.upload_id)
    assert backend.summary()["fileCount"] == 0


def test_flask_upload_share_download_with_blob(monkeypatch):
    from app.server import app
    backend = VercelBlobStorage(client=FakeBlobAPI(), prefix="test")
    monkeypatch.setattr("app.session.get_storage_backend", lambda *args, **kwargs: backend)
    monkeypatch.setattr("app.server.get_storage_backend", lambda *args, **kwargs: backend)
    data = b"private file"
    digest = hashlib.sha256(data).hexdigest()
    client = app.test_client()
    assert client.get("/api/health").json["storageMode"] == "blob"
    created = client.post("/api/uploads", json={"fileName": "Screenshot 2026-11-24 at 6.18.30\u202fPM.png", "size": len(data),
                                                "chunkSize": len(data), "totalChunks": 1,
                                                "fileSha256": digest})
    assert created.status_code == 201
    upload_id = created.json["uploadId"]
    headers = {"X-Upload-Token": created.json["uploadToken"]}
    sent = client.put(f"/api/uploads/{upload_id}/chunks/0", data=data,
                      headers={**headers, "X-Chunk-SHA256": digest})
    assert sent.status_code == 200
    finished = client.post(f"/api/uploads/{upload_id}/complete", json={"fileSha256": digest},
                           headers=headers)
    assert finished.status_code == 200
    assert client.get(f"/api/files/{upload_id}").status_code == 403
    downloaded = client.get(finished.json["downloadUrl"])
    assert downloaded.status_code == 200
    assert downloaded.data == data
    disposition = downloaded.headers["Content-Disposition"]
    disposition.encode("latin-1")
    assert "filename*=UTF-8''" in disposition
    assert "%E2%80%AF" in disposition


def test_blob_quota_failure_returns_non_retryable_response(monkeypatch):
    from app.server import app
    api = FakeBlobAPI()
    backend = VercelBlobStorage(client=api, prefix="test")
    monkeypatch.setattr("app.session.get_storage_backend", lambda *args, **kwargs: backend)
    monkeypatch.setattr("app.server.get_storage_backend", lambda *args, **kwargs: backend)
    client = app.test_client()
    data = b"a" * 8
    created = client.post("/api/uploads", json={"fileName": "large.bin", "size": len(data),
                                                "chunkSize": len(data), "totalChunks": 1})
    assert created.status_code == 201
    upload_id = created.json["uploadId"]
    headers = {"X-Upload-Token": created.json["uploadToken"],
               "X-Chunk-SHA256": hashlib.sha256(data).hexdigest()}
    original_put = api.put_blob

    def quota_put(path, body, **kwargs):
        if "/parts/" in path:
            raise BlobError("Vercel Blob: Storage quota exceeded for Hobby plan (1GB maximum)")
        return original_put(path, body, **kwargs)

    api.put_blob = quota_put
    failed = client.put(f"/api/uploads/{upload_id}/chunks/0", data=data, headers=headers)
    assert failed.status_code == 507
    assert "plan limit" in failed.json["error"]
    assert "Vercel Blob" not in failed.json["error"]

    def suspended_put(*args, **kwargs):
        raise BlobStoreSuspendedError("Vercel Blob: Store is suspended")

    api.put_blob = suspended_put
    failed_create = client.post("/api/uploads", json={"fileName": "next.bin", "size": 8,
                                                      "chunkSize": 8, "totalChunks": 1})
    assert failed_create.status_code == 507
