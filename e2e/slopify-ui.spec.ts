import { test, expect } from '@playwright/test';
import { login, waitForLibrary } from './helpers';

test.describe.configure({ mode: 'serial' });

test.describe('artist concerts', () => {
test.use({ serviceWorkers: 'block' });
test('upcoming concerts and artist profile use the server artist APIs', async ({ page }) => {
  const artistId = 'a'.repeat(32);
  let muted = false;
  await page.route('**/api/me/tours/settings', (route) => route.fulfill({ json: { enabled: true, worldwide: true, muted: muted ? [artistId] : [] } }));
  await page.route(`**/api/me/tours/mutes/${artistId}`, async (route) => { muted = route.request().method() === 'PUT'; await route.fulfill({ json: { muted } }); });
  await page.route('**/api/me/tours/upcoming*', (route) => route.fulfill({ json: {
    items: [{ id: 'show-1', artistId, artistName: 'Tyla', artistImage: null, startsAt: '2027-01-02T20:00:00Z', venue: 'Arena', city: 'Berlin', country: 'Germany', distanceKm: 8, attribution: 'Ticketmaster', attributions: [{ source: 'ticketmaster', label: 'Ticketmaster' }], source: 'ticketmaster', ticketLinks: [{ source: 'ticketmaster', url: 'https://tickets.example/show' }] }],
    groups: [], total: 1, locationRequired: false, lastUpdated: Date.now(),
  } }));
  await page.route(`**/api/artists/${artistId}/profile`, (route) => route.fulfill({ json: { artistId, name: 'Tyla', bio: 'A plain text artist biography.', bioLanguage: 'en', area: 'South Africa', formed: '2019', ended: null, genres: ['pop'], links: [{ label: 'Official site', url: 'https://artist.example/' }], attribution: 'MusicBrainz artist profile' } }));
  await page.route(`**/api/artists/${artistId}/tours`, (route) => route.fulfill({ json: { items: [{ id: 'show-1', startsAt: '2027-01-02T20:00:00Z', venue: 'Arena', city: 'Berlin', country: 'Germany', status: 'on_sale', ticketLinks: [{ source: 'ticketmaster', url: 'https://tickets.example/show' }], eventUrl: 'https://events.example/show', attribution: 'Ticketmaster', source: 'ticketmaster' }], lastUpdated: Date.now() } }));
  await login(page); await waitForLibrary(page);
  await expect(page.getByRole('heading', { name: 'Upcoming concerts' })).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.concert-card')).toContainText('Tyla');
  await expect(page.locator('.concert-card')).toContainText('Berlin');
  await page.getByRole('button', { name: 'Open artist Tyla' }).click();
  await expect(page.locator('.artist-profile')).toContainText('A plain text artist biography.');
  await expect(page.locator('.artist-tours')).toContainText('Arena');
  await expect(page.locator('.artist-tours a').first()).toHaveAttribute('rel', 'noopener noreferrer');
  await page.getByRole('button', { name: 'Hide this artist from concert suggestions' }).click();
  await expect(page.getByRole('button', { name: 'Show this artist in concert suggestions' })).toBeVisible();
});
test('concert shelf reports fetch failures and stale cached dates', async ({ page }) => {
  let calls = 0;
  await page.route('**/api/me/tours/upcoming*', async (route) => {
    calls++;
    if (calls === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: { items: [{ id: 'old-show', artistId: 'artist-old', artistName: 'Saved Artist', startsAt: '2027-01-02T20:00:00Z', venue: 'Old Arena', city: 'Berlin', country: 'Germany', ticketLinks: [], source: 'ticketmaster', attribution: 'Ticketmaster' }], groups: [], total: 1, locationRequired: false, lastUpdated: Date.now() - 13 * 60 * 60_000 } });
  });
  await login(page); await waitForLibrary(page);
  await expect(page.getByText('Upcoming concerts could not be loaded.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('These saved concert dates may be out of date.')).toBeVisible();
  await expect(page.locator('.concert-card')).toContainText('Saved Artist');
});
});

test('available quality sits beside queue state after the library title', async ({ page }) => {
  await login(page); await waitForLibrary(page);
  await page.locator('.card, .shortcut', { hasText: 'First Light' }).first().click();
  const row = page.locator('.trackrow').first();
  const badge = row.locator('.quality-badge.library-quality');
  const title = row.locator('.trackrow-title');
  await expect(badge).toBeVisible({ timeout: 10000 });
  await expect(title).toBeVisible();
  const order = await row.locator('.trackrow-titleline').evaluate((line) => Array.from(line.children).map((item) => item.classList.contains('library-quality') ? 'quality' : item.classList[0]));
  expect(order.indexOf('trackrow-title')).toBeLessThan(order.indexOf('quality'));
  const boxes = await row.locator('.trackrow-titleline').evaluate((line) => {
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, width: box.width };
    };
    return {
      title: rect(line.querySelector('.trackrow-title')!),
      badge: rect(line.querySelector('.library-quality')!),
      line: rect(line),
    };
  });
  expect(boxes.badge.x).toBeGreaterThanOrEqual(boxes.title.x + boxes.title.width);
  expect(boxes.badge.x + boxes.badge.width).toBeLessThanOrEqual(boxes.line.x + boxes.line.width + 0.01);
});

test.describe('artist admin', () => {
test.use({ serviceWorkers: 'block' });
test('admin can manually link an unresolved artist identity', async ({ page }) => {
  await page.route('**/api/admin/artists/unmatched*', (route) => route.fulfill({ json: { items: [{ id: 'artist-1', name: 'Example Artist', mbid: null }] } }));
  let linked: any = null;
  await page.route('**/api/admin/artists/artist-1/match', async (route) => { linked = route.request().postDataJSON(); await route.fulfill({ json: { artistId: 'artist-1', provider: linked.provider, linked: true, matchStatus: 'manual' } }); });
  await login(page); await waitForLibrary(page);
  await page.locator('.navbar-right .avatar').click();
  await page.locator('.avatarmenu button', { hasText: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Manual artist matching' })).toBeVisible();
  await page.getByLabel('Provider').selectOption('musicbrainz');
  await page.getByLabel('External artist ID').fill('a0e9f4d0-1234-4123-8123-a123456789ab');
  await page.getByRole('button', { name: 'Link artist' }).click();
  await expect.poll(() => linked?.externalId).toBe('a0e9f4d0-1234-4123-8123-a123456789ab');
});
});

test('the Conduit UI logs in, shows the library, plays a song, likes it', async ({ page, isMobile }) => {
  const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
  await login(page); await waitForLibrary(page);
  // open the first album card and play the second row
  await page.locator('.card, .shortcut', { hasText: 'First Light' }).first().click();
  await expect(page.locator('.trackrow').first()).toBeVisible({ timeout: 15000 });
  const row = page.locator('.trackrow').nth(1);
  const title = (await row.locator('.trackrow-name, .trackrow-title').first().textContent())!.trim();
  // A phone row plays on one tap (and a second tap on the playing row pauses
  // it, now that "playing" shows from the tap); the desktop row needs two.
  if (isMobile) await row.click(); else await row.dblclick();
  await expect(page.locator('.player button[title="Pause"], .player button[aria-label="Pause"]').first()).toBeVisible({ timeout: 20000 });
  await expect.poll(async () => (await page.locator('.player').textContent()) || '', { timeout: 15000 }).toMatch(/0:0[1-9]|0:[1-5]\d/);
  await expect(page.locator('.player')).toContainText(title.slice(0, 12));
  // like from the row, see it in the store
  if (isMobile) {
    // the phone row has no heart (Conduit hides it); like from the row menu
    // (a different row from the desktop project, which shares the server)
    await page.locator('.trackrow').nth(2).locator('.trackrow-more').click();
    await page.getByText('Add to Liked Songs').click();
  } else {
    await row.locator('.trackrow-like').click();
  }
  await expect.poll(async () => (await (await page.request.get('/api/likes', { headers: { Authorization: `Bearer ${await page.evaluate(() => JSON.parse(localStorage.getItem('slopify.session') || '{}').token || '')}` } })).json()).at, { timeout: 5000 }).not.toEqual({});
  expect(errors.filter((e) => !/ResizeObserver/.test(e))).toEqual([]);
});

test('search, lyrics in now playing, phone tab bar', async ({ page, isMobile }) => {
  await login(page); await waitForLibrary(page);
  // Search: the sidebar/tab bar entry, then the search box
  await page.locator(isMobile ? '.tabbar button' : '.sidebar .navitem', { hasText: 'Search' }).first().click();
  const box = page.locator('input.search');
  await expect(box).toBeVisible({ timeout: 10000 });
  await box.fill('harbour');
  await expect(page.locator('.trackrow').first()).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.trackrow').first()).toContainText(/harbour/i);
  // play it, open now playing, lyrics tab shows lines. Mouse: double-click
  // plays. Phone: a tap on a search result opens its album; a tap there plays.
  if (isMobile) {
    await page.locator('.trackrow').first().click();
    await page.locator('.trackrow', { hasText: /harbour/i }).first().click();
  } else await page.locator('.trackrow').first().dblclick();
  await expect(page.locator('.player button[title="Pause"], .player button[aria-label="Pause"]').first()).toBeVisible({ timeout: 20000 });
  if (isMobile) { await expect(page.locator('.tabbar')).toBeVisible(); await page.locator('.player-row').click(); }
  else await page.locator('.player button[title*="Now playing" i], .player button[aria-label*="Now playing" i], .player .expand').first().click().catch(() => {});
  await expect(page.locator('.fs')).toBeVisible({ timeout: 10000 });
  // desktop: the tab strip at the top; phone: the lyrics glyph in the bottom row
  await page.locator('.fs button[aria-label="Lyrics"]').locator('visible=true').first().click();
  await expect(page.locator('.fs-lyrics .lyric-line').first()).toBeVisible({ timeout: 15000 });
});

// An ask for lyrics that fails (on the TV, 2026-10-26: the answer held up
// past the 8 s timeout) is asked again; it used to stay "we don't have the
// lyrics" until the song changed (a skip away and back).
test.describe('lyrics', () => {
  test.use({ serviceWorkers: 'block' }); // so the route below sees the ask
  test('a lyrics ask that times out is asked again', async ({ page, isMobile }) => {
    test.skip(isMobile, 'the same component on both');
    const asks: string[] = [];
    await page.route((u) => /\/api\/lyrics\/[0-9a-f]{32}$/.test(u.pathname), async (route) => {
      asks.push(route.request().url().split('/').pop()!);
      if (asks.length === 1) { await new Promise((r) => setTimeout(r, 9000)); return route.abort('timedout').catch(() => {}); }
      return route.continue();
    });
    await login(page); await waitForLibrary(page);
    // River Harbour on First Light: a song with lyrics (an .lrc beside it).
    await page.locator('.card, .shortcut', { hasText: 'First Light' }).first().click();
    await expect(page.locator('.trackrow').first()).toContainText('River Harbour', { timeout: 15000 });
    await page.locator('.trackrow').first().dblclick();
    // Paused at once: the fixture songs are 8 s, the next song would bring its own lyrics.
    const pause = page.locator('.player button[title="Pause"], .player button[aria-label="Pause"]').first();
    await expect(pause).toBeVisible({ timeout: 20000 });
    await pause.click();
    await page.locator('.player button[title*="Now playing" i], .player button[aria-label*="Now playing" i], .player .expand').first().click().catch(() => {});
    await expect(page.locator('.fs')).toBeVisible({ timeout: 10000 });
    await page.locator('.fs button[aria-label="Lyrics"]').locator('visible=true').first().click();
    await expect(page.locator('.fs-lyrics .lyric-line').first()).toBeVisible({ timeout: 25000 });
    expect(asks.length).toBeGreaterThan(1);
    expect(new Set(asks).size).toBe(1); // the same song, asked again
  });
});

// The top fade dimmed the first lyric line, so it never looked lit (all platforms, owner
// 2026-11-11). It shows only once the list is scrolled down or a later line is lit.
test('lyrics: no top fade over the first line', async ({ page, isMobile }) => {
  await login(page); await waitForLibrary(page);
  await page.locator('.card, .shortcut', { hasText: 'First Light' }).first().click();
  await expect(page.locator('.trackrow').first()).toContainText('River Harbour', { timeout: 15000 });
  await page.locator('.trackrow').first().dblclick().catch(() => {});
  await page.locator('.trackrow').first().click().catch(() => {});
  const pause = page.locator('.player button[title="Pause"], .player button[aria-label="Pause"]').first();
  await expect(pause).toBeVisible({ timeout: 20000 });
  await pause.click();
  await page.evaluate(() => (window as any).conduit?.player?.seek?.(0));
  if (isMobile) await page.locator('.player-row').click();
  else await page.locator('.player button[title*="Now playing" i], .player button[aria-label*="Now playing" i], .player .expand').first().click().catch(() => {});
  await expect(page.locator('.fs')).toBeVisible({ timeout: 10000 });
  await page.locator('.fs button[aria-label="Lyrics"]').locator('visible=true').first().click();
  const box = page.locator('.fs-lyrics');
  await expect(box.locator('.lyric-line').first()).toBeVisible({ timeout: 25000 });
  const topIsClear = () => box.evaluate((el) => {
    const m = getComputedStyle(el).maskImage || (getComputedStyle(el) as any).webkitMaskImage || '';
    return !/^linear-gradient\((rgba\(0, 0, 0, 0\)|transparent)/.test(m);
  });
  await expect.poll(topIsClear).toBe(true);
  // Scrolled down: the fade is back.
  const scrolls = await box.evaluate((el) => { el.scrollTop = 40; el.dispatchEvent(new Event('scroll')); return el.scrollTop > 1; });
  if (scrolls) await expect.poll(topIsClear).toBe(false);
});

// Phone queue: just the list, no transport (owner 2026-11-11); a swipe down from the top closes it.
test('phone queue: list only, swipe down closes', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'the phone queue page');
  await login(page); await waitForLibrary(page);
  await page.locator('.card, .shortcut', { hasText: 'First Light' }).first().click();
  await expect(page.locator('.trackrow').first()).toContainText('River Harbour', { timeout: 15000 });
  await page.locator('.trackrow').first().click();
  const pause = page.locator('.player button[title="Pause"], .player button[aria-label="Pause"]').first();
  await expect(pause).toBeVisible({ timeout: 20000 });
  await pause.click();
  await page.locator('.player-row').click();
  await expect(page.locator('.fs')).toBeVisible({ timeout: 10000 });
  await page.locator('.fs button[aria-label="Queue"]').locator('visible=true').first().click();
  const panel = page.locator('.rightpanel');
  await expect(panel.locator('.qrow').first()).toBeVisible({ timeout: 10000 });
  await expect(panel.locator('.qrow-swipe-next').first()).toHaveCSS('opacity', '0');
  for (const label of ['Previous', 'Next', 'Shuffle', 'Repeat']) await expect(panel.locator(`button[title="${label}"]`)).toHaveCount(0);
  await panel.locator('.panel-header').evaluate((h) => {
    const r = h.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const touch = (yy: number) => new Touch({ identifier: 1, target: h, clientX: x, clientY: yy });
    h.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(y)], changedTouches: [touch(y)], bubbles: true }));
    h.dispatchEvent(new TouchEvent('touchmove', { touches: [touch(y + 200)], changedTouches: [touch(y + 200)], bubbles: true }));
    h.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [touch(y + 200)], bubbles: true }));
  });
  await expect(panel).toHaveCount(0, { timeout: 5000 });
});

// A socket iOS let die in the background still reads OPEN until it times out;
// a like sent on it was lost and the heart flipped back on the next reconnect.
test('a like is saved even when the session socket is silently dead', async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium', 'one project: the two share the server');
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (d: any) { if ((window as any).__deadSocket) return; return send.call(this, d); };
  });
  await login(page); await waitForLibrary(page);
  await page.locator('.card, .shortcut', { hasText: 'First Light' }).first().click();
  const row = page.locator('.trackrow').nth(5);
  await expect(row).toBeVisible({ timeout: 15000 });
  const auth = { Authorization: `Bearer ${await page.evaluate(() => JSON.parse(localStorage.getItem('slopify.session') || '{}').token || '')}` };
  const before = Object.keys((await (await page.request.get('/api/likes', { headers: auth })).json()).at || {});
  await page.evaluate(() => { (window as any).__deadSocket = true; });
  await row.locator('.trackrow-like').click();
  await expect.poll(async () => Object.keys((await (await page.request.get('/api/likes', { headers: auth })).json()).at || {}).length, { timeout: 8000 }).toBe(before.length + 1);
});
