/**
 * store.js
 * LocalStorage wrapper with safe try/catch error handling:
 * - Persists active and historical upload records by file fingerprint
 * - Persists application settings and active user role
 */

const STORAGE_KEYS = {
  UPLOADS: 'up_uploads',
  SETTINGS: 'up_settings',
  SESSION: 'up_session'
};

function openUploadHandleDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    const request = indexedDB.open('upload-platform', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('file-handles');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

const StorageService = {
  /**
   * Returns base URL of Python backend API.
   * When served by Flask (localhost, 127.0.0.1:5055, Vercel, etc.), uses same-origin ('').
   * Falls back to http://localhost:5050 only if opened directly via file:// or overridden in settings.
   */
  getServerUrl() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.serverUrl) return parsed.serverUrl.replace(/\/+$/, '');
      }
    } catch (e) {}
    if (window.location.protocol === 'file:') {
      return 'http://localhost:5050';
    }
    return '';
  },

  setServerUrl(url) {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
      const settings = raw ? JSON.parse(raw) : { chunkSizeMB: 2 };
      settings.serverUrl = url;
      localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
    } catch (e) {
      console.warn('Failed to save server URL:', e);
    }
  },

  /**
   * Generates a stable unique fingerprint for a local file
   * based on file name, byte size, and last modified timestamp.
   */
  getFileFingerprint(file) {
    if (!file) return '';
    return `${file.webkitRelativePath || file.name}_${file.size}_${file.lastModified}`;
  },

  compareFileFingerprint(expected, file) {
    const differences = [];
    if ((expected.relativePath || expected.fileName) !== (file.webkitRelativePath || file.name)) differences.push('filename or path');
    if (Number(expected.size) !== file.size) differences.push('size');
    if (Number(expected.lastModified) !== file.lastModified) differences.push('last modified time');
    return { matches: differences.length === 0, differences };
  },

  getTransferProfile(mode) {
    try {
      const settings = JSON.parse(localStorage.getItem(STORAGE_KEYS.SETTINGS) || '{}');
      return settings.transferProfiles?.[mode] || null;
    } catch (_) { return null; }
  },

  recordTransferProfile(mode, bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return;
    try {
      const settings = JSON.parse(localStorage.getItem(STORAGE_KEYS.SETTINGS) || '{}');
      settings.transferProfiles ||= {};
      const previous = settings.transferProfiles[mode]?.bytesPerSecond;
      settings.transferProfiles[mode] = {
        bytesPerSecond: Math.round(previous ? previous * 0.6 + bytesPerSecond * 0.4 : bytesPerSecond),
        updatedAt: Date.now()
      };
      localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
    } catch (_) { /* Storage quota or private mode: adaptive size uses defaults. */ }
  },

  async saveFileHandle(fingerprint, handle) {
    const db = await openUploadHandleDb();
    if (!db) return false;
    return new Promise(resolve => {
      const tx = db.transaction('file-handles', 'readwrite');
      tx.objectStore('file-handles').put(handle, fingerprint);
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onerror = () => { db.close(); resolve(false); };
    });
  },

  async getAuthorizedFile(fingerprint) {
    const db = await openUploadHandleDb();
    if (!db) return null;
    const handle = await new Promise(resolve => {
      const tx = db.transaction('file-handles', 'readonly');
      const request = tx.objectStore('file-handles').get(fingerprint);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => resolve(null);
    });
    db.close();
    if (!handle) return null;
    try {
      if ((await handle.queryPermission({ mode: 'read' })) !== 'granted') return null;
      return await handle.getFile();
    } catch (_) { return null; }
  },

  /**
   * Reads all upload records from localStorage.
   * @returns {Object<string, Object>} Map of fingerprint -> record
   */
  getAllUploads() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.UPLOADS);
      return raw ? JSON.parse(raw) : {};
    } catch (err) {
      console.warn('Failed to read uploads from localStorage:', err);
      return {};
    }
  },

  /**
   * Gets an upload record by file fingerprint.
   */
  getUpload(fingerprint) {
    const all = this.getAllUploads();
    return all[fingerprint] || null;
  },

  /**
   * Saves or updates an upload record.
   */
  saveUpload(fingerprint, record) {
    try {
      const all = this.getAllUploads();
      all[fingerprint] = {
        ...all[fingerprint],
        ...record,
        updatedAt: new Date().toISOString()
      };
      localStorage.setItem(STORAGE_KEYS.UPLOADS, JSON.stringify(all));
      return all[fingerprint];
    } catch (err) {
      console.warn('Failed to save upload record in localStorage:', err);
      return record;
    }
  },

  /**
   * Removes an upload record.
   */
  removeUpload(fingerprint) {
    try {
      const all = this.getAllUploads();
      delete all[fingerprint];
      localStorage.setItem(STORAGE_KEYS.UPLOADS, JSON.stringify(all));
    } catch (err) {
      console.warn('Failed to delete upload record from localStorage:', err);
    }
  },

  /**
   * Finds the most recent unfinished upload, if any exists.
   */
  findUnfinishedUpload() {
    const all = this.getAllUploads();
    const list = Object.values(all);
    const unfinished = list.filter(item => item.status === 'uploading' || item.status === 'paused');
    if (unfinished.length === 0) return null;
    // Return the most recently updated
    unfinished.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    return unfinished[0];
  },

  /**
   * Gets user role ("uploader" or "admin").
   */
  getRole() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SESSION);
      if (raw) {
        const obj = JSON.parse(raw);
        return obj.role || 'uploader';
      }
    } catch (e) {
      // ignore
    }
    return 'uploader';
  },

  /**
   * Sets user role.
   */
  setRole(role) {
    try {
      localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify({ role }));
    } catch (e) {
      console.warn('Failed to set role:', e);
    }
  }
};

window.StorageService = StorageService;
