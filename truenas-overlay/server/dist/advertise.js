import makeMdns from 'multicast-dns';
import { userId as randomId } from './ids.js';
import { lanAddress } from './speakers/discovery.js';
const TYPE = '_slopify._tcp.local';
const SERVICES = '_services._dns-sd._udp.local';
export function serverId(db) {
    const row = db.prepare("SELECT v FROM kv WHERE k = 'server_id'").get();
    if (row)
        return row.v;
    db.prepare("INSERT INTO kv (k, v) VALUES ('server_id', ?) ON CONFLICT(k) DO NOTHING").run(randomId());
    return db.prepare("SELECT v FROM kv WHERE k = 'server_id'").get().v;
}
export { defaultServerName } from './startup.js';
export function registerServerInfo(app, db, opts) {
    const id = serverId(db);
    app.get('/api/server', { preHandler: app.requireUser }, async () => ({ id, name: opts.name, version: opts.version ?? null, source: opts.source ?? null, license: 'AGPL-3.0-or-later' }));
}
// The records for one server; ttl 0 says goodbye.
export function records(o, ttl = 120) {
    const instance = `${o.name.replace(/\./g, ' ').slice(0, 63)}.${TYPE}`;
    const host = `slopify-${o.id.slice(0, 8)}.local`;
    return {
        instance, host,
        answers: [{ name: TYPE, type: 'PTR', ttl: ttl && 4500, data: instance }],
        additionals: [
            { name: instance, type: 'SRV', ttl, flush: true, data: { port: o.port, target: host, priority: 0, weight: 0 } },
            { name: instance, type: 'TXT', ttl: ttl && 4500, flush: true, data: [`id=${o.id}`, `name=${o.name}`] },
            { name: host, type: 'A', ttl, flush: true, data: o.address },
        ],
    };
}
// Returns a stop function that says goodbye on the network (call it before exit).
export function advertise(app, db, opts) {
    const address = lanAddress();
    if (!address) {
        app.log.info('mdns advertise: no LAN address, not announcing');
        return async () => { };
    }
    const id = serverId(db);
    const rec = records({ name: opts.name, id, port: opts.port, address });
    let mdns;
    // Bound to every address: a socket bound to the interface's own address
    // (multicast-dns's default when given one) never receives multicast on
    // Linux, so it would announce once and then never hear a query.
    try {
        mdns = makeMdns({ interface: address, bind: '0.0.0.0', reuseAddr: true });
    }
    catch (e) {
        app.log.warn(`mdns advertise: ${e.message}`);
        return async () => { };
    }
    mdns.on('error', (e) => app.log.warn(`mdns advertise: ${e?.message || e}`));
    const lower = (s) => s.toLowerCase();
    mdns.on('query', (q, rinfo) => {
        // A one-shot query from some other port wants its answer sent straight back.
        const respond = (res) => (rinfo && rinfo.port !== 5353 ? mdns.respond(res, rinfo) : mdns.respond(res));
        for (const question of q.questions || []) {
            const name = lower(question.name || ''), type = question.type;
            const any = type === 'ANY';
            if (name === lower(TYPE) && (type === 'PTR' || any)) {
                respond({ answers: rec.answers, additionals: rec.additionals });
                return;
            }
            if (name === lower(SERVICES) && (type === 'PTR' || any)) {
                respond({ answers: [{ name: SERVICES, type: 'PTR', ttl: 4500, data: TYPE }] });
                return;
            }
            if (name === lower(rec.instance) && (type === 'SRV' || type === 'TXT' || any)) {
                respond({ answers: rec.additionals.filter((r) => r.name === rec.instance), additionals: rec.additionals.filter((r) => r.type === 'A') });
                return;
            }
            if (name === lower(rec.host) && (type === 'A' || any)) {
                respond({ answers: rec.additionals.filter((r) => r.type === 'A') });
                return;
            }
        }
    });
    // Announce at start (twice, a second apart, as the spec asks) so anything
    // already browsing sees the server without waiting for its next query.
    const announce = () => { try {
        mdns.respond({ answers: rec.answers, additionals: rec.additionals });
    }
    catch { /* socket gone */ } };
    announce();
    const again = setTimeout(announce, 1000);
    again.unref();
    app.log.info(`mdns: announcing "${opts.name}" at ${address}:${opts.port}`);
    return async () => {
        clearTimeout(again);
        const bye = records({ name: opts.name, id, port: opts.port, address }, 0);
        await new Promise((resolve) => { try {
            mdns.respond({ answers: bye.answers, additionals: bye.additionals }, () => resolve());
        }
        catch {
            resolve();
        } setTimeout(resolve, 500).unref(); });
        try {
            mdns.destroy();
        }
        catch { /* torn down */ }
    };
}
//# sourceMappingURL=advertise.js.map