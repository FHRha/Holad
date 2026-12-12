import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AudioEngine } from '../audio/AudioEngine';
import { TauriAudioBackend } from '../audio/TauriAudioBackend';
import { useSettingsStore } from '../store/settingsStore';

describe('Wave 3 Audio Fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('AudioEngine.resume() preserves playback position when needsTrackLoad is true', () => {
    it('passes getCurrentTime() as startTime to playTrack when deck needs reload', async () => {
      const engine = AudioEngine.getInstance() as any;
      const activeDeck = engine.getActiveDeck();

      // Simulate empty src so needsTrackLoad is true
      activeDeck.element.removeAttribute('src');
      activeDeck.element.src = '';

      const track = { id: 'track-1', streamUrl: 'https://example.com/track-1.mp3', duration: 200 };
      engine.currentTrack = track;
      engine.preparingStartPosition = 0;

      vi.spyOn(engine, 'getCurrentTime').mockReturnValue(42.5);
      const playTrackSpy = vi.spyOn(engine, 'playTrack').mockImplementation(async () => {
        // Simulate playTrack finally block resetting preparingStartPosition
        engine.preparingStartPosition = 0;
      });

      await engine.resume();

      expect(playTrackSpy).toHaveBeenCalledTimes(1);
      expect(playTrackSpy).toHaveBeenCalledWith(track, {
        startTime: 42.5,
        immediate: true,
      });
    });

    it('falls back to preparingStartPosition when getCurrentTime() is 0', async () => {
      const engine = AudioEngine.getInstance() as any;
      const activeDeck = engine.getActiveDeck();

      activeDeck.element.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

      const track = { id: 'track-2', streamUrl: 'https://example.com/track-2.mp3', duration: 180 };
      engine.currentTrack = track;
      engine.preparingStartPosition = 18.25;

      vi.spyOn(engine, 'getCurrentTime').mockReturnValue(0);
      const playTrackSpy = vi.spyOn(engine, 'playTrack').mockImplementation(async () => {
        engine.preparingStartPosition = 0;
      });

      await engine.resume();

      expect(playTrackSpy).toHaveBeenCalledTimes(1);
      expect(playTrackSpy).toHaveBeenCalledWith(track, {
        startTime: 18.25,
        immediate: true,
      });
    });
  });

  describe('TauriAudioBackend.canPreloadOnCurrentNetwork()', () => {
    const originalConnection = (navigator as any).connection;

    afterEach(() => {
      Object.defineProperty(navigator, 'connection', {
        value: originalConnection,
        configurable: true,
        writable: true,
      });
    });

    const setConnection = (conn: any) => {
      Object.defineProperty(navigator, 'connection', {
        value: conn,
        configurable: true,
        writable: true,
      });
    };

    it('blocks preload under wifi_only when effectiveType is slow-2g, 2g, 3g, or 4g', () => {
      const backend = TauriAudioBackend.getInstance() as any;
      useSettingsStore.setState({ preloadMode: 'wifi_only' });

      for (const effectiveType of ['slow-2g', '2g', '3g', '4g']) {
        setConnection({ effectiveType });
        expect(backend.canPreloadOnCurrentNetwork()).toBe(false);
      }
    });

    it('blocks preload under wifi_only when type is cellular or saveData is true', () => {
      const backend = TauriAudioBackend.getInstance() as any;
      useSettingsStore.setState({ preloadMode: 'wifi_only' });

      setConnection({ type: 'cellular' });
      expect(backend.canPreloadOnCurrentNetwork()).toBe(false);

      setConnection({ type: 'wifi', saveData: true });
      expect(backend.canPreloadOnCurrentNetwork()).toBe(false);
    });

    it('allows preload under wifi_only on non-cellular wifi without saveData', () => {
      const backend = TauriAudioBackend.getInstance() as any;
      useSettingsStore.setState({ preloadMode: 'wifi_only' });

      setConnection({ type: 'wifi', saveData: false });
      expect(backend.canPreloadOnCurrentNetwork()).toBe(true);
    });

    it('respects always and disabled preloadMode settings', () => {
      const backend = TauriAudioBackend.getInstance() as any;

      useSettingsStore.setState({ preloadMode: 'always' });
      setConnection({ type: 'cellular', effectiveType: '4g', saveData: true });
      expect(backend.canPreloadOnCurrentNetwork()).toBe(true);

      useSettingsStore.setState({ preloadMode: 'disabled' });
      setConnection({ type: 'wifi' });
      expect(backend.canPreloadOnCurrentNetwork()).toBe(false);
    });
  });
});
