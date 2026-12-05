const { test, expect } = require('playwright/test');

const CHUNK_PATH = /\/api\/uploads\/u_[0-9a-f]+\/chunks\/\d+$/;

async function attachFileWithStableMetadata(page, byte) {
  await page.evaluate(({ value }) => {
    const file = new File([new Uint8Array(700_000).fill(value)], 'stable-metadata.bin', {
      type: 'application/octet-stream', lastModified: 1_700_000_000_000,
    });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#file-input');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, { value: byte });
}

test('encrypted share link decrypts the original multi-chunk file', async ({ page }) => {
  const browserErrors = [];
  page.on('pageerror', error => browserErrors.push(error.message));
  const original = Buffer.alloc(2 * 1024 * 1024 + 4096);
  for (let index = 0; index < original.length; index++) original[index] = (index * 37 + 11) & 255;

  await page.goto('/');
  await page.locator('#encrypt-toggle').check();
  await page.locator('#file-input').setInputFiles({
    name: 'private-check.bin',
    mimeType: 'application/octet-stream',
    buffer: original,
  });
  await expect(page.locator('#queue-list')).toContainText('private-check.bin');
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 45_000 });

  const link = await page.locator('#share-link').inputValue();
  const parsed = new URL(link);
  expect(parsed.pathname).toMatch(/^\/share\/u_[0-9a-f]+$/);
  expect(parsed.searchParams.get('token')).toBeTruthy();
  const details = new URLSearchParams(parsed.hash.slice(1));
  expect(details.get('v')).toBe('2');
  expect(details.get('k')).toBeTruthy();
  expect(details.get('iv')).toBeTruthy();

  // Force the Blob download path in headless Chromium, which cannot show a save picker.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
  });
  await page.goto(link);
  await expect(page.locator('#download')).toBeEnabled();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#download').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('private-check.bin');
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(original);
  await expect(page.locator('#status')).toContainText('Decryption complete');
  expect(browserErrors).toEqual([]);
});

test('encrypted download rejects authenticated chunks in the wrong order', async ({ page }) => {
  const ciphertextChunkSize = 2 * 1024 * 1024;
  const plainChunkSize = ciphertextChunkSize - 28;
  const original = Buffer.concat([
    Buffer.alloc(plainChunkSize, 0x41),
    Buffer.alloc(plainChunkSize, 0x42),
  ]);

  await page.goto('/');
  await page.locator('#encrypt-toggle').check();
  await page.locator('#file-input').setInputFiles({
    name: 'ordered-private.bin',
    mimeType: 'application/octet-stream',
    buffer: original,
  });
  await expect(page.locator('#queue-list')).toContainText('ordered-private.bin');
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 45_000 });
  const link = await page.locator('#share-link').inputValue();

  let swapped = false;
  await page.route(/\/api\/files\/u_[0-9a-f]+\?token=/, async route => {
    const response = await route.fetch();
    const body = await response.body();
    expect(body.length).toBe(ciphertextChunkSize * 2);
    swapped = true;
    await route.fulfill({
      response,
      body: Buffer.concat([
        body.subarray(ciphertextChunkSize),
        body.subarray(0, ciphertextChunkSize),
      ]),
    });
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
  });
  await page.goto(link);
  await page.locator('#download').click();
  await expect(page.locator('#status')).toContainText('Unexpected encrypted chunk order');
  expect(swapped).toBe(true);
});

test('encrypted resume rejects changed bytes with the same file metadata before PUT', async ({ page }) => {
  await page.goto('/');
  await page.locator('#encrypt-toggle').check();
  await page.locator('#chunk-size-select').selectOption(String(512 * 1024));
  await page.locator('#concurrency-select').selectOption('1');
  await attachFileWithStableMetadata(page, 0x41);
  await expect(page.locator('#queue-list')).toContainText('stable-metadata.bin');

  await page.route(CHUNK_PATH, async route => {
    await new Promise(resolve => setTimeout(resolve, 650));
    try { await route.continue(); } catch (_) { /* Pausing aborts the request. */ }
  });
  const firstChunk = page.waitForRequest(request => CHUNK_PATH.test(new URL(request.url()).pathname));
  await page.locator('#start-all').click();
  await firstChunk;
  await page.locator('#pause-all').click();
  await expect(page.locator('#queue-list')).toContainText('paused');
  const savedHash = await page.evaluate(() =>
    Object.values(JSON.parse(localStorage.getItem('up_uploads') || '{}'))[0]?.fileSha256
  );
  expect(savedHash).toMatch(/^[0-9a-f]{64}$/);

  await page.unroute(CHUNK_PATH);
  await page.reload();
  await expect(page.locator('#resume-banner')).toBeVisible();
  await attachFileWithStableMetadata(page, 0x42);
  let newPuts = 0;
  page.on('request', request => {
    if (request.method() === 'PUT' && CHUNK_PATH.test(new URL(request.url()).pathname)) newPuts++;
  });
  await page.locator('#start-all').click();
  await expect(page.locator('#queue-list')).toContainText('failed');
  await expect.poll(() => page.evaluate(() => window.App.queue.items[0]?.error))
    .toContain('Reattached file differs from the encrypted upload');
  expect(newPuts).toBe(0);
  const currentHash = await page.evaluate(() =>
    Object.values(JSON.parse(localStorage.getItem('up_uploads') || '{}'))[0]?.fileSha256
  );
  expect(currentHash).toBe(savedHash);
});
