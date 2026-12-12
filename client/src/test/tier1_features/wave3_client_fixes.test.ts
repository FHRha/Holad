import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// --- Mocks for StorageManager ---
const mockWriteFile = vi.fn().mockResolvedValue(undefined);
const mockMkdir = vi.fn().mockResolvedValue(undefined);
const mockExists = vi.fn().mockResolvedValue(true);
const mockJoin = vi.fn(async (...parts: string[]) => parts.join('/'));

vi.mock('@tauri-apps/plugin-fs', () => ({
  writeFile: (...args: any[]) => mockWriteFile(...args),
  mkdir: (...args: any[]) => mockMkdir(...args),
  exists: (...args: any[]) => mockExists(...args),
  remove: vi.fn().mockResolvedValue(undefined),
  copyFile: vi.fn().mockResolvedValue(undefined),
  readDir: vi.fn().mockResolvedValue([]),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: (...args: string[]) => mockJoin(...args),
  appDataDir: vi.fn().mockResolvedValue('/app-data'),
}));

vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: vi.fn((p: string) => p),
  invoke: vi.fn(),
}));

vi.mock('../../utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/platform')>();
  return {
    ...actual,
    isTauri: () => true,
    isTauriMobile: () => false,
    isMobileClient: () => false,
  };
});

// --- Mocks for useLyricsSync ---
const mockGetLyricsBySongId = vi.fn();
const mockGetLyrics = vi.fn();
vi.mock('../../api/subsonic', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/subsonic')>();
  return {
    ...actual,
    getLyricsBySongId: (...args: any[]) => mockGetLyricsBySongId(...args),
    getLyrics: (...args: any[]) => mockGetLyrics(...args),
  };
});

const mockGetAudioEngine = vi.fn();
vi.mock('../../audio/AudioEngine', () => ({
  getAudioEngine: () => mockGetAudioEngine(),
}));

import { usePlayerStore, type Track } from '../../store/playerStore';
import { calculateStats, useHistoryStore, type PlayHistoryEntry } from '../../store/historyStore';
import { syncHistoryWithServer } from '../../api/history';
import { useAuthStore } from '../../store/authStore';
import { usePlaylistStore } from '../../store/playlistStore';
import { useLyricsSync } from '../../hooks/useLyricsSync';
import { StorageManager } from '../../utils/StorageManager';

function makeTrack(id: string, title = `Track ${id}`): Track {
  return {
    id,
    title,
    artist: 'Artist',
    album: 'Album',
    duration: 180,
  };
}

describe('Wave 3 Client Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  describe('queueSlice: removeFromQueue & setQueue', () => {
    it('setQueue resets initialPosition to 0', () => {
      usePlayerStore.setState({ initialPosition: 42000, queue: [], originalQueue: [] });
      usePlayerStore.getState().setQueue([makeTrack('1'), makeTrack('2')]);
      expect(usePlayerStore.getState().initialPosition).toBe(0);
    });

    it('removeFromQueue updates originalQueue in both normal and shuffle mode', () => {
      const t1 = makeTrack('1');
      const t2 = makeTrack('2');
      const t3 = makeTrack('3');

      // Normal mode
      usePlayerStore.setState({
        queue: [t1, t2, t3],
        originalQueue: [t1, t2, t3],
        currentIndex: 0,
        isShuffle: false,
      });
      usePlayerStore.getState().removeFromQueue(1);
      expect(usePlayerStore.getState().queue.map(t => t.id)).toEqual(['1', '3']);
      expect(usePlayerStore.getState().originalQueue.map(t => t.id)).toEqual(['1', '3']);

      // Shuffle mode: queue order differs from originalQueue
      usePlayerStore.setState({
        queue: [t3, t1, t2],
        originalQueue: [t1, t2, t3],
        currentIndex: 0,
        isShuffle: true,
      });
      usePlayerStore.getState().removeFromQueue(0); // removes t3
      expect(usePlayerStore.getState().queue.map(t => t.id)).toEqual(['1', '2']);
      expect(usePlayerStore.getState().originalQueue.map(t => t.id)).toEqual(['1', '2']);
    });
  });

  describe('historyStore: calculateStats without albumId', () => {
    it('does not merge different albums with undefined albumId under "undefined|||" key', () => {
      const history: PlayHistoryEntry[] = [
        { id: 't1', title: 'Song 1', artist: 'Artist A', album: 'Album Alpha', duration: 100, playedAt: 1000 },
        { id: 't2', title: 'Song 2', artist: 'Artist B', album: 'Album Beta', duration: 100, playedAt: 2000 },
        { id: 't3', title: 'Song 3', artist: 'Artist A', album: 'Album Alpha', duration: 100, playedAt: 3000 },
      ];

      const stats = calculateStats(history);
      expect(stats.topAlbums).toHaveLength(2);
      expect(stats.topAlbums.every(a => !a.key.startsWith('undefined|||'))).toBe(true);
      const alpha = stats.topAlbums.find(a => a.key.includes('Album Alpha'));
      const beta = stats.topAlbums.find(a => a.key.includes('Album Beta'));
      expect(alpha?.count).toBe(2);
      expect(beta?.count).toBe(1);
    });
  });

  describe('history.ts: syncHistoryWithServer pendingOfflineHistory race', () => {
    it('removes only pushed entries and preserves entries added during pushHistoryBatch', async () => {
      const oldEntry: PlayHistoryEntry = {
        id: 'old-1',
        title: 'Old Track',
        artist: 'Artist',
        album: 'Album',
        duration: 120,
        playedAt: 100000,
      };
      const newEntry: PlayHistoryEntry = {
        id: 'new-2',
        title: 'New Track',
        artist: 'Artist',
        album: 'Album',
        duration: 120,
        playedAt: 200000,
      };

      useAuthStore.setState({ user: 'tester', isAuthenticated: true } as any);
      useHistoryStore.setState({ history: [], pendingOfflineHistory: [oldEntry] });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/holad/history/') && init?.method === 'POST') {
          // Simulate a new offline play arriving while pushHistoryBatch is in-flight
          useHistoryStore.getState().addPendingOfflineHistory(newEntry);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes('/api/holad/history/')) {
          return new Response(JSON.stringify({ history: [oldEntry, newEntry] }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as any;

      try {
        await syncHistoryWithServer();
        const remaining = useHistoryStore.getState().pendingOfflineHistory;
        expect(remaining.map(e => e.id)).toEqual(['new-2']);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('playlistStore: deletePlaylist aborts in-flight save controller', () => {
    it('aborts the active AbortController for the deleted playlist', async () => {
      useAuthStore.setState({ user: 'tester', token: 'tok', salt: 's', url: 'http://localhost' } as any);

      let capturedSignal: AbortSignal | undefined;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          capturedSignal = init.signal ?? undefined;
          return new Promise<Response>(() => {
            // keep in-flight
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }) as any;

      try {
        const id = usePlaylistStore.getState().createPlaylist('Temp Playlist');
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBe(false);

        usePlaylistStore.getState().deletePlaylist(id);
        expect(capturedSignal?.aborted).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('useLyricsSync: cleanup, catch, and null audio engine guard', () => {
    it('resets loadingLyrics on getLyrics rejection, ignores stale responses after unmount, and guards null audio engine', async () => {
      let resolveStructured!: (val: any) => void;
      mockGetLyricsBySongId.mockImplementationOnce(
        () => new Promise(res => { resolveStructured = res; })
      );
      mockGetAudioEngine.mockReturnValue(null);

      const track = makeTrack('lyric-1');
      const { result, unmount } = renderHook(() => useLyricsSync(track, null, true));

      expect(result.current.loadingLyrics).toBe(true);
      // handleLyricClick should not throw when getAudioEngine() returns null
      expect(() => result.current.handleLyricClick(10)).not.toThrow();

      // Unmount triggers cancelled = true
      unmount();
      await act(async () => {
        resolveStructured([{ start: 1000, value: 'Stale line' }]);
      });
      // Since it was unmounted before resolution, lrcLines should remain empty
      expect(result.current.lrcLines).toEqual([]);

      // Now test .catch on getLyrics(...)
      mockGetLyricsBySongId.mockResolvedValueOnce(null);
      mockGetLyrics.mockRejectedValueOnce(new Error('network fail'));

      const { result: result2 } = renderHook(() => useLyricsSync(makeTrack('lyric-2'), null, true));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result2.current.loadingLyrics).toBe(false);
    });
  });

  describe('StorageManager: saveTrack desktop path sanitization', () => {
    it('uses sanitizeFileName for the final desktop filePath', async () => {
      const path = await StorageManager.saveTrack('../evil/../../song.mp3', new Uint8Array([1, 2, 3]), '/music');
      expect(mockJoin).toHaveBeenCalledWith('/music', 'evilsong.mp3');
      expect(mockWriteFile).toHaveBeenCalledWith('/music/evilsong.mp3', expect.any(Uint8Array));
      expect(path).toBe('/music/evilsong.mp3');
    });
  });
});
