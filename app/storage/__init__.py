"""Pluggable local, S3, and Vercel Blob storage backends."""
import os
from .base import StorageBackend
from .local import LocalDiskStorage


def get_storage_backend(uploads_dir=None, files_dir=None):
    if uploads_dir is not None or files_dir is not None:
        return LocalDiskStorage(uploads_dir=uploads_dir, files_dir=files_dir)
    driver = (os.environ.get("STORAGE_DRIVER") or
              ("blob" if (os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"))
               and os.environ.get("BLOB_READ_WRITE_TOKEN") else "local")).lower()
    if driver == "local":
        if os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"):
            raise RuntimeError("Local storage is ephemeral on Vercel; connect a Blob store or configure STORAGE_DRIVER=s3.")
        return LocalDiskStorage()
    if driver == "s3":
        from .s3 import S3CompatibleStorage
        return S3CompatibleStorage()
    if driver == "blob":
        from .blob import VercelBlobStorage
        return VercelBlobStorage()
    raise RuntimeError(f"Unsupported STORAGE_DRIVER: {driver}")


__all__ = ["StorageBackend", "LocalDiskStorage", "get_storage_backend"]
