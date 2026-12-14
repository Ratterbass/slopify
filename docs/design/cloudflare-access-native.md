# Native apps behind Cloudflare Access

## Authentication layers

Cloudflare Access protects the network path to Slopify. Pocket ID remains
Slopify's OIDC provider and issues the Slopify account token. Passing Access
must never create or change a Slopify account. The two credentials stay
separate: Cloudflare's `CF-Access-*` headers are not Slopify credentials, and
`X-Slopify-Token` is not a Cloudflare credential.

## Cloudflare Access login on Android and iOS

Android uses AndroidX Auth Tab with Cloudflare Managed OAuth authorization code
+ PKCE. The system browser handles the Access identity-provider flow and
passkeys, then Auth Tab returns the `slopify://access/complete` URI directly to
the launching activity. On browsers that fall back to Custom Tabs, the Android
deep-link intent filter handles the same callback. Callback processing lives in
the activity, including when Android recreates it during browser authentication.
The app receives a scoped OAuth Access token; it does not copy browser cookies. This is
separate from Slopify login, which still uses the configured method such as
Pocket ID. Managed OAuth and Dynamic Client Registration must be enabled for
the Slopify Access application, and the callback URI must be explicitly allowed.

iOS's existing initial Access gate remains its temporary `WKWebView` cookie
flow. It is not changed by the Android implementation; passkey-required Access
policies may therefore need an alternate method on iOS until that app adopts a
system authentication session for its initial gate.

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

Android's API client applies its in-memory OAuth credential or Service Auth headers to REST requests. Media3 applies them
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
2. Enable **Managed OAuth** and **Dynamic Client Registration** in the Access
   application's advanced settings. Allow the exact native callback URI
   `slopify://access/complete` in DCR. Cloudflare's authorization-server
   metadata and registration endpoints must return JSON; if the app domain's
   `/.well-known/oauth-authorization-server` returns the Slopify HTML shell
   with HTTP 200, Managed OAuth is not being served for that hostname/path and
   native passkey login cannot complete.
3. Use Android's **Continue with Cloudflare Access** action to open the system
   authentication tab, complete the passkey prompt, then return to Slopify and
   sign into Slopify separately.
4. If the deployment intentionally uses Service Auth instead, create a Service
   Token and enter its Client ID and Client Secret under Settings → Connection
   → Cloudflare Access.

The app does not bundle Cloudflare IDs, secrets, or service tokens.

Cloudflare documentation consulted 2026-12-14:

- [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/): metadata, public client flow, PKCE and redirect URI configuration.
- [Authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/): browser Access cookies differ from non-browser credentials.
