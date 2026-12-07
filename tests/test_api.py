"""Security and resilience checks through the public Flask API."""
import hashlib
import os
import pytest
from app.server import app, LEGACY_PREVIEW_HOST, PUBLIC_ORIGIN
from app.session import UploadSession


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_STORAGE_DIR", str(tmp_path))
    monkeypatch.setenv("ADMIN_TOKEN", "a-real-admin-token-for-tests")
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.delenv("VERCEL_ENV", raising=False)
    monkeypatch.setenv("STORAGE_DRIVER", "local")
    app.config["TESTING"] = True
    with app.test_client() as client:
        yield client


def _create(client, content, chunk_size=1024, **extra):
    response = client.post("/api/uploads", json={
        "fileName": "demo.txt", "size": len(content), "chunkSize": chunk_size,
        "totalChunks": (len(content) + chunk_size - 1) // chunk_size, **extra,
    })
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def _put(client, item, index, data, sha=None):
    return client.put(f'/api/uploads/{item["uploadId"]}/chunks/{index}', data=data,
                      headers={"X-Upload-Token": item["uploadToken"],
                               "X-Chunk-SHA256": sha or hashlib.sha256(data).hexdigest()})


def test_upload_auth_integrity_share_and_cleanup(client, tmp_path):
    content = b"a secure resumable upload"
    item = _create(client, content, fileSha256=hashlib.sha256(content).hexdigest())
    upload_id = item["uploadId"]
    assert item["storageMode"] == "local"
    assert client.get(f"/api/uploads/{upload_id}").status_code == 401
    assert client.get(f"/api/uploads/{upload_id}", headers={"X-Upload-Token": "wrong"}).status_code == 401
    assert _put(client, item, 0, content, "0" * 64).status_code == 409
    assert _put(client, item, 0, content).status_code == 200
    status = client.get(f"/api/uploads/{upload_id}", headers={"X-Upload-Token": item["uploadToken"]})
    assert status.get_json()["received"] == [0]

    complete = client.post(f"/api/uploads/{upload_id}/complete", headers={"X-Upload-Token": item["uploadToken"]})
    assert complete.status_code == 200
    assert complete.get_json()["sha256"] == hashlib.sha256(content).hexdigest()
    repeat = client.post(f"/api/uploads/{upload_id}/complete", headers={"X-Upload-Token": item["uploadToken"]})
    assert repeat.status_code == 200
    assert repeat.get_json()["downloadUrl"] == complete.get_json()["downloadUrl"]
    assert not (tmp_path / "uploads" / upload_id / "chunks").exists()

    assert client.get(f"/api/files/{upload_id}").status_code == 403
    assert client.get(complete.get_json()["downloadUrl"]).data == content
    updated = client.put(f"/api/uploads/{upload_id}/share", json={"expiresInSeconds": 3600},
                         headers={"X-Upload-Token": item["uploadToken"]})
    assert updated.status_code == 200
    assert updated.get_json()["downloadUrl"] == complete.get_json()["downloadUrl"]
    assert updated.get_json()["expiresAt"] is not None
    assert client.get(updated.get_json()["downloadUrl"]).data == content
    share = client.post(f"/api/uploads/{upload_id}/share", json={"maxDownloads": 1, "expiresInSeconds": 3600},
                        headers={"X-Upload-Token": item["uploadToken"]})
    assert share.status_code == 200
    assert client.get(share.get_json()["downloadUrl"]).status_code == 200
    assert client.get(share.get_json()["downloadUrl"]).status_code == 403
    assert client.get(complete.get_json()["downloadUrl"]).status_code == 403

    assert client.get("/api/admin/uploads", headers={"X-Role": "admin"}).status_code == 401
    admin = {"Authorization": "Bearer a-real-admin-token-for-tests"}
    assert client.get("/api/admin/auth", headers=admin).get_json()["authenticated"] is True
    inventory = client.get("/api/admin/uploads", headers=admin).get_json()
    assert inventory["uploads"][0]["uploadId"] == upload_id
    assert "uploadTokenHash" not in inventory["uploads"][0]
    assert "token" not in inventory["uploads"][0]["share"]
    assert client.delete(f"/api/admin/uploads/{upload_id}", headers=admin).status_code == 200


def test_fast_start_hash_and_session_chaos_isolation(client, monkeypatch):
    first_data = b"A" * 100
    second_data = b"B" * 100
    first = _create(client, first_data)
    second = _create(client, second_data)
    headers = {"X-Upload-Token": first["uploadToken"]}
    changed = client.put(f'/api/uploads/{first["uploadId"]}/chaos',
                         json={"corruptRate": 50, "killAtPercent": 100}, headers=headers)
    assert changed.status_code == 200
    monkeypatch.setattr("app.server.random.uniform", lambda a, b: 0)
    assert _put(client, first, 0, first_data).status_code == 503
    assert _put(client, first, 0, first_data).status_code == 409
    assert _put(client, second, 0, second_data).status_code == 200
    client.put(f'/api/uploads/{first["uploadId"]}/chaos', json={}, headers=headers)
    assert _put(client, first, 0, first_data).status_code == 200
    assert client.post(f'/api/uploads/{first["uploadId"]}/complete',
                       json={"fileSha256": hashlib.sha256(first_data).hexdigest()}, headers=headers).status_code == 200
    assert client.post(f'/api/uploads/{second["uploadId"]}/complete',
                       json={"fileSha256": hashlib.sha256(second_data).hexdigest()},
                       headers={"X-Upload-Token": second["uploadToken"]}).status_code == 200


def test_proxy_limit_and_health(client, monkeypatch):
    monkeypatch.setenv("MAX_PROXY_CHUNK_BYTES", "10")
    payload = b"x" * 20
    item = _create(client, payload)
    assert _put(client, item, 0, payload).status_code == 413
    health = client.get("/api/health").get_json()
    assert health["storageMode"] == "local"
    assert health["maxProxyChunkBytes"] == 10


def test_admin_unconfigured_fails_closed(client, monkeypatch):
    monkeypatch.delenv("ADMIN_TOKEN")
    assert client.get("/api/admin/uploads", headers={"X-Role": "admin"}).status_code == 503
    assert client.get("/api/admin/auth", headers={"Authorization": "Bearer anything"}).status_code == 503


def test_legacy_preview_opens_public_site_and_share_links(client):
    preview = f"https://{LEGACY_PREVIEW_HOST}"
    assert client.get("/", base_url=preview).location == PUBLIC_ORIGIN + "/"
    assert client.get("/share/u_12345678?token=example", base_url=preview).location == (
        PUBLIC_ORIGIN + "/share/u_12345678?token=example")
    assert client.get("/api/files/u_12345678?token=example", base_url=preview).location == (
        PUBLIC_ORIGIN + "/api/files/u_12345678?token=example")
    assert client.get("/api/health", base_url=preview).status_code == 200
    assert client.get("/", base_url=PUBLIC_ORIGIN).status_code == 200
