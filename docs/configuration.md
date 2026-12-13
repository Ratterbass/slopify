# Configuration

Everything is set in the environment (the `environment:` block in compose;
`server/src/config.ts` has the details). Music at `/music`, state in `/data`.
Task schedules and per-task settings live in the app (Settings › Tasks); the
environment values for them only seed the defaults.

Addresses (`PUBLIC_URL`, `LIDARR_URL`, `SLSKD_URL`, `SOULARR_URL`, `BRAIN_URL`): `http://` in front is optional, Slopify adds it. Type `https://` yourself if the service really uses it.

| Env | Default | What it does |
| --- | --- | --- |
| `PUID` / `PGID` | `1000` / `1000` | The user the server runs as. The container makes `/data` and `CACHE_DIR` belong to it on start; give it read access to your music (and write access if `SAVE_TO_LIBRARY=1`) |
| `LASTFM_API_KEY` / `LASTFM_API_SECRET` | (unset) | Enable Last.fm scrobbling. Create API credentials at [Last.fm](https://www.last.fm/api/account/create), then connect each account under Settings → Scrobbling. |
| `KOITO_LISTENBRAINZ_URL` | (unset) | ListenBrainz-compatible submit-listens endpoint for a Koito instance, including `/apis/listenbrainz/1`; each person adds their Koito API key under Settings → Scrobbling. |
| `HOST` | `0.0.0.0` | Listen address |
| `PORT` | `8080` | Listen port |
| `MUSIC_DIR` | `/music` | The library (may be a NAS mount) |
| `CONFIG_DIR` / `DATA_DIR` | `/data` | Database, avatars, imports — small, precious. `CONFIG_DIR` wins if both set |
| `CACHE_DIR` | = `CONFIG_DIR` | Song heads, transcodes, artwork sizes — rebuildable, put it on an SSD |
| `HEADS` | `1` | Copy the first seconds of every track into the cache at scan; `0` disables |
| `HEAD_SECONDS` | `5` | Length of those heads |
| `TRANSCODE_CONCURRENCY` | `4` | Songs allowed to start transcoding at once (a slot is free again once the song is startable); twice this many encodes may be alive. Extra requests wait up to 20 s, then get a 503 the player retries. Raise it toward the core count on a big box. |
| `UV_THREADPOOL_SIZE` | Node's `4` | Node's file thread pool. With the library on a NAS, `16` keeps slow reads for the transcoder from queueing covers and the database behind them. |
| `TRANSCODE_CACHE_GB` | `60` | HLS transcode cache cap; nightly trim drops oldest-used |
| `SAVE_TO_LIBRARY` | `0` | `1` writes found lyrics and artwork into `MUSIC_DIR` (`.lrc` sidecars, `<album>/cover.jpg`, `<artist>/artist.jpg`) so they travel with your files. Needs the library writable by `PUID`; if it is not, the server says so and keeps them to itself |
| `SONG_CACHE_GB` | `0` | Whole songs copied to cache before playing; `0` = off |
| `OFFLINE_DOWNLOADS_ENABLED` | `1` | Allow authenticated clients to request the native offline download API. This is an instance-wide gate; it does not yet enforce a device's aggregate offline storage quota. |
| `OFFLINE_MAX_DOWNLOAD_BYTES` | `0` | Maximum size of one original source track accepted by the offline download endpoint; `0` means no per-track size cap. This does not yet track aggregate device usage. |
| `OFFLINE_DOWNLOAD_QUALITIES` | `original,aac-320,aac-160,aac-96` | Comma-separated allowed offline download qualities. User preferences may further restrict these qualities. |
| `ARTIST_INFO_ENABLED` / `TOURS_ENABLED` | `0` | Master switches for artist profile enrichment and concert/tour features. Both ship disabled. |
| `TICKETMASTER_ENABLED` | `0` | Enable the Ticketmaster Discovery event provider. Requires `TICKETMASTER_API_KEY` or `TICKETMASTER_API_KEY_FILE`. Default key quota guidance is documented in `docs/artist-info-and-tours.md`; current official pages differ on per-second limits, so Slopify uses the conservative limit. |
| `BANDSINTOWN_ENABLED` | `0` | Enable the Bandsintown adapter. Requires an app ID and `BANDSINTOWN_PERMISSION_ACKNOWLEDGED=1`; an app ID alone is not permission. Obtain written authorization covering the app, artists, caching and display/redistribution before enabling. |
| `BANDSINTOWN_APP_ID` / `BANDSINTOWN_APP_ID_FILE` | (unset) | Bandsintown app ID supplied by the administrator. Never place it in source control or an example compose file. File setting takes precedence. |
| `BANDSINTOWN_PERMISSION_ACKNOWLEDGED` | `0` | Must be explicitly set to `1` when enabling Bandsintown, confirming that the operator has obtained applicable written permission. This acknowledgement does not grant permission. |
| `BANDSINTOWN_ARTIST_ALLOWLIST` | (unset) | Optional comma-separated Slopify artist IDs or canonical artist names covered by the written authorization; when set, provider calls must supply a matching library artist ID or name. |
| `SCAN_ON_BOOT` | `1` | Full library walk at boot |
| `SCAN_PAUSE_MS` | `0` | Pause between files during a scan (gentle on a NAS) |
| `INCOMING_DIR` | (unset) | Ingest: new music lands here (SSD) and is moved to `NAS_DIR` |
| `NAS_DIR` | = `MUSIC_DIR` | Ingest destination |
| `INGEST_EVERY_MIN` | `10` | Ingest sweep interval |
| `INGEST_SETTLE_MIN` | `10` | A file must be this old before it moves |
| `INGEST_DELETE` | `0` | Delete emptied incoming folders |
| `INGEST_DELETE_SETTLE_MIN` | `60` | Folder quiet this long before deletion |
| `PUBLIC_URL` | (unset) | Public origin for generated share links and OIDC callbacks, e.g. `https://music.example.com`. OIDC requires this to be the public HTTPS origin |
| `SPEAKER_URL` | detected LAN address | Base URL speakers fetch audio from, e.g. `http://<server's LAN address>:8080`. Auto-detected with host networking; set it if the guess is wrong. Use a LAN-reachable HTTP URL for DLNA/LinkPlay renderers such as WiiM |
| `ADMIN_USER` / `ADMIN_PASS` | `admin` / **required on first start** | First account; set a unique password before first start (or use `ADMIN_PASS_FILE`). Existing databases are unaffected. The old `admin` default is refused outside tests. |
| `ADMIN_PASS_FILE` and other secret `*_FILE` settings | (unset) | Read the secret from a Docker-mounted file. Supported for `ADMIN_PASS`, `OIDC_CLIENT_SECRET`, `SLSKD_API_KEY`, `SPOTIFY_CLIENT_SECRET`, `LIDARR_API_KEY`, `BRAIN_KEY`, `THEAUDIODB_KEY`, `TICKETMASTER_API_KEY`, and `BANDSINTOWN_APP_ID`; a configured file takes precedence over its environment variable. |
| `OIDC_ENABLED` | `0` | Enable one OpenID Connect provider using Authorization Code + PKCE. Requires public HTTPS `PUBLIC_URL`, an issuer, and a client ID. |
| `OIDC_ISSUER_URL` | (unset) | Provider issuer URL; discovery uses its `/.well-known/openid-configuration`. Must use HTTPS, except explicit localhost development. Private self-hosted IdP addresses are allowed when explicitly configured. |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | (unset) | OIDC client credentials. An empty secret selects a public client; no client secret is sent by native apps. `OIDC_CLIENT_SECRET_FILE` is supported. |
| `OIDC_AUTHORIZATION_ENDPOINT` / `OIDC_TOKEN_ENDPOINT` / `OIDC_JWKS_URI` | (discovery) | Set all three to override discovery. Optional `OIDC_USERINFO_ENDPOINT` and `OIDC_END_SESSION_ENDPOINT` are manual metadata overrides. |
| `OIDC_SCOPES` | `openid profile email groups` | Requested scopes. The provider must include `openid`; group data is read from the ID token. |
| `OIDC_PROVIDER_NAME` / `OIDC_BUTTON_ICON` | `SSO` / (none) | Login button label and optional built-in icon name (`key`, `shield`, `lock`). |
| `OIDC_USERNAME_CLAIM` / `OIDC_EMAIL_CLAIM` / `OIDC_GROUPS_CLAIM` | `preferred_username` / `email` / `groups` | ID-token claim names used for provisioning and group checks. |
| `OIDC_ADMIN_GROUP` / `OIDC_ALLOWED_GROUP` | (unset) | Members of the admin group are promoted and demoted on each login (last-admin demotion is refused); allowed-group restricts login. |
| `OIDC_AUTO_CREATE_USERS` | `0` | Create an account on first SSO login. When off, an administrator must link accounts first. Invite redemption during SSO is not implemented. |
| `OIDC_ALLOW_EMAIL_LINKING` | `0` | Match an existing profile email only when the IdP asserts `email_verified=true`. **This can transfer an existing account to an IdP identity if the email claim is compromised or misconfigured; prefer explicit linking.** |
| `OIDC_REQUIRE_EMAIL_VERIFIED` | `1` | Require an email and verified email claim in the signed ID token. |
| `OIDC_ALLOW_INSECURE_HTTP` | `0` | Permit HTTP to localhost for local development. Does not allow HTTP to LAN/private IdP hosts. |
| `PASSWORD_LOGIN_ENABLED` | (database setting) | Optional `1`/`0` override; takes precedence over the admin UI. Setting `0` requires healthy OIDC and a linked admin at startup. |
| `PASSWORD_LOGIN_FORCE_ENABLE` | `0` | Break-glass recovery override: force password login on and log a prominent warning. Requires server configuration access. |
| `LOG_LEVEL` | `info` | Fastify log level |
| `TRUSTED_PROXIES` | (unset) | Comma-separated proxy peer IPs/CIDRs allowed to supply forwarding headers, e.g. the NPM container IP or its dedicated Docker subnet. Forwarding headers from every other peer are ignored. |
| `TRUSTED_PROXY_HOPS` | `1` | Number of trusted proxy hops, including the TCP peer. Use `1` for NPM directly in front of Slopify. |
| `TRUSTED_PROXY_HEADER` | `x-forwarded-for` | Client address source from a trusted proxy: `x-forwarded-for`, `x-real-ip`, or `cf-connecting-ip`. XFF is resolved from the right and skips trusted proxy addresses; never trusts the leftmost entry. |
| `TRUST_CF_CONNECTING_IP` | `0` | Must be `1` to enable `TRUSTED_PROXY_HEADER=cf-connecting-ip`. Use only when the trusted proxy sanitizes that header. |
| `TRUSTED_NETWORKS` | (unset) | Comma-separated IPv4/IPv6 CIDRs considered local for server-discovered playback devices, e.g. `192.168.1.0/24,10.8.0.0/24`. Environment value overrides the admin editor. Empty means nobody matches as local. |
| `CORS_ORIGINS` | (unset) | Comma-separated exact browser origins allowed by CORS. Empty means same-origin only; credentials are not enabled. |
| Human token lifetime | 30 days idle / 90 days absolute | Web, desktop, and phone sessions expire automatically. Service, household, and speaker tokens are outside this human-session policy. |
| `SHARE_PATH_PREFIX` | `/share` | Prefix for public share pages and their scoped metadata/media routes. |
| `SHARE_MAX_LIFETIME_DAYS` | `365` | Maximum lifetime accepted for a share; every share has an expiry. |
| `SHARE_STREAM_BITRATE` | `320` | Public AAC bitrate in kbps for lossless sources; rounded to 96, 160 or 320 and served from the existing transcode cache. A new share queues the cache warmup in the background. Known lossy sources always pass through byte-for-byte, regardless of this setting. |
| `SHARE_CLEANUP_INTERVAL_MS` | `3600000` | How often expired and revoked shares are permanently removed. Cleanup also runs on startup. |
| `SHARE_PASSWORD_ATTEMPTS` | `10` | Password submissions allowed per client IP per minute. |
| `SHARE_RATE_MAX` | `2400` | General public share requests per client IP per minute. |
| `SHARE_STREAM_CONCURRENCY` / `SHARE_STREAM_PER_IP` | `4` / `2` | Simultaneous public audio streams globally and per IP, including transcodes and direct passthrough. |
| `SHARE_DOWNLOAD_CONCURRENCY` | `2` | Simultaneous album/playlist zip downloads globally (one per IP). |
| `SHARE_MAX_ZIP_BYTES` / `SHARE_MAX_ZIP_MS` | `2147483648` / `1800000` | Album/playlist zip size and generation-time guards. |
| `SHARE_PLATFORM_LINKS` | `0` | Opt into server-side platform links. Track metadata is sent to MusicBrainz when enabled. |
| `SHARE_MUSICBRAINZ` | `0` | Use MusicBrainz URL relationships for exact platform URLs (requires platform links enabled). |
| `MUSICBRAINZ_USER_AGENT` | `Slopify/0.1 (contact: admin@example.invalid)` | Identifying User-Agent. Set a real contact address before enabling lookups. |
| `SHARE_ODESLI` | `0` | Attempt to expand an exact MusicBrainz platform URL through Odesli. API failures fall back to platform search links. |
| `SHARE_LINK_CACHE_HIT_DAYS` / `SHARE_LINK_CACHE_MISS_HOURS` | `90` / `24` | Positive and negative platform-link cache durations. |
| `LOGIN_RATE_MAX` | `10` | Login attempts per IP per minute |
| `RATE_MAX` | `600` | All API requests per IP per minute |
| `SPEAKERS` | `1` | Speaker discovery: Chromecast, BluOS, Sonos / DLNA, AirPlay, Roku (needs host networking in Docker); `0` = off |
| `CLIAIRPLAY` | bundled | Path to the `cliairplay` binary outside the Docker image; without it AirPlay speakers are not offered |
| `MDNS` | `1` | Announce the server on the LAN (`_slopify._tcp`) so Home Assistant finds it; `0` = off |
| `BLUOS_GROUPS` | `slopify` | BluOS speakers are grouped only by Slopify's speaker groups; a group made elsewhere (the BluOS app) is unlinked within a minute. `keep` leaves those alone |
| `SOURCE_URL` | this repository | The source code link every app shows in Settings › About; point it at your fork if you run a modified Slopify (the AGPL asks you to offer your users its source) |
| `LANGUAGE` | `auto` | The app's language for everyone: `en`, `es`, `fr`, `de`, `it`, `pt-BR`, `nl`, `pl`, `ru`, `uk`, `tr`, `sv`, `da`, `nb`, `fi`, `cs`, `ja`, `ko`, `zh-CN`, `zh-TW`, `id`, `vi`. `auto` follows each browser or phone. Anyone can still pick their own in Settings › Language |
| `SERVER_NAME` | `Slopify on <host>` | Name the announced server is shown under (`Slopify` on Docker's default network) |
| `DEMO` | `0` | `1` makes a public try-it-out server: no sign-in form, every visitor gets a guest account of their own with a copy of the admin's playlists, likes and history. Guests can play, like and make playlists; settings, scans, accounts and uploads are refused. Idle guests are removed after a day |
| `SLSKD_URL` / `SLSKD_API_KEY` / `SLSKD_DOWNLOADS_DIR` | (unset) | slskd for Upgrade to FLAC and Fetch songs (chart and pulled-playlist songs, one at a time; see Tasks); all three are needed |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | (unset) | A Spotify app's client credentials (developer.spotify.com), to read playlists people and labels make: the TikTok Viral chart and Pull playlists. Spotify's own playlists are closed to outside apps |
| `BRAIN_KEY` | (unset) | Turns on the [brain](../brain/README.md): a recommender on your GPU for smart shuffle, autoplay and radio. The same value on the brain. Its rules live in Settings › Admin › Tasks › Brain |
| `BRAIN_URL` | `http://127.0.0.1:8097` when `BRAIN_KEY` is set | Where the brain is, when it isn't on this machine. Unset key or down brain = Slopify's own mixes |
| `BRAIN_TIMEOUT_MS` | `1500` | How long to wait for the brain before using Slopify's own mix |
| `BRAIN_DAILY_MIXES` | `0` | `1`: Home's Daily Mixes fill up with songs that *sound* like the artist's (the brain's CLAP audio embeddings) instead of similar artists and genres. Needs the brain on; any mix it can't answer in time is made the usual way |
| `LIDARR_URL` / `LIDARR_API_KEY` | (unset) | Lidarr integration (discographies, requests, downloads page) |
| `LIDARR_ROOT` | `/music` | The library as Lidarr's container sees it |
| `LIDARR_QUALITY_PROFILE` / `LIDARR_METADATA_PROFILE` | (blank) | Profiles for artists Slopify adds; blank = Lidarr's first |
| `LIDARR_SEARCH_ON_REQUEST` | `0` | `1`: a request also fires Lidarr's indexer search immediately |
| `THEAUDIODB_KEY` | `123` | TheAudioDB key for wide artist photos (artist page banners); `123` is its free public key, empty turns it off. A `backdrop.jpg` / `fanart.jpg` in the artist's folder is used first |
| `ENRICH_EVERY_H` | `1` | Fetch lyrics & artwork interval |
| `TASKS_WANTED_TARGET` | `25` | Cap on what background chores put on Lidarr's wanted list |
| `DISCOVERY_PER_RUN` | `10` | Albums per Discover run |
| `BACKLOG_EVERY_H` / `BACKLOG_PER_RUN` / `BACKLOG_ARTISTS_PER_RUN` | `6` / `10` / `5` | Fill-in-discographies pace |
| `FLAC_PER_RUN` | `40` | Upgrade-to-FLAC tracks per run |
| `DOWNLOADS_INDEXER_FALLBACK` | `1` | Watch downloads searches Lidarr's own indexers once before giving up on an album Soulseek never found (`0` = Soulseek only) |
| `ALIGN_MODEL` | `turbo` | Whisper model that lines lyrics up (gpu image) |
| `ALIGN_PYTHON` / `ALIGN_SCRIPT` | gpu image paths | Where the aligner lives, if you run it outside the gpu image |

## Sharing defaults and limits

Each user can choose defaults in **Settings › Sharing**: expiry (preset or a
number of days), whether downloads and original quality are allowed, whether
the public player shows who shared the item, and an optional play limit. New
shares use these defaults only for options the client omitted; explicit values
always win. Passwords are never stored as a default. The built-in expiry is 7
days, and `SHARE_MAX_LIFETIME_DAYS` caps the expiry a user can select. The
server generates public links under `PUBLIC_URL` and `SHARE_PATH_PREFIX`.

Platform-link resolution runs after playback begins and is cached by track;
the browser never contacts MusicBrainz or Odesli directly. MusicBrainz requests
are serialized at no more than one per second. The public Odesli API may be
unavailable; when it does not answer, the player retains exact MusicBrainz URLs
and supplies platform search URLs for the remaining services. Optional
platform search links can be enabled with `SHARE_PLATFORM_LINKS`; the
MusicBrainz and Odesli lookup settings above control exact-link enrichment.

Queue controls, touch gestures, and current-track sharing are described in the
[queue operations guide](queue-semantics.md). The web/server-speaker queue has
a fixed maximum of 5,000 entries. Adding tracks to an empty queue leaves it
paused; it does not start playback automatically.

## Server playback-device access

Administrators can edit **Settings → Playback devices** from any network.
Choose trusted-network-only, everyone, or admins-only as the default policy;
per-device policies override that default. The admin override allows
administrators to use server-discovered devices even when their address is
outside the trusted CIDRs. If `TRUSTED_NETWORKS` is set in the environment,
the editor is read-only and the environment value takes precedence. An empty
network list matches no ordinary clients, so trusted-only devices are hidden
from them. Use the page's connection check to confirm the TCP peer, forwarded
headers, resolved client address and warnings; proxy setup is described in
[reverse-proxy.md](reverse-proxy.md).

This is a convenience boundary, not strong authentication. Anyone with an
authenticated account whose resolved IP is inside a trusted CIDR can use
trusted-only server devices. Client-discovered devices keep their existing
same-network behavior.
