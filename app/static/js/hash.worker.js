/* Dedicated SHA-256 worker. Files and Blobs are structured-cloned without
 * copying their contents into the UI thread. */
importScripts('hash.js');

const cancelled = new Set();
self.onmessage = async ({ data }) => {
  const { id, kind, blob } = data;
  if (kind === 'cancel') { cancelled.add(id); return; }
  try {
    if (kind === 'encrypt-chunk') {
      const result = await HashUtil.encryptChunkLocal(blob, data.index, data.keyBytes, data.ivPrefix);
      const buffer = result.bytes.buffer;
      self.postMessage({ id, type: 'result', value: { buffer, sha256: result.sha256 } }, [buffer]);
    } else {
      const hash = kind === 'encrypted-file'
        ? await HashUtil.computeEncryptedFileSha256Local(blob, data.plainChunkSize, data.keyBytes, data.ivPrefix,
          percent => self.postMessage({ id, type: 'progress', percent }), () => cancelled.has(id))
        : kind === 'file'
          ? await HashUtil.computeFileSha256Local(blob, percent => self.postMessage({ id, type: 'progress', percent }), () => cancelled.has(id))
          : await HashUtil.computeChunkSha256Local(blob);
      self.postMessage({ id, type: 'result', hash });
    }
  } catch (error) {
    self.postMessage({ id, type: 'error', message: error.message || 'Hashing failed' });
  } finally {
    cancelled.delete(id);
  }
};
