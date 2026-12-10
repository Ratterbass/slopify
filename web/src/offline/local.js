// Downloaded songs as the player's source: an object URL made from the copy
// in Cache Storage (store.js), online or not, so a downloaded song never
// uses the network. Kept for the few songs around the playhead (the one
// playing and the next ones); the rest are released.
import { blobUrl, recentStreamUrl, songKey } from './store.js';
import { isKept } from '../api/offline.js';

const urls = new Map(); // id -> object URL
const pending = new Map(); // id -> Promise
const recentUrls = new Map(); // id:variant -> object URL

/** The object URL for a downloaded song, if it is loaded. */
export const localUrl = (id) => urls.get(id) || null;

/** Load a downloaded song (a few ms from the cache); null when it is not downloaded. */
export function ensureLocal(id) {
  if (!id || !isKept(id)) return Promise.resolve(null);
  if (urls.has(id)) return Promise.resolve(urls.get(id));
  if (!pending.has(id)) {
    pending.set(id, blobUrl(songKey(id)).then((u) => { pending.delete(id); if (u) urls.set(id, u); return u; }));
  }
  return pending.get(id);
}

/** Load a complete, opportunistically cached stream in the same way on iOS and Android. */
export async function ensureRecentLocal(id, variant) {
  if (!id || !variant) return null;
  const key = `${id}:${variant}`;
  if (recentUrls.has(key)) return recentUrls.get(key);
  const url = await recentStreamUrl(id, variant);
  if (url) recentUrls.set(key, url);
  return url;
}

/** Revoke the object URL after the audio element has moved to another track. */
export function releaseRecentLocal(id) {
  if (!id) return;
  for (const [key, url] of recentUrls) if (key.startsWith(`${id}:`)) { URL.revokeObjectURL(url); recentUrls.delete(key); }
}

/** Keep these loaded (and load them); release the others. */
export function keepLocal(ids) {
  const want = new Set(ids.filter(Boolean));
  for (const [id, u] of urls) if (!want.has(id)) { URL.revokeObjectURL(u); urls.delete(id); }
  for (const id of want) ensureLocal(id);
}
