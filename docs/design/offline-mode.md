# Native downloads and offline mode: design and feasibility

## Library visibility

The server's imported music folder is treated as the user's curated catalog. The
regular library should therefore default to all available albums, artists, and
songs; liking an item is an optional filter, not an inclusion requirement.
During offline playback, only downloaded tracks and containers represented by
downloaded tracks are shown. Downloaded track metadata is sufficient to build
offline album and artist groupings when the server cannot be reached.

Status: Phase 0 decision plus a partial server/API implementation, 2026-12-12.

## Implementation status

The current working tree adds authenticated track and collection manifests,
progressive download redirects, ETag/Range handling for the existing audio
routes, instance download quality/enablement settings, and a versioned batch
play-event endpoint with exact client-event ID deduplication and server-side
scrobble eligibility. Android adds partial-file resume, bearer-authenticated
downloads, SHA-256 verification during download, and restart recovery for
collections. iOS adds bearer-authenticated downloads, file protection, and a
SHA-256 sidecar. These are foundations only; they do not complete the phases
below. Neither app yet uploads the new play-event format or records actual
listened time. Full background job queues, quotas, manual offline mode, robust
queue merge, and the downloads management/settings UI remain outstanding.

The API currently checks configured instance and user preference limits against
each requested track. It does not account for aggregate device storage, bind or
wipe copies by device token, or provide a persisted asynchronous provider retry
queue. The client timestamp offset is applied at ingestion. Until these gaps are
addressed, do not treat these endpoints as a complete offline-download policy.

## Existing implementation

The mobile apps already have a useful offline foundation, so this work should
extend it rather than replace it.

| Area | Android | iOS |
|---|---|---|
| Language and UI | Kotlin, Jetpack Compose | Swift, SwiftUI |
| Audio | Media3/ExoPlayer in the playback service, with local-file playback and media controls | AVFoundation player with background audio, Now Playing and remote commands |
| API/auth | Native API client using OkHttp and the app's account/token handling; authenticated media URLs | `APIClient` over URLSession, bearer auth for API requests, Keychain-backed credentials; authenticated media URLs |
| Local data | `OfflineStore` JSON index under app-private storage, per server and user | `OfflineStore` and `OfflineIndex` JSON in Application Support, with account indexes and background URLSession transfers |
| Downloads | Explicit album/playlist collection saves, shared track references, quality choice, progress, remove collection/track | Explicit collection saves, shared track references, quality choice, progress/retry, background URLSession and relaunch adoption |
| Offline library/playback | Downloaded tracks can be played locally; collection subset and download state are represented | Local file takes precedence for a downloaded track; downloaded-only collection/search helpers and offline queue filtering exist |
| Connectivity | OS network callback plus `/api/healthz`; two failed confirmations switch offline, two successful checks recover; retries back off from 15 seconds to 5 minutes | `NWPathMonitor` plus `/api/healthz`; same failure/recovery thresholds and capped retry backoff |
| Play history | A small persisted list of `{trackId, timestamp}` (last 500), sent later to the existing `/api/plays` route | Same minimal deferred event shape and route |

There is no shared Kotlin/Swift library. The PWA has its own IndexedDB and Cache
API offline implementation documented in [offline.md](../offline.md); native
files and state do not share that cache. Android/iOS each have native settings,
library, queue, and downloads surfaces. The existing account “Downloads” pages
also include server-side Lidarr acquisition requests; these are distinct from
on-device offline copies and must not be conflated in the new management UI.

Current native behavior is not yet a resilient download manager. Android writes
one `.part` file synchronously per track and resumes partial responses with
Range/ETag. It persists pending collection ids, preserves them across pause,
sign-out and relaunch, and clears them on completion or cancel. It rejects
estimated downloads that exceed free device space, but does not impose a
per-user storage quota. It stores a SHA-256 per completed
track and verifies the recorded size and hash before resuming downloads;
missing or damaged files are removed from the local saved count and become
eligible for re-download. iOS uses background URLSession and persists pending
collection ids, preserving them across pause, sign-out and relaunch. Its
transport adopts a finished file after relaunch, but does not support Range
resume. It also rejects estimated downloads that exceed free device space,
but has no per-user storage quota. It writes SHA-256 sidecars and verifies
them and the recorded size before resuming; missing or damaged copies become
eligible for re-download.
The iOS file scanner explicitly excludes those sidecars from audio-file
discovery. Both offline-music screens expose pause, resume and cancel controls
for active/pending work. Playlist pages on both clients fall back to a
downloaded collection when a server request fails, so a never-opened saved
playlist still renders its downloaded songs. Both use JSON rather than a local
relational database. Both now persist UUID-backed offline play sessions with
listened milliseconds, end/duration, context and metadata, but pause/seek/
repeat recovery and full crash finalization remain incomplete. Both
offline-music screens show pending play-report counts and explicit sync errors;
failed reports stay queued for a later authenticated flush. Last.fm provider
calls retry transient network/rate-limit/server failures; a durable provider
queue and expired-event explanation remain future work. Android now attaches
the local offline index before its
server refresh and performs startup refresh, download resume, and pending play
upload in a background job. It repeats that sync when connectivity returns.
iOS already attaches the local index before its startup refresh. Both apps now
use connectivity hysteresis and capped exponential health-check backoff. Both
apps also expose a device-local forced-offline toggle that persists across
launches. Connectivity changes remain an automatic mode only.

## Server audio and metadata

`server/src/stream.ts` serves progressive ranged files through `/api/stream/:id`
and `/api/download/:id`; these routes now set ETags and support conditional and
range requests. It also serves HLS and whole-track AAC transcodes via
`/api/stream/:id/whole/:profile`. The progressive file helper supports HTTP
Range. `/api/download/:id` returns the original file by default, sets
Content-Length and Content-Disposition, and can stream a transcode. The new
`/api/offline/manifest/tracks/:id` and
`/api/offline/manifest/collections/:kind/:id` endpoints include metadata and
validators based on source file identity/stat data and metadata. These are
change validators, not cryptographic content hashes; clients verify bytes
locally after downloading.

Artwork is stored by content hash with 64, 160, 320, and 640 pixel WebP/JPEG
variants (`server/src/artwork.ts`) and already has immutable identity. Lyrics are
available through authenticated lyrics APIs and may be plain or synced; their
stored/source version must be included in the manifest. Track and collection
metadata are already served through library APIs. Authenticated API requests
use bearer tokens; media URL builders may carry a short-lived access token in a
query parameter for player components that cannot attach headers. Download
requests should instead use authenticated native HTTP requests with the secure
stored token and avoid credential-bearing URLs where the transport supports
headers.

`/api/healthz` is already a minimal unauthenticated `{ok:true}` health route.
`/api/auth/me` can distinguish a reachable server from an invalid session.
The initial implementation adds `/api/offline/status`, track and collection
manifest routes, and `/api/offline/play-events/v1`. The event route deduplicates
by `(user_id, client_event_id)`, stores original and receipt timestamps, and
forwards eligible events to configured providers. It does not yet have durable
provider retries or merge the new event ID with the live WebSocket reporting
path.

## History and scrobbling today

The server stores aggregate play starts in `plays` and detailed session reports
in `play_events` (`server/src/db.ts`). Live player sessions write start history
and emit detailed events through `server/src/session.ts`. `/api/plays` accepts a
track ID and optional timestamp; current offline clients send each event there
with `client: "offline"`, which avoids the existing live scrobble-start path.
This does not preserve actual listened time, skip/seek behavior, or reliable
idempotency. It also cannot drive a correct after-the-fact scrobble decision.

The server has Last.fm (`lastfm.ts`) and ListenBrainz (`explore.ts`) integration,
plus Koito. Live scrobbling is currently scheduled from play starts and
confirmed after the configured threshold. Offline ingestion should store
backdated history first and schedule eligible provider submissions asynchronously
through the same server-owned credentials; clients must never receive provider
credentials.

## Server changes required

Additive server API work is feasible:

1. Authenticated manifest endpoints for a track and collections (album/playlist),
   including stable IDs, current ordered track list, metadata, size, ETag/content
   version, quality/codec/bitrate, artwork hash/URLs, lyrics availability and
   version, plus a cheap collection version. Reuse existing library access
   checks and ownership rules.
2. A progressive download endpoint using the existing source/transcode layer,
   with Range/If-Range, ETag, Content-Length where known, safe filenames, quality
   allowlist, and bounded concurrent transcodes. A fair queue/priority hint may
   be accepted, but must not permit starvation or bypass limits.
3. Batch artwork/lyrics can be fetched through current authenticated URLs; add
   explicit ETags and versions where missing. The existing artwork hash is
   already a useful immutable key.
4. Per-instance and per-user download enablement, optional quota/quality policy,
   and device-token association/revocation status. Existing account/device
   revocation should be consulted on reconnection. Remote wipe cannot reach a
   device while it remains offline; the client can wipe at its next authenticated
   contact.
5. Versioned authenticated play-event batch ingestion with a unique
   `(user_id, client_event_id)` key, separate event start and receipt timestamps,
   validated listened time and metadata taken from the server where the track
   remains present, and asynchronous scrobble forwarding.

Existing download and stream APIs remain compatible. Soft revalidation/expiry
is technically possible as a warning policy, but it is not DRM; a modified or
offline device can keep its local copy. Keep such a policy disabled by default.

## Storage, scheduling, and free-signing capabilities

Android app-private internal/no-backup storage, Room, WorkManager, and a
foreground service are available with free Android tooling. WorkManager is
appropriate for constrained background sync and retry; a foreground service
with a user-visible notification is appropriate for a user-started large
download when the OS permits it. Doze and vendor battery policies can defer
work. Media3 also has download facilities, but the existing client has its own
local-file and queue model; introducing another storage/notification layer would
duplicate state, so continue with a persisted job manager and platform workers
unless a targeted prototype shows a concrete benefit.

iOS background URLSession can continue user-initiated file transfers while the
app is suspended and report completion after relaunch. BGTaskScheduler is
best-effort and not a guaranteed periodic scheduler. Both work with free local
signing. Store files in Application Support, exclude them from iCloud backup,
use opaque filenames, and set file protection to complete-until-first-user-
authentication so playback can continue with the screen locked after the first
unlock. Local notifications are available without paid accounts, subject to
user permission. Neither platform can promise arbitrary background work or
remote erasure while offline.

## Data model and state machine

Use the existing native persistence initially, with versioned migrations, rather
than adding a cross-platform database dependency. Android may use the Room
dependency already present if its build confirms it; iOS can use SQLite through
the system library if the JSON index proves insufficient. Store one audio file
per server/account/track/quality/normalization version, opaque filename, size,
validator, metadata snapshot, cached lyrics/artwork references, and
collection-to-track references. A file is removed only after its last reference
is removed. Persist download jobs independently of the visible screen so they
survive process restart. Verify final size and ETag/hash before marking complete;
repair missing or corrupt files by returning them to the queue.

Keep the last server preference snapshot with the locally persisted account.
Apply it before startup requests so a custom color theme and other UI preferences
remain in effect when the app starts offline; refresh it from the server when
reachable and persist local or remote preference changes.

Connectivity is a three-state model: `online`, `offlineAutomatic`,
`offlineManual`. OS reachability is only a signal; `/api/healthz` determines
server reachability. Several consecutive failures should enter automatic offline
mode and several successes leave it, with exponential retry backoff. An
authenticated status check can indicate login required without blocking local
playback. Manual offline mode suppresses background network work and returns to
normal checking only after the user disables it. Debounce temporary no-path
notifications during Wi-Fi/cellular handoffs, probe immediately when a path
returns, and classify both the Managed OAuth `WWW-Authenticate` response and a
redirect to Cloudflare's Access login page as a reachable server that needs
interactive sign-in.

At offline transition, persist a snapshot of the server queue and current
playback, retain available entries in order (including the play-next partition),
and exclude unavailable entries except a current track that is already local or
fully buffered. Fill the tail from the current album/playlist context first,
then other downloaded tracks, with a bounded refill window and explicit
`offlineFiller` marker. Persist a local queue so restart offline is safe. Keep
the offline queue on reconnect by default; offer restoration of the previous
queue only if it is still valid. If the user edited the local queue and the
server queue version changed, require a visible choice before replacing either
queue. Do not silently overwrite another active client.

For play reporting, persist a UUID per play and a play-session accumulator that
uses monotonic playback time, excluding pauses, buffering, and forward-seek
skips. Repeat-one starts a new event per loop. Persist periodically and on
background/pause, and finalize orphan sessions using their saved listened
time. Keep acknowledged records briefly and never evict pending events. Upload
chronologically in bounded idempotent batches after authentication; apply
partial responses per event. Live reports and fallback upload use the same event
ID. The server detects duplicate IDs exactly; heuristic near-time deduplication
must be conservative so genuine repeats and simultaneous device plays survive.

## Scrobble rules and provider limits

Use the documented Last.fm rule: a track must be longer than 30 seconds, and a
listen qualifies after half its duration or four minutes, whichever comes
first. Last.fm accepts up to 50 scrobbles per request. Its current official API
docs return a per-track “timestamp too far in the past” ignored code but do not
publish a numeric age window. Therefore do not promise a fixed two-week cutoff;
surface provider rejection as expired for that provider and retain the history.

ListenBrainz provides `listen_type: "import"` for historical batches. Its
documented request maximum is 10,000,000 bytes, up to 1,000 listens per request,
and 10,240 bytes per individual listen. Keep batches comfortably under these
limits. Provider-specific age/rate handling belongs in server adapters, not the
client; a provider failure must not undo accepted history.

References: [Last.fm scrobbling rules](https://www.last.fm/api/scrobbling),
[Last.fm track.scrobble](https://www.last.fm/api/show/track.scrobble),
[ListenBrainz JSON submission](https://listenbrainz.readthedocs.io/en/latest/users/json.html),
[ListenBrainz core API](https://listenbrainz.readthedocs.io/en/latest/users/api/core.html).

## Feasibility verdict and risks

The requested mobile offline behavior is feasible with the current native
stacks and free signing. No paid Apple/Google developer account is required for
private storage, background audio, background URLSession/WorkManager downloads,
local notifications, or free sideload builds. Platform scheduling remains
best-effort, and iOS background work cannot guarantee periodic playlist sync.
The requirements that cannot be guaranteed are remote wiping while the device
stays offline, DRM against a rooted/jailbroken device, and a fixed Last.fm
historical age limit not documented by Last.fm.

Principal risks are large album downloads and server transcode load; database
state/file-system divergence on crash; stale metadata when the server is absent;
clock manipulation in old offline plays; account-switch leakage; competing
server queue edits; and OS suspension of background jobs. Address these with
quotas, bounded workers, atomic index writes, account-scoped stores, validators,
idempotency, explicit merge choices, and honest status in the UI.

Proceed incrementally: server manifest and ingestion contracts with tests;
native persistence/download recovery and integrity; queue and connectivity
state; management UI/settings; play-event ingestion/scrobble forwarding; then
integration docs and manual matrix. Existing offline playback/downloads remain
usable during the transition.
