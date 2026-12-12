import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createPlaybackSlice } from './slices/playbackSlice';
import type { PlaybackSlice } from './slices/playbackSlice';
import { createQueueSlice } from './slices/queueSlice';
import type { QueueSlice } from './slices/queueSlice';
import { createJamSlice } from './slices/jamSlice';
import type { JamSlice } from './slices/jamSlice';
import { createSocialSlice } from './slices/socialSlice';
import type { SocialSlice } from './slices/socialSlice';
import type { Track } from '../types';
import { isJamPath } from '../utils/basePath';

export type PlayerState = PlaybackSlice & QueueSlice & JamSlice & SocialSlice;

export type { Track }; // Re-export for backwards compatibility

export const usePlayerStore = create<PlayerState>()(
  persist(
    (...a) => ({
      ...createPlaybackSlice(...a),
      ...createQueueSlice(...a),
      ...createJamSlice(...a),
      ...createSocialSlice(...a),
    }),
    {
      name: 'holad-storage',
      partialize: (state) => {
        // Isolate Jam environment for listeners and standalone links
        // If we are in /jam/ and not a host, DO NOT save queue/currentIndex to localStorage
        const isJamRoute = isJamPath();
        const shouldIsolateQueue = isJamRoute && state.role !== 'host';

        // Do not persist temporary demo guest nicknames to localStorage
        const isGuestNick = Boolean(state.userName && /^(?:гость|guest)\s*#?\d*$/i.test(state.userName.trim()));
        const savedUserName = isGuestNick ? undefined : state.userName;

        if (shouldIsolateQueue) {
          return {
            volume: state.volume,
            mobileVolume: state.mobileVolume,
            volumeMultiplier: state.volumeMultiplier,
            userName: savedUserName,
            excludedTrackIds: state.excludedTrackIds,
            excludedAlbumIds: state.excludedAlbumIds,
            excludedFingerprints: state.excludedFingerprints,
          };
        }

        return {
          volume: state.volume,
          mobileVolume: state.mobileVolume,
          volumeMultiplier: state.volumeMultiplier,
          queue: state.queue,
          originalQueue: state.originalQueue,
          currentIndex: state.currentIndex,
          isShuffle: state.isShuffle,
          repeatMode: state.repeatMode,
          isAutoDjEnabled: state.isAutoDjEnabled,
          userName: savedUserName,
          likedTrackIds: state.likedTrackIds,
          likedAlbumIds: state.likedAlbumIds,
          excludedTrackIds: state.excludedTrackIds,
          excludedAlbumIds: state.excludedAlbumIds,
          excludedFingerprints: state.excludedFingerprints,
          queueVersion: state.queueVersion,
          hasActiveOfflinePlayback: state.hasActiveOfflinePlayback,
        };
      },
      version: 1,
      migrate: (persistedState: any, version: number) => {
        if (persistedState) {
          persistedState.isPlaying = false;
        }
        if (version === 0) {
          if (persistedState.volume === 1) {
            persistedState.volume = 0.5;
          }
        }
        if (persistedState?.userName && /^(?:гость|guest)\s*#?\d*$/i.test(persistedState.userName.trim())) {
          persistedState.userName = undefined;
        }
        return persistedState;
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        const q = Array.isArray(state.queue) ? state.queue.filter(Boolean) : [];
        const origQ = Array.isArray(state.originalQueue) && state.originalQueue.length > 0 
          ? state.originalQueue.filter(Boolean) 
          : q;
        
        let idx = typeof state.currentIndex === 'number' ? state.currentIndex : -1;
        if (q.length === 0) {
          idx = -1;
        } else if (idx < 0 || idx >= q.length) {
          idx = 0;
        }

        const wasOffline = Boolean(
          state.hasActiveOfflinePlayback || 
          (typeof localStorage !== 'undefined' && localStorage.getItem('holad_pending_offline_playback') === 'true')
        );

        usePlayerStore.setState({
          queue: q,
          originalQueue: origQ,
          currentIndex: idx,
          isPlaying: false,
          playbackUpdatedAt: state.playbackUpdatedAt || 0,
          queueVersion: state.queueVersion || '',
          isSessionHydrated: false,
          hasActiveOfflinePlayback: wasOffline,
        });
      },
    }
  )
);

// Purge cached guest nicknames on initial store load
if (typeof window !== 'undefined') {
  const currentNick = usePlayerStore.getState().userName;
  if (currentNick && /^(?:гость|guest)\s*#?\d*$/i.test(currentNick.trim())) {
    usePlayerStore.setState({ userName: '' });
  }
}
