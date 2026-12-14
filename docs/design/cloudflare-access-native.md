# Native apps behind Cloudflare Access

## Authentication layers

Cloudflare Access protects the network path to Slopify. Pocket ID remains
Slopify's OIDC provider and issues the Slopify account token. Passing Access
must never create or change a Slopify account. The two credentials stay
separate: Cloudflare's `CF-Access-*` headers are not Slopify credentials, and
`X-Slopify-Token` is not a Cloudflare credential.

## Android and iOS: Cloudflare Access login

When a signed-out client reaches an Access-protected server, both native apps
open a temporary embedded browser at `/api/healthz`. Cloudflare handles the
normal redirect and identity-provider flow. Once the browser returns to the
server origin, the app copies only the Access session cookies into process
memory, verifies them with a native health check, and clears the embedded
browser cookie jar. API requests send those cookies only to that exact server
origin. The Slopify login remains separate; after Access, the user signs into
Slopify using the configured method, such as Pocket ID.

The Android embedded browser follows the iOS flow and does not provide
passkey/WebAuthn support. Users need an available non-passkey Cloudflare Access
authentication method for this initial gate. For a signed-in Android account
whose Access session expires, Android also supports Managed OAuth in the system
browser with authorization code + PKCE and the `slopify://access/complete`
callback. Managed OAuth and Dynamic Client Registration must be enabled for
that reauthentication path.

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

Managed OAuth uses authorization code + PKCE, a public native client, and the
registered callback `slopify://access/complete`. It is separate from Slopify's
Pocket ID login flow. Discovery and registration must return OAuth JSON. If an
endpoint returns HTML, check whether Cloudflare Access is challenging the
request or NPM is serving the Slopify SPA fallback instead of routing that
endpoint to Cloudflare's OAuth metadata service.

## Request coverage

Android's API client applies the in-memory Access cookie, OAuth credential, or Service Auth headers to REST requests. Media3 applies them
to progressive and HLS audio requests; the offline downloader and WebSocket
upgrade use the same origin-scoped configuration. iOS applies them through its
API client, WebSocket upgrade, image loader, background download transport, and
AVAsset resource loader. The AVAsset loader preserves byte ranges and rewrites
HLS playlists so child playlists and segments retain authenticated requests.

Requests to a different host, scheme, or port do not receive Access cookies or service tokens.
This avoids sending it to a detected local address when the app switches between
the public server and a home address. Health checks use the configured headers
when they target the configured origin. An Access challenge indicates that the
server path answered but remains gated; it does not sign the user out of
Slopify.

## Cloudflare configuration

1. Add a browser-based Access policy to the Slopify application and make sure
   its identity provider is configured (for example, Pocket ID).
2. Sign into Slopify on a network that can reach the app. Complete the Access
   gate in the native temporary browser view; signed-in Android reauthentication
   opens the system browser when Managed OAuth is enabled.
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
