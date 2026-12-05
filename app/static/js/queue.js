/* Multi-file and folder queue. File handles are optional; a queue always
 * falls back to asking for a file again when browser permission is absent. */
class UploadQueue {
  constructor(options = {}) {
    this.options = { concurrency: 4, fileConcurrency: 2, adaptive: true, fastStart: true, ...options };
    this.items = [];
    this.listeners = new Map();
    this.running = new Set();
    this.enabled = false;
    this.nextId = 1;
    this.waiters = [];
  }

  on(event, callback) {
    const list = this.listeners.get(event) || [];
    list.push(callback);
    this.listeners.set(event, list);
    return () => {
      const index = list.indexOf(callback);
      if (index >= 0) list.splice(index, 1);
    };
  }

  emit(event, data) {
    for (const callback of this.listeners.get(event) || []) {
      try { callback(data); } catch (error) { console.error('Queue event listener failed:', error); }
    }
  }

  _id() {
    return globalThis.crypto?.randomUUID?.() || `q_${Date.now()}_${this.nextId++}`;
  }

  _wire(item) {
    const uploader = item.uploader;
    uploader.on('stateChange', detail => {
      if (item.status === 'cancelled') return;
      item.status = detail.state === 'idle' ? 'ready' : detail.state;
      this.emit('itemState', { item, ...detail, status: item.status });
    });
    uploader.on('progress', detail => {
      if (detail.phase === 'uploading') item.progress = detail.percent;
      item.speedMBps = detail.speedMBps || item.speedMBps || '0.0';
      this.emit('itemProgress', { item, ...detail });
    });
    uploader.on('chunkUpdate', detail => this.emit('chunkUpdate', { item, ...detail }));
    uploader.on('chunkMetric', detail => this.emit('chunkMetric', { item, ...detail }));
    uploader.on('telemetry', detail => this.emit('telemetry', { item, ...detail }));
    uploader.on('complete', detail => {
      item.status = 'complete';
      item.progress = 100;
      item.downloadUrl = detail.downloadUrl;
      this.emit('itemComplete', { item, ...detail });
    });
    uploader.on('error', detail => {
      if (item.status === 'cancelled' || item.status === 'paused') return;
      item.status = 'failed';
      item.error = detail.message;
      this.emit('itemError', { item, ...detail });
    });
  }

  addFiles(files) {
    const added = [];
    for (const file of Array.from(files || [])) {
      if (!file || !Number.isFinite(file.size) || file.size <= 0) continue;
      const fingerprint = StorageService.getFileFingerprint(file);
      const existing = this.items.find(item =>
        item.status !== 'cancelled' && StorageService.getFileFingerprint(item.file) === fingerprint);
      if (existing) { added.push(existing); continue; }
      const saved = StorageService.getUpload(fingerprint);
      const item = {
        id: this._id(), file, relativePath: file.webkitRelativePath || file.name,
        uploader: new ChunkUploader(this.options), status: 'queued',
        priority: 0, progress: 0, speedMBps: '0.0', error: null,
        createdAt: Date.now(),
        existingUploadId: saved?.uploadId && !['complete', 'cancelled', 'checksum_failed'].includes(saved.status)
          ? saved.uploadId : null
      };
      this._wire(item);
      this.items.push(item);
      added.push(item);
      this.emit('itemAdded', { item });
    }
    this._pump();
    return added;
  }

  async addFileHandles(handles) {
    const added = [];
    for (const handle of handles || []) {
      if (handle.kind !== 'file') continue;
      const file = await handle.getFile();
      await StorageService.saveFileHandle?.(StorageService.getFileFingerprint(file), handle);
      added.push(...this.addFiles([file]));
    }
    return added;
  }

  async restore() {
    const missing = [];
    for (const record of Object.values(StorageService.getAllUploads())) {
      if (!record.uploadId || !['uploading', 'paused', 'failed', 'hashing', 'idle'].includes(record.status)) continue;
      const fingerprint = `${record.relativePath || record.fileName}_${record.size}_${record.lastModified}`;
      const file = await StorageService.getAuthorizedFile?.(fingerprint);
      if (!file) {
        missing.push(record);
        this.emit('reattachNeeded', { expected: record });
        continue;
      }
      const comparison = StorageService.compareFileFingerprint?.(record, file);
      if (comparison && !comparison.matches) {
        missing.push(record);
        this.emit('reattachNeeded', { expected: record, actual: file, differences: comparison.differences });
        continue;
      }
      const [item] = this.addFiles([file]);
      if (item) item.existingUploadId = record.uploadId;
    }
    return missing;
  }

  _next() {
    return this.items
      .filter(item => !this.running.has(item.id) && (item.status === 'queued' || item.status === 'ready'))
      .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt)[0];
  }

  _pump() {
    if (!this.enabled) return;
    const limit = Math.min(8, Math.max(1, Math.round(this.options.fileConcurrency || 2)));
    while (this.running.size < limit) {
      const item = this._next();
      if (!item) { this._settle(); return; }
      item.status = 'preparing';
      this.running.add(item.id);
      this.emit('itemState', { item, state: 'preparing', status: item.status });
      this._runItem(item);
    }
  }

  async _runItem(item) {
    try {
      if (!item.uploader.uploadId) await this.prepare(item.id);
      if (item.status === 'paused' || item.status === 'cancelled') return;
      if (item.uploader.state !== 'complete') await item.uploader.start();
      if (item.uploader.state === 'complete') item.status = 'complete';
    } catch (error) {
      if (item.status !== 'paused' && item.status !== 'cancelled') {
        item.status = 'failed';
        item.error = error.message;
        this.emit('itemError', { item, message: error.message });
      }
    } finally {
      this.running.delete(item.id);
      this._pump();
      this._settle();
    }
  }

  async prepare(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!item) throw new Error('Queue item not found.');
    if (item.uploader.uploadId) return item;
    if (item.preparePromise) return item.preparePromise;
    item.status = 'preparing';
    this.emit('itemState', { item, state: 'preparing', status: 'preparing' });
    item.preparePromise = item.uploader.prepare(item.file, item.existingUploadId)
      .then(() => {
        if (!['paused', 'cancelled'].includes(item.status)) item.status = 'ready';
        this._pump();
        this._settle();
        return item;
      })
      .finally(() => { item.preparePromise = null; });
    return item.preparePromise;
  }

  _settle() {
    if (this.running.size) return;
    if (this.enabled && this.items.some(item => ['queued', 'ready', 'preparing'].includes(item.status))) return;
    const waiters = this.waiters.splice(0);
    for (const resolve of waiters) resolve(this.items);
  }

  startAll() {
    this.enabled = true;
    this._pump();
    return new Promise(resolve => { this.waiters.push(resolve); this._settle(); });
  }

  pauseAll() {
    this.enabled = false;
    for (const item of this.items) this.pause(item.id);
    this._settle();
  }

  resumeAll() {
    for (const item of this.items) {
      if (item.status === 'paused') {
        item.status = item.uploader.uploadId ? 'ready' : 'queued';
        this.emit('itemState', { item, state: item.status, status: item.status });
      }
    }
    this.enabled = true;
    this._pump();
    return new Promise(resolve => { this.waiters.push(resolve); this._settle(); });
  }

  cancelAll() {
    this.enabled = false;
    for (const item of this.items) this.cancel(item.id);
    this._settle();
  }

  pause(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!item || ['complete', 'cancelled', 'paused'].includes(item.status)) return;
    item.uploader.pause();
    item.status = 'paused';
    this.emit('itemState', { item, state: 'paused', status: 'paused' });
  }

  resume(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!item || item.status !== 'paused') return;
    item.status = item.uploader.uploadId ? 'ready' : 'queued';
    this.emit('itemState', { item, state: item.status, status: item.status });
    this.enabled = true;
    this._pump();
  }

  cancel(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!item || ['complete', 'cancelled'].includes(item.status)) return;
    item.status = 'cancelled';
    item.uploader.cancel();
    this.emit('itemState', { item, state: 'cancelled', status: 'cancelled' });
  }

  retry(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!item || item.status !== 'failed') return;
    item.error = null;
    item.status = item.uploader.uploadId ? 'ready' : 'queued';
    this.emit('itemState', { item, state: item.status, status: item.status });
    this.enabled = true;
    this._pump();
  }

  retryChunk(id, index) {
    const item = this.items.find(entry => entry.id === id);
    if (!item) return Promise.reject(new Error('Queue item not found.'));
    if (!Number.isInteger(index) || index < 0 || index >= item.uploader.totalChunks) {
      return Promise.reject(new Error('Chunk index is out of range.'));
    }
    if (item.status !== 'paused' && item.status !== 'failed') {
      return Promise.reject(new Error('Pause the upload before manually retrying a chunk.'));
    }
    item.uploader._priorityChunk = index;
    if (item.status === 'paused') this.resume(id);
    else this.retry(id);
    return Promise.resolve();
  }

  prioritize(id) {
    const item = this.items.find(entry => entry.id === id);
    if (!item) return;
    item.priority = Math.max(0, ...this.items.map(entry => entry.priority)) + 1;
    this.emit('itemState', { item, state: item.status, status: item.status, priority: item.priority });
    this._pump();
  }
}

globalThis.UploadQueue = UploadQueue;
