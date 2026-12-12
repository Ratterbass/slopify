import { test, expect } from '@playwright/test';
import { login } from './helpers';

test('admin can inspect and edit server playback-device access', async ({ page }) => {
  let settings: any = {
    trustedNetworks: [], defaultPolicy: 'trusted_networks_only', adminOverride: true,
    perDevice: {}, noticeDismissed: false, notice: true, envManaged: false,
    currentIp: '203.0.113.42', currentIpTrusted: false,
    devices: [{ id: 'upnp:living-room', name: 'Living room', kind: 'upnp', model: 'Renderer', host: '192.168.1.40', online: true, policy: 'trusted_networks_only' }],
  };
  await page.route('**/api/admin/device-access', async (route) => {
    if (route.request().method() === 'PUT') {
      const patch = route.request().postDataJSON();
      settings = { ...settings, ...patch, perDevice: { ...settings.perDevice, ...(patch.perDevice || {}) } };
      if (patch.noticeDismissed) settings.notice = false;
      if (patch.trustedNetworks === '') settings.trustedNetworks = [];
    }
    await route.fulfill({ json: settings });
  });
  await page.route('**/api/admin/connection-check', (route) => route.fulfill({ json: {
    peer: '172.20.0.5', headers: { 'x-forwarded-for': '203.0.113.42' }, resolvedClientIp: '203.0.113.42', trustedNetwork: false,
    warnings: [{ code: 'proxy-not-trusted', message: 'Forwarded client IPs are ignored until this proxy is trusted.' }],
  } }));

  await login(page);
  await page.locator('.navbar-right .avatar').click();
  await page.locator('.avatarmenu button', { hasText: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Playback devices' })).toBeVisible();
  await expect(page.getByText('No trusted networks are configured. Trusted-only devices are hidden from users; admins can use them while the admin override is on.')).toBeVisible();
  await expect(page.getByText('Your current IP')).toBeVisible();
  await expect(page.getByText('Server devices are now limited to trusted networks by default. Choose Everyone to keep the previous behavior.')).toBeVisible();

  await page.getByLabel('Default access policy').selectOption('everyone');
  await expect.poll(() => settings.defaultPolicy).toBe('everyone');
  await page.getByLabel('Access policy for Living room').selectOption('admins_only');
  await expect.poll(() => settings.perDevice['upnp:living-room']).toBe('admins_only');

  await page.getByText('Connection check').click();
  await page.getByRole('button', { name: 'Check connection' }).click();
  await expect(page.locator('pre')).toContainText('Forwarded client IPs are ignored');
});
