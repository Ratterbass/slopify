import { describe, expect, it } from 'vitest';
import { BUILTIN_SHARE_DEFAULTS, isShareExpiryAllowed, resolveShareDefaults } from './shareService.js';

describe('share default resolution', () => {
  it('uses built-in values, then instance values, then user values', () => {
    expect(resolveShareDefaults(undefined, { expiryDays: 30, allowDownload: true, showSharedBy: false }, 90)).toEqual({
      ...BUILTIN_SHARE_DEFAULTS, expiryDays: 30, allowDownload: true, showSharedBy: false,
    });
    expect(resolveShareDefaults({ expiryDays: 3, allowDownload: false, maxPlays: 8 }, { expiryDays: 30, allowDownload: true }, 90)).toEqual({
      expiryDays: 3, allowDownload: false, allowOriginal: false, showSharedBy: true, maxPlays: 8,
    });
  });

  it('clamps expiry to instance limits and rejects invalid play limits', () => {
    expect(resolveShareDefaults({ expiryDays: 365 }, {}, 30).expiryDays).toBe(30);
    expect(() => resolveShareDefaults({ maxPlays: 0 })).toThrow(/maxPlays/);
  });

  it('accepts a maximum-lifetime preset despite small request transit delay', () => {
    const now = 1_800_000_000_000;
    const maxExpiry = now + 90 * 86400000;
    expect(isShareExpiryAllowed(maxExpiry, now + 5_000, 90)).toBe(true);
    expect(isShareExpiryAllowed(maxExpiry + 61_000, now, 90)).toBe(false);
    expect(isShareExpiryAllowed(now, now, 90)).toBe(false);
  });
});
