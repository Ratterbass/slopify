// Streaming: the original file with byte ranges (lossless, seekable, what
// speakers and the desktop want) and HLS transcodes (AAC, 4 s segments) made
// by one ffmpeg per (track, profile) into /data/transcodes and reused by
// everyone after. The playlist is written as an EVENT playlist while ffmpeg
// runs and closed with ENDLIST when done.
//
// iOS will not take an open (ENDLIST-less) playlist at its word: it treats
// it as live and starts at the edge minus three target durations, ignoring
// EXT-X-START, so a phone began songs anywhere from 4 s to 40 s in. It is
// never handed one. Until ffmpeg finishes, the playlist it gets is
// synthesised as complete VOD: ffmpeg's segment boundaries are deterministic
// (AAC frames of 1024 samples, cut at the first frame past each k x 4 s
// mark), and the track's duration and sample rate are in the database, so
// every EXTINF is known before it is encoded. The segment route waits for
// segments not yet written. Upcoming tracks are warmed in the background
// (the session tells us the queue), a nightly job pre-transcodes the hot
// set (likes, playlists, recent plays), and the cache is trimmed by age
// above a size cap.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from './db.js';
import { z } from 'zod';
import type { Readable } from 'node:stream';
import { headOf, openBytes } from './heads.js';
import type { SongCache } from './songcache.js';
import { config } from './config.js';
import { registerOffline } from './offline.js';
import { registerNativeOffline } from './nativeOffline.js';
import { formatOf } from './library.js';
import { gainFor, measure, refreshAlbumLoudness, saveTrackLoudness, type GainMode } from './loudness.js';

export const PROFILES: Record<string, { bitrate: string }> = { 'aac-320': { bitrate: '320k' }, 'aac-160': { bitrate: '160k' }, 'aac-96': { bitrate: '96k' } };
// Lossless as a stream: ALAC in fragmented MP4 (the one container Apple takes
// it in, authoring spec 2.25), one rung, no gain baked in (that would not be
// lossless). What a phone set to Lossless plays. The original FLAC with byte
// ranges is not an option there: iOS probes a FLAC it has no seek table for
// with 25-odd range requests before the first note, 2 MiB on the wire each
// (2026-10-16: 2.7 s to start on the home Wi-Fi, 20-30 s on hotel Wi-Fi).
export const LOSSLESS = 'alac';
const COPY = 'copy';
const replaceControls = (value: string) => Array.from(value, (character) => {
  const codePoint = character.codePointAt(0) ?? 0;
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? ' ' : character;
}).join('');
const safeFilename = (value: unknown) => replaceControls(String(value || '')
  .replace(/[\\/:*?"<>|]+/g, '-'))
  .replace(/\s+/g, ' ').trim().slice(0, 120);
const contentDisposition = (filename: string) =>
  `attachment; filename="${filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
const BANDWIDTH: Record<string, number> = { 'aac-96': 125000, 'aac-160': 200000, 'aac-320': 400000, alac: 1500000 };
const bitrateOf = (profile: string) => Number.parseInt(PROFILES[profile]?.bitrate ?? '320k', 10) * 1000;
export const isLossless = (p: string) => p === LOSSLESS;
export const knownProfile = (p: unknown): p is string => typeof p === 'string' && (Object.hasOwn(PROFILES, p) || isLossless(p));
export const segmentExt = (p: string) => (isLossless(p) ? 'm4s' : 'ts');
// Every start is on the lowest rung (see masterPlaylist): the one profile
// that is warmed for everything coming up, before the profile it climbs to.
export const START_PROFILE = 'aac-96';
// The adaptive ladder, lowest first, with the BANDWIDTH each rung declares.
export const LADDER: [string, number][] = [['aac-96', 125000], ['aac-160', 200000], ['aac-320', 400000]];
// The master playlist for one song: every rung up to `max`, lowest first.
// iOS starts on the first variant listed, so a song begins on 96k (a 4 s
// segment is ~50 KB, a fifth of 320k) and steps up as segments arrive faster
// than they play, back down on a weak signal. All rungs are AAC-LC cut at
// the same frame boundaries, so a switch mid-song is seamless.
export function masterPlaylist(profile: string, gain: number | null | undefined, tok: string, sourceBitrate?: number | null) {
  const clean = knownProfile(profile) || profile === COPY ? profile : 'aac-320';
  const bandwidth = clean === COPY ? Math.max(128000, Math.ceil((sourceBitrate || 320000) * 1.25)) : BANDWIDTH[clean];
  const codec = clean === COPY ? '' : clean === LOSSLESS ? ',CODECS="alac"' : ',CODECS="mp4a.40.2"';
  const variant = clean === COPY || isLossless(clean) ? clean : variantName(clean, gain);
  return ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}${codec}`, `${variant}/index.m3u8?${tok}abr=1`, ''].join('\n');
}
type SourceFormat = { path: string; codec: string | null; bitrate: number | null };
function copyable(source: SourceFormat | undefined): boolean {
  if (!source) return false;
  const ext = path.extname(source.path).toLowerCase();
  return ext === '.mp3' || ext === '.aac' || (ext === '.m4a' && /aac/i.test(source.codec || ''));
}
function knownCompressed(source: SourceFormat | undefined): boolean {
  if (!source) return false;
  const codec = source.codec || '';
  if (/lossless|alac|flac/i.test(codec)) return false;
  return copyable(source) || /vorbis|opus|wma|layer [123]|aac|mpeg-4\/aac|ac-3/i.test(codec);
}
const LOSSLESS_SOURCE = /flac|alac|pcm|wavpack|monkey.?s audio|\bape\b|\btta\b|\btak\b|dsd|dsf|dff/i;
const LOSSLESS_FILE = /\.(flac|alac|wav|ape|aiff|aif|wv|wvc|tta|tak|dsf|dff)$/i;
const LOSSY_SOURCE = /mpeg|mp3|aac|vorbis|opus|wma|ac-?3|dts|mp[12]|amr|speex|atrac|gsm/i;
const LOSSY_FILE = /\.(mp3|aac|mp2|mpa|mp1|ogg|oga|opus|wma|ac3|eac3|dts|amr|awb|ra|spx)$/i;
export function shareLossyPassthrough(source: SourceFormat | undefined) {
  if (!source) return false;
  if (LOSSLESS_SOURCE.test(source.codec || '') || LOSSLESS_FILE.test(source.path)) return false;
  return knownCompressed(source) || LOSSY_SOURCE.test(source.codec || '') || LOSSY_FILE.test(source.path);
}
function keepCompressed(source: SourceFormat | undefined, profile: string): boolean {
  if (!source || !knownCompressed(source)) return false;
  const rate = bitrateOf(profile);
  return rate >= 320000 || !source.bitrate || source.bitrate <= rate;
}

// A transcode variant: a profile, optionally with a volume-normalization gain
// baked in (loudness.ts), e.g. 'aac-320g-5.2'. Each is its own cache dir.
export function parseVariant(v: string): { profile: string; gain: number } | null {
  if (v === COPY || isLossless(String(v || ''))) return { profile: v, gain: 0 };
  const m = /^(aac-\d+)(?:g(-?\d{1,2}(?:\.\d)?))?$/.exec(String(v || ''));
  if (!m || !PROFILES[m[1]]) return null;
  const gain = m[2] == null ? 0 : Number(m[2]);
  if (!Number.isFinite(gain) || gain < -20 || gain > 12) return null;
  return { profile: m[1], gain };
}
export const variantName = (profile: string, gain: number | null | undefined) => (gain ? `${profile}g${gain.toFixed(1).replace(/\.0$/, '')}` : profile);
const MIME: Record<string, string> = { '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.wma': 'audio/x-ms-wma', '.ape': 'audio/x-ape', '.wv': 'audio/x-wavpack' };

const running = new Map<string, Promise<void>>(); // key -> startable (RUNWAY segments or done)
const finishing = new Map<string, Promise<void>>(); // key -> ffmpeg exited (what a warm slot waits for)
const SEG = 4;             // -hls_time
const RUNWAY = 1;          // segments written before the (synthetic) playlist is answered
const SEG_WAIT_MS = 30000; // how long a segment request waits for ffmpeg

function transcodeDir(dataDir: string, id: string, profile: string) { return path.join(dataDir, 'transcodes', id, profile); }
const segmentCount = (txt: string) => (txt.match(/^s\d+\.(?:ts|m4s)\s*$/gm) || []).length;

// The playlist ffmpeg will end up writing, from the track's duration and
// sample rate: segment k ends at the first AAC frame boundary at or past
// k*SEG seconds (measured: 4.01706/3.99383 s alternating at 44.1 kHz,
// 4.01067/3.98933 at 48 kHz, 4.0 at 96 kHz; totals within 25 ms of the
// database). A sliver under 150 ms at the end folds into the segment before
// it, so a duration a few ms off never lists a segment that never comes.
// ALAC frames are 4096 samples (measured 4.086712/3.993832 s alternating at
// 44.1 kHz), and its fMP4 segments need the init segment mapped in.
export function syntheticPlaylist(durationMs: number, sampleRate: number, profile = 'aac-320'): string | null {
  const dur = durationMs / 1000;
  const sr = sampleRate > 0 ? sampleRate : 44100;
  if (!(dur > 0)) return null;
  const lossless = isLossless(profile);
  const frame = lossless ? 4096 : 1024;
  const ends: number[] = [];
  for (let k = 1; ; k++) {
    const end = Math.ceil((k * SEG * sr) / frame) * (frame / sr);
    if (end >= dur) break;
    ends.push(end);
  }
  if (ends.length && dur - ends[ends.length - 1] < 0.15) ends.pop();
  ends.push(dur);
  const lines = ['#EXTM3U', `#EXT-X-VERSION:${lossless ? 7 : 3}`, `#EXT-X-TARGETDURATION:${Math.ceil(SEG + 0.05)}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  if (lossless) lines.push('#EXT-X-MAP:URI="init.mp4"');
  let prev = 0;
  ends.forEach((end, i) => { lines.push(`#EXTINF:${(end - prev).toFixed(6)},`, `s${String(i).padStart(4, '0')}.${segmentExt(profile)}`); prev = end; });
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

// A song as the stream routes see it: where the full file is, its size (the
// file's own, from an async stat with a time limit, see statNow and srcOf:
// a wedged mount must not hold the request) and its head on the SSD if it has one.
// name: the song's own path in the library (its type comes from that: a cached copy has no extension)
export type Src = { file: string; name: string; size: number; head: { path: string; bytes: number } | null; alt?: string | null };

// A stat that gives up: a wedged NAS mount must not hold a request (async,
// so it never blocks the process; past STAT_MS the record is trusted). While
// a stat is stuck past its time, no more are started: each would pin a
// thread of the pool behind the same dead mount.
// MISSING: the mount answered and the file is not there (not a slow mount).
const STAT_MS = 1500;
const MISSING = 'missing' as const;
let statsStuck = 0;
function statNow(file: string): Promise<fs.Stats | typeof MISSING | null> {
  if (statsStuck) return Promise.resolve(null);
  return new Promise((resolve) => {
    let late = false;
    const t = setTimeout(() => { late = true; statsStuck++; resolve(null); }, STAT_MS);
    fsp.stat(file).then(resolve, (e) => resolve(e?.code === 'ENOENT' ? MISSING : null)).finally(() => { clearTimeout(t); if (late) statsStuck--; });
  });
}

// ffmpeg's input: the local copy when the head is the whole file (m4a & co),
// the joined head + NAS stream on stdin otherwise, the file itself without a head.
function ffIn(src: Src): { args: string[]; feed: (() => Readable) | null } {
  if (src.head && src.head.bytes >= src.size) return { args: ['-i', src.head.path], feed: null };
  if (src.head) return { args: ['-i', 'pipe:0'], feed: () => openBytes(src.file, src.head, 0, src.size - 1, src.alt) };
  if (src.alt) {
    // alt is only a fallback for a file not on the NAS yet: feed ffmpeg a real
    // path when either copy is there (stdin breaks non-faststart m4a), and
    // only pipe when neither stat answers (openBytes sorts it out at read time).
    try { if (fs.existsSync(src.file)) return { args: ['-i', src.file], feed: null }; } catch { /* wedged mount */ }
    try { if (fs.existsSync(src.alt)) return { args: ['-i', src.alt], feed: null }; } catch { /* unlikely: alt is SSD */ }
    return { args: ['-i', 'pipe:0'], feed: () => openBytes(src.file, src.head, 0, src.size - 1, src.alt) };
  }
  return { args: ['-i', src.file], feed: null };
}
export function spawnFf(pre: string[], src: Src, post: string[], out: 'pipe' | 'ignore', nice = false) {
  const inp = ffIn(src);
  const args = ['-v', 'error', '-nostdin', ...pre, ...inp.args, ...post].filter((a) => !(inp.feed && a === '-nostdin'));
  const stdio: any = [inp.feed ? 'pipe' : 'ignore', out, 'pipe'];
  const ff = nice ? spawn('nice', ['-n', '10', 'ffmpeg', ...args], { stdio }) : spawn('ffmpeg', args, { stdio });
  if (inp.feed) {
    const r = inp.feed();
    r.on('error', () => { try { ff.kill('SIGKILL'); } catch { /* gone */ } });
    ff.stdin!.on('error', () => { r.destroy(); }); // ffmpeg done or killed: stop reading
    ff.on('close', () => r.destroy()); // killed without a write in flight: still close the files
    r.pipe(ff.stdin!);
  }
  return ff;
}

// Foreground transcodes (someone pressed play) starting at once, plus a hard
// cap on ffmpeg encodes alive at once (foreground encodes past their first
// segment, climbs, warms): a burst of plays must not fork one ffmpeg per
// request. A foreground slot is given back as soon as the playlist is
// startable, so the next press of play never waits for a whole song to finish
// encoding (it used to: 3-9 s playlist waits at every song boundary). Waiters
// give up after a while with Busy (a 503 the player retries) instead of
// hanging behind a wedged encode forever.
let fgActive = 0;
let liveFf = 0;
const waiters: (() => void)[] = [];
const wake = () => waiters.splice(0).forEach((w) => w());
const maxLive = () => Math.max(config.transcodeConcurrency * 2, 6);
export class Busy extends Error { constructor() { super('transcoder busy'); } }
type Slot = (() => void) & { startable: () => void };
async function acquire(kind: 'fg' | 'live', timeoutMs = 20000): Promise<Slot> {
  const full = () => liveFf >= maxLive() || (kind === 'fg' && fgActive >= config.transcodeConcurrency);
  const t0 = Date.now();
  while (full()) {
    const left = timeoutMs - (Date.now() - t0);
    if (left <= 0) throw new Busy();
    await new Promise<void>((resolve) => {
      const w = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); resolve(); }, left);
      waiters.push(w);
    });
  }
  liveFf++;
  let fgHeld = kind === 'fg';
  if (fgHeld) fgActive++;
  const startable = () => { if (!fgHeld) return; fgHeld = false; fgActive--; wake(); };
  let released = false;
  const release = () => { if (released) return; released = true; startable(); liveFf--; wake(); };
  return Object.assign(release, { startable });
}
export const transcodeLoad = () => ({ foreground: fgActive, live: liveFf, waiting: waiters.length });

// Starts (or joins) the transcode and resolves once the playlist is startable.
// `nice` runs ffmpeg at low priority and outside the foreground slots: warms,
// prewarms and the quality climb must never slow a foreground start.
// `deadlineMs`: an encode still running this long after it became startable
// (a wedged NAS read, usually) is killed so it cannot pin a slot forever.
type HlsOpts = { nice?: boolean; deadlineMs?: number };
async function ensureHls(dataDir: string, id: string, src: Src, profile: string, log: (m: string) => void, opts: HlsOpts = {}): Promise<string> {
  const nice = !!opts.nice;
  const deadlineMs = opts.deadlineMs ?? 10 * 60000;
  const dir = transcodeDir(dataDir, id, profile);
  const index = path.join(dir, 'index.m3u8');
  const done = path.join(dir, 'done');
  if (fs.existsSync(done)) return index;
  const key = `${id}:${profile}`;
  if (!running.has(key)) {
    /* eslint-disable prefer-const -- the closure reads p before the assignment line runs */
    let p: Promise<void> | undefined; // the closure compares against it: only the run that owns the entry may delete it
    p = (async () => {
      /* eslint-enable prefer-const */
      const slot = await acquire(nice ? 'live' : 'fg');
      let ff;
      try {
        await fsp.rm(dir, { recursive: true, force: true });
        await fsp.mkdir(dir, { recursive: true });
        const v = parseVariant(profile)!;
        const hlsArgs = ['-f', 'hls', '-hls_time', String(SEG), '-hls_playlist_type', 'event', '-hls_flags', 'temp_file+independent_segments'];
        ff = isLossless(v.profile)
          // The samples as they are: no channel or bit-depth change, no gain.
          ? spawnFf([], src, ['-map', '0:a:0', '-vn', '-c:a', 'alac', ...hlsArgs, '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', path.join(dir, 's%04d.m4s'), index], 'ignore', nice)
          : spawnFf([], src, ['-map', '0:a:0', '-vn', ...(v.profile === COPY ? ['-c:a', 'copy'] :
            [...(v.gain ? ['-af', `volume=${v.gain}dB`] : []), '-c:a', 'aac', '-b:a', PROFILES[v.profile].bitrate, '-ac', '2']),
            ...hlsArgs, '-hls_segment_filename', path.join(dir, 's%04d.ts'), index], 'ignore', nice);
      } catch (e) { slot(); throw e; }
      let err = '';
      ff.stderr!.on('data', (d) => { err += d; });
      const exit = new Promise<void>((resolve, reject) => { ff.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.slice(0, 300)}`)))); ff.on('error', reject); });
      let finished = false;
      let deadline: NodeJS.Timeout | null = null;
      const fin = exit.then(() => { finished = true; return fsp.writeFile(done, '1'); }).catch((e) => { finished = true; log(`hls ${key}: ${e.message}`); })
        .finally(() => { if (deadline) clearTimeout(deadline); slot(); if (running.get(key) === p) running.delete(key); if (finishing.get(key) === fin) finishing.delete(key); });
      finishing.set(key, fin);
      const t0 = Date.now();
      while (Date.now() - t0 < 30000) {
        if (finished) { if (ff.exitCode === 0) return; throw new Error('transcode failed'); }
        try {
          if (segmentCount(await fsp.readFile(index, 'utf8')) >= RUNWAY) {
            // Startable: the foreground slot goes back now; the encode runs on
            // (bounded by the live cap) and is killed if it overstays.
            slot.startable();
            deadline = setTimeout(() => { if (!finished) { log(`hls ${key}: still encoding after ${Math.round(deadlineMs / 1000)} s, killed`); try { ff.kill('SIGKILL'); } catch { /* gone */ } } }, deadlineMs);
            return;
          }
        } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 50));
      }
      // Stalled (a wedged NAS read, usually): kill it and let a later request
      // retry instead of pinning this rejection in `running` until it exits.
      try { ff.kill('SIGKILL'); } catch { /* gone */ }
      if (running.get(key) === p) running.delete(key);
      throw new Error('transcode did not start');
    })();
    // A run that failed (Busy, the folder or the spawn throwing before ffmpeg
    // ran, a failed encode) gives its entry up, so the next request retries
    // instead of every later one getting this same rejection.
    p.catch(() => { if (running.get(key) === p) running.delete(key); });
    running.set(key, p);
  }
  await running.get(key)!;
  return index;
}

// --- background warming -------------------------------------------------------
// A small queue of (track, profile) pairs transcoded at low priority, two at a
// time; foreground playlist requests never wait on it (they call ensureHls
// directly and simply join a warm already running for the same key).
const WARM_CONCURRENCY = 2;
const WARM_QUEUE_MAX = 60;
const warmQueue: { id: string; profile: string }[] = [];
let warmActive = 0;
function pumpWarm(dataDir: string, srcOf: (id: string) => Promise<Src | undefined>, log: (m: string) => void) {
  while (warmActive < WARM_CONCURRENCY && warmQueue.length) {
    const { id, profile } = warmQueue.shift()!;
    if (fs.existsSync(path.join(transcodeDir(dataDir, id, profile), 'done'))) continue;
    warmActive++;
    // The slot is held until ffmpeg exits, not just until the track is startable.
    srcOf(id).then((file) => file && ensureHls(dataDir, id, file, profile, log, { nice: true }).then(() => finishing.get(`${id}:${profile}`)))
      .catch((e) => log(`warm ${id}:${profile}: ${e.message}`))
      .finally(() => { warmActive--; pumpWarm(dataDir, srcOf, log); });
  }
}

// An open-ended range (bytes=N-) answered in pieces of this size when the
// player asks (?chunk=1: the web player in Chrome, WebView, Electron). Over
// HTTP/2 all answers share the connection's receive window (15 MiB in
// Chrome), and bytes a media element has not read yet hold it. On the TV
// the playing original and the next one preloading held it, and every other
// answer (lyrics, the song a phone just picked) waited until a skip
// cancelled them (nginx, 2026-10-26: the TV's /api/tracks?ids= and
// /api/lyrics done 4-12 s late, each the moment a ~15.7 MB /api/stream
// ended). A 206 shorter than asked is valid; the element asks for the next
// piece when it wants it, so no more than a piece per element sits unread.
export const RANGE_CHUNK = 2 << 20;
const chunkOf = (q: any) => { const n = Number(q?.chunk) || 0; return n <= 0 ? 0 : n === 1 ? RANGE_CHUNK : Math.min(8 << 20, Math.max(16 << 10, n)); };

// A file with byte ranges: speakers seek in originals, and a phone resumes a
// whole-song download where a dead zone cut it off.
function sendRanged(req: FastifyRequest, reply: FastifyReply, file: string, type: string, cache = 'private, max-age=3600', src?: Src, chunk = 0, etag?: string) {
  const st = src ? { size: src.size } : fs.statSync(file);
  const open = (start: number, end: number) => (src ? openBytes(src.file, src.head, start, end, src.alt) : fs.createReadStream(file, { start, end }));
  reply.header('Accept-Ranges', 'bytes').header('Cache-Control', cache).type(type);
  if (etag) reply.header('ETag', etag);
  if (etag && req.headers['if-none-match'] === etag && !req.headers.range) return reply.code(304).send();
  const range = (!req.headers['if-range'] || !etag || req.headers['if-range'] === etag)
    ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '') : null;
  if (range) {
    let start = range[1] ? Number(range[1]) : 0, end = range[2] ? Number(range[2]) : st.size - 1;
    // Suffix longer than the file (bytes=-N, N > size): RFC 9110 says the
    // whole representation, not a negative offset.
    if (!range[1] && range[2]) { start = Math.max(0, st.size - Number(range[2])); end = st.size - 1; }
    // BluOS asks for bytes=N-SIZE (one past the end) when it seeks; RFC 9110
    // says to clamp, and a 416 here killed every seek on the Node.
    end = Math.min(end, st.size - 1);
    if (chunk && !range[2] && range[1]) end = Math.min(end, start + chunk - 1);
    if (start >= st.size || start > end) return reply.code(416).header('Content-Range', `bytes */${st.size}`).send();
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${st.size}`).header('Content-Length', end - start + 1);
    return reply.send(open(start, end));
  }
  reply.header('Content-Length', st.size);
  return reply.send(open(0, st.size - 1));
}

// The finished HLS segments of one profile joined into one .m4a: no
// re-encode (a stream copy, ~0.1 s), the same AAC frames, so a position in
// one is the same position in the other. What a phone downloads whole, to
// play through dead zones on the road.
const joining = new Map<string, Promise<void>>();
async function joinSegments(dir: string) {
  const out = path.join(dir, 'whole.m4a');
  if (fs.existsSync(out)) return out;
  if (!joining.has(dir)) {
    joining.set(dir, (async () => {
      const segs = ((await fsp.readFile(path.join(dir, 'index.m3u8'), 'utf8')).match(/^s\d+\.ts$/gm) || []);
      if (!segs.length) throw new Error('no segments');
      const tmp = path.join(dir, 'whole.tmp.m4a');
      await new Promise<void>((resolve, reject) => {
        const ff = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', `concat:${segs.join('|')}`, '-map', '0:a:0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', '-f', 'mp4', tmp], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = ''; ff.stderr.on('data', (d) => { err += d; });
        ff.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`join ${code}: ${err.slice(0, 200)}`)))); ff.on('error', reject);
      });
      await fsp.rename(tmp, out);
    })().finally(() => joining.delete(dir)));
  }
  await joining.get(dir);
  return out;
}

export function registerStream(app: FastifyInstance, db: DB, cacheDir: string, songs?: SongCache, altOf?: (file: string) => string | null, headsEnabled = true) {
  const dataDir = cacheDir; // transcodes live in the cache
  const auth = { preHandler: (app as any).requireUser };
  const preferenceRow = db.prepare(`SELECT json_extract(json, '$.phoneQuality') AS phone,
    json_extract(json, '$.preserveLossy') AS preserveLossy FROM prefs WHERE user_id = ? AND json_valid(json)`);
  const preferences = (uid: string) => preferenceRow.get(uid) as { phone?: string; preserveLossy?: number } | undefined;
  const sourceFormat = db.prepare('SELECT path, codec, bitrate, sample_rate, bit_depth FROM tracks WHERE id = ?');
  const mediaFormat = (id: string) => sourceFormat.get(id) as SourceFormat | undefined;
  const keepOriginal = (uid: string | null, id: string, profile: string) =>
    !isLossless(profile) && (uid === null || preferences(uid)?.preserveLossy !== 0) && keepCompressed(mediaFormat(id), profile);
  const playbackProfile = (req: FastifyRequest, requested: unknown) => {
    const ua = req.headers['user-agent'] || '';
    const mobile = (req.query as any)?.mobile === '1' ||
      (/Android|Dalvik|iPhone|iPod/i.test(ua) && !/Android TV|Fire TV|AFT[A-Z]|iPad/i.test(ua));
    // Legacy mobile clients can send a lower max after a stall. Only the
    // stored UI choice can lower the bitrate for mobile playback.
    if (mobile && req.user?.tokenKind !== 'speaker') {
      switch (preferences(req.user!.id)?.phone) {
        case 'low': return 'aac-96';
        case 'normal': return 'aac-160';
        case 'original': return LOSSLESS;
        // `lossless-320` and unknown/missing choices use 320 kbps as the
        // ceiling; keepOriginal still passes through compatible lossy sources.
        default: return 'aac-320';
      }
    }
    return knownProfile(requested) ? requested : 'aac-320';
  };
  // The player asks this endpoint for the format selected by the same rules
  // as the stream routes. It is intentionally server-reported, not inferred
  // by measuring bytes at the client.
  app.get('/api/stream/:id/quality', auth, async (req, reply) => {
    const id = (req.params as any).id as string;
    const source = db.prepare('SELECT path, codec, bitrate, sample_rate, bit_depth FROM tracks WHERE id = ?').get(id) as any;
    if (!source || !(await srcOf(id))) return reply.code(404).send({ error: 'no such track' });
    const q = req.query as any;
    const sourceQuality = formatOf({ ...source, sample_rate: source.sample_rate, bit_depth: source.bit_depth });
    const mode = String(q.mode || 'file');
    if (mode === 'file') return { format: sourceQuality };
    if (mode === 'chunked') {
      if (q.codec === 'flac') return { format: { codec: 'FLAC', lossless: true, bitrate: null, sampleRate: source.sample_rate ?? null, bitDepth: source.bit_depth ?? null } };
      const target = q.mobile === '1' ? playbackProfile(req, undefined) : null;
      if (target && (target === LOSSLESS || keepOriginal(req.user!.id, id, target))) return { format: sourceQuality };
      const bitrate = target ? bitrateOf(target) : Math.min(320000, Math.max(64000, Math.round((Number(q.bitrate) || 320000) / 1000) * 1000));
      return { format: { codec: 'MP3', lossless: false, bitrate } };
    }
    if (mode === 'hls') {
      const target = playbackProfile(req, q.max);
      if (keepOriginal(req.user!.id, id, target)) return { format: sourceQuality };
      if (target === LOSSLESS) return { format: { codec: 'ALAC', lossless: true, bitrate: null, sampleRate: source.sample_rate ?? null, bitDepth: source.bit_depth ?? null } };
      return { format: { codec: 'AAC', lossless: false, bitrate: bitrateOf(target) } };
    }
    return reply.code(400).send({ error: 'invalid stream mode' });
  });
  // Every caller is about to play the song (or warm it as next in a queue):
  // the whole file comes from the song cache when it is there, and is fetched
  // into it in the background when it is not.
  // want: fetch it into the song cache too (anything about to play; not the
  // library-wide loudness pass, which would churn the cache through every song).
  // The file as it is on disk now: a file rewritten in place since the scan
  // (Lidarr retagging: the tags grow, every offset moves) is served at its
  // real size from the file itself, never with the head or song-cache copy
  // cut from the old one, and its folder is rescanned. The size and mtime on
  // record are trusted only when the stat cannot answer (a wedged mount).
  const srcOf = async (id: string, want = true): Promise<Src | undefined> => {
    const t = db.prepare('SELECT path, size, mtime FROM tracks WHERE id = ?').get(id) as { path: string; size: number; mtime: number } | undefined;
    if (!t) return undefined;
    const alt = altOf?.(t.path) ?? null;
    const first = await statNow(t.path);
    const st = first && first !== MISSING ? first : alt ? await statNow(alt) : first;
    if (st && st !== MISSING && (st.size !== t.size || Math.floor(st.mtimeMs / 1000) !== Math.floor(t.mtime / 1000))) {
      rescanSoon(t.path);
      return { file: t.path, name: t.path, size: st.size, head: null, alt };
    }
    const local = songs?.get(id, t.size);
    if (local) return { file: local, name: t.path, size: t.size, head: null };
    // Gone from the NAS (11-13: renamed under it): a 404 now, not a head and a
    // reply cut off mid-song that a browser then keeps.
    if (st === MISSING) return undefined;
    if (want) songs?.want(id, t.path, t.size);
    return { file: t.path, name: t.path, size: t.size, head: headsEnabled ? headOf(db, cacheDir, id, t.size) : null, alt };
  };
  const rescanned = new Map<string, number>(); // folder -> when its rescan was asked for
  const rescanSoon = (file: string) => {
    const dir = path.dirname(file);
    const now = Date.now();
    if (now - (rescanned.get(dir) ?? 0) < 10 * 60000) return;
    if (rescanned.size > 1000) rescanned.clear();
    rescanned.set(dir, now);
    log(`stream: ${file} changed on disk since the scan; rescanning its folder`);
    Promise.resolve((app as any).scanFolders?.([dir])).catch((e: any) => log(`rescan ${dir}: ${e?.message || e}`));
  };
  app.get('/api/admin/cache', { preHandler: (app as any).requireAdmin }, async () => ({
    songs: songs?.stats() ?? null,
    heads: db.prepare('SELECT COUNT(*) songs, COALESCE(SUM(bytes), 0) bytes FROM heads').get(),
  }));
  const log = (m: string) => app.log.warn(m);

  // --- loudness (volume normalization) ---------------------------------------------
  // Songs about to play are measured first, one at a time at low priority, so
  // by the time one comes up its gain is known. The library-wide pass is the
  // 'loudness' task, through the same measureTrack.
  const measureTrack = async (id: string, nice = true): Promise<boolean> => {
    const src = await srcOf(id, false);
    if (!src) return false;
    let l = null;
    try { l = await measure((pre, post) => spawnFf(pre, src, post, 'ignore', nice) as any); }
    catch (e: any) { log(`loudness ${id}: ${e.message}`); }
    saveTrackLoudness(db, id, l);
    const album = (db.prepare('SELECT album_id FROM tracks WHERE id = ?').get(id) as any)?.album_id;
    if (album) refreshAlbumLoudness(db, [album]);
    return !!l;
  };
  const unmeasured = (id: string) => !!db.prepare('SELECT 1 FROM tracks WHERE id = ? AND loudness_at IS NULL').get(id);
  const measureQueue: { id: string; then?: () => void }[] = [];
  let measuring = false;
  const pumpMeasure = async () => {
    if (measuring) return;
    measuring = true;
    try {
      while (measureQueue.length) {
        const job = measureQueue.shift()!;
        if (unmeasured(job.id)) await measureTrack(job.id);
        try { job.then?.(); } catch { /* follow-up */ }
      }
    } finally { measuring = false; }
  };
  const measureSoon = (id: string, then?: () => void) => {
    const have = measureQueue.find((j) => j.id === id);
    if (have) { if (then) { const prev = have.then; have.then = () => { prev?.(); then(); }; } return; }
    measureQueue.push({ id, then });
    void pumpMeasure();
  };
  app.decorate('measureTrack', measureTrack);

  // What each account last streamed at (profile, and the normalization mode
  // when it asked for one): what its upcoming tracks are warmed in.
  const lastProfile = new Map<string, { profile: string; norm: GainMode | null }>();
  const variantFor = (id: string, profile: string, norm: GainMode | null) => variantName(profile, norm ? gainFor(db, id, norm) : 0);
  const warm = (uid: string | null, ids: string[], profile?: string, normArg?: GainMode | null) => {
    const last = uid ? lastProfile.get(uid) : undefined;
    const prof = profile && knownProfile(profile) ? profile : last?.profile || 'aac-320';
    const norm = isLossless(prof) ? null : normArg !== undefined ? normArg : last?.norm ?? null;
    for (const id of ids.slice(0, 10)) {
      if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) continue;
      if (keepOriginal(uid, id, prof)) continue;
      if (norm && unmeasured(id)) { measureSoon(id, () => warm(uid, [id], prof, norm)); continue; }
      const v = variantFor(id, prof, norm);
      if (warmQueue.some((w) => w.id === id && w.profile === v)) continue;
      if (running.has(`${id}:${v}`) || fs.existsSync(path.join(transcodeDir(dataDir, id, v), 'done'))) continue;
      if (warmQueue.length >= WARM_QUEUE_MAX) warmQueue.shift();
      warmQueue.push({ id, profile: v });
    }
    pumpWarm(dataDir, srcOf, log);
  };
  app.decorate('warmTracks', warm);
  // Sharing sends the first request from an anonymous browser, so do not make
  // that visitor wait for the first encode. Warm every currently shared track
  // that uses the AAC path, with the same bounded low-priority worker as other
  // background transcodes. Lossy sources are passed through and need no cache.
  app.decorate('warmShareTracks', (ids: string[], bitrate: number) => {
    const rounded = Math.round(bitrate), profile = `aac-${rounded <= 128 ? 96 : rounded <= 240 ? 160 : 320}`;
    const eligible = [...new Set(ids)].filter((id) => /^[0-9a-f]{32}$/.test(id) && !shareLossyPassthrough(mediaFormat(id)));
    const enqueue = async () => {
      for (let i = 0; i < eligible.length; i += 10) {
        // Keep the shared job behind a bounded queue and let foreground work
        // start first. Backpressure here only delays warmup, never link creation.
        while (warmQueue.length >= WARM_QUEUE_MAX - 10) await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 500); timer.unref(); });
        warm(null, eligible.slice(i, i + 10), profile, null);
      }
    };
    void enqueue().catch((e) => log(`share transcode warmup: ${e.message}`));
  });
  // A variant in a URL must be one the server itself chose for that song: a
  // client cannot fill the cache with arbitrary gains. Chosen means the gain
  // it would pick now (track or album), or one a master playlist already
  // handed out, or one already in the cache: a phone playing a master from
  // before the loudness was re-measured (an album refresh) must not get a 404.
  const handedOut = new Map<string, Set<string>>(); // id -> variant names in masters given out
  const HANDED_OUT_MAX = 5000;
  const handOut = (id: string, names: string[]) => {
    const have = handedOut.get(id) ?? new Set<string>();
    handedOut.delete(id); // re-inserted: the oldest song is the one that goes
    for (const n of names) have.add(n);
    handedOut.set(id, have);
    if (handedOut.size > HANDED_OUT_MAX) handedOut.delete(handedOut.keys().next().value!);
  };
  const variantOk = (id: string, v: string) => {
    const p = parseVariant(v);
    if (!p) return false;
    if (!p.gain) return true;
    if (p.gain === gainFor(db, id, 'track') || p.gain === gainFor(db, id, 'album')) return true;
    return !!handedOut.get(id)?.has(v) || fs.existsSync(path.join(transcodeDir(dataDir, id, v), 'done'));
  };
  // An encode may run three times the song's length past its first segment
  // (a minute at least) before it is taken for wedged and killed.
  const deadlineFor = (id: string) => { const t = db.prepare('SELECT duration_ms FROM tracks WHERE id = ?').get(id) as any; return t?.duration_ms ? Math.max(60000, 3 * t.duration_ms) : 10 * 60000; };
  const normOf = (q: any): GainMode | null => (q?.norm === 'track' || q?.norm === 'album' ? q.norm : null);

  // Original file, byte ranges honoured by @fastify/static-free code (ranges by hand: it is 20 lines).
  app.get('/api/stream/:id', auth, async (req, reply) => {
    const id = (req.params as any).id as string;
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    return sendRanged(req, reply, src.file, MIME[path.extname(src.name).toLowerCase()] || 'application/octet-stream', 'private, max-age=3600', src, chunkOf(req.query));
  });

  // One progressive transcode, started at `startAt` seconds: what a browser
  // without HLS plays at a reduced quality (it seeks by asking for a new
  // stream), and what the visualizer decodes on a device that is mirroring.
  const mp3 = async (req: any, reply: any) => {
    const id = (req.params as any).id as string;
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    const q = req.query as any;
    const requested = Math.min(320, Math.max(64, Math.round((Number(q.bitrate) || 320000) / 1000)));
    const phone = q.mobile === '1' && req.user?.tokenKind !== 'speaker';
    const target = phone ? playbackProfile(req, undefined) : null;
    const kbps = target ? bitrateOf(target) / 1000 : requested;
    const startAt = Math.max(0, Number(q.startAt) || 0);
    if (target && (target === LOSSLESS || keepOriginal(req.user.id, id, target))) {
      const mime = MIME[path.extname(src.name).toLowerCase()];
      if (!startAt && mime) return sendRanged(req, reply, src.file, mime, 'private, no-store', src);
      return reply.code(415).send({ error: 'Use a seekable original or choose an explicitly lower streaming quality.' });
    }
    // One live encode per listener, bounded like every other ffmpeg here.
    let slot: Slot; try { slot = await acquire('live', 15000); } catch { return reply.code(503).send({ error: 'busy' }); }
    const ff = spawnFf(startAt ? ['-ss', String(startAt)] : [], src, ['-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-b:a', `${kbps}k`, '-ac', '2', '-f', 'mp3', '-id3v2_version', '0', '-write_xing', '0', 'pipe:1'], 'pipe');
    ff.stderr!.resume();
    ff.on('exit', () => slot());
    // Without a handler a failed spawn is an uncaught 'error' and kills the process.
    ff.on('error', (e) => { slot(); log(`mp3 ${id}: ffmpeg: ${e.message}`); if (!reply.raw.headersSent) reply.code(503); ff.stdout?.destroy(e); });
    reply.raw.on('close', () => { try { ff.kill('SIGKILL'); } catch { /* gone */ } slot(); });
    reply.header('Cache-Control', 'no-store').header('Accept-Ranges', 'none').type('audio/mpeg');
    return reply.send(ff.stdout);
  };
  app.get('/api/stream/:id/mp3', auth, mp3);
  // Browsers without an ALAC decoder (notably Firefox, and some Electron
  // builds) can still play an original-quality track as lossless FLAC. Seeking
  // restarts the progressive encode at the requested time, just like /mp3.
  app.get('/api/stream/:id/flac', auth, async (req, reply) => {
    const id = (req.params as any).id as string;
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    const startAt = Math.max(0, Number((req.query as any).startAt) || 0);
    let slot: Slot; try { slot = await acquire('live', 15000); } catch { return reply.code(503).send({ error: 'busy' }); }
    const ff = spawnFf(startAt ? ['-ss', String(startAt)] : [], src, ['-map', '0:a:0', '-vn', '-c:a', 'flac', '-f', 'flac', 'pipe:1'], 'pipe');
    ff.stderr!.resume();
    ff.on('exit', () => slot());
    ff.on('error', (e) => { slot(); log(`flac ${id}: ffmpeg: ${e.message}`); if (!reply.raw.headersSent) reply.code(503); ff.stdout?.destroy(e); });
    reply.raw.on('close', () => { try { ff.kill('SIGKILL'); } catch { /* gone */ } slot(); });
    reply.header('Cache-Control', 'no-store').header('Accept-Ranges', 'none').type('audio/flac');
    return reply.send(ff.stdout);
  });
  // The same two streams under a file name, for speakers that choose their
  // decoder from the URL's extension (DLNA renderers, Roku): track.mp3 with
  // a bitrate or startAt (or for a file that is not an mp3) is the
  // transcode, any other track.<ext> is the original file, byte ranges and all.
  app.get('/api/stream/:id/track.:ext', auth, async (req, reply) => {
    const { id, ext } = req.params as any;
    const q = req.query as any;
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    const orig = path.extname(src.name).toLowerCase();
    if (ext === 'mp3' && (q.bitrate != null || q.startAt != null || orig !== '.mp3')) return mp3(req, reply);
    return sendRanged(req, reply, src.file, MIME[orig] || 'application/octet-stream', 'private, max-age=3600', src, chunkOf(req.query));
  });

  // The brain (brain.ts) listens to each song once, by its key, not a user's sign-in.
  if ((app as any).requireBrain) app.get('/api/brain/audio/:id', { preHandler: (app as any).requireBrain }, async (req, reply) => {
    const src = await srcOf((req.params as any).id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    return sendRanged(req, reply, src.file, MIME[path.extname(src.name).toLowerCase()] || 'application/octet-stream', 'private, max-age=3600', src, chunkOf(req.query));
  });

  // Save to disk: the original file with its real name, or a transcode.
  const DL: Record<string, { args: string[]; mime: string; ext: string }> = {
    flac: { args: ['-c:a', 'flac'], mime: 'audio/flac', ext: 'flac' },
    mp3: { args: ['-c:a', 'libmp3lame', '-b:a', '320k'], mime: 'audio/mpeg', ext: 'mp3' },
    aac: { args: ['-c:a', 'aac', '-b:a', '256k', '-f', 'adts'], mime: 'audio/aac', ext: 'aac' },
    ogg: { args: ['-c:a', 'libvorbis', '-b:a', '320k', '-f', 'ogg'], mime: 'audio/ogg', ext: 'ogg' },
  };
  // Bulk native downloads are authenticated and transcodes are concurrency
  // bounded below; do not apply the shared reverse-proxy IP limiter per track.
  app.get('/api/download/:id', { ...auth, config: { rateLimit: false } }, async (req, reply) => {
    const id = (req.params as any).id as string;
    const t = db.prepare('SELECT path, title, artist FROM tracks WHERE id = ?').get(id) as any;
    const src = await srcOf(id);
    if (!t || !src) return reply.code(404).send({ error: 'no such track' });
    const q = req.query as any;
    const base = safeFilename(q.name) || safeFilename(`${t.artist} - ${t.title}`);
    const fmt = String(q.fmt || 'original');
    if (fmt === 'original' || !Object.hasOwn(DL, fmt)) {
      const ext = path.extname(t.path).toLowerCase();
      let stamp = 0; try { stamp = fs.statSync(src.file).mtimeMs; } catch { /* use source metadata */ }
      const etag = `"${crypto.createHash('sha256').update(`${id}|${t.path}|${stamp}|${src.size}`).digest('hex')}"`;
      reply.header('Content-Disposition', contentDisposition(`${base}${ext}`));
      return sendRanged(req, reply, src.file, MIME[ext] || 'application/octet-stream', 'private, no-cache', src, 0, etag);
    }
    const d = DL[fmt];
    let slot: Slot; try { slot = await acquire('live', 15000); } catch { return reply.code(503).send({ error: 'busy' }); }
    const ff = spawnFf([], src, ['-map', '0:a:0', '-vn', ...d.args, ...(d.args.includes('-f') ? [] : ['-f', d.ext]), 'pipe:1'], 'pipe');
    ff.stderr!.resume();
    ff.on('exit', () => slot());
    ff.on('error', (e) => { slot(); log(`download ${id}: ffmpeg: ${e.message}`); if (!reply.raw.headersSent) reply.code(503); ff.stdout?.destroy(e); });
    reply.raw.on('close', () => { try { ff.kill('SIGKILL'); } catch { /* gone */ } });
    reply.header('Content-Disposition', contentDisposition(`${base}.${d.ext}`)).type(d.mime);
    return reply.send(ff.stdout);
  });

  const serveWholeFile = async (req: FastifyRequest, reply: FastifyReply, id: string, requestedProfile: string, requestedNorm = '') => {
    let profile = requestedProfile;
    if (profile === 'original') {
      const src = await srcOf(id);
      if (!src) return reply.code(404).send({ error: 'no such track' });
      const meta = db.prepare('SELECT path, title, artist FROM tracks WHERE id=?').get(id) as any;
      const ext = path.extname(src.name).toLowerCase();
      let stamp = 0; try { stamp = fs.statSync(src.file).mtimeMs; } catch { /* fallback */ }
      const etag = `"${crypto.createHash('sha256').update(`${id}|${meta?.path}|${stamp}|${src.size}`).digest('hex')}"`;
      reply.header('Content-Disposition', contentDisposition(`${safeFilename(`${meta?.artist} - ${meta?.title}`)}${ext}`));
      return sendRanged(req, reply, src.file, MIME[ext] || 'application/octet-stream', 'private, no-cache', src, 0, etag);
    }
    const norm = requestedNorm === 'track' || requestedNorm === 'album' ? requestedNorm : null;
    if (norm && PROFILES[profile]) profile = variantFor(id, profile, norm);
    if (!variantOk(id, profile)) return reply.code(404).send({ error: 'no such profile' });
    // Lossless is fMP4 segments; the one-file join is for the AAC rungs.
    if (profile === COPY || isLossless(profile)) return reply.code(404).send({ error: 'no whole file for this profile' });
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    const dir = transcodeDir(dataDir, id, profile);
    let out = path.join(dir, 'whole.m4a');
    if (!fs.existsSync(out)) {
      try {
        // Asked for ahead of time (the next song): never a foreground slot.
        await ensureHls(dataDir, id, src, profile, log, { nice: true, deadlineMs: deadlineFor(id) });
        await finishing.get(`${id}:${profile}`);
        if (!fs.existsSync(path.join(dir, 'done'))) return reply.code(503).send({ error: 'transcode failed' });
        out = await joinSegments(dir);
      } catch (e: any) { log(`whole ${id}:${profile}: ${e.message}`); return reply.code(503).send({ error: e instanceof Busy ? 'busy' : 'transcode failed' }); }
    }
    const meta = db.prepare('SELECT title, artist FROM tracks WHERE id=?').get(id) as any;
    const st = fs.statSync(out), etag = `"${crypto.createHash('sha256').update(`${id}|${profile}|${requestedNorm}|${st.mtimeMs}|${st.size}`).digest('hex')}"`;
    reply.header('Content-Disposition', contentDisposition(`${safeFilename(`${meta?.artist} - ${meta?.title}`)}.m4a`));
    return sendRanged(req, reply, out, 'audio/mp4', 'private, no-cache', undefined, 0, etag);
  };

  registerOffline(app, db, cacheDir, srcOf);
  registerNativeOffline(app, db, srcOf, (req, reply, id, quality, norm) => serveWholeFile(req, reply, id, quality, norm));

  // A phone pulls 40-60 segments per track in a burst: keep the HLS routes out
  // of the per-IP rate limit (which, behind nginx, is one bucket for everyone).
  const hls = { ...auth, config: { rateLimit: false } };
  // One fixed bitrate, or a copy of the original compressed audio carried
  // in HLS for native clients whose loaders expect a playlist.
  app.get('/api/stream/:id/hls/master.m3u8', hls, async (req, reply) => {
    const { id } = req.params as any; const q = req.query as any;
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    const target = playbackProfile(req, q.max);
    const original = req.user?.tokenKind !== 'speaker' && keepOriginal(req.user!.id, id, target);
    if (original && !copyable(mediaFormat(id))) return reply.code(415).send({ error: 'This format cannot be carried as original audio in HLS. Choose a lower streaming quality or disable Preserve compressed originals.' });
    const profile = original ? COPY : target;
    const norm = original || isLossless(profile) ? null : normOf(q);
    lastProfile.set(req.user!.id, { profile: target, norm: isLossless(target) ? null : normOf(q) });
    const gain = norm ? gainFor(db, id, norm) : 0;
    if (norm && gain == null) measureSoon(id);
    if (gain) handOut(id, [variantName(profile, gain)]);
    const tok = q.token ? `token=${encodeURIComponent(q.token)}&` : '';
    reply.header('Cache-Control', 'no-store').type('application/vnd.apple.mpegurl');
    return masterPlaylist(profile, gain, tok, original ? mediaFormat(id)?.bitrate : null);
  });
  // The whole song as one AAC file (see joinSegments). Waits for the
  // transcode to finish; a phone asks for it while the song before plays.
  app.get('/api/stream/:id/whole/:profile', hls, async (req, reply) => {
    const { id, profile } = req.params as any;
    return serveWholeFile(req, reply, id, profile, normOf(req.query) || '');
  });

  // Public share playback uses the same AAC transcode/cache as signed-in
  // playback. Authorization and share membership are checked by shares.ts;
  // this adapter only delivers the already-scoped track at a fixed profile.
  app.decorate('shareTranscodedStream', async (id: string, req: any, reply: any, bitrate: number) => {
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    // Shares always pass through known lossy sources byte-for-byte, regardless
    // of SHARE_STREAM_BITRATE. Re-encoding a lossy file only degrades it.
    const format = mediaFormat(id);
    if (shareLossyPassthrough(format)) return sendRanged(req, reply, src.file, MIME[path.extname(src.name).toLowerCase()] || 'application/octet-stream', 'no-store', src);
    const rounded = Math.round(bitrate), rung = rounded <= 128 ? 96 : rounded <= 240 ? 160 : 320;
    const profile = `aac-${rung}`;
    const dir = transcodeDir(dataDir, id, profile);
    let out = path.join(dir, 'whole.m4a');
    if (!fs.existsSync(out)) {
      try {
        await ensureHls(dataDir, id, src, profile, log);
        await finishing.get(`${id}:${profile}`);
        if (!fs.existsSync(path.join(dir, 'done'))) return reply.code(503).send({ error: 'transcode failed' });
        out = await joinSegments(dir);
      } catch (e: any) { log(`share stream ${id}:${profile}: ${e.message}`); return reply.code(503).send({ error: e instanceof Busy ? 'busy' : 'transcode failed' }); }
    }
    return sendRanged(req, reply, out, 'audio/mp4', 'no-store');
  });

  app.get('/api/stream/:id/hls/:profile/index.m3u8', hls, async (req, reply) => {
    const { id, profile } = req.params as any;
    if (!variantOk(id, profile) || (profile === COPY && !copyable(mediaFormat(id)))) return reply.code(404).send({ error: 'no such profile' });
    const src = await srcOf(id);
    if (!src) return reply.code(404).send({ error: 'no such track' });
    const q = req.query as any;
    if (!q.abr && !q.pre && knownProfile(profile)) lastProfile.set(req.user!.id, { profile, norm: null });
    const foreground = !q.pre;
    let index: string;
    let body: string;
    // The nightly trim can delete a finished transcode between ensureHls
    // finding it done and the read: then it is made again, once.
    try {
      index = await ensureHls(dataDir, id, src, profile, log, { nice: !foreground, deadlineMs: deadlineFor(id) });
      // A packet copy does not have a predictable sample frame count.
      // Wait for the real VOD playlist, rather than synthesizing AAC offsets.
      if (profile === COPY) {
        await finishing.get(`${id}:${profile}`);
        if (!fs.existsSync(path.join(path.dirname(index), 'done'))) throw new Error('remux failed');
      }
      try { body = await fsp.readFile(index, 'utf8'); }
      catch (e: any) {
        if (e?.code !== 'ENOENT') throw e;
        index = await ensureHls(dataDir, id, src, profile, log, { nice: !foreground, deadlineMs: deadlineFor(id) });
        if (profile === COPY) await finishing.get(`${id}:${profile}`);
        body = await fsp.readFile(index, 'utf8');
      }
    }
    catch (e: any) { log(`hls ${id}:${profile}: ${e.message}`); return reply.code(503).send({ error: e instanceof Busy ? 'busy' : 'transcode failed' }); }
    // Segment URIs carry the token, since <audio> cannot send headers.
    const tok = (req.query as any).token ? `?token=${encodeURIComponent((req.query as any).token)}` : '';
    if (profile === COPY && !/#EXT-X-ENDLIST/.test(body)) return reply.code(503).send({ error: 'remux failed' });
    if (/#EXT-X-ENDLIST/.test(body)) fsp.utimes(path.join(path.dirname(index), 'done'), new Date(), new Date()).catch(() => {}); // last-used, for eviction
    else {
      // Still encoding: the complete playlist it is going to be (see top).
      const t = db.prepare('SELECT duration_ms, sample_rate FROM tracks WHERE id = ?').get(id) as any;
      const synth = t && syntheticPlaylist(t.duration_ms, t.sample_rate, profile);
      // No duration on file: the open playlist, start pinned (best effort).
      body = synth || body.replace(/^(#EXT-X-VERSION:\d+\n)/m, '$1#EXT-X-START:TIME-OFFSET=0.01,PRECISE=YES\n');
    }
    body = body.replace(/^(s\d+\.(?:ts|m4s))$/gm, `$1${tok}`).replace(/^#EXT-X-MAP:URI="init\.mp4"$/m, `#EXT-X-MAP:URI="init.mp4${tok}"`);
    reply.header('Cache-Control', 'no-store').type('application/vnd.apple.mpegurl');
    return body;
  });
  const segTouched = new Map<string, number>(); // dir -> last done-mtime refresh
  app.get('/api/stream/:id/hls/:profile/:seg', hls, async (req, reply) => {
    const { id, profile, seg } = req.params as any;
    if (!/^[0-9a-f]{32}$/.test(id) || !parseVariant(profile) || !/^(?:s\d{4}\.(?:ts|m4s)|init\.mp4)$/.test(seg)) return reply.code(404).send();
    const p = path.join(transcodeDir(dataDir, id, profile), seg);
    // A segment ffmpeg has not written yet: wait for it rather than 404 (the
    // synthetic playlist lists every segment from the start). No transcode
    // running and no done marker (a crash leftover): nothing will write it.
    const dir = path.dirname(p);
    for (let i = 0; i < SEG_WAIT_MS / 50 && !fs.existsSync(p); i++) {
      if (fs.existsSync(path.join(dir, 'done')) || !running.has(`${id}:${profile}`)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!fs.existsSync(p)) return reply.code(404).send();
    // A long listen keeps its album out of the trim: refresh the done marker
    // (last-used) on segment reads too, at most once a minute per dir.
    const now = Date.now();
    if (now - (segTouched.get(dir) ?? 0) > 60000) { segTouched.set(dir, now); fsp.utimes(path.join(dir, 'done'), new Date(), new Date()).catch(() => {}); }
    const size = (await fsp.stat(p)).size;
    // Immutable once written; a fetch() of it lands in the browser's disk
    // cache, which the native HLS loader on iOS reads (it never writes it).
    reply.header('Cache-Control', 'private, max-age=604800, immutable').header('Content-Length', String(size)).type(seg.endsWith('.ts') ? 'video/mp2t' : seg === 'init.mp4' ? 'video/mp4' : 'video/iso.segment');
    return reply.send(fs.createReadStream(p));
  });
  // The client's own warm: the next few queue items at the profile it plays.
  const Warm = z.object({ ids: z.array(z.string()).max(10), profile: z.string().optional(), norm: z.enum(['track', 'album']).nullable().optional() });
  app.post('/api/stream/warm', hls, async (req, reply) => {
    const b = Warm.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'ids required' });
    warm(req.user!.id, b.data.ids, playbackProfile(req, b.data.profile), b.data.norm);
    return { ok: true, queued: warmQueue.length, active: warmActive, ...transcodeLoad() };
  });

  // --- nightly: the hot set pre-transcoded, the cache trimmed --------------------
  // Likes, playlist members and the last 30 days of plays for every account,
  // at aac-320 (what phones default to), through the warm queue so it never
  // competes with someone pressing play. Then the oldest-used transcodes go
  // until the directory is under CACHE_CAP_GB.
  const hotSet = () => {
    const ids = new Set<string>();
    for (const r of db.prepare('SELECT DISTINCT track_id FROM likes').all() as any[]) ids.add(r.track_id);
    for (const r of db.prepare('SELECT DISTINCT track_id FROM playlist_tracks').all() as any[]) ids.add(r.track_id);
    for (const r of db.prepare('SELECT DISTINCT track_id FROM plays WHERE at > ?').all(Date.now() - 30 * 86400000) as any[]) ids.add(r.track_id);
    return [...ids];
  };
  const trimCache = async () => {
    const root = path.join(dataDir, 'transcodes');
    const dirs: { dir: string; used: number; size: number }[] = [];
    let total = 0;
    for (const id of await fsp.readdir(root).catch(() => [] as string[])) {
      for (const prof of await fsp.readdir(path.join(root, id)).catch(() => [] as string[])) {
        const dir = path.join(root, id, prof);
        const used = await fsp.stat(path.join(dir, 'done')).then((s) => s.mtimeMs).catch(() => 0);
        if (!used) {
          // No done marker: in progress, or a crash leftover that would stall
          // segment requests forever. A day old and not running: delete it.
          const m = await fsp.stat(dir).then((s) => s.mtimeMs).catch(() => 0);
          if (m && Date.now() - m > 86400000 && !running.has(`${id}:${prof}`)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        let size = 0;
        for (const f of await fsp.readdir(dir).catch(() => [] as string[])) size += await fsp.stat(path.join(dir, f)).then((s) => s.size).catch(() => 0);
        dirs.push({ dir, used, size }); total += size;
      }
    }
    const cap = config.transcodeCacheGb * 1024 ** 3;
    let removed = 0;
    for (const d of dirs.sort((a, b) => a.used - b.used)) {
      if (total <= cap) break;
      await fsp.rm(d.dir, { recursive: true, force: true }).catch(() => {});
      total -= d.size; removed++;
    }
    return { total, removed };
  };
  const nightly = async () => {
    // Normalization is on unless an account turned it off (web prefs.normalize):
    // warm at the per-track gain then, as phones will ask for it.
    const prefs = (db.prepare('SELECT json FROM prefs').all() as any[]).map((r) => { try { return JSON.parse(r.json) || {}; } catch { return {}; } });
    const norm: GainMode | null = !prefs.length || prefs.some((p) => p.normalize !== false) ? 'track' : null;
    // Room first (the oldest-used go), then the hot set until the cap is
    // near: encoding thousands of songs only to trim them the same night was
    // a wasted night of CPU.
    const cap = config.transcodeCacheGb * 1024 ** 3;
    let t = await trimCache();
    let total = t.total;
    const ids = hotSet().filter((id) => !keepOriginal(null, id, 'aac-320') && !fs.existsSync(path.join(transcodeDir(dataDir, id, variantFor(id, 'aac-320', norm)), 'done')));
    app.log.info(`transcodes: warming ${ids.length} hot tracks (${(total / 1024 ** 3).toFixed(1)} GB of ${config.transcodeCacheGb} GB used)`);
    const PER_SONG = 12 * 1024 ** 2; // ~ one song at 320 plus its start rung
    for (let i = 0; i < ids.length; i += 10) {
      if (total + 10 * PER_SONG > cap) { app.log.info(`transcodes: cache near its cap, ${ids.length - i} hot tracks left for another night`); break; }
      warm(null, ids.slice(i, i + 10), 'aac-320', norm); total += 10 * PER_SONG;
      while (warmQueue.length > 4 || measureQueue.length > 20) await new Promise((r) => setTimeout(r, 2000));
    }
    t = await trimCache();
    app.log.info(`transcodes: ${(t.total / 1024 ** 3).toFixed(1)} GB after trim, ${t.removed} removed`);
  };
  app.decorate('transcodeNightly', nightly);
  if (process.env.NODE_ENV !== 'test') {
    const tick = () => {
      const h = new Date().getHours();
      const stamp = new Date().toISOString().slice(0, 10);
      const last = (db.prepare('SELECT v FROM kv WHERE k = ?').get('transcodes:nightly') as any)?.v;
      if (h >= 3 && h < 6 && last !== stamp) {
        db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('transcodes:nightly', stamp);
        nightly().catch((e) => log(`nightly transcodes: ${e.message}`));
      }
    };
    const timer = setInterval(tick, 60000); timer.unref();
    app.addHook('onClose', async () => clearInterval(timer));
  }
}
