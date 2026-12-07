/* Parallel, resumable upload engine. A session's part size stays uniform. */
const MiB = 1024 * 1024;
const CHUNK_SIZE = 2 * MiB; // Original public constant.
const MAX_BACKOFF_SECONDS = 30;

function encodeBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

class ChunkUploader {
  constructor(options = {}) {
    this.options = options;
    this.listeners = { stateChange: [], progress: [], chunkUpdate: [], chunkMetric: [], telemetry: [], error: [], complete: [] };
    this.file = null;
    this.fingerprint = '';
    this.uploadId = null;
    this.uploadToken = null;
    this.storageMode = 'local';
    this.chunkSize = CHUNK_SIZE;
    this.plainChunkSize = CHUNK_SIZE;
    this.uploadSize = 0;
    this.encryption = { enabled: false };
    this.totalChunks = 0;
    this.fileSha256 = null;
    this.hashPromise = null;
    this.hashError = null;
    this.receivedChunks = new Set();
    this.bytesDone = 0;
    this.chunkStates = [];
    this.chunkMetrics = new Map();
    this.chunkHashes = new Map();
    this.state = 'idle';
    this.currentChunkIndex = 0;
    this.isPaused = false;
    this.isCancelled = false;
    this.retryAttempt = 0;
    this.startTime = null;
    this.lastChunkTimes = [];
    this._prepareController = null;
    this._runController = null;
    this._runPromise = null;
    this._nextIndex = 0;
    this._priorityChunk = null;
    this._generation = 0;
    this._lastPersist = 0;
    this._hasStarted = false;
  }

  on(event, callback) {
    if (!this.listeners[event]) return () => {};
    this.listeners[event].push(callback);
    return () => {
      const index = this.listeners[event].indexOf(callback);
      if (index >= 0) this.listeners[event].splice(index, 1);
    };
  }

  emit(event, data) {
    for (const callback of this.listeners[event] || []) {
      try { callback(data); } catch (error) { console.error('Upload event listener failed:', error); }
    }
  }

  setState(state, extra = {}) {
    this.state = state;
    this.emit('stateChange', { state, ...extra });
  }

  _base() { return StorageService.getServerUrl(); }
  _auth(extra = {}) { return this.uploadToken ? { ...extra, 'X-Upload-Token': this.uploadToken } : extra; }

  async _fetch(url, init = {}, label = url) {
    const started = performance.now();
    const method = init.method || 'GET';
    try {
      const response = await fetch(url, init);
      this.emit('telemetry', { method, url: label, status: response.status, latencyMs: Math.round(performance.now() - started), at: Date.now() });
      return response;
    } catch (error) {
      this.emit('telemetry', { method, url: label, status: error.name === 'AbortError' ? 'ABORTED' : 'NETWORK', latencyMs: Math.round(performance.now() - started), at: Date.now(), error: error.message });
      throw error;
    }
  }

  async _responseError(response, fallback) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || fallback);
    error.status = response.status;
    return error;
  }

  async _detectStorageMode(signal) {
    if (this.options.storageMode) return this.options.storageMode;
    try {
      const response = await this._fetch(`${this._base()}/api/health`, { signal }, '/api/health');
      if (response.ok) return (await response.json()).storageMode === 's3' ? 's3' : 'local';
    } catch (error) {
      if (error.name === 'AbortError') throw error;
    }
    return 'local';
  }

  _chooseChunkSize(mode, stored) {
    if (stored?.chunkSize) return stored.chunkSize;
    const minimum = mode === 's3' ? 5 * MiB : 512 * 1024;
    const maximum = mode === 's3' ? 16 * MiB : 4 * MiB;
    let size = this.options.chunkSizeBytes || (this.options.chunkSizeMB && this.options.chunkSizeMB * MiB);
    if (!size && this.options.adaptive) {
      const speed = StorageService.getTransferProfile?.(mode)?.bytesPerSecond;
      if (speed) size = speed * 1.5;
    }
    if (!size) size = mode === 's3' ? 8 * MiB : CHUNK_SIZE;
    size = Math.round(size / (512 * 1024)) * 512 * 1024;
    size = Math.max(minimum, Math.min(maximum, size));
    // The object store cannot accept more than 10,000 parts.
    if (mode === 's3') size = Math.max(size, Math.ceil(this.file.size / 10000 / (512 * 1024)) * 512 * 1024);
    if (size > maximum) throw new Error('File exceeds the 10,000-part object storage limit at the configured maximum part size.');
    return size;
  }

  _persist(fields = {}, force = false) {
    if (!this.fingerprint) return;
    if (!force && !Object.keys(fields).length && Date.now() - this._lastPersist < 1000) return;
    this._lastPersist = Date.now();
    StorageService.saveUpload(this.fingerprint, {
      uploadId: this.uploadId, uploadToken: this.uploadToken, fileName: this.file?.name,
      relativePath: this.file?.webkitRelativePath || this.file?.name, size: this.file?.size,
      lastModified: this.file?.lastModified, chunkSize: this.chunkSize,
      totalChunks: this.totalChunks, fileSha256: this.fileSha256,
      encryption: this.encryption.enabled ? {
        enabled: true, key: encodeBase64Url(this.encryption.keyBytes),
        ivPrefix: encodeBase64Url(this.encryption.ivPrefix),
        plainChunkSize: this.plainChunkSize
      } : null,
      storageMode: this.storageMode, doneChunks: [...this.receivedChunks],
      status: this.state, ...fields
    });
  }

  _beginHash(signal, persistHash = true) {
    this.setState('hashing', { percent: 0 });
    const hash = this.encryption.enabled
      ? HashUtil.computeEncryptedFileSha256(this.file, this.plainChunkSize, this.encryption.keyBytes, this.encryption.ivPrefix,
        percent => this.emit('progress', { phase: 'hashing', percent: Math.round(percent), message: `Hashing encrypted file (${Math.round(percent)}%)` }), signal)
      : HashUtil.computeFileSha256(this.file, percent => {
      this.emit('progress', { phase: 'hashing', percent: Math.round(percent), message: `Calculating SHA-256 (${Math.round(percent)}%)` });
    }, signal);
    this.hashPromise = hash.then(hash => {
      if (signal.aborted) return hash;
      this.fileSha256 = hash;
      if (persistHash && !this.isCancelled) this._persist({ fileSha256: hash });
      return hash;
    }).catch(error => {
      if (!signal.aborted) this.hashError = error;
      return null;
    });
  }

  async _status(signal) {
    const path = `/api/uploads/${this.uploadId}`;
    const response = await this._fetch(`${this._base()}${path}`, { headers: this._auth(), signal }, path);
    if (!response.ok) throw await this._responseError(response, 'Could not load upload session');
    const data = await response.json();
    if (data.size !== this.uploadSize || data.chunkSize !== this.chunkSize || data.totalChunks !== this.totalChunks) {
      throw new Error('Saved session does not match this file. Choose the original file.');
    }
    this.receivedChunks = new Set(data.received || []);
    this.bytesDone = 0;
    for (const index of this.receivedChunks) {
      this.bytesDone += Math.min(this.plainChunkSize, this.file.size - index * this.plainChunkSize);
    }
    this.chunkStates = Array.from({ length: this.totalChunks }, (_, i) => this.receivedChunks.has(i) ? 'done' : 'waiting');
    this.emit('chunkUpdate', { states: this.chunkStates, received: this.receivedChunks.size });
    return data;
  }

  async prepare(file, existingUploadId = null) {
    if (!file || !Number.isFinite(file.size) || file.size <= 0) throw new Error('Choose a non-empty file.');
    this._prepareController?.abort();
    this._prepareController = new AbortController();
    const signal = this._prepareController.signal;
    this.file = file;
    this.fingerprint = StorageService.getFileFingerprint(file);
    this.uploadId = null;
    this.uploadToken = null;
    this.fileSha256 = null;
    this.hashError = null;
    this.receivedChunks = new Set();
    this.bytesDone = 0;
    this.chunkHashes.clear();
    this.chunkMetrics.clear();
    this._hasStarted = false;
    this.isPaused = false;
    this.isCancelled = false;
    const previous = StorageService.getUpload(this.fingerprint);
    const stored = previous?.uploadId &&
      !['complete', 'cancelled', 'checksum_failed'].includes(previous.status) &&
      (!this.options.encrypt || !!previous.encryption?.enabled)
      ? previous : null;
    const priorEncryptedHash = stored?.encryption?.enabled ? stored.fileSha256 : null;
    try {
      if (existingUploadId && (this.options.encrypt || stored?.encryption?.enabled) &&
          (!stored?.encryption?.enabled || existingUploadId !== stored.uploadId)) {
        throw new Error('Cannot resume encrypted upload without its saved key and checksum. Cancel this transfer and start a new one.');
      }
      if (stored?.encryption?.enabled && !/^[0-9a-f]{64}$/i.test(priorEncryptedHash || '')) {
        throw new Error('Cannot safely resume encrypted upload without its original checksum. Cancel this transfer and start a new one.');
      }
      this.storageMode = await this._detectStorageMode(signal);
      this.chunkSize = this._chooseChunkSize(this.storageMode, stored?.uploadId ? stored : null);
      const encrypt = !!this.options.encrypt || !!stored?.encryption?.enabled;
      if (encrypt) {
        let keyBytes, ivPrefix;
        if (stored?.encryption?.enabled) {
          keyBytes = decodeBase64Url(stored.encryption.key);
          ivPrefix = decodeBase64Url(stored.encryption.ivPrefix);
          if (keyBytes.length !== 32 || ivPrefix.length !== 8) throw new Error('Saved encryption key is invalid; cannot resume this upload.');
        } else {
          keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
          ivPrefix = globalThis.crypto.getRandomValues(new Uint8Array(8));
        }
        this.encryption = { enabled: true, keyBytes, ivPrefix };
        this.plainChunkSize = this.chunkSize - 28;
      } else {
        this.encryption = { enabled: false };
        this.plainChunkSize = this.chunkSize;
      }
      this.totalChunks = Math.ceil(file.size / this.plainChunkSize);
      this.uploadSize = file.size + (this.encryption.enabled ? 28 * this.totalChunks : 0);
      if (this.storageMode === 's3' && this.totalChunks > 10000) throw new Error('File needs more than 10,000 object storage parts.');
      this.chunkStates = new Array(this.totalChunks).fill('waiting');
      this.emit('chunkUpdate', { states: this.chunkStates, received: 0 });
      // An encrypted resume must prove the reattached bytes match before
      // reusing its key and nonce prefix for any new chunk.
      this._beginHash(signal, !stored?.encryption?.enabled);
      const fastStart = !!this.options.fastStart && !this.encryption.enabled;
      if (!fastStart) {
        await this.hashPromise;
        if (this.hashError) throw this.hashError;
        if (priorEncryptedHash && this.fileSha256 !== priorEncryptedHash) {
          throw new Error('Reattached file differs from the encrypted upload. Choose the original file or cancel and start a new transfer.');
        }
      }
      const resumeId = existingUploadId || stored?.uploadId;
      if (resumeId) {
        this.uploadId = resumeId;
        this.uploadToken = stored?.uploadToken || this.options.uploadToken || null;
        try {
          const data = await this._status(signal);
          this.storageMode = data.storageMode || stored?.storageMode || this.storageMode;
          if (data.fileSha256 && this.fileSha256 && data.fileSha256 !== this.fileSha256) {
            throw new Error('SHA-256 differs from the saved upload. Choose the original file.');
          }
          if (data.status === 'complete') {
            this.fileSha256 = data.mergedSha256 || data.fileSha256 || this.fileSha256;
            this._finishComplete(data);
            this._prepareController.abort();
            return;
          }
          if (data.status === 'verifying' || data.status === 'completing') {
            await this._pollVerification(signal);
            return;
          }
        } catch (error) {
          const expiredSavedSession = stored?.uploadId === resumeId &&
            !stored.encryption?.enabled && [401, 403, 404].includes(error.status);
          if (error.status !== 404 && !expiredSavedSession) throw error;
          if (stored?.encryption?.enabled) {
            throw new Error('Previous encrypted session no longer exists. Cancel this transfer and start a new one.');
          }
          this.uploadId = null;
          this.uploadToken = null;
          if (expiredSavedSession) StorageService.removeUpload(this.fingerprint);
        }
      }
      if (!this.uploadId) {
        const path = '/api/uploads';
        const create = includeHash => this._fetch(`${this._base()}${path}`, {
          method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: this.encryption.enabled ? 'encrypted.bin' : file.name,
            size: this.uploadSize, chunkSize: this.chunkSize, totalChunks: this.totalChunks,
            encrypted: this.encryption.enabled,
            ...(includeHash ? { fileSha256: this.fileSha256 } : {}),
            ...(this.options.chaosProfile ? { chaosProfile: this.options.chaosProfile } : {})
          })
        }, path);
        let response = await create(!fastStart);
        // Older servers require the full SHA-256 during creation.
        if (!response.ok && fastStart && response.status === 400) {
          await this.hashPromise;
          if (this.hashError) throw this.hashError;
          response = await create(true);
        }
        if (!response.ok) throw await this._responseError(response, 'Failed to create upload session');
        const data = await response.json();
        this.uploadId = data.uploadId;
        this.uploadToken = data.uploadToken || null;
        this.storageMode = data.storageMode || this.storageMode;
      }
      this.setState('idle');
      this._persist({}, true);
    } catch (error) {
      if (signal.aborted) {
        if (!this.isCancelled) this.setState('paused');
      } else {
        this.setState('failed', { error: error.message });
        this.emit('error', { message: error.message, status: error.status });
      }
      throw error;
    }
  }

  _nextChunk() {
    if (this._priorityChunk !== null) {
      const priority = this._priorityChunk;
      this._priorityChunk = null;
      if (!this.receivedChunks.has(priority)) return priority;
    }
    while (this._nextIndex < this.totalChunks) {
      const index = this._nextIndex++;
      if (!this.receivedChunks.has(index)) return index;
    }
    return -1;
  }

  _delay(ms, signal) {
    if (signal.aborted) return Promise.reject(new DOMException('Upload paused', 'AbortError'));
    return new Promise((resolve, reject) => {
      const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
      const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Upload paused', 'AbortError')); };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  async _worker(generation, signal) {
    while (!signal.aborted && generation === this._generation) {
      const index = this._nextChunk();
      if (index < 0) return;
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) return;
        const success = await this.sendChunk(index, signal, attempt);
        if (signal.aborted || generation !== this._generation) return;
        if (success) break;
        const maxRetries = Math.max(0, this.options.maxRetries ?? 8);
        if (attempt >= maxRetries) throw new Error(`Chunk ${index + 1} failed after ${maxRetries + 1} attempts.`);
        const seconds = Math.min(2 ** attempt, MAX_BACKOFF_SECONDS);
        this.retryAttempt = attempt + 1;
        this.emit('telemetry', { method: 'RETRY', url: `chunk/${index}`, status: 'BACKOFF', latencyMs: seconds * 1000, at: Date.now(), attempt: attempt + 1 });
        this.emit('progress', { phase: 'retrying', attempt: attempt + 1, retrySeconds: seconds, chunkIndex: index, message: `Retrying chunk ${index + 1} in ${seconds}s` });
        if ((this.options.concurrency || 4) === 1) this.setState('retrying', { attempt: attempt + 1, seconds, chunkIndex: index });
        await this._delay(seconds * 1000, signal);
        if (this.state === 'retrying') this.setState('uploading');
      }
    }
  }

  async _run(generation, signal) {
    try {
      if (this._hasStarted) {
        const status = await this._status(signal);
        if (status.status === 'complete') {
          this._finishComplete(status);
          return;
        }
        if (status.status === 'verifying' || status.status === 'completing') {
          await this._pollVerification(signal);
          return;
        }
        if (status.status === 'checksum_failed') throw new Error('Server verification found a SHA-256 mismatch.');
      }
      this._hasStarted = true;
      this._nextIndex = 0;
      this.setState('uploading');
      this.emitProgress();
      const count = Math.min(Math.max(1, Math.round(this.options.concurrency || 4)), 8, Math.max(1, this.totalChunks - this.receivedChunks.size));
      await Promise.all(Array.from({ length: count }, () => this._worker(generation, signal)));
      if (!signal.aborted && generation === this._generation) await this.finalizeUpload(signal);
    } catch (error) {
      if (signal.aborted || error.name === 'AbortError' || generation !== this._generation) return;
      this._runController?.abort();
      this.setState('failed', { error: error.message });
      this._persist({ status: 'failed' }, true);
      this.emit('error', { message: error.message, status: error.status });
    }
  }

  start() {
    if (!this.file || !this.uploadId) return Promise.reject(new Error('Upload is not prepared.'));
    if (this.state === 'complete') return Promise.resolve();
    if (this._runPromise) return this._runPromise;
    this.isPaused = false;
    this.isCancelled = false;
    this.startTime ||= Date.now();
    this._runController = new AbortController();
    const generation = ++this._generation;
    const run = this._run(generation, this._runController.signal);
    const completion = run.finally(() => { if (this._runPromise === completion) this._runPromise = null; });
    this._runPromise = completion;
    return this._runPromise;
  }

  async sendChunk(index, signal = this._runController?.signal, attempt = 0) {
    if (signal?.aborted) return false;
    const startByte = index * this.plainChunkSize;
    const endByte = Math.min(this.file.size, startByte + this.plainChunkSize);
    let blob = this.file.slice(startByte, endByte);
    this.currentChunkIndex = index;
    this.chunkStates[index] = 'sending';
    this.emit('chunkUpdate', { states: this.chunkStates, currentIndex: index });
    const started = performance.now();
    try {
      let sha256;
      if (this.encryption.enabled) {
        const encrypted = await HashUtil.encryptChunk(blob, index, this.encryption.keyBytes, this.encryption.ivPrefix, signal);
        blob = new Blob([encrypted.bytes], { type: 'application/octet-stream' });
        sha256 = encrypted.sha256;
      } else {
        sha256 = this.chunkHashes.get(index);
        if (!sha256) {
          sha256 = await HashUtil.computeChunkSha256(blob, signal);
          this.chunkHashes.set(index, sha256);
        }
      }
      let response;
      let etag = null;
      if (this.storageMode === 's3') {
        const path = `/api/uploads/${this.uploadId}/chunks/${index}/presign`;
        const presign = await this._fetch(`${this._base()}${path}`, {
          method: 'POST', signal, headers: this._auth({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ sha256 })
        }, path);
        if (!presign.ok) throw await this._responseError(presign, 'Could not authorize object storage part');
        const target = await presign.json();
        response = await this._fetch(target.url, {
          method: target.method || 'PUT', signal, headers: target.headers || {}, body: blob
        }, `object-store/chunks/${index}`);
        if (response.ok) {
          etag = response.headers.get('ETag');
          if (!etag) {
            const error = new Error('Object storage did not expose ETag. Add ETag to bucket CORS ExposeHeaders.');
            error.status = 400;
            throw error;
          }
        }
      } else {
        const path = `/api/uploads/${this.uploadId}/chunks/${index}`;
        response = await this._fetch(`${this._base()}${path}`, {
          method: 'PUT', signal, headers: this._auth({ 'Content-Type': 'application/octet-stream', 'X-Chunk-SHA256': sha256 }),
          body: blob
        }, path);
      }
      if (!response.ok) {
        const error = await this._responseError(response, `Chunk ${index + 1} failed`);
        if ([400, 401, 403, 404, 413, 507].includes(error.status)) throw error;
        this.chunkStates[index] = 'failed';
        this.emit('chunkUpdate', { states: this.chunkStates, currentIndex: index, status: response.status });
        return false;
      }
      if (signal?.aborted) return false;
      this.receivedChunks.add(index);
      this.bytesDone += endByte - startByte;
      this.chunkStates[index] = 'done';
      const durationMs = Math.max(1, Math.round(performance.now() - started));
      const metric = { index, startByte, endByte, size: blob.size, sha256, durationMs, retries: attempt, status: 'done', etag };
      this.chunkMetrics.set(index, metric);
      this.lastChunkTimes.push(blob.size / (durationMs / 1000));
      if (this.lastChunkTimes.length > 12) this.lastChunkTimes.shift();
      this.emit('chunkMetric', metric);
      this.emit('chunkUpdate', { states: this.chunkStates, currentIndex: index, metric });
      this._persist();
      this.emitProgress();
      return true;
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') return false;
      if ([400, 401, 403, 404, 413, 507].includes(error.status)) throw error;
      this.chunkStates[index] = 'failed';
      this.emit('chunkUpdate', { states: this.chunkStates, currentIndex: index, error: error.message });
      return false;
    }
  }

  async finalizeUpload(signal = this._runController?.signal) {
    this.setState('verifying');
    this.emit('progress', { phase: 'verifying', percent: 100, message: 'Verifying upload integrity' });
    await this.hashPromise;
    if (this.hashError) throw this.hashError;
    if (signal?.aborted) return;
    const path = `/api/uploads/${this.uploadId}/complete`;
    const response = await this._fetch(`${this._base()}${path}`, {
      method: 'POST', signal, headers: this._auth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fileSha256: this.fileSha256 })
    }, path);
    const data = await response.json().catch(() => ({}));
    if (response.status === 202 && data.status === 'verifying') {
      await this._pollVerification(signal);
      return;
    }
    if (!response.ok || data.status !== 'complete') {
      const error = new Error(data.error || 'Upload verification failed');
      error.status = response.status;
      throw error;
    }
    this._finishComplete(data);
  }

  async _pollVerification(signal) {
    this.setState('verifying');
    let attempts = 0;
    while (!signal.aborted) {
      await this._delay(this.options.verificationPollMs || 2000, signal);
      let data;
      try {
        data = await this._status(signal);
      } catch (error) {
        if (error.status && ![429, 500, 502, 503, 504].includes(error.status)) throw error;
        if (!error.status && !(error instanceof TypeError)) throw error;
        this.emit('progress', { phase: 'verifying', percent: 100, message: 'Verification is still pending; reconnecting…' });
        continue;
      }
      if (data.status === 'complete') {
        this._finishComplete(data);
        return;
      }
      if (data.status === 'checksum_failed') throw new Error('Server verification found a SHA-256 mismatch.');
      if (data.status !== 'verifying' && data.status !== 'completing') {
        throw new Error(`Unexpected verification state: ${data.status}`);
      }
      attempts++;
      this.emit('progress', {
        phase: 'verifying', percent: 100,
        message: attempts < 3 ? 'Checking final SHA-256…' : 'Verification is still running. You can pause and return later.'
      });
    }
  }

  _finishComplete(data) {
    const base = this._base() || location.origin;
    const saved = StorageService.getUpload(this.fingerprint);
    const shareToken = data.shareToken || saved?.shareToken;
    const rawUrl = data.downloadUrl || saved?.downloadUrl ||
      (shareToken ? `/api/files/${this.uploadId}?token=${encodeURIComponent(shareToken)}` : null);
    if (!rawUrl) throw new Error('Upload is complete but the server did not provide a share link.');
    let downloadUrl = new URL(rawUrl, base).href;
    if (this.encryption.enabled) {
      if (!shareToken) throw new Error('Encrypted share link needs a share token.');
      const share = new URL(`/share/${encodeURIComponent(this.uploadId)}`, base);
      share.searchParams.set('token', shareToken);
      share.hash = new URLSearchParams({
        v: '2', k: encodeBase64Url(this.encryption.keyBytes),
        iv: encodeBase64Url(this.encryption.ivPrefix),
        cs: String(this.plainChunkSize), size: String(this.file.size), name: this.file.name
      }).toString();
      downloadUrl = share.href;
    }
    const sha256 = data.sha256 || data.mergedSha256 || data.fileSha256;
    this.setState('complete', { uploadId: this.uploadId, downloadUrl, sha256, shareToken });
    this._persist({ status: 'complete', mergedSha256: sha256, downloadUrl, shareToken }, true);
    if (this.lastChunkTimes.length) {
      StorageService.recordTransferProfile?.(this.storageMode, this.lastChunkTimes.reduce((sum, speed) => sum + speed, 0) / this.lastChunkTimes.length);
    }
    this.emit('complete', { ...data, sha256, shareToken, downloadUrl });
  }

  emitProgress() {
    const doneChunks = this.receivedChunks.size;
    const bytesDone = this.bytesDone;
    const percent = Math.min(100, Math.round(bytesDone / this.file.size * 100));
    const speed = this.lastChunkTimes.length
      ? this.lastChunkTimes.reduce((sum, value) => sum + value, 0) / this.lastChunkTimes.length : 0;
    const seconds = speed ? Math.max(0, Math.ceil((this.file.size - bytesDone) / speed)) : null;
    let etaSec = '--';
    if (seconds !== null) {
      if (seconds >= 86400) etaSec = `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h`;
      else if (seconds >= 3600) etaSec = `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
      else if (seconds >= 60) etaSec = `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      else etaSec = `${seconds}s`;
    }
    this.emit('progress', {
      phase: 'uploading', percent, bytesDone, doneChunks, totalChunks: this.totalChunks,
      speedMBps: (speed / MiB).toFixed(1), etaSec, message: `${doneChunks} of ${this.totalChunks} chunks sent`
    });
  }

  pause() {
    this.isPaused = true;
    ++this._generation;
    if (!this.uploadId) this._prepareController?.abort();
    this._runController?.abort();
    this._runPromise = null;
    if (this.state !== 'complete') this.setState('paused');
    this._persist({ status: 'paused' }, true);
  }

  resume() { return this.start(); }

  retryChunk(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.totalChunks) {
      return Promise.reject(new Error('Chunk index is out of range.'));
    }
    if (this.receivedChunks.has(index)) return Promise.resolve(false);
    if (!['paused', 'failed'].includes(this.state)) {
      return Promise.reject(new Error('Pause the upload before manually retrying a chunk.'));
    }
    this._priorityChunk = index;
    this.chunkStates[index] = 'waiting';
    this.emit('chunkUpdate', { states: this.chunkStates, currentIndex: index });
    return this.start();
  }

  cancel() {
    this.isCancelled = true;
    this.isPaused = true;
    ++this._generation;
    this._prepareController?.abort();
    this._runController?.abort();
    this.setState('idle');
    if (this.fingerprint) StorageService.removeUpload(this.fingerprint);
  }
}

globalThis.ChunkUploader = ChunkUploader;
