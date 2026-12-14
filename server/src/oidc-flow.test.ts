import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './app.js';
import { config } from './config.js';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'slopify-oidc-flow-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const wrongKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'mock-key', use: 'sig', alg: 'RS256' };
let idp: http.Server;
let issuer = '';
let lastNonce = '';
let app: Awaited<ReturnType<typeof buildServer>>;
let signedUserToken = '';
let tokenClaimOverrides: Record<string, unknown> = {};
let corruptSignature = false;
let lastTokenUsedWrongKey = false;
let expectedChallenge = '';
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const signIdToken = (nonce: string) => {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'mock-key' });
  const body = b64({ iss: issuer, sub: 'person-123', aud: 'slopify-test', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60, nonce, email: 'person@example.test', email_verified: true, preferred_username: 'Mock Person', ...tokenClaimOverrides });
  const content = `${head}.${body}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(content), corruptSignature ? wrongKeys.privateKey : keys.privateKey).toString('base64url');
  return `${content}.${signature}`;
};

beforeAll(async () => {
  idp = http.createServer((req, res) => {
    const url = new URL(req.url || '/', issuer || 'http://127.0.0.1');
    if (url.pathname === '/.well-known/openid-configuration') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['none'] }));
    } else if (url.pathname === '/jwks') {
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ keys: [jwk] }));
    } else if (url.pathname === '/token' && req.method === 'POST') {
      let raw = ''; req.on('data', (c) => raw += c); req.on('end', () => {
        lastTokenUsedWrongKey = corruptSignature;
        const form = new URLSearchParams(raw);
        const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
        if (challenge !== expectedChallenge) { res.statusCode = 400; res.end('bad pkce'); return; }
        res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ access_token: 'discarded-test-access-token', token_type: 'Bearer', expires_in: 60, id_token: signIdToken(lastNonce) }));
      });
    } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  const port = (idp.address() as any).port;
  issuer = `http://127.0.0.1:${port}`;
  config.publicUrl = 'http://localhost:3000';
  config.oidc.enabled = true; config.oidc.issuer = issuer; config.oidc.clientId = 'slopify-test'; config.oidc.clientSecret = '';
  config.oidc.allowHttp = true; config.oidc.autoCreateUsers = true; config.oidc.requireEmailVerified = true;
  config.oidc.allowEmailLinking = false; config.oidc.adminGroup = ''; config.oidc.allowedGroup = '';
  app = await buildServer({ dataDir: DATA });
});

afterAll(async () => { await app.close(); await new Promise<void>((resolve) => idp.close(() => resolve())); fs.rmSync(DATA, { recursive: true, force: true }); });

describe('OIDC authorization code flow', () => {
  it('uses state, nonce and S256 PKCE, validates the signed ID token, then exchanges a single-use ticket', async () => {
    const start = await app.inject({ url: '/auth/oidc/start?returnTo=%2F' });
    expect(start.statusCode).toBe(302);
    const authUrl = new URL(start.headers.location!);
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expectedChallenge = authUrl.searchParams.get('code_challenge')!;
    const nonce = authUrl.searchParams.get('nonce')!;
    lastNonce = nonce;
    const state = authUrl.searchParams.get('state')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    const callback = await app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(state)}&code=mock-code`, headers: { cookie } });
    expect(callback.statusCode).toBe(302);
    expect((await app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(state)}&code=mock-code`, headers: { cookie } })).headers.location).toBe('/login?error=sso');
    const landing = new URL(callback.headers.location!, 'http://slopify.test');
    expect(landing.searchParams.get('returnTo')).toBe('/');
    const ticket = landing.searchParams.get('ticket')!;
    expect(ticket).toBeTruthy();
    expect(lastNonce).toBe(nonce);
    const exchange = await app.inject({ method: 'POST', url: '/api/auth/oidc/exchange', payload: { ticket } });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.json().user.name).toBe('mock-person');
    signedUserToken = exchange.json().token;
    expect((app as any).db.prepare('SELECT local_password FROM users WHERE id=?').get(exchange.json().user.id).local_password).toBe(0);
    expect((await app.inject({ url: '/api/prefs', headers: { authorization: `Bearer ${signedUserToken}` } })).json()).toMatchObject({ phoneQuality: 'lossless-320' });
    expect((await app.inject({ method: 'POST', url: '/api/auth/oidc/exchange', payload: { ticket } })).statusCode).toBe(401);
  });

  it('binds native tickets to the initiating app proof and issues a single-use phone token', async () => {
    const verifier = 'a'.repeat(64); // Expo shell uses a hex-encoded 32-byte verifier.
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const start = await app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: { native: true, device: 'Slopify · test phone', challenge } });
    expect(start.statusCode).toBe(200);
    const authUrl = new URL(start.json().url);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expectedChallenge = authUrl.searchParams.get('code_challenge')!;
    lastNonce = authUrl.searchParams.get('nonce')!;
    const callback = await app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(authUrl.searchParams.get('state')!)}&code=mock-code` });
    expect(callback.statusCode).toBe(302);
    const landing = new URL(callback.headers.location!);
    expect(landing.protocol).toBe('slopify:');
    expect(landing.host).toBe('oidc');
    expect(landing.pathname).toBe('/complete');
    const ticket = landing.searchParams.get('ticket')!;
    expect(ticket).toBeTruthy();
    const deniedExchange = await app.inject({ method: 'POST', url: '/api/auth/oidc/exchange', payload: { ticket, verifier: 'x'.repeat(64) } });
    expect(deniedExchange.statusCode).toBe(401);
    const exchange = await app.inject({ method: 'POST', url: '/api/auth/oidc/exchange', payload: { ticket, verifier } });
    expect(exchange.statusCode).toBe(200);
    const device = (app as any).db.prepare('SELECT kind, device FROM tokens WHERE token=?').get(exchange.json().token);
    expect(device).toEqual({ kind: 'phone', device: 'Slopify · test phone' });
    expect((await app.inject({ method: 'POST', url: '/api/auth/oidc/exchange', payload: { ticket, verifier } })).statusCode).toBe(401);
  });

  it('returns a native callback error when native identity validation fails', async () => {
    tokenClaimOverrides = { email_verified: false };
    const verifier = 'n'.repeat(43);
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const start = await app.inject({ method: 'POST', url: '/api/auth/oidc/start', payload: { native: true, device: 'Slopify test', challenge } });
    const authUrl = new URL(start.json().url);
    expectedChallenge = authUrl.searchParams.get('code_challenge')!;
    lastNonce = authUrl.searchParams.get('nonce')!;
    const callback = await app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(authUrl.searchParams.get('state')!)}&code=mock-code` });
    expect(callback.headers.location).toBe('slopify://oidc/complete?error=sso');
    tokenClaimOverrides = {};
  });

  it('links an identity only through an authenticated account flow', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/auth/oidc/link/start', headers: { authorization: `Bearer ${signedUserToken}` }, payload: {} });
    expect(start.statusCode).toBe(200);
    const authUrl = new URL(start.json().url);
    lastNonce = authUrl.searchParams.get('nonce')!; expectedChallenge = authUrl.searchParams.get('code_challenge')!;
    const cookie = String(start.headers['set-cookie']).split(';')[0];
    const callback = await app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(authUrl.searchParams.get('state')!)}&code=link-code`, headers: { cookie } });
    expect(callback.headers.location).toBe('/?sso=linked');
    const identities = (await app.inject({ url: '/api/auth/identities', headers: { authorization: `Bearer ${signedUserToken}` } })).json().identities;
    expect(identities).toHaveLength(1);
    expect((await app.inject({ method: 'DELETE', url: `/api/auth/identities/${identities[0].id}`, headers: { authorization: `Bearer ${signedUserToken}` } })).statusCode).toBe(400);
  });

  it('rejects a callback from another browser binding', async () => {
    const start = await app.inject({ url: '/auth/oidc/start' });
    const state = new URL(start.headers.location!).searchParams.get('state')!;
    const callback = await app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(state)}&code=mock-code`, headers: { cookie: 'slopify_oidc=wrong' } });
    expect(callback.headers.location).toBe('/login?error=sso');
    const failure = (app as any).db.prepare("SELECT details FROM audit_events WHERE event='auth.oidc.failure' ORDER BY at DESC LIMIT 1").get();
    expect(JSON.parse(failure.details).reason).toBe('browser_cookie_mismatch');
  });

  it('uses a normal browser cookie name for OIDC callbacks', async () => {
    const start = await app.inject({ url: '/auth/oidc/start' });
    expect(String(start.headers['set-cookie'])).toContain('slopify_oidc=');
    expect(String(start.headers['set-cookie'])).not.toContain('__Host-');
  });

  it('rejects nonce mismatch and a bad signature without provisioning a user', async () => {
    const attempt = async (overrides: Record<string, unknown>, corrupt: boolean) => {
      tokenClaimOverrides = overrides; corruptSignature = corrupt;
      const start = await app.inject({ url: '/auth/oidc/start' });
      const authUrl = new URL(start.headers.location!);
      lastNonce = authUrl.searchParams.get('nonce')!; expectedChallenge = authUrl.searchParams.get('code_challenge')!;
      const cookie = String(start.headers['set-cookie']).split(';')[0];
      return app.inject({ url: `/auth/oidc/callback?state=${encodeURIComponent(authUrl.searchParams.get('state')!)}&code=mock-code`, headers: { cookie } });
    };
    try {
      expect((await attempt({ nonce: 'wrong-nonce' }, false)).headers.location).toBe('/login?error=sso');
      const badSignature = await attempt({}, true);
      expect(lastTokenUsedWrongKey).toBe(true);
      expect(badSignature.headers.location).toBe('/login?error=sso');
      for (const claims of [
        { iss: 'https://wrong-issuer.example' },
        { aud: 'wrong-client' },
        { exp: Math.floor(Date.now() / 1000) - 60 },
        { email_verified: false },
      ]) expect((await attempt(claims, false)).headers.location).toBe('/login?error=sso');
      expect((app as any).db.prepare('SELECT COUNT(*) n FROM user_identities').get().n).toBe(1);
    } finally { tokenClaimOverrides = {}; corruptSignature = false; }
  });
});
