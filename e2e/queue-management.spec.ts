import { test, expect, type Page } from '@playwright/test';
import { login, waitForLibrary } from './helpers';

const token = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('slopify.session') || '{}').token || '');

test('Play next from a track menu preserves order, offers undo, and updates the library indicator', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium', 'desktop context menu');
  await login(page);
  const headers = { Authorization: `Bearer ${await token(page)}` };
  const album = (await (await page.request.get('/api/albums?limit=100', { headers })).json()).items.find((a: any) => a.name === 'First Light');
  const tracks = (await (await page.request.get(`/api/albums/${album.id}`, { headers })).json()).tracks as { id: string; title: string }[];
  expect(tracks.length).toBeGreaterThan(2);

  await page.goto(`/?album=${album.id}&debug=1`);
  await waitForLibrary(page);
  await expect.poll(() => page.evaluate(() => typeof (window as any).__player)).toBe('object');
  await page.evaluate(async (ids) => {
    const w = window as any;
    await w.__player.playQueue(await w.__jf.itemsByIds(ids), 0, null);
  }, tracks.slice(0, 2).map((track) => track.id));
  await expect(page.locator('.trackrow', { hasText: tracks[2].title }).first()).toBeVisible({ timeout: 15000 });
  const row = page.locator('.trackrow', { hasText: tracks[2].title }).first();
  await expect(row.locator('.swipe-reveal')).toHaveCSS('opacity', '0');
  await row.locator('.trackrow-more').click();
  await page.locator('.ctxmenu .ctxitem', { hasText: 'Play next' }).click();

  const queueIds = () => page.evaluate(() => (window as any).__player.queue.map((track: any) => track.Id));
  await expect.poll(queueIds).toEqual([tracks[0].id, tracks[2].id, tracks[1].id]);
  await expect(row.locator('.trackrow-queued')).toHaveAttribute('aria-label', 'In queue');
  await page.locator('.toast-action').getByText('Undo').click();
  await expect.poll(queueIds).toEqual([tracks[0].id, tracks[1].id]);
});

test('queue context menu plays next, plays now, and removes the selected entry', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium', 'desktop queue context menu');
  await login(page);
  const headers = { Authorization: `Bearer ${await token(page)}` };
  const album = (await (await page.request.get('/api/albums?limit=100', { headers })).json()).items.find((a: any) => a.name === 'First Light');
  const tracks = (await (await page.request.get(`/api/albums/${album.id}`, { headers })).json()).tracks as { id: string; title: string }[];
  expect(tracks.length).toBeGreaterThan(3);

  await page.goto(`/?album=${album.id}&debug=1`);
  await waitForLibrary(page);
  await page.evaluate(async (ids) => {
    const w = window as any;
    await w.__player.playQueue(await w.__jf.itemsByIds(ids), 0, null);
  }, tracks.slice(0, 4).map((track) => track.id));
  await page.locator('[title="Queue"]').first().click();
  await expect(page.locator('.rightpanel')).toBeVisible();
  const queueIds = () => page.evaluate(() => (window as any).__player.queue.map((track: any) => track.Id));
  const rowFor = (title: string) => page.locator('.qrow').filter({ hasText: title }).first();

  await rowFor(tracks[3].title).click({ button: 'right' });
  await page.locator('.ctxmenu .ctxitem', { hasText: 'Play next' }).click();
  await expect.poll(queueIds).toEqual([tracks[0].id, tracks[3].id, tracks[1].id, tracks[2].id]);
  await expect(page.locator('.toast')).toContainText(tracks[3].title);

  await rowFor(tracks[1].title).click({ button: 'right' });
  await page.locator('.ctxmenu .ctxitem', { hasText: 'Remove from queue' }).click();
  await expect.poll(queueIds).toEqual([tracks[0].id, tracks[3].id, tracks[2].id]);
  await expect(page.locator('.toast')).toContainText(`Removed ${tracks[1].title}`);

  await rowFor(tracks[2].title).click({ button: 'right' });
  await page.locator('.ctxmenu .ctxitem', { hasText: 'Play now' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__player.index)).toBe(2);
});

