# Public player foundation

The public share page uses a custom UI over the browser's native `HTMLAudioElement`.
That keeps the player on the platform media pipeline, supports keyboard and assistive
technology controls, and lets the page integrate Media Session without an adapter.
The UI code adds no media dependency to the initial bundle. The existing public share
endpoint returns a progressive, browser-compatible transcode (or a range-enabled
original file); it does not return HLS. The main app's HLS streams are not used by
public shares.

Vidstack/Media Chrome are useful for video and richer media layouts, but would add
player infrastructure without solving a current share-stream need; a stock control
surface also does not fit the music-first design. Howler is small and permissively
licensed, but would wrap the browser audio element without improving this page's
custom controls or Media Session support. All new player code is project-owned and
covered by Slopify's AGPL-3.0-or-later license.

If public shares later expose HLS, keep native HLS playback where available and
load `hls.js` dynamically only for browsers that need it. It is intentionally not
included now, so no HLS library is in the public player or initial web bundle.
