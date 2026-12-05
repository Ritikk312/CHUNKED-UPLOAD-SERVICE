const { defineConfig } = require('playwright/test');
const os = require('node:os');
const path = require('node:path');

const port = Number(process.env.E2E_PORT || 5055);
const baseURL = `http://127.0.0.1:${port}`;

module.exports = defineConfig({
  testDir: './tests/browser',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL,
    browserName: 'chromium',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: `${process.env.PYTHON || 'python3'} -m flask --app app.server run --host 127.0.0.1 --port ${port}`,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      ...process.env,
      STORAGE_DRIVER: 'local',
      UPLOAD_STORAGE_DIR: path.join(os.tmpdir(), `chunked-upload-e2e-${process.pid}`),
      ADMIN_TOKEN: 'browser-e2e-admin-token',
    },
  },
});
