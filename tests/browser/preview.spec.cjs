const { test, expect } = require('playwright/test');

test('sender preview reads only 20 KB and preserves a one-download link', async ({ page }) => {
  const firstTwentyKb = 'A'.repeat(20_000);
  const content = Buffer.from(firstTwentyKb + 'PRIVATE_SUFFIX_AFTER_PREVIEW_LIMIT');

  await page.goto('/');
  await page.locator('#file-input').setInputFiles({
    name: 'limited-preview.txt',
    mimeType: 'text/plain',
    buffer: content,
  });
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 30_000 });

  const session = await page.evaluate(() => {
    const uploader = window.App.shareItem.uploader;
    return { id: uploader.uploadId, token: uploader.uploadToken };
  });
  const headers = { 'X-Upload-Token': session.token };
  const share = await page.request.post(`/api/uploads/${session.id}/share`, {
    headers,
    data: { maxDownloads: 1 },
  });
  expect(share.ok()).toBeTruthy();
  const { downloadUrl } = await share.json();

  const sliceCalls = await page.evaluate(async (url) => {
    const item = window.App.shareItem;
    const file = item.file;
    const originalSlice = file.slice.bind(file);
    const calls = [];
    file.slice = (start, end, ...rest) => {
      calls.push([start, end]);
      return originalSlice(start, end, ...rest);
    };
    file.text = () => { throw new Error('Preview read the entire file'); };
    await window.App.renderPreview(item, url);
    return calls;
  }, downloadUrl);
  expect(sliceCalls).toEqual([[0, 20_000]]);
  await expect(page.locator('#share-preview pre')).toHaveText(
    firstTwentyKb + '\n… preview limited to 20 KB'
  );

  const beforeDownload = await page.request.get(`/api/uploads/${session.id}/share`, { headers });
  expect((await beforeDownload.json()).downloads).toBe(0);
  const firstDownload = await page.request.get(downloadUrl);
  expect(firstDownload.status()).toBe(200);
  expect(await firstDownload.body()).toEqual(content);
  expect((await page.request.get(downloadUrl)).status()).toBe(403);
});
