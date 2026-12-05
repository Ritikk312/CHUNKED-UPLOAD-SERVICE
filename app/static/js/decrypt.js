(() => {
  'use strict';

  const byId = id => document.getElementById(id);
  const status = byId('status');
  const button = byId('download');
  const fill = byId('progress-fill');
  const progress = document.querySelector('.progress');
  const preview = byId('preview');

  function show(message, isError = false) {
    status.textContent = message;
    status.classList.toggle('error', isError);
  }

  function decodeBase64Url(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const unit = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / (1024 ** unit)).toFixed(1)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit] || 'PB'}`;
  }

  const fragment = new URLSearchParams(location.hash.slice(1));
  const token = new URLSearchParams(location.search).get('token');
  const uploadId = location.pathname.split('/').filter(Boolean).at(-1);
  const plainSize = Number(fragment.get('size'));
  const plainChunkSize = Number(fragment.get('cs'));
  const fileName = (fragment.get('name') || 'decrypted-file').split(/[\\/]/).pop() || 'decrypted-file';
  const total = Math.ceil(plainSize / plainChunkSize);
  let rawKey;
  let ivPrefix;

  try { rawKey = decodeBase64Url(fragment.get('k') || ''); } catch (_) { rawKey = new Uint8Array(); }
  try { ivPrefix = decodeBase64Url(fragment.get('iv') || ''); } catch (_) { ivPrefix = new Uint8Array(); }

  if (fragment.get('v') !== '2' || !token || !/^u_[0-9a-f]+$/i.test(uploadId) ||
      rawKey.length !== 32 || ivPrefix.length !== 8 || !Number.isSafeInteger(plainSize) || plainSize <= 0 ||
      !Number.isSafeInteger(plainChunkSize) || plainChunkSize <= 0 || total > 10000) {
    show('This link is missing a valid decryption key or file details. Ask the sender for the complete link.', true);
    return;
  }

  byId('file-name').textContent = fileName;
  byId('file-size').textContent = `${formatSize(plainSize)} · AES-256-GCM · ${total.toLocaleString()} chunks`;
  button.disabled = false;
  show('Ready to decrypt. Your key stays in this browser.');

  byId('copy-link').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      show('Secure link copied. Share it only with intended recipients.');
    } catch (_) {
      show('Could not copy automatically. Copy the address from your browser.', true);
    }
  });

  function contentType(name) {
    const extension = name.toLowerCase().split('.').pop();
    return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
      pdf: 'application/pdf', txt: 'text/plain', json: 'application/json', csv: 'text/csv',
      js: 'text/plain', py: 'text/plain', md: 'text/plain' })[extension] || 'application/octet-stream';
  }

  async function renderPreview(parts) {
    if (!parts.length) return;
    const blob = new Blob(parts, { type: contentType(fileName) });
    const type = blob.type;
    let element;
    if (type.startsWith('image/')) element = document.createElement('img');
    else if (type.startsWith('video/')) { element = document.createElement('video'); element.controls = true; }
    else if (type.startsWith('audio/')) { element = document.createElement('audio'); element.controls = true; }
    else if (type === 'application/pdf') { element = document.createElement('iframe'); element.title = 'Decrypted PDF preview'; element.setAttribute('sandbox', ''); }
    else if ((type.startsWith('text/') || type === 'application/json') && blob.size <= 512 * 1024) {
      element = document.createElement('pre');
      element.textContent = await blob.text();
    }
    if (!element) return;
    if (element.tagName !== 'PRE') element.src = URL.createObjectURL(blob);
    preview.replaceChildren(element);
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    let writer;
    try {
      // The picker is opened before the first await on network I/O to preserve user activation.
      if (window.showSaveFilePicker) {
        try {
          const handle = await window.showSaveFilePicker({ suggestedName: fileName });
          writer = await handle.createWritable();
        } catch (error) {
          if (error.name === 'AbortError') { button.disabled = false; return; }
          // Browsers may expose the API but disallow it in a particular context.
        }
      }

      show('Downloading encrypted bytes…');
      const response = await fetch(`/api/files/${encodeURIComponent(uploadId)}?token=${encodeURIComponent(token)}`, {
        credentials: 'omit', redirect: 'follow', cache: 'no-store', referrerPolicy: 'no-referrer',
      });
      if (!response.ok || !response.body) throw new Error(`Download unavailable (HTTP ${response.status}). The link may have expired.`);

      const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
      const reader = response.body.getReader();
      const blocks = [];
      let queued = 0;
      let chunkIndex = 0;
      let processed = 0;
      const fallbackParts = [];
      const previewParts = [];
      const keepPreview = plainSize <= 20 * 1024 * 1024;

      function take(length) {
        const bytes = new Uint8Array(length);
        let offset = 0;
        while (offset < length) {
          const head = blocks[0];
          const count = Math.min(head.length, length - offset);
          bytes.set(head.subarray(0, count), offset);
          offset += count;
          queued -= count;
          if (count === head.length) blocks.shift();
          else blocks[0] = head.subarray(count);
        }
        return bytes;
      }

      while (true) {
        const { value, done } = await reader.read();
        if (value?.length) { blocks.push(value); queued += value.length; }
        while (chunkIndex < total) {
          const plainLength = Math.min(plainChunkSize, plainSize - chunkIndex * plainChunkSize);
          const encryptedLength = plainLength + 28;
          if (queued < encryptedLength) break;
          const part = take(encryptedLength);
          const expectedIv = new Uint8Array(12);
          expectedIv.set(ivPrefix);
          new DataView(expectedIv.buffer).setUint32(8, chunkIndex, false);
          if (!expectedIv.every((byte, offset) => byte === part[offset])) {
            throw new Error(`Unexpected encrypted chunk order at chunk ${chunkIndex + 1}.`);
          }
          let decrypted;
          try {
            decrypted = new Uint8Array(await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: part.subarray(0, 12) }, key, part.subarray(12)
            ));
          } catch (_) {
            throw new Error(`Authentication failed for chunk ${chunkIndex + 1}. The key or ciphertext is invalid.`);
          }
          if (decrypted.length !== plainLength) throw new Error(`Unexpected size for chunk ${chunkIndex + 1}.`);
          if (writer) await writer.write(decrypted);
          else fallbackParts.push(decrypted);
          if (keepPreview) previewParts.push(decrypted);
          processed += plainLength;
          chunkIndex += 1;
          const percent = Math.round(processed / plainSize * 100);
          fill.style.width = `${percent}%`;
          progress.setAttribute('aria-valuenow', String(percent));
          show(`Decrypting ${chunkIndex.toLocaleString()} of ${total.toLocaleString()} chunks · ${percent}%`);
        }
        if (done) break;
      }
      if (chunkIndex !== total || queued !== 0) throw new Error('The encrypted file is incomplete or has extra bytes.');
      if (writer) await writer.close();
      else {
        const blob = new Blob(fallbackParts, { type: contentType(fileName) });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      await renderPreview(previewParts);
      show('Decryption complete. Every chunk passed AES-GCM authentication.');
    } catch (error) {
      if (writer) { try { await writer.abort(); } catch (_) { /* best effort */ } }
      show(error.message || 'Decryption failed.', true);
    } finally {
      button.disabled = false;
    }
  });
})();
