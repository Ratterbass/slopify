import { describe, expect, it } from 'vitest';
import { KoitoHistoryJsonReader } from './koitoHistoryJson.js';

describe('Koito JSON history reader', () => {
  it('reads one top-level listen object at a time across arbitrary chunk boundaries', () => {
    const source = JSON.stringify({ version: '1', exported_at: '2026-12-13T00:00:00Z', user: 'test', listens: [
      { listened_at: '2012-08-26T10:45:57Z', track: { aliases: [{ alias: 'A "quoted" title', is_primary: true }] }, artists: [{ aliases: [{ alias: 'The Artist', is_primary: true }] }] },
      { listened_at: '2012-08-26T10:49:19Z', track: { aliases: [{ alias: 'Second' }] }, artists: [] },
    ] });
    const records: any[] = [];
    const reader = new KoitoHistoryJsonReader((record) => records.push(record));
    for (let i = 0; i < source.length; i += 7) reader.push(source.slice(i, i + 7));
    reader.finish();
    expect(records).toHaveLength(2);
    expect(records[0].track.aliases[0].alias).toBe('A "quoted" title');
    expect(records[1].listened_at).toBe('2012-08-26T10:49:19Z');
  });

  it('accepts an empty listens array and rejects missing or truncated arrays', () => {
    const empty = new KoitoHistoryJsonReader(() => {});
    empty.push('{"listens":[]}');
    expect(() => empty.finish()).not.toThrow();
    const missing = new KoitoHistoryJsonReader(() => {});
    missing.push('{"other":[]}');
    expect(() => missing.finish()).toThrow('no listens array');
    const truncated = new KoitoHistoryJsonReader(() => {});
    truncated.push('{"listens":[{"track":');
    expect(() => truncated.finish()).toThrow('truncated');
  });
});
