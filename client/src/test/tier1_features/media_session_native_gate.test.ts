import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { usePlayerStore } from '../../store/playerStore';
import { useSettingsStore } from '../../store/settingsStore';
import { useAudioStore } from '../../store/audioStore';
import { createMockTrack, resetAllStores } from '../helpers/testUtils';

const invokeMock = vi.fn().mockResolvedValue(undefined);
const listenMock = vi.fn().mockResolvedValue(() => {});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: any[]) => invokeMock(...args),
  Channel: class MockChannel {
    onmessage: ((data: any) => void) | null = null;
  },
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: any[]) => listenMock(...args),
}));

import { useMediaSession } from '../../hooks/useMediaSession';

function setTauriMode(enabled: boolean) {
  if (enabled) {
    (window as any).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as any).__TAURI_INTERNALS__;
  }
}

describe('useMediaSession native Rust mode gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllStores();
    setTauriMode(true);
  });

  afterEach(() => {
    cleanup();
    setTauriMode(false);
  });

  it('skips native metadata, playbackState, stop, and mediaAction listener when audioBackend !== web', async () => {
    const t1 = createMockTrack('t1', 'Native Song', 200);
    useSettingsStore.setState({ audioBackend: 'native' });
    usePlayerStore.setState({
      queue: [t1],
      currentIndex: 0,
      isPlaying: true,
    });
    useAudioStore.setState({ duration: 200, progress: 25 });

    const { unmount } = renderHook(() => useMediaSession());

    await Promise.resolve();
    await Promise.resolve();

    const forbiddenInvokes = invokeMock.mock.calls.filter(([cmd]) =>
      [
        'plugin:mediaSession|setMetadata',
        'plugin:mediaSession|setPlaybackState',
        'plugin:mediaSession|stop',
        'desktop_media_set_metadata',
        'desktop_media_set_state',
        'plugin:mediaSession|registerMediaListener',
        'plugin:mediaSession|registerListener',
      ].includes(cmd)
    );
    expect(forbiddenInvokes).toHaveLength(0);
    expect(listenMock).not.toHaveBeenCalled();

    unmount();
  });

  it('registers desktop media metadata/state when audioBackend === web in Tauri', async () => {
    const t1 = createMockTrack('t1', 'Web Song', 200);
    useSettingsStore.setState({ audioBackend: 'web' });
    usePlayerStore.setState({
      queue: [t1],
      currentIndex: 0,
      isPlaying: true,
    });
    useAudioStore.setState({ duration: 200, progress: 25 });

    const { unmount } = renderHook(() => useMediaSession());

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'desktop_media_set_metadata',
        expect.objectContaining({ title: 'Web Song' })
      );
      expect(listenMock).toHaveBeenCalledWith('mediaAction', expect.any(Function));
    });

    unmount();
  });
});
