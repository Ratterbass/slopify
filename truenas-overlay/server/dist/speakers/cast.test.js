import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { CastTransport, castDeps, CAST_TIMEOUT_MS } from './transports.js';
// A fake Chromecast: launches a media player; `answer` decides whether the
// player replies to requests at all (a receiver that went away does not).
let launches = 0;
let answer = true;
let lastPlayer = null;
class FakePlayer extends EventEmitter {
    getStatus(cb) { if (answer)
        cb(null, { playerState: 'PLAYING', currentTime: 10, media: { duration: 200, contentId: 'u', metadata: {} }, mediaSessionId: 1 }); }
    stop(cb) { if (answer)
        cb(null, {}); }
    pause(cb) { if (answer)
        cb(null, {}); }
    play(cb) { if (answer)
        cb(null, {}); }
    loadAnswer = { playerState: 'BUFFERING' };
    load(_m, _o, cb) { if (answer)
        cb(null, this.loadAnswer); }
}
class FakeClient extends EventEmitter {
    connect(_h, cb) { cb(); }
    launch(_r, cb) { launches += 1; lastPlayer = new FakePlayer(); cb(null, lastPlayer); }
    getStatus(cb) { if (answer)
        cb(null, { volume: { level: 0.5, muted: false } }); }
    setVolume(_v, cb) { if (answer)
        cb(null, {}); }
    stop(_p, cb) { if (answer)
        cb(null, {}); }
    close() { }
}
describe('Cast transport when the receiver goes away', () => {
    const saved = { ...castDeps };
    beforeEach(() => { vi.useFakeTimers(); castDeps.Client = FakeClient; castDeps.DefaultMediaReceiver = {}; launches = 0; answer = true; });
    afterEach(() => { vi.useRealTimers(); Object.assign(castDeps, saved); });
    const dev = { id: 'cast:tv', kind: 'cast', name: 'TV', model: 'Cast', host: '10.0.0.9', port: 8009 };
    it('a status read the receiver never answers comes back as gone, instead of hanging the player', async () => {
        const t = new CastTransport(dev);
        await t.pause(); // connects and launches
        answer = false;
        const st = t.status();
        await vi.advanceTimersByTimeAsync(CAST_TIMEOUT_MS + 100);
        await expect(st).resolves.toMatchObject({ gone: true });
    });
    it('the receiver app closing reads as gone, and stopping then never launches it again', async () => {
        const t = new CastTransport(dev);
        await t.pause();
        expect(launches).toBe(1);
        lastPlayer.emit('close');
        await expect(t.status()).resolves.toMatchObject({ gone: true });
        await t.stop();
        expect(launches).toBe(1);
    });
    it('a load the receiver answers as already playing starts without waiting on a later status', async () => {
        // 11-11: such a load sat out the full 6 s wait for a status that never came (7 s per skip).
        const t = new CastTransport(dev);
        await t.pause();
        lastPlayer.loadAnswer = { playerState: 'PLAYING' };
        let done = false;
        const p = t.play('http://x/s.mp3').then(() => { done = true; });
        await vi.advanceTimersByTimeAsync(50);
        expect(done).toBe(true);
        await p;
    });
});
//# sourceMappingURL=cast.test.js.map