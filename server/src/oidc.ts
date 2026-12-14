import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import type { DB } from './db.js';
import { config } from './config.js';
import { token as newToken, userId } from './ids.js';
import { publicUser, seedNewUserPrefs, type User } from './auth.js';
import { auditEvent } from './audit.js';
import { passwordLoginEnabled, setRuntimePasswordRecovery } from './security-settings.js';

const TX_TTL = 10 * 60_000;
const TICKET_TTL = 60_000;
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const oidcChallenge = (s: string) => crypto.createHash('sha256').update(s).digest('base64url');
const safeReturn = (s: unknown) => typeof s === 'string' && s.startsWith('/') && !s.startsWith('//') && !/[\\\r\n]/.test(s) ? s : '/';
const claim = (claims: Record<string, unknown>, key: string) => typeof claims[key] === 'string' ? String(claims[key]).trim() : '';
const groups = (claims: Record<string, unknown>, key: string): string[] => Array.isArray(claims[key]) ? (claims[key] as unknown[]).filter((x): x is string => typeof x === 'string') : [];

export type OidcHealth = { ready: boolean; checkedAt: number | null; error?: string };

export async function registerOidc(app: FastifyInstance, db: DB) {
  if (config.oidc.enabled) {
    if (!config.publicUrl) throw new Error('OIDC_ENABLED=1 requires PUBLIC_URL with the public HTTPS origin');
    if (!config.oidc.issuer) throw new Error('OIDC_ENABLED=1 requires OIDC_ISSUER_URL');
    if (!config.oidc.clientId) throw new Error('OIDC_ENABLED=1 requires OIDC_CLIENT_ID');
    if (!config.oidc.scopes.includes('openid')) throw new Error('OIDC_SCOPES must include openid');
    let publicHost: URL, issuerHost: URL;
    try { publicHost = new URL(config.publicUrl); issuerHost = new URL(config.oidc.issuer); }
    catch { throw new Error('PUBLIC_URL and OIDC_ISSUER_URL must be valid absolute URLs'); }
    const local = (u: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (publicHost.protocol !== 'https:' && !(config.oidc.allowHttp && publicHost.protocol === 'http:' && local(publicHost))) throw new Error('OIDC PUBLIC_URL must use HTTPS (HTTP is allowed for localhost development only)');
    if (issuerHost.protocol !== 'https:' && !(config.oidc.allowHttp && issuerHost.protocol === 'http:' && local(issuerHost))) throw new Error('OIDC_ISSUER_URL must use HTTPS (HTTP is allowed for localhost development only)');
    const manual = [config.oidc.authorizationEndpoint, config.oidc.tokenEndpoint, config.oidc.jwksUri].filter(Boolean).length;
    if (manual !== 0 && manual !== 3) throw new Error('Manual OIDC configuration requires OIDC_AUTHORIZATION_ENDPOINT, OIDC_TOKEN_ENDPOINT and OIDC_JWKS_URI together');
  }
  let clientConfig: oidc.Configuration | null = null;
  let loadedAt = 0;
  const health: OidcHealth = { ready: false, checkedAt: null };
  const redirectUri = config.publicUrl ? `${config.publicUrl}/auth/oidc/callback` : '';
  // A browser may open the login from HTTP (for example a LAN address) and
  // return to the HTTPS PUBLIC_URL. The __Host- prefix is rejected when the
  // start response is HTTP, so use the normal cookie name with Secure/HttpOnly.
  const browserCookieName = 'slopify_oidc';
  const safeFetch: oidc.CustomFetch = async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'https:' && !(config.oidc.allowHttp && url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname))) throw new Error('OIDC endpoints must use HTTPS');
    if (url.username || url.password) throw new Error('OIDC endpoint URL must not contain credentials');
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
    const response = await fetch(input, { ...init, signal, redirect: 'manual' } as RequestInit);
    if (response.status >= 300 && response.status < 400) throw new Error('OIDC endpoint redirects are not accepted');
    const length = Number(response.headers.get('content-length') || 0);
    if (length > 1024 * 1024) throw new Error('OIDC response is too large');
    const body = await response.arrayBuffer();
    if (body.byteLength > 1024 * 1024) throw new Error('OIDC response is too large');
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  async function getClient(force = false) {
    if (!config.oidc.enabled) throw new Error('SSO is not enabled');
    if (!config.publicUrl || !redirectUri) throw new Error('PUBLIC_URL is required for SSO');
    const issuer = new URL(config.oidc.issuer);
    if (!['https:'].includes(issuer.protocol) && !(config.oidc.allowHttp && (issuer.hostname === 'localhost' || issuer.hostname === '127.0.0.1'))) throw new Error('OIDC_ISSUER_URL must use HTTPS');
    if (!config.oidc.clientId) throw new Error('OIDC_CLIENT_ID is required');
    if (!force && clientConfig && Date.now() - loadedAt < 60 * 60_000) return clientConfig;
    const metadata: Partial<oidc.ClientMetadata> = { redirect_uris: [redirectUri], response_types: ['code'], token_endpoint_auth_method: config.oidc.clientSecret ? 'client_secret_post' : 'none', id_token_signed_response_alg: 'RS256' };
    const auth = config.oidc.clientSecret ? undefined : oidc.None();
    const manual = config.oidc.authorizationEndpoint || config.oidc.tokenEndpoint || config.oidc.jwksUri;
    let c: oidc.Configuration;
    if (manual) {
      if (!config.oidc.authorizationEndpoint || !config.oidc.tokenEndpoint || !config.oidc.jwksUri) throw new Error('manual OIDC endpoints require AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT and JWKS_URI');
      c = new oidc.Configuration({ issuer: issuer.href.replace(/\/$/, ''), authorization_endpoint: config.oidc.authorizationEndpoint, token_endpoint: config.oidc.tokenEndpoint, jwks_uri: config.oidc.jwksUri, userinfo_endpoint: config.oidc.userinfoEndpoint || undefined, end_session_endpoint: config.oidc.endSessionEndpoint || undefined }, config.oidc.clientId, config.oidc.clientSecret || metadata, auth);
      c[oidc.customFetch] = safeFetch;
      oidc.enableNonRepudiationChecks(c);
    } else {
      c = await oidc.discovery(issuer, config.oidc.clientId, config.oidc.clientSecret || metadata, auth, { [oidc.customFetch]: safeFetch, timeout: 8, execute: [...(config.oidc.allowHttp ? [oidc.allowInsecureRequests] : []), oidc.enableNonRepudiationChecks] });
    }
    const jwksUri = c.serverMetadata().jwks_uri;
    if (!jwksUri) throw new Error('identity provider has no JWKS endpoint');
    const jwksResponse = await safeFetch(jwksUri, { body: null, headers: {}, method: 'GET', redirect: 'manual' });
    if (!jwksResponse.ok) throw new Error('identity provider JWKS unavailable');
    const jwks = await jwksResponse.json();
    if (!Array.isArray((jwks as any)?.keys) || (jwks as any).keys.length > 100) throw new Error('invalid identity provider JWKS');
    clientConfig = c; loadedAt = Date.now(); health.ready = true; health.checkedAt = loadedAt; delete health.error;
    return c;
  }
  const refreshHealth = async () => { try { await getClient(true); } catch (e: any) { health.ready = false; health.checkedAt = Date.now(); health.error = String(e?.message || 'provider unavailable').slice(0, 180); app.log.warn('OIDC provider discovery/JWKS check failed'); } };
  if (config.oidc.enabled) await refreshHealth();
  const disabledInDb = (db.prepare("SELECT v FROM kv WHERE k='security:password-login'").get() as any)?.v === '0';
  const linkedAdmin = config.oidc.issuer ? (db.prepare("SELECT COUNT(*) n FROM users u WHERE u.role='admin' AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id AND i.issuer=?)").get(config.oidc.issuer) as any).n > 0 : false;
  if (disabledInDb && !config.passwordLoginForceEnable && (!health.ready || !linkedAdmin)) {
    db.prepare("INSERT INTO kv(k,v) VALUES('security:password-login','1') ON CONFLICT(k) DO UPDATE SET v='1'").run();
    app.log.error('OIDC unavailable while password login was disabled; password login has been re-enabled as a recovery measure');
  }
  if (config.passwordLoginEnv === false && !config.passwordLoginForceEnable && (!config.oidc.enabled || !health.ready || !linkedAdmin)) throw new Error('PASSWORD_LOGIN_ENABLED=0 requires a healthy OIDC provider and a linked administrator; use PASSWORD_LOGIN_FORCE_ENABLE=1 for break-glass recovery');
  if (config.passwordLoginForceEnable) app.log.error('PASSWORD_LOGIN_FORCE_ENABLE is active: password login is forcibly enabled');
  const monitor = setInterval(() => {
    if (!config.oidc.enabled) return;
    void refreshHealth().then(() => {
      const disabled = (db.prepare("SELECT v FROM kv WHERE k='security:password-login'").get() as any)?.v === '0';
      const linked = config.oidc.issuer && (db.prepare("SELECT COUNT(*) n FROM users u WHERE u.role='admin' AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id AND i.issuer=?)").get(config.oidc.issuer) as any).n > 0;
      if (config.passwordLoginEnv === false && !config.passwordLoginForceEnable) setRuntimePasswordRecovery(!health.ready || !linked);
      if ((disabled || config.passwordLoginEnv === false) && !config.passwordLoginForceEnable && (!health.ready || !linked)) {
        db.prepare("UPDATE kv SET v='1' WHERE k='security:password-login'").run();
        setRuntimePasswordRecovery(true);
        app.log.error('OIDC became unavailable while password login was disabled; password login has been re-enabled');
      }
    });
  }, 60_000);
  monitor.unref();
  app.addHook('onClose', async () => clearInterval(monitor));

  app.get('/api/auth/oidc/config', async () => ({ enabled: config.oidc.enabled, providerName: config.oidc.providerName, buttonIcon: config.oidc.buttonIcon, passwordLoginEnabled: passwordLoginEnabled(db) }));

  async function start(req: FastifyRequest, reply: FastifyReply, intent: 'login' | 'link', user?: User) {
    const c = await getClient();
    db.prepare('DELETE FROM oidc_transactions WHERE created_at < ?').run(Date.now() - TX_TTL);
    const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
    const browser = newToken();
    const body = req.body as any;
    const nativeDevice = intent === 'login' && body?.native === true
      ? String(body.device || 'Slopify mobile')
        // eslint-disable-next-line no-control-regex -- strip non-printable client labels before persistence
        .replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'Slopify mobile'
      : null;
    const nativeChallenge = nativeDevice && typeof body?.challenge === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.challenge)
      ? body.challenge
      : null;
    if (nativeDevice && body?.challenge != null && !nativeChallenge) throw new Error('invalid native OIDC challenge');
    const returnTo = nativeDevice ? '/__native_oidc__' : safeReturn((req.query as any)?.returnTo ?? body?.returnTo);
    db.prepare('INSERT INTO oidc_transactions (state, nonce, verifier, intent, user_id, return_to, browser_hash, created_at, native_device, native_challenge) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(state, nonce, verifier, intent, user?.id ?? null, returnTo, hash(browser), Date.now(), nativeDevice, nativeChallenge);
    const url = oidc.buildAuthorizationUrl(c, {
      redirect_uri: redirectUri, response_type: 'code', scope: config.oidc.scopes.join(' '), state, nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
    });
    reply.header('Set-Cookie', `${browserCookieName}=${browser}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${redirectUri.startsWith('https:') ? '; Secure' : ''}`);
    return { url: url.href };
  }
  app.get('/auth/oidc/start', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { const r = await start(req, reply, 'login'); return reply.redirect(r.url); }
    catch { app.log.warn('OIDC login could not start'); return reply.code(503).type('text/plain').send('Single sign-on is temporarily unavailable.'); }
  });
  app.post('/api/auth/oidc/start', async (req, reply) => {
    try { const r = await start(req, reply, 'login'); return r; }
    catch { app.log.warn('OIDC login could not start'); return reply.code(503).send({ error: 'single sign-on is temporarily unavailable' }); }
  });
  app.post('/api/auth/oidc/link/start', { preHandler: (app as any).requireUser }, async (req, reply) => {
    try { return await start(req, reply, 'link', (req as any).user); }
    catch { app.log.warn('OIDC link could not start'); return reply.code(503).send({ error: 'single sign-on is temporarily unavailable' }); }
  });

  app.get('/auth/oidc/callback', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const q = req.query as any;
    const state = typeof q.state === 'string' ? q.state : '';
    const tx = db.prepare('SELECT * FROM oidc_transactions WHERE state = ?').get(state) as any;
    db.prepare('DELETE FROM oidc_transactions WHERE state = ?').run(state);
    const cookie = String(req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${browserCookieName}=`))?.slice(browserCookieName.length + 1) || '';
    reply.header('Set-Cookie', `${browserCookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${redirectUri.startsWith('https:') ? '; Secure' : ''}`);
    const native = !!tx?.native_device;
    const reason = !tx ? 'transaction_missing' : Date.now() - tx.created_at > TX_TTL ? 'transaction_expired' : (!native && !cookie) ? 'browser_cookie_missing' : (!native && hash(cookie) !== tx.browser_hash) ? 'browser_cookie_mismatch' : q.error ? 'provider_denied' : null;
    if (reason) {
      app.log.warn({ reason }, 'OIDC callback rejected before token validation');
      auditEvent(db, req, 'auth.oidc.failure', null, null, null, { reason });
      if (tx?.native_device) return reply.redirect('slopify://oidc/complete?error=sso');
      return reply.redirect('/login?error=sso');
    }
    try {
      const c = await getClient();
      const callback = new URL(`${redirectUri}?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]))}`);
      const tokens = await oidc.authorizationCodeGrant(c, callback, { expectedState: tx.state, expectedNonce: tx.nonce, pkceCodeVerifier: tx.verifier });
      const claims = tokens.claims() as Record<string, unknown>;
      const issuer = String(c.serverMetadata().issuer || config.oidc.issuer);
      const sub = claim(claims, 'sub');
      if (!sub) throw new Error('ID token missing subject');
      const email = claim(claims, config.oidc.emailClaim);
      const emailVerified = claims.email_verified === true;
      if (config.oidc.requireEmailVerified && (!email || !emailVerified)) throw new Error('verified email is required');
      const groupList = groups(claims, config.oidc.groupsClaim);
      if (config.oidc.allowedGroup && !groupList.includes(config.oidc.allowedGroup)) throw new Error('user is not in an allowed group');
      const now = Date.now();
      const identity = db.prepare('SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?').get(issuer, sub) as any;
      let uid: string | undefined;
      if (tx.intent === 'link') {
        uid = String(tx.user_id || '');
        if (!uid || !db.prepare('SELECT 1 FROM users WHERE id = ?').get(uid)) throw new Error('linking user no longer exists');
        if (identity && identity.user_id !== uid) throw new Error('identity is already linked to another account');
        if (!identity) db.prepare('INSERT INTO user_identities (user_id, issuer, subject, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)').run(uid, issuer, sub, email || null, now, now);
        else db.prepare('UPDATE user_identities SET email = ?, last_login_at = ? WHERE issuer = ? AND subject = ?').run(email || null, now, issuer, sub);
        auditEvent(db, req, 'identity.link', uid, null, uid, { issuer });
        const returnUrl = new URL(safeReturn(tx.return_to), 'http://slopify.invalid');
        returnUrl.searchParams.set('sso', 'linked');
        return reply.redirect(`${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`);
      }
      if (identity) uid = identity.user_id;
      else {
        const verified = emailVerified;
        if (config.oidc.allowEmailLinking && verified && email) {
          // Email is only eligible as a link key if it matches an existing email identity/profile field.
          const byEmail = db.prepare("SELECT id FROM users WHERE json_extract((SELECT json FROM prefs WHERE user_id = users.id), '$.email') = ? COLLATE NOCASE").get(email) as any;
          if (byEmail) uid = byEmail.id;
        }
        if (!uid) {
          if (!config.oidc.autoCreateUsers) throw new Error('This account is not linked. Ask an administrator to link it or enable account creation.');
          const raw = claim(claims, config.oidc.usernameClaim) || email.split('@')[0] || `user-${sub.slice(0, 8)}`;
          const base = raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 24) || 'user';
          let name = base, suffix = 1;
          while (db.prepare('SELECT 1 FROM users WHERE name = ? COLLATE NOCASE').get(name)) name = `${base.slice(0, 26)}-${suffix++}`;
          uid = userId();
          const admin = !!config.oidc.adminGroup && groupList.includes(config.oidc.adminGroup);
          db.prepare('INSERT INTO users (id,name,pass_hash,role,must_change_pw,created,local_password) VALUES (?,?,?,?,0,?,0)').run(uid, name, await import('argon2').then((a) => a.default.hash(newToken(), { type: a.default.argon2id })), admin ? 'admin' : 'user', now);
          seedNewUserPrefs(db, uid);
        }
      }
      if (!identity) db.prepare('INSERT INTO user_identities (user_id,issuer,subject,email,created_at,last_login_at) VALUES (?,?,?,?,?,?)').run(uid!, issuer, sub, email || null, now, now);
      else db.prepare('UPDATE user_identities SET email = ?, last_login_at = ? WHERE issuer = ? AND subject = ?').run(email || null, now, issuer, sub);
      let roleChanged = false;
      if (config.oidc.adminGroup) {
        const isAdmin = groupList.includes(config.oidc.adminGroup);
        const row = db.prepare('SELECT role FROM users WHERE id = ?').get(uid!) as any;
        if (isAdmin && row?.role !== 'admin') { db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(uid!); roleChanged = true; }
        if (!isAdmin && row?.role === 'admin') {
          const admins = (db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin'").get() as any).n;
          if (admins > 1) { db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(uid!); roleChanged = true; }
          else app.log.error({ userId: uid }, 'OIDC role sync refused to remove the last admin');
        }
      }
      if (roleChanged) {
        const tokens = db.prepare('SELECT token FROM tokens WHERE user_id = ?').all(uid!) as any[];
        db.prepare('DELETE FROM tokens WHERE user_id = ?').run(uid!);
        for (const token of tokens) (app as any).sessionRevoke?.(token.token);
        auditEvent(db, req, 'user.role.sync', uid!, null, uid!, { role: groupList.includes(config.oidc.adminGroup) ? 'admin' : 'user' });
      }
      const device = native ? tx.native_device : 'OIDC browser login', kind = native ? 'phone' : 'web';
      const ticket = newToken();
      db.prepare('INSERT INTO oidc_tickets (ticket_hash,user_id,device,kind,expires_at,client_challenge) VALUES (?,?,?,?,?,?)').run(hash(ticket), uid!, device, kind, now + TICKET_TTL, tx.native_challenge || null);
      db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now, uid!);
      auditEvent(db, req, 'auth.oidc.success', uid!, null, uid!, { issuer });
      if (native) return reply.redirect(`slopify://oidc/complete?ticket=${encodeURIComponent(ticket)}`);
      return reply.redirect(`/auth/oidc/complete?ticket=${encodeURIComponent(ticket)}&returnTo=${encodeURIComponent(safeReturn(tx.return_to))}`);
    } catch {
      app.log.warn({ state: state.slice(0, 8) }, 'OIDC callback failed validation');
      auditEvent(db, req, 'auth.oidc.failure', null, null, null, { reason: 'callback validation failed' });
      return reply.redirect(native ? 'slopify://oidc/complete?error=sso' : '/login?error=sso');
    }
  });

  app.post('/api/auth/oidc/exchange', async (req, reply) => {
    const body = req.body as any;
    const ticket = String(body?.ticket || '');
    if (!ticket || ticket.length > 256) return reply.code(401).send({ error: 'invalid or expired sign-in' });
    const verifier = typeof body?.verifier === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(body.verifier) ? body.verifier : null;
    const token = newToken();
    const exchange = db.transaction(() => {
      const row = db.prepare('SELECT t.user_id,t.device,t.kind,t.client_challenge,u.id,u.name,u.role,u.must_change_pw FROM oidc_tickets t JOIN users u ON u.id=t.user_id WHERE t.ticket_hash=? AND t.expires_at>?').get(hash(ticket), Date.now()) as any;
      if (!row) return null;
      // Older native clients did not send a proof. Keep those tickets working;
      // all current native builds bind the exchange to a secret kept in secure storage.
      if (row.client_challenge && (!verifier || oidcChallenge(verifier) !== row.client_challenge)) return null;
      db.prepare('DELETE FROM oidc_tickets WHERE ticket_hash=?').run(hash(ticket));
      db.prepare('INSERT INTO tokens (token,user_id,device,kind,created,last_seen) VALUES (?,?,?,?,?,?)').run(token, row.user_id, row.device, row.kind, Date.now(), Date.now());
      return row;
    });
    const row = exchange();
    if (!row) return reply.code(401).send({ error: 'invalid or expired sign-in' });
    return { token, user: publicUser(row) };
  });
  app.post('/api/auth/oidc/logout', { preHandler: (app as any).requireUser }, async (req) => {
    db.prepare('DELETE FROM tokens WHERE token = ?').run((req as any).tokenId);
    const userId = (req as any).user.id;
    auditEvent(db, req, 'auth.logout', userId, null, userId, { provider: true });
    let logoutUrl: string | null = null;
    if (config.oidc.enabled && config.publicUrl) {
      try {
        const c = await getClient();
        if (c.serverMetadata().end_session_endpoint) logoutUrl = oidc.buildEndSessionUrl(c, { post_logout_redirect_uri: config.publicUrl }).href;
      } catch { app.log.warn('OIDC provider logout could not be prepared'); }
    }
    return { ok: true, url: logoutUrl };
  });
  app.get('/api/auth/identities', { preHandler: (app as any).requireUser }, async (req) => ({ identities: db.prepare('SELECT id,issuer,email,created_at,last_login_at FROM user_identities WHERE user_id=? ORDER BY created_at').all((req as any).user.id) }));
  app.delete('/api/auth/identities/:id', { preHandler: (app as any).requireUser }, async (req, reply) => {
    const uid = (req as any).user.id;
    const id = Number((req.params as any).id);
    const identity = db.prepare('SELECT id FROM user_identities WHERE id=? AND user_id=?').get(id, uid);
    if (!identity) return reply.code(404).send({ error: 'identity not found' });
    const other = (db.prepare('SELECT COUNT(*) n FROM user_identities WHERE user_id=?').get(uid) as any).n > 1;
    const local = (db.prepare('SELECT local_password FROM users WHERE id=?').get(uid) as any)?.local_password;
    if (!other && (!local || !passwordLoginEnabled(db))) return reply.code(400).send({ error: 'add another usable sign-in method before unlinking this identity' });
    if (!passwordLoginEnabled(db)) {
      const owner = db.prepare('SELECT role FROM users WHERE id=?').get(uid) as any;
      const others = (db.prepare("SELECT COUNT(*) n FROM users u WHERE u.role='admin' AND u.id<>? AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id AND i.issuer=?)").get(uid, config.oidc.issuer) as any).n;
      if (owner?.role === 'admin' && !others) return reply.code(409).send({ error: 'link another administrator before removing this identity' });
    }
    db.prepare('DELETE FROM user_identities WHERE id=? AND user_id=?').run(id, uid);
    auditEvent(db, req, 'identity.unlink', uid, null, uid, {});
    return { ok: true };
  });
  app.post('/api/auth/pair/start', { preHandler: (app as any).requireUser }, async (req) => {
    db.prepare('DELETE FROM oidc_tickets WHERE expires_at < ?').run(Date.now());
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const code = Array.from({ length: 10 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    const expires = Date.now() + 5 * 60_000;
    db.prepare('INSERT INTO oidc_tickets (ticket_hash,user_id,device,kind,expires_at) VALUES (?,?,?,\'pair\',?)').run(hash(code), (req as any).user.id, 'Paired device', expires);
    return { code, expires };
  });
  app.post('/api/auth/pair/exchange', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = req.body as any;
    const code = typeof body?.code === 'string' ? body.code.toUpperCase() : '';
    const device = typeof body?.device === 'string' ? body.device.trim().slice(0, 80) : 'Paired device';
    const kind = ['desktop', 'phone', 'web'].includes(body?.kind) ? body.kind : 'phone';
    const ticketHash = hash(code);
    const row = db.prepare("SELECT user_id FROM oidc_tickets WHERE ticket_hash=? AND kind='pair' AND expires_at>?").get(ticketHash, Date.now()) as any;
    db.prepare("DELETE FROM oidc_tickets WHERE ticket_hash=? AND kind='pair'").run(ticketHash);
    if (!row) return reply.code(401).send({ error: 'invalid or expired pairing code' });
    const token = newToken();
    db.prepare('INSERT INTO tokens (token,user_id,device,kind,created,last_seen) VALUES (?,?,?,?,?,?)').run(token, row.user_id, device || 'Paired device', kind, Date.now(), Date.now());
    return { token, user: publicUser(db.prepare('SELECT id,name,role,must_change_pw FROM users WHERE id=?').get(row.user_id) as User) };
  });
  app.get('/api/admin/security', { preHandler: (app as any).requireAdmin }, async () => ({ passwordLoginEnabled: passwordLoginEnabled(db), passwordLoginEnv: config.passwordLoginEnv, forceEnable: config.passwordLoginForceEnable, oidc: { enabled: config.oidc.enabled, providerName: config.oidc.providerName, ready: health.ready, checkedAt: health.checkedAt }, recentEvents: db.prepare('SELECT id,at,actor_name,event,target,ip,details FROM audit_events ORDER BY id DESC LIMIT 20').all() }));
  app.patch('/api/admin/security', { preHandler: (app as any).requireAdmin }, async (req, reply) => {
    const enabled = (req.body as any)?.passwordLoginEnabled;
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'passwordLoginEnabled must be boolean' });
    if (config.passwordLoginEnv !== null) return reply.code(409).send({ error: 'password login is controlled by PASSWORD_LOGIN_ENABLED' });
    if (!enabled) {
      await refreshHealth();
      const usableAdmin = (db.prepare("SELECT COUNT(*) n FROM users u WHERE u.role='admin' AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id AND i.issuer=?)").get(config.oidc.issuer) as any).n;
      if (!config.oidc.enabled || !health.ready || !usableAdmin) return reply.code(409).send({ error: 'link an administrator to a healthy SSO provider before disabling password login' });
    }
    db.prepare("INSERT INTO kv(k,v) VALUES('security:password-login',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(enabled ? '1' : '0');
    auditEvent(db, req, 'security.password_login', (req as any).user.id, null, null, { enabled });
    return { passwordLoginEnabled: enabled };
  });
}


