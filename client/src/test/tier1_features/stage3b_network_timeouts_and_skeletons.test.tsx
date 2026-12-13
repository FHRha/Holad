import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, waitFor, cleanup, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { toast } from 'sonner';
import { fetchWithTimeout } from '../../utils/fetchWithTimeout';
import {
  Skeleton,
  CardGridSkeleton,
  TrackListSkeleton,
  DetailHeaderSkeleton,
  HomeSectionSkeleton,
} from '../../components/common/Skeleton';

const mockSocket = {
  on: vi.fn(),
  emit: vi.fn(),
  disconnect: vi.fn(),
  connect: vi.fn(),
  connected: false,
};

const ioMock = vi.fn(() => mockSocket);

vi.mock('socket.io-client', () => ({
  io: (...args: any[]) => ioMock(...args),
}));

describe('Stage 3B: Network Timeouts, Progressive Loading & Skeletons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('fetchWithTimeout', () => {
    it('aborts and throws TimeoutError when request exceeds timeoutMs', async () => {
      vi.useFakeTimers();

      vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      const promise = fetchWithTimeout('http://example.com/slow', { timeoutMs: 250 });
      const rejection = expect(promise).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(250);
      await rejection;
    });

    it('forwards caller AbortSignal and preserves AbortError', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted by caller');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      const caller = new AbortController();
      const promise = fetchWithTimeout('http://example.com/cancel', {
        signal: caller.signal,
        timeoutMs: 5000,
      });

      caller.abort();
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('passes through method, headers, and keepalive to fetch', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: true } as any);
      await fetchWithTimeout('http://example.com/ping', {
        method: 'POST',
        keepalive: true,
        headers: { 'x-test': '1' },
      });

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://example.com/ping',
        expect.objectContaining({
          method: 'POST',
          keepalive: true,
          headers: { 'x-test': '1' },
          signal: expect.any(AbortSignal),
        })
      );
    });
  });

  describe('JamSocketService connection caps', () => {
    it('configures bounded reconnectionAttempts, reconnectionDelayMax, and timeout', async () => {
      const { jamSocket } = await import('../../api/socket');
      jamSocket.disconnect();
      jamSocket.connect();

      expect(ioMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          reconnectionAttempts: 8,
          reconnectionDelayMax: 15000,
          timeout: 10000,
        })
      );
      jamSocket.disconnect();
    });
  });

  describe('useArtistData progressive loading', () => {
    it('unblocks loading as soon as artist header resolves without waiting for topSongs', async () => {
      let resolveTopSongs!: (value: any[]) => void;
      const topSongsPromise = new Promise<any[]>(resolve => {
        resolveTopSongs = resolve;
      });

      const subsonic = await import('../../api/subsonic');
      vi.spyOn(subsonic, 'getArtist').mockResolvedValueOnce({
        id: 'art-1',
        name: 'Test Artist',
        albumCount: 1,
        album: [{ id: 'alb-1', name: 'Album 1', artist: 'Test Artist' }],
      });
      vi.spyOn(subsonic, 'getArtistInfo').mockResolvedValueOnce({ biography: 'Bio' });
      vi.spyOn(subsonic, 'getTopSongs').mockReturnValueOnce(topSongsPromise);
      vi.spyOn(subsonic, 'searchAll').mockResolvedValueOnce({ song: [], album: [], artist: [] });

      const externalApi = await import('../../api/externalApi');
      vi.spyOn(externalApi, 'getExternalArtistStats').mockResolvedValueOnce({ source: 'local' });

      const { useArtistData } = await import('../../hooks/useArtistData');
      const { result } = renderHook(() => useArtistData('Test Artist-art-1'));

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });

      expect(result.current.artist?.name).toBe('Test Artist');
      expect(result.current.tracksLoading).toBe(true);

      resolveTopSongs([{ id: 's-1', title: 'Hit Song', artist: 'Test Artist', duration: 180 }]);

      await waitFor(() => {
        expect(result.current.tracksLoading).toBe(false);
      });
      expect(result.current.topSongs).toHaveLength(1);
    });
  });

  describe('Skeleton primitives', () => {
    it('renders theme-aware shimmer skeleton components', () => {
      const { container } = render(
        <div>
          <Skeleton className="h-4 w-20" />
          <CardGridSkeleton count={2} />
          <TrackListSkeleton count={2} />
          <DetailHeaderSkeleton avatarShape="circle" />
          <HomeSectionSkeleton />
        </div>
      );

      const pulseBlocks = container.querySelectorAll('.animate-pulse');
      expect(pulseBlocks.length).toBeGreaterThan(10);
    });
  });

  describe('networkStatus offline toast & library cache invalidation', () => {
    it('shows debounced offline toast on online->offline and invalidates library caches on offline->online', async () => {
      const { networkManager, setNetworkStatusForTesting, resetNetworkStatusForTesting } = await import('../../utils/networkStatus');
      const libraryCache = await import('../../utils/libraryCache');

      resetNetworkStatusForTesting();
      networkManager.setOnline(true);

      const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'toast-id');
      const invalidateSpy = vi.spyOn(libraryCache, 'invalidateLibraryCaches');

      // Testing mode should NOT emit toast or invalidate caches
      setNetworkStatusForTesting(false);
      setNetworkStatusForTesting(true);
      expect(toastErrorSpy).not.toHaveBeenCalled();
      expect(invalidateSpy).not.toHaveBeenCalled();

      // Exit testing mode and test real transitions
      resetNetworkStatusForTesting();
      networkManager.setOnline(true);
      toastErrorSpy.mockClear();
      invalidateSpy.mockClear();

      // Online -> Offline
      networkManager.setOnline(false);
      expect(toastErrorSpy).toHaveBeenCalledTimes(1);

      // Repeated offline call should not spam toast
      networkManager.setOnline(false);
      expect(toastErrorSpy).toHaveBeenCalledTimes(1);

      // Offline -> Online
      networkManager.setOnline(true);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);

      resetNetworkStatusForTesting();
    });
  });

  describe('useAlbumData & AlbumView network resilience', () => {
    it('exposes loading/error states and retries via useAlbumData and AlbumView', async () => {
      const subsonic = await import('../../api/subsonic');
      const getAlbumFullSpy = vi.spyOn(subsonic, 'getAlbumFull')
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({
          id: 'alb-retry-1',
          name: 'Recovered Album',
          artist: 'Test Artist',
          songCount: 1,
          duration: 200,
          song: [{ id: 't-1', title: 'Track 1', duration: 200 }],
        });

      vi.spyOn(subsonic, 'getCoverArtUrl').mockReturnValue('http://example.com/cover.jpg');

      const { default: AlbumView } = await import('../../components/views/AlbumView');

      render(
        <MemoryRouter initialEntries={['/album/alb-retry-1']}>
          <Routes>
            <Route path="/album/:id" element={<AlbumView />} />
          </Routes>
        </MemoryRouter>
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Повторить|Retry/i })).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: /Повторить|Retry/i }));

      await waitFor(() => {
        expect(screen.getByText('Recovered Album')).toBeTruthy();
      });
      expect(getAlbumFullSpy).toHaveBeenCalledTimes(2);
    });

    it('reloads album when library caches are invalidated', async () => {
      const subsonic = await import('../../api/subsonic');
      const getAlbumFullSpy = vi.spyOn(subsonic, 'getAlbumFull')
        .mockRejectedValueOnce(new Error('Offline'))
        .mockResolvedValueOnce({
          id: 'alb-inv-1',
          name: 'Reloaded Album',
          artist: 'Artist',
          songCount: 0,
          duration: 0,
          song: [],
        });

      const { useAlbumData } = await import('../../hooks/useAlbumData');
      const { invalidateLibraryCaches } = await import('../../utils/libraryCache');
      const observerRef = { current: null };

      const { result } = renderHook(() => useAlbumData('alb-inv-1', observerRef));

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });
      expect(result.current.album).toBeNull();
      expect(result.current.error).toBeTruthy();

      act(() => {
        invalidateLibraryCaches();
      });

      await waitFor(() => {
        expect(result.current.album?.name).toBe('Reloaded Album');
      });
      expect(result.current.error).toBeNull();
      expect(getAlbumFullSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('MainContent offline without cache', () => {
    it('does not show infinite skeleton when offline without cache', async () => {
      const { networkManager, resetNetworkStatusForTesting } = await import('../../utils/networkStatus');
      networkManager.setForcedOffline(true);

      const subsonic = await import('../../api/subsonic');
      const fetchAlbumsSpy = vi.spyOn(subsonic, 'fetchAlbums').mockImplementation(() => new Promise(() => {}));

      const { default: MainContent } = await import('../../components/layout/MainContent');
      const { container } = render(
        <MemoryRouter>
          <MainContent />
        </MemoryRouter>
      );

      await waitFor(() => {
        expect(screen.getByText(/Здесь пока пусто|It's empty here/i)).toBeTruthy();
      });
      expect(container.querySelectorAll('.animate-pulse').length).toBe(0);
      expect(fetchAlbumsSpy).not.toHaveBeenCalled();

      networkManager.setForcedOffline(false);
      resetNetworkStatusForTesting();
    });
  });
});
