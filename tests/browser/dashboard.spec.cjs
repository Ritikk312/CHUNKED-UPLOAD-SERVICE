const { test, expect } = require('playwright/test');

test('sidebar, page navigation, and mobile layout remain usable', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('#screen-upload h1')).toContainText('Upload with confidence.');
  await page.locator('.main-nav [data-screen="about"]').click();
  await expect(page.locator('#screen-about')).toBeVisible();
  await page.locator('.main-nav [data-screen="my-uploads"]').click();
  await expect(page.locator('#screen-my-uploads')).toBeVisible();
  await page.locator('#history-search').fill('missing-file');
  await expect(page.locator('#my-uploads-body')).toContainText('No transfers in this browser yet.');
  await page.locator('#sidebar-toggle').click();
  await expect(page.locator('body')).toHaveClass(/sidebar-collapsed/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const layout = await page.evaluate(() => ({
    viewport: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    sidebar: document.querySelector('#sidebar').getBoundingClientRect().toJSON(),
    main: document.querySelector('main').getBoundingClientRect().toJSON(),
    menu: getComputedStyle(document.querySelector('#mobile-menu-toggle')).display,
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.sidebar.right).toBeLessThanOrEqual(1);
  await page.locator('#mobile-menu-toggle').click();
  await expect(page.locator('.main-nav [data-screen="test-lab"]')).toBeVisible();
  await page.locator('.main-nav [data-screen="test-lab"]').click();
  await expect(page.locator('#screen-test-lab')).toBeVisible();
  await expect(page.locator('body')).not.toHaveClass(/sidebar-open/);
  for (const width of [768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({ viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.viewport + 1);
  }
  expect(errors).toEqual([]);
});

test('drag and drop populates history and the protected server view', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await page.evaluate(() => {
    const file = new File([new Uint8Array(2 * 1024 * 1024 + 17)], 'dashboard-check.txt', { type: 'text/plain' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    document.querySelector('#dropzone').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  });
  await expect(page.locator('#selected-file-card')).toContainText('dashboard-check.txt');
  await expect(page.locator('#selected-file-card')).toContainText('2 chunks');
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#share-title')).toHaveText('Upload successfully verified');
  await expect(page.locator('#monitor-percent')).toHaveText('100%');
  await page.locator('.main-nav [data-screen="my-uploads"]').click();
  await page.locator('#history-search').fill('dashboard-check');
  await page.locator('#history-status').selectOption('complete');
  await expect(page.locator('#my-uploads-body')).toContainText('dashboard-check.txt');
  await expect(page.locator('#my-uploads-body a')).toHaveText('Download');
  await page.locator('#role-admin').click();
  await expect(page.locator('#admin-dialog')).toBeVisible();
  await page.locator('#admin-token').fill('browser-e2e-admin-token');
  await page.locator('#admin-form button[type="submit"]').click();
  await expect(page.locator('#screen-all-uploads')).toBeVisible();
  await expect(page.locator('#admin-content')).toBeVisible();
  await page.locator('#admin-search').fill('dashboard-check');
  await expect(page.locator('#admin-uploads-body')).toContainText('dashboard-check.txt');
  await expect(page.locator('#admin-uploads-body')).toContainText('2 / 2');
  expect(Number(await page.locator('#admin-total').textContent())).toBeGreaterThan(0);
  await page.screenshot({ path: 'test-results/admin-dark.png', animations: 'disabled' });
  expect(errors).toEqual([]);
});

test('reliability benchmark records measured results across reloads', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await page.locator('.main-nav [data-screen="test-lab"]').click();
  await expect(page.locator('#benchmark-size')).toHaveValue('5');
  await page.locator('#run-benchmark').click();
  await expect(page.locator('#benchmark-results')).toContainText('Comparison complete', { timeout: 30_000 });
  await expect(page.locator('#benchmark-results')).toContainText('Verified');
  await expect(page.locator('#lab-history .lab-run')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/lab-dark.png', animations: 'disabled' });
  await page.reload();
  await expect(page.locator('#lab-history .lab-run')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('an unconfigured deployment explains why uploads are unavailable', async ({ page }) => {
  await page.route('**/api/health', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'unconfigured', storageMode: 'local' }),
  }));
  await page.goto('/');
  await expect(page.locator('#connection-status')).toContainText('Storage unconfigured');
  await expect(page.locator('#transfer-hint')).toContainText('needs object storage configuration');
  await page.locator('#file-input').setInputFiles({ name: 'queued.txt', mimeType: 'text/plain', buffer: Buffer.from('queued') });
  await expect(page.locator('#start-all')).toBeDisabled();
});
