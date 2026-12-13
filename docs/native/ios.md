# iOS native client

## Sign-in

When OIDC is enabled by the server, the sign-in screen shows **Continue with
{provider}**. Slopify starts an OIDC authorization request with state, nonce and
PKCE, presents the identity provider using `ASWebAuthenticationSession`, and
accepts only the `slopify://oidc/complete` callback. The callback carries a
single-use, short-lived ticket; the app exchanges it for its own device session
and stores that session in Keychain. Password and device-pairing sign-in remain
available according to server policy. No provider access token is stored by
the app.

## Queue gestures

Swipe a queued track right to play it next or left to remove it. The currently
playing track is excluded from swipe removal. Drag the handle to reorder queue
entries. These gestures call the same server-managed queue operations as the
context menu and the web client.

## Build

Install Xcode and XcodeGen, then run `make gen` from `ios/` and open
`ios/Slopify.xcodeproj`. A free Apple ID can build and install locally;
free provisioning expires after seven days. The production provisioning,
CarPlay and distribution constraints are described in [CarPlay](../carplay.md).

From the repository root, `npm run build:ios` packages this SwiftUI app as
`native-artifacts/Slopify-<version>-build1-ios-native-unsigned.ipa` and writes the
matching SideStore source JSON. `npm run build:ios:webview` explicitly builds
the separate Expo/WebView client; its artifact is labeled `ios-webview`.
