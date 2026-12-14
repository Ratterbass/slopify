import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './app.js';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-oidc-'));
let app: Awaited<ReturnType<typeof buildServer>>;
let admin = '';
beforeAll(async () => {
  app = await buildServer({ dataDir: DATA });
  admin = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'admin' } })).json().token;
  await app.inject({ method: 'POST', url: '/api/auth/password', headers: { authorization: `Bearer ${admin}` }, payload: { password: 'a secure test password' } });
});
afterAll(async () => { await app.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

describe('OIDC public surface and password-login gate', () => {
  it('exposes only non-secret OIDC configuration and rejects an unissued ticket', async () => {
    const config = await app.inject({ url: '/api/auth/oidc/config' });
    expect(config.statusCode).toBe(200);
    expect(config.json()).toMatchObject({ enabled: false, passwordLoginEnabled: true });
    expect(JSON.stringify(config.json())).not.toMatch(/secret|issuer|clientId/i);
    expect((await app.inject({ method: 'POST', url: '/api/auth/oidc/exchange', payload: { ticket: 'not-a-ticket' } })).statusCode).toBe(401);
  });

  it('sets baseline security headers and does not reflect arbitrary origins', async () => {
    const r = await app.inject({ url: '/api/healthz', headers: { origin: 'https://attacker.example' } });
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['permissions-policy']).toContain('microphone=()');
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('blocks every password accepting API when password login is disabled', async () => {
    const headers = { authorization: `Bearer ${admin}` };
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers });
    const invite = inv.json().code;
    const registered = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { invite, username: 'pw-user', password: 'a user password 1' } });
    expect(registered.statusCode).toBe(200);
    const target = registered.json().user.id;
    expect((await app.inject({ url: '/api/prefs', headers: { authorization: `Bearer ${registered.json().token}` } })).json()).toMatchObject({ phoneQuality: 'lossless-320' });
    (app as any).db.prepare("INSERT INTO kv(k,v) VALUES('security:password-login','0')").run();
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'a secure test password' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/register', payload: { invite, username: 'pw-user2', password: 'a user password 2' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/password', headers, payload: { current: 'a secure test password', password: 'another secure password' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/users/${target}/password`, headers, payload: {} })).statusCode).toBe(403);
  });

  it('refuses to disable passwords without a healthy linked OIDC administrator', async () => {
    const r = await app.inject({ method: 'PATCH', url: '/api/admin/security', headers: { authorization: `Bearer ${admin}` }, payload: { passwordLoginEnabled: false } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/healthy SSO provider/);
  });

  it('pairs one native device with a short-lived single-use code', async () => {
    const headers = { authorization: `Bearer ${admin}` };
    const start = await app.inject({ method: 'POST', url: '/api/auth/pair/start', headers, payload: {} });
    expect(start.statusCode).toBe(200);
    const code = start.json().code;
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    const pair = await app.inject({ method: 'POST', url: '/api/auth/pair/exchange', payload: { code, device: 'Test phone', kind: 'phone' } });
    expect(pair.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${pair.json().token}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/pair/exchange', payload: { code } })).statusCode).toBe(401);
  });
});
