# Android Auto

Slopify exposes its server-managed playback session through AndroidX Media3's
`MediaLibraryService` (`android/.../PlaybackService.kt`). Android Auto can browse
Recent, Playlists, Albums and Artists, drill into their tracks, search by voice,
and start a selected track. Browse lists are paginated; album artwork uses the
server's public image URLs. Playback remains owned by the app's normal player
and server queue, so Auto controls update the same session shown on the phone.
Media selections are resolved into the normal Slopify queue and are not returned
as a second Media3-owned queue; this prevents duplicate playback paths.

## Build and test

Build the Android app with the JDK/SDK setup in
[`android/docs/CONVENTIONS.md`](../../android/docs/CONVENTIONS.md), then run
`cd android && ./gradlew :app:assembleDebug`. To test Auto without a vehicle:

1. Install Android Auto on a phone and enable developer settings by repeatedly
   tapping the Android Auto version in its settings.
2. Enable **Unknown sources** in Android Auto developer settings for a sideloaded
   Slopify build.
3. Install Android Auto Desktop Head Unit (DHU) from the Android SDK's extras,
   connect a phone with USB debugging enabled, and start the DHU with the
   connection mode documented by the installed SDK version.
4. Sign in to Slopify, start the DHU, and select Slopify from the audio apps.
   Check browse, search, track selection, play/pause, next/previous, and metadata.

The DHU is a manual integration check; it is not part of ordinary CI because it
requires an Android SDK image, emulator/device connection, and a running Slopify
server. Play Store publication is optional. Sideloaded builds need Android Auto's
developer **Unknown sources** switch.

## Current limits

- Voice search uses the server's search endpoint. Exact artist and album matches
  expand into their tracks; less specific requests fall back to the best first
  track or collection result.
- Recent currently comes from the server's home `topTracks` collection.
- The service needs a signed-in app account before the browse tree can load.
- Browse and selection require the server to be reachable. Android's existing
  offline cache is not currently exposed as a complete Auto library.
- This does not add local-network speaker discovery or renderer selection to
  Android Auto; that remains a separate native-device feature.
