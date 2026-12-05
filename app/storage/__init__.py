"""Pluggable storage backends. Local is safe for a single durable host; S3 is for serverless."""
import os
from .base import StorageBackend
from .local import LocalDiskStorage


def get_storage_backend(uploads_dir=None, files_dir=None):
    if uploads_dir is not None or files_dir is not None:
        return LocalDiskStorage(uploads_dir=uploads_dir, files_dir=files_dir)
    driver = os.environ.get("STORAGE_DRIVER", "local").lower()
    if driver == "local":
        if os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"):
            raise RuntimeError("Local storage is ephemeral on Vercel; configure STORAGE_DRIVER=s3.")
        return LocalDiskStorage()
    if driver == "s3":
        from .s3 import S3CompatibleStorage
        return S3CompatibleStorage()
    raise RuntimeError(f"Unsupported STORAGE_DRIVER: {driver}")


__all__ = ["StorageBackend", "LocalDiskStorage", "get_storage_backend"]
