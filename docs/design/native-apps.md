# Native apps: current state and implementation plan

Status: Phase 0 inventory and feasibility decision, 2026-12-12.

## Existing clients

| Target | Current implementation | Playback and session | Authentication and storage | Discovery |
|---|---|---|---|---|
| Android | Native Kotlin, Jetpack Compose (`android/app`) | Media3 ExoPlayer, foreground `PlaybackService`, audio focus, media notification/lock screen; queue and session code in `player/` and `core/session/` | OkHttp API client; password, native browser-based OIDC and device pairing flows; `SecureStore` plus Android Keystore-backed storage | Uses server-listed devices. No client-side mDNS/SSDP/LinkPlay/Cast discovery yet |
| iOS/iPadOS | Native SwiftUI (`ios/Slopify`) | AVFoundation, background audio, Now Playing/remote commands, persistence and offline downloads | Swift API client and Keychain storage; password, `ASWebAuthenticationSession` OIDC and device pairing | App declares local network access and `_slopify._tcp` Bonjour; AirPlay audio uses Apple's route picker. No client renderer discovery/control implementation was found. A substantial CarPlay `CPTemplate` browse/now-playing controller and scene delegate exist; the scene and approved CarPlay entitlement must be opt-in for real-device builds |
| Android/iOS wrapper | Expo React Native WebView (`mobile/`) | Web player remains in the WebView; Android custom media module relays MediaSession controls and iOS hooks volume/routing behavior | Web session bridged to native shell; AsyncStorage for server selection | No general renderer discovery. This is a compatibility shell, not the primary native UI |
| macOS/Windows/Linux | Electron (`desktop/`) hosts the web app | Web playback in the renderer; local device commands run in Electron main process; tray/menu bar and media-key actions route to the web player | Web sign-in; Electron IPC separates device commands from renderer | mDNS for Chromecast and BluOS plus targeted TCP sweep; protocols in `desktop/electron/transports/` |
| Android TV | Separate Compose project (`tv/`) | TV-specific client | Shares server APIs | Not a phone discovery implementation |

The Android client has an established API layer (`core/api/ApiClient.kt`), models,
session WebSocket, secure storage, and unit tests. iOS has parallel Swift
implementations under `Slopify/Core/API`, `Session`, `Models`, and `Storage`,
also with tests. The server already offers REST browse/search/library APIs,
queue/session WebSocket operations, queue editing, lyrics, sharing, preferences,
offline endpoints, server device listing/control, and device pairing. Android's
`PlaybackService` is a Media3 `MediaLibraryService` and the manifest declares
the media app metadata for Android Auto. The server's existing browse endpoints
should be reused; stable server and item IDs already exist. `GET /api/capabilities`
now describes the API version and supported feature identifiers so clients can
adapt to older servers.

Native album and artist catalogs are fetched in 200-row pages. Library and Home
stores publish each response page as it arrives, merging it into the saved
catalog so cached entries remain visible during refresh. When the final page
arrives, the store replaces the merged copy with the complete server result,
which removes entries deleted since the cache was saved. Search browse fallback
requests only the small first page it needs instead of walking the full catalog.

## Architecture options

| Option | Reuse and background audio | Discovery and car integration | Build, license, maintenance |
|---|---|---|---|
| (a) Extend current native apps; extend Electron desktop | Highest reuse of production Kotlin/Swift code. Media3 and AVFoundation already provide the right background playback primitives | Native APIs can use platform discovery and car frameworks. Electron main process can own desktop discovery, tray and media keys | AGPL compatible; existing toolchains and tests. More than one client implementation to maintain, but the code already exists |
| (b) Shared core (Kotlin Multiplatform, Rust bindings, or similar) with native UI | Could share API, models and queue algorithms, but would replace or bridge mature clients and secure-storage/audio calls | Protocol logic can be shared where raw sockets are supported; each OS still needs native audio, local-network prompts and car APIs | Adds a cross-compiler/binding surface and migration cost. KMP is a plausible later extraction only after duplicated logic becomes a demonstrated maintenance problem |
| (c) Flutter / Compose Multiplatform / React Native | UI sharing is attractive, but background media and lock-screen integration still need native services; React Native is already only a WebView shell here | Bonjour/SSDP, Android Auto and CarPlay need native plugins regardless | Large rewrite, plugin/version coupling, and parallel old/new UI. All listed toolkits can be AGPL-compatible; license is not the blocker |
| (d) Web UI in Capacitor/Tauri/Electron plus native modules | Maximum UI reuse; current Electron already does this for desktop and Expo wrapper does it for mobile | Native modules can implement platform audio and discovery, but mobile background playback/car behavior remains specialized and brittle | Lowest initial UI work but expands bridge security and platform-specific modules. Existing full native Android/iOS work would be discarded |

### Decision

Choose **(a), incremental extension**. Keep Android Compose/Media3 and iOS
SwiftUI/AVFoundation as the mobile products. Keep Electron for macOS and Windows,
but add a small platform-neutral browse model/API contract where it benefits both
Android Auto and future CarPlay. Keep the Expo shell supported only while releases
or users depend on it; do not make it the feature-development target. This retains
the existing background-audio and queue/session behavior, minimizes migration
risk, and avoids adding dependencies. Add shared protocol fixtures and server API
contracts so independently implemented clients stay aligned.

## Capability matrix (free tooling unless marked)

| Capability | Android | iOS/iPadOS | macOS | Windows |
|---|---|---|---|---|
| Background audio and lock-screen controls | Media3 service; free SDK | AVFoundation background audio and Now Playing; free local build | Electron tray keeps the app and web playback alive when its window is hidden; system media keys route to the web player | Same; system media keys route to the web player. Native SMTC metadata integration remains future work |
| LinkPlay/WiiM discovery/control | Implement mDNS/service discovery plus HTTP control; local-network permissions vary by Android version | Bonjour only if advertised service is known; manual entry fallback. HTTP control is feasible | Bonjour + HTTP; local-network privacy prompt | Bonjour + HTTP; firewall and interface selection matter |
| Chromecast | Google Cast SDK is free to integrate; Google Play Services/device availability applies | Cast SDK is free to integrate; compatible receiver required | Existing mDNS/CastV2 path | Existing mDNS/CastV2 path |
| UPnP/DLNA | SSDP + SOAP works with multicast permission handling | SSDP/raw multicast is not assumed: Apple's multicast entitlement requires approval and paid developer membership. Manual IP or server-detected devices are the supported fallback | SSDP + SOAP feasible with local-network permission | SSDP + SOAP feasible; Windows firewall and multiple interfaces matter |
| AirPlay | Not supported | System route picker and system routing only | System route picker/routing only where supported by OS | Not supported |
| Android Auto | MediaLibraryService now browses Recent, Playlists, Albums and Artists, drills into tracks and handles search; DHU/device validation remains outstanding | n/a | n/a | n/a |
| CarPlay | n/a | Real-device CarPlay requires Apple's CarPlay entitlement approval and paid Developer Program membership. A simulator build is possible with a separate scene plist and entitlement; real-device use requires approved entitlement and paid Developer Program membership | n/a | n/a |
| Local development/distribution | Free SDK, sideload APK; project key can sign releases | Free provisioning can run on a personal device with short provisioning (typically seven days); IPA sideload routes exist. App Store and durable provisioning require paid membership | Ad-hoc build and DMG are possible; Gatekeeper warnings expected. Notarization requires paid Apple account | Portable zip/installer build possible; SmartScreen warnings expected. Open source signing may be available via SignPath Foundation review; not guaranteed |
| Automatic updates | Free release hosting; user-managed sideload/update clients | SideStore-style refresh, with free provisioning limits | Sparkle is free but secure public updates need signing keys; otherwise notify/link to releases | Electron updater/signing can be self-hosted; verified update artifacts need signing. Otherwise notify/link to releases |

Apple's multicast entitlement is not required for Bonjour browsing. No plan will
depend on SSDP on iOS. Android's `NEARBY_WIFI_DEVICES` is not universally the
permission for LAN discovery; use the SDK-specific permission/service guidance
and explain why access is requested. Android multicast locks must only be held
while discovery is active. macOS/Windows discovery must be explicit, cancellable,
and tested with VPN and multiple interfaces.

## Feasibility verdicts

| Requirement | Verdict and boundary |
|---|---|
| Core mobile feature parity | Feasible by extending existing native screens and API clients. Password/OIDC/device-pairing, browse/search, queue sync, lyrics, offline downloads, and core playback foundations already exist. Audit gaps against web behavior and close them incrementally |
| Secure API/session foundations | Feasible; both native clients have API/session abstractions and secure storage. The new `/api/capabilities` route provides an additive feature list; preserve TLS validation and keep credentials in Keychain/Keystore-backed storage |
| Client-local discovery | Feasible on Android, macOS and Windows for requested protocols; feasible on iOS for Bonjour/Cast SDK and OS AirPlay routing. iOS SSDP-only renderers cannot be reliably discovered without Apple's restricted entitlement; use server devices on trusted networks or manual host entry |
| Securely report devices to server | Feasible with a user-scoped registration/heartbeat API. The server must treat every reported host as display data only, never connect to it, and validate/rate-limit fields. This is a new server capability and needs isolation/SSRF tests |
| Direct playback to a renderer | Feasible for supported protocols, subject to the renderer reaching the chosen stream URL. A client-local base URL is needed where the public URL hairpins or is unreachable from the device. Short-lived, content-scoped stream URLs are needed because renderers cannot attach user cookies |
| Android Auto | Feasible without a paid developer account. `PlaybackService` now implements the browse tree and search callbacks; verify on Android Auto DHU and confirm track selection on-device. Play Store publication is optional |
| CarPlay | A CPTemplate controller, browse logic and scene delegate already exist. Real-device use is not available on a free-signed build without Apple's approved entitlement and paid account. Move its scene and entitlement behind an opt-in build configuration while keeping Bluetooth/USB/steering-wheel playback controls in the default build |
| Windows/macOS apps | Feasible with the existing Electron wrapper and free builds. Native-quality tray/menu bar, media-key/SMTC integration, deep links, single-instance behavior, safe update strategy and tests remain work. Notarization and Apple Developer distribution are optional paid steps |
| Four-platform CI/distribution | Feasible using GitHub Actions and free runners where available. macOS runners can build Apple artifacts; no paid account is needed for unsigned/ad-hoc output. iOS device provisioning, CarPlay, notarization and store publication remain explicitly gated |

## Implementation sequence

1. Audit existing Android Auto tree, native login/queue/share/lyrics/settings,
   Electron deep links and desktop OS controls; record actual gaps in platform
   docs. Reuse server API routes; add a browse/capability endpoint only if the
   audit shows a concrete missing contract.
2. Extend each native client with the minimum common browse/session models,
   secure device storage, discovery permission explanations, lifecycle-aware
   discovery, manual host entry and tests. Do not send device data off-device
   except the authenticated, user-scoped registration required for cross-client
   picker/session behavior; document those fields.
3. Implement LinkPlay/WiiM, then Chromecast, then UPnP/DLNA on platforms where
   discovery and control are supported. Add fakes before adding protocols.
4. Add protocol-scoped stream URLs and renderer playback handoff. Preserve
   existing queue/session semantics and cover token scope/expiry and no-SSRF
   behavior with server tests.
5. Verify the Android Auto browse tree and search callbacks with DHU; add
   automated coverage for browse mapping where practical. Keep existing CarPlay
   templates behind an explicit build flag and separate entitlement file; validate
   the simulator build.
6. Add Electron tray/menu bar, media keys, SSO/share deep links, window state,
   single-instance behavior, update signature verification or release-link
   fallback; add packaging CI and per-platform setup/distribution guides.

Offline downloads are already implemented on Android and iOS, and recent-track
web caching exists; native discovery and car playback remain separate work.

## Manual validation matrix

| Scenario | Expected check |
|---|---|
| Home Wi-Fi with WiiM, Chromecast, DLNA | Discovery appears only while picker/active playback needs it; play/pause/volume/seek and queue handoff work |
| Guest network, another household | Only devices discovered by that client appear; no server-side connection is made to client-reported addresses |
| VPN and multiple adapters | Correct interface is used; local server/private stream reachability is clear |
| Background and lock screen | Playback survives screen lock; metadata/artwork and transport controls follow session state |
| Call, competing audio, headphone removal | Audio focus/interruption policy pauses or resumes intentionally |
| Bluetooth car, Android Auto DHU | Remote controls work; browse/search stay shallow and driver-safe |
| iOS with SSDP-only renderer | No false claim of discovery; manual host entry or trusted server device is offered |
| Desktop media keys and sleep/wake | System controls operate the same queue and connection recovery is visible |
