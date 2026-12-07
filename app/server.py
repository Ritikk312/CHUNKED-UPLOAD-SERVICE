"""Flask API for resumable, authenticated uploads."""
import hmac
import mimetypes
import os
import random
import time
from urllib.parse import quote
from flask import Flask, Response, abort, jsonify, redirect, render_template, request, send_from_directory
from werkzeug.http import dump_options_header
from werkzeug.utils import secure_filename
from vercel.blob.errors import BlobError, BlobStoreSuspendedError
from app.session import UploadSession
from app.storage import get_storage_backend

app = Flask(__name__, template_folder="templates", static_folder="static")

LEGACY_PREVIEW_HOST = "chunked-upload-service-git-feat-relay-uploa-6e4c2b-team-payback.vercel.app"
PUBLIC_ORIGIN = "https://chunked-upload-service.vercel.app"


@app.before_request
def redirect_legacy_preview():
    """Keep upload history and new share links on the public app origin."""
    if request.method not in ("GET", "HEAD") or request.host.split(":", 1)[0].lower() != LEGACY_PREVIEW_HOST:
        return None
    if request.path == "/" or request.path.startswith(("/share/", "/api/files/")):
        return redirect(PUBLIC_ORIGIN + request.full_path.rstrip("?"), code=302)
    return None


def _api_error(message, status):
    return jsonify({"error": message}), status


@app.errorhandler(BlobError)
def blob_storage_error(error):
    # A suspended store cannot recover through HTTP retries. Keep provider
    # details out of the response, but give the uploader an actionable status.
    if isinstance(error, BlobStoreSuspendedError) or "quota exceeded" in str(error).lower():
        return _api_error("Upload storage has reached its plan limit and is unavailable. Increase storage capacity or wait for the provider's usage reset.", 507)
    app.logger.exception("Vercel Blob request failed", exc_info=error)
    return _api_error("Upload storage is temporarily unavailable.", 503)


@app.after_request
def add_response_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "private, no-store"
    origin = request.headers.get("Origin")
    allowed = {item.strip() for item in os.environ.get("CORS_ALLOWED_ORIGINS", "").split(",") if item.strip()}
    if origin and origin in allowed:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Vary"] = "Origin"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Chunk-SHA256, X-Upload-Token"
    return response


@app.route("/api/<path:path>", methods=["OPTIONS"])
def handle_options(path):
    return "", 204


def _bearer_token():
    auth = request.headers.get("Authorization", "")
    return auth[7:] if auth.startswith("Bearer ") else None


def _admin_authorized():
    expected = os.environ.get("ADMIN_TOKEN", "")
    supplied = _bearer_token()
    return bool(expected and supplied) and hmac.compare_digest(supplied, expected)


def _require_admin():
    if not os.environ.get("ADMIN_TOKEN"):
        return _api_error("Admin access is not configured; set ADMIN_TOKEN.", 503)
    if not _admin_authorized():
        return _api_error("Valid admin bearer token required.", 401)
    return None


def _require_upload(upload_id):
    session = UploadSession.get(upload_id)
    if not session:
        return None, _api_error("Upload session not found.", 404)
    supplied = request.headers.get("X-Upload-Token") or _bearer_token()
    if not session.verify_upload_token(supplied):
        return None, _api_error("Valid upload capability token required.", 401)
    return session, None


def _serialize_upload(session):
    data = {
        "uploadId": session.upload_id, "fileName": session.file_name,
        "originalFileName": session.original_file_name, "size": session.size,
        "chunkSize": session.chunk_size, "totalChunks": session.total_chunks,
        "fileSha256": session.file_sha256, "received": session.received,
        "status": session.status, "createdAt": session.meta.get("createdAt"),
        "updatedAt": session.meta.get("updatedAt"), "mergedSha256": session.meta.get("mergedSha256"),
        "storageMode": session.storage.name, "chaosProfile": session.chaos_profile,
        "encrypted": session.meta.get("encrypted", False),
    }
    if session.status == "complete" and session.meta.get("share"):
        data.update(session.share_info())
    return data


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/share/<upload_id>")
def share_page(upload_id):
    # Public shell only; the fragment key stays in the browser. File bytes
    # still require a valid share capability at the API route.
    return render_template("share.html")


@app.route("/api/health")
def health_check():
    try:
        mode = get_storage_backend().name
        configured = True
    except RuntimeError:
        mode = os.environ.get("STORAGE_DRIVER", "local")
        configured = False
    limit = int(os.environ.get("MAX_PROXY_CHUNK_BYTES", str(4 * 1024 * 1024 if os.environ.get("VERCEL") else 64 * 1024 * 1024)))
    return jsonify({"status": "ok" if configured else "unconfigured", "service": "Resumable/Chunked Upload Service",
                    "version": "2.0.0", "storageMode": mode, "maxProxyChunkBytes": limit}), 200 if configured else 503


@app.route("/api/uploads", methods=["POST"])
def create_upload():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return _api_error("Invalid JSON body", 400)
    try:
        session = UploadSession.create(
            file_name=data.get("fileName"), size=data.get("size"),
            chunk_size=data.get("chunkSize", 2 * 1024 * 1024), total_chunks=data.get("totalChunks"),
            file_sha256=data.get("fileSha256") or "", chaos_profile=data.get("chaosProfile"),
            encrypted=data.get("encrypted", False),
        )
    except ValueError as exc:
        return _api_error(str(exc), 400)
    except RuntimeError as exc:
        return _api_error(str(exc), 503)
    return jsonify({"uploadId": session.upload_id, "uploadToken": session.created_upload_token,
                    "storageMode": session.storage.name}), 201


@app.route("/api/uploads/<upload_id>", methods=["GET", "DELETE"])
def upload_session(upload_id):
    session, error = _require_upload(upload_id)
    if error:
        return error
    if request.method == "DELETE":
        UploadSession.delete(upload_id)
        return jsonify({"message": "deleted", "uploadId": upload_id}), 200
    if session.status == "complete" and not session.meta.get("share"):
        session.ensure_share()
    return jsonify(_serialize_upload(session)), 200


def _apply_chaos(session, index, chunk_bytes):
    profile = session.chaos_profile
    delay = (profile["latencyMs"] + random.randint(0, profile["jitterMs"])) / 1000
    if delay:
        time.sleep(delay)
    if session.claim_chaos_kill(index):
        return None, _api_error("Simulated connection severed by this upload's chaos profile.", 503)
    if random.uniform(0, 100) < profile["failRate"]:
        return None, _api_error("Simulated network drop for this upload.", 503)
    if chunk_bytes and random.uniform(0, 100) < profile["corruptRate"]:
        changed = bytearray(chunk_bytes)
        changed[len(changed) // 2] ^= 1
        return bytes(changed), None
    return chunk_bytes, None


@app.route("/api/uploads/<upload_id>/chunks/<int:chunk_index>", methods=["PUT"])
def upload_chunk(upload_id, chunk_index):
    session, error = _require_upload(upload_id)
    if error:
        return error
    limit = int(os.environ.get("MAX_PROXY_CHUNK_BYTES", str(4 * 1024 * 1024 if os.environ.get("VERCEL") else 64 * 1024 * 1024)))
    if request.content_length is not None and request.content_length > limit:
        return _api_error("Chunk exceeds proxy body limit; use direct S3 multipart upload or a smaller chunk.", 413)
    expected_sha = request.headers.get("X-Chunk-SHA256")
    if not expected_sha:
        return _api_error("X-Chunk-SHA256 header is required.", 400)
    chunk_bytes = request.get_data()
    if not chunk_bytes:
        return _api_error("Empty chunk body received.", 400)
    if len(chunk_bytes) > limit:
        return _api_error("Chunk exceeds proxy body limit.", 413)
    if session.storage.name == "s3" and session.total_chunks > 1:
        return _api_error("Use the presigned direct multipart route for S3 uploads.", 400)
    chunk_bytes, chaos_error = _apply_chaos(session, chunk_index, chunk_bytes)
    if chaos_error:
        return chaos_error
    try:
        session.save_chunk(chunk_index, chunk_bytes, expected_sha)
        received = session.received
        return jsonify({"message": "saved", "index": chunk_index, "received": received,
                        "receivedCount": len(received), "totalChunks": session.total_chunks}), 200
    except ValueError as exc:
        return _api_error(str(exc), 409 if "SHA-256 mismatch" in str(exc) else 400)
    except IndexError as exc:
        return _api_error(str(exc), 400)


@app.route("/api/uploads/<upload_id>/chunks/<int:chunk_index>/presign", methods=["POST"])
def presign_chunk(upload_id, chunk_index):
    session, error = _require_upload(upload_id)
    if error:
        return error
    if session.storage.name != "s3":
        return _api_error("Presigned multipart PUT is available with STORAGE_DRIVER=s3.", 400)
    data = request.get_json(silent=True) or {}
    try:
        return jsonify(session.presign_chunk(chunk_index, data.get("sha256"))), 200
    except (ValueError, IndexError) as exc:
        return _api_error(str(exc), 400)


@app.route("/api/uploads/<upload_id>/complete", methods=["POST"])
def complete_upload(upload_id):
    session, error = _require_upload(upload_id)
    if error:
        return error
    data = request.get_json(silent=True) or {}
    try:
        result = session.complete(data.get("fileSha256"))
    except ValueError as exc:
        return _api_error(str(exc), 400)
    if result["status"] == "verifying":
        return jsonify({"status": "verifying", "uploadId": upload_id, "message": "Object assembled; SHA-256 verification queued."}), 202
    if result["status"] == "checksum_failed":
        return jsonify({"status": "checksum_failed", "uploadId": upload_id,
                        "error": "Checksum verification failed: merged file does not match expected SHA-256.",
                        "expectedSha256": result["expectedSha256"], "actualSha256": result["actualSha256"]}), 400
    if not session.meta.get("share"):
        session.ensure_share()
    return jsonify({"status": "complete", "uploadId": upload_id, "fileName": session.original_file_name,
                    "sha256": result["sha256"], "downloadUrl": session.share_info()["downloadUrl"],
                    "shareToken": session.share_info()["shareToken"], "encrypted": session.meta.get("encrypted", False),
                    "message": "Upload complete · checksum verified ✓"}), 200


@app.route("/api/uploads/<upload_id>/share", methods=["POST", "PUT", "GET"])
def manage_share(upload_id):
    session, error = _require_upload(upload_id)
    if error:
        return error
    if request.method == "GET":
        if session.status != "complete":
            return _api_error("Upload is not complete.", 400)
        if not session.meta.get("share"):
            session.ensure_share()
        return jsonify(session.share_info()), 200
    data = request.get_json(silent=True) or {}
    try:
        if request.method == "PUT":
            return jsonify(session.update_share_expiry(data.get("expiresInSeconds"))), 200
        return jsonify(session.create_share(data.get("expiresInSeconds"), data.get("maxDownloads"))), 200
    except ValueError as exc:
        return _api_error(str(exc), 400)


@app.route("/api/uploads/<upload_id>/chaos", methods=["GET", "PUT"])
def upload_chaos(upload_id):
    session, error = _require_upload(upload_id)
    if error:
        return error
    if request.method == "GET":
        return jsonify({"uploadId": upload_id, "chaosProfile": session.chaos_profile}), 200
    try:
        profile = session.set_chaos_profile(request.get_json(silent=True))
    except ValueError as exc:
        return _api_error(str(exc), 400)
    return jsonify({"uploadId": upload_id, "chaosProfile": profile}), 200


@app.route("/api/test/flaky", methods=["GET", "POST"])
def legacy_flaky_test():
    # Legacy URL is scoped by uploadId; no request may alter another session.
    upload_id = request.args.get("uploadId")
    if not upload_id:
        return _api_error("Pass uploadId to configure a single upload; global chaos settings are removed.", 400)
    session, error = _require_upload(upload_id)
    if error:
        return error
    if request.method == "POST" or any(k in request.args for k in ("fail", "kill_at")):
        profile = session.chaos_profile
        try:
            if "fail" in request.args:
                profile["failRate"] = int(request.args["fail"])
            if "kill_at" in request.args:
                profile["killAtPercent"] = int(request.args["kill_at"])
            session.set_chaos_profile(profile)
        except ValueError as exc:
            return _api_error(str(exc), 400)
    return jsonify({"uploadId": upload_id, "flakyFailRate": session.chaos_profile["failRate"],
                    "killAtPercent": session.chaos_profile["killAtPercent"]}), 200


_INLINE_TYPES = {"application/pdf", "text/plain", "text/csv", "text/markdown", "application/json"}
_INLINE_IMAGES = {"image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"}


def _safe_inline_type(file_name):
    guessed = mimetypes.guess_type(file_name)[0] or "application/octet-stream"
    return guessed in _INLINE_TYPES or guessed in _INLINE_IMAGES or guessed.startswith(("audio/", "video/"))


def _download_disposition(file_name, inline):
    # WSGI headers must be Latin-1. Keep an ASCII fallback and encode the
    # original Unicode name with RFC 5987 so browsers can show it correctly.
    fallback = secure_filename(file_name) or "download"
    kind = "inline" if inline else "attachment"
    return dump_options_header(kind, {"filename": fallback}) + "; filename*=UTF-8''" + quote(file_name, safe="")


@app.route("/api/files/<upload_id>", methods=["GET"])
def download_file(upload_id):
    session = UploadSession.get(upload_id)
    if not session:
        abort(404, description="Upload not found.")
    if session.status != "complete":
        abort(400, description="File upload is not complete.")
    if not session.authorize_download(request.args.get("token")):
        abort(403, description="Invalid, expired, or exhausted share link.")
    inline = request.args.get("inline") == "1" and _safe_inline_type(session.original_file_name)
    if session.storage.name == "s3":
        return redirect(session.storage.download_url(session.meta, inline=inline), 302)
    if session.storage.name == "blob":
        name = session.original_file_name
        content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        response = Response(session.storage.open_file(session.meta), mimetype=content_type,
                            direct_passthrough=True)
        response.headers["Content-Disposition"] = _download_disposition(name, inline)
        response.headers["Content-Length"] = str(session.size)
        return response
    path = session.merged_file_path
    if not path.exists():
        abort(404, description="Merged file not found on disk.")
    return send_from_directory(path.parent, path.name, as_attachment=not inline,
                               download_name=session.original_file_name,
                               mimetype=mimetypes.guess_type(session.original_file_name)[0] or "application/octet-stream")


@app.route("/api/admin/auth", methods=["GET"])
def admin_auth():
    error = _require_admin()
    return error if error else (jsonify({"authenticated": True}), 200)


@app.route("/api/admin/uploads", methods=["GET"])
def admin_list_uploads():
    error = _require_admin()
    if error:
        return error
    uploads = UploadSession.list_all()
    for row in uploads:
        row.pop("uploadTokenHash", None)
        row.pop("s3UploadId", None)
        row.pop("partChecksums", None)
        if row.get("share"):
            row["share"].pop("token", None)
    return jsonify({"uploads": uploads, "storage": UploadSession.get_storage_summary()}), 200


@app.route("/api/admin/uploads/<upload_id>", methods=["DELETE"])
def admin_delete_upload(upload_id):
    error = _require_admin()
    if error:
        return error
    if not UploadSession.delete(upload_id):
        return _api_error("Upload not found or already deleted.", 404)
    return jsonify({"message": f"Deleted {upload_id}", "uploadId": upload_id}), 200


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "5050")), debug=False)
