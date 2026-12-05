"""HTTP flow test: interrupt, resume, merge, and capability-protected download."""
import hashlib
from app.server import app
from app.session import DEFAULT_CHUNK_SIZE


def test_static_assets_and_resume_flow(tmp_path, monkeypatch):
    monkeypatch.setenv("UPLOAD_STORAGE_DIR", str(tmp_path))
    monkeypatch.setenv("STORAGE_DRIVER", "local")
    monkeypatch.delenv("VERCEL", raising=False)
    app.config["TESTING"] = True
    chunks = [b"A" * DEFAULT_CHUNK_SIZE, b"B" * DEFAULT_CHUNK_SIZE, b"C" * 17]
    content = b"".join(chunks)
    with app.test_client() as client:
        assert client.get("/").status_code == 200
        for path in ("css/style.css", "js/uploader.js", "js/hash.js", "js/store.js", "js/app.js"):
            assert client.get(f"/static/{path}").status_code == 200
        response = client.post("/api/uploads", json={
            "fileName": "resumed.bin", "size": len(content), "chunkSize": DEFAULT_CHUNK_SIZE,
            "totalChunks": 3, "fileSha256": hashlib.sha256(content).hexdigest(),
        })
        assert response.status_code == 201
        item = response.get_json()
        upload_id = item["uploadId"]
        headers = {"X-Upload-Token": item["uploadToken"]}
        part = lambda index, data: client.put(
            f"/api/uploads/{upload_id}/chunks/{index}", data=data,
            headers={**headers, "X-Chunk-SHA256": hashlib.sha256(data).hexdigest()},
        )
        assert part(0, chunks[0]).status_code == 200
        assert client.get(f"/api/uploads/{upload_id}", headers=headers).get_json()["received"] == [0]
        assert part(2, chunks[2]).status_code == 200
        assert part(1, chunks[1]).status_code == 200
        assert part(0, chunks[0]).status_code == 200
        completed = client.post(f"/api/uploads/{upload_id}/complete", headers=headers)
        assert completed.status_code == 200
        assert client.get(completed.get_json()["downloadUrl"]).data == content
        assert client.delete(f"/api/uploads/{upload_id}", headers=headers).status_code == 200
