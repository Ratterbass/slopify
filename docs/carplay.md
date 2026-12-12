# CarPlay

Slopify already has a CarPlay browse/now-playing implementation in
`ios/Slopify/CarPlay/`. The normal iOS build intentionally leaves CarPlay
disabled: `Info.plist` does not register a CarPlay scene and the default
entitlements do not request `com.apple.developer.carplay-audio`. Bluetooth,
USB audio, Now Playing metadata, and the system play/pause/next/previous/seek
commands continue to work in the normal build.

## Simulator build

Use a recent Xcode and an iOS simulator. The opt-in target uses a separate
Info.plist and entitlement file, and compiles the scene/controller only with
`ENABLE_CARPLAY`:

```sh
cd ios
make carplay-build
```

This is for simulator validation of the UI and browse behavior. It does not
grant CarPlay access to a physical iPhone or vehicle.

## Real-device enablement

CarPlay audio apps require Apple to approve the CarPlay Audio entitlement for a
paid Apple Developer Program team. A successful Xcode signing configuration
and a development provisioning profile that includes that entitlement are also
required. Without Apple's approval the scene stays unavailable on devices; do
not add the entitlement to the default app target.

After Apple has approved the entitlement and the team provisioning profile
contains it, build with these target overrides:

```sh
cd ios
xcodebuild -project Slopify.xcodeproj -scheme Slopify \
  -configuration Release -destination 'generic/platform=iOS' \
  INFOPLIST_FILE=Slopify/Resources/Info-CarPlay.plist \
  CODE_SIGN_ENTITLEMENTS=Slopify/Resources/Slopify-CarPlay.entitlements \
  'SWIFT_ACTIVE_COMPILATION_CONDITIONS=RELEASE ENABLE_CARPLAY' build
```

Run the app on a provisioned iPhone, connect to a CarPlay simulator/head unit,
and verify browse list depth, artwork, offline messaging, Now Playing buttons,
queue handoff, reconnection, and steering-wheel controls. CarPlay UI is subject
to Apple's audio-app templates and driver-distraction rules; search is omitted
because a text-search template is not available to audio apps. Siri voice search
would require a separate supported intent implementation.

The entitlement file is `ios/Slopify/Resources/Slopify-CarPlay.entitlements`;
the scene-enabled Info.plist is `ios/Slopify/Resources/Info-CarPlay.plist`.
Signing secrets and Apple account credentials must never be committed.
