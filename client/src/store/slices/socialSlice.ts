import type { StateCreator } from 'zustand';
import type { PlayerState } from '../playerStore';
import { setItemRating } from '../../api/subsonic';
import { syncToggleExclusion, syncReconcileExclusion, type ExclusionMetaInput } from '../../api/exclusions';
import { generateTrackFingerprint, generateAlbumFingerprint, isTrackExcluded } from '../../utils/trackFingerprint';
import { queuePendingExclusion } from '../../utils/offlineSocialSync';
import { useHoladStore } from '../holadStore';
import type { Track } from '../../types';

export interface SocialSlice {
  likedTrackIds: string[];
  likedAlbumIds: string[];
  excludedTrackIds: string[];
  excludedAlbumIds: string[];
  excludedFingerprints: string[];

  setLikedItems: (tracks: string[], albums: string[]) => void;
  setExcludedItems: (tracks: string[], albums: string[], fingerprints?: string[]) => void;
  toggleTrackLike: (id: string) => void;
  toggleAlbumLike: (id: string) => void;
  toggleTrackExclude: (id: string, meta?: ExclusionMetaInput | Track) => void;
  toggleAlbumExclude: (id: string, meta?: { artist?: string; album?: string }) => void;
  reconcileTrackExclusion: (newTrackId: string, fingerprint?: string, oldTrackId?: string) => void;
  setTrackRating: (id: string, rating: number) => void;
}

export const createSocialSlice: StateCreator<
  PlayerState,
  [],
  [],
  SocialSlice
> = (set) => ({
  likedTrackIds: [],
  likedAlbumIds: [],
  excludedTrackIds: [],
  excludedAlbumIds: [],
  excludedFingerprints: [],

  setLikedItems: (tracks, albums) => set({ likedTrackIds: tracks, likedAlbumIds: albums }),
  setExcludedItems: (tracks, albums, fingerprints) => set({ 
    excludedTrackIds: tracks, 
    excludedAlbumIds: albums,
    excludedFingerprints: Array.isArray(fingerprints) ? fingerprints : []
  }),
  
  toggleTrackLike: (id) => {
    let nextLiked = false;
    set((state) => {
      const isLiked = state.likedTrackIds.includes(id);
      nextLiked = !isLiked;
      return {
        likedTrackIds: isLiked
          ? state.likedTrackIds.filter(t => t !== id)
          : [...state.likedTrackIds, id]
      };
    });
    try {
      useHoladStore.getState().sendRemoteCommand('likeToggled', {
        id,
        isAlbum: false,
        isLiked: nextLiked
      });
    } catch (e) {
      console.error('[Holad] Failed to send likeToggled over socket:', e);
    }
  },

  toggleAlbumLike: (id) => {
    let nextLiked = false;
    set((state) => {
      const isLiked = state.likedAlbumIds.includes(id);
      nextLiked = !isLiked;
      return {
        likedAlbumIds: isLiked
          ? state.likedAlbumIds.filter(a => a !== id)
          : [...state.likedAlbumIds, id]
      };
    });
    try {
      useHoladStore.getState().sendRemoteCommand('likeToggled', {
        id,
        isAlbum: true,
        isLiked: nextLiked
      });
    } catch (e) {
      console.error('[Holad] Failed to send likeToggled over socket:', e);
    }
  },

  toggleTrackExclude: (id, meta) => {
    let nextExcluded = false;
    let fingerprint: string | undefined = meta?.fingerprint;
    let metaPayload: ExclusionMetaInput | undefined;

    set((state) => {
      const isIdExcluded = state.excludedTrackIds.includes(id);
      
      const trackObj: any = meta || state.queue.find(t => t.id === id) || state.originalQueue.find(t => t.id === id);
      if (trackObj) {
        if (!fingerprint) {
          fingerprint = trackObj.fingerprint || generateTrackFingerprint({
            id,
            title: trackObj.title,
            artist: trackObj.artist,
            album: trackObj.album,
            track: trackObj.track ?? trackObj.trackNumber,
            duration: trackObj.duration,
            path: trackObj.path ?? trackObj.fileName,
            lyrics: trackObj.lyrics,
            lyricsHash: trackObj.lyricsHash
          });
        }
        metaPayload = {
          title: trackObj.title,
          artist: trackObj.artist,
          album: trackObj.album,
          trackNumber: trackObj.track ?? trackObj.trackNumber,
          duration: trackObj.duration,
          path: trackObj.path,
          fileName: trackObj.fileName,
          lyrics: trackObj.lyrics,
          lyricsHash: trackObj.lyricsHash,
          fingerprint
        };
      }

      const isFpExcluded = fingerprint ? state.excludedFingerprints.includes(fingerprint) : false;
      const isExcluded = isIdExcluded || isFpExcluded;
      nextExcluded = !isExcluded;

      const nextTrackIds = isExcluded
        ? state.excludedTrackIds.filter(t => t !== id)
        : [...new Set([...state.excludedTrackIds, id])];

      let nextFingerprints = state.excludedFingerprints;
      if (fingerprint) {
        nextFingerprints = isExcluded
          ? state.excludedFingerprints.filter(fp => fp !== fingerprint)
          : [...new Set([...state.excludedFingerprints, fingerprint])];
      }

      const isJamGuest = Boolean(state.roomId && state.role !== 'host');
      let nextQueue = state.queue;
      let nextOriginalQueue = state.originalQueue;
      let nextCurrentIndex = state.currentIndex;

      if (nextExcluded && !isJamGuest) {
        const isExcludedNow = (t: Track) =>
          isTrackExcluded(t, nextTrackIds, state.excludedAlbumIds, nextFingerprints);

        const curTrack = state.queue[state.currentIndex];
        const wasCurrentExcluded = Boolean(curTrack && isExcludedNow(curTrack));

        let removedBeforeCurrent = 0;
        nextQueue = state.queue.filter((t, idx) => {
          const excluded = isExcludedNow(t);
          if (excluded && idx < state.currentIndex) {
            removedBeforeCurrent++;
          }
          return !excluded;
        });
        nextOriginalQueue = state.originalQueue.filter(t => !isExcludedNow(t));

        if (nextQueue.length === 0) {
          nextCurrentIndex = -1;
        } else if (wasCurrentExcluded) {
          const adjusted = state.currentIndex - removedBeforeCurrent;
          nextCurrentIndex = Math.min(Math.max(0, adjusted), nextQueue.length - 1);
        } else if (state.currentIndex >= 0) {
          nextCurrentIndex = Math.max(0, state.currentIndex - removedBeforeCurrent);
        }
      }

      return {
        excludedTrackIds: nextTrackIds,
        excludedFingerprints: nextFingerprints,
        queue: nextQueue,
        originalQueue: nextOriginalQueue,
        currentIndex: nextCurrentIndex
      };
    });

    try {
      useHoladStore.getState().sendRemoteCommand('exclusionToggled', {
        entityId: id,
        entityType: 'track',
        isExcluded: nextExcluded,
        fingerprint,
        ...(metaPayload || {})
      });
    } catch (e) {
      console.error('[Holad] Failed to send exclusionToggled over socket:', e);
    }
    syncToggleExclusion(id, 'track', metaPayload)
      .then((res) => {
        if (res === null) {
          queuePendingExclusion(id, 'track', metaPayload);
        }
      })
      .catch((err) => {
        console.error(err);
        queuePendingExclusion(id, 'track', metaPayload);
      });
  },

  reconcileTrackExclusion: (newTrackId, fingerprint, oldTrackId) => {
    set((state) => {
      const updatedTrackIds = oldTrackId
        ? state.excludedTrackIds.map(t => t === oldTrackId ? newTrackId : t)
        : [...new Set([...state.excludedTrackIds, newTrackId])];
      const updatedFingerprints = fingerprint
        ? [...new Set([...state.excludedFingerprints, fingerprint])]
        : state.excludedFingerprints;
      return {
        excludedTrackIds: updatedTrackIds,
        excludedFingerprints: updatedFingerprints
      };
    });
    syncReconcileExclusion(oldTrackId || '', newTrackId, 'track', fingerprint).catch(err => console.error(err));
  },

  toggleAlbumExclude: (id, meta) => {
    let nextExcluded = false;
    let fingerprint: string | undefined;
    set((state) => {
      const isExcluded = state.excludedAlbumIds.includes(id);
      nextExcluded = !isExcluded;
      if (meta?.artist || meta?.album) {
        fingerprint = generateAlbumFingerprint(meta.artist, meta.album);
      }
      return {
        excludedAlbumIds: isExcluded
          ? state.excludedAlbumIds.filter(a => a !== id)
          : [...state.excludedAlbumIds, id]
      };
    });
    try {
      useHoladStore.getState().sendRemoteCommand('exclusionToggled', {
        entityId: id,
        entityType: 'album',
        isExcluded: nextExcluded,
        fingerprint,
        album: meta?.album,
        artist: meta?.artist
      });
    } catch (e) {
      console.error('[Holad] Failed to send exclusionToggled over socket:', e);
    }
    const albumMeta = { album: meta?.album, artist: meta?.artist, fingerprint };
    syncToggleExclusion(id, 'album', albumMeta)
      .then((res) => {
        if (res === null) {
          queuePendingExclusion(id, 'album', albumMeta);
        }
      })
      .catch((err) => {
        console.error(err);
        queuePendingExclusion(id, 'album', albumMeta);
      });
  },

  setTrackRating: (id, rating) => set((state) => {
    // Optimistically update rating in queues
    const updateQueue = (q: Track[]) => q.map(t => t.id === id ? { ...t, userRating: rating } : t);
    
    // Call the API lazily
    setItemRating(id, rating).catch((err: any) => console.error('Failed to set rating:', err));

    return {
      queue: updateQueue(state.queue),
      originalQueue: updateQueue(state.originalQueue)
    };
  }),
});
