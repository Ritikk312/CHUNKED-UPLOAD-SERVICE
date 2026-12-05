const { test, expect } = require('playwright/test');
const fs = require('node:fs');

function watchBrowserErrors(page) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

test('workspace works on desktop and mobile without browser errors', async ({ page }) => {
  const errors = watchBrowserErrors(page);
  await page.goto('/');
  await expect(page.locator('#dropzone')).toBeVisible();
  await expect(page.locator('#queue-list')).toBeVisible();
  await page.screenshot({ path: 'test-results/desktop-dark.png', fullPage: true, animations: 'disabled' });

  const initialTheme = await page.locator('html').getAttribute('data-theme');
  await page.locator('#theme-toggle').click();
  const nextTheme = await page.locator('html').getAttribute('data-theme');
  expect(nextTheme).not.toBe(initialTheme);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', nextTheme);

  await page.keyboard.press('Control+k');
  await expect(page.locator('#command-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#command-dialog')).not.toBeVisible();

  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#dropzone')).toBeVisible();
  await page.screenshot({ path: 'test-results/mobile.png', animations: 'disabled' });
  expect(errors).toEqual([]);
});

test('a file reaches verified completion and yields a working share link', async ({ page }) => {
  const errors = watchBrowserErrors(page);
  const content = Buffer.from('Relay browser transfer check.\n'.repeat(4096));
  await page.goto('/');
  await page.locator('#file-input').setInputFiles({
    name: 'browser-check.txt',
    mimeType: 'text/plain',
    buffer: content,
  });
  await expect(page.locator('#queue-list')).toContainText('browser-check.txt');
  await page.locator('#start-all').click();
  await expect(page.locator('#share-card')).toBeVisible({ timeout: 30_000 });
  const link = await page.locator('#share-link').inputValue();
  expect(link).toMatch(/\/api\/files\//);
  const response = await page.request.get(link);
  expect(response.ok()).toBeTruthy();
  expect(await response.body()).toEqual(content);
  expect(errors).toEqual([]);
});
