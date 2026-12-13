import { describe, it, expect, beforeEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/playerStore';
import { useAudioStore } from '../../store/audioStore';
import { Track } from '../../types';

describe('queueSlice', () => {
  beforeEach(() => {
    localStorage.clear();
    useAudioStore.setState({ progress: 0, duration: 0, buffered: 0 });
    usePlayerStore.setState({
      queue: [],
      originalQueue: [],
      currentIndex: -1,
      initialPosition: 0,
      isShuffle: false,
      isPlaying: false,
    });
  });

  const mockTrack1: Track = { id: 't1', title: 'Track 1', url: 'url1', duration: 100, artist: 'a1', artistId: 'a1', album: 'al1', albumId: 'al1', artwork: '' };
  const mockTrack2: Track = { id: 't2', title: 'Track 2', url: 'url2', duration: 200, artist: 'a2', artistId: 'a2', album: 'al2', albumId: 'al2', artwork: '' };
  const mockTrack3: Track = { id: 't3', title: 'Track 3', url: 'url3', duration: 300, artist: 'a3', artistId: 'a3', album: 'al3', albumId: 'al3', artwork: '' };

  it('sets queue correctly', () => {
    usePlayerStore.getState().setQueue([mockTrack1, mockTrack2]);
    const state = usePlayerStore.getState();
    expect(state.queue.length).toBe(2);
    expect(state.originalQueue.length).toBe(2);
    expect(state.currentIndex).toBe(0);
    expect(state.isShuffle).toBe(false);
  });

  it('addToQueue appends tracks', () => {
    usePlayerStore.getState().setQueue([mockTrack1]);
    usePlayerStore.getState().addToQueue([mockTrack2]);
    
    const state = usePlayerStore.getState();
    expect(state.queue.length).toBe(2);
    expect(state.queue[1].id).toBe('t2');
  });

  it('reorders queue', () => {
    usePlayerStore.getState().setQueue([mockTrack1, mockTrack2, mockTrack3]);
    usePlayerStore.getState().reorderQueue(0, 2);
    const state = usePlayerStore.getState();
    expect(state.queue[2].id).toBe('t1');
    expect(state.queue[0].id).toBe('t2');
  });

  describe('Fisher-Yates Shuffle Logic', () => {
    it('toggles shuffle on and applies Fisher-Yates shuffle keeping current track at index 0', () => {
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);

      usePlayerStore.getState().setQueue([mockTrack1, mockTrack2, mockTrack3]);
      usePlayerStore.getState().setCurrentIndex(1); // Track 2 is currently playing

      usePlayerStore.getState().toggleShuffle();
      
      const state = usePlayerStore.getState();
      expect(state.isShuffle).toBe(true);
      expect(state.currentIndex).toBe(0); // Current track moves to 0
      expect(state.queue[0].id).toBe('t2'); // mockTrack2
      
      expect(state.originalQueue.length).toBe(3);
      
      randomSpy.mockRestore();
    });

    it('toggles shuffle off and restores original queue', () => {
      usePlayerStore.getState().setQueue([mockTrack1, mockTrack2, mockTrack3]);
      
      usePlayerStore.getState().toggleShuffle();
      usePlayerStore.getState().toggleShuffle();
      
      const state = usePlayerStore.getState();
      expect(state.isShuffle).toBe(false);
      expect(state.queue[0].id).toBe('t1');
    });
  });

  it('clearQueue resets initialPosition, audioStore progress/duration, and localStorage track/time', () => {
    localStorage.setItem('holad_track', 't1');
    localStorage.setItem('holad_time', '42');
    useAudioStore.setState({ progress: 55, duration: 200 });
    usePlayerStore.setState({
      queue: [mockTrack1, mockTrack2],
      originalQueue: [mockTrack1, mockTrack2],
      currentIndex: 0,
      initialPosition: 42000,
      isPlaying: true,
      isShuffle: true,
    });

    usePlayerStore.getState().clearQueue();

    const playerState = usePlayerStore.getState();
    const audioState = useAudioStore.getState();
    expect(playerState.queue).toEqual([]);
    expect(playerState.originalQueue).toEqual([]);
    expect(playerState.currentIndex).toBe(-1);
    expect(playerState.initialPosition).toBe(0);
    expect(playerState.isPlaying).toBe(false);
    expect(playerState.isShuffle).toBe(false);
    expect(audioState.progress).toBe(0);
    expect(audioState.duration).toBe(0);
    expect(localStorage.getItem('holad_track')).toBeNull();
    expect(localStorage.getItem('holad_time')).toBeNull();
  });

  it('setQueueAndPlay resets initialPosition to 0', () => {
    usePlayerStore.setState({ initialPosition: 35000 });

    usePlayerStore.getState().setQueueAndPlay([mockTrack1, mockTrack2], 1);

    const state = usePlayerStore.getState();
    expect(state.currentIndex).toBe(1);
    expect(state.initialPosition).toBe(0);
    expect(state.isPlaying).toBe(true);
  });
});
