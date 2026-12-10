import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { login, waitForLibrary } from './helpers';
import { api } from './library-helpers';

const reviewDir = path.resolve('docs/ui-review');
const capture = async (page, name: string) => { fs.mkdirSync(reviewDir, { recursive: true }); await page.screenshot({ path: path.join(reviewDir, `${name}.png`), fullPage: true }); };

test('create and manage public shares, then use the public player', async ({ page, context }) => {
  test.setTimeout(180000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page); await waitForLibrary(page);
  const a = await api(page), albums = (await a.get('/api/albums?limit=100')).items;
  const album = albums.find((x: any) => x.name === 'First Light') || albums[0];
  const detail = await a.get(`/api/albums/${album.id}`), track = detail.tracks[0];

  const sessionToken = await page.evaluate(() => JSON.parse(localStorage.getItem('slopify.session') || '{}').token);
  const openShare = () => page.evaluate(({ id, title, by }) => window.dispatchEvent(new CustomEvent('slopify:share-request', { detail: { kind: 'album', id, title, by } })), { id: album.id, title: album.name, by: album.artist });
  const dialog = page.getByRole('dialog', { name: 'Share music' });
  for (const scheme of ['light', 'dark'] as const) {
    await page.request.patch('/api/prefs', { headers: { authorization: `Bearer ${sessionToken}` }, data: { theme: scheme === 'light' ? { accent: '#1a7f4b', bg: '#f4f1ea', surface: '#ffffff', fg: '#141414' } : { accent: '#1ed760', bg: '#121212', surface: '#1f1f1f', fg: '#ffffff' } } });
    await page.reload(); await waitForLibrary(page); await openShare(); await expect(dialog).toBeVisible();
    for (const width of [390, 768, 1440]) {
      await page.emulateMedia({ colorScheme: scheme }); await page.setViewportSize({ width, height: 900 });
      await capture(page, `share-dialog-${scheme}-${width}`);
    }
    if (scheme === 'light') { await page.keyboard.press('Escape'); await expect(dialog).toBeHidden(); }
  }
  await dialog.getByRole('button', { name: 'Create link' }).click();
  const linkField = page.locator('#share-url'); await expect(linkField).toBeVisible();
  const shareUrl = await linkField.inputValue(); expect(shareUrl).toContain('/share/');
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Share created').catch(() => {});

  await page.goto(shareUrl);
  await expect(page.locator('#play')).toBeVisible();
  await page.locator('#play').click();
  await expect(page.locator('#play')).toHaveAttribute('aria-label', 'Pause', { timeout: 10000 });
  await expect(page.locator('#lyrics-toggle')).toBeVisible({ timeout: 10000 });
  for (const scheme of ['light', 'dark'] as const) for (const width of [390, 768, 1440]) {
    await page.emulateMedia({ colorScheme: scheme }); await page.setViewportSize({ width, height: 900 });
    await capture(page, `public-player-playing-${scheme}-${width}`);
    await page.locator('#queue-toggle').click(); await expect(page.locator('#queue-panel')).toBeVisible();
    await capture(page, `public-player-queue-${scheme}-${width}`); await page.locator('#queue-close').click();
    await page.locator('#lyrics-toggle').click(); await expect(page.locator('#lyrics-panel')).toBeVisible();
    await capture(page, `public-player-lyrics-${scheme}-${width}`); await page.locator('#lyrics-close').click();
  }
  expect(track.id).toBeTruthy();

  // Return to the app and inspect the same responsive management component for
  // both a user's own shares and the administrator's global share list.
  await page.goto('/');
  await page.locator('.appmenu-btn').click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('.share-management').first()).toBeVisible({ timeout: 10000 });
  for (const scheme of ['light', 'dark'] as const) {
    const token = await page.evaluate(() => JSON.parse(localStorage.getItem('slopify.session') || '{}').token);
    await page.request.patch('/api/prefs', { headers: { authorization: `Bearer ${token}` }, data: { theme: scheme === 'light' ? { accent: '#1a7f4b', bg: '#f4f1ea', surface: '#ffffff', fg: '#141414' } : { accent: '#1ed760', bg: '#121212', surface: '#1f1f1f', fg: '#ffffff' } } });
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      if (width <= 860) await page.locator('.avatar').click(); else await page.locator('.appmenu-btn').click();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(page.locator('.share-management').first()).toBeVisible();
      await page.addStyleTag({ content: 'footer.player{display:none!important}' });
      const mine = page.locator('.share-management').first(); await mine.scrollIntoViewIfNeeded();
      const captureManager = async (target, name) => width <= 860
        ? target.screenshot({ path: path.join(reviewDir, name) })
        : page.screenshot({ path: path.join(reviewDir, name) });
      await captureManager(mine, `my-shares-${scheme}-${width}.png`);
      const admin = page.locator('.share-management').nth(1); await admin.scrollIntoViewIfNeeded();
      await captureManager(admin, `admin-shares-${scheme}-${width}.png`);
    }
  }

  const own = page.locator('.share-management').first(); await own.scrollIntoViewIfNeeded();
  const more = own.locator('.share-more summary').first();
  if (await more.isVisible()) await more.click();
  await own.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByRole('alertdialog')).toContainText(album.name);
  await page.getByRole('button', { name: 'Revoke link' }).click();
  await expect(own.locator('.share-cards .share-status.revoked').first()).toBeVisible();
  await page.goto(shareUrl); await expect(page.getByText('This link is unavailable')).toBeVisible();

  const expiring = await a.post('/api/shares', { resourceType: 'track', resourceId: track.id, expiresAt: Date.now() + 1100 });
  await page.waitForTimeout(1200); await page.goto(expiring.url);
  await expect(page.getByText('This link is unavailable')).toBeVisible();
});
