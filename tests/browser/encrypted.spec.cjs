const { test, expect } = require('playwright/test');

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
  expect(new URLSearchParams(parsed.hash.slice(1)).get('k')).toBeTruthy();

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
