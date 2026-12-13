import { useEffect, useRef } from 'react';
import { useLocation, useSearchParams, useNavigate } from 'react-router-dom';
import { usePlayerStore } from '../store/playerStore';
import { useAudioStore } from '../store/audioStore';
import { useAuthStore } from '../store/authStore';
import { fetchStarred, getCoverArtUrl, getSong } from '../api/subsonic';
import { fetchExclusions } from '../api/exclusions';
import { syncHistoryWithServer } from '../api/history';
import { fetchPreferences, type ServerPreferences } from '../api/preferences';
import { fetchIntegrations, type ServerIntegrationItem } from '../api/integrations';
import { fetchPlaybackState, savePlaybackState } from '../api/playbackState';
import { toCompactQueue } from '../store/slices/queueSlice';
import { useSettingsStore } from '../store/settingsStore';
import {
  usePlaylistStore,
  fetchUserCustomPlaylistsWithStatus,
  syncPendingCustomPlaylists,
} from '../store/playlistStore';
import { useProfileStore } from '../store/profileStore';
import { jamSocket } from '../api/socket';
import { useHoladStore } from '../store/holadStore';
import { useSocialStore } from '../store/socialStore';
import { useDemoStore } from '../store/demoStore';
import { getAudioEngine } from '../audio/AudioEngine';
import { isClientOffline } from '../utils/networkStatus';
import {
  flushPendingLikes,
  hasPendingLikes,
  flushPendingExclusions,
  hasPendingOfflineExclusions,
} from '../utils/offlineSocialSync';
import type { Track } from '../types';

const applyServerPreferences = (prefs: ServerPreferences | null) => {
  if (!prefs) return;
  const { syncTheme, syncLanguage, setTheme, setAccentColor, setCustomColor, setLanguage } = useSettingsStore.getState();
  if (syncTheme) {
    if (prefs.theme && (prefs.theme === 'dark' || prefs.theme === 'light' || prefs.theme === 'system')) {
      setTheme(prefs.theme);
    }
    if (prefs.accent_color) {
      setAccentColor(prefs.accent_color);
    }
    if (prefs.custom_colors) {
      try {
        const colors = typeof prefs.custom_colors === 'string' ? JSON.parse(prefs.custom_colors) : prefs.custom_colors;
        if (Array.isArray(colors)) {
          colors.forEach((col: string, idx: number) => {
            if (idx < 3) setCustomColor(idx, col);
          });
        }
      } catch {}
    }
  }
  if (syncLanguage && prefs.language) {
    setLanguage(prefs.language);
  }
  useProfileStore.getState().syncWithServerProfiles(
    prefs.profiles ?? null,
    prefs.updated_at,
    (prefs as any).activeSlot ?? (prefs as any).active_slot
  );
};

const applyServerIntegrations = (items: ServerIntegrationItem[]) => {
  if (!Array.isArray(items)) return;
  const { setLastFmKey, setUseLastFm, setYandexToken, setUseYandex } = useSettingsStore.getState();
  const lastfm = items.find(i => i.integration_name === 'lastfm');
  const yandex = items.find(i => i.integration_name === 'yandex');

  if (lastfm && lastfm.token) {
    setLastFmKey(lastfm.token);
    setUseLastFm(lastfm.enabled !== false);
  } else if (lastfm || !isClientOffline()) {
    setLastFmKey('');
    setUseLastFm(false);
  }

  if (yandex && yandex.token) {
    setYandexToken(yandex.token);
    setUseYandex(yandex.enabled !== false);
  } else if (yandex || !isClientOffline()) {
    setYandexToken('');
    setUseYandex(false);
  }
};

export const applyServerPlaybackState = (
  serverState: any,
  currentStore: any
) => {
  const liveStore = usePlayerStore.getState();
  if ((liveStore.playActionId > 0 && liveStore.isPlaying) || (currentStore?.playActionId > 0 && currentStore?.isPlaying)) {
    if (!liveStore.isSessionHydrated) {
      usePlayerStore.setState({ isSessionHydrated: true });
    }
    return;
  }

  const serverUpdatedAt = serverState.updated_at || 0;
  const serverPosMs = Math.round((serverState.position || 0) * 1000);
  const serverQueueExists = Array.isArray(serverState.queue) && serverState.queue.length > 0;

  let mappedTracks: Track[] = serverQueueExists
    ? serverState.queue.map((t: any) => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        album: t.album,
        albumId: t.albumId,
        artistId: t.artistId,
        coverArt: t.coverArt || getCoverArtUrl(t.id, 300),
        duration: t.duration,
        bitRate: t.bitRate,
        suffix: t.suffix
      }))
    : [...(currentStore.queue || [])];

  let targetIndex = -1;

  if (serverState.song_id) {
    const foundIdx = mappedTracks.findIndex(t => t.id === serverState.song_id);
    if (foundIdx !== -1) {
      targetIndex = foundIdx;
    } else {
      // serverState.song_id is not in mappedTracks.
      // Do NOT pick a random track by current_index in old queue!
      const localMatch = currentStore.queue?.find((t: Track) => t.id === serverState.song_id);
      if (localMatch) {
        mappedTracks.unshift(localMatch);
        targetIndex = 0;
      } else {
        const placeholder: Track = {
          id: serverState.song_id,
          title: '',
          artist: '',
          album: '',
          coverArt: getCoverArtUrl(serverState.song_id, 300),
          duration: serverState.position ? Math.max(serverState.position, 0) : 0
        };
        mappedTracks.unshift(placeholder);
        targetIndex = 0;
        getSong(serverState.song_id).then(song => {
          if (song) {
            const currentQ = usePlayerStore.getState().queue;
            const idx = currentQ.findIndex(t => t.id === song.id);
            if (idx !== -1) {
              const updated = [...currentQ];
              updated[idx] = {
                id: song.id,
                title: song.title,
                artist: song.artist,
                album: song.album,
                albumId: song.albumId,
                artistId: song.artistId,
                coverArt: song.coverArt || getCoverArtUrl(song.id, 300),
                duration: song.duration,
                bitRate: song.bitRate,
                suffix: song.suffix
              };
              usePlayerStore.setState({ queue: updated, originalQueue: updated });
              const dur = song.duration || 0;
              if (dur > 0) useAudioStore.getState().setDuration(dur);
            }
          }
        }).catch(() => {});
      }
    }
  }

  if (targetIndex === -1) {
    if (!serverQueueExists && typeof currentStore.currentIndex === 'number' && currentStore.currentIndex >= 0 && currentStore.currentIndex < mappedTracks.length) {
      targetIndex = currentStore.currentIndex;
    } else {
      targetIndex = typeof serverState.current_index === 'number' ? serverState.current_index : 0;
      if (targetIndex < 0 || targetIndex >= mappedTracks.length) {
        targetIndex = mappedTracks.length > 0 ? 0 : -1;
      }
    }
  }

  useHoladStore.getState().setIsApplyingRemoteState(true);
  usePlayerStore.setState({
    queue: mappedTracks,
    originalQueue: mappedTracks,
    currentIndex: targetIndex,
    isPlaying: false,
    initialPosition: serverPosMs,
    isShuffle: serverState.is_shuffled ?? currentStore.isShuffle,
    repeatMode: (serverState.repeat_mode as any) ?? currentStore.repeatMode,
    queueVersion: serverState.queue_version || currentStore.queueVersion || '',
    playbackUpdatedAt: serverUpdatedAt,
    isSessionHydrated: true,
  });
  setTimeout(() => {
    useHoladStore.getState().setIsApplyingRemoteState(false);
  }, 50);

  // Guarantee audio engine is cleanly paused on server state application
  try {
    const engine = getAudioEngine();
    if (engine && typeof engine.pause === 'function') {
      engine.pause();
    }
  } catch {}

  const activeTrack = mappedTracks[targetIndex];
  const trackDur = activeTrack?.duration || 0;
  if (trackDur > 0) {
    useAudioStore.getState().setDuration(trackDur);
    if (serverPosMs > 0) {
      useAudioStore.getState().setProgress(((serverPosMs / 1000) / trackDur) * 100);
    }
  }

  if (activeTrack) {
    try {
      localStorage.setItem('holad_track', activeTrack.id);
      localStorage.setItem('holad_time', (serverState.position || 0).toString());
      localStorage.setItem('holad_time_updated', serverUpdatedAt.toString());
    } catch {
      // ignore
    }
  }
};

export function useAppInitialization() {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const roomToJoin = searchParams.get('room');
  const trackId = searchParams.get('track');
  const albumId = searchParams.get('album');
  
  const setLikedItems = usePlayerStore(state => state.setLikedItems);
  const setExcludedItems = usePlayerStore(state => state.setExcludedItems);
  const isAuthenticated = useAuthStore(state => state.isAuthenticated);
  const user = useAuthStore(state => state.user);
  const isDemoMode = useDemoStore(state => state.isDemoMode);
  const guestUserId = useDemoStore(state => state.guestUserId);
  const isJamRoute = location.pathname.startsWith('/jam');
  const queueFetched = useRef(false);

  useEffect(() => {
    if (!isAuthenticated) {
      queueFetched.current = false;
    }

    // Only connect if authenticated OR if we are on a jam route
    if (!isAuthenticated && !isJamRoute) return;
    
    jamSocket.connect();
    
    if (isAuthenticated && typeof user === 'string') {
      const targetRoom = (isDemoMode && guestUserId) ? guestUserId : user;
      useHoladStore.getState().connect(targetRoom);
      useSocialStore.getState().initSocial();
    } else {
      useHoladStore.getState().disconnect();
      if (isJamRoute && !usePlayerStore.getState().isSessionHydrated) {
        usePlayerStore.setState({ isSessionHydrated: true });
      }
    }
    
    // Connection logic is now handled in JamLayout if needed
    // We only connect for global listeners if needed, but jam routing handles the join.

    let cancelled = false;
    let deferredIdleId: number | null = null;
    let deferredTimerId: ReturnType<typeof setTimeout> | null = null;
    let hydrationFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    if (isAuthenticated) {
      flushPendingLikes()
        .then(() => {
          if (cancelled || hasPendingLikes()) return;
          return fetchStarred().then(data => {
            if (cancelled || hasPendingLikes()) return;
            const trackIds = data.song?.map((t: any) => t.id) || [];
            const albumIds = data.album?.map((a: any) => a.id) || [];
            setLikedItems(trackIds, albumIds);
          });
        })
        .catch(e => console.error("Failed to fetch starred items", e));

      fetchPreferences().then(prefs => {
        if (cancelled || !prefs) return;
        applyServerPreferences(prefs);
      }).catch(e => console.error("Failed to fetch preferences", e));

      // Defer secondary background syncs so initial playback state & primary view win the weak mobile pipe
      const runDeferredSyncs = () => {
        if (cancelled) return;

        flushPendingLikes()
          .then(() => {
            if (cancelled || hasPendingLikes()) return;
            return fetchStarred().then(data => {
              if (cancelled || hasPendingLikes()) return;
              const trackIds = data.song?.map((t: any) => t.id) || [];
              const albumIds = data.album?.map((a: any) => a.id) || [];
              setLikedItems(trackIds, albumIds);
            });
          })
          .catch(e => console.error("Failed to sync starred items", e));

        flushPendingExclusions()
          .then(() => {
            if (cancelled || hasPendingOfflineExclusions()) return;
            return fetchExclusions().then(exclusions => {
              if (cancelled || !exclusions || hasPendingOfflineExclusions()) return;
              setExcludedItems(
                exclusions.excludedTrackIds || [],
                exclusions.excludedAlbumIds || [],
                exclusions.excludedFingerprints || []
              );
            });
          })
          .catch(e => console.error("Failed to fetch exclusions", e));

        syncPendingCustomPlaylists()
          .then(() => fetchUserCustomPlaylistsWithStatus())
          .then(res => {
            if (!cancelled && res.ok) {
              usePlaylistStore.getState().mergeServerPlaylists(res.playlists);
            }
          }).catch(e => console.error("Failed to fetch custom playlists", e));

        syncHistoryWithServer().catch(e => console.error("Failed to sync history with server", e));

        fetchIntegrations().then(items => {
          if (cancelled || !Array.isArray(items)) return;
          applyServerIntegrations(items);
        }).catch(e => console.error("Failed to fetch integrations", e));
      };

      if (typeof window !== 'undefined' && typeof (window as any).requestIdleCallback === 'function') {
        deferredIdleId = (window as any).requestIdleCallback(runDeferredSyncs, { timeout: 800 });
      } else {
        deferredTimerId = setTimeout(runDeferredSyncs, 500);
      }
    }

    // Do not load default play queue if on a Jam route or joining a room
    if (isAuthenticated && !isJamRoute && !roomToJoin && !queueFetched.current) {
      queueFetched.current = true;

      const currentStore = usePlayerStore.getState();
      const localQueue = currentStore.queue || [];
      const localIndex = currentStore.currentIndex;
      const localCurrentTrack = localIndex >= 0 && localIndex < localQueue.length ? localQueue[localIndex] : null;

      const savedTrack = localStorage.getItem('holad_track');
      const savedTime = localStorage.getItem('holad_time');
      
      let localPosMs = 0;
      if (savedTime && (!savedTrack || savedTrack === localCurrentTrack?.id)) {
        const parsed = parseFloat(savedTime) * 1000;
        if (!isNaN(parsed) && parsed > 0) {
          localPosMs = parsed;
        }
      }

      // Initial offline restoration from local cache if present
      if (localPosMs > 0 && currentStore.initialPosition === 0) {
        usePlayerStore.setState({ initialPosition: localPosMs });
        const trackDur = localCurrentTrack?.duration || 0;
        if (trackDur > 0) {
          useAudioStore.getState().setDuration(trackDur);
          useAudioStore.getState().setProgress(((localPosMs / 1000) / trackDur) * 100);
        }
      }

      hydrationFallbackTimer = setTimeout(() => {
        if (!cancelled && !usePlayerStore.getState().isSessionHydrated) {
          usePlayerStore.setState({ isSessionHydrated: true });
        }
      }, 2000);

      fetchPlaybackState().then(serverState => {
        const holadState = useHoladStore.getState();
        // If Holad Connect socket is connected and already has an active room snapshot from the server,
        // drop the stale HTTP response so it doesn't overwrite the fresh realtime socket state
        if (holadState.roomId && holadState.snapshot && holadState.snapshot.version > 0) {
          return;
        }

        // If the device is in a Holad Connect room and is not the active device, don't overwrite playerStore
        if (holadState.roomId && holadState.activeDeviceId && holadState.activeDeviceId !== holadState.deviceId) {
          return;
        }

        const storeNow = usePlayerStore.getState();
        const activeLocalQueue = storeNow.queue || [];
        const activeLocalIndex = storeNow.currentIndex;
        const activeLocalTrack = activeLocalIndex >= 0 && activeLocalIndex < activeLocalQueue.length ? activeLocalQueue[activeLocalIndex] : null;

        // If active offline playback occurred, push offline state to server
        if (storeNow.hasActiveOfflinePlayback && activeLocalQueue.length > 0 && activeLocalTrack) {
          savePlaybackState({
            queue: toCompactQueue(activeLocalQueue),
            queueVersion: storeNow.queueVersion || '',
            currentIndex: activeLocalIndex >= 0 ? activeLocalIndex : 0,
            songId: activeLocalTrack.id,
            position: Math.round(localPosMs / 1000),
            isPlaying: false,
            isShuffled: storeNow.isShuffle,
            repeatMode: storeNow.repeatMode,
            updatedAt: Date.now()
          }).then(() => {
            storeNow.setHasActiveOfflinePlayback(false);
            storeNow.setIsSessionHydrated(true);
          }).catch(() => {
            storeNow.setIsSessionHydrated(true);
          });
          return;
        }

        if (serverState) {
          // Normal startup: server SSOT state unconditionally applied!
          applyServerPlaybackState(serverState, storeNow);
        } else {
          // Server has no state yet (empty DB): mark session as hydrated
          usePlayerStore.setState({ isSessionHydrated: true });
        }
      }).catch(e => {
        console.warn("[Holad] Failed to fetch server playback state, keeping local cache as offline fallback", e);
        usePlayerStore.setState({ isSessionHydrated: true });
      }).finally(() => {
        if (hydrationFallbackTimer !== null) {
          clearTimeout(hydrationFallbackTimer);
          hydrationFallbackTimer = null;
        }
      });
    }

    return () => {
      cancelled = true;
      if (hydrationFallbackTimer !== null) {
        clearTimeout(hydrationFallbackTimer);
      }
      if (deferredIdleId !== null && typeof window !== 'undefined' && typeof (window as any).cancelIdleCallback === 'function') {
        (window as any).cancelIdleCallback(deferredIdleId);
      }
      if (deferredTimerId !== null) {
        clearTimeout(deferredTimerId);
      }
    };
  }, [isAuthenticated, user, roomToJoin, trackId, albumId, setLikedItems, setExcludedItems, isJamRoute, isDemoMode, guestUserId]);

  // Online network listener for synchronizing pending changes
  useEffect(() => {
    const handleOnline = () => {
      // 1. Synchronize likes (flush pending offline likes first, then fetch server SSOT)
      flushPendingLikes()
        .then(() => {
          if (hasPendingLikes()) return;
          return fetchStarred().then(data => {
            if (hasPendingLikes()) return;
            const trackIds = data.song?.map((t: any) => t.id) || [];
            const albumIds = data.album?.map((a: any) => a.id) || [];
            usePlayerStore.getState().setLikedItems(trackIds, albumIds);
          });
        })
        .catch(() => {});

      // 2. Synchronize exclusions (flush pending offline exclusions first, then fetch server SSOT)
      flushPendingExclusions()
        .then(() => {
          if (hasPendingOfflineExclusions()) return;
          return fetchExclusions().then(exclusions => {
            if (exclusions && !hasPendingOfflineExclusions()) {
              usePlayerStore.getState().setExcludedItems(
                exclusions.excludedTrackIds || [],
                exclusions.excludedAlbumIds || [],
                exclusions.excludedFingerprints || []
              );
            }
          });
        })
        .catch(() => {});

      // 2. Synchronize history
      syncHistoryWithServer().catch(() => {});

      // 3. Synchronize custom playlists
      syncPendingCustomPlaylists()
        .then(() => fetchUserCustomPlaylistsWithStatus())
        .then(res => {
          if (res.ok) {
            usePlaylistStore.getState().mergeServerPlaylists(res.playlists);
          }
        }).catch(() => {});

      // 4. Synchronize preferences, settings profiles, and integrations
      fetchPreferences().then(prefs => {
        applyServerPreferences(prefs);
      }).catch(() => {});

      fetchIntegrations().then(items => {
        if (Array.isArray(items)) {
          applyServerIntegrations(items);
        }
      }).catch(() => {});

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('holad:library-updated'));
      }

      // 3. Synchronize playback state (Server-Authoritative SSOT)
      fetchPlaybackState().then(serverState => {
        if (!serverState) return;
        const holadState = useHoladStore.getState();
        // If Holad Connect socket is connected and already has an active room snapshot from the server,
        // drop the stale HTTP response so it doesn't overwrite the fresh realtime socket state
        if (holadState.roomId && holadState.snapshot && holadState.snapshot.version > 0) {
          return;
        }
        if (holadState.roomId && holadState.activeDeviceId && holadState.activeDeviceId !== holadState.deviceId) {
          return;
        }
        const currentStore = usePlayerStore.getState();
        if (currentStore.hasActiveOfflinePlayback) {
          const curTrack = currentStore.queue[currentStore.currentIndex];
          if (curTrack && currentStore.queue.length > 0) {
            const savedTime = localStorage.getItem('holad_time');
            const pos = savedTime ? Math.round(parseFloat(savedTime)) : 0;
            savePlaybackState({
              queue: toCompactQueue(currentStore.queue),
              queueVersion: currentStore.queueVersion || '',
              currentIndex: currentStore.currentIndex >= 0 ? currentStore.currentIndex : 0,
              songId: curTrack.id,
              position: pos,
              isPlaying: false,
              isShuffled: currentStore.isShuffle,
              repeatMode: currentStore.repeatMode,
              updatedAt: Date.now()
            }).then(() => {
              const latestHolad = useHoladStore.getState();
              if (latestHolad.socket?.connected) {
                currentStore.setHasActiveOfflinePlayback(false);
              }
              currentStore.setIsSessionHydrated(true);
            }).catch(() => {});
          }
        } else if (!(currentStore.playActionId > 0 && currentStore.isPlaying)) {
          // Unconditional SSOT sync from server only if user has not started local playback
          applyServerPlaybackState(serverState, currentStore);
        }
      }).catch(() => {});
    };

    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  useEffect(() => {
    // When on /jam routes, JamLayout manages the room lifecycle, playback and layout directly
    if (location.pathname.startsWith('/jam')) {
      return;
    }

    const jamParam = searchParams.get('jam');
    const isJoinRoute = location.pathname.startsWith('/join');
    const roomParam = isJoinRoute ? searchParams.get('room') : (searchParams.get('room') || null);
    const targetRoom = jamParam || roomParam;

    if (targetRoom) {
      if (isAuthenticated) {
        const userName = !isDemoMode && typeof user === 'string' ? user : undefined;
        jamSocket.joinRoom(targetRoom, userName);
        navigate('/', { replace: true });
      } else if (!isJoinRoute) {
        navigate(`/jam/?room=${encodeURIComponent(targetRoom)}`, { replace: true });
      }
    }
  }, [isAuthenticated, searchParams, location.pathname, user, navigate, isDemoMode]);

  return { isAuthenticated, isJamRoute };
}
