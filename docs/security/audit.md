# Security audit

Status: code review and regression tests completed 2026-12-10. This is not a penetration test. The changes reduce several concrete risks, but the open items below remain release follow-ups.

## Threat model summary

Protect account credentials and bearer tokens, users' playlists and profile data, private library files, administrator controls, and the integrity of shared links. The main threats are remote unauthenticated callers, a malicious or compromised household user, a stolen device/token, hostile content or metadata, and a compromised/misconfigured identity provider. HTTPS at the reverse proxy protects traffic outside the trusted LAN; `TRUSTED_PROXIES`, `TRUSTED_NETWORKS` and `PUBLIC_URL` define the server's deployment boundary. Public share tokens intentionally grant limited access to the selected shared resource until expiry or revocation. Slopify does not currently assume that a same-origin XSS attacker can be contained: browser tokens are readable by JavaScript, and strict nonce-based CSP remains open.

This review did not include a live network penetration test, container runtime assessment, or third-party IdP exercise. The status list below records what is fixed, mitigated, or still open so those checks can be planned explicitly.

## Critical

- **None confirmed** in the reviewed areas.

## High

- **First-run default credential — fixed.** New production databases now refuse the `ADMIN_PASS=admin` default and require an explicit password or `ADMIN_PASS_FILE`. Existing databases are unaffected. (`server/src/auth.ts`)
- **Bearer token lifetime — partially fixed.** Human web, desktop, and phone sessions expire after 30 days idle or 90 days absolute. Service, household, and speaker tokens remain non-expiring for compatibility; query tokens for media remain supported and can appear in browser or proxy logs. Migrate these to short-lived media grants in a follow-up. (`server/src/auth.ts`)
- **Browser bearer storage — open.** The web app stores its opaque bearer token in `localStorage`; a successful XSS could exfiltrate it. The lifetime cap limits exposure but does not prevent token theft. A migration to an HttpOnly session cookie needs a compatible CSRF design across web routes and should be prioritized with the strict-CSP work. (`web/src/api/slopify.js`, `server/src/app.ts`)
- **Reflected CORS origins — fixed.** CORS is same-origin by default; `CORS_ORIGINS` is an exact allowlist and credentialed CORS is disabled. (`server/src/app.ts`)
- **Invite codes in plaintext — fixed for new invites.** New codes are stored as SHA-256 hashes, single-use and seven-day. Existing plaintext invites retain compatibility until consumed or expired. (`server/src/auth.ts`)
- **Secret-file support — mostly fixed.** `*_FILE` support is available for admin, OIDC, Lidarr, slskd, Spotify, brain and TheAudioDB secrets. Review future integrations to use the helper. No secret values are returned by the public auth configuration endpoint. (`server/src/config.ts`)

## Medium

- **Password hashing — fixed.** Argon2id parameters are explicit (64 MiB, time cost 3, parallelism 1); hashes with older parameters are upgraded at successful login. (`server/src/auth.ts`)
- **Session rotation/revocation — partially fixed.** New sign-ins receive fresh opaque tokens; logout deletes the current token; password change/reset and role changes revoke other or affected tokens; UI supports listing and individual/all-other revocation. Same-device token replacement is not automatic because current native clients do not provide a stable installation identifier.
- **Password throttling — partially fixed.** Per-IP Fastify throttling and per-account failure throttling exist, but exponential backoff and shared counters across workers/restarts are not implemented. Generic wrong-password responses and dummy Argon2 verification reduce enumeration. (`server/src/auth.ts`, `server/src/app.ts`)
- **CSRF/CORS — mitigated by auth model.** State-changing routes use explicit bearer tokens, not ambient cookies, so classic cookie CSRF does not apply. OIDC uses a short-lived HttpOnly `SameSite=Lax` browser-binding cookie and state/nonce checks. Review any future cookie-authenticated route before release.
- **Security headers — partially fixed.** Adds `nosniff`, no-referrer, frame denial, Permissions Policy, baseline CSP, COOP and HSTS on HTTPS requests. CSP still allows inline script/style for existing app behavior; strict nonce/hash CSP remains open. HSTS depends on the trusted request scheme.
- **Proxy trust — configured, deployment-sensitive.** Forwarded client addresses are honored only from peers in `TRUSTED_PROXIES`; configure `TRUSTED_PROXY_HOPS` and `TRUSTED_PROXY_HEADER` for the actual topology. Do not list the client LAN as a trusted proxy network.
- **Security audit log — partially fixed.** Structured events cover password auth outcomes, role and password changes, invites, identities, SSO, and password-login setting changes. Admin UI shows recent events. Expand route coverage and define retention/export policy.
- **OIDC — implemented with limits.** Uses `openid-client`, discovery/manual endpoints, PKCE S256, bound state/nonce, RS256 signature/JWKS validation, issuer/audience/expiry checks, verified email and group policy, one-use codes, and password-login safeguards. Tests cover success, wrong state binding, nonce, bad signature, issuer, audience, expiry, unverified email, linking and replay. Key-rotation, IdP downtime recovery, allowed/admin-group sync, and every provisioning branch need broader provider integration tests. No local PocketID instance was available.
- **Dependency scanning — partially fixed.** CI runs `npm audit --omit=dev --audit-level=high`; no production high/critical findings remain, but the current production graph still has two moderate `glob`/`minimatch` advisories. Full `npm audit` reports 12 advisories (9 moderate, 1 high, 2 critical) in the existing Vite/Vitest/ESLint development toolchain. The suggested fixes require major upgrades and need a separate compatibility-tested toolchain change.
- **Object-level authorization, filesystem boundaries and outbound fetches — not fully audited.** Existing hardening tests cover speaker-token scope, playlist track IDs and search inputs. Complete the anonymous/user/other-user/admin matrix for playlists, shares, settings, uploads and all admin routes. Review symlink/path traversal handling, upload file types, lyrics/provider fetches and all URL-fetching integrations.

## Low / follow-up

- **2FA:** TOTP/WebAuthn is not implemented.
- **OIDC:** one provider only; no back-channel logout; invite redemption during first SSO login is not implemented; native apps use one-time device pairing rather than system-browser OIDC. RP-initiated logout endpoint is available when the provider exposes an end-session URL.
- **Native security:** iOS Keychain and Android Keystore-backed token storage are present. Full release transport configuration and cleartext behavior still need platform-specific inspection beyond this pass.
- **Container hardening:** review non-root execution, dropped capabilities, read-only root filesystem and hardened compose examples in deployment targets; not changed in this pass.
- **Rate limits:** global body/request size limits and per-route policies need a full inventory, especially search, uploads and archive downloads.

## What was checked

- Password login, registration, password change/reset, first-admin creation, invite redemption, role changes, session/device listing and revocation.
- Browser and native login implementations, token storage, API route guard/public routes, and public share route boundary.
- The browser uses JavaScript bearer auth in local storage; iOS uses Keychain and Android uses Keystore-backed encryption.
- CORS, security headers, `PUBLIC_URL`, proxy trust, environment secrets, audit logging, CI and dependency metadata.
- OIDC config/discovery, callback binding, signature and claim checks, linking, one-time tickets and pairing.

## Verification status

- Passing targeted server tests: `oidc.test.ts`, `oidc-flow.test.ts`, `auth.test.ts`, `hardening.test.ts` (27 tests).
- Passing: server TypeScript build, web production build, ESLint.
- Full server suite: 556 passed, 1 skipped, 8 failed across four files. Six failures are HLS/codec expectations under the local FFmpeg environment; two WebSocket regression tests timed out. These are unrelated to the auth paths changed here but remain unresolved.
- Web E2E: blocked because bundled Chromium exits during launch (`Target page, context or browser has been closed`). Android native tests could not start because no Android SDK is configured; iOS simulator tests could not start because `xcodegen` is not installed.
- Production dependency scan: no high/critical advisories, two moderate advisories. Full dependency scan reports dev-tool findings described above.
- No live PocketID test was possible in the local environment.
