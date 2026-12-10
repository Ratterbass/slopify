# Security audit

Status: initial repository audit, 2026-12-10. This is a code review baseline, not a penetration test. Items marked open require a route-by-route review or runtime verification before they can be considered closed.

## Critical

- **No confirmed critical issue found in the initial pass.** Continue testing object-level authorization, filesystem boundaries, media token exposure, and the OIDC implementation before release.

## High

- **Default first-admin credential** — `ADMIN_USER` / `ADMIN_PASS` default to `admin` / `admin`; the account is forced to change its password after first login. A forced-change screen reduces exposure but does not make a public default credential safe. Replace the implicit default with startup validation or an explicit development-only opt-in. (`server/src/config.ts`, `server/src/auth.ts`)
- **Unbounded bearer-token lifetime** — tokens are opaque and revocable in SQLite, but have no expiration or rotation policy. A stolen token remains usable until revoked. Add expiry and review query-token exposure for media URLs. (`server/src/auth.ts`, `tokens` schema)
- **Reflected CORS origins** — `@fastify/cors` accepts and reflects arbitrary origins. Authentication currently uses explicit bearer headers rather than ambient cookies, which limits CSRF risk, but origin policy is still too broad. Replace with a configured allowlist and test credentials behavior. (`server/src/app.ts`)
- **Invite codes stored in plaintext** — invite codes are high-entropy, seven-day, single-use values, but database disclosure exposes every unused invite. Store hashes and retain a short compatibility window for outstanding codes. (`server/src/auth.ts`)
- **Secrets lack `_FILE` support** — server configuration reads secret values directly from environment variables, complicating Docker secret handling. Add file variants and prevent secret values from entering logs or responses. (`server/src/config.ts`)

## Medium

- **Password hashing parameters are implicit** — Argon2id is used, but the code relies on library defaults and does not check/re-hash hashes when parameters change. Pin explicit parameters and upgrade on successful login. (`server/src/auth.ts`)
- **Login throttling is fixed-window and partly process-local** — there is a per-IP Fastify limit plus in-memory per-name failed-login counting, but no exponential backoff and counters do not coordinate across workers/restarts. Keep failures uniform and add bounded backoff with tests. (`server/src/auth.ts`, `server/src/app.ts`)
- **Security headers are incomplete** — `nosniff`, `no-referrer`, `X-Frame-Options`, and a frame-only CSP are present. Permissions Policy, a fuller CSP, and conditional HSTS are missing. The SPA currently has inline assets that constrain a strict CSP. (`server/src/app.ts`)
- **Bearer tokens appear in media query strings** — supported for native/media elements that cannot set headers. URL masking exists in request logging, but proxies and browser history may still record URLs. Prefer short-lived scoped media tickets and document proxy log handling. (`server/src/auth.ts`, `server/src/app.ts`)
- **Proxy trust defaults to one hop** — `TRUST_PROXY=1` is convenient behind a single reverse proxy but unsafe if the server is directly exposed or the topology differs. Require deployment-specific configuration and document the boundary. (`server/src/config.ts`)
- **No centralized security audit events** — some admin changes are logged, but authentication outcomes, identity links, role changes, and security settings do not have a consistent structured event format.
- **No OIDC controls yet** — no provider configuration, identity mapping, PKCE flow, or SSO tests existed at audit time.

## Low / follow-up

- **No second factor** — password login has no TOTP or WebAuthn option. Consider after SSO and recovery flows are stable.
- **Dependency scanning is not in CI** — CI installs pinned lockfile dependencies and runs lint/tests, but does not run `npm audit` or another advisory scanner. Add a scheduled/CI scan and document exceptions.
- **Container hardening needs deployment review** — inspect Dockerfile and deployment examples for non-root execution, dropped capabilities, read-only filesystem feasibility, health checks, and secret injection.
- **Native transport policy needs verification** — iOS uses Keychain and Android uses Android Keystore-backed encryption for saved tokens. Verify cleartext restrictions and release build configuration on both platforms.

## Areas checked

- Password login, password change/reset, token creation/revocation, device listing, invite registration, first-admin bootstrap, and user roles.
- API-wide route guard and explicitly public routes; public share pages use a separate share token/password/expiry flow.
- Browser login uses a JavaScript bearer token in browser session storage. iOS persists credentials in Keychain; Android encrypts them with a Keystore-protected AES-GCM key.
- Configuration includes `PUBLIC_URL` and `TRUST_PROXY`; there is no generic `_FILE` secret resolver.
- Global and login throttling, current response headers, CORS, CI and test scripts.

## Verification plan

Add regression tests for each fix. Specifically test OIDC state/nonce/replay/signature/issuer/audience/key rotation, identity-linking rules, role synchronization, password-login disable safeguards and fail-safe behavior, CSRF/origin policy, throttling, token/session revocation, and authorization boundaries. Run the server suite, lint, dependency scan, and platform-specific native tests available in the local environment. A live PocketID verification remains optional when no local provider is available.
