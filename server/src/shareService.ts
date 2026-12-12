// Share domain rules. This module has no HTTP dependencies and can be reused by adapters.
import argon2 from 'argon2';
import crypto from 'node:crypto';
import { token as makeToken, userId } from './ids.js';
import { config } from './config.js';
import type { DB } from './db.js';

export type ShareType = 'track' | 'album' | 'playlist';
export type ShareOptions = { description?: string | null; expiresAt: number; allowDownload?: boolean; allowOriginal?: boolean; password?: string | null; maxPlays?: number | null };
export type ShareDefaults = { expiryDays: number; allowDownload: boolean; allowOriginal: boolean; showSharedBy: boolean; maxPlays: number | null };
export const BUILTIN_SHARE_DEFAULTS: ShareDefaults = { expiryDays: 7, allowDownload: false, allowOriginal: false, showSharedBy: true, maxPlays: null };
const SHARE_EXPIRY_CLOCK_TOLERANCE_MS = 60_000;

export function isShareExpiryAllowed(expiresAt: number, now = Date.now(), maxDays = config.shares.maxLifetimeDays) {
  return Number.isSafeInteger(expiresAt) && expiresAt > now &&
    expiresAt <= now + maxDays * 86400000 + SHARE_EXPIRY_CLOCK_TOLERANCE_MS;
}

export function resolveShareDefaults(user: unknown, instance: Partial<ShareDefaults> = {}, maxDays = config.shares.maxLifetimeDays): ShareDefaults {
  const u = user && typeof user === 'object' ? user as Partial<ShareDefaults> : {};
  const picked = { ...BUILTIN_SHARE_DEFAULTS, ...instance, ...u };
  const expiryDays = Math.max(1, Math.min(maxDays, Math.trunc(Number(picked.expiryDays) || 7)));
  const maxPlays = picked.maxPlays == null || (picked.maxPlays as any) === '' ? null : Number(picked.maxPlays);
  if (maxPlays !== null && (!Number.isSafeInteger(maxPlays) || maxPlays < 1)) throw new Error('maxPlays must be a positive integer');
  return { expiryDays, allowDownload: !!picked.allowDownload, allowOriginal: !!picked.allowOriginal, showSharedBy: picked.showSharedBy !== false, maxPlays };
}
export type ShareRow = { id: string; owner_user_id: string; token: string; resource_type: ShareType; resource_id: string; description: string | null; expires_at: number; allow_download: number; allow_original: number; password_hash: string | null; max_plays: number | null; play_count: number; view_count: number; last_accessed_at: number | null; created_at: number; updated_at: number; revoked_at: number | null };
export class ShareUnavailable extends Error {}
function validateOptions(options: Partial<ShareOptions>) {
  if (options.expiresAt !== undefined && !isShareExpiryAllowed(options.expiresAt)) throw new Error('expiry outside allowed lifetime');
  if (options.maxPlays !== undefined && options.maxPlays !== null && (!Number.isSafeInteger(options.maxPlays) || options.maxPlays < 1)) throw new Error('maxPlays must be a positive integer');
  if (options.description != null && (typeof options.description !== 'string' || options.description.length > 500)) throw new Error('description must be 500 characters or fewer');
  if (options.password != null && (typeof options.password !== 'string' || options.password.length > 256)) throw new Error('password must be 256 characters or fewer');
}

export const canManageShare = (row: ShareRow, ownerId: string, admin = false) => admin || row.owner_user_id === ownerId;
export function listShares(db: DB, ownerId: string, admin = false, filters: { user?: string; type?: string; state?: string } = {}) {
  let rows = admin
    ? db.prepare('SELECT s.*,u.name owner_name FROM shares s JOIN users u ON u.id=s.owner_user_id ORDER BY created_at DESC').all() as any[]
    : db.prepare('SELECT * FROM shares WHERE owner_user_id=? ORDER BY created_at DESC').all(ownerId) as any[];
  if (filters.user) rows = rows.filter((x) => x.owner_user_id === filters.user || x.owner_name === filters.user);
  if (filters.type) rows = rows.filter((x) => x.resource_type === filters.type);
  if (filters.state === 'expired') rows = rows.filter((x) => x.expires_at <= Date.now() || x.revoked_at);
  if (filters.state === 'active') rows = rows.filter((x) => x.expires_at > Date.now() && !x.revoked_at);
  return rows as ShareRow[];
}
export async function verifySharePassword(row: ShareRow, password: string) {
  return !!row.password_hash && !!password && argon2.verify(row.password_hash, password);
}
export function startSharePlay(db: DB, row: ShareRow, trackId: string, ip: string) {
  if (!resolveShareItems(db,row).some((t:any)=>t.id===trackId)) throw new ShareUnavailable('unavailable');
  const sessionId=crypto.randomBytes(18).toString('base64url'),now=Date.now();
  const create=db.transaction(()=>{
    const updated=db.prepare('UPDATE shares SET play_count=play_count+1,last_accessed_at=? WHERE id=? AND revoked_at IS NULL AND expires_at>? AND (max_plays IS NULL OR play_count<max_plays)').run(now,row.id,now);
    if(!updated.changes)throw new ShareUnavailable('unavailable');
    db.prepare('INSERT INTO share_play_sessions(id,share_id,track_id,created_at,ip_key) VALUES(?,?,?,?,?)').run(sessionId,row.id,trackId,now,crypto.createHash('sha256').update(ip).digest('hex'));
  });
  create();return sessionId;
}

export function resolveShareItems(db: DB, share: Pick<ShareRow, 'resource_type'|'resource_id'>) {
  if (share.resource_type === 'track') return db.prepare('SELECT * FROM tracks WHERE id=?').all(share.resource_id) as any[];
  if (share.resource_type === 'album') return db.prepare('SELECT * FROM tracks WHERE album_id=? ORDER BY disc_no,track_no,path').all(share.resource_id) as any[];
  return db.prepare(`SELECT t.* FROM playlist_tracks p JOIN tracks t ON t.id=p.track_id WHERE p.playlist_id=? ORDER BY p.pos`).all(share.resource_id) as any[];
}
export function validateShare(db: DB, token: string, now = Date.now(), allowActiveAtLimit = false): ShareRow {
  const row = db.prepare('SELECT * FROM shares WHERE token=?').get(token) as ShareRow | undefined;
  if (!row || row.revoked_at || row.expires_at <= now || !resolveShareItems(db, row).length || (!allowActiveAtLimit && row.max_plays !== null && row.play_count >= row.max_plays)) throw new ShareUnavailable('unavailable');
  return row;
}
export async function createShare(db: DB, ownerId: string, type: ShareType, resourceId: string, options: ShareOptions) {
  const now = Date.now();
  validateOptions(options);
  if (!['track','album','playlist'].includes(type) || !resourceId) throw new Error('invalid resource');
  const exists = type === 'track' ? db.prepare('SELECT 1 FROM tracks WHERE id=?').get(resourceId)
    : type === 'album' ? db.prepare('SELECT 1 FROM albums WHERE id=?').get(resourceId)
    : db.prepare('SELECT 1 FROM playlists WHERE id=? AND user_id=?').get(resourceId, ownerId);
  if (!exists) throw new Error('resource unavailable');
  const id = userId(), token = makeToken(), hash = options.password ? await argon2.hash(options.password, { type: argon2.argon2id }) : null;
  db.prepare(`INSERT INTO shares(id,owner_user_id,created_at,updated_at,token,resource_type,resource_id,description,expires_at,allow_download,allow_original,password_hash,max_plays)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, ownerId, now, now, token, type, resourceId, options.description || null, options.expiresAt, +!!options.allowDownload, +!!options.allowOriginal, hash, options.maxPlays ?? null);
  return db.prepare('SELECT * FROM shares WHERE id=?').get(id) as ShareRow;
}
export function updateShare(db: DB, shareId: string, ownerId: string, admin: boolean, patch: Partial<ShareOptions> & { revoked?: boolean }) {
  const row = db.prepare('SELECT * FROM shares WHERE id=?').get(shareId) as ShareRow | undefined;
  if (!row || !canManageShare(row, ownerId, admin)) throw new ShareUnavailable('unavailable');
  const expires = patch.expiresAt ?? row.expires_at;
  validateOptions(patch);
  if (!isShareExpiryAllowed(expires)) throw new Error('expiry outside allowed lifetime');
  const desiredHash = patch.password === undefined ? row.password_hash : patch.password ? undefined : null;
  return (async () => {
    const ph = desiredHash === undefined ? await argon2.hash(patch.password!, { type: argon2.argon2id }) : desiredHash;
    db.prepare(`UPDATE shares SET updated_at=?,description=?,expires_at=?,allow_download=?,allow_original=?,password_hash=?,max_plays=?,revoked_at=? WHERE id=?`)
      .run(Date.now(), patch.description === undefined ? row.description : patch.description, expires,
        patch.allowDownload === undefined ? row.allow_download : +patch.allowDownload,
        patch.allowOriginal === undefined ? row.allow_original : +patch.allowOriginal,
        ph, patch.maxPlays === undefined ? row.max_plays : patch.maxPlays,
        patch.revoked ? Date.now() : row.revoked_at, shareId);
    return db.prepare('SELECT * FROM shares WHERE id=?').get(shareId) as ShareRow;
  })();
}
export const deleteShare = (db: DB, id: string, ownerId: string, admin: boolean) => db.prepare('DELETE FROM shares WHERE id=? AND (?=1 OR owner_user_id=?)').run(id, +admin, ownerId).changes > 0;
