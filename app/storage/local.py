"""Durable local storage with per-session file locks and atomic metadata writes."""
import fcntl
import hashlib
import json
import os
import shutil
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from werkzeug.utils import secure_filename
from .base import StorageBackend


def _utcnow():
    return datetime.now(timezone.utc).isoformat()


class LocalDiskStorage(StorageBackend):
    name = "local"
    _gc_guard = threading.Lock()
    _last_gc = 0.0

    def __init__(self, uploads_dir=None, files_dir=None):
        base = Path(os.environ.get("UPLOAD_STORAGE_DIR", Path(__file__).resolve().parents[2] / "storage"))
        self.uploads_dir = Path(uploads_dir) if uploads_dir is not None else base / "uploads"
        self.files_dir = Path(files_dir) if files_dir is not None else base / "files"

    def session_dir(self, upload_id):
        return self.uploads_dir / upload_id

    def chunks_dir(self, upload_id):
        return self.session_dir(upload_id) / "chunks"

    def chunk_path(self, upload_id, index):
        return self.chunks_dir(upload_id) / f"{index:06d}.part"

    def file_path(self, meta):
        name = secure_filename(meta["fileName"]) or "uploaded_file"
        return self.files_dir / f'{meta["uploadId"]}_{name}'

    @contextmanager
    def _locked(self, upload_id):
        # Keep locks outside session folders. A waiter must acquire the same
        # inode after deletion, without recreating the removed session folder.
        lock_dir = self.uploads_dir / ".locks"
        lock_dir.mkdir(parents=True, exist_ok=True)
        with open(lock_dir / f"{upload_id}.lock", "a+b") as lock_file:
            fcntl.flock(lock_file, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lock_file, fcntl.LOCK_UN)

    def _read(self, upload_id):
        path = self.session_dir(upload_id) / "meta.json"
        try:
            with path.open("r", encoding="utf-8") as file:
                return json.load(file)
        except FileNotFoundError:
            return None

    def _write(self, meta):
        folder = self.session_dir(meta["uploadId"])
        folder.mkdir(parents=True, exist_ok=True)
        temp = folder / f"meta.{uuid.uuid4().hex}.tmp"
        try:
            with temp.open("w", encoding="utf-8") as file:
                json.dump(meta, file, separators=(",", ":"))
                file.flush()
                os.fsync(file.fileno())
            os.replace(temp, folder / "meta.json")
        finally:
            temp.unlink(missing_ok=True)

    def create(self, meta):
        folder = self.session_dir(meta["uploadId"])
        folder.mkdir(parents=True, exist_ok=False)
        self.chunks_dir(meta["uploadId"]).mkdir()
        self.files_dir.mkdir(parents=True, exist_ok=True)
        self._write(meta)
        self._maybe_gc()
        return meta

    def get(self, upload_id):
        return self._read(upload_id)

    def mutate(self, upload_id, change):
        if not (self.session_dir(upload_id) / "meta.json").exists():
            return None
        with self._locked(upload_id):
            meta = self._read(upload_id)
            if meta is None:
                return None
            change(meta)
            meta["updatedAt"] = _utcnow()
            self._write(meta)
            return meta

    def received(self, meta):
        return list(meta.get("received", []))

    def save_chunk(self, meta, index, data, sha256):
        upload_id = meta["uploadId"]
        def change(current):
            if current.get("status") == "complete":
                raise ValueError("Upload session is already complete.")
            folder = self.chunks_dir(upload_id)
            folder.mkdir(parents=True, exist_ok=True)
            temp = folder / f"{index:06d}.{uuid.uuid4().hex}.tmp"
            try:
                with temp.open("wb") as file:
                    file.write(data)
                    file.flush()
                    os.fsync(file.fileno())
                os.replace(temp, self.chunk_path(upload_id, index))
            finally:
                temp.unlink(missing_ok=True)
            current.setdefault("chunkSha256", {})[str(index)] = sha256
            received = set(current.get("received", []))
            received.add(index)
            current["received"] = sorted(received)
            current["status"] = "uploading"
        return self.mutate(upload_id, change)

    def complete(self, meta, expected_sha256):
        upload_id = meta["uploadId"]
        outcome = {}
        def change(current):
            if current.get("status") == "complete":
                outcome.update(status="complete", sha256=current["mergedSha256"], filePath=str(self.file_path(current)))
                return
            received = set(current.get("received", []))
            missing = [i for i in range(current["totalChunks"]) if i not in received]
            if missing:
                raise ValueError(f"Cannot complete upload: missing chunks {missing[:10]}...")
            self.files_dir.mkdir(parents=True, exist_ok=True)
            dest = self.file_path(current)
            temp = self.files_dir / f".{upload_id}.{uuid.uuid4().hex}.tmp"
            hasher = hashlib.sha256()
            try:
                with temp.open("wb") as target:
                    for i in range(current["totalChunks"]):
                        with self.chunk_path(upload_id, i).open("rb") as source:
                            while block := source.read(1024 * 1024):
                                target.write(block)
                                hasher.update(block)
                    target.flush()
                    os.fsync(target.fileno())
                actual = hasher.hexdigest()
                current["fileSha256"] = expected_sha256
                current["mergedSha256"] = actual
                if actual != expected_sha256:
                    current["status"] = "checksum_failed"
                    outcome.update(status="checksum_failed", expectedSha256=expected_sha256, actualSha256=actual)
                    return
                os.replace(temp, dest)
                current["status"] = "complete"
                current["completedAt"] = _utcnow()
                outcome.update(status="complete", sha256=actual, filePath=str(dest))
            finally:
                temp.unlink(missing_ok=True)
        saved = self.mutate(upload_id, change)
        if saved is None:
            raise ValueError("Upload session not found.")
        if outcome.get("status") == "complete":
            # A completed file is authoritative. Removing parts avoids doubled storage.
            shutil.rmtree(self.chunks_dir(upload_id), ignore_errors=True)
        return saved, outcome

    def delete(self, upload_id):
        folder = self.session_dir(upload_id)
        if not folder.exists():
            return False
        with self._locked(upload_id):
            if not folder.exists():
                return False
            meta = self._read(upload_id)
            shutil.rmtree(folder)
            if meta:
                self.file_path(meta).unlink(missing_ok=True)
            return True

    def list_all(self):
        if not self.uploads_dir.exists():
            return []
        rows = []
        for path in self.uploads_dir.glob("*/meta.json"):
            try:
                with path.open("r", encoding="utf-8") as file:
                    meta = json.load(file)
                meta["storageUsed"] = sum(p.stat().st_size for p in path.parent.rglob("*") if p.is_file())
                rows.append(meta)
            except (OSError, ValueError, KeyError):
                continue
        return sorted(rows, key=lambda item: item.get("createdAt", ""), reverse=True)

    def summary(self):
        total = count = 0
        for folder in (self.uploads_dir, self.files_dir):
            if folder.exists():
                for path in folder.rglob("*"):
                    if path.is_file() and ".locks" not in path.relative_to(folder).parts:
                        total += path.stat().st_size
                        count += 1
        return {"totalBytes": total, "totalMB": round(total / 1048576, 2), "fileCount": count}

    def gc_abandoned(self, ttl_seconds):
        cutoff = datetime.now(timezone.utc).timestamp() - ttl_seconds
        deleted = 0
        for meta in self.list_all():
            if meta.get("status") == "complete":
                continue
            try:
                stamp = datetime.fromisoformat(meta.get("updatedAt", "")).timestamp()
            except ValueError:
                continue
            if stamp < cutoff and self.delete(meta["uploadId"]):
                deleted += 1
        return deleted

    def _maybe_gc(self):
        ttl = int(os.environ.get("UPLOAD_SESSION_TTL_HOURS", "168")) * 3600
        if ttl <= 0:
            return
        with self._gc_guard:
            now = time.monotonic()
            if now - self._last_gc < 300:
                return
            type(self)._last_gc = now
        self.gc_abandoned(ttl)
