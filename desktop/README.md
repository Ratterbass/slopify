# Slopify desktop

The web app in a window, plus Chromecast / BluOS speakers driven from this
machine (for speakers away from home; at home the server drives them and
the desktop lists those too). Log in with your server's address (release builds carry none; a self-built
app can suggest one with `VITE_SLOPIFY_SERVER`).

```
npm run build -w web     # at the repo root
cd desktop && npm ci
npm start                # the shipped build
npm run dev              # against the Vite dev server on :5180
npm run dist:mac         # dmg + zip in release/
```

Releases are built by `.github/workflows/release.yml` on a `v*` tag.
Trace log while running with `SLOPIFY_TRACE=1`: `$TMPDIR/slopify-trace.log` (tokens masked).

## Tray and media keys

Closing the window hides Slopify in the tray (Windows/Linux) or menu bar
(macOS); the tray menu can reopen the player, control play/pause and skip tracks,
or quit the app. Hardware media keys are registered when the operating system
allows it and route through the same Slopify player actions as the web media
session. Quitting the app stops local playback; hiding the window keeps the app
and its playback session running.
