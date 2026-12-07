"""Upload lifecycle and capability tokens, independent of the storage driver."""
import hashlib
import hmac
import math
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from werkzeug.utils import secure_filename
from app.storage import get_storage_backend

DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024
MAX_FILE_SIZE = None
BASE_STORAGE_DIR = Path(os.environ.get("UPLOAD_STORAGE_DIR", Path(__file__).resolve().parent.parent / "storage"))
UPLOADS_DIR = BASE_STORAGE_DIR / "uploads"
FILES_DIR = BASE_STORAGE_DIR / "files"
ID_PATTERN = re.compile(r"u_[0-9a-f]{8}(?:[0-9a-f]{24})?\Z")
SHA_PATTERN = re.compile(r"[0-9a-fA-F]{64}\Z")
DEFAULT_CHAOS = {"failRate": 0, "killAtPercent": 0, "latencyMs": 0, "jitterMs": 0, "corruptRate": 0}


def utcnow():
    return datetime.now(timezone.utc).isoformat()


def valid_upload_id(upload_id):
    return isinstance(upload_id, str) and bool(ID_PATTERN.fullmatch(upload_id))


def validate_chaos_profile(profile):
    if profile is None:
        return DEFAULT_CHAOS.copy()
    if not isinstance(profile, dict):
        raise ValueError("chaosProfile must be an object.")
    result = DEFAULT_CHAOS.copy()
    limits = {"failRate": 50, "killAtPercent": 100, "latencyMs": 10000, "jitterMs": 5000, "corruptRate": 50}
    for key, value in profile.items():
        if key not in limits:
            raise ValueError(f"Unknown chaos setting: {key}.")
        if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > limits[key]:
            raise ValueError(f"{key} must be an integer between 0 and {limits[key]}.")
        result[key] = value
    return result


class UploadSession:
    def __init__(self, meta_dict, uploads_dir=None, files_dir=None, storage=None):
        self.meta = meta_dict
        self.storage = storage or get_storage_backend(uploads_dir, files_dir)
        self.uploads_dir = getattr(self.storage, "uploads_dir", None)
        self.files_dir = getattr(self.storage, "files_dir", None)
        self.created_upload_token = None

    @property
    def upload_id(self): return self.meta["uploadId"]
    @property
    def file_name(self): return self.meta["fileName"]
    @property
    def original_file_name(self): return self.meta.get("originalFileName", self.file_name)
    @property
    def size(self): return self.meta["size"]
    @property
    def chunk_size(self): return self.meta["chunkSize"]
    @property
    def total_chunks(self): return self.meta["totalChunks"]
    @property
    def file_sha256(self): return self.meta.get("fileSha256", "")
    @property
    def status(self): return self.meta.get("status", "uploading")
    @status.setter
    def status(self, value): self.meta["status"] = value
    @property
    def received(self): return self.storage.received(self.meta)
    @property
    def session_dir(self): return self.storage.session_dir(self.upload_id)
    @property
    def chunks_dir(self): return self.storage.chunks_dir(self.upload_id)
    @property
    def meta_path(self): return self.session_dir / "meta.json"
    @property
    def merged_file_path(self): return self.storage.file_path(self.meta)

    def chunk_file_path(self, index):
        return self.storage.chunk_path(self.upload_id, index)

    @staticmethod
    def validate_creation_params(file_name, size, chunk_size, total_chunks, file_sha256, storage_mode="local"):
        if not isinstance(file_name, str) or not file_name.strip():
            raise ValueError("File name is required and cannot be empty.")
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            raise ValueError("File size must be greater than 0 bytes.")
        if MAX_FILE_SIZE is not None and size > MAX_FILE_SIZE:
            raise ValueError("File size exceeds maximum allowed limit.")
        if isinstance(chunk_size, bool) or not isinstance(chunk_size, int) or chunk_size <= 0:
            raise ValueError("Chunk size must be a positive integer.")
        if total_chunks != math.ceil(size / chunk_size):
            raise ValueError(f"totalChunks ({total_chunks}) does not match expected chunk count ({math.ceil(size / chunk_size)}) for size {size} and chunkSize {chunk_size}.")
        if file_sha256 and (not isinstance(file_sha256, str) or not SHA_PATTERN.fullmatch(file_sha256)):
            raise ValueError("fileSha256 must be a valid 64-character hexadecimal SHA-256 string.")
        if storage_mode == "s3":
            if total_chunks > 10000:
                raise ValueError("S3 multipart uploads support at most 10,000 parts; increase chunkSize.")
            if total_chunks > 1 and chunk_size < 5 * 1024 * 1024:
                raise ValueError("S3 multipart parts must be at least 5 MiB except the last part.")
            if chunk_size > 5 * 1024 * 1024 * 1024:
                raise ValueError("S3 multipart parts cannot exceed 5 GiB.")

    @classmethod
    def create(cls, file_name, size, chunk_size=DEFAULT_CHUNK_SIZE, total_chunks=None, file_sha256="", uploads_dir=None, files_dir=None, chaos_profile=None, encrypted=False, storage=None):
        backend = storage or get_storage_backend(uploads_dir, files_dir)
        if total_chunks is None and isinstance(size, int) and isinstance(chunk_size, int) and chunk_size > 0:
            total_chunks = math.ceil(size / chunk_size)
        cls.validate_creation_params(file_name, size, chunk_size, total_chunks, file_sha256, backend.name)
        if not isinstance(encrypted, bool):
            raise ValueError("encrypted must be a boolean.")
        chaos = validate_chaos_profile(chaos_profile)
        token = secrets.token_urlsafe(32)
        now = utcnow()
        meta = {
            "uploadId": f"u_{uuid.uuid4().hex}", "fileName": secure_filename(file_name) or "uploaded_file",
            "originalFileName": file_name, "size": size, "chunkSize": chunk_size,
            "totalChunks": total_chunks, "fileSha256": file_sha256.lower() if file_sha256 else "",
            "received": [], "status": "uploading", "createdAt": now, "updatedAt": now,
            "uploadTokenHash": hashlib.sha256(token.encode()).hexdigest(),
            "chaosProfile": chaos, "chaosKilled": False,
            "encrypted": encrypted,
            "share": None,
        }
        backend.create(meta)
        session = cls(meta, storage=backend)
        session.created_upload_token = token
        return session

    @classmethod
    def get(cls, upload_id, uploads_dir=None, files_dir=None, storage=None):
        if not valid_upload_id(upload_id):
            return None
        backend = storage or get_storage_backend(uploads_dir, files_dir)
        meta = backend.get(upload_id)
        return cls(meta, storage=backend) if meta else None

    def verify_upload_token(self, token):
        if not token or not isinstance(token, str):
            return False
        expected = self.meta.get("uploadTokenHash")
        return bool(expected) and hmac.compare_digest(hashlib.sha256(token.encode()).hexdigest(), expected)

    def save_meta(self):
        snapshot = dict(self.meta)
        saved = self.storage.mutate(self.upload_id, lambda current: current.update(snapshot))
        if saved:
            self.meta = saved

    def sync_received_chunks(self):
        received = self.storage.received(self.meta)
        self.meta["received"] = received
        return received

    def _validate_index(self, index):
        if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index >= self.total_chunks:
            raise IndexError(f"Chunk index {index} out of bounds (0 to {self.total_chunks - 1}).")

    def _expected_chunk_size(self, index):
        return min(self.chunk_size, self.size - index * self.chunk_size)

    def save_chunk(self, index, chunk_bytes, expected_sha256=None):
        self._validate_index(index)
        if self.status == "complete":
            raise ValueError("Upload session is already complete.")
        if len(chunk_bytes) != self._expected_chunk_size(index):
            raise ValueError(f"Invalid chunk size for chunk {index}: received {len(chunk_bytes)} bytes, expected {self._expected_chunk_size(index)} bytes.")
        actual = hashlib.sha256(chunk_bytes).hexdigest()
        if expected_sha256 and (not isinstance(expected_sha256, str) or actual != expected_sha256.lower().strip()):
            raise ValueError(f"Chunk SHA-256 mismatch for chunk {index}: expected {expected_sha256}, got {actual}")
        self.meta = self.storage.save_chunk(self.meta, index, chunk_bytes, actual)
        return True

    def presign_chunk(self, index, expected_sha256):
        self._validate_index(index)
        if not isinstance(expected_sha256, str) or not SHA_PATTERN.fullmatch(expected_sha256):
            raise ValueError("sha256 must be a valid 64-character hexadecimal SHA-256 string.")
        return self.storage.presign(self.meta, index, expected_sha256.lower())

    def complete(self, file_sha256=None):
        if file_sha256 and (not isinstance(file_sha256, str) or not SHA_PATTERN.fullmatch(file_sha256)):
            raise ValueError("fileSha256 must be a valid 64-character hexadecimal SHA-256 string.")
        expected = (file_sha256 or self.file_sha256 or "").lower()
        if not expected:
            raise ValueError("fileSha256 is required to complete the upload.")
        if self.file_sha256 and expected != self.file_sha256:
            raise ValueError("fileSha256 does not match the hash declared at upload creation.")
        self.meta, outcome = self.storage.complete(self.meta, expected)
        return outcome

    @property
    def chaos_profile(self):
        return {**DEFAULT_CHAOS, **self.meta.get("chaosProfile", {})}

    def set_chaos_profile(self, profile):
        updated = validate_chaos_profile(profile)
        def change(current):
            current["chaosProfile"] = updated
            current["chaosKilled"] = False
        self.meta = self.storage.mutate(self.upload_id, change)
        return updated

    def claim_chaos_kill(self, index):
        if not self.chaos_profile["killAtPercent"]:
            return False
        claimed = False
        def change(current):
            nonlocal claimed
            claimed = False
            threshold = current.get("chaosProfile", {}).get("killAtPercent", 0)
            progress = int(((index + 1) / current["totalChunks"]) * 100)
            if threshold and progress >= threshold and not current.get("chaosKilled"):
                current["chaosKilled"] = True
                claimed = True
        self.meta = self.storage.mutate(self.upload_id, change)
        return claimed

    def create_share(self, expires_in_seconds=None, max_downloads=None):
        if self.status != "complete":
            raise ValueError("Upload must be complete before sharing.")
        if expires_in_seconds is not None and (isinstance(expires_in_seconds, bool) or not isinstance(expires_in_seconds, int) or expires_in_seconds < 60 or expires_in_seconds > 365 * 86400):
            raise ValueError("expiresInSeconds must be between 60 and 31,536,000.")
        if max_downloads is not None and (isinstance(max_downloads, bool) or not isinstance(max_downloads, int) or max_downloads < 1 or max_downloads > 1000000):
            raise ValueError("maxDownloads must be between 1 and 1,000,000.")
        token = secrets.token_urlsafe(32)
        expiry = (datetime.now(timezone.utc) + timedelta(seconds=expires_in_seconds)).isoformat() if expires_in_seconds else None
        def change(current):
            if current.get("status") != "complete":
                raise ValueError("Upload must be complete before sharing.")
            current["share"] = {"token": token, "expiresAt": expiry, "maxDownloads": max_downloads, "downloads": 0}
        self.meta = self.storage.mutate(self.upload_id, change)
        return self.share_info()

    def update_share_expiry(self, expires_in_seconds=None):
        if self.status != "complete":
            raise ValueError("Upload must be complete before sharing.")
        if expires_in_seconds is not None and (isinstance(expires_in_seconds, bool) or not isinstance(expires_in_seconds, int) or expires_in_seconds < 60 or expires_in_seconds > 365 * 86400):
            raise ValueError("expiresInSeconds must be between 60 and 31,536,000.")
        expiry = (datetime.now(timezone.utc) + timedelta(seconds=expires_in_seconds)).isoformat() if expires_in_seconds else None
        def change(current):
            if current.get("status") != "complete" or not current.get("share"):
                raise ValueError("Upload must be complete before sharing.")
            current["share"]["expiresAt"] = expiry
        self.meta = self.storage.mutate(self.upload_id, change)
        return self.share_info()

    def ensure_share(self):
        if self.meta.get("share"):
            return self.share_info()
        token = secrets.token_urlsafe(32)
        def change(current):
            if current.get("status") != "complete":
                raise ValueError("Upload must be complete before sharing.")
            if not current.get("share"):
                current["share"] = {"token": token, "expiresAt": None, "maxDownloads": None, "downloads": 0}
        self.meta = self.storage.mutate(self.upload_id, change)
        return self.share_info()

    def share_info(self):
        share = self.meta.get("share") or {}
        token = share.get("token")
        return {"shareToken": token, "downloadUrl": f"/api/files/{self.upload_id}?token={token}" if token else None,
                "expiresAt": share.get("expiresAt"), "maxDownloads": share.get("maxDownloads"), "downloads": share.get("downloads", 0)}

    def authorize_download(self, token):
        snapshot = self.meta.get("share") or {}
        if not token or not snapshot.get("token") or not hmac.compare_digest(token, snapshot["token"]):
            return False
        allowed = False
        def change(current):
            nonlocal allowed
            allowed = False
            share = current.get("share")
            if current.get("status") != "complete" or not share or not token:
                return
            if not hmac.compare_digest(token, share["token"]):
                return
            expiry = share.get("expiresAt")
            if expiry and datetime.fromisoformat(expiry) <= datetime.now(timezone.utc):
                return
            maximum = share.get("maxDownloads")
            if maximum is not None and share.get("downloads", 0) >= maximum:
                return
            share["downloads"] = share.get("downloads", 0) + 1
            allowed = True
        self.meta = self.storage.mutate(self.upload_id, change)
        return allowed

    @classmethod
    def list_all(cls, uploads_dir=None, files_dir=None, storage=None):
        return (storage or get_storage_backend(uploads_dir, files_dir)).list_all()

    @classmethod
    def delete(cls, upload_id, uploads_dir=None, files_dir=None, storage=None):
        if not valid_upload_id(upload_id):
            return False
        return (storage or get_storage_backend(uploads_dir, files_dir)).delete(upload_id)

    @classmethod
    def get_storage_summary(cls, uploads_dir=None, files_dir=None, storage=None):
        return (storage or get_storage_backend(uploads_dir, files_dir)).summary()
