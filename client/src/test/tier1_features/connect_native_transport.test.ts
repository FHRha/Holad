import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, cleanup, act } from '@testing-library/react';
import { resetAllStores, createMockTrack } from '../helpers/testUtils';
import { useHoladStore } from '../../store/holadStore';
import { usePlayerStore } from '../../store/playerStore';
import { useAudioStore } from '../../store/audioStore';
import { useAuthStore } from '../../store/authStore';
import { useDownloadStore } from '../../store/downloadStore';
import {
  isNativeTransportAvailable,
  buildNativeWsUrl,
  createConnectTransport,
} from '../../services/connectTransport';
import {
  useAudioEngine,
  buildNativeQueueItems,
  applyNativeQueueChanged,
  applyNativePlaybackStateChanged,
} from '../../hooks/useAudioEngine';
import { TauriAudioBackend } from '../../audio/TauriAudioBackend';
import { handleRemoteCommand } from '../../connect/remoteCommandHandler';
import { getAudioEngine } from '../../audio/AudioEngine';

const tauriListeners: Record<string, ((event: { payload: any }) => void)> = {};
const unlistenSpies: Record<string, ReturnType<typeof vi.fn>> = {};

const mockInvoke = vi.fn().mockResolvedValue(undefined);
const mockListen = vi.fn(async (eventName: string, cb: (event: { payload: any }) => void) => {
  tauriListeners[eventName] = cb;
  const unlisten = vi.fn(() => {
    delete tauriListeners[eventName];
  });
  unlistenSpies[eventName] = unlisten;
  return unlisten;
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: any[]) => mockInvoke(...args),
  Channel: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: any[]) => mockListen(args[0], args[1]),
}));

const mockSocketIoInstance = {
  on: vi.fn(),
  off: vi.fn(),
  emit: vi.fn(),
  disconnect: vi.fn(),
  connected: false,
};

const mockIo = vi.fn(() => mockSocketIoInstance);
vi.mock('socket.io-client', () => ({
  io: (...args: any[]) => mockIo(...(args as [])),
}));

function setTauriMode(enabled: boolean) {
  if (enabled) {
    (window as any).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as any).__TAURI_INTERNALS__;
  }
}

describe('Native Tauri Connect Transport & Queue Sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(tauriListeners).forEach((k) => delete tauriListeners[k]);
    Object.keys(unlistenSpies).forEach((k) => delete unlistenSpies[k]);
    localStorage.clear();
    delete (window as any).__HOLAD_BASE_PATH__;
    setTauriMode(false);
    resetAllStores();
    usePlayerStore.setState({ roomId: null, role: null });
    useHoladStore.getState().disconnect();
  });

  afterEach(() => {
    cleanup();
    useHoladStore.getState().disconnect();
    setTauriMode(false);
    localStorage.clear();
    delete (window as any).__HOLAD_BASE_PATH__;
  });

  describe('Transport selection and WS URL construction', () => {
    it('selects native transport when isTauri() is true and Socket.IO in web', () => {
      setTauriMode(false);
      expect(isNativeTransportAvailable()).toBe(false);
      expect(createConnectTransport().isNative).toBe(false);

      setTauriMode(true);
      expect(isNativeTransportAvailable()).toBe(true);
      expect(createConnectTransport().isNative).toBe(true);
    });

    it('builds ws:// and wss:// URLs from holadServerUrl and subpath', () => {
      setTauriMode(true);
      localStorage.setItem('holadServerUrl', 'https://music.example.com/Holad/');
      expect(buildNativeWsUrl()).toBe('wss://music.example.com/Holad/socket.io/connect-ws');

      localStorage.setItem('holadServerUrl', 'http://192.168.1.50:3001');
      expect(buildNativeWsUrl()).toBe('ws://192.168.1.50:3001/socket.io/connect-ws');
    });

    it('falls back to window.location.origin + BASE_PATH in web mode', () => {
      setTauriMode(false);
      (window as any).__HOLAD_BASE_PATH__ = '/Holad';
      const url = buildNativeWsUrl();
      expect(url).toMatch(/^wss?:\/\/.+\/Holad\/socket\.io\/connect-ws$/);
    });
  });

  describe('useHoladStore over Native Tauri WS', () => {
    it('connects via connect_ws_connect, handles devices/syncState/remoteCommand, and cleans up on disconnect', async () => {
      setTauriMode(true);
      localStorage.setItem('holadServerUrl', 'https://music.example.com');
      useAuthStore.setState({
        user: 'alice',
        salt: 's1',
        token: 't1',
        url: 'https://subsonic.example.com',
        isAuthenticated: true,
      });

      useHoladStore.getState().connect('alice');

      // Wait for async listener registration and connect_ws_connect invoke
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('connect_ws_connect', expect.objectContaining({
          config: expect.objectContaining({
            wsUrl: 'wss://music.example.com/socket.io/connect-ws',
            roomId: 'alice',
            auth: {
              user: 'alice',
              salt: 's1',
              token: 't1',
              url: 'https://subsonic.example.com',
            },
          }),
        }));
      });
      expect(mockIo).not.toHaveBeenCalled();

      // Simulate Rust emitting connected status
      tauriListeners['connect-ws:status']?.({ payload: { status: 'connected' } });
      expect(useHoladStore.getState().connectionStatus).toBe('connected');
      expect(useHoladStore.getState().socket?.connected).toBe(true);

      // Should send NTP-light ping via connect_ws_send
      expect(mockInvoke).toHaveBeenCalledWith('connect_ws_send', expect.objectContaining({
        event: 'holad_ping',
        data: expect.objectContaining({ t0: expect.any(Number) }),
      }));

      // Simulate holad_devices
      const deviceId = useHoladStore.getState().deviceId;
      tauriListeners['connect-ws:devices']?.({
        payload: {
          activeDeviceId: 'other-device',
          devices: [
            { id: deviceId, name: 'Android', lastSeen: Date.now() },
            { id: 'other-device', name: 'Desktop', lastSeen: Date.now() },
          ],
        },
      });
      expect(useHoladStore.getState().activeDeviceId).toBe('other-device');
      expect(useHoladStore.getState().devices).toHaveLength(2);

      // Simulate holad_syncState
      const track = createMockTrack('trk-1', 'Native Song', 200);
      tauriListeners['connect-ws:sync-state']?.({
        payload: {
          roomId: 'alice',
          activeDeviceId: 'other-device',
          trackId: 'trk-1',
          currentIndex: 0,
          queue: [track],
          positionMs: 15000,
          timestamp: Date.now(),
          isPlaying: true,
        },
      });
      expect(usePlayerStore.getState().queue).toHaveLength(1);
      expect(usePlayerStore.getState().queue[0].id).toBe('trk-1');
      expect(usePlayerStore.getState().isPlaying).toBe(true);

      // Simulate holad_remoteCommand (when this device is active)
      useHoladStore.setState({ activeDeviceId: deviceId });
      usePlayerStore.setState({ isPlaying: true, isSessionHydrated: true });
      tauriListeners['connect-ws:remote-command']?.({
        payload: { type: 'pause' },
      });
      expect(usePlayerStore.getState().isPlaying).toBe(false);

      // Disconnect cleans up all Tauri event listeners and calls connect_ws_disconnect
      useHoladStore.getState().disconnect();
      expect(mockInvoke).toHaveBeenCalledWith('connect_ws_disconnect');
      expect(unlistenSpies['connect-ws:status']).toHaveBeenCalled();
      expect(unlistenSpies['connect-ws:devices']).toHaveBeenCalled();
      expect(unlistenSpies['connect-ws:sync-state']).toHaveBeenCalled();
      expect(unlistenSpies['connect-ws:remote-command']).toHaveBeenCalled();
      expect(useHoladStore.getState().socket).toBeNull();
    });

    it('uses Socket.IO when isTauri() is false', () => {
      setTauriMode(false);
      useHoladStore.getState().connect('web-room');
      expect(mockIo).toHaveBeenCalledTimes(1);
      expect(mockInvoke).not.toHaveBeenCalledWith('connect_ws_connect', expect.anything());
    });
  });

  describe('Native Queue Sync & native-queue-changed', () => {
    it('builds lightweight NativeQueueItem payloads with streamUrl and coverUrl', () => {
      const t1 = { ...createMockTrack('t1', 'One', 180), streamUrl: 'https://cdn/t1.mp3', coverArt: 'https://cdn/c1.jpg' };
      const t2 = createMockTrack('t2', 'Two', 210);

      const items = buildNativeQueueItems([t1, t2], 't2', 'file:///offline/t2.flac');
      expect(items).toEqual([
        {
          id: 't1',
          title: 'One',
          artist: 'Test Artist',
          album: 'Test Album',
          duration: 180,
          streamUrl: 'https://cdn/t1.mp3',
          isUnavailable: false,
          coverUrl: 'https://cdn/c1.jpg',
        },
        expect.objectContaining({
          id: 't2',
          title: 'Two',
          streamUrl: 'file:///offline/t2.flac',
          isUnavailable: false,
        }),
      ]);
    });

    it('includes local download file:// URI and isUnavailable flag for all queue items', () => {
      useDownloadStore.setState({
        downloads: {
          t1: {
            id: 't1',
            name: 'One',
            type: 'track',
            status: 'completed',
            progress: 100,
            path: '/storage/emulated/0/Music/one.flac',
            timestamp: Date.now(),
          },
          t2: {
            id: 't2',
            name: 'Two',
            type: 'track',
            status: 'completed',
            progress: 100,
            path: 'C:\\Music\\two.mp3',
            timestamp: Date.now(),
          },
        },
      });

      const t1 = { ...createMockTrack('t1', 'One', 180), isUnavailable: false };
      const t2 = { ...createMockTrack('t2', 'Two', 200), isUnavailable: true };
      const t3 = { ...createMockTrack('t3', 'Three', 220), streamUrl: 'https://cdn/t3.mp3' };

      const items = buildNativeQueueItems([t1, t2, t3]);
      expect(items[0].streamUrl).toBe('file:///storage/emulated/0/Music/one.flac');
      expect(items[0].isUnavailable).toBe(false);
      expect(items[1].streamUrl).toBe('file:///C:/Music/two.mp3');
      expect(items[1].isUnavailable).toBe(true);
      expect(items[2].streamUrl).toBe('https://cdn/t3.mp3');
      expect(items[2].isUnavailable).toBe(false);
      useDownloadStore.setState({ downloads: {} });
    });

    it('percent-encodes %, #, and ? in local download file:// URIs without double-encoding', () => {
      useDownloadStore.setState({
        downloads: {
          t1: {
            id: 't1',
            name: 'Special Android',
            type: 'track',
            status: 'completed',
            progress: 100,
            path: '/storage/emulated/0/Music/100% #1 song?.flac',
            timestamp: Date.now(),
          },
          t2: {
            id: 't2',
            name: 'Special Windows',
            type: 'track',
            status: 'completed',
            progress: 100,
            path: 'C:\\Music\\Track #2 50%?mix.mp3',
            timestamp: Date.now(),
          },
        },
      });

      const t1 = createMockTrack('t1', 'Special Android', 180);
      const t2 = createMockTrack('t2', 'Special Windows', 200);
      const items = buildNativeQueueItems([t1, t2]);

      expect(items[0].streamUrl).toBe('file:///storage/emulated/0/Music/100%25 %231 song%3F.flac');
      expect(items[1].streamUrl).toBe('file:///C:/Music/Track %232 50%25%3Fmix.mp3');
      useDownloadStore.setState({ downloads: {} });
    });

    it('applies native-queue-changed without triggering duplicate audio_load', () => {
      const t1 = createMockTrack('t1', 'First', 180);
      const t2 = createMockTrack('t2', 'Second', 240);
      usePlayerStore.setState({
        queue: [t1, t2],
        currentIndex: 0,
        isPlaying: true,
      });

      const prevTrackIdRef = { current: 't1' as string | null };
      const loadedNativeTrackIdRef = { current: 't1' as string | null };
      const prevIsPlayingRef = { current: true };
      const latestTrackIdRef = { current: 't1' as string | null };
      const latestPositionRef = { current: 180 };
      const mockEngine: any = {
        getActiveTrackId: vi.fn(() => 't1'),
        setCurrentTrack: vi.fn(),
        playTrack: vi.fn(),
      };

      applyNativeQueueChanged(
        {
          currentIndex: 1,
          trackId: 't2',
          isPlaying: true,
          positionSec: 12,
        },
        {
          prevTrackIdRef,
          loadedNativeTrackIdRef,
          prevIsPlayingRef,
          latestTrackIdRef,
          latestPositionRef,
          engine: mockEngine,
        }
      );

      expect(usePlayerStore.getState().currentIndex).toBe(1);
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(prevTrackIdRef.current).toBe('t2');
      expect(loadedNativeTrackIdRef.current).toBe('t2');
      expect(latestTrackIdRef.current).toBe('t2');
      expect(latestPositionRef.current).toBe(12);
      expect(mockEngine.setCurrentTrack).toHaveBeenCalledWith(t2);
      expect(mockEngine.playTrack).not.toHaveBeenCalled();
      expect(useAudioStore.getState().duration).toBe(240);
      expect(useAudioStore.getState().progress).toBe(5);
    });

    it('wraps Subsonic coverArt IDs with getCoverArtUrl while preserving http/https URLs', () => {
      useAuthStore.setState({
        user: 'alice',
        salt: 's1',
        token: 't1',
        url: 'https://subsonic.example.com',
        isAuthenticated: true,
      });

      const subsonicTrack = { ...createMockTrack('t1', 'Subsonic', 180), coverArt: 'al-42' };
      const httpTrack = { ...createMockTrack('t2', 'Http', 200), coverArt: 'http://cdn.example.com/art.jpg' };
      const httpsTrack = { ...createMockTrack('t3', 'Https', 220), coverArt: 'https://cdn.example.com/art.jpg' };

      const items = buildNativeQueueItems([subsonicTrack, httpTrack, httpsTrack]);
      expect(items[0].coverUrl).toContain('/api/cover/al-42');
      expect(items[0].coverUrl).toContain('size=300');
      expect(items[1].coverUrl).toBe('http://cdn.example.com/art.jpg');
      expect(items[2].coverUrl).toBe('https://cdn.example.com/art.jpg');
    });

    it('passes isJamFollower to audio_sync_native_queue when in a Jam room as follower', async () => {
      setTauriMode(true);
      const t1 = createMockTrack('t1', 'One', 180);
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        roomId: 'jam-room-1',
        role: 'follower',
      });

      const refs: any = {
        audioRef: { current: null },
        nextAudioRef: { current: null },
        activeDeckRef: { current: 'A' },
        crossfadeGainARef: { current: null },
        crossfadeGainBRef: { current: null },
        isCrossfadingRef: { current: false },
        crossfadeTimerRef: { current: null },
        crossfadeTargetTrackRef: { current: null },
        crossfadeNextIndexRef: { current: null },
        latestPositionRef: { current: 0 },
        latestTrackIdRef: { current: 't1' },
      };

      renderHook(() => useAudioEngine(refs, t1));

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('audio_sync_native_queue', expect.objectContaining({
          isJamFollower: true,
        }));
      });

      mockInvoke.mockClear();
      usePlayerStore.setState({ role: 'host' });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('audio_sync_native_queue', expect.objectContaining({
          isJamFollower: false,
        }));
      });

      mockInvoke.mockClear();
      usePlayerStore.setState({ role: 'follower' });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('audio_sync_native_queue', expect.objectContaining({
          isJamFollower: true,
        }));
      });

      mockInvoke.mockClear();
      usePlayerStore.setState({ role: 'cohost' });

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('audio_sync_native_queue', expect.objectContaining({
          isJamFollower: false,
        }));
      });
    });

    it('syncs sleep timer to Rust and clears UI state on native-sleep-timer-ended', async () => {
      setTauriMode(true);
      const t1 = createMockTrack('t1', 'Sleep Track', 180);
      const endTime = Date.now() + 60000;
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        isPlaying: true,
        sleepTimer: { type: 'time', endTime },
      });

      const audioRefs: [React.RefObject<HTMLAudioElement | null>, React.RefObject<HTMLAudioElement | null>] = [
        { current: null },
        { current: null },
      ];

      const { unmount } = renderHook(() => useAudioEngine(audioRefs, t1));

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('audio_set_sleep_timer', {
          mode: 'time',
          endTimeMs: endTime,
        });
        expect(tauriListeners['native-sleep-timer-ended']).toBeDefined();
      });

      act(() => {
        tauriListeners['native-sleep-timer-ended']?.({ payload: {} });
      });

      expect(usePlayerStore.getState().sleepTimer).toEqual({ type: null, endTime: null });
      expect(usePlayerStore.getState().isPlaying).toBe(false);

      unmount();
    });
  });

  describe('Audit fixes: nativeHandled, generation filtering, reconnecting & generic events', () => {
    it('TauriAudioBackend ignores track-ended when nativeHandled === true', async () => {
      setTauriMode(true);
      const backend = new TauriAudioBackend();
      const endedSpy = vi.fn();
      backend.on('ended', endedSpy);

      backend.initialize([] as any);

      await vi.waitFor(() => {
        expect(tauriListeners['track-ended']).toBeDefined();
      });

      // Emit track-ended with nativeHandled: true — must not emit 'ended'
      tauriListeners['track-ended']?.({
        payload: {
          status: 'ended',
          currentTime: 180,
          duration: 180,
          volume: 1,
          isPlaying: false,
          nativeHandled: true,
        },
      });
      expect(endedSpy).not.toHaveBeenCalled();

      // Emit normal track-ended (nativeHandled omitted/false) — should emit 'ended'
      tauriListeners['track-ended']?.({
        payload: {
          status: 'ended',
          currentTime: 180,
          duration: 180,
          volume: 1,
          isPlaying: false,
        },
      });
      expect(endedSpy).toHaveBeenCalledTimes(1);

      backend.destroy();
    });

    it('handleRemoteCommand skips nextTrack/prevTrack/seek/setIsPlaying when nativeHandled === true', () => {
      const t1 = createMockTrack('t1', 'First', 180);
      const t2 = createMockTrack('t2', 'Second', 200);
      usePlayerStore.setState({
        queue: [t1, t2],
        currentIndex: 0,
        isPlaying: true,
      });

      const nextSpy = vi.spyOn(usePlayerStore.getState(), 'nextTrack');
      const prevSpy = vi.spyOn(usePlayerStore.getState(), 'prevTrack');
      const setIsPlayingSpy = vi.spyOn(usePlayerStore.getState(), 'setIsPlaying');
      const engine = getAudioEngine();
      const seekSpy = engine ? vi.spyOn(engine, 'seek') : null;

      const ctx = {
        socket: { emit: vi.fn() } as any,
        deviceId: 'dev-1',
        roomId: 'room-1',
        activeDeviceId: 'dev-1',
        lastPausedAt: null,
      };

      handleRemoteCommand({ type: 'next', nativeHandled: true }, ctx);
      handleRemoteCommand({ type: 'prev', nativeHandled: true }, ctx);
      handleRemoteCommand({ type: 'pause', nativeHandled: true }, ctx);
      handleRemoteCommand({ type: 'play', nativeHandled: true }, ctx);
      handleRemoteCommand({ type: 'togglePlay', nativeHandled: true }, ctx);
      handleRemoteCommand({ type: 'seek', payload: 42000, nativeHandled: true }, ctx);

      expect(nextSpy).not.toHaveBeenCalled();
      expect(prevSpy).not.toHaveBeenCalled();
      expect(setIsPlayingSpy).not.toHaveBeenCalled();
      if (seekSpy) {
        expect(seekSpy).not.toHaveBeenCalled();
      }

      // Without nativeHandled, commands still execute normally
      handleRemoteCommand({ type: 'next' }, ctx);
      expect(nextSpy).toHaveBeenCalledTimes(1);

      nextSpy.mockRestore();
      prevSpy.mockRestore();
      setIsPlayingSpy.mockRestore();
      seekSpy?.mockRestore();
    });

    it('connectTransport filters stale generation status, marks hasActiveOfflinePlayback on reconnecting, and dispatches connect-ws:event', async () => {
      setTauriMode(true);
      const transport = createConnectTransport();
      const adapter = transport.connect({
        roomId: 'alice',
        deviceId: 'dev-1',
        deviceName: 'Android',
        auth: { user: 'alice', salt: 's', token: 't', url: 'https://sub.example.com' },
      });

      const connectSpy = vi.fn();
      const disconnectSpy = vi.fn();
      const statusSpy = vi.fn();
      const syncSettingsSpy = vi.fn();
      const libraryUpdatedSpy = vi.fn();
      const prefsSpy = vi.fn();

      adapter.on('connect', connectSpy);
      adapter.on('disconnect', disconnectSpy);
      adapter.on('connect_ws_status', statusSpy);
      adapter.on('holad_syncSettings', syncSettingsSpy);
      adapter.on('holad_libraryUpdated', libraryUpdatedSpy);
      adapter.on('preferencesUpdated', prefsSpy);

      await vi.waitFor(() => {
        expect(tauriListeners['connect-ws:status']).toBeDefined();
        expect(tauriListeners['connect-ws:event']).toBeDefined();
      });

      // Generation 2 connects
      tauriListeners['connect-ws:status']?.({ payload: { status: 'connected', generation: 2 } });
      expect(adapter.connected).toBe(true);
      expect(connectSpy).toHaveBeenCalledTimes(1);

      // Stale generation 1 disconnected event must be ignored
      tauriListeners['connect-ws:status']?.({ payload: { status: 'disconnected', generation: 1 } });
      expect(adapter.connected).toBe(true);
      expect(disconnectSpy).not.toHaveBeenCalled();

      // Legacy 'fallback' status must never switch Tauri to Socket.IO
      const fallbackSpy = vi.fn();
      adapter.on('connect_ws_fallback', fallbackSpy);
      tauriListeners['connect-ws:status']?.({ payload: { status: 'fallback', generation: 2 } });
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(mockIo).not.toHaveBeenCalled();

      // Active playback + active device: reconnecting after wasConnected sets hasActiveOfflinePlayback(true)
      const track = createMockTrack('t1', 'Offline Track', 180);
      usePlayerStore.setState({
        isPlaying: true,
        queue: [track],
        hasActiveOfflinePlayback: false,
      });
      useHoladStore.setState({
        deviceId: 'dev-1',
        activeDeviceId: 'dev-1',
      });

      tauriListeners['connect-ws:status']?.({ payload: { status: 'reconnecting', attempt: 1, generation: 2 } });
      expect(adapter.connected).toBe(false);
      expect(usePlayerStore.getState().hasActiveOfflinePlayback).toBe(true);
      expect(statusSpy).toHaveBeenCalledWith({ status: 'reconnecting', attempt: 1, generation: 2 });

      // Generic connect-ws:event dispatch
      tauriListeners['connect-ws:event']?.({ payload: { event: 'holad_syncSettings', data: { crossfade: 5 } } });
      tauriListeners['connect-ws:event']?.({ payload: { event: 'holad_libraryUpdated', data: { count: 10 } } });
      tauriListeners['connect-ws:event']?.({ payload: { event: 'preferencesUpdated', data: { theme: 'dark' } } });

      expect(syncSettingsSpy).toHaveBeenCalledWith({ crossfade: 5 });
      expect(libraryUpdatedSpy).toHaveBeenCalledWith({ count: 10 });
      expect(prefsSpy).toHaveBeenCalledWith({ theme: 'dark' });

      transport.disconnect();
    });

    it('subscribes to native-playback-state-changed and syncs isPlaying & progress without re-invoking audio_play/audio_pause', async () => {
      setTauriMode(true);
      const t1 = createMockTrack('t1', 'Native State Track', 200);
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        isPlaying: false,
        isSessionHydrated: true,
        playActionId: 1,
      });
      useAudioStore.setState({ duration: 200, progress: 0 });
      useHoladStore.setState({ activeDeviceId: null });

      const audioRefs: [React.RefObject<HTMLAudioElement | null>, React.RefObject<HTMLAudioElement | null>] = [
        { current: null },
        { current: null },
      ];

      const { unmount } = renderHook(() => useAudioEngine(audioRefs, t1));

      await vi.waitFor(() => {
        expect(tauriListeners['native-queue-changed']).toBeDefined();
        expect(tauriListeners['native-playback-state-changed']).toBeDefined();
      });

      // Mark t1 as already loaded in native backend
      act(() => {
        tauriListeners['native-queue-changed']?.({
          payload: { currentIndex: 0, trackId: 't1', isPlaying: false, positionSec: 0 },
        });
      });

      mockInvoke.mockClear();

      // Native playback resumes at 50s -> isPlaying=true, progress=25%
      act(() => {
        tauriListeners['native-playback-state-changed']?.({
          payload: { isPlaying: true, positionSec: 50, trackId: 't1' },
        });
      });

      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(useAudioStore.getState().progress).toBeCloseTo(25, 2);

      // Wait a tick for useEffect to run; prevIsPlayingRef was updated so audio_play must NOT be invoked
      await new Promise((r) => setTimeout(r, 20));
      const playCalls = mockInvoke.mock.calls.filter((c) => c[0] === 'audio_play');
      expect(playCalls).toHaveLength(0);

      // Native playback pauses at 100s -> isPlaying=false, progress=50%
      act(() => {
        tauriListeners['native-playback-state-changed']?.({
          payload: { isPlaying: false, positionSec: 100, trackId: 't1' },
        });
      });

      expect(usePlayerStore.getState().isPlaying).toBe(false);
      expect(useAudioStore.getState().progress).toBeCloseTo(50, 2);

      unmount();
    });

    it('handleRemoteCommand respects nativeHandled for setVolume without calling store.setVolume', () => {
      usePlayerStore.setState({ volume: 0.8 });
      const setVolumeSpy = vi.spyOn(usePlayerStore.getState(), 'setVolume');

      const ctx = {
        socket: { emit: vi.fn() } as any,
        deviceId: 'dev-1',
        roomId: 'room-1',
        activeDeviceId: 'dev-1',
        lastPausedAt: null,
      };

      handleRemoteCommand({ type: 'setVolume', payload: 0.35, nativeHandled: true }, ctx);
      expect(setVolumeSpy).not.toHaveBeenCalled();
      expect(usePlayerStore.getState().volume).toBeCloseTo(0.35, 4);

      handleRemoteCommand({ type: 'setVolume', payload: 0.6 }, ctx);
      expect(setVolumeSpy).toHaveBeenCalledWith(0.6);

      setVolumeSpy.mockRestore();
    });

    it('TauriAudioBackend markNativeVolumeHandled/consumeNativeVolumeHandled suppresses duplicate audio_set_volume', () => {
      setTauriMode(true);
      const backend = TauriAudioBackend.getInstance();
      backend.markNativeVolumeHandled(0.42);
      expect(backend.consumeNativeVolumeHandled(0.42)).toBe(true);
      // Consumed once; subsequent check returns false
      expect(backend.consumeNativeVolumeHandled(0.42)).toBe(false);

      backend.markNativeVolumeHandled(0.5);
      // Different manual value does not match and clears pending flag
      expect(backend.consumeNativeVolumeHandled(0.75)).toBe(false);
      expect(backend.consumeNativeVolumeHandled(0.5)).toBe(false);
    });

    it('applyNativeQueueChanged does not set initialPosition for paused native tracks and avoids redundant seek', async () => {
      setTauriMode(true);
      const t1 = createMockTrack('t1', 'Paused Native Track', 200);
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        isPlaying: false,
        initialPosition: 0,
        isSessionHydrated: true,
        playActionId: 0,
      });
      useAudioStore.setState({ duration: 200, progress: 0 });
      useHoladStore.setState({ activeDeviceId: null });
      localStorage.setItem('holad_track', 't1');
      localStorage.setItem('holad_time', '99');

      const audioRefs: [React.RefObject<HTMLAudioElement | null>, React.RefObject<HTMLAudioElement | null>] = [
        { current: null },
        { current: null },
      ];

      const { unmount } = renderHook(() => useAudioEngine(audioRefs, t1));

      await vi.waitFor(() => {
        expect(tauriListeners['native-queue-changed']).toBeDefined();
      });

      mockInvoke.mockClear();

      act(() => {
        tauriListeners['native-queue-changed']?.({
          payload: { currentIndex: 0, trackId: 't1', isPlaying: false, positionSec: 40 },
        });
      });

      expect(usePlayerStore.getState().initialPosition).toBe(0);
      expect(useAudioStore.getState().progress).toBeCloseTo(20, 2);

      await new Promise((r) => setTimeout(r, 20));
      const seekCalls = mockInvoke.mock.calls.filter((c) => c[0] === 'audio_seek');
      expect(seekCalls).toHaveLength(0);

      unmount();
    });

    it('bumps playActionId from 0 when native sends isPlaying=true on cold start', () => {
      const t1 = createMockTrack('t1', 'Cold Start Track', 180);
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        isPlaying: false,
        playActionId: 0,
      });

      const refs = {
        prevTrackIdRef: { current: null as string | null },
        loadedNativeTrackIdRef: { current: null as string | null },
        prevIsPlayingRef: { current: false },
        latestTrackIdRef: { current: null as string | null },
        latestPositionRef: { current: 0 },
        engine: {
          getActiveTrackId: vi.fn(() => null),
          setCurrentTrack: vi.fn(),
        } as any,
      };

      applyNativeQueueChanged(
        { currentIndex: 0, trackId: 't1', isPlaying: true, positionSec: 0 },
        refs
      );
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(usePlayerStore.getState().playActionId).toBe(1);

      // Reset to cold-start and test applyNativePlaybackStateChanged
      usePlayerStore.setState({ isPlaying: false, playActionId: 0 });
      applyNativePlaybackStateChanged(
        { isPlaying: true, positionSec: 10, trackId: 't1' },
        { prevIsPlayingRef: refs.prevIsPlayingRef, latestPositionRef: refs.latestPositionRef }
      );
      expect(usePlayerStore.getState().isPlaying).toBe(true);
      expect(usePlayerStore.getState().playActionId).toBe(1);

      // When already > 0, does not bump again
      applyNativePlaybackStateChanged(
        { isPlaying: true, positionSec: 20, trackId: 't1' },
        { prevIsPlayingRef: refs.prevIsPlayingRef, latestPositionRef: refs.latestPositionRef }
      );
      expect(usePlayerStore.getState().playActionId).toBe(1);
    });
  });
});
