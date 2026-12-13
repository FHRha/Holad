import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAudioEngine } from '../../hooks/useAudioEngine';
import { usePlayerStore } from '../../store/playerStore';
import { useAudioStore } from '../../store/audioStore';
import { useSettingsStore } from '../../store/settingsStore';
import { useDownloadStore } from '../../store/downloadStore';
import { createMockAudioElement } from '../mocks/mockAudio';
import { resetAllStores, createMockTrack } from '../helpers/testUtils';

const { getMockIsTauri, setMockIsTauri, getMockTrackSourceState, setMockTrackSourceState, mockEngine } = vi.hoisted(() => {
  let isTauriVal = false;
  let trackSourceState = {
    src: '',
    trackId: null as string | null,
    isLoading: false,
    isAvailable: true,
  };
  const engine = {
    initialize: vi.fn(),
    playTrack: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    resume: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    setVolumeMultiplier: vi.fn(),
    setPlaybackRate: vi.fn(),
    setLoop: vi.fn(),
    setSinkId: vi.fn().mockResolvedValue(undefined),
    updateSettings: vi.fn(),
    preloadNextTrack: vi.fn().mockResolvedValue(undefined),
    getDeck: vi.fn().mockReturnValue(undefined),
    getWebAudioPipeline: vi.fn().mockReturnValue(undefined),
    getBufferedPercent: vi.fn().mockReturnValue(0),
    getAnalyserNode: vi.fn().mockReturnValue(undefined),
    releaseAnalyser: vi.fn(),
    getCurrentTime: vi.fn().mockReturnValue(0),
    getDuration: vi.fn().mockReturnValue(180),
    getBufferedRanges: vi.fn().mockReturnValue([]),
    getActiveTrackId: vi.fn().mockReturnValue(null),
    getActiveDeckIndex: vi.fn().mockReturnValue(0),
    getActiveDeck: vi.fn().mockReturnValue(null),
    getState: vi.fn().mockReturnValue('paused'),
    isTransitioning: vi.fn().mockReturnValue(false),
    setDeckTrackId: vi.fn(),
    setCurrentTrack: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    destroy: vi.fn(),
  };
  return {
    getMockIsTauri: () => isTauriVal,
    setMockIsTauri: (v: boolean) => { isTauriVal = v; },
    getMockTrackSourceState: () => trackSourceState,
    setMockTrackSourceState: (s: typeof trackSourceState) => { trackSourceState = s; },
    mockEngine: engine,
  };
});

vi.mock('../../utils/platform', () => ({
  isTauri: () => getMockIsTauri(),
  isTauriDesktop: () => false,
  isTauriMobile: () => false,
  isMobilePlatform: () => false,
}));

vi.mock('../../hooks/useTrackSource', () => ({
  useTrackSource: () => getMockTrackSourceState(),
}));

vi.mock('../../hooks/useIsActiveDevice', () => ({
  useIsActiveDevice: () => true,
}));

vi.mock('../../audio/AudioEngine', () => ({
  getAudioEngine: () => mockEngine,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

describe('Batch 4: useAudioEngine queue clear, Jam follower autoplay, and track/metadata sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllStores();
    localStorage.clear();
    setMockIsTauri(false);
    setMockTrackSourceState({
      src: '',
      trackId: null,
      isLoading: false,
      isAvailable: true,
    });
    mockEngine.playTrack.mockResolvedValue(undefined);
    mockEngine.getState.mockReturnValue('paused');
    mockEngine.getActiveTrackId.mockReturnValue(null);
    useSettingsStore.setState({ audioBackend: 'web' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stops engine and resets progress/duration/prevTrackIdRef when currentTrack becomes null', () => {
    const t1 = { ...createMockTrack('t-clear', 'Clear Track', 200), streamUrl: 'https://example.com/t-clear' };
    setMockTrackSourceState({ src: t1.streamUrl, trackId: t1.id, isLoading: false, isAvailable: true });

    useAudioStore.setState({ progress: 45, duration: 200 });
    usePlayerStore.setState({
      queue: [t1],
      currentIndex: 0,
      isPlaying: true,
      isSessionHydrated: true,
      playActionId: 1,
    });

    const refs: [any, any] = [{ current: createMockAudioElement() }, { current: createMockAudioElement() }];
    const { rerender } = renderHook(
      ({ track }) => useAudioEngine(refs, track),
      { initialProps: { track: t1 as any } }
    );

    expect(mockEngine.playTrack).toHaveBeenCalledTimes(1);

    // Clear queue -> currentTrack becomes null
    act(() => {
      usePlayerStore.setState({ queue: [], currentIndex: -1, isPlaying: false });
      useAudioStore.setState({ progress: 45, duration: 200 });
      rerender({ track: null });
    });

    expect(mockEngine.pause).toHaveBeenCalled();
    expect(mockEngine.setDeckTrackId).toHaveBeenCalledWith(0, null);
    expect(mockEngine.setDeckTrackId).toHaveBeenCalledWith(1, null);
    expect(mockEngine.setCurrentTrack).toHaveBeenCalledWith(null);
    expect(useAudioStore.getState().progress).toBe(0);
    expect(useAudioStore.getState().duration).toBe(0);

    // Re-adding the same track ID should trigger playTrack again (proving prevTrackIdRef was reset)
    mockEngine.playTrack.mockClear();
    act(() => {
      usePlayerStore.setState({ queue: [t1], currentIndex: 0, isPlaying: true, playActionId: 2 });
      rerender({ track: t1 });
    });

    expect(mockEngine.playTrack).toHaveBeenCalledTimes(1);
  });

  it('auto-starts playback for Jam follower when a track arrives after an empty queue (playActionId === 0)', () => {
    const t1 = { ...createMockTrack('jam-1', 'Jam Song', 180), streamUrl: 'https://example.com/jam-1' };
    setMockTrackSourceState({ src: t1.streamUrl, trackId: t1.id, isLoading: false, isAvailable: true });

    usePlayerStore.setState({
      roomId: 'room-123',
      role: 'listener',
      queue: [],
      currentIndex: -1,
      isPlaying: false,
      playActionId: 0,
      isSessionHydrated: true,
    });

    const refs: [any, any] = [{ current: createMockAudioElement() }, { current: createMockAudioElement() }];
    const { rerender } = renderHook(
      ({ track }) => useAudioEngine(refs, track),
      { initialProps: { track: null as any } }
    );

    mockEngine.playTrack.mockClear();

    act(() => {
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        isPlaying: true,
        playActionId: 0,
      });
      rerender({ track: t1 });
    });

    expect(mockEngine.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'jam-1', streamUrl: t1.streamUrl }),
      expect.any(Object)
    );
  });

  it('pauses previous track even on native audio while new track source is loading', () => {
    setMockIsTauri(true);
    useSettingsStore.setState({ audioBackend: 'native' });

    const t1 = { ...createMockTrack('nat-1', 'Native 1', 200), streamUrl: 'https://example.com/nat-1' };
    const t2 = { ...createMockTrack('nat-2', 'Native 2', 200), streamUrl: 'https://example.com/nat-2' };

    // Mark t2 as having a local download so native audio waits for useTrackSource instead of direct stream URL
    useDownloadStore.setState({
      downloads: {
        'nat-2': { trackId: 'nat-2', path: '/downloads/nat-2.mp3', status: 'completed' } as any,
      },
    });

    setMockTrackSourceState({ src: t1.streamUrl, trackId: t1.id, isLoading: false, isAvailable: true });
    usePlayerStore.setState({
      queue: [t1, t2],
      currentIndex: 0,
      isPlaying: true,
      playActionId: 1,
      isSessionHydrated: true,
    });

    const refs: [any, any] = [{ current: createMockAudioElement() }, { current: createMockAudioElement() }];
    const { rerender } = renderHook(
      ({ track }) => useAudioEngine(refs, track),
      { initialProps: { track: t1 as any } }
    );

    mockEngine.pause.mockClear();

    // Switch to t2 while srcLoading is true and srcTrackId is still t1
    setMockTrackSourceState({ src: t1.streamUrl, trackId: t1.id, isLoading: true, isAvailable: true });
    act(() => {
      usePlayerStore.setState({ currentIndex: 1, isPlaying: true, playActionId: 2 });
      rerender({ track: t2 });
    });

    expect(mockEngine.pause).toHaveBeenCalled();
  });

  it('resets prevTrackIdRef and pauses engine on non-NotAllowedError playTrack failure so retry is not blocked', async () => {
    const t1 = { ...createMockTrack('err-1', 'Err Track', 200), streamUrl: 'https://example.com/err-1' };
    setMockTrackSourceState({ src: t1.streamUrl, trackId: t1.id, isLoading: false, isAvailable: true });
    mockEngine.playTrack.mockRejectedValueOnce(new Error('Network decode error'));

    usePlayerStore.setState({
      queue: [t1],
      currentIndex: 0,
      isPlaying: true,
      playActionId: 1,
      isSessionHydrated: true,
    });

    const refs: [any, any] = [{ current: createMockAudioElement() }, { current: createMockAudioElement() }];
    const { rerender } = renderHook(
      ({ track }) => useAudioEngine(refs, track),
      { initialProps: { track: t1 as any } }
    );

    // Flush rejected promise microtask
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockEngine.pause).toHaveBeenCalled();

    // Retry for the same track (e.g. playActionId incremented or source refreshed) should not be blocked
    mockEngine.playTrack.mockResolvedValueOnce(undefined);
    act(() => {
      usePlayerStore.setState({ playActionId: 2 });
      rerender({ track: { ...t1 } });
    });

    expect(mockEngine.playTrack).toHaveBeenCalledTimes(2);
  });

  it('initializes AudioEngine when audio refs mount after initial empty queue (standalone share links) and plays track 2+', () => {
    const t1 = { ...createMockTrack('share-1', 'Share Track 1', 180), streamUrl: 'https://example.com/share-1' };
    const t2 = { ...createMockTrack('share-2', 'Share Track 2', 190), streamUrl: 'https://example.com/share-2' };

    setMockTrackSourceState({ src: '', trackId: undefined, isLoading: false, isAvailable: false });
    usePlayerStore.setState({
      queue: [],
      currentIndex: -1,
      isPlaying: false,
      playActionId: 0,
      isSessionHydrated: false,
    });

    // Initially BottomPlayer returns null while JamLayout fetches album, so audioRefs are null
    const refs: [any, any] = [{ current: null }, { current: null }];
    const { rerender } = renderHook(
      ({ track }) => useAudioEngine(refs, track),
      { initialProps: { track: undefined as any } }
    );

    expect(mockEngine.initialize).not.toHaveBeenCalled();

    // Album arrives: BottomPlayer renders <audio> elements and currentTrack becomes t1 (paused)
    const el0 = createMockAudioElement();
    const el1 = createMockAudioElement();
    refs[0].current = el0;
    refs[1].current = el1;
    setMockTrackSourceState({ src: t1.streamUrl, trackId: t1.id, isLoading: false, isAvailable: true });

    act(() => {
      usePlayerStore.setState({
        queue: [t1, t2],
        currentIndex: 0,
        isPlaying: false,
        isSessionHydrated: true,
      });
      rerender({ track: t1 });
    });

    expect(mockEngine.initialize).toHaveBeenCalledWith([el0, el1]);

    // User clicks Play on track 1
    act(() => {
      usePlayerStore.setState({ isPlaying: true, playActionId: 1 });
      rerender({ track: t1 });
    });

    // Switch to track 2 while playing -> must call playTrack for track 2
    mockEngine.playTrack.mockClear();
    setMockTrackSourceState({ src: t2.streamUrl, trackId: t2.id, isLoading: false, isAvailable: true });
    act(() => {
      usePlayerStore.setState({ currentIndex: 1, isPlaying: true, playActionId: 2 });
      rerender({ track: t2 });
    });

    expect(mockEngine.playTrack).toHaveBeenCalledWith(t2, expect.objectContaining({ startTime: 0 }));
  });
});
