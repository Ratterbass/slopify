import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from './config.js';
import { platformLinks } from './sharePlatforms.js';

describe('shared platform links', () => {
  afterEach(() => { vi.unstubAllGlobals(); config.shares.platformLinks = false; config.shares.musicBrainz = false; config.shares.odesli = false; });
  it('uses cached MusicBrainz relationships and search fallbacks without browser requests', async () => {
    const data = new Map<string, { json:string; expires_at:number }>();
    const db = { prepare(sql:string) { return {
      get(key:string, now:number) { if(sql.includes('SELECT json')) { const x=data.get(key); return x && x.expires_at>now ? x : undefined; } return undefined; },
      run(key:string,json:string,expires:number) { data.set(key,{json,expires_at:expires}); return {changes:1}; },
    }; } } as any;
    config.shares.platformLinks=true; config.shares.musicBrainz=true;
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async (url:string) => { calls.push(url); return {ok:true,json:async()=>({relations:[{url:{resource:'https://open.spotify.com/album/abc'}}]})}; }));
    const track={id:'track-1',mbid:'recording-1',release_mbid:null,release_group_mbid:null,isrc:null,artist:'Sample Artist',album_artist:'Sample Artist',title:'Track',album:'Album'};
    const result=await platformLinks(db,track);
    expect(result.track.spotify).toEqual({url:'https://open.spotify.com/album/abc',kind:'exact'});
    expect(result.track.apple.kind).toBe('search');
    expect(calls).toHaveLength(1);
    expect(String((vi.mocked(fetch).mock.calls[0] as any)[1].headers['User-Agent'])).toContain('Slopify');
    await platformLinks(db,track);
    expect(calls).toHaveLength(1);
  });
  it('resolves an ISRC when a recording MBID is absent', async () => {
    const stored:any={};const db={prepare(sql:string){return{get:()=>undefined,run:(k:string,j:string,e:number)=>{stored.json=j;stored.expires_at=e;}};}} as any;
    config.shares.platformLinks=true; config.shares.musicBrainz=true;
    const calls:string[]=[];
    vi.stubGlobal('fetch',vi.fn(async (url:string) => {calls.push(url);return {ok:true,json:async()=>url.includes('/isrc/')?{recordings:[{id:'found-recording'}]}:{relations:[{url:{resource:'https://music.apple.com/album/abc'}}]}};}));
    const result=await platformLinks(db,{id:'track-2',isrc:'USABC1234567',artist:'Artist',album_artist:'Artist',title:'Song',album:'Record'});
    expect(calls[0]).toContain('/isrc/USABC1234567');
    expect(calls[1]).toContain('/recording/found-recording');
    expect(result.track.apple.kind).toBe('exact');
  });
  it('caches a negative lookup and falls back when MusicBrainz is unavailable', async () => {
    const stored:any={};const db={prepare(sql:string){return{get:()=>undefined,run:(_k:string,j:string,e:number)=>{stored.json=j;stored.expires_at=e;}};}} as any;
    config.shares.platformLinks=true; config.shares.musicBrainz=true;
    const request=vi.fn(async()=>({ok:false,status:503}));vi.stubGlobal('fetch',request);
    const t={id:'miss-1',mbid:'recording-missing',artist:'Artist',album_artist:'Artist',title:'Song',album:'Record'};
    const a=await platformLinks(db,t);expect(a.track.spotify.kind).toBe('search');expect(request).toHaveBeenCalledTimes(1);
    const cached={json:stored.json,expires_at:stored.expires_at};
    const cachedDb={prepare(sql:string){return{get:()=>cached,run:vi.fn()};}} as any;
    await platformLinks(cachedDb,t);expect(request).toHaveBeenCalledTimes(1);
  });
});
