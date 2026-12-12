import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  calculateStats,
  formatLocalDate,
  getFilteredHistory,
  type PlayHistoryEntry,
} from '../../store/historyStore';

function makeEntry(overrides: Partial<PlayHistoryEntry> & { playedAt: number }): PlayHistoryEntry {
  return {
    id: 'track-1',
    title: 'Test Track',
    artist: 'Artist A',
    album: 'Test Album',
    albumId: 'album-1',
    artistId: 'artist-a-id',
    duration: 180,
    coverArt: 'cover-1',
    ...overrides,
  };
}

describe('calculateStats & local-date streak math', () => {
  beforeEach(() => {
    // Fix local clock to June 15, 2026 14:00:00 local time
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats local dates as YYYY-MM-DD in local timezone', () => {
    const localEarlyMorning = new Date(2026, 5, 15, 0, 30, 0).getTime();
    expect(formatLocalDate(localEarlyMorning)).toBe('2026-06-15');
  });

  it('counts 00:30 local time as today rather than yesterday for streak', () => {
    const today0030 = new Date(2026, 5, 15, 0, 30, 0).getTime();
    const yesterday2330 = new Date(2026, 5, 14, 23, 30, 0).getTime();

    const history: PlayHistoryEntry[] = [
      makeEntry({ id: 't1', playedAt: today0030 }),
      makeEntry({ id: 't2', playedAt: yesterday2330 }),
    ];

    const stats = calculateStats(history);
    expect(stats.streak).toBe(2);
  });

  it('keeps streak alive if played yesterday even with 0 plays today', () => {
    const yesterday = new Date(2026, 5, 14, 18, 0, 0).getTime();
    const twoDaysAgo = new Date(2026, 5, 13, 12, 0, 0).getTime();
    const threeDaysAgo = new Date(2026, 5, 12, 9, 0, 0).getTime();

    const history: PlayHistoryEntry[] = [
      makeEntry({ id: 't1', playedAt: yesterday }),
      makeEntry({ id: 't2', playedAt: twoDaysAgo }),
      makeEntry({ id: 't3', playedAt: threeDaysAgo }),
    ];

    const stats = calculateStats(history);
    expect(stats.streak).toBe(3);
  });

  it('does not clip streak when fullHistoryForStreak is passed alongside 7-day filteredHistory', () => {
    // 10 consecutive days ending today (June 6 .. June 15)
    const fullHistory: PlayHistoryEntry[] = [];
    for (let daysAgo = 0; daysAgo < 10; daysAgo++) {
      const ts = new Date(2026, 5, 15 - daysAgo, 12, 0, 0).getTime();
      fullHistory.push(makeEntry({ id: `t-${daysAgo}`, playedAt: ts }));
    }

    const filtered7d = getFilteredHistory(fullHistory, 7);
    expect(filtered7d.length).toBeLessThan(10);

    const stats = calculateStats(filtered7d, fullHistory);
    expect(stats.totalPlays).toBe(filtered7d.length);
    expect(stats.streak).toBe(10);
  });

  it('counts solo (with artistId) and feat. appearances of the same artist once in uniqueArtists and merges them in topArtists', () => {
    const now = Date.now();
    const history: PlayHistoryEntry[] = [
      makeEntry({
        id: 't1',
        artist: 'Artist A',
        artistId: 'artist-a-id',
        playedAt: now - 1000,
      }),
      makeEntry({
        id: 't2',
        artist: 'Artist A feat. Artist B',
        artistId: 'artist-a-id',
        playedAt: now - 2000,
      }),
      makeEntry({
        id: 't3',
        artist: 'Artist C feat. Artist A',
        artistId: 'artist-c-id',
        playedAt: now - 3000,
      }),
    ];

    const stats = calculateStats(history);
    // Unique artists: Artist A, Artist B, Artist C -> 3
    expect(stats.uniqueArtists).toBe(3);
    expect(stats.topArtists[0]).toEqual({
      key: 'artist-a-id|||Artist A',
      count: 3,
    });
  });

  it('groups topTracks by entry.id even when coverArt format changes', () => {
    const now = Date.now();
    const history: PlayHistoryEntry[] = [
      makeEntry({
        id: 'same-track',
        title: 'My Song',
        artist: 'Artist A',
        coverArt: 'cover-old',
        playedAt: now - 5000,
      }),
      makeEntry({
        id: 'same-track',
        title: 'My Song',
        artist: 'Artist A',
        coverArt: 'https://example.com/cover-new.jpg',
        playedAt: now - 1000,
      }),
    ];

    const stats = calculateStats(history);
    expect(stats.topTracks).toHaveLength(1);
    expect(stats.topTracks[0]).toEqual({
      key: 'same-track|||My Song|||Artist A|||https://example.com/cover-new.jpg',
      count: 2,
    });
  });
});
