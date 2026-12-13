import type { DB } from './db.js';

export const normalizeHistoryName = (s: unknown) => String(s || '').normalize('NFKC').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const historyMatchKey = (title: unknown, artist: unknown) => JSON.stringify([normalizeHistoryName(title), normalizeHistoryName(artist)]);

// Match only keys affected by this scan. `dedupe_key` already stores the same
// normalized title/artist key for unmatched imports, so the index avoids a
// full history walk when a new track arrives.
export function reconcileUnmatchedForTracks(db: DB, trackIds: string[]) {
  if (!trackIds.length) return 0;
  const keys = new Set<string>();
  const loadTracks = db.prepare('SELECT id, title, artist FROM tracks WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid');
  for (const row of loadTracks.all(JSON.stringify([...new Set(trackIds)])) as any[]) keys.add(historyMatchKey(row.title, row.artist));
  if (!keys.size) return 0;
  // Match the same canonical row the normal history lookup would choose when
  // multiple library tracks normalize to the same title/artist key.
  const tracks = new Map<string, string>();
  for (const row of db.prepare('SELECT id, title, artist FROM tracks ORDER BY rowid').iterate() as Iterable<any>) {
    const key = historyMatchKey(row.title, row.artist);
    if (keys.has(key)) tracks.set(key, row.id);
  }

  const promote = db.prepare(`INSERT OR IGNORE INTO plays (user_id, track_id, at, client)
    SELECT user_id, ?, at, client FROM unmatched_plays WHERE dedupe_key = ?`);
  const remove = db.prepare('DELETE FROM unmatched_plays WHERE dedupe_key = ?');
  let promoted = 0;
  db.transaction(() => {
    for (const [key, trackId] of tracks) {
      promoted += promote.run(trackId, key).changes;
      remove.run(key);
    }
  })();
  return promoted;
}
