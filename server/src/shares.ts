// Public-share domain service and HTTP adapter. The exported service functions
// contain no Fastify objects, so API adapters can reuse the same policy.
import crypto from 'node:crypto';
import argon2 from 'argon2';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { token as makeToken, userId } from './ids.js';
import { config } from './config.js';
import type { DB } from './db.js';

export type ShareType = 'track' | 'album' | 'playlist';
export type ShareOptions = { description?: string | null; expiresAt: number; allowDownload?: boolean; allowOriginal?: boolean; password?: string | null; maxPlays?: number | null };
export type ShareRow = { id: string; owner_user_id: string; token: string; resource_type: ShareType; resource_id: string; description: string | null; expires_at: number; allow_download: number; allow_original: number; password_hash: string | null; max_plays: number | null; play_count: number; view_count: number; last_accessed_at: number | null; created_at: number; updated_at: number; revoked_at: number | null };
export class ShareUnavailable extends Error {}

export function resolveShareItems(db: DB, share: Pick<ShareRow, 'resource_type'|'resource_id'>) {
  if (share.resource_type === 'track') return db.prepare('SELECT * FROM tracks WHERE id=?').all(share.resource_id) as any[];
  if (share.resource_type === 'album') return db.prepare('SELECT * FROM tracks WHERE album_id=? ORDER BY disc_no,track_no,path').all(share.resource_id) as any[];
  return db.prepare(`SELECT t.* FROM playlist_tracks p JOIN tracks t ON t.id=p.track_id WHERE p.playlist_id=? ORDER BY p.pos`).all(share.resource_id) as any[];
}
export function validateShare(db: DB, token: string, now = Date.now()): ShareRow {
  const row = db.prepare('SELECT * FROM shares WHERE token=?').get(token) as ShareRow | undefined;
  if (!row || row.revoked_at || row.expires_at <= now || !resolveShareItems(db, row).length || (row.max_plays !== null && row.play_count >= row.max_plays)) throw new ShareUnavailable('unavailable');
  return row;
}
export async function createShare(db: DB, ownerId: string, type: ShareType, resourceId: string, options: ShareOptions) {
  const max = config.shares.maxLifetimeDays * 86400000, now = Date.now();
  if (!['track','album','playlist'].includes(type) || !resourceId) throw new Error('invalid resource');
  if (options.expiresAt <= now || options.expiresAt > now + max) throw new Error('expiry outside allowed lifetime');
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
  if (!row || (!admin && row.owner_user_id !== ownerId)) throw new ShareUnavailable('unavailable');
  const expires = patch.expiresAt ?? row.expires_at;
  if (expires <= Date.now() || expires > Date.now() + config.shares.maxLifetimeDays * 86400000) throw new Error('expiry outside allowed lifetime');
  const hash = patch.password === undefined ? row.password_hash : patch.password ? null : null;
  const newHash = patch.password === undefined ? hash : patch.password ? undefined : null;
  return (async () => {
    const ph = newHash === undefined ? await argon2.hash(patch.password!, { type: argon2.argon2id }) : newHash;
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

const clean = (x: unknown) => String(x ?? '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/\s+/g,' ').trim().slice(0,120) || 'audio';
const crcTable = (() => { const a = new Uint32Array(256); for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?0xedb88320^(c>>>1):c>>>1;a[n]=c>>>0;}return a;})();
const crc32 = (bytes:Buffer, seed=0xffffffff) => { let c=seed; for(const b of bytes)c=crcTable[(c^b)&255]^(c>>>8); return c>>>0; };
const zip16=(n:number)=>{const b=Buffer.alloc(2);b.writeUInt16LE(n&0xffff);return b;};
const zip32=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(n>>>0);return b;};
async function* zipStored(files:{name:string;path:string;size:number}[], maxBytes:number, maxMs:number) {
  const started=Date.now(), central:Buffer[]=[];let offset=0,total=0;
  for(const file of files){
    if(Date.now()-started>maxMs||total+file.size>maxBytes)throw new Error('share zip limit');
    const name=Buffer.from(file.name,'utf8'), start=offset, flags=0x808;
    const local=Buffer.concat([zip32(0x04034b50),zip16(20),zip16(flags),zip16(0),zip16(0),zip16(0),zip32(0),zip32(0),zip32(0),zip16(name.length),zip16(0),name]);offset+=local.length;yield local;
    let crc=0xffffffff,written=0;for await(const chunk of fs.createReadStream(file.path)){const b=Buffer.from(chunk);crc=crc32(b,crc);written+=b.length;total+=b.length;if(Date.now()-started>maxMs||total>maxBytes)throw new Error('share zip limit');offset+=b.length;yield b;}
    crc=(crc^0xffffffff)>>>0;const dd=Buffer.concat([zip32(0x08074b50),zip32(crc),zip32(written),zip32(written)]);offset+=dd.length;yield dd;
    central.push(Buffer.concat([zip32(0x02014b50),zip16(20),zip16(20),zip16(flags),zip16(0),zip16(0),zip16(0),zip32(crc),zip32(written),zip32(written),zip16(name.length),zip16(0),zip16(0),zip16(0),zip16(0),zip32(0),zip32(start),name]));
  }
  const cd=Buffer.concat(central);yield cd;yield Buffer.concat([zip32(0x06054b50),zip16(0),zip16(0),zip16(central.length),zip16(central.length),zip32(cd.length),zip32(offset),zip16(0)]);
}
const generic = '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width"><title>Share unavailable</title><main><h1>This link is unavailable</h1><p>It may have expired or no longer exist.</p></main>';
const safeHeaders = (reply: any) => reply.header('X-Robots-Tag','noindex, nofollow').header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer').header('X-Frame-Options','DENY').header('Content-Security-Policy',"default-src 'self'; media-src 'self' blob:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
const publicTrack = (t: any) => ({ id:t.id,title:t.title,artist:t.artist,album:t.album,albumId:t.album_id,trackNo:t.track_no,discNo:t.disc_no,codec:t.codec,lossless:['flac','alac','wav','ape','aiff'].includes(String(t.codec||'').toLowerCase()) || /\.(flac|alac|wav|ape|aiff)$/i.test(t.path),durationMs:t.duration_ms });


export function registerShares(app: FastifyInstance, db: DB, musicDir: string) {
  const prefix = config.shares.prefix, publicPrefix = `${prefix}/api`;
  const publicRate = { config: { rateLimit: { max: config.shares.publicRateMax, timeWindow: '1 minute' } } };
  // Override the server-wide API bucket for this prefix. A page plus artwork,
  // lyrics, seeks and downloads is a single listening session, not a burst.
  app.addHook('onRoute', (route) => {
    if (route.url.startsWith(`${prefix}/`)) {
      const current = (route as any).config || {}, strict = current.rateLimit;
      (route as any).config = { ...current, rateLimit: strict || { max: route.url === `${prefix}/:token` ? 30 : config.shares.publicRateMax, timeWindow: '1 minute' } };
    }
  });
  const user = { preHandler: (app as any).requireUser };
  const own = (r: ShareRow, uid: string, admin=false) => admin || r.owner_user_id === uid;
  const out = (r: ShareRow) => ({ id:r.id, token:r.token, resourceType:r.resource_type, resourceId:r.resource_id, description:r.description, createdAt:r.created_at, expiresAt:r.expires_at, allowDownload:!!r.allow_download, allowOriginal:!!r.allow_original, hasPassword:!!r.password_hash, maxPlays:r.max_plays, playCount:r.play_count, viewCount:r.view_count, lastAccessedAt:r.last_accessed_at, revokedAt:r.revoked_at, url:`${config.publicUrl}${prefix}/${r.token}` });
  const byId = db.prepare('SELECT * FROM shares WHERE id=?');
  app.post('/api/shares', user, async (req:any, reply) => {
    try { const b=req.body||{}; return out(await createShare(db,req.user.id,b.resourceType,b.resourceId,{description:b.description,expiresAt:Number(b.expiresAt),allowDownload:b.allowDownload,allowOriginal:b.allowOriginal,password:b.password,maxPlays:b.maxPlays})); }
    catch(e:any) { return reply.code(400).send({error:e.message}); }
  });
  app.get('/api/shares', user, async (req:any) => ({items:(db.prepare('SELECT * FROM shares WHERE owner_user_id=? ORDER BY created_at DESC').all(req.user.id) as ShareRow[]).map(out)}));
  app.patch('/api/shares/:id', user, async (req:any, reply) => { try { const r=await updateShare(db,String(req.params.id),req.user.id,req.user.role==='admin',req.body||{}); return out(r); } catch { return reply.code(404).send({error:'not found'}); } });
  app.delete('/api/shares/:id', user, async (req:any, reply) => deleteShare(db,String(req.params.id),req.user.id,req.user.role==='admin') ? {ok:true} : reply.code(404).send({error:'not found'}));
  app.get('/api/admin/shares', {preHandler:(app as any).requireAdmin}, async (req:any) => { const q=req.query||{}; let rows=db.prepare('SELECT s.*,u.name owner_name FROM shares s JOIN users u ON u.id=s.owner_user_id ORDER BY created_at DESC').all() as any[]; if(q.user)rows=rows.filter(x=>x.owner_user_id===q.user||x.owner_name===q.user); if(q.type)rows=rows.filter(x=>x.resource_type===q.type); if(q.state==='expired')rows=rows.filter(x=>x.expires_at<=Date.now()||x.revoked_at); if(q.state==='active')rows=rows.filter(x=>x.expires_at>Date.now()&&!x.revoked_at); return {items:rows.map(x=>({...out(x),owner:x.owner_name}))}; });
  app.delete('/api/admin/shares/:id',{preHandler:(app as any).requireAdmin},async(req:any,reply)=>deleteShare(db,String(req.params.id),'',true)?{ok:true}:reply.code(404).send({error:'not found'}));

  const pwMiss = new Map<string, number[]>(), streams = new Map<string,number>(), downloadIps = new Map<string,number>();let downloadCount=0;
  const secretRow=db.prepare("SELECT v FROM kv WHERE k='share_cookie_secret'").get() as any;
  const secret=secretRow?.v || crypto.randomBytes(32).toString('hex');
  if(!secretRow) db.prepare("INSERT INTO kv(k,v) VALUES('share_cookie_secret',?)").run(secret);
  const cookieName=(tok:string)=>`slps_${crypto.createHash('sha256').update(tok).digest('hex').slice(0,12)}`;
  const signature=(tok:string,ph:string)=>crypto.createHmac('sha256',secret).update(`${tok}:${ph}`).digest('base64url');
  const cookieOk=(req:any,r:ShareRow)=>{if(!r.password_hash)return true; const raw=String(req.headers.cookie||'').split(';').map((x:string)=>x.trim()).find((x:string)=>x.startsWith(cookieName(r.token)+'='))?.split('=').slice(1).join('='); return !!raw&&crypto.timingSafeEqual(Buffer.from(raw),Buffer.from(signature(r.token,r.password_hash)));};
  const unavailable=(reply:any,json=false)=>{safeHeaders(reply);reply.header('Cache-Control','no-store');return reply.code(404).type(json?'application/json':'text/html; charset=utf-8').send(json?{error:'unavailable'}:generic);};
  const find=(req:any,reply:any,json=true)=>{try {const r=validateShare(db,String(req.params.token||''));if(!cookieOk(req,r))return null; return r;}catch{return unavailable(reply,json);}};
  const base=(req:any,reply:any)=>safeHeaders(reply).header('Cache-Control','no-store');
  const invalid = (req:any,reply:any)=>unavailable(reply,true);
  app.get('/robots.txt',async(_req,reply)=>reply.type('text/plain').send(`User-agent: *\nDisallow: ${prefix}/`));
  // Public player page keeps its local queue in the browser. It never uses the
  // authenticated shared-session websocket or writes to server queue state.
  app.get(`${prefix}/:token`,publicRate,async(req:any,reply)=>{ base(req,reply);let r:ShareRow;try{r=validateShare(db,String(req.params.token));}catch{return unavailable(reply,false);} if(r.password_hash&&!cookieOk(req,r))return reply.type('text/html').send(playerHtml(String(req.params.token),true)); db.prepare('UPDATE shares SET view_count=view_count+1,last_accessed_at=? WHERE id=?').run(Date.now(),r.id); const items=resolveShareItems(db,r); const first=items[0]; const cover=`${config.publicUrl}${publicPrefix}/${r.token}/cover`; const title=r.password_hash?'A shared playlist':r.resource_type==='track'?`${first.title} — ${first.artist}`:first.album||first.title||'Shared music'; const desc=r.password_hash?'Music shared with you':r.description||title; return reply.type('text/html; charset=utf-8').send(playerHtml(r.token,!!r.password_hash,{title,desc,cover}));});
  app.post(`${publicPrefix}/:token/unlock`,{config:{rateLimit:{max:config.shares.passwordAttempts,timeWindow:'1 minute'}}},async(req:any,reply)=>{ const tok=String(req.params.token); let r:ShareRow;try{r=validateShare(db,tok);}catch{return invalid(req,reply);} if(!r.password_hash)return {ok:true}; const key=String(req.ip); const now=Date.now(); const attempts=(pwMiss.get(key)||[]).filter(x=>now-x<60000); if(attempts.length>=config.shares.passwordAttempts)return reply.code(429).header('Retry-After','60').send({error:'too many attempts'}); const pass=String((req.body as any)?.password||''); if(!pass||!(await argon2.verify(r.password_hash,pass))){pwMiss.set(key,[...attempts,now]);return reply.code(401).send({error:'wrong password'});} const age=4*3600; return reply.header('Set-Cookie',`${cookieName(tok)}=${signature(tok,r.password_hash)}; Path=${publicPrefix}/${encodeURIComponent(tok)}; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict`).send({ok:true}); });
  app.get(`${publicPrefix}/:token`,publicRate,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});const rows=resolveShareItems(db,r);return {share:{resourceType:r.resource_type,description:r.description,allowDownload:!!r.allow_download,allowOriginal:!!r.allow_original,hasPassword:!!r.password_hash,expiresAt:r.expires_at},items:rows.map(publicTrack)};});
  app.get(`${publicPrefix}/:token/cover`,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});const track=resolveShareItems(db,r)[0];if(!track)return invalid(req,reply);const album=db.prepare('SELECT cover_hash FROM albums WHERE id=?').get(track.album_id) as any; if(!album?.cover_hash)return reply.code(404).send();const p=path.join(config.cacheDir,'art',album.cover_hash,'640.jpg');if(!fs.existsSync(p))return reply.code(404).send();return reply.type('image/jpeg').send(fs.createReadStream(p));});
  app.get(`${publicPrefix}/:token/lyrics/:trackId`,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});if(!resolveShareItems(db,r).some((t:any)=>t.id===req.params.trackId))return invalid(req,reply);const l=db.prepare('SELECT kind,lines FROM lyrics WHERE track_id=?').get(req.params.trackId) as any;if(!l)return reply.code(404).send();return {kind:l.kind,lines:JSON.parse(l.lines)};});
  app.post(`${publicPrefix}/:token/play/:trackId`,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});if(!resolveShareItems(db,r).some((t:any)=>t.id===req.params.trackId))return invalid(req,reply);if(r.max_plays!==null&&r.play_count>=r.max_plays)return invalid(req,reply);const sid=crypto.randomBytes(18).toString('base64url');db.prepare('INSERT INTO share_play_sessions(id,share_id,track_id,created_at,ip_key) VALUES(?,?,?,?,?)').run(sid,r.id,req.params.trackId,Date.now(),crypto.createHash('sha256').update(String(req.ip)).digest('hex'));db.prepare('UPDATE shares SET play_count=play_count+1,last_accessed_at=? WHERE id=?').run(Date.now(),r.id);return {stream:`${publicPrefix}/${encodeURIComponent(r.token)}/stream/${encodeURIComponent(req.params.trackId)}?session=${sid}`,originalAvailable:!!r.allow_original};});
  app.get(`${publicPrefix}/:token/stream/:trackId`,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});if(!resolveShareItems(db,r).some((t:any)=>t.id===req.params.trackId))return invalid(req,reply);const sid=String((req.query as any)?.session||'');const s=db.prepare('SELECT * FROM share_play_sessions WHERE id=? AND share_id=? AND track_id=? AND created_at>?').get(sid,r.id,req.params.trackId,Date.now()-4*3600000) as any;if(!s)return invalid(req,reply);const t=db.prepare('SELECT path,codec FROM tracks WHERE id=?').get(req.params.trackId) as any;if(!t||!fs.existsSync(t.path))return invalid(req,reply);const original=(req.query as any)?.original==='1';if(original&&!r.allow_original)return reply.code(403).send({error:'original disabled'});if(original&&!/\.(flac|alac|wav|ape|aiff|aif)$/i.test(t.path))return reply.code(403).send({error:'original is available only for lossless audio'});if(original){const ext=path.extname(t.path).toLowerCase();reply.type(({'.flac':'audio/flac','.m4a':'audio/mp4','.wav':'audio/wav','.alac':'audio/mp4','.aiff':'audio/aiff'} as any)[ext]||'application/octet-stream').header('Accept-Ranges','bytes');const stat=fs.statSync(t.path);const range=String(req.headers.range||'');const m=/bytes=(\\d*)-(\\d*)/.exec(range);let start=m?.[1]?Number(m[1]):0,end=m?.[2]?Math.min(Number(m[2]),stat.size-1):stat.size-1;if(m){reply.code(206).header('Content-Range',`bytes ${start}-${end}/${stat.size}`);}reply.header('Content-Length',end-start+1);return reply.send(fs.createReadStream(t.path,{start,end}));}
    let active=streams.get(String(req.ip))||0;if(active>=config.shares.streamPerIp||[...streams.values()].reduce((a,b)=>a+b,0)>=config.shares.streamConcurrency)return reply.code(429).header('Retry-After','30').send();streams.set(String(req.ip),active+1);const bitrate=config.shares.streamBitrate;const ff=spawn('ffmpeg',['-v','error','-nostdin','-i',t.path,'-map','0:a:0','-vn','-c:a','libmp3lame','-b:a',`${bitrate}k`,'-ac','2','-f','mp3','-id3v2_version','0','pipe:1']);ff.stderr.resume();let freed=false;const release=()=>{if(freed)return;freed=true;const x=(streams.get(String(req.ip))||1)-1;if(x)streams.set(String(req.ip),x);else streams.delete(String(req.ip));};ff.on('exit',release);ff.on('error',()=>{release();if(!reply.raw.headersSent)reply.code(503);});reply.raw.on('close',()=>{ff.kill('SIGKILL');release();});reply.header('Cache-Control','no-store').header('Accept-Ranges','none').type('audio/mpeg');return reply.send(ff.stdout);});
  app.get(`${publicPrefix}/:token/download/:trackId`,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});if(!r.allow_download)return reply.code(403).send({error:'downloads disabled'});if(!resolveShareItems(db,r).some((t:any)=>t.id===req.params.trackId))return invalid(req,reply);const t=db.prepare('SELECT path,title,track_no FROM tracks WHERE id=?').get(req.params.trackId) as any;if(!t||!fs.existsSync(t.path))return invalid(req,reply);const filename=clean(`${String(t.track_no||'').padStart(2,'0')} ${t.title}`)+path.extname(t.path);reply.header('Content-Disposition',`attachment; filename="${filename.replace(/"/g,'') }"`).header('Content-Length',fs.statSync(t.path).size);return reply.send(fs.createReadStream(t.path));});
  app.get(`${publicPrefix}/:token/download`,async(req:any,reply)=>{base(req,reply);const r=find(req,reply);if(!r)return reply.sent?undefined:reply.code(401).send({error:'password required'});if(!r.allow_download)return reply.code(403).send({error:'downloads disabled'});if(r.resource_type==='track')return reply.code(400).send({error:'use the per-track download route'});const ip=String(req.ip);if(downloadCount>=config.shares.downloadConcurrency||(downloadIps.get(ip)||0)>=1)return reply.code(429).header('Retry-After','60').send({error:'busy'});const rows=resolveShareItems(db,r).map((t:any)=>({...t,size:fs.existsSync(t.path)?fs.statSync(t.path).size:0})).filter((t:any)=>t.size>0);if(!rows.length)return invalid(req,reply);if(rows.reduce((n:number,t:any)=>n+t.size,0)>config.shares.maxZipBytes)return reply.code(413).send({error:'download too large'});const items=rows.map((t:any,i:number)=>({name:`${String(t.disc_no||1).padStart(2,'0')}-${String(t.track_no||i+1).padStart(2,'0')} ${clean(t.title)}${path.extname(t.path).toLowerCase()}`,path:t.path,size:t.size}));const filename=`${clean(rows[0].album||'shared-music')}.zip`;downloadCount++;downloadIps.set(ip,(downloadIps.get(ip)||0)+1);let released=false;const release=()=>{if(released)return;released=true;downloadCount--;const n=(downloadIps.get(ip)||1)-1;if(n)downloadIps.set(ip,n);else downloadIps.delete(ip);};reply.raw.on('close',release);reply.type('application/zip').header('Content-Disposition',`attachment; filename="${filename}"`).header('Cache-Control','no-store');const gen=Readable.from(zipStored(items,config.shares.maxZipBytes,config.shares.maxZipMs));gen.on('error',()=>{release();reply.raw.destroy();});gen.on('end',release);return reply.send(gen);});
  // Repeated cleanup is safe; derived play rows cascade with the share.
  const cleanup=()=>db.prepare('DELETE FROM shares WHERE expires_at<=? OR revoked_at IS NOT NULL').run(Date.now());
  cleanup();const timer=setInterval(cleanup,config.shares.cleanupEveryMs);timer.unref();app.addHook('onClose',async()=>clearInterval(timer));
}

function playerHtml(token:string,locked:boolean,meta:any={}) {
  const tok=JSON.stringify(token), isLocked=JSON.stringify(locked), prefix=JSON.stringify(config.shares.prefix);
  const title=locked?'Shared music':meta.title||'Shared music',desc=locked?'Music shared with you':meta.desc||title,cover=locked?'':meta.cover||'';
  const esc=(x:string)=>x.replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">${cover?`<meta property="og:image" content="${esc(cover)}">`:''}<meta name="twitter:card" content="${cover?'summary_large_image':'summary'}"><title>${esc(title)}</title><style>*{box-sizing:border-box}body{margin:0;background:#111;color:#fff;font:16px system-ui;min-height:100vh;display:grid;place-items:center}main{width:min(680px,94vw);padding:24px;background:#1e1e1e;border-radius:20px}img{width:min(100%,480px);display:block;margin:auto;aspect-ratio:1;object-fit:cover;border-radius:12px}button,input{font:inherit;padding:12px;border-radius:10px;border:0;margin:3px}button{background:#1ed760;color:#111;font-weight:700}li{padding:9px;cursor:pointer}audio{width:100%}#queue{max-height:28vh;overflow:auto}#lyric{white-space:pre-wrap;max-height:35vh;overflow:auto}</style></head><body><main id="app"><h1>Loading shared music…</h1></main><script>
const token=${tok},locked=${isLocked},prefix=${prefix},root=document.querySelector('#app');
async function run(){
 if(locked){root.innerHTML='<h1>Password required</h1><form><input type=password required aria-label="Share password" autocomplete="current-password"><button>Continue</button><p role=status></p></form>';root.querySelector('form').onsubmit=async e=>{e.preventDefault();const p=e.target.querySelector('input').value;const r=await fetch(prefix+'/api/'+encodeURIComponent(token)+'/unlock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:p})});if(r.ok)location.reload();else root.querySelector('[role=status]').textContent='Password was not accepted.'};return}
 const res=await fetch(prefix+'/api/'+encodeURIComponent(token));if(!res.ok){root.innerHTML='<h1>This link is unavailable</h1><p>It may have expired or no longer exist.</p>';return}
 const data=await res.json(),items=data.items;let idx=0,shuffle=false,repeat=false,original=false;
 root.innerHTML='<h1></h1><img alt="Album cover"><p id="artist"></p><audio controls preload="none"></audio><p><button id="prev" aria-label="Previous track">Previous</button><button id="next" aria-label="Next track">Next</button><button id="shuffle" aria-pressed="false">Shuffle</button><button id="repeat" aria-pressed="false">Repeat</button><button id="lyrics" hidden>Lyrics</button><button id="download" hidden>Download</button><button id="original" hidden>Play original file</button></p><div id="links" aria-label="Streaming service links"></div><pre id="lyric"></pre><ol id="queue" aria-label="Shared queue"></ol>';
 const img=root.querySelector('img');img.src=prefix+'/api/'+encodeURIComponent(token)+'/cover';const audio=root.querySelector('audio'),queue=root.querySelector('#queue');
 if(data.share.allowDownload){const d=root.querySelector('#download');d.hidden=false;d.textContent=data.share.resourceType==='track'?'Download track':'Download ZIP';d.onclick=()=>{location.href=prefix+'/api/'+encodeURIComponent(token)+(data.share.resourceType==='track'?'/download/'+encodeURIComponent(items[0].id):'/download')}}
 items.forEach((t,i)=>{const li=document.createElement('li');li.tabIndex=0;li.textContent=(i+1)+'. '+t.artist+' — '+t.title;li.onclick=()=>play(i);li.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();play(i)}};queue.append(li)});
 async function play(i){idx=shuffle?Math.floor(Math.random()*items.length):(i+items.length)%items.length;const t=items[idx];root.querySelector('h1').textContent=t.title;root.querySelector('#artist').textContent=t.artist+' · '+t.album;const r=await fetch(prefix+'/api/'+encodeURIComponent(token)+'/play/'+encodeURIComponent(t.id),{method:'POST'});if(!r.ok)return;const x=await r.json();audio.src=x.stream+(original&&x.originalAvailable?'&original=1':'');root.querySelector('#original').hidden=!(data.share.allowOriginal&&t.lossless);await audio.play().catch(()=>{});if('mediaSession'in navigator){navigator.mediaSession.metadata=new MediaMetadata({title:t.title,artist:t.artist,album:t.album,artwork:[{src:img.src}]});navigator.mediaSession.setActionHandler('play',()=>audio.play());navigator.mediaSession.setActionHandler('pause',()=>audio.pause());navigator.mediaSession.setActionHandler('previoustrack',()=>play(idx-1));navigator.mediaSession.setActionHandler('nexttrack',()=>play(idx+1))}const lr=await fetch(prefix+'/api/'+encodeURIComponent(token)+'/lyrics/'+encodeURIComponent(t.id));const lb=root.querySelector('#lyrics');lb.hidden=!lr.ok;if(lr.ok){const l=await lr.json();root.querySelector('#lyric').textContent=(l.lines||[]).map(v=>typeof v==='string'?v:(v.text||'')).join('\\n')}}
 audio.onended=()=>repeat?play(idx):play(idx+1);root.querySelector('#prev').onclick=()=>play(idx-1);root.querySelector('#next').onclick=()=>play(idx+1);root.querySelector('#lyrics').onclick=()=>root.querySelector('#lyric').hidden=!root.querySelector('#lyric').hidden;
 root.querySelector('#shuffle').onclick=e=>{shuffle=!shuffle;e.currentTarget.setAttribute('aria-pressed',String(shuffle))};root.querySelector('#repeat').onclick=e=>{repeat=!repeat;e.currentTarget.setAttribute('aria-pressed',String(repeat))};root.querySelector('#original').onclick=()=>{original=!original;play(idx)};
}
run();</script></main></body></html>`;
}
