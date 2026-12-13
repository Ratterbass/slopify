#!/bin/sh
# Build the native SwiftUI iOS app as an unsigned IPA for SideStore/AltStore.
set -eu

IOS_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$IOS_DIR/.." && pwd)
VERSION=${1:-$(node -p "require('$ROOT/package.json').version")}
BUILD_SUFFIX=${NATIVE_BUILD_SUFFIX:-build1}
APP_VERSION="$VERSION-$BUILD_SUFFIX"
DERIVED_DATA=${DERIVED_DATA_PATH:-"$IOS_DIR/build/native-release"}
DEVELOPER_DIR=${DEVELOPER_DIR:-$(xcode-select -p 2>/dev/null || true)}

case "$DEVELOPER_DIR" in
  *CommandLineTools*|'') DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ;;
esac
export DEVELOPER_DIR
export LANG=${LANG:-en_US.UTF-8}

if ! command -v xcodegen >/dev/null 2>&1; then
  echo 'xcodegen is required to generate ios/Slopify.xcodeproj (install with: brew install xcodegen)' >&2
  exit 1
fi
make -C "$IOS_DIR" gen
mkdir -p "$ROOT/native-artifacts" "$IOS_DIR/dist"
xcodebuild -project "$IOS_DIR/Slopify.xcodeproj" -scheme Slopify \
  -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' \
  -derivedDataPath "$DERIVED_DATA" CODE_SIGNING_ALLOWED=NO -quiet build

APP="$DERIVED_DATA/Build/Products/Release-iphoneos/Slopify.app"
PLIST="$APP/Info.plist"
MIN_OS=$(/usr/libexec/PlistBuddy -c 'Print :MinimumOSVersion' "$PLIST")
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $APP_VERSION" \
  -c "Set :CFBundleVersion $VERSION" "$PLIST"

NAME="Slopify-$APP_VERSION-ios-native-unsigned"
rm -rf "$IOS_DIR/dist/Payload"
mkdir -p "$IOS_DIR/dist/Payload"
cp -R "$APP" "$IOS_DIR/dist/Payload/Slopify.app"
(cd "$IOS_DIR/dist" && zip -qry "$NAME.ipa" Payload)
rm -rf "$IOS_DIR/dist/Payload"
node "$ROOT/mobile/sidestore-source.mjs" "$APP_VERSION" \
  "$IOS_DIR/dist/$NAME.ipa" "$MIN_OS" com.lukasbaxter.slopify.native \
  > "$ROOT/native-artifacts/sidestore-source.json"
cp "$IOS_DIR/dist/$NAME.ipa" "$ROOT/native-artifacts/"
printf 'Built native SwiftUI IPA: %s\n' "$ROOT/native-artifacts/$NAME.ipa"
