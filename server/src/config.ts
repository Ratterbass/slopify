// Everything the container needs, from the environment. Defaults are the
// homelab defaults: mount your music at /music, keep state in /data.
import path from 'node:path';
import fs from 'node:fs';
import { validateCidrs } from './proxy.js';

const env = (k: string, d: string) => process.env[k] ?? d;
if (process.env.PASSWORD_LOGIN_ENABLED !== undefined && !['0', '1'].includes(process.env.PASSWORD_LOGIN_ENABLED)) throw new Error('PASSWORD_LOGIN_ENABLED must be 0 or 1');
if (process.env.OIDC_ENABLED !== undefined && !['0', '1'].includes(process.env.OIDC_ENABLED)) throw new Error('OIDC_ENABLED must be 0 or 1');
for (const key of ['ARTIST_INFO_ENABLED', 'TOURS_ENABLED', 'TICKETMASTER_ENABLED', 'BANDSINTOWN_ENABLED', 'BANDSINTOWN_PERMISSION_ACKNOWLEDGED']) {
  if (process.env[key] !== undefined && !['0', '1'].includes(process.env[key]!)) throw new Error(`${key} must be 0 or 1`);
}
const secret = (k: string, d = '') => {
  const file = process.env[`${k}_FILE`];
  if (file) {
    try { return fs.readFileSync(file, 'utf8').trimEnd(); }
    catch { throw new Error(`${k}_FILE could not be read`); }
  }
  return process.env[k] ?? d;
};
// An address from the settings: http:// is added when it was left out (these
// are services on your own network), a trailing slash goes.
export const serviceUrl = (raw: string): string => {
  const u = raw.trim().replace(/\/+$/, '');
  return !u || /^https?:\/\//i.test(u) ? u : `http://${u}`;
};

export const config = {
  port: Number(env('PORT', '8080')),
  host: env('HOST', '0.0.0.0'),
  musicDir: path.resolve(env('MUSIC_DIR', '/music')),
  // Three places: config (the database, avatars, imports: small, precious),
  // cache (song heads, transcodes, artwork sizes: all rebuildable, on the SSD)
  // and the music itself (MUSIC_DIR, may be a NAS).
  dataDir: path.resolve(env('CONFIG_DIR', env('DATA_DIR', '/data'))),
  cacheDir: path.resolve(env('CACHE_DIR', env('CONFIG_DIR', env('DATA_DIR', '/data')))),
  // Heads (the first HEAD_SECONDS of every song mirrored to the cache so
  // playback starts at SSD speed while a NAS wakes). HEADS=0 turns the whole
  // machinery off: no cutting at scan, every byte read from MUSIC_DIR.
  headsEnabled: env('HEADS', '1') !== '0',
  headSeconds: Number(env('HEAD_SECONDS', '5')),
  // HLS transcodes under CACHE_DIR/transcodes; the nightly trim drops the
  // oldest-used past this size.
  transcodeCacheGb: Number(env('TRANSCODE_CACHE_GB', '60')),
  // Foreground (someone pressed play) HLS transcodes running at once; excess
  // requests wait their turn. Warms have their own, lower cap.
  transcodeConcurrency: Math.max(1, Number(env('TRANSCODE_CONCURRENCY', '4')) || 4),
  offlineDownloadsEnabled: env('OFFLINE_DOWNLOADS_ENABLED', '1') === '1',
  // 0 means no instance-wide cap. Per-user preferences may set a lower cap.
  offlineMaxDownloadBytes: Math.max(0, Number(env('OFFLINE_MAX_DOWNLOAD_BYTES', '0')) || 0),
  offlineDownloadQualities: (() => {
    const allowed = new Set(['original', 'aac-320', 'aac-160', 'aac-96']);
    const raw = env('OFFLINE_DOWNLOAD_QUALITIES', 'original,aac-320,aac-160,aac-96').split(',').map((x) => x.trim()).filter(Boolean);
    if (!raw.length || raw.some((x) => !allowed.has(x))) throw new Error('OFFLINE_DOWNLOAD_QUALITIES must be a comma-separated subset of original,aac-320,aac-160,aac-96');
    return [...new Set(raw)];
  })(),
  artistTours: {
    artistInfoEnabled: env('ARTIST_INFO_ENABLED', '0') === '1',
    toursEnabled: env('TOURS_ENABLED', '0') === '1',
    ticketmasterEnabled: env('TICKETMASTER_ENABLED', '0') === '1',
    ticketmasterApiKey: secret('TICKETMASTER_API_KEY', ''),
    bandsintownEnabled: env('BANDSINTOWN_ENABLED', '0') === '1',
    bandsintownAppId: secret('BANDSINTOWN_APP_ID', ''),
    bandsintownPermissionAcknowledged: env('BANDSINTOWN_PERMISSION_ACKNOWLEDGED', '0') === '1',
    bandsintownArtistAllowlist: env('BANDSINTOWN_ARTIST_ALLOWLIST', '').split(',').map((x) => x.trim()).filter(Boolean),
  },
  // Fetched extras live in the library too: lyrics as .lrc sidecars, artist
  // pictures as <artist>/artist.jpg, found covers as <album>/cover.jpg - so
  // nothing external is ever fetched twice. Off by default: the library is
  // left untouched unless SAVE_TO_LIBRARY=1 (and MUSIC_DIR is writable).
  saveToLibrary: env('SAVE_TO_LIBRARY', '0') === '1',
  // Whole songs copied from the NAS to the cache when they are about to play,
  // least recently played dropped first past this size (0 = off).
  songCacheGb: Number(env('SONG_CACHE_GB', '0')),
  // A full walk of MUSIC_DIR at boot if asked; recurring scans are the
  // "Scan library" task (daily 04:00 by default, changeable in the admin
  // dashboard). SCAN_PAUSE_MS between files keeps a walk over a NAS gentle.
  scanOnBoot: env('SCAN_ON_BOOT', '1') !== '0',
  scanPauseMs: Number(env('SCAN_PAUSE_MS', '0')),
  // New music lands in INCOMING_DIR (SSD) and is moved to NAS_DIR (see ingest.ts).
  ingest: {
    incomingDir: env('INCOMING_DIR', ''),
    nasDir: env('NAS_DIR', env('MUSIC_DIR', '/music')),
    everyMin: Number(env('INGEST_EVERY_MIN', '10')),
    settleMin: Number(env('INGEST_SETTLE_MIN', '10')),
    deleteAfter: env('INGEST_DELETE', '0') === '1',
    deleteSettleMin: Number(env('INGEST_DELETE_SETTLE_MIN', '60')), // nothing written in a folder this long before it is deleted
  },
  // Forwarded client addresses are honored only when the TCP peer matches one
  // of these proxy CIDRs. Configure NPM's stable address/network, never the
  // entire app LAN as a set of trusted proxies.
  trustedProxies: validateCidrs(env('TRUSTED_PROXIES', '')),
  trustedProxyHops: (() => {
    const raw = env('TRUSTED_PROXY_HOPS', '1');
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 1 || n > 16) throw new Error('TRUSTED_PROXY_HOPS must be an integer from 1 to 16');
    return n;
  })(),
  trustedProxyHeader: (() => {
    const h = env('TRUSTED_PROXY_HEADER', 'x-forwarded-for').toLowerCase();
    if (!['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'].includes(h)) throw new Error('TRUSTED_PROXY_HEADER must be x-forwarded-for, x-real-ip, or cf-connecting-ip');
    if (h === 'cf-connecting-ip' && env('TRUST_CF_CONNECTING_IP', '0') !== '1') throw new Error('Set TRUST_CF_CONNECTING_IP=1 to trust CF-Connecting-IP');
    return h as 'x-forwarded-for' | 'x-real-ip' | 'cf-connecting-ip';
  })(),
  trustedNetworks: validateCidrs(env('TRUSTED_NETWORKS', '')),
  trustedNetworksEnv: process.env.TRUSTED_NETWORKS !== undefined,
  corsOrigins: env('CORS_ORIGINS', '').split(',').map((x) => x.trim()).filter(Boolean),
  publicUrl: serviceUrl(env('PUBLIC_URL', '')),
  // LAN-reachable address used in URLs fetched directly by speakers. Keep it
  // separate from PUBLIC_URL: OIDC and public share links commonly need HTTPS,
  // while many DLNA/LinkPlay renderers only support plain HTTP.
  speakerUrl: serviceUrl(env('SPEAKER_URL', '')),
  // Public share links are always bounded in lifetime. Prefix stays separate
  // from /api so a reverse proxy can apply dedicated caching and limits.
  shares: {
    prefix: `/${env('SHARE_PATH_PREFIX', '/share').split('/').filter(Boolean).join('/')}`,
    maxLifetimeDays: Math.max(1, Number(env('SHARE_MAX_LIFETIME_DAYS', '365')) || 365),
    streamBitrate: Math.min(320, Math.max(64, Number(env('SHARE_STREAM_BITRATE', '320')) || 320)),
    cleanupEveryMs: Math.max(60000, Number(env('SHARE_CLEANUP_INTERVAL_MS', '3600000')) || 3600000),
    passwordAttempts: Math.max(1, Number(env('SHARE_PASSWORD_ATTEMPTS', '10')) || 10),
    publicRateMax: Math.max(100, Number(env('SHARE_RATE_MAX', '2400')) || 2400),
    streamConcurrency: Math.max(1, Number(env('SHARE_STREAM_CONCURRENCY', '4')) || 4),
    streamPerIp: Math.max(1, Number(env('SHARE_STREAM_PER_IP', '2')) || 2),
    downloadConcurrency: Math.max(1, Number(env('SHARE_DOWNLOAD_CONCURRENCY', '2')) || 2),
    maxZipBytes: Math.max(1, Number(env('SHARE_MAX_ZIP_BYTES', String(2 * 1024 ** 3))) || 2 * 1024 ** 3),
    maxZipMs: Math.max(60000, Number(env('SHARE_MAX_ZIP_MS', '1800000')) || 1800000),
    platformLinks: env('SHARE_PLATFORM_LINKS', '0') === '1',
    musicBrainz: env('SHARE_MUSICBRAINZ', '0') === '1',
    odesli: env('SHARE_ODESLI', '0') === '1',
    musicBrainzUserAgent: env('MUSICBRAINZ_USER_AGENT', 'Slopify/0.1 (contact: admin@example.invalid)'),
    linkCacheHitDays: Math.max(1, Number(env('SHARE_LINK_CACHE_HIT_DAYS', '90')) || 90),
    linkCacheMissHours: Math.max(1, Number(env('SHARE_LINK_CACHE_MISS_HOURS', '24')) || 24),
  },
  adminUser: env('ADMIN_USER', 'admin'),
  adminPass: secret('ADMIN_PASS', 'admin'),
  oidc: {
    enabled: env('OIDC_ENABLED', '0') === '1',
    issuer: env('OIDC_ISSUER_URL', ''),
    authorizationEndpoint: env('OIDC_AUTHORIZATION_ENDPOINT', ''),
    tokenEndpoint: env('OIDC_TOKEN_ENDPOINT', ''),
    jwksUri: env('OIDC_JWKS_URI', ''),
    userinfoEndpoint: env('OIDC_USERINFO_ENDPOINT', ''),
    endSessionEndpoint: env('OIDC_END_SESSION_ENDPOINT', ''),
    clientId: env('OIDC_CLIENT_ID', ''),
    clientSecret: secret('OIDC_CLIENT_SECRET'),
    scopes: env('OIDC_SCOPES', 'openid profile email groups').split(/\s+/).filter(Boolean),
    providerName: env('OIDC_PROVIDER_NAME', 'SSO'),
    buttonIcon: ['key', 'shield', 'lock'].includes(env('OIDC_BUTTON_ICON', '')) ? env('OIDC_BUTTON_ICON', '') : '',
    usernameClaim: env('OIDC_USERNAME_CLAIM', 'preferred_username'),
    emailClaim: env('OIDC_EMAIL_CLAIM', 'email'),
    groupsClaim: env('OIDC_GROUPS_CLAIM', 'groups'),
    adminGroup: env('OIDC_ADMIN_GROUP', ''),
    allowedGroup: env('OIDC_ALLOWED_GROUP', ''),
    autoCreateUsers: env('OIDC_AUTO_CREATE_USERS', '0') === '1',
    allowEmailLinking: env('OIDC_ALLOW_EMAIL_LINKING', '0') === '1',
    requireEmailVerified: env('OIDC_REQUIRE_EMAIL_VERIFIED', '1') !== '0',
    allowHttp: env('OIDC_ALLOW_INSECURE_HTTP', '0') === '1',
  },
  passwordLoginEnv: process.env.PASSWORD_LOGIN_ENABLED === undefined ? null : process.env.PASSWORD_LOGIN_ENABLED === '1',
  passwordLoginForceEnable: env('PASSWORD_LOGIN_FORCE_ENABLE', '0') === '1',
  logLevel: env('LOG_LEVEL', 'info'),
  loginRateMax: Number(env('LOGIN_RATE_MAX', '10')), // per IP per minute; raised for the E2E suite
  rateMax: Number(env('RATE_MAX', '600')), // all requests, per IP per minute; raised for the E2E suite (one IP plays every device)
  // Find and drive Chromecast / BluOS speakers on the server's network (needs host networking in Docker).
  speakers: env('SPEAKERS', '1') !== '0',
  // Announce the server on the LAN over mDNS (_slopify._tcp) so Home Assistant
  // and other apps can find it; SERVER_NAME is the name they show.
  mdns: env('MDNS', '1') !== '0',
  // TheAudioDB key for wide artist photos (artist page banners); '123' is its
  // free public key. Empty turns banner fetching off.
  theAudioDbKey: secret('THEAUDIODB_KEY', '123'),
  // Where this server's source code is (shown in every app's About, as the
  // AGPL asks of a server people use over a network): a modified deployment
  // points it at its own source.
  sourceUrl: env('SOURCE_URL', 'https://github.com/lukasbaxter/slopify'),
  // 'slopify' (default): BluOS speakers are only ever grouped by Slopify's
  // speaker groups; a group made elsewhere (the BluOS app, another controller)
  // is unlinked within a minute. 'keep' leaves such groups alone.
  bluosGroups: env('BLUOS_GROUPS', 'slopify') === 'keep' ? 'keep' as const : 'slopify' as const,
  serverName: env('SERVER_NAME', ''),
  // The app's language for everyone on this server ('de', 'pt-BR', 'zh-TW'...);
  // 'auto' follows each browser or phone. A person's own pick in Settings wins.
  // Tolerates the gettext form (en_US:en).
  language: env('LANGUAGE', 'auto').split(':')[0].split('.')[0].replace('_', '-') || 'auto',
  // A public try-it-out server: no sign-in, a guest account per visitor cloned from the admin's (demo.ts).
  demo: env('DEMO', '0') === '1',
  // slskd (Soulseek) for Upgrade to FLAC; SLSKD_DOWNLOADS_DIR is slskd's
  // finished-downloads folder as this container sees it.
  slskdUrl: serviceUrl(env('SLSKD_URL', '')),
  slskdKey: secret('SLSKD_API_KEY', ''),
  slskdDownloadsDir: env('SLSKD_DOWNLOADS_DIR', ''),
  // An app's client credentials for reading Spotify playlists (charts.ts: TikTok viral, pulled playlists).
  spotifyClientId: env('SPOTIFY_CLIENT_ID', ''),
  spotifyClientSecret: secret('SPOTIFY_CLIENT_SECRET', ''),
  // Lidarr runs acquisition: the artist page's full discography, "Request"
  // buttons, Release Radar, global search and the Downloads page all speak
  // its API directly. Point it at the same library this server scans and
  // add a Webhook notification in Lidarr to
  //   POST <slopify>/api/hooks/lidarr?key=<LIDARR_API_KEY>
  // so imported albums are playable seconds later. Anything that actually
  // fetches music (an indexer in Lidarr, Soularr bridging slskd, ...) is
  // configured in Lidarr itself, not here.
  // Soularr (Soulseek for Lidarr's wanted list), optional: lets the
  // Downloads page say what it is doing about each waiting album. SOULARR_LOG
  // = its log file (log_to_file = True; mount its data folder read only, the
  // config.ini beside the log is read too); SOULARR_URL = its Web UI, so
  // Retry can clear an album it skips after a failed import.
  soularr: {
    log: env('SOULARR_LOG', ''),
    url: serviceUrl(env('SOULARR_URL', '')),
  },
  lidarr: {
    url: serviceUrl(env('LIDARR_URL', '')),
    apiKey: secret('LIDARR_API_KEY', ''),
    // the library's path as LIDARR's container sees it (webhook paths and
    // added artists are translated from/to this root)
    root: env('LIDARR_ROOT', '/music'),
    // profile for artists this server adds: a name or an id; blank = Lidarr's first
    qualityProfile: env('LIDARR_QUALITY_PROFILE', ''),
    metadataProfile: env('LIDARR_METADATA_PROFILE', ''),
    // '1': a Request also fires Lidarr's own indexer search immediately
    // (for setups without Soularr); default leaves the first try to whatever
    // watches Lidarr's wanted list, Retry on the Downloads page searches.
    searchOnRequest: env('LIDARR_SEARCH_ON_REQUEST', '0') === '1',
  },
  // Scheduled tasks (the admin dashboard's Tasks section). Schedules ship
  // with each task and are changed in the dashboard (persisted in the
  // database); these envs seed the interval defaults and cap how much the
  // background chores (discovery, backlog) put on Lidarr's wanted list,
  // so a person's own request never waits behind them.
  // The brain (brain/ in this repo): a recommender on a GPU box. Slopify asks
  // it what to play next (smart shuffle, autoplay, radio, Home) and falls
  // back to its own mixes when it is unset, slow or down. BRAIN_KEY is the
  // shared secret both ways: the brain reads the catalog, plays and audio
  // with it (/api/brain/*), Slopify sends it to the brain.
  brain: {
    // With only the key set, the brain is next door: the README's compose
    // runs both on host networking.
    url: serviceUrl(env('BRAIN_URL', secret('BRAIN_KEY', '') ? 'http://127.0.0.1:8097' : '')),
    key: secret('BRAIN_KEY', ''),
    timeoutMs: Number(env('BRAIN_TIMEOUT_MS', '1500')),
    // Home's Daily Mixes from how songs sound (the brain's CLAP audio
    // embeddings) instead of Deezer's similar artists and genres. Opt-in;
    // still needs the brain on (Settings > Admin > Tasks > Brain).
    dailyMixes: env('BRAIN_DAILY_MIXES', '0') === '1',
  },
  tasks: {
    enrichEveryH: Number(env('ENRICH_EVERY_H', '1')),
    wantedTarget: Number(env('TASKS_WANTED_TARGET', '25')),
    discoveryPerRun: Number(env('DISCOVERY_PER_RUN', '10')),
    // Places on the wanted list the background chores leave free, so a
    // person's own request is searched on the downloader's very next round.
    requestReserve: Number(env('TASKS_REQUEST_RESERVE', '5')),
    backlogEveryH: Number(env('BACKLOG_EVERY_H', '1')),
    backlogPerRun: Number(env('BACKLOG_PER_RUN', '10')),
    backlogArtistsPerRun: Number(env('BACKLOG_ARTISTS_PER_RUN', '15')),
    flacPerRun: Number(env('FLAC_PER_RUN', '40')),
    // Watch downloads: an album Soulseek never found is searched once with
    // Lidarr's own indexers before it is given up (the task's toggle default).
    indexerFallback: env('DOWNLOADS_INDEXER_FALLBACK', '1') !== '0',
  },
  // Lyric alignment on the GPU (the "Sync lyrics" task). Only the gpu image
  // ships the Python side; elsewhere the task says so and stands down.
  align: {
    python: env('ALIGN_PYTHON', '/opt/align/bin/python'),
    script: env('ALIGN_SCRIPT', ''), // default: aligner/align.py in the app
    model: env('ALIGN_MODEL', 'turbo'),
  },
};
if (config.artistTours.bandsintownEnabled && !config.artistTours.bandsintownAppId) throw new Error('BANDSINTOWN_ENABLED requires BANDSINTOWN_APP_ID or BANDSINTOWN_APP_ID_FILE');
if (config.artistTours.bandsintownEnabled && !config.artistTours.bandsintownPermissionAcknowledged) throw new Error('BANDSINTOWN_ENABLED requires BANDSINTOWN_PERMISSION_ACKNOWLEDGED=1 after written Bandsintown approval is obtained');
if (config.artistTours.ticketmasterEnabled && !config.artistTours.ticketmasterApiKey) throw new Error('TICKETMASTER_ENABLED requires TICKETMASTER_API_KEY or TICKETMASTER_API_KEY_FILE');
export type Config = typeof config;
