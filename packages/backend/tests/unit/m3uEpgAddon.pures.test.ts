import { describe, it, expect, vi } from 'vitest';

// Mock all side-effectful dependencies before importing M3UEPGAddon.
// CACHE_ENABLED=false prevents the module-level sqliteCache.init() call.
vi.mock('../../src/config/env', () => ({
  default: {
    DEBUG: false,
    CACHE_ENABLED: false,
    CACHE_TTL_MS: 21600000,
    MAX_CACHE_ENTRIES: 300,
    IPTV_ORG_CACHE_TTL_MS: 21600000,
    M3U_CACHE_TTL_MS: 21600000,
    DATA_MEMORY_TTL_MS: 300000,
    UPDATE_INTERVAL_MS: 14400000,
    SQLITE_PATH: null,
  },
  repoRoot: '/tmp',
}));

vi.mock('../../src/utils/sqliteCache', () => ({
  init: vi.fn(),
  get: vi.fn(() => null),
  set: vi.fn(),
  setRaw: vi.fn(),
  getRaw: vi.fn(() => null),
  del: vi.fn(),
  close: vi.fn(),
}));

vi.mock('../../src/providers/xtreamProvider', () => ({ fetchData: vi.fn() }));
vi.mock('../../src/providers/iptvOrgProvider', () => ({ fetchData: vi.fn() }));
vi.mock('../../src/providers/m3uProvider', () => ({ fetchData: vi.fn() }));

vi.mock('../../src/parsers/epgParser', () => ({
  parseEPG: vi.fn(),
  getCurrentProgram: vi.fn(),
  getUpcomingPrograms: vi.fn(),
}));

vi.mock('../../src/utils/logger', () => ({
  makeLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { createCacheKey, M3UEPGAddon } from '../../src/addon/M3UEPGAddon';

// ─── createCacheKey ──────────────────────────────────────────────────────────

describe('createCacheKey', () => {
  it('produces the same key for configs with different key order', () => {
    const key1 = createCacheKey({
      provider: 'xtream',
      xtreamUrl: 'http://a.com',
      xtreamUsername: 'user',
      enableEpg: false,
      reformatLogos: false,
    });
    const key2 = createCacheKey({
      xtreamUsername: 'user',
      provider: 'xtream',
      enableEpg: false,
      xtreamUrl: 'http://a.com',
      reformatLogos: false,
    });
    expect(key1).toBe(key2);
  });

  it('produces different keys for different providers', () => {
    const key1 = createCacheKey({ provider: 'xtream', xtreamUrl: 'http://a.com' });
    const key2 = createCacheKey({ provider: 'm3u', m3uUrl: 'http://a.com' });
    expect(key1).not.toBe(key2);
  });

  it('strips non-essential fields (e.g., instanceId)', () => {
    const key1 = createCacheKey({
      provider: 'iptv-org',
      iptvOrgCountry: 'US',
      iptvOrgCategory: 'sports',
    });
    // instanceId is not part of the canonical minimal config for iptv-org
    const key2 = createCacheKey({
      provider: 'iptv-org',
      iptvOrgCountry: 'US',
      iptvOrgCategory: 'sports',
      instanceId: 'some-unique-id',
    });
    expect(key1).toBe(key2);
  });
});

// ─── generateMetaPreview ─────────────────────────────────────────────────────

describe('generateMetaPreview', () => {
  it('maps channel to Stremio meta preview shape', () => {
    const addon = new M3UEPGAddon({ provider: 'xtream', reformatLogos: false });
    const item = {
      id: 'xc_123',
      name: 'Test Channel',
      logo: 'http://logo.example.com/test.png',
      category: 'Sports',
    };
    const meta = addon.generateMetaPreview(item);
    expect(meta.id).toBe('xc_123');
    expect(meta.type).toBe('tv');
    expect(meta.name).toBe('Test Channel');
    expect(meta).toHaveProperty('poster');
  });

  it('includes id, type=tv, name, poster', () => {
    const addon = new M3UEPGAddon({ provider: 'xtream', reformatLogos: false });
    const item = { id: 'xc_456', name: 'Movie Channel', logo: '', category: 'Movies' };
    const meta = addon.generateMetaPreview(item);
    expect(meta).toMatchObject({ id: 'xc_456', type: 'tv', name: 'Movie Channel' });
    expect(typeof meta.poster).toBe('string');
    expect(meta.poster.length).toBeGreaterThan(0);
  });
});

describe('generateNowMetaPreview', () => {
  const item = { id: 'cu_channel', name: 'NPO 1', logo: 'https://example.com/npo.png',
    attributes: { 'tvg-id': 'npo1.nl' }, category: 'TV' };
  const makeAddon = (offset = 0) => {
    const addon = new M3UEPGAddon({ provider: 'xtream', epgOffsetHours: offset });
    addon.epgData = { 'npo1.nl': [
      { start: 1000, stop: 2000, title: 'News', desc: 'Headlines', icon: 'https://example.com/news.jpg' },
      { start: 2000, stop: 3000, title: 'Weather' },
    ] };
    return addon;
  };

  it('changes only the catalog presentation and retains the channel identity', () => {
    const addon = makeAddon();
    const meta = addon.generateNowMetaPreview(item, 1500);
    expect(meta).toMatchObject({
      id: item.id, type: 'tv', name: 'News · NPO 1', poster: 'https://example.com/news.jpg',
      logo: item.logo, behaviorHints: { isLive: true }, genres: ['TV'],
    });
    expect(addon.generateMetaPreview(item).name).toBe(item.name);
    expect(item.name).toBe('NPO 1');
  });

  it('switches at the programme boundary and falls back to the channel poster', () => {
    const addon = makeAddon();
    const meta = addon.generateNowMetaPreview(item, 2000);
    expect(meta.name).toBe('Weather · NPO 1');
    expect(meta.poster).toBe(addon.generateMetaPreview(item).poster);
    expect(addon.generateNowMetaPreview(item, 3000)).toEqual(addon.generateMetaPreview(item));
  });

  it('respects the EPG offset', () => {
    const addon = makeAddon(1);
    expect(addon.generateNowMetaPreview(item, 3601500).name).toBe('News · NPO 1');
    expect(addon.generateNowMetaPreview(item, 1500).name).toBe(item.name);
  });

  it('rejects invalid and credential-containing artwork without changing playback identity', () => {
    const addon = makeAddon();
    for (const icon of ['javascript:alert(1)', 'https://user:pass@example.com/art.jpg', '']) {
      addon.epgData['npo1.nl'][0].icon = icon;
      expect(addon.generateNowMetaPreview(item, 1500).poster).toBe(addon.generateMetaPreview(item).poster);
    }
  });
});

// ─── deriveFallbackLogoUrl ───────────────────────────────────────────────────

describe('deriveFallbackLogoUrl', () => {
  it('returns original URL for standard image', () => {
    const addon = new M3UEPGAddon({ provider: 'xtream', reformatLogos: false });
    const item = { name: 'Test', logo: 'http://example.com/logo.png' };
    expect(addon.deriveFallbackLogoUrl(item)).toBe('http://example.com/logo.png');
  });

  it('proxies imgur URLs through wsrv.nl when reformatLogos=true', () => {
    // For xtream provider, reformatLogos is not forced to true by the constructor
    const addon = new M3UEPGAddon({ provider: 'xtream' });
    addon.config.reformatLogos = true;
    const item = { name: 'Test', logo: 'https://i.imgur.com/abc123.png' };
    const url = addon.deriveFallbackLogoUrl(item);
    expect(url).toContain('wsrv.nl');
  });
});

// ─── Background Update Timer ──────────────────────────────────────────────────

describe('_startUpdateTimer', () => {
  it('is idempotent: calling twice does not create two timers', () => {
    vi.useFakeTimers();
    const addon = new M3UEPGAddon({ provider: 'm3u' });
    (addon as any)._startUpdateTimer();
    const first = (addon as any)._updateTimer;
    (addon as any)._startUpdateTimer();
    const second = (addon as any)._updateTimer;
    expect(first).toBe(second);
    vi.useRealTimers();
  });

  it('sets _updateTimer to a non-null value', () => {
    vi.useFakeTimers();
    const addon = new M3UEPGAddon({ provider: 'm3u' });
    expect((addon as any)._updateTimer).toBeNull();
    (addon as any)._startUpdateTimer();
    expect((addon as any)._updateTimer).not.toBeNull();
    vi.useRealTimers();
  });
});

describe('_evictFromMemory timer cleanup', () => {
  it('sets _updateTimer to null after eviction', () => {
    vi.useFakeTimers();
    const addon = new M3UEPGAddon({ provider: 'm3u' });
    (addon as any)._startUpdateTimer();
    expect((addon as any)._updateTimer).not.toBeNull();
    addon._evictFromMemory();
    expect((addon as any)._updateTimer).toBeNull();
    vi.useRealTimers();
  });

  it('does not trigger updateData after eviction (ghost-config prevention)', async () => {
    vi.useFakeTimers();
    const addon = new M3UEPGAddon({ provider: 'm3u' });
    const spy = vi.spyOn(addon, 'updateData').mockResolvedValue(undefined);
    (addon as any)._startUpdateTimer();
    addon._evictFromMemory();
    // Advance well past update interval: should NOT trigger updateData
    vi.advanceTimersByTime(14400000 * 3);
    expect(spy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
