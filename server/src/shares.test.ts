import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './app.js';

const data=fs.mkdtempSync(path.join(os.tmpdir(),'slopify-share-api-'));
const music=path.join(data,'music');fs.mkdirSync(music,{recursive:true});
let app:Awaited<ReturnType<typeof buildServer>>, adminToken='';
const track='a'.repeat(32), other='b'.repeat(32), album='c'.repeat(32);
const admin=()=>({authorization:`Bearer ${adminToken}`});
const db=()=> (app as any).db;

beforeAll(async()=>{
  app=await buildServer({dataDir:data,musicDir:music,speakers:false});
  db().prepare('UPDATE users SET must_change_pw=0').run();
  const file=path.join(music,'song.flac');fs.writeFileSync(file,Buffer.from('fixture audio'));
  const mp3=path.join(music,'other.mp3');fs.writeFileSync(mp3,Buffer.from('fixture audio'));
  db().prepare('INSERT INTO artists(id,name,sort_name) VALUES(?,?,?)').run('d'.repeat(32),'Artist','artist');
  db().prepare('INSERT INTO albums(id,name,artist_id,artist,dir,added_at,sort_name) VALUES(?,?,?,?,?,?,?)').run(album,'Album','d'.repeat(32),'Artist',music,Date.now(),'album');
  const insert=db().prepare(`INSERT INTO tracks(id,path,mtime,size,title,artist,artists,artist_ids,album_id,album,album_artist,genres,duration_ms,added_at,codec)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run(track,file,Date.now(),13,'Song','Artist','["Artist"]','["dddddddddddddddddddddddddddddddd"]',album,'Album','Artist','[]',1000,Date.now(),'FLAC');
  insert.run(other,mp3,Date.now(),13,'Other','Other Artist','["Other Artist"]','["eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]',album,'Album','Artist','[]',1000,Date.now(),'MPEG 1 Layer 3');
  adminToken=(await app.inject({method:'POST',url:'/api/auth/login',payload:{username:'admin',password:'admin'}})).json().token;
},30000);
afterAll(async()=>{await app.close();fs.rmSync(data,{recursive:true,force:true});});

describe('public share API policy',()=>{
  it('creates long random expiring tokens and scopes track membership',async()=>{
    const warm=vi.spyOn(app as any,'warmShareTracks');
    const made=await app.inject({method:'POST',url:'/api/shares',headers:admin(),payload:{resourceType:'track',resourceId:track,expiresAt:Date.now()+86400000}});
    expect(made.statusCode).toBe(200);const token=made.json().token;expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(warm).toHaveBeenCalledWith([track],expect.any(Number));warm.mockRestore();
    const list=await app.inject({url:`/share/api/${token}`});expect(list.statusCode).toBe(200);expect(list.json().items.map((x:any)=>x.id)).toEqual([track]);
    expect(JSON.stringify(list.json())).not.toMatch(/artistProfile|tour_events|bandsintown|latitude|longitude/i);
    const page=await app.inject({url:`/share/${token}`});expect(page.statusCode).toBe(200);expect(page.body).toContain('id="play" aria-label="Play"');expect(page.body).toContain('<audio preload="metadata"></audio>');
    expect((await app.inject({method:'POST',url:`/share/api/${token}/play/${other}`})).statusCode).toBe(404);
    expect((await app.inject({method:'GET',url:`/share/api/${token}/lyrics/${other}`})).statusCode).toBe(404);
  });
  it('honors play limits and does not count stream range requests as new plays',async()=>{
    const made=await app.inject({method:'POST',url:'/api/shares',headers:admin(),payload:{resourceType:'track',resourceId:track,expiresAt:Date.now()+86400000,maxPlays:1,allowOriginal:true}}),token=made.json().token;
    const play=await app.inject({method:'POST',url:`/share/api/${token}/play/${track}`});expect(play.statusCode).toBe(200);
    const session=new URLSearchParams(play.json().stream.split('?')[1]).get('session');
    const ranged=await app.inject({url:`/share/api/${token}/stream/${track}?session=${session}&original=1`,headers:{range:'bytes=0-4'}});
    expect(ranged.statusCode).toBe(206);expect(db().prepare('SELECT play_count FROM shares WHERE id=?').get(made.json().id).play_count).toBe(1);
    expect((await app.inject({method:'POST',url:`/share/api/${token}/play/${track}`})).statusCode).toBe(404);
  });
  it('passes lossy share audio through byte-for-byte without transcoding',async()=>{
    const made=await app.inject({method:'POST',url:'/api/shares',headers:admin(),payload:{resourceType:'track',resourceId:other,expiresAt:Date.now()+86400000}}),token=made.json().token;
    const play=await app.inject({method:'POST',url:`/share/api/${token}/play/${other}`});expect(play.statusCode).toBe(200);
    const session=new URLSearchParams(play.json().stream.split('?')[1]).get('session');
    const ranged=await app.inject({url:`/share/api/${token}/stream/${other}?session=${session}`,headers:{range:'bytes=0-4'}});
    expect(ranged.statusCode).toBe(206);expect(ranged.headers['content-type']).toContain('audio/mpeg');expect(ranged.body).toBe('fixtu');
  });
  it('uses a share-scoped password cookie and returns uniform unavailable responses',async()=>{
    const made=await app.inject({method:'POST',url:'/api/shares',headers:admin(),payload:{resourceType:'album',resourceId:album,expiresAt:Date.now()+86400000,password:'share-secret'}}),token=made.json().token;
    expect((await app.inject({url:`/share/api/${token}`})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:`/share/api/${token}/unlock`,payload:{password:'wrong'}})).statusCode).toBe(401);
    const unlocked=await app.inject({method:'POST',url:`/share/api/${token}/unlock`,payload:{password:'share-secret'}});
    expect(String(unlocked.headers['set-cookie'])).toContain(`Path=/share/api/${token}`);
    expect((await app.inject({url:`/share/api/${token}`,headers:{cookie:String(unlocked.headers['set-cookie']).split(';')[0]}})).statusCode).toBe(200);
    db().prepare('UPDATE shares SET expires_at=? WHERE id=?').run(Date.now(),made.json().id);
    const expired=await app.inject({url:`/share/api/${token}`}),unknown=await app.inject({url:'/share/api/no-such-token'});
    expect(expired.statusCode).toBe(404);expect(expired.json()).toEqual(unknown.json());
  });
  it('keeps owner and admin authorization server-side',async()=>{
    const uid='user-2',token='user-token-2';db().prepare('INSERT INTO users(id,name,pass_hash,role,created) VALUES(?,?,?,?,?)').run(uid,uid,'unused','user',Date.now());
    db().prepare('INSERT INTO tokens(token,user_id,device,kind,created,last_seen) VALUES(?,?,?,?,?,?)').run(token,uid,'test','web',Date.now(),Date.now());
    const made=await app.inject({method:'POST',url:'/api/shares',headers:admin(),payload:{resourceType:'track',resourceId:track,expiresAt:Date.now()+86400000}});
    const h={authorization:`Bearer ${token}`};expect((await app.inject({url:'/api/shares',headers:h})).json().items).toEqual([]);
    expect((await app.inject({method:'PATCH',url:`/api/shares/${made.json().id}`,headers:h,payload:{description:'no'}})).statusCode).toBe(404);
    expect((await app.inject({url:'/api/admin/shares',headers:h})).statusCode).toBe(403);
    expect((await app.inject({url:'/api/admin/shares',headers:admin()})).json().items.some((x:any)=>x.id===made.json().id)).toBe(true);
    db().prepare('DELETE FROM users WHERE id=?').run(uid);
  });
});
