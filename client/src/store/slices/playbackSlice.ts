import type { StateCreator } from 'zustand';
import type { PlayerState } from '../playerStore';
import { useHoladStore } from '../holadStore';
import { flushPendingQueueSync } from './queueSlice';
import { isClientOffline } from '../../utils/networkStatus';

export interface PlaybackSlice {
  isPlaying: boolean;
  volume: number;
  mobileVolume: number;
  volumeMultiplier: number;
  initialPosition: number;
  repeatMode: 'none' | 'all' | 'one';
  playbackRate: number;
  sleepTimer: { type: 'time' | 'track_end' | null, endTime: number | null };
  isSessionHydrated: boolean;
  hasActiveOfflinePlayback: boolean;
  setIsPlaying: (isPlaying: boolean) => void;
  setVolume: (volume: number) => void;
  setMobileVolume: (mobileVolume: number) => void;
  setVolumeMultiplier: (volumeMultiplier: number) => void;
  setInitialPosition: (position: number) => void;
  setRepeatMode: (mode: 'none' | 'all' | 'one') => void;
  cycleRepeatMode: () => void;
  cyclePlaybackRate: () => void;
  setSleepTimer: (minutes: number | 'track_end' | null) => void;
  setIsSessionHydrated: (val: boolean) => void;
  setHasActiveOfflinePlayback: (val: boolean) => void;
}

export const createPlaybackSlice: StateCreator<
  PlayerState,
  [],
  [],
  PlaybackSlice
> = (set) => ({
  isPlaying: false,
  volume: 0.5,
  mobileVolume: 1.0,
  volumeMultiplier: 1.0,
  initialPosition: 0,
  repeatMode: 'none',
  playbackRate: 1,
  sleepTimer: { type: null, endTime: null },
  isSessionHydrated: false,
  hasActiveOfflinePlayback: false,
  setIsSessionHydrated: (isSessionHydrated) => set({ isSessionHydrated }),
  setHasActiveOfflinePlayback: (hasActiveOfflinePlayback) => {
    try {
      if (hasActiveOfflinePlayback) {
        localStorage.setItem('holad_pending_offline_playback', 'true');
      } else {
        localStorage.removeItem('holad_pending_offline_playback');
      }
    } catch {}
    set({ hasActiveOfflinePlayback });
  },
  setIsPlaying: (isPlaying) => {
    const store = useHoladStore.getState();
    const isRemote = (
      store.connectionStatus === 'connected' &&
      Boolean(store.socket?.connected) &&
      store.roomId !== null &&
      store.activeDeviceId !== null &&
      store.activeDeviceId !== store.deviceId
    );
    if (isRemote) {
      store.sendRemoteCommand(isPlaying ? 'play' : 'pause');
      return;
    }
    if (!isPlaying) {
      flushPendingQueueSync();
    }
    const isDisconnectedActive =
      store.roomId !== null &&
      !store.socket?.connected &&
      (store.activeDeviceId === null || store.activeDeviceId === store.deviceId);
    const offline = isClientOffline() || isDisconnectedActive;
    if (offline) {
      try {
        localStorage.setItem('holad_pending_offline_playback', 'true');
      } catch {}
    }
    set((s) => ({
      isPlaying,
      playActionId: isPlaying ? s.playActionId + 1 : s.playActionId,
      hasActiveOfflinePlayback: offline ? true : s.hasActiveOfflinePlayback,
    }));
  },
  setVolume: (volume) => set({ volume }),
  setMobileVolume: (mobileVolume) => set({ mobileVolume }),
  setVolumeMultiplier: (volumeMultiplier) => set({ volumeMultiplier }),
  setInitialPosition: (initialPosition) => set({ initialPosition }),
  setRepeatMode: (repeatMode) => set({ repeatMode }),
  cycleRepeatMode: () => set((state) => {
    const modes: ('none' | 'all' | 'one')[] = ['none', 'all', 'one'];
    const currentIndex = modes.indexOf(state.repeatMode);
    return { repeatMode: modes[(currentIndex + 1) % modes.length] };
  }),
  cyclePlaybackRate: () => set((state) => {
    const rates = [0.5, 1, 1.25, 1.5, 2];
    const currentIndex = rates.indexOf(state.playbackRate);
    const nextIndex = currentIndex === -1 ? 1 : (currentIndex + 1) % rates.length;
    return { playbackRate: rates[nextIndex] };
  }),
  setSleepTimer: (value) => set(() => {
    if (value === null) return { sleepTimer: { type: null, endTime: null } };
    if (value === 'track_end') return { sleepTimer: { type: 'track_end', endTime: null } };
    return { sleepTimer: { type: 'time', endTime: Date.now() + value * 60000 } };
  }),
});
