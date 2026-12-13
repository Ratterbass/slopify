# Single sign-on and device pairing

Slopify supports one OIDC provider per server. The web flow uses Authorization Code + PKCE (S256), single-use state and nonce values, a short-lived HttpOnly browser-binding cookie, and a one-time ticket exchanged for Slopify's normal revocable bearer token. ID tokens are validated by `openid-client`; only RS256 is accepted. Discovery and JWKS are checked at startup and cached for an hour. Provider access and refresh tokens are discarded.

## Pocket ID

Create an OIDC client in Pocket ID with this exact redirect URI:

```
https://YOUR-PUBLIC-HOST/auth/oidc/callback
```

`PUBLIC_URL` must equal the public origin used by the browser (scheme, hostname and optional port, no trailing slash). Configure scopes `openid profile email groups`. Pocket ID should emit `preferred_username`, a verified `email`/`email_verified` claim, and a `groups` array if group restrictions or administrator mapping are used.

Example environment:

```yaml
OIDC_ENABLED: "1"
OIDC_ISSUER_URL: "https://id.example.net"
OIDC_CLIENT_ID: "slopify"
OIDC_CLIENT_SECRET_FILE: /run/secrets/slopify_oidc_client_secret
OIDC_PROVIDER_NAME: "Pocket ID"
OIDC_SCOPES: "openid profile email groups"
OIDC_AUTO_CREATE_USERS: "0"
OIDC_ALLOW_EMAIL_LINKING: "0"
OIDC_REQUIRE_EMAIL_VERIFIED: "1"
```

Mount the secret as a Docker secret. Secret environment settings accept the corresponding `_FILE` form. Never commit a client secret or put it in a frontend build argument.

## Other providers

Authelia, Authentik and Keycloak work when they expose standard OIDC discovery and the configured claims. Set the issuer to the provider's issuer identifier, not its admin or login UI URL. If discovery is unavailable, set all three `OIDC_AUTHORIZATION_ENDPOINT`, `OIDC_TOKEN_ENDPOINT`, and `OIDC_JWKS_URI`; optional `OIDC_USERINFO_ENDPOINT` and `OIDC_END_SESSION_ENDPOINT` can also be supplied. The ID token issuer still must equal `OIDC_ISSUER_URL`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `OIDC_ENABLED` | `0` | Enable the provider |
| `OIDC_ISSUER_URL` | empty | OIDC issuer URL; HTTPS required |
| `OIDC_CLIENT_ID` | empty | Registered client identifier |
| `OIDC_CLIENT_SECRET` / `_FILE` | empty | Confidential client secret; omit for public clients |
| `OIDC_SCOPES` | `openid profile email groups` | Requested scopes |
| `OIDC_PROVIDER_NAME` | `SSO` | Login button label |
| `OIDC_BUTTON_ICON` | empty | Optional built-in login button icon: `key`, `shield` or `lock` |
| `OIDC_USERNAME_CLAIM` | `preferred_username` | Claim used to generate new usernames |
| `OIDC_EMAIL_CLAIM` | `email` | Email claim name |
| `OIDC_GROUPS_CLAIM` | `groups` | Group claim name |
| `OIDC_ADMIN_GROUP` | empty | Group grants admin; membership is re-evaluated at every SSO login. Demotion applies, except Slopify refuses to remove the last admin. |
| `OIDC_ALLOWED_GROUP` | empty | If set, only group members may sign in |
| `OIDC_AUTO_CREATE_USERS` | `0` | Provision unlinked identities |
| `OIDC_ALLOW_EMAIL_LINKING` | `0` | Link by email only when the provider asserts `email_verified=true`. This can permit account takeover if the provider can issue an unverified, reassigned, or administrator-controlled address; enable only for a trusted provider with verified, stable addresses. |
| `OIDC_REQUIRE_EMAIL_VERIFIED` | `1` | Reject logins without a verified email |
| `OIDC_ALLOW_INSECURE_HTTP` | `0` | Permit HTTP only for localhost development |
| `OIDC_AUTHORIZATION_ENDPOINT` | empty | Manual endpoint override (requires token endpoint and JWKS URI too) |
| `OIDC_TOKEN_ENDPOINT` | empty | Manual endpoint override |
| `OIDC_JWKS_URI` | empty | Manual endpoint override |
| `OIDC_USERINFO_ENDPOINT` | empty | Optional manual endpoint override |
| `OIDC_END_SESSION_ENDPOINT` | empty | Optional logout endpoint override for manual discovery |
| `PASSWORD_LOGIN_ENABLED` | unset | Admin setting is stored in SQLite; when set, this environment value is read-only and wins |
| `PASSWORD_LOGIN_FORCE_ENABLE` | `0` | Server-side break-glass override to re-enable passwords; logs a prominent error and takes precedence over the stored and environment setting |

OIDC endpoint requests require HTTPS, use an 8-second timeout, reject redirects, and cap responses at 1 MiB. Private network endpoints are allowed because self-hosted identity providers often live on a LAN; only configure a trusted issuer. HTTP is accepted only with the explicit localhost development flag. Discovery and JWKS are checked at startup and cached for an hour. Signing algorithm is restricted to RS256. The server does not persist provider access or refresh tokens.

## Account linking and native apps

An existing account is linked by signing in normally, opening **Settings → Sign-in methods → Link SSO account**, and completing the provider login. Slopify matches future logins by `(issuer, sub)`, never by username. Optional verified-email linking is described above. Auto-created users receive a sanitized unique username and no local-password login. If `OIDC_AUTO_CREATE_USERS=0`, an administrator must link the identity first; OIDC invite redemption is not currently implemented.

Native clients retain their account bearer token in iOS Keychain or Android Keystore-protected storage. Both mobile apps can sign in through the configured OIDC provider using the system browser. The provider redirects to the server's exact HTTPS callback; after validation, Slopify returns a short-lived ticket to `slopify://oidc/complete`. Current Android, iOS and Expo-shell clients also create a random proof verifier, keep it in secure device storage, and send only its S256 challenge when starting login. The ticket exchange requires the matching verifier, so another app that intercepts the custom-scheme callback cannot redeem the ticket. Tickets remain single-use. Older native clients that do not send a challenge remain compatible, but their callback ticket does not have this additional interception protection; upgrade clients when practical. Callback handlers validate the exact scheme, host and path and reject duplicate, oversized or ambiguous ticket parameters. When password login is disabled, use **Settings → Sign-in methods → Pair a device** in a logged-in web session. Enter the ten-character code in the native app; it expires in five minutes and can be redeemed only once. The issued token is listed and individually revocable with other devices. Pairing remains the fallback if the browser handoff or provider configuration is unavailable.

OIDC endpoints: `GET /auth/oidc/start` begins a browser login; `POST /api/auth/oidc/link/start` begins an authenticated identity link; `GET /auth/oidc/callback` handles the provider response; `POST /api/auth/oidc/exchange` consumes the single-use browser ticket; `GET /api/auth/identities` and `DELETE /api/auth/identities/:id` manage links. `POST /api/auth/oidc/logout` revokes the local session and returns an RP-initiated provider URL when the provider advertises an end-session endpoint. The existing `POST /api/auth/logout` remains local-only. Provider logout may not end other Slopify sessions; back-channel logout is not implemented.

## Reverse proxy and troubleshooting

Set `PUBLIC_URL` to the externally reachable HTTPS URL and register its exact callback. The proxy must forward the original scheme and host, but callback construction does not trust request Host headers. Configure `TRUSTED_PROXIES` and `TRUSTED_PROXY_HOPS` for the actual proxy peers; forwarded client addresses are honored only from those peers. Ensure the proxy does not strip `/auth/oidc/callback`, query parameters, or `Set-Cookie`; allow the short-lived `SameSite=Lax` callback cookie.

- **Redirect mismatch:** compare the provider callback and `PUBLIC_URL` exactly, including HTTPS and port.
- **Clock skew / expired ID token:** synchronize the Slopify host and identity provider clocks.
- **Missing groups or email:** configure the provider to include the claims in the ID token. Slopify does not use UserInfo to override validated ID token claims.
- **Provider unavailable:** passwords stay enabled by default. If they were disabled in the database, startup automatically enables them and logs an error if OIDC discovery/JWKS or the linked admin is no longer available.
- **Break glass:** with server access, set `PASSWORD_LOGIN_FORCE_ENABLE=1` and restart. Remove it after restoring the identity provider and confirming an administrator can log in with SSO.

The current implementation does not store provider tokens, implement back-channel logout, or support multiple providers. Existing Slopify tokens are not revoked by adding SSO. Human web, desktop, and phone bearer tokens expire after 30 days idle or 90 days absolute; service, household, and speaker tokens retain their existing behavior.
