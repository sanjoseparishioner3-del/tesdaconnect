import { expect, test } from '@playwright/test';

// Integration tests: run against the LIVE deployment (Vercel front end + Supabase back end).
// Read-only: no account is signed in and no password is ever sent.

const SUPABASE_URL = process.env.IT_SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.IT_SUPABASE_ANON_KEY ?? '';

test.describe('Integration: front end + Supabase + hosting', () => {
  test('IT-01 landing page is served by Vercel and renders without script errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const res = await page.goto('/');
    expect(res?.status()).toBe(200);
    await expect(page.locator('body')).toContainText(/TESDA/i);
    expect(errors).toEqual([]);
  });

  test('IT-02 a protected page sends a signed-out visitor to the sign-in page', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login/);
  });

  test('IT-03 sign-in page loads the institution list live from the Supabase database', async ({ page }) => {
    const rpc = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/get_public_institutions'));
    await page.goto('/login');
    const res = await rpc;
    expect(res.status()).toBe(200);
    const rows = (await res.json()) as Array<{ code: string }>;
    expect(rows.map((r) => r.code)).toContain('MIF');
    await expect(page.getByRole('region', { name: 'Choose your institution' })).toBeVisible();
    await expect(page.getByRole('button', { name: /MIF/ })).toBeVisible();
  });

  test('IT-04 choosing an institution shows exactly the five roles (no Focal Person)', async ({ page }) => {
    await page.goto('/login');
    await page.getByRole('button', { name: /MIF/ }).click();
    const roles = page.getByRole('region', { name: 'Choose your role' });
    await expect(roles).toBeVisible();
    for (const label of ['Trainee', 'Trainer', 'Registrar', 'Institutional Administrator', 'System Administrator']) {
      await expect(roles.getByRole('button', { name: new RegExp(`^${label}`) })).toBeVisible();
    }
    await expect(roles.getByText(/Focal Person/i)).toHaveCount(0);
  });

  test('IT-05 role sign-in form checks empty fields in the browser before calling Supabase Auth', async ({ page }) => {
    const authCalls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/auth/v1/token')) authCalls.push(r.url());
    });
    await page.goto('/login');
    await page.getByRole('button', { name: /MIF/ }).click();
    await page.getByRole('region', { name: 'Choose your role' }).getByRole('button', { name: /^Trainer/ }).click();
    await expect(page.locator('input[type="email"], input#email').first()).toBeVisible();
    await expect(page.locator('#password')).toBeVisible();
    await page.getByRole('button', { name: /^Sign In$/i }).click();
    await expect(page.getByText(/valid .*email/i).first()).toBeVisible();
    expect(authCalls).toEqual([]);
  });

  test('IT-06 database security (RLS) blocks a signed-out visitor from reading user profiles', async ({ request }) => {
    test.skip(!SUPABASE_URL || !SUPABASE_ANON_KEY, 'Supabase settings not provided');
    const res = await request.get(`${SUPABASE_URL}/rest/v1/profiles?select=id,email&limit=5`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    });
    if (res.status() === 200) {
      expect(await res.json()).toEqual([]);
    } else {
      expect([401, 403]).toContain(res.status());
    }
  });

  test('IT-07 database security (RLS) blocks a signed-out visitor from reading enrollment applications', async ({ request }) => {
    test.skip(!SUPABASE_URL || !SUPABASE_ANON_KEY, 'Supabase settings not provided');
    const res = await request.get(`${SUPABASE_URL}/rest/v1/enrollment_applications?select=id&limit=5`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    });
    if (res.status() === 200) {
      expect(await res.json()).toEqual([]);
    } else {
      expect([401, 403, 404]).toContain(res.status());
    }
  });

  test('IT-08 installable app files (manifest and service worker) are served', async ({ request }) => {
    const manifest = await request.get('/manifest.webmanifest');
    expect(manifest.status()).toBe(200);
    expect(((await manifest.json()) as { short_name?: string }).short_name).toBeTruthy();
    const sw = await request.get('/sw.js');
    expect(sw.status()).toBe(200);
  });

  test('IT-09 after one visit, the sign-in page still opens with no internet (service worker cache)', async ({ page, context }) => {
    await page.goto('/login');
    await page.evaluate(async () => {
      if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    });
    // The app reloads itself once when its service worker takes control; let that settle.
    await page.waitForTimeout(4000);
    await page.close();
    const online = await context.newPage();
    await online.goto('/login');
    await online.waitForLoadState('networkidle');
    await online.close();
    await context.setOffline(true);
    const offline = await context.newPage();
    await offline.goto('/login');
    await expect(offline.locator('body')).toContainText(/TESDA/i);
    await context.setOffline(false);
  });
});
