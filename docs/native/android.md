# Android native client

## Local build

The native app is in `android/` and uses Kotlin, Jetpack Compose and Media3.
Install JDK 17 and the Android SDK, then set `ANDROID_HOME` or create the
ignored `android/local.properties` file with `sdk.dir=<SDK path>`.

```sh
cd android
./gradlew :app:assembleDebug
./gradlew :app:compileDebugKotlin
./gradlew :app:testDebugUnitTest
```

The debug APK is written to
`android/app/build/outputs/apk/debug/app-debug.apk`. Release builds need no
Google account; project-held signing keys can be supplied through the release
workflow secrets. Never put a keystore or password in the repository.

## Android Auto

`PlaybackService` is a Media3 `MediaLibraryService` and exposes Recent,
Playlists, Albums, Artists, pagination, artwork and voice search. The browse
tree adapts selections to the server-managed Slopify queue; it does not create
a second independent Media3 music queue.

For a manual check, install Android Studio and its Android Auto Desktop Head
Unit (DHU), enable Android Auto developer mode on a phone or emulator, and
enable **Unknown sources** in Android Auto developer settings for a sideloaded
debug build. Connect the DHU to the test device, install the APK, and verify
that browsing categories, selecting an item, voice search, play/pause, next,
previous and lock-screen metadata operate on the same queue. Google Play
publication is optional. This DHU/device pass has not yet been completed.

## Sign-in and queue gestures

When the server has OIDC enabled, the sign-in screen offers **Continue with
{provider}**. The app opens the provider in the browser, then receives the
single-use Slopify callback and exchanges its short-lived ticket for a device
session. Password and device-pairing sign-in remain available according to the
server's settings. The callback uses the `slopify://oidc/complete` app link.

In the native queue, swipe a queued track right to play it next or left to
remove it. The currently playing row cannot be removed by swiping. The drag
handle remains available for reordering.

## Local network access

The current native device picker shows server-discovered devices and other
Slopify clients. Android client-local renderer discovery and direct renderer
control are not implemented yet. Do not treat a device reported by the phone
as playable until its protocol transport and stream handoff are implemented.
