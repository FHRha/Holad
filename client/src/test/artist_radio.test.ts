import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

const {
  mockGetArtist,
  mockGetArtistInfo,
  mockGetTopSongs,
  mockSearchAll,
  mockGetAlbum,
  mockGetSimilarSongs,
  mockGetExternalArtistStats,
  mockSetQueueAndPlay,
} = vi.hoisted(() => ({
  mockGetArtist: vi.fn(),
  mockGetArtistInfo: vi.fn(),
  mockGetTopSongs: vi.fn(),
  mockSearchAll: vi.fn(),
  mockGetAlbum: vi.fn(),
  mockGetSimilarSongs: vi.fn(),
  mockGetExternalArtistStats: vi.fn(),
  mockSetQueueAndPlay: vi.fn(),
}));

vi.mock('../api/subsonic', () => ({
  getArtist: mockGetArtist,
  getArtistInfo: mockGetArtistInfo,
  getTopSongs: mockGetTopSongs,
  searchAll: mockSearchAll,
  getAlbum: mockGetAlbum,
  getSimilarSongs: mockGetSimilarSongs,
  getCoverArtUrl: (id?: string | null) => (id ? `https://cover.local/${id}` : ''),
}));

vi.mock('../api/externalApi', () => ({
  getExternalArtistStats: mockGetExternalArtistStats,
}));

vi.mock('../store/playerStore', () => ({
  usePlayerStore: () => ({
    setQueueAndPlay: mockSetQueueAndPlay,
  }),
}));

import { useArtistData } from '../hooks/useArtistData';
import { invalidateLibraryCaches } from '../utils/libraryCache';

describe('useArtistData handlePlayRadio & library invalidation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetArtistInfo.mockResolvedValue(null);
    mockGetExternalArtistStats.mockResolvedValue(null);
    mockSearchAll.mockResolvedValue({ song: [] });
  });

  it('does not call getSimilarSongs and queues only deduplicated tracks featuring the target artist', async () => {
    mockGetArtist.mockResolvedValue({
      id: 'artist-1',
      name: 'Art',
      album: [
        { id: 'alb-1', artistId: 'artist-1' },
        { id: 'alb-2', artistId: 'other-artist' },
      ],
    });

    mockGetTopSongs.mockResolvedValue([
      { id: 't1', title: 'Top Solo', artist: 'Art', artistId: 'artist-1', albumId: 'alb-1', duration: 180 },
      { id: 't2', title: 'Top False Substring', artist: 'Artist', artistId: 'artist-2', albumId: 'alb-9', duration: 200 },
    ]);

    mockGetAlbum.mockImplementation(async (albumId: string) => {
      if (albumId === 'alb-1') {
        return [
          // Duplicate of t1
          { id: 't1', title: 'Top Solo', artist: 'Art', artistId: 'artist-1', albumId: 'alb-1', duration: 180 },
          // Album belongs to artist-1 and song has no artistId
          { id: 't3', title: 'Album Track No ArtistId', albumId: 'alb-1', duration: 210 },
          // Explicit different artistId on artist-1 album (e.g. guest interlude) -> excluded
          { id: 't4', title: 'Guest Interlude', artist: 'Arthur', artistId: 'artist-3', albumId: 'alb-1', duration: 90 },
        ];
      }
      if (albumId === 'alb-2') {
        return [
          // Featured artist match via splitArtists
          { id: 't5', title: 'Collab Track', artist: 'Someone feat. Art', artistId: 'other-artist', albumId: 'alb-2', duration: 220 },
          // Unrelated track on compilation
          { id: 't6', title: 'Unrelated Track', artist: 'Arthur', artistId: 'other-artist', albumId: 'alb-2', duration: 195 },
        ];
      }
      return [];
    });

    const { result } = renderHook(() => useArtistData('Art-artist-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.tracksLoading).toBe(false);
    });

    await act(async () => {
      await result.current.handlePlayRadio();
    });

    expect(mockGetSimilarSongs).not.toHaveBeenCalled();
    expect(mockGetAlbum).toHaveBeenCalledTimes(2);
    expect(mockSetQueueAndPlay).toHaveBeenCalledTimes(1);

    const [queuedTracks, startIndex] = mockSetQueueAndPlay.mock.calls[0];
    expect(startIndex).toBe(0);
    const queuedIds = queuedTracks.map((t: any) => t.id).sort();
    expect(queuedIds).toEqual(['t1', 't3', 't5']);
  });

  it('refreshes artist data when library cache is invalidated', async () => {
    mockGetArtist.mockResolvedValue({
      id: 'artist-1',
      name: 'Art',
      album: [],
    });
    mockGetTopSongs.mockResolvedValue([]);

    const { result } = renderHook(() => useArtistData('Art-artist-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(mockGetArtist).toHaveBeenCalledTimes(1);

    act(() => {
      invalidateLibraryCaches();
    });

    await waitFor(() => {
      expect(mockGetArtist).toHaveBeenCalledTimes(2);
    });
  });
});
