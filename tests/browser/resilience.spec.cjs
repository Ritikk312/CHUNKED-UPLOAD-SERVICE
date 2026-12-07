const { test, expect } = require('playwright/test');

const CHUNK_PATH = /\/api\/uploads\/[^/]+\/chunks\/\d+$/;
const FILE_MTIME = 1_700_000_000_000;

async function attachSyntheticFile(page, name, size) {
  await page.evaluate(({ name, size, lastModified }) => {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 255;
    const file = new File([bytes], name, {
      type: 'application/octet-stream',
      lastModified,
    });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.querySelector('#file-input');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, { name, size, lastModified: FILE_MTIME });
}

test('paused transfer resumes the same session after reload and file reattachment', async ({ page }) => {
  await page.goto('/');
  await page.locator('#chunk-size-select').selectOption(String(512 * 1024));
  await page.locator('#concurrency-select').selectOption('1');
  await attachSyntheticFile(page, 'reload-resume.bin', 3 * 1024 * 1024);
  await expect(page.locator('#queue-list')).toContainText('reload-resume.bin');

  await page.route(CHUNK_PATH, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 650));
    try { await route.continue(); } catch (_) { /* Pausing aborts the in-flight request. */ }
  });

  const firstChunk = page.waitForRequest((request) => CHUNK_PATH.test(new URL(request.url()).pathname));
  await page.locator('#start-all').click();
  await firstChunk;
  await expect(page.locator('#pause-all')).toBeEnabled();
  await page.locator('#pause-all').click();
  await expect(page.locator('#queue-list')).toContainText('paused');

  const originalId = await page.evaluate(() => {
    const record = Object.values(JSON.parse(localStorage.getItem('up_uploads') || '{}'))[0];
    return record && record.uploadId;
  });
  expect(originalId).toBeTruthy();

  await page.unroute(CHUNK_PATH);
  await page.reload();
  await expect(page.locator('#resume-banner')).toBeVisible();
  await attachSyntheticFile(page, 'reload-resume.bin', 3 * 1024 * 1024);
  await expect(page.locator('#queue-list')).toContainText('reload-resume.bin');
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 30_000 });

  const resumedId = await page.evaluate(() => {
    const record = Object.values(JSON.parse(localStorage.getItem('up_uploads') || '{}'))[0];
    return record && record.uploadId;
  });
  expect(resumedId).toBe(originalId);
});

test('session chaos profile and checksum rejection recover to a verified transfer', async ({ page }) => {
  await page.goto('/');
  await attachSyntheticFile(page, 'chaos-recovery.bin', 1024 * 1024);
  await expect(page.locator('#queue-list')).toContainText('chaos-recovery.bin');
  await page.locator('[data-screen="test-lab"]').click();
  await page.locator('#chaos-session').selectOption({ index: 1 });
  await page.locator('#chaos-latency').selectOption('100');
  await page.locator('#apply-chaos').click();
  await expect(page.locator('#chaos-feedback')).toContainText('Profile active');

  const session = await page.evaluate(() => {
    const uploader = window.App.queue.items[0].uploader;
    return { id: uploader.uploadId, token: uploader.uploadToken };
  });
  expect(session.id).toBeTruthy();
  expect(session.token).toBeTruthy();
  const profileResponse = await page.request.get('/api/uploads/' + session.id + '/chaos', {
    headers: { 'X-Upload-Token': session.token },
  });
  expect(profileResponse.ok()).toBeTruthy();
  expect((await profileResponse.json()).chaosProfile.latencyMs).toBe(100);

  let corrupted = false;
  await page.route(CHUNK_PATH, async (route) => {
    if (!corrupted) {
      corrupted = true;
      const body = Buffer.from(route.request().postDataBuffer());
      body[0] ^= 0x01;
      await route.continue({ postData: body });
    } else {
      await route.continue();
    }
  });
  await page.locator('[data-screen="upload"]').first().click();
  const mismatch = page.waitForResponse((response) =>
    CHUNK_PATH.test(new URL(response.url()).pathname) && response.status() === 409
  );
  await page.locator('#start-all').click();
  await mismatch;
  expect(corrupted).toBe(true);
  await expect(page.locator('#event-list')).toContainText('409');
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#queue-list')).toContainText('complete');
});

test('a saved upload with an invalid token starts a fresh session', async ({ page }) => {
  await page.goto('/');
  await attachSyntheticFile(page, 'stale-token.bin', 380 * 1024);
  const originalId = await page.evaluate(async () => {
    const item = window.App.queue.items[0];
    await window.App.queue.prepare(item.id);
    await item.uploader.hashPromise;
    const records = JSON.parse(localStorage.getItem('up_uploads'));
    const record = Object.values(records)[0];
    record.uploadToken = 'invalid-old-token';
    localStorage.setItem('up_uploads', JSON.stringify(records));
    return record.uploadId;
  });

  await page.reload();
  await attachSyntheticFile(page, 'stale-token.bin', 380 * 1024);
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 30_000 });
  const newId = await page.evaluate(() => window.App.queue.items[0].uploader.uploadId);
  expect(newId).not.toBe(originalId);
});

test('a failed transfer keeps its error visible in the queue', async ({ page }) => {
  await page.route('**/api/uploads', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Storage temporarily unavailable.' }),
  }));
  await page.goto('/');
  await attachSyntheticFile(page, 'failed-transfer.bin', 189);
  await page.locator('#start-all').click();
  await expect(page.locator('#queue-list .item-error')).toHaveText('Storage temporarily unavailable.');
});

test('storage quota failure stops chunk retries and explains the failure', async ({ page }) => {
  let chunkRequests = 0;
  await page.route('**/api/uploads/*/chunks/*', route => {
    chunkRequests++;
    return route.fulfill({
      status: 507,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Upload storage has reached its plan limit and is unavailable.' }),
    });
  });
  await page.goto('/');
  await attachSyntheticFile(page, 'quota-test.bin', 380 * 1024);
  await page.locator('#start-all').click();
  await expect(page.locator('#queue-list .item-error')).toContainText('plan limit');
  expect(chunkRequests).toBe(1);
});
