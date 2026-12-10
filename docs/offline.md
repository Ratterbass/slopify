# Offline music in the PWA

The PWA has two kinds of local audio:

- **Recent stream cache:** when the player has buffered enough of a track, it
  downloads a complete, seekable copy in the background. The copy is saved only
  after the transfer finishes, so an interrupted download is never presented as
  an offline track. Automatic caching is limited to tracks up to 20 minutes.
  It is an opportunistic cache with a 512 MiB limit; older cached tracks are
  evicted first. Original playback is cached as the source
  file. Transcoded playback is cached at the selected streaming quality. Audio
  variants with different normalization modes are kept separately.
- **Offline downloads:** collections explicitly saved with **Download for
  offline**. These are stored separately and are not evicted to make room for
  recent stream copies.

Both types are available to the PWA's offline player on Android and iOS. The
player loads a complete local copy when one is available and otherwise streams
from the server. If the streaming quality changed since a recent copy was made,
the player can use the newest copy with the same normalization mode.

The recent stream cache is best-effort. The browser or operating system may
clear site storage, and available storage differs between Safari, iOS Home
Screen apps, Chrome, and Android installed PWAs. Slopify requests persistent
storage where supported, but the browser can decline. Use explicit offline
downloads for tracks that must remain available, and expect those downloads to
be removed too if the browser clears all site data.

Recent copies are scoped to the signed-in account on the device. Logging out
does not remove them; they remain inaccessible to other accounts and may be
reused if the same account signs back in. The cache is local to one browser or
PWA installation and is not synchronized to the native apps or other devices.
