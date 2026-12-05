"""Storage contract for upload data and durable session metadata."""
from abc import ABC, abstractmethod


class StorageBackend(ABC):
    name = "unknown"

    @abstractmethod
    def create(self, meta): ...

    @abstractmethod
    def get(self, upload_id): ...

    @abstractmethod
    def mutate(self, upload_id, change): ...

    @abstractmethod
    def received(self, meta): ...

    @abstractmethod
    def save_chunk(self, meta, index, data, sha256): ...

    @abstractmethod
    def complete(self, meta, expected_sha256): ...

    @abstractmethod
    def delete(self, upload_id): ...

    @abstractmethod
    def list_all(self): ...

    @abstractmethod
    def summary(self): ...

    def presign(self, meta, index, sha256):
        raise NotImplementedError("Direct multipart uploads require STORAGE_DRIVER=s3.")
