import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

// Functional testing against the live deployment (integration + compatibility).
const configDir = path.dirname(fileURLToPath(import.meta.url));
const baseURL = process.env.FT_BASE_URL ?? 'https://tesdaconnect-tesda2.vercel.app';
const edge = { channel: 'msedge' as const };

export default defineConfig({
  testDir: path.join(configDir, 'e2e-functional'),
  timeout: 60_000,
  expect: { timeout: 20_000 },
  workers: 2,
  reporter: 'list',
  use: { baseURL, serviceWorkers: 'allow' },
  projects: [
    { name: 'integration-edge', testMatch: /integration\.spec\.ts/, use: { ...devices['Desktop Edge'], ...edge } },
    { name: 'desktop-1920', testMatch: /compatibility\.spec\.ts/, use: { ...devices['Desktop Edge'], ...edge, viewport: { width: 1920, height: 1080 } } },
    { name: 'laptop-1366', testMatch: /compatibility\.spec\.ts/, use: { ...devices['Desktop Edge'], ...edge, viewport: { width: 1366, height: 768 } } },
    { name: 'tablet-ipad', testMatch: /compatibility\.spec\.ts/, use: { ...devices['iPad (gen 7)'], browserName: 'chromium', ...edge } },
    { name: 'phone-iphone13', testMatch: /compatibility\.spec\.ts/, use: { ...devices['iPhone 13'], browserName: 'chromium', ...edge } },
    { name: 'phone-android', testMatch: /compatibility\.spec\.ts/, use: { ...devices['Galaxy S9+'], browserName: 'chromium', ...edge } },
  ],
});
