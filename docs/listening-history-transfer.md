# Listening history transfer

History tools are available on the History page. Import accepts Koito's regular
JSON export (`koito_export.json`), a ListenBrainz export ZIP, or extracted
ListenBrainz JSON Lines (`.jsonl` / `.ndjson`). Export offers a streamed Koito
JSON file and a ListenBrainz ZIP with `listens/YYYY/MM.jsonl` files. The ZIP
filename includes `listenbrainz`, as Koito's importer expects. A raw JSONL
ListenBrainz export is also available at `/api/history/export`.

Large exports and imports are processed incrementally. The server does not
buffer the full file or build an in-memory array. Import is capped at 1 GiB
(2 GiB after ZIP expansion), individual records at 2 MiB, and stores listens in
batches of 1,000. A listen is matched to a library track by normalized title
and primary artist. Valid unmatched listens are retained with their imported
title, artist, album, duration and available MusicBrainz IDs. They appear in
Recent streams under the **Not in library** filter. The History page scope switch
applies across the selected range's totals, listening days, duration, hourly and
daily charts, and top tracks, artists, albums and genres. Unmatched listens use
their imported metadata for track, artist and album rankings; genre rankings can
include them when the source provides genre tags. Malformed lines are reported
and skipped.

Each unmatched recent listen has a **Match** action. Search the local library and
select the correct track to move that one listen into the library-linked history
without changing its timestamp or source. Matching is explicit, so same-name
tracks are never automatically linked based only on a guess.

Unmatched top-track cards offer **Match track**, which links all listens for that
imported track to the selected library track. Top-album cards offer **Match
album**: select a library album and the server matches its imported listens to
tracks within that album using normalized title and artist. Top-artist cards
offer **Match artist**: select a library artist and the server matches imported
listens credited to that artist against tracks credited to the selected artist.
Timestamps and sources are preserved. Tracks that have no unique corresponding
library track remain unmatched so they can be handled individually; the album
and artist actions never collapse a whole collection onto one sample track.

Re-imports are safe: matched listens use the existing `(user, timestamp,
track)` key; unmatched listens use `(user, timestamp, normalized title,
normalized artist)`. If a later import can match an existing unmatched listen,
Slopify moves it into the library-linked history instead of adding a second
listen. When a library scan imports or retags a track, Slopify immediately
checks the indexed normalized title/artist key and promotes matching listens
for every user. A bounded-batch reconciliation remains as a fallback for
existing unresolved records when users browse or export history. Koito and
ListenBrainz exports include retained unmatched listens.

Reset history deletes the signed-in user's matched and unmatched play history
and detailed play events. It does not delete favorites, playlists, downloads,
or other users' history. The History page asks for an in-app confirmation
before resetting.

The export endpoint is authenticated and uses a download URL token because
browsers cannot attach the app's Bearer header to a normal file download. Treat
the downloaded file as private account data.
