import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/playerStore';
import { useHoladStore } from '../../store/holadStore';
import { useAudioStore } from '../../store/audioStore';
import { setupPlaybackSubscriptions, cleanupPlaybackSubscriptions } from '../../connect/playbackSyncService';
import { applyServerPlaybackState } from '../../hooks/useAppInitialization';
import { getAudioEngine } from '../../audio/AudioEngine';
import type { Track } from '../../types';

vi.mock('../../audio/AudioEngine', () => {
  const mockEngine = {
    getCurrentTime: vi.fn(() => 42.5),
    pause: vi.fn(),
    resume: vi.fn(),
  };
  return {
    getAudioEngine: vi.fn(() => mockEngine),
  };
});

describe('Stage 4: SSOT Skip Echo, Stale Socket & Hydration Playback Protection', () => {
  const track1: Track = {
    id: 'track-1',
    title: 'Track One',
    artist: 'Artist A',
    duration: 200,
  };
  const track2: Track = {
    id: 'track-2',
    title: 'Track Two',
    artist: 'Artist B',
    duration: 180,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    cleanupPlaybackSubscriptions();
    localStorage.clear();

    usePlayerStore.setState({
      queue: [track1, track2],
      originalQueue: [track1, track2],
      currentIndex: 0,
      isPlaying: true,
      initialPosition: 0,
      playActionId: 1,
      isSessionHydrated: true,
      hasActiveOfflinePlayback: false,
      playbackUpdatedAt: 0,
    });

    useAudioStore.setState({
      progress: 25,
      duration: 200,
      isSeeking: false,
    });

    useHoladStore.setState({
      socket: null,
      deviceId: 'dev-active-1',
      roomId: null,
      activeDeviceId: null,
      connectionStatus: 'disconnected',
      snapshot: null,
      isApplyingRemoteState: false,
    });
  });

  afterEach(() => {
    cleanupPlaybackSubscriptions();
  });

  it('1. playbackSyncService sends 0 (initialPosition) instead of previous track engine.getCurrentTime() on track skip', () => {
    const emitSpy = vi.fn();
    const mockSocket = {
      connected: true,
      emit: emitSpy,
      on: vi.fn(),
    };

    useHoladStore.setState({
      socket: mockSocket as any,
      deviceId: 'dev-active-1',
      roomId: 'room-1',
      activeDeviceId: 'dev-active-1',
      connectionStatus: 'connected',
    });

    setupPlaybackSubscriptions();

    // Engine still reports 42.5s from previous track
    const engine = getAudioEngine() as any;
    engine.getCurrentTime.mockReturnValue(42.5);

    // User manually skips to track 2 (initialPosition = 0)
    usePlayerStore.setState({
      currentIndex: 1,
      initialPosition: 0,
      playbackUpdatedAt: Date.now(),
    });

    const updateSnapshotCall = emitSpy.mock.calls.find(
      (call: any[]) => call[0] === 'holad_updateSnapshot'
    );
    const updateStateCall = emitSpy.mock.calls.find(
      (call: any[]) => call[0] === 'holad_updateState'
    );

    expect(updateSnapshotCall).toBeDefined();
    expect(updateSnapshotCall![1].positionMs).toBe(0);
    expect(updateSnapshotCall![1].trackId).toBe('track-2');

    expect(updateStateCall).toBeDefined();
    expect(updateStateCall![1].positionMs).toBe(0);
    expect(updateStateCall![1].currentTime).toBe(0);
  });

  it('2. applyServerPlaybackState does not pause active user playback (playActionId > 0 && isPlaying)', () => {
    const engine = getAudioEngine() as any;
    usePlayerStore.setState({
      queue: [track2],
      originalQueue: [track2],
      currentIndex: 0,
      isPlaying: true,
      playActionId: 2,
      initialPosition: 0,
      isSessionHydrated: true,
    });

    applyServerPlaybackState(
      {
        song_id: 'track-1',
        current_index: 0,
        position: 55,
        queue: [track1],
        updated_at: Date.now() - 5000,
      },
      usePlayerStore.getState()
    );

    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(usePlayerStore.getState().queue[0].id).toBe('track-2');
    expect(engine.pause).not.toHaveBeenCalled();
  });

  it('3. setIsPlaying does not swallow local button tap when connectionStatus is connected but socket is disconnected', () => {
    const sendRemoteCommandSpy = vi.spyOn(useHoladStore.getState(), 'sendRemoteCommand');
    useHoladStore.setState({
      roomId: 'active-room',
      activeDeviceId: 'other-device-id',
      connectionStatus: 'connected',
      socket: { connected: false, emit: vi.fn() } as any,
    });
    usePlayerStore.setState({ isPlaying: false, playActionId: 0 });

    usePlayerStore.getState().setIsPlaying(true);

    expect(sendRemoteCommandSpy).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(usePlayerStore.getState().playActionId).toBe(1);
  });
});
