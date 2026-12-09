import { config } from './config.js';
import type { DB } from './db.js';

const PLATFORM_DOMAINS: Record<string,string[]> = {
  spotify:['open.spotify.com'], apple:['music.apple.com'], youtubeMusic:['music.youtube.com','youtube.com','youtu.be'], tidal:['tidal.com'], deezer:['deezer.com'], amazon:['music.amazon.com','amazon.com'],
};
const FALLBACK_SEARCH: Record<string,(q:string)=>string> = {
  spotify:q=>`https://open.spotify.com/search/${encodeURIComponent(q)}`, apple:q=>`https://music.apple.com/search?term=${encodeURIComponent(q)}`,
  youtubeMusic:q=>`https://music.youtube.com/search?q=${encodeURIComponent(q)}`, tidal:q=>`https://listen.tidal.com/search?q=${encodeURIComponent(q)}`,
  deezer:q=>`https://www.deezer.com/search/${encodeURIComponent(q)}`, amazon:q=>`https://music.amazon.com/search/${encodeURIComponent(q)}`,
};
let mbLast=0, mbQueue=Promise.resolve();
const mbGet=(url:string)=>{const job=mbQueue.then(async()=>{const wait=Math.max(0,1000-(Date.now()-mbLast));if(wait)await new Promise(r=>setTimeout(r,wait));mbLast=Date.now();const res=await fetch(url,{headers:{'User-Agent':config.shares.musicBrainzUserAgent,Accept:'application/json'},signal:AbortSignal.timeout(10000)});if(!res.ok)throw new Error(`MusicBrainz ${res.status}`);return res.json() as Promise<any>;});mbQueue=job.then(()=>undefined,()=>undefined);return job;};
const platformOf=(raw:string)=>{try{const host=new URL(raw).hostname.toLowerCase();return Object.entries(PLATFORM_DOMAINS).find(([,domains])=>domains.some(d=>host===d||host.endsWith(`.${d}`)))?.[0]||null;}catch{return null;}};
export async function platformLinks(db:DB, track:any) {
  const key=`track:${track.id}`,cached=db.prepare('SELECT json FROM share_link_cache WHERE cache_key=? AND expires_at>?').get(key,Date.now()) as any;
  if(cached)return JSON.parse(cached.json);
  const exactTrack:Record<string,string>={},exactAlbum:Record<string,string>={};
  if(config.shares.platformLinks&&config.shares.musicBrainz){
    const ids:[string,string][]=[];
    if(track.mbid)ids.push(['recording',track.mbid]); if(track.release_mbid)ids.push(['release',track.release_mbid]); if(track.release_group_mbid)ids.push(['release-group',track.release_group_mbid]);
    try{
      if(!track.mbid&&track.isrc){const data=await mbGet(`https://musicbrainz.org/ws/2/isrc/${encodeURIComponent(track.isrc)}?inc=url-rels&fmt=json`);for(const rec of (data.recordings||[]).slice(0,1))if(rec.id)ids.unshift(['recording',rec.id]);}
      for(const [kind,id] of ids){try{const data=await mbGet(`https://musicbrainz.org/ws/2/${kind}/${encodeURIComponent(id)}?inc=url-rels&fmt=json`);for(const rel of data.relations||[]){const url=rel.url?.resource||rel.url;if(typeof url==='string'){const p=platformOf(url),target=kind==='recording'?exactTrack:exactAlbum;if(p&&!target[p])target[p]=url;}}}catch{/* optional metadata endpoint; continue with what resolved */}}
    }catch{/* MusicBrainz unavailable; search links remain */}
    if(config.shares.odesli&&Object.keys(exactTrack).length){const seed=Object.values(exactTrack)[0];try{const u=new URL('https://api.song.link/v1-alpha.1/links');u.searchParams.set('url',seed);const res=await fetch(u,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000)});if(res.ok){const data=await res.json() as any;for(const [p,x] of Object.entries(data.linksByPlatform||{})){const aliases:Record<string,string>={spotify:'spotify',appleMusic:'apple',youtubeMusic:'youtubeMusic',tidal:'tidal',deezer:'deezer',amazonMusic:'amazon'};const name=aliases[p];const link=(x as any)?.url;if(name&&typeof link==='string'&&!exactTrack[name])exactTrack[name]=link;}}}catch{/* retired/blocked API: keep exact links and search fallback */}}
  }
  const albumQ=`${track.album_artist||track.artist} ${track.album}`,songQ=`${track.artist} ${track.title}`;
  const result={track:Object.fromEntries(Object.entries(FALLBACK_SEARCH).map(([p,fn])=>[p,{url:exactTrack[p]||fn(songQ),kind:exactTrack[p]?'exact':'search'}])),album:Object.fromEntries(Object.entries(FALLBACK_SEARCH).map(([p,fn])=>[p,{url:exactAlbum[p]||fn(albumQ),kind:exactAlbum[p]?'exact':'search'}]))};
  const hit=Object.keys(exactTrack).length>0||Object.keys(exactAlbum).length>0;db.prepare('INSERT INTO share_link_cache(cache_key,json,expires_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET json=excluded.json,expires_at=excluded.expires_at,updated_at=excluded.updated_at').run(key,JSON.stringify(result),Date.now()+(hit?config.shares.linkCacheHitDays*86400000:config.shares.linkCacheMissHours*3600000),Date.now());return result;
}
