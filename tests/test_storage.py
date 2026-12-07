"""Concurrency and object-store contract tests."""
import base64
import hashlib
import io
import json
import threading
from concurrent.futures import ThreadPoolExecutor
import pytest
from app.session import UploadSession
from app.storage.local import LocalDiskStorage
from app.storage.s3 import S3CompatibleStorage
from app.server import app


def test_parallel_out_of_order_writes_keep_every_chunk(tmp_path):
    backend = LocalDiskStorage(tmp_path / "uploads", tmp_path / "files")
    chunks = [bytes([index]) * 1024 for index in range(32)]
    body = b"".join(chunks)
    session = UploadSession.create("parallel.bin", len(body), 1024, 32,
                                   hashlib.sha256(body).hexdigest(), storage=backend)
    def upload(index):
        fresh = UploadSession.get(session.upload_id, storage=backend)
        fresh.save_chunk(index, chunks[index], hashlib.sha256(chunks[index]).hexdigest())
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(upload, reversed(range(32))))
    fresh = UploadSession.get(session.upload_id, storage=backend)
    assert fresh.received == list(range(32))
    assert fresh.complete()["status"] == "complete"
    assert fresh.merged_file_path.read_bytes() == body
    assert not fresh.chunks_dir.exists()


def test_delete_waits_for_chunk_write_and_does_not_recreate_session(tmp_path, monkeypatch):
    backend = LocalDiskStorage(tmp_path / "uploads", tmp_path / "files")
    data = b"locked write"
    session = UploadSession.create("delete-race.bin", len(data), 1024, 1,
                                   hashlib.sha256(data).hexdigest(), storage=backend)
    write_entered = threading.Event()
    release_write = threading.Event()
    delete_started = threading.Event()
    delete_finished = threading.Event()
    original_write = backend._write

    def paused_write(meta):
        write_entered.set()
        assert release_write.wait(5)
        original_write(meta)

    monkeypatch.setattr(backend, "_write", paused_write)

    def remove():
        delete_started.set()
        result = backend.delete(session.upload_id)
        delete_finished.set()
        return result

    with ThreadPoolExecutor(max_workers=2) as pool:
        writer = pool.submit(session.save_chunk, 0, data, hashlib.sha256(data).hexdigest())
        assert write_entered.wait(2)
        deleter = pool.submit(remove)
        try:
            assert delete_started.wait(2)
            assert not delete_finished.wait(0.1)
        finally:
            release_write.set()
        assert writer.result(timeout=2) is True
        assert deleter.result(timeout=2) is True

    assert not backend.session_dir(session.upload_id).exists()
    assert backend.mutate(session.upload_id, lambda meta: meta.update(status="uploading")) is None
    assert not backend.session_dir(session.upload_id).exists()
    assert backend.summary()["fileCount"] == 0


class FakeS3Error(Exception):
    def __init__(self, code, status):
        self.response = {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}
        super().__init__(code)


class FakeS3:
    def __init__(self):
        self.objects = {}
        self.uploads = {}
        self.next_upload = 1
        self.lock = threading.Lock()
        self.fail_after_complete = False
        self.presigns = []

    @staticmethod
    def _etag(data):
        return '"' + hashlib.md5(data).hexdigest() + '"'

    def put_object(self, Bucket, Key, Body, IfNoneMatch=None, IfMatch=None, **kwargs):
        with self.lock:
            old = self.objects.get(Key)
            if IfNoneMatch == "*" and old is not None:
                raise FakeS3Error("PreconditionFailed", 412)
            if IfMatch is not None and (old is None or self._etag(old) != IfMatch):
                raise FakeS3Error("PreconditionFailed", 412)
            self.objects[Key] = Body
        return {"ETag": self._etag(Body)}

    def get_object(self, Bucket, Key, **kwargs):
        if Key not in self.objects:
            raise FakeS3Error("NoSuchKey", 404)
        data = self.objects[Key]
        return {"Body": io.BytesIO(data), "ETag": self._etag(data)}

    def head_object(self, Bucket, Key):
        if Key not in self.objects:
            raise FakeS3Error("NoSuchKey", 404)
        return {"ETag": self._etag(self.objects[Key])}

    def create_multipart_upload(self, Bucket, Key, **kwargs):
        upload_id = f"multipart-{self.next_upload}"
        self.next_upload += 1
        self.uploads[upload_id] = {"key": Key, "parts": {}}
        return {"UploadId": upload_id}

    def upload_part(self, Bucket, Key, UploadId, PartNumber, Body, ChecksumSHA256):
        digest = base64.b64encode(hashlib.sha256(Body).digest()).decode()
        if digest != ChecksumSHA256:
            raise FakeS3Error("BadDigest", 400)
        self.uploads[UploadId]["parts"][PartNumber] = {
            "PartNumber": PartNumber, "Size": len(Body), "ETag": self._etag(Body),
            "ChecksumSHA256": digest, "data": Body,
        }
        return {"ETag": self._etag(Body)}

    def list_parts(self, Bucket, Key, UploadId, PartNumberMarker=0):
        all_parts = self.uploads[UploadId]["parts"]
        page = [dict(value) for number, value in sorted(all_parts.items()) if number > PartNumberMarker][:1000]
        for item in page:
            item.pop("data")
        return {"Parts": page, "IsTruncated": len(all_parts) > PartNumberMarker + len(page),
                "NextPartNumberMarker": page[-1]["PartNumber"] if page else PartNumberMarker}

    def complete_multipart_upload(self, Bucket, Key, UploadId, MultipartUpload, IfNoneMatch, ChecksumType):
        if IfNoneMatch != "*":
            raise AssertionError("Completion must prevent overwrites")
        assert ChecksumType == "COMPOSITE"
        if Key not in self.objects:
            parts = self.uploads[UploadId]["parts"]
            data = b"".join(parts[p["PartNumber"]]["data"] for p in MultipartUpload["Parts"])
            self.objects[Key] = data
            del self.uploads[UploadId]
        if self.fail_after_complete:
            self.fail_after_complete = False
            raise TimeoutError("response lost after object commit")
        return {"ETag": self._etag(self.objects[Key])}

    def generate_presigned_url(self, operation, Params, ExpiresIn, HttpMethod):
        self.presigns.append((operation, Params, ExpiresIn, HttpMethod))
        return f'https://object.example/{Params["Key"]}?signed=1'

    def delete_object(self, Bucket, Key):
        self.objects.pop(Key, None)

    def abort_multipart_upload(self, Bucket, Key, UploadId):
        self.uploads.pop(UploadId, None)

    def list_objects_v2(self, Bucket, Prefix, **kwargs):
        keys = [key for key in self.objects if key.startswith(Prefix)]
        return {"Contents": [{"Key": key, "Size": len(self.objects[key])} for key in keys], "IsTruncated": False}


def test_s3_presigned_multipart_checksums_and_ambiguous_completion(monkeypatch):
    monkeypatch.setenv("S3_VERIFY_MODE", "sync")
    fake = FakeS3()
    backend = S3CompatibleStorage(client=fake, bucket="test")
    first = b"a" * (5 * 1024 * 1024)
    last = b"z"
    body = first + last
    session = UploadSession.create("large.bin", len(body), len(first), 2,
                                   hashlib.sha256(body).hexdigest(), storage=backend)
    for index, data in [(1, last), (0, first)]:
        sha = hashlib.sha256(data).hexdigest()
        grant = session.presign_chunk(index, sha)
        assert grant["method"] == "PUT"
        assert grant["headers"]["x-amz-checksum-sha256"] == base64.b64encode(bytes.fromhex(sha)).decode()
        fake.upload_part(Bucket="test", Key=backend.data_key(session.meta), UploadId=session.meta["s3UploadId"],
                         PartNumber=index + 1, Body=data, ChecksumSHA256=grant["headers"]["x-amz-checksum-sha256"])
    fresh = UploadSession.get(session.upload_id, storage=backend)
    assert fresh.received == [0, 1]
    fake.fail_after_complete = True
    assert fresh.complete()["status"] == "complete"
    assert backend.get(session.upload_id)["status"] == "complete"
    assert backend.get(session.upload_id)["mergedSha256"] == hashlib.sha256(body).hexdigest()
    assert fake.objects[backend.data_key(session.meta)] == body
    assert fresh.create_share()["downloadUrl"].startswith("/api/files/")
    assert UploadSession.get(session.upload_id, storage=backend).complete()["status"] == "complete"


def test_s3_rejects_too_small_parts_and_more_than_10000():
    backend = S3CompatibleStorage(client=FakeS3(), bucket="test")
    with pytest.raises(ValueError, match="at least 5 MiB"):
        UploadSession.create("bad.bin", 4 * 1024 * 1024, 2 * 1024 * 1024, 2,
                             "a" * 64, storage=backend)
    with pytest.raises(ValueError, match="10,000"):
        UploadSession.create("too-many.bin", 10001 * 5 * 1024 * 1024, 5 * 1024 * 1024,
                             10001, "a" * 64, storage=backend)


def test_s3_deferred_worker_detects_wrong_whole_file_hash(monkeypatch):
    monkeypatch.setenv("S3_VERIFY_MODE", "deferred")
    fake = FakeS3()
    backend = S3CompatibleStorage(client=fake, bucket="test")
    data = b"the uploaded bytes"
    session = UploadSession.create("wrong.txt", len(data), 1024, 1, "0" * 64, storage=backend)
    digest = hashlib.sha256(data).hexdigest()
    grant = session.presign_chunk(0, digest)
    fake.upload_part(Bucket="test", Key=backend.data_key(session.meta), UploadId=session.meta["s3UploadId"],
                     PartNumber=1, Body=data, ChecksumSHA256=grant["headers"]["x-amz-checksum-sha256"])
    assert session.complete()["status"] == "verifying"
    _, result = backend.verify(session.upload_id)
    assert result["status"] == "checksum_failed"
    assert backend.get(session.upload_id)["status"] == "checksum_failed"
    assert backend.data_key(session.meta) not in fake.objects


def test_s3_scheduled_worker_verifies_pending_upload(monkeypatch):
    from app.storage import verify as worker
    monkeypatch.setenv("S3_VERIFY_MODE", "deferred")
    backend = S3CompatibleStorage(client=FakeS3(), bucket="test")
    monkeypatch.setattr(worker, "get_storage_backend", lambda: backend)
    data = b"verified in the scheduled worker"
    digest = hashlib.sha256(data).hexdigest()
    session = UploadSession.create("scheduled.txt", len(data), len(data), 1, digest, storage=backend)
    backend.save_chunk(session.meta, 0, data, digest)
    assert session.complete()["status"] == "verifying"
    assert worker.main(["--once"]) == 0
    assert backend.get(session.upload_id)["status"] == "complete"


def test_s3_api_direct_parts_deferred_verify_and_capability_download(monkeypatch):
    fake = FakeS3()
    backend = S3CompatibleStorage(client=fake, bucket="test")
    monkeypatch.setattr("app.session.get_storage_backend", lambda *args: backend)
    monkeypatch.setattr("app.server.get_storage_backend", lambda *args: backend)
    monkeypatch.setenv("S3_VERIFY_MODE", "deferred")
    first = b"x" * (5 * 1024 * 1024)
    second = b"y"
    body = first + second
    app.config["TESTING"] = True
    with app.test_client() as client:
        created = client.post("/api/uploads", json={"fileName": "direct.bin", "size": len(body),
                                                      "chunkSize": len(first), "totalChunks": 2})
        assert created.status_code == 201
        item = created.get_json()
        upload_id = item["uploadId"]
        headers = {"X-Upload-Token": item["uploadToken"]}
        for index, data in ((0, first), (1, second)):
            digest = hashlib.sha256(data).hexdigest()
            signed = client.post(f"/api/uploads/{upload_id}/chunks/{index}/presign",
                                 headers=headers, json={"sha256": digest})
            assert signed.status_code == 200
            fake.upload_part(Bucket="test", Key=backend.data_key(backend.get(upload_id)),
                             UploadId=backend.get(upload_id)["s3UploadId"], PartNumber=index + 1,
                             Body=data, ChecksumSHA256=signed.get_json()["headers"]["x-amz-checksum-sha256"])
        status = client.get(f"/api/uploads/{upload_id}", headers=headers)
        assert status.get_json()["received"] == [0, 1]
        complete = client.post(f"/api/uploads/{upload_id}/complete", headers=headers,
                               json={"fileSha256": hashlib.sha256(body).hexdigest()})
        assert complete.status_code == 202
        assert backend.verify(upload_id)[1]["status"] == "complete"
        ready = client.get(f"/api/uploads/{upload_id}", headers=headers).get_json()
        assert ready["status"] == "complete"
        assert ready["downloadUrl"].startswith(f"/api/files/{upload_id}?token=")
        assert client.get(f"/api/files/{upload_id}").status_code == 403
        assert client.get(ready["downloadUrl"]).status_code == 302
