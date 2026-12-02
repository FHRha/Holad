import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { AudioEngine } from '../../audio/AudioEngine';
import { TauriAudioBackend } from '../../audio/TauriAudioBackend';
import { useAudioEngine } from '../../hooks/useAudioEngine';
import { usePlayerStore } from '../../store/playerStore';
import { useSettingsStore } from '../../store/settingsStore';
import { useAudioStore } from '../../store/audioStore';
import { createMockAudioElement } from '../mocks/mockAudio';
import { resetAllStores, createMockTrack } from '../helpers/testUtils';

const tauriListenCallbacks = new Map<string, (event: any) => void>();
const mockInvoke = vi.fn().mockResolvedValue({
  status: 'playing',
  currentTime: 0,
  duration: 200,
  volume: 1,
  isPlaying: true,
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: any[]) => mockInvoke(...args),
  Channel: class {
    onmessage: any = null;
  },
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn((event: string, cb: (e: any) => void) => {
    tauriListenCallbacks.set(event, cb);
    return Promise.resolve(() => {
      tauriListenCallbacks.delete(event);
    });
  }),
}));

describe('Stage 3: Audio Engine & Hook Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllStores();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. AudioEngine setCurrentTrack, resume(), and NotAllowedError', () => {
    it('setCurrentTrack preserves streamUrl/src and resume() loads track instead of empty URL', async () => {
      const el0 = createMockAudioElement();
      const el1 = createMockAudioElement();
      const engine = new AudioEngine([el0, el1]);

      const track = {
        id: 't-1',
        title: 'Track 1',
        duration: 180,
        streamUrl: 'https://example.com/stream/t-1',
      };

      engine.setCurrentTrack(track);
      // Simulate setDeckTrackId called afterwards with same ID
      engine.setDeckTrackId(0, 't-1');
      expect(engine.getCurrentTrack()?.streamUrl).toBe('https://example.com/stream/t-1');

      // Simulate silentWav unlock src on deck element
      el0.src = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
      const playTrackSpy = vi.spyOn(engine, 'playTrack');

      await engine.resume();
      expect(playTrackSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: 't-1', streamUrl: 'https://example.com/stream/t-1' }),
        expect.objectContaining({ immediate: true })
      );

      engine.destroy();
    });

    it('resume() does not call playTrack with empty URL when track has no streamUrl/src', async () => {
      const el0 = createMockAudioElement();
      const el1 = createMockAudioElement();
      const engine = new AudioEngine([el0, el1]);

      el0.src = '';
      el0.paused = true;
      engine.setCurrentTrack({ id: 't-no-url', title: 'No URL' });
      const playTrackSpy = vi.spyOn(engine, 'playTrack');

      await engine.resume();
      expect(playTrackSpy).not.toHaveBeenCalled();
      expect((engine as any).isPlaying).toBe(false);

      engine.destroy();
    });

    it('resume() emits pause and resets isPlaying on NotAllowedError', async () => {
      const el0 = createMockAudioElement();
      const el1 = createMockAudioElement();
      const engine = new AudioEngine([el0, el1]);

      el0.src = 'https://example.com/stream/t-1';
      const notAllowed = new Error('Playback blocked');
      notAllowed.name = 'NotAllowedError';
      vi.spyOn(el0, 'play').mockRejectedValueOnce(notAllowed);

      const stateListener = vi.fn();
      const pauseListener = vi.fn();
      engine.on('statechange', stateListener);
      engine.on('pause', pauseListener);

      await expect(engine.resume()).rejects.toThrow('Playback blocked');
      expect(stateListener).toHaveBeenCalledWith('paused');
      expect(pauseListener).toHaveBeenCalled();

      engine.destroy();
    });
  });

  describe('2. TauriAudioBackend pause token cancellation, track-ended, and background gapless', () => {
    it('pause() increments playToken so in-flight playTrack does not call audio_load or resume', async () => {
      const backend = TauriAudioBackend.getInstance();
      let resolveInvoke!: (v: any) => void;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'audio_crossfade') {
          return new Promise((res) => {
            resolveInvoke = res;
          });
        }
        return Promise.resolve({ status: 'paused', currentTime: 0, duration: 100, isPlaying: false });
      });

      backend.updateSettings({ isCrossfadeEnabled: true, crossfadeDuration: 2, isGaplessEnabled: false });

      const playPromise = backend.playTrack(
        { id: 't-inflight', streamUrl: 'https://example.com/t-inflight', duration: 200 },
        { startTime: 10, autoplay: true, crossfade: true }
      );

      // Pause immediately while audio_crossfade is in-flight
      backend.pause();
      expect(backend.isTransitioning()).toBe(false);
      expect(backend.getState()).toBe('paused');
      expect(backend.getCurrentTime()).toBe(10);

      // Resolve in-flight invoke
      resolveInvoke({ status: 'playing', currentTime: 10, duration: 200, isPlaying: true });
      await playPromise;

      // Should remain paused and not call audio_load or audio_seek
      expect(backend.getState()).toBe('paused');
      expect(mockInvoke).not.toHaveBeenCalledWith('audio_load', expect.anything());
      expect(mockInvoke).not.toHaveBeenCalledWith('audio_seek', expect.anything());
    });

    it('track-ended with status="ended" is NOT dropped when currentTime < duration - 2.5 (VBR mismatch)', async () => {
      const backend = TauriAudioBackend.getInstance();
      mockInvoke.mockResolvedValue({
        status: 'playing',
        currentTime: 0,
        duration: 200,
        volume: 1,
        isPlaying: true,
      });

      usePlayerStore.setState({ isPlaying: true, playActionId: 1 });
      await backend.playTrack(
        { id: 't-vbr', streamUrl: 'https://example.com/t-vbr', duration: 200 },
        { autoplay: true }
      );

      const endedListener = vi.fn();
      backend.on('ended', endedListener);

      // Simulate timeupdate at 185s (more than 2.5s before 200s reported duration)
      const timeCb = tauriListenCallbacks.get('timeupdate');
      timeCb?.({ payload: { status: 'playing', currentTime: 185, duration: 200, isPlaying: true } });

      const endedCb = tauriListenCallbacks.get('track-ended');
      endedCb?.({
        payload: {
          status: 'ended',
          currentTime: 185,
          duration: 200,
          isPlaying: false,
          url: 'https://example.com/t-vbr',
          generation: 42,
        },
      });

      expect(endedListener).toHaveBeenCalledWith('t-vbr');
      backend.off('ended', endedListener);
    });

    it('checkPreloadAndGapless queues gapless track when document.hidden is true even if preloadMode is disabled', async () => {
      const backend = TauriAudioBackend.getInstance();
      const t1 = createMockTrack('bg-1', 'BG 1', 200);
      const t2 = createMockTrack('bg-2', 'BG 2', 200);
      (t1 as any).streamUrl = 'https://example.com/bg-1';
      (t2 as any).streamUrl = 'https://example.com/bg-2';

      usePlayerStore.setState({
        queue: [t1, t2],
        currentIndex: 0,
        isPlaying: true,
        playActionId: 1,
      });
      useSettingsStore.setState({
        preloadMode: 'disabled',
        preloadNextTrack: false,
        isGaplessEnabled: false,
        isCrossfadeEnabled: false,
      });
      backend.updateSettings({
        isCrossfadeEnabled: false,
        crossfadeDuration: 0,
        isGaplessEnabled: false,
        preloadNextTrack: false,
      });

      mockInvoke.mockResolvedValue({
        status: 'playing',
        currentTime: 190,
        duration: 200,
        volume: 1,
        isPlaying: true,
      });

      await backend.playTrack(t1, { autoplay: true });

      const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      const timeCb = tauriListenCallbacks.get('timeupdate');
      timeCb?.({ payload: { status: 'playing', currentTime: 190, duration: 200, isPlaying: true } });

      // Wait for async preloadNextTrack + queueGaplessTrack
      await new Promise((r) => setTimeout(r, 20));

      expect(mockInvoke).toHaveBeenCalledWith('audio_preload', { url: 'https://example.com/bg-2' });
      expect(mockInvoke).toHaveBeenCalledWith('audio_queue_gapless', { url: 'https://example.com/bg-2' });

      hiddenSpy.mockRestore();
    });
  });

  describe('3. useAudioEngine holad_time poisoning prevention on track skip', () => {
    it('does not write old track timestamp under new track ID in localStorage.holad_time on skip', async () => {
      const el0 = createMockAudioElement();
      const el1 = createMockAudioElement();
      const engine = AudioEngine.getInstance();
      engine.initialize([el0, el1]);

      const t1 = { ...createMockTrack('skip-1', 'Skip 1', 200), streamUrl: 'https://example.com/skip-1' };
      const t2 = { ...createMockTrack('skip-2', 'Skip 2', 200), streamUrl: 'https://example.com/skip-2' };

      // Simulate old track playing at 142s
      el0.currentTime = 142;
      engine.setCurrentTrack(t1);
      useAudioStore.setState({ duration: 200, progress: 71 });
      usePlayerStore.setState({
        queue: [t1, t2],
        currentIndex: 0,
        isPlaying: true,
        isSessionHydrated: true,
        playActionId: 1,
      });

      const ref0 = { current: el0 };
      const ref1 = { current: el1 };

      const { rerender } = renderHook(
        ({ track }) => useAudioEngine([ref0, ref1], track),
        { initialProps: { track: t1 } }
      );

      // Skip to t2 while engine's getCurrentTime() still returns 142s from t1
      act(() => {
        usePlayerStore.setState({ currentIndex: 1 });
        rerender({ track: t2 });
      });

      expect(localStorage.getItem('holad_track')).toBe('skip-2');
      expect(localStorage.getItem('holad_time')).toBe('0');

      engine.destroy();
    });

    it('does not roll back audio position to stale localStorage.holad_time when pausing', async () => {
      const el0 = createMockAudioElement();
      const el1 = createMockAudioElement();
      const engine = AudioEngine.getInstance();
      engine.initialize([el0, el1]);

      const t1 = { ...createMockTrack('pause-1', 'Pause 1', 200), streamUrl: 'https://example.com/pause-1' };

      // Simulate stale throttled localStorage value from earlier in playback
      localStorage.setItem('holad_track', 'pause-1');
      localStorage.setItem('holad_time', '25');

      // Playback is currently at 60s (30% of 200s)
      el0.currentTime = 60;
      engine.setCurrentTrack(t1);
      engine.setDeckTrackId(0, 'pause-1');
      useAudioStore.setState({ duration: 200, progress: 30 });
      usePlayerStore.setState({
        queue: [t1],
        currentIndex: 0,
        isPlaying: true,
        isSessionHydrated: true,
        playActionId: 1,
        initialPosition: 0,
      });

      const deck = (engine as any).getActiveDeck();
      const seekSpy = deck ? vi.spyOn(deck, 'seek') : null;

      const ref0 = { current: el0 };
      const ref1 = { current: el1 };

      renderHook(() => useAudioEngine([ref0, ref1], t1));

      // Pause playback while localStorage still has stale 25s
      act(() => {
        usePlayerStore.setState({ isPlaying: false });
      });

      if (seekSpy) {
        expect(seekSpy).not.toHaveBeenCalledWith(25, expect.anything());
      }
      expect(useAudioStore.getState().progress).toBe(30);
      expect(localStorage.getItem('holad_time')).not.toBe('25');

      engine.destroy();
    });
  });
});
