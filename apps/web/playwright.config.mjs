import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const webRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(webRoot, '../..');
const dbPath = join(tmpdir(), `soroban-lens-e2e-${process.pid}.db`);

process.env.LENS_E2E_DB_PATH = dbPath;

export default defineConfig({
  testDir: './test/e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: 'dot',
  outputDir: './test-results',
  use: {
    baseURL: 'http://127.0.0.1:5173',
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node test/e2e/start-api.mjs',
      cwd: webRoot,
      url: 'http://127.0.0.1:8080/health',
      reuseExistingServer: false,
      timeout: 60_000,
      env: { LENS_CORS_ORIGIN: '*', LENS_E2E_DB_PATH: dbPath },
    },
    {
      command: 'npm run preview -- --host 127.0.0.1 --port 5173 --strictPort',
      cwd: webRoot,
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
