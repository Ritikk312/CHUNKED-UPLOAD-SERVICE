#!/usr/bin/env python3
"""Run the upload API locally or as a WSGI application."""
import os
from app.server import app
from app.storage import get_storage_backend


if __name__ == "__main__":
    backend = get_storage_backend()
    if backend.name == "local":
        backend.uploads_dir.mkdir(parents=True, exist_ok=True)
        backend.files_dir.mkdir(parents=True, exist_ok=True)
    port = int(os.environ.get("PORT", "5050"))
    print(f"Starting upload service on http://0.0.0.0:{port} ({backend.name} storage)")
    app.run(host="0.0.0.0", port=port, debug=os.environ.get("FLASK_DEBUG") == "1")
