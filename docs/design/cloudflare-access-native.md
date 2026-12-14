# Native apps behind Cloudflare Access

## Scope and separation

The native apps have two independent authentication layers. Cloudflare Access
protects the network path to the configured Slopify origin; Pocket ID remains
Slopify's OIDC identity provider and supplies the Slopify account token. Passing
Access must never create a Slopify account, change the Slopify user, or replace
the Slopify bearer token. Access tokens and Slopify tokens are stored separately.

## Current client behavior

Android (Kotlin/Compose) and iOS (SwiftUI) use independent API clients and
platform secure storage. Each can hold two separate credentials: a Slopify
session token and a Cloudflare Access OAuth token. REST calls send the Access
token as `Authorization: Bearer ...` and the Slopify token as
`X-Slopify-Token`. Without Access, existing Slopify bearer authentication stays
unchanged. WebSockets authenticate Access on the HTTP upgrade; Slopify's token
continues in the existing `hello` frame. Media requests carry both headers too,
including artwork and offline downloads. Android attaches them through Media3's
request resolver. iOS uses an AVAsset resource loader that forwards byte ranges
and rewrites HLS playlists so child playlists and segments use the same
authenticated loader. Tokens are not put in media URLs.

## Proposed native Access flow

Cloudflare Access Managed OAuth (authorization code + PKCE, public native
client, dynamic client registration) runs independently from Slopify OIDC. On
an Access challenge, the apps fetch OAuth metadata from the configured server,
register a public client, open the system browser, validate the exact callback
and `state`, exchange the code, and store Access tokens in Android encrypted
preferences or the iOS Keychain. Refresh tokens are retained if the server does
not rotate them. On an expired Access token the Slopify session stays signed in
and the app offers Access reauthentication. Pocket ID remains the provider for
the Slopify user account after Access succeeds.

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
Cloudflare; it is distinct from the browser `CF_Authorization` cookie. The iOS
custom resource loader is required because AVPlayer has no stable public
per-request header API for HLS redirects and nested segments. The Access token
is sent only to the configured Slopify origin; the Slopify credential uses the
separate header introduced by the server's backward-compatible auth alias.

## Cloudflare configuration and verification

For a self-hosted Access application, an administrator must enable Managed
OAuth and dynamic client registration and allow the exact redirect URI
`slopify://access/complete`. Configure the app's Access policy for the users who
may reach Slopify; a valid Access session does not sign the user into a Slopify
account. The native apps do not contain a Cloudflare app ID, client secret, or
service token. The apps currently register a public OAuth client when the user
chooses “Continue with Cloudflare Access.”

If the Access policy requires interactive authentication, the system browser
handles it and returns to Slopify. The callback scheme is registered by the
native apps and is separate from the Slopify OIDC callback. If an Access token
expires while the Slopify app is in use, API calls attempt its stored refresh
token once; if refresh fails or Access requests a new interactive session, the
app presents a separate Access sign-in prompt. This does not sign out the
Slopify account.

Cloudflare documentation consulted 2026-12-14:

- [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/): protected-resource challenge/discovery, public client flow, PKCE, redirect URI configuration and opaque Access tokens.
- [Authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/): browser Access cookies are distinct from non-browser Managed OAuth credentials.

## Verification and limits

Android's Access auth is covered by callback validation and API challenge
tests; its Kotlin compilation and focused unit tests should be run with the
normal native build. iOS has callback validation tests plus standalone Swift
type-checking for the OAuth and HLS loader. A real Cloudflare Access tenant is
needed to verify DCR, policy behavior, native callback return, and playback end
to end. If DCR is disabled or the app's redirect URI is not allowed, the flow
fails with an actionable login error; Access policy denial remains an Access
denial. Keep `X-Slopify-Token` accepted only as the application's ordinary
Slopify credential and do not treat it as an Access credential.
