// The Fastify app, built without listening so tests can inject requests.
// API lives under /api; the built web app is served from / when present.
import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { clientIpOf, isTrustedProxy, normalizeIp } from './proxy.js';
import { proxyConfig } from './deviceAccess.js';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { openDb, type DB } from './db.js';
import { ensureAdmin, registerAuth } from './auth.js';
import { registerLibrary } from './library.js';
import { registerArtistTourRoutes } from './artistTours.js';
import { artistTourTask } from './artistTourTask.js';
import { MusicBrainzArtistProvider } from './musicbrainzArtist.js';
import { TicketmasterProvider } from './ticketmaster.js';
import { BandsintownProvider } from './bandsintown.js';
import { registerRadio } from './radio.js';
import { registerStream } from './stream.js';
import { brainTask, isBrain, registerBrain, registerBrainAuth } from './brain.js';
import { registerSocial } from './social.js';
import { registerLibraryLayout } from './libraryLayout.js';
import { registerAdmin } from './admin.js';
import websocket from '@fastify/websocket';
import { registerSession, WS_MAX_PAYLOAD } from './session.js';
import { registerScrobbling } from './explore.js';
import { registerDiscover } from './discover.js';
import { registerPlaylistReco } from './playlistreco.js';
import { registerJobs } from './jobs.js';
import { registerAi } from './ai.js';
import { registerMadeForYou, madeForYouTask } from './madeforyou.js';
import { chartTasks, registerCharts, spotifyClient } from './charts.js';
import { songFetchTask } from './songfetch.js';
import { registerSpotifyImport } from './spotifyImport.js';
import { registerDownloads } from './downloads.js';
import { lidarrClient, registerLidarrHook } from './lidarr.js';
import { soularrClient } from './soularr.js';
import { registerTasks, builtinTasks } from './tasks.js';
import { lyricSyncTask, registerLyricSync } from './lyricsync.js';
import { registerIngest } from './ingest.js';
import { SongCache } from './songcache.js';
import { defaultServerName, registerServerInfo } from './advertise.js';
import { registerAddresses } from './addresses.js';
import { registerDemo } from './demo.js';
import { registerReports } from './reports.js';
import { registerShares } from './shares.js';
import { registerOidc } from './oidc.js';

// The release this server is: SLOPIFY_VERSION, stamped into the image by the
// Dockerfile (the tag, or main-<commit>), else package.json in development.
export const VERSION: string = process.env.SLOPIFY_VERSION || (() => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return '0.0.0'; } })();
const here = path.dirname(fileURLToPath(import.meta.url));
// server/dist/app.js or server/src/app.ts -> repo root
export const repoRoot = path.resolve(here, '..', '..');

export type BuildOptions = { dataDir?: string; cacheDir?: string; musicDir?: string; db?: DB; speakers?: boolean; demo?: boolean };

// Tokens ride in URLs (?token=, ?api_key=, ?key= — media elements cannot send
// headers), so mask their values before a request line reaches the log.
const maskUrl = (u: string) => u.replace(/([?&](?:token|api_key|key|session|ticket|code|state)=)[^&#]*/gi, '$1***');

export async function buildServer(opts: BuildOptions = {}) {
  // Trust only explicitly configured proxy peers. The request-aware resolver
  // below is shared with rate limits, audit records and network policies.
  const trustProxy = (addr: string, hop: number) => hop < proxyConfig.trustedProxyHops
    && isTrustedProxy(normalizeIp(addr) || '', proxyConfig.trustedProxies);
  const app = Fastify({
    logger: {
      level: config.logLevel,
      serializers: { req: (req: any) => ({ method: req.method, url: maskUrl(req.url), remoteAddress: clientIpOf(req, proxyConfig) || normalizeIp(req.socket?.remoteAddress) || 'unknown' }) },
    },
    trustProxy,
  });
  if (config.trustedNetworks.length && !config.trustedProxies.length) app.log.warn('TRUSTED_NETWORKS is configured but TRUSTED_PROXIES is empty; forwarded client addresses will be ignored, so requests through a Docker proxy may not match the intended networks.');
  if (config.artistTours.bandsintownEnabled) app.log.warn('Bandsintown access requires approval from Bandsintown; you confirm you have it. The operator is responsible for written permission covering this application, artists, and data handling.');
  let proxyAddressSeen = 0, proxyAddressWarned = false;
  app.addHook('onRequest', async (req) => {
    const peer = normalizeIp(req.socket?.remoteAddress);
    if (!peer || !isTrustedProxy(peer, proxyConfig.trustedProxies) || clientIpOf(req, proxyConfig) !== peer) return;
    proxyAddressSeen += 1;
    if (proxyAddressSeen >= 20 && !proxyAddressWarned) {
      proxyAddressWarned = true;
      app.log.warn('Recent requests resolve to the reverse-proxy address itself. Check NPM forwarding and TRUSTED_PROXY_HEADER; remote users may appear to come from the proxy, which can misclassify network access.');
    }
  });
  const dataDir = opts.dataDir ?? config.dataDir;
  const cacheDir = opts.cacheDir ?? (opts.dataDir ? opts.dataDir : config.cacheDir);
  const db = opts.db ?? openDb(dataDir);
  await ensureAdmin(db, config.adminUser, config.adminPass);
  app.decorate('db', db);
  app.addHook('onClose', async () => { if (!opts.db) db.close(); });
  // Same-origin is the default. Cross-origin browser clients must be listed
  // explicitly; native clients are not subject to browser CORS enforcement.
  await app.register(cors, { origin: config.corsOrigins.length ? config.corsOrigins : false, credentials: false });
  // The brain (brain.ts) reads the whole library song by song: with the right
  // key it is not one more visitor to throttle. Behind a router that NATs the
  // house to one address it would otherwise use up everyone's allowance.
  await app.register(rateLimit, { max: config.rateMax, timeWindow: '1 minute', keyGenerator: (req) => clientIpOf(req, proxyConfig) || normalizeIp(req.socket.remoteAddress) || 'unknown', allowList: (req) => isBrain(String(req.headers['x-brain-key'] || '')) });
  await app.register(websocket, { options: { maxPayload: WS_MAX_PAYLOAD } });
  // Baseline security headers. The SPA and public player still contain inline
  // code, so the CSP allows it for now; scripts are otherwise same-origin.
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    // Never inside another site's frame (clickjacking the controls).
    reply.header('X-Frame-Options', 'DENY');
    if (!reply.getHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self' https:; img-src 'self' data: blob: https:; media-src 'self' data: blob:; connect-src 'self' https: wss:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'");
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    reply.header('X-Permitted-Cross-Domain-Policies', 'none');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    if (req.protocol === 'https') reply.header('Strict-Transport-Security', 'max-age=15552000');
    // An error is never kept: a stream route sets "keep an hour" before it
    // opens the file, and a browser replayed the failure from its cache
    // without asking again (11-13).
    if (reply.statusCode >= 400) {
      reply.header('Cache-Control', 'no-store');
      if (reply.statusCode !== 416) reply.removeHeader('Content-Range');
    }
  });

  const musicDir = opts.musicDir ?? config.musicDir;
  registerAuth(app, db);
  await registerOidc(app, db);
  registerDemo(app, db, { enabled: opts.demo ?? config.demo, template: config.adminUser });
  registerLibrary(app, db, cacheDir);
  registerArtistTourRoutes(app, db);
  registerShares(app, db);
  registerRadio(app, db);
  const songCache = new SongCache(db, cacheDir, config.songCacheGb * 1e9, (m) => app.log.warn(m));
  // A song the library lists on the NAS but the ingest has not copied yet is read from the SSD drop folder.
  const incoming = config.ingest.incomingDir ? path.resolve(config.ingest.incomingDir) : null;
  const altOf = incoming && incoming !== path.resolve(musicDir) ? (f: string) => (f.startsWith(path.resolve(musicDir) + path.sep) ? path.join(incoming, path.relative(path.resolve(musicDir), f)) : null) : undefined;
  registerBrainAuth(app);
  registerBrain(app, db);
  registerStream(app, db, cacheDir, songCache, altOf, config.headsEnabled);
  registerSocial(app, db, dataDir, cacheDir);
  registerLibraryLayout(app, db, cacheDir);
  const heads = config.headsEnabled ? { cacheDir, seconds: config.headSeconds } : undefined;
  registerAdmin(app, db, musicDir, cacheDir, { heads, pauseMs: config.scanPauseMs, saveToLibrary: config.saveToLibrary });
  app.decorate('ingest', registerIngest(app, db, { ...config.ingest, musicDir, cacheDir, headSeconds: config.headSeconds, headsEnabled: config.headsEnabled }));
  registerServerInfo(app, db, { name: config.serverName || defaultServerName(), version: VERSION, source: config.sourceUrl });
  registerAddresses(app, db, { lanUrl: () => config.speakerUrl });
  // The web build this server hands out (its entry script, assets/index-<hash>.js), told to every
  // app as it connects: a page running an older one reloads onto it once nobody is using it.
  let webBuild = '';
  try { webBuild = /assets\/index-[\w-]+\.js/.exec(fs.readFileSync(path.join(repoRoot, 'web', 'dist', 'index.html'), 'utf8'))?.[0] || ''; } catch { /* no web build (tests, API only) */ }
  registerSession(app, db, { speakers: opts.speakers ?? (process.env.NODE_ENV === 'test' ? false : config.speakers), speakerUrl: config.speakerUrl, bluosGroups: config.bluosGroups, webBuild });
  registerScrobbling(app, db);
  const lidarr = lidarrClient({ ...config.lidarr, log: (m) => app.log.info(m) });
  registerDiscover(app, db, { lidarr, log: (m) => app.log.info(m) });
  registerPlaylistReco(app, db, { log: (m) => app.log.info(m), warm: process.env.NODE_ENV !== 'test' });
  registerJobs(app);
  registerReports(app, db, { version: VERSION });
  app.decorate('ai', registerAi(app, db));
  registerMadeForYou(app, db, cacheDir);
  registerCharts(app, db);
  const spotify = config.spotifyClientId && config.spotifyClientSecret ? spotifyClient(config.spotifyClientId, config.spotifyClientSecret) : null;
  registerSpotifyImport(app, db, dataDir, { lidarr });
  const soularr = soularrClient(config.soularr);
  registerDownloads(app, db, { lidarr, soularr });
  registerLidarrHook(app, { apiKey: config.lidarr.apiKey, musicDir, lidarrRoot: config.lidarr.root, lidarr });
  const musicBrainzArtist = new MusicBrainzArtistProvider();
  const ticketmaster = new TicketmasterProvider({ enabled: config.artistTours.ticketmasterEnabled, apiKey: config.artistTours.ticketmasterApiKey });
  const bandsintown = new BandsintownProvider({ enabled: config.artistTours.bandsintownEnabled, appId: config.artistTours.bandsintownAppId, permissionAcknowledged: config.artistTours.bandsintownPermissionAcknowledged, artistAllowlist: config.artistTours.bandsintownArtistAllowlist });
  const eventProviders = [ticketmaster, bandsintown];
  (app as any).artistEventProviders = eventProviders;
  registerTasks(app, db, [...builtinTasks(app, {
    db, lidarr, cacheDir, musicDir,
    headsEnabled: config.headsEnabled, headSeconds: config.headSeconds, pauseMs: config.scanPauseMs,
    slskdUrl: config.slskdUrl || undefined, slskdKey: config.slskdKey || undefined, slskdDownloadsDir: config.slskdDownloadsDir || undefined,
    soularr,
    ...config.tasks,
  }), lyricSyncTask(app, {
    db, cacheDir, saveToLibrary: config.saveToLibrary,
    python: config.align.python, script: config.align.script || path.join(repoRoot, 'aligner', 'align.py'), model: config.align.model,
  }), madeForYouTask(app, db, cacheDir), ...chartTasks(db, cacheDir, { spotify }),
  songFetchTask(db, { app, musicDir, slskdUrl: config.slskdUrl || undefined, slskdKey: config.slskdKey || undefined, downloadsDir: config.slskdDownloadsDir || undefined }),
  artistTourTask({ db, musicBrainz: musicBrainzArtist, eventProviders, bandsintown }),
  ...[brainTask(app, db, { cacheDir })].filter((x) => x !== null)]);
  registerLyricSync(app, db, { saveToLibrary: config.saveToLibrary });

  // Every /api route must carry a sign-in check unless it is one of the few
  // public ones by design: a route registered without its `auth` options
  // used to come up open and nobody would know.
  const PUBLIC_API = new Set(['/api/healthz', '/api/server/proof', '/api/i18n', '/api/auth/login', '/api/auth/register', '/api/auth/demo', '/api/auth/oidc/config', '/api/auth/oidc/start', '/api/auth/oidc/exchange', '/api/hooks/lidarr', '/api/image/:id', '/api/art/:hash/:file', '/api/art/sizes', '/api/users/:id/avatar']);
  const open: string[] = [];
  app.addHook('onRoute', (r) => {
    if (!r.url.startsWith('/api/') || PUBLIC_API.has(r.url) || (r as any).websocket) return;
    const pre = r.preHandler; const hooks = Array.isArray(pre) ? pre : pre ? [pre] : [];
    if (!hooks.includes((app as any).requireUser) && !hooks.includes((app as any).requireAdmin) && !hooks.includes((app as any).requireBrain)) open.push(`${r.method} ${r.url}`);
  });
  app.addHook('onReady', async () => { if (open.length) throw new Error(`routes without a sign-in check: ${open.join(', ')}`); });
  // No version on the unauthenticated health checks (don't hand scanners a
  // fingerprint); nothing in web/src consumes it.
  const health = async () => ({ ok: true });
  app.get('/healthz', health);
  // Before sign-in too: the login page is already in the server's language.
  app.get('/api/i18n', async () => ({ language: config.language }));
  app.get('/api/healthz', health);

  const webDist = path.join(repoRoot, 'web', 'dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/', index: ['index.html'], wildcard: false });
    // SPA: any non-API, non-file path gets index.html
    app.setNotFoundHandler((req, reply) => {
      if (/^\/api\//.test(req.url)) return reply.code(404).send({ error: 'not found' });
      if (/^\/(?:login|auth\/oidc\/(?:start|callback|complete))\/?(?:\?|$)/.test(req.url)) reply.header('Cache-Control', 'no-store');
      // a missing file (favicon.ico, an old hashed asset) is a 404, not the app: browsers and scrapers took the HTML as the icon
      if (/\.(ico|png|svg|jpe?g|webp|gif|js|mjs|css|map|json|webmanifest|txt|xml|woff2?)$/i.test(req.url.split('?')[0])) return reply.code(404).send('not found');
      return reply.type('text/html').send(fs.readFileSync(path.join(webDist, 'index.html')));
    });
  }
  return app;
}
