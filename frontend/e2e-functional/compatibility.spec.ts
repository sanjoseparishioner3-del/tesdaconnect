import path from 'node:path';
import { expect, test } from '@playwright/test';

// Compatibility tests: the same pages on several screen sizes and devices.
const SHOTS = process.env.COMPAT_SHOTS ?? '';

test.describe('Compatibility: pages fit and work on each screen', () => {
  test('landing page loads, fits the screen, and has no script errors', async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/');
    await expect(page.locator('body')).toContainText(/TESDA/i);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-landing.png`) });
  });

  test('sign-in chooser works: institution, then role, then form', async ({ page }, info) => {
    await page.goto('/login');
    await page.getByRole('button', { name: /MIF/ }).click();
    await page.getByRole('region', { name: 'Choose your role' }).getByRole('button', { name: /^Trainee/ }).click();
    await expect(page.locator('#password')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${info.project.name}-signin.png`) });
  });
});
