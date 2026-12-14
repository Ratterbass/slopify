# Native apps behind Cloudflare Access

## Scope and separation

The native apps have two independent authentication layers. Cloudflare Access
protects the network path to the configured Slopify origin; Pocket ID remains
Slopify's OIDC identity provider and supplies the Slopify account token. Passing
Access must never create a Slopify account, change the Slopify user, or replace
the Slopify bearer token. Access tokens and Slopify tokens are stored separately.

## Current client behavior

Android (Kotlin/Compose) and iOS (SwiftUI) use their own API clients and secure
stores. REST calls use `Authorization: Bearer <Slopify token>`. WebSockets
upgrade without HTTP authorization and send the Slopify token in the first
`hello` frame. Audio uses AVPlayer on iOS and Media3 on Android; media URLs
currently carry a Slopify token query parameter because the media stacks need
progressive/HLS requests and range support. Server discovery probes
`/api/healthz` and currently treats a Cloudflare login redirect/challenge as a
failed server probe, so an Access-protected origin appears unreachable.

## Proposed native Access flow

Use Cloudflare Access Managed OAuth (authorization code + PKCE, public native
client, dynamic client registration) independently from Slopify OIDC. Detect an
Access challenge, discover its OAuth metadata, register the platform redirect
URI, open the system browser, validate `state`, exchange the code, securely store
the Access access/refresh tokens, and refresh the Access token as needed. When
Access expires, preserve the Slopify session and prompt only for Access
reauthentication. Pocket ID login remains the next Slopify-specific step.

Cloudflare Managed OAuth uses `Authorization: Bearer <Access token>`. Since
Slopify uses that header too, native requests that have both credentials need a
separate Slopify credential header; legacy clients continue using the existing
Bearer header. WebSocket Access authentication belongs on the HTTP upgrade,
while Slopify's existing hello-frame token remains unchanged.

## Media and reachability constraints

Every request to an Access-protected origin must satisfy Access, including
artwork, downloads, HLS playlists and segments, progressive audio, and WebSocket
upgrade. A health probe should count a valid Cloudflare Access challenge as
evidence that the origin is reachable, not as Slopify API health. Login and
refresh endpoints themselves must be reachable before an Access token exists.

Managed OAuth's opaque Access token is accepted as an HTTP Bearer token by
Cloudflare; it is not itself a browser `CF_Authorization` cookie. AVPlayer does
not provide a stable public per-request HTTP-header interface for HLS redirects
and nested segments. iOS therefore needs either a custom resource-loading/proxy
layer that preserves range/HLS semantics, or a separately documented deployment
path that does not Access-gate media. Do not put an Access token into media URLs.
Android can add Access headers through its Media3 HTTP data source. This media
gap is a release blocker for claiming full support on iOS.

## Cloudflare configuration and verification

An administrator must enable Managed OAuth on the self-hosted Access
application, configure the exact native private-use redirect URIs, and allow
dynamic client registration. No Cloudflare secret or service token is embedded
in the apps. Access policy still decides which users may reach the origin; the
Slopify server independently decides which user account is signed in.

Cloudflare documentation consulted 2026-12-14:

- [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/): protected-resource challenge/discovery, public client flow, PKCE, redirect URI configuration and opaque Access tokens.
- [Authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/): browser Access cookies are distinct from non-browser Managed OAuth credentials.

## Verdict

Separate Access OAuth is feasible for REST and WebSocket transport without
changing the Pocket ID sign-in. It requires a backward-compatible Slopify auth
header alias. Full iOS playback through an Access-gated origin requires
additional media transport work; never silently treat an authenticated API as
proof that AVPlayer streams will work.
