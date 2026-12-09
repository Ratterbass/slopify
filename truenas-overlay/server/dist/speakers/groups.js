const KEY = 'speaker_groups';
export function speakerGroups(db) {
    const listeners = [];
    const read = () => {
        const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(KEY);
        try {
            const v = row ? JSON.parse(row.v) : [];
            return Array.isArray(v) ? v.filter((g) => Array.isArray(g) && g.length > 1).map((g) => g.map(String)) : [];
        }
        catch {
            return [];
        }
    };
    const write = (groups) => {
        const keep = groups.filter((g) => g.length > 1);
        db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(KEY, JSON.stringify(keep));
        for (const cb of listeners) {
            try {
                cb();
            }
            catch { /* a listener's own problem */ }
        }
    };
    return {
        list: read,
        // The speaker first, then the rest of its group (alone: just itself).
        groupOf(id) {
            const g = read().find((x) => x.includes(id));
            return g ? [id, ...g.filter((x) => x !== id)] : [id];
        },
        // The members join the leader's group (as Home Assistant's join does);
        // each leaves any group it was in.
        join(leader, members) {
            const current = read().find((g) => g.includes(leader)) || [leader];
            const all = [...new Set([...current, ...members])];
            write([...read().map((g) => g.filter((x) => !all.includes(x))), all]);
        },
        unjoin(id) { write(read().map((g) => g.filter((x) => x !== id))); },
        clear() { write([]); },
        onChange(cb) { listeners.push(cb); },
    };
}
//# sourceMappingURL=groups.js.map