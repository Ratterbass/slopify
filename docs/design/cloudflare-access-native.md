# Native apps behind Cloudflare Access

## Authentication layers

Cloudflare Access protects the network path to Slopify. Pocket ID remains
Slopify's OIDC provider and issues the Slopify account token. Passing Access
must never create or change a Slopify account. The two credentials stay
separate: Cloudflare's `CF-Access-*` headers are not Slopify credentials, and
`X-Slopify-Token` is not a Cloudflare credential.

## Android: system-browser Access login for passkeys

Android's primary Cloudflare Access sign-in opens the system browser and uses
Managed OAuth authorization code + PKCE, returning to `slopify://access/complete`.
This gives Cloudflare's login page a browser with passkey support and returns a
scoped Access OAuth token to the app instead of trying to copy browser cookies.
The Access application must have Managed OAuth and Dynamic Client Registration
enabled, and allow the exact callback URI. If discovery or registration is not
available, the sign-in screen offers the embedded-browser fallback; the fallback
does not support Cloudflare passkeys on devices whose WebView reports them as
unavailable.

## Embedded-browser fallback: Access cookie session

When a user request is challenged, the native app opens an embedded browser at
the server's `/api/healthz` endpoint. Cloudflare Access handles its normal
browser redirect and identity-provider login (for example Pocket ID). After
the redirect reaches Slopify, the app copies Access cookies for that exact
server origin into process memory and verifies them with a native health check.
Subsequent API, WebSocket, artwork, download, and audio requests send those
cookies only to that same origin. The Slopify account token remains separate.

This works with ordinary Access browser policies and does not require Managed
OAuth discovery or a manually entered credential. The app does not save these
cookies to preferences or secure storage. Android clears its WebView cookie jar
after copying the session; iOS uses a non-persistent WebKit data store. The
session lasts in the app process until Cloudflare expires it or the app exits.
After expiry, the app opens the login page again.

The embedded flow remains available before Slopify sign-in and for deployments
that do not enable Managed OAuth. The app first accepts the Access cookie, then
loads password and OIDC configuration through that session, so the Pocket ID
sign-in button appears when the server advertises it.

The cookie is a bearer credential. Native requests restrict it by exact origin
(scheme, host, and port), never send it to local playback devices, and do not
log it. Cloudflare strict Service Auth headers and browser cookies are mutually
exclusive in request construction because Service Auth mode ignores cookies.

## Optional fallback: Service Auth headers

The mobile apps use the same custom-header pattern as Immich. Create a
Cloudflare Service Token and a Service Auth policy scoped to the Slopify Access
application. In Slopify Settings → Connection → Cloudflare Access, enter the
token's Client ID and Client Secret. Android encrypts them with Android
Keystore; iOS stores them in the device-only Keychain. Both apps restrict the
headers to the configured server origin and apply them to REST requests,
WebSocket upgrades, artwork, offline downloads, and audio requests. Values do
not appear in URLs or logs.

Pocket ID still performs the user's Slopify login after Cloudflare allows the
request through. A Service Auth policy represents the service token, so anyone
holding it can pass the Access layer. Protect and rotate the token like a
password, and scope the policy to this application.

Immich's mobile API service exposes configured custom headers to its network
layer; this is the reference pattern for the Slopify implementation:
[Immich mobile API service](https://github.com/immich-app/immich/blob/main/mobile/lib/services/api.service.dart).

## Managed OAuth

The current deployment returned the Slopify SPA HTML from NPM for
`/.well-known/oauth-authorization-server`, rather than OAuth metadata. The
native app therefore cannot use Cloudflare Managed OAuth discovery at this
origin. The embedded browser flow does not depend on that endpoint.

Managed OAuth uses authorization code + PKCE, a public native client, and the
registered callback `slopify://access/complete`. It is separate from Slopify's
Pocket ID login flow. If discovery returns non-JSON, enable Managed OAuth for
the Access application and verify that the `/.well-known/oauth-authorization-server`
request reaches Cloudflare Access instead of a cached or SPA fallback response.

## Request coverage

Android's API client applies the cookie or headers to REST requests. Media3 applies them
to progressive and HLS audio requests; the offline downloader and WebSocket
upgrade use the same origin-scoped configuration. iOS applies them through its
API client, WebSocket upgrade, image loader, background download transport, and
AVAsset resource loader. The AVAsset loader preserves byte ranges and rewrites
HLS playlists so child playlists and segments retain authenticated requests.

Requests to a different host, scheme, or port do not receive the Access cookie or service token.
This avoids sending it to a detected local address when the app switches between
the public server and a home address. Health checks use the configured headers
when they target the configured origin. An Access challenge indicates that the
server path answered but remains gated; it does not sign the user out of
Slopify.

## Cloudflare configuration

1. Add a browser-based Access policy to the Slopify application and make sure
   its identity provider is configured (for example, Pocket ID).
2. Sign into Slopify on a network that can reach the app. If Access challenges
   a later request, complete the sign-in in the in-app browser.
3. If the deployment intentionally uses Service Auth instead, create a Service
   Token and enter its Client ID and Client Secret under Settings → Connection
   → Cloudflare Access.

If the Access policy must authenticate an individual Cloudflare user, configure
Managed OAuth instead and ensure its discovery endpoint and registration
endpoint return JSON. The app does not bundle Cloudflare IDs, secrets, or
service tokens.

Cloudflare documentation consulted 2026-12-14:

- [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/): metadata, public client flow, PKCE and redirect URI configuration.
- [Authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/): browser Access cookies differ from non-browser credentials.
