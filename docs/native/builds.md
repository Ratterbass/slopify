# Building native artifacts

Run `npm run build:native` from the repository root to build the native Android,
iOS, macOS, Windows and Linux packages. The command builds the web assets first
because the desktop shells include the web UI. Outputs are placed in
`native-artifacts/` and identify their platform in the filename.

| Command | Target | Output |
| --- | --- | --- |
| `npm run build:android` | Kotlin/Compose Android app | `Slopify-<version>-build1-android-debug.apk` |
| `npm run build:ios` | SwiftUI iOS app | `Slopify-<version>-build1-ios-native-unsigned.ipa` and `sidestore-source.json` |
| `npm run build:ios:webview` | Expo/WebView mobile shell | `Slopify-<version>-ios-webview.ipa` |
| `npm run build:mac` | Electron macOS app | DMG and macOS ZIP |
| `npm run build:windows` | Electron Windows app | Windows installer and portable EXE |
| `npm run build:linux` | Electron Linux app | AppImage and DEB |

The Android target needs JDK 17 and the Android SDK. iOS and macOS builds need
Xcode on macOS; the iOS IPA is unsigned for signing with SideStore/AltStore or a
local Apple development team. Desktop packaging installs its locked dependencies
with `npm ci --prefix desktop`. Cross-building Windows from macOS may require
Wine for the NSIS installer; run `npm run build:windows` on Windows if that
toolchain is unavailable. Linux packaging is supported by electron-builder from
Linux and may require platform-specific system libraries.

`npm run build:native` intentionally fails if a requested platform toolchain is
missing. Build only the platforms supported by the current machine with the
individual commands. The Expo/WebView IPA is kept separate so it cannot be
mistaken for the native SwiftUI client.

Android and SwiftUI iOS app version labels append `-build1` by default so they
are distinguishable from the web release version. Set `SLOPIFY_BUILD_SUFFIX`
for Android or `NATIVE_BUILD_SUFFIX` for iOS before building to increment the
label (for example, `build2`). The numeric Android version code and iOS bundle
build number remain based on the project version.
