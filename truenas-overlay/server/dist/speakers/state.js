import { BluOSTransport } from './transports.js';
import { heldVolume, releaseSpeaker } from './player.js';
const POLL_EVERY = 5000;
const INPUTS_EVERY = 5 * 60 * 1000;
export class SpeakerStates {
    discovery;
    onChange;
    states = new Map();
    inputs = new Map();
    timer = null;
    busy = false;
    constructor(discovery, onChange) {
        this.discovery = discovery;
        this.onChange = onChange;
    }
    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => void this.poll(), POLL_EVERY);
        this.timer.unref();
        void this.poll();
    }
    stop() { if (this.timer)
        clearInterval(this.timer); this.timer = null; }
    get(id) { return this.states.get(id) ?? null; }
    async inputsOf(t, id) {
        const have = this.inputs.get(id);
        if (have && Date.now() - have.at < INPUTS_EVERY)
            return have.list;
        const list = await t.inputs().catch(() => have?.list ?? []);
        this.inputs.set(id, { at: Date.now(), list });
        return list;
    }
    async poll() {
        if (this.busy)
            return;
        this.busy = true;
        let changed = false;
        try {
            for (const d of this.discovery.list().filter((x) => x.kind === 'bluos')) {
                const t = new BluOSTransport(d);
                try {
                    const [st, inputs] = await Promise.all([t.status(), this.inputsOf(t, d.id)]);
                    // An input (Bluetooth, HDMI) by its name; a service (Spotify, TuneIn) by
                    // the name the speaker gives it, listed among the inputs or not.
                    const input = st.service === 'Capture' ? inputs.find((i) => i.id === st.inputId)?.name ?? null
                        : inputs.find((i) => i.name.toLowerCase() === String(st.service || '').toLowerCase())?.name ?? (st.serviceName || null);
                    const image = st.image ? (/^https?:\/\//.test(st.image) ? st.image : `http://${d.host}:${d.port}${st.image.startsWith('/') ? '' : '/'}${st.image}`) : null;
                    const next = {
                        volume: st.volume, muted: !!st.muted, state: st.state, playing: st.playing,
                        title: st.title ?? null, artist: st.artist ?? null, album: st.album ?? null, image, input, inputs: inputs.map(({ id, name }) => ({ id, name })),
                    };
                    if (JSON.stringify(next) !== JSON.stringify(this.states.get(d.id))) {
                        this.states.set(d.id, next);
                        changed = true;
                    }
                }
                catch { /* asleep or gone: keep the last reading */ }
            }
        }
        finally {
            this.busy = false;
        }
        if (changed)
            this.onChange();
    }
    speaker(id) {
        const d = this.discovery.get(id);
        if (!d)
            throw Object.assign(new Error(`no such speaker ${id}`), { status: 404 });
        if (d.kind !== 'bluos')
            throw Object.assign(new Error(`${d.name} can only play Slopify music`), { status: 400 });
        return { d, t: new BluOSTransport(d) };
    }
    async setVolume(id, level) {
        const { t } = this.speaker(id);
        const v = Math.max(0, Math.min(100, Math.round(level)));
        heldVolume(id, v);
        await t.setVolume(v);
        await this.poll();
    }
    // Play one of the speaker's own inputs there (and only there).
    async playInput(id, name) {
        const { d, t } = this.speaker(id);
        const input = (await this.inputsOf(t, d.id)).find((i) => i.name.toLowerCase() === name.toLowerCase() || i.id === name);
        if (!input)
            throw Object.assign(new Error(`${d.name} has no input called ${name}`), { status: 404 });
        await releaseSpeaker(id);
        await t.standAlone().catch(() => { });
        await t.playUrl(input.url);
        await this.poll();
    }
    // Play/pause/skip whatever the speaker plays on its own.
    async control(id, action) {
        const { t } = this.speaker(id);
        if (action === 'pause')
            await t.pause();
        else if (action === 'play')
            await t.resume();
        else if (action === 'next')
            await t.skip();
        else if (action === 'previous')
            await t.back();
        else
            throw Object.assign(new Error(`unknown action ${action}`), { status: 400 });
        await this.poll();
    }
}
//# sourceMappingURL=state.js.map