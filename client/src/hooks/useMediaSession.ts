import { useEffect, useRef } from 'react';
import { usePlayerStore } from '../store/playerStore';
import { useAudioStore } from '../store/audioStore';
import { useDownloadStore } from '../store/downloadStore';
import { useSettingsStore } from '../store/settingsStore';
import { useIsActiveDevice } from './useIsActiveDevice';
import { useHoladStore } from '../store/holadStore';
import { useWindowVisibility, getIsWindowVisible } from './useWindowVisibility';
import { getCoverArtUrl } from '../api/subsonic';
import { getAudioEngine } from '../audio/AudioEngine';
import { isTauri, isTauriDesktop, isTauriMobile, isMobilePlatform } from '../utils/platform';
import { StorageManager } from '../utils/StorageManager';
import { invoke } from '@tauri-apps/api/core';

function isTrackStreaming(track: any): boolean {
  if (!track) return false;
  const audioEl = useAudioStore.getState().audioElement;
  const activeSrc = audioEl?.currentSrc || audioEl?.src || track.streamUrl || track.src || '';
  if (
    activeSrc.startsWith('file://') ||
    activeSrc.startsWith('blob:') ||
    activeSrc.includes('asset.localhost')
  ) {
    return false;
  }
  const downloads = useDownloadStore.getState().downloads;
  if (downloads[track.id]?.status === 'completed') {
    return false;
  }
  return true;
}

function buildTrackMetadataPayload(track: any) {
  let coverUrl = getCoverArtUrl(track.coverArt || track.albumId || track.id, 300);
  if (coverUrl && coverUrl.startsWith('/')) {
    try {
      if (typeof window !== 'undefined' && window.location && window.location.origin) {
        coverUrl = `${window.location.origin}${coverUrl}`;
      }
    } catch {}
  }
  return {
    title: track.title || 'Unknown Title',
    artist: track.artist || 'Unknown Artist',
    album: track.album || 'Unknown Album',
    coverUrl: coverUrl || null,
    artwork: coverUrl ? [
      { src: coverUrl, sizes: '96x96', type: 'image/jpeg' },
      { src: coverUrl, sizes: '192x192', type: 'image/jpeg' },
      { src: coverUrl, sizes: '512x512', type: 'image/jpeg' },
    ] : []
  };
}

export function useMediaSession() {
  const currentTrack = usePlayerStore(state => state.queue[state.currentIndex]);
  const isPlaying = usePlayerStore(state => state.isPlaying);
  const playbackRate = usePlayerStore(state => state.playbackRate);
  const setIsPlaying = usePlayerStore(state => state.setIsPlaying);
  const nextTrack = usePlayerStore(state => state.nextTrack);
  const prevTrack = usePlayerStore(state => state.prevTrack);
  const audioBackend = useSettingsStore(state => state.audioBackend);
  const isNativeAudio = isTauri() && audioBackend !== 'web';
  const isActiveDevice = useIsActiveDevice();
  const isWindowVisible = useWindowVisibility();
  const metadataTrackIdRef = useRef<string | null>(null);
  const metadataDurationRef = useRef<number>(0);
  const prevMetadataPlayingRef = useRef<boolean>(false);

  const syncMobileMetadata = async (
    track: any,
    durationSec: number,
    isCancelled?: () => boolean
  ) => {
    const { title, artist, album, coverUrl } = buildTrackMetadataPayload(track);
    if (isCancelled?.()) return;

    const sendMetadata = async (artwork: string | null) => {
      const retryDelays = [0, 150, 450];
      for (let attempt = 0; attempt < retryDelays.length; attempt++) {
        if (isCancelled?.()) return false;
        if (retryDelays[attempt] > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
          if (isCancelled?.()) return false;
        }
        try {
          await invoke('plugin:mediaSession|setMetadata', {
            title,
            artist,
            album,
            duration: durationSec,
            artwork
          });
          return true;
        } catch (err) {
          if (attempt === retryDelays.length - 1) {
            console.warn('[MediaSession] plugin:mediaSession|setMetadata failed:', err);
          }
        }
      }
      return false;
    };

    // Immediately push metadata with network/resolved coverUrl so background track switches
    // never wait on async local cover lookup.
    await sendMetadata(coverUrl);
    if (isCancelled?.()) return;

    if (track?.id) {
      try {
        const localCover = await StorageManager.getLocalCoverUri(track.id);
        if (localCover && localCover !== coverUrl && !isCancelled?.()) {
          await sendMetadata(localCover);
        }
      } catch {
        // Fallback to network coverUrl already sent
      }
    }
  };

  const stopMobileMediaSession = async () => {
    try {
      await invoke('plugin:mediaSession|setPlaybackState', {
        isPlaying: false,
        position: 0,
        playbackRate: 0,
        isStreaming: false,
        manageAudioFocus: false
      });
    } catch {}
    try {
      await invoke('plugin:mediaSession|stop');
    } catch {}
  };

  const updatePositionState = (position: number, duration: number, playbackRate = 1) => {
    if (isNativeAudio) return;
    if (!isFinite(duration) || duration <= 0) return;
    const safePosition = Math.max(0, Math.min(position, duration));
    const safeRate = isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    const isCurrentlyPlaying = usePlayerStore.getState().isPlaying;

    try {
      if (isTauriMobile()) {
        const playerState = usePlayerStore.getState();
        const activeTrack = playerState.queue[playerState.currentIndex] || currentTrack;
        invoke('plugin:mediaSession|setPlaybackState', {
          isPlaying: isCurrentlyPlaying,
          position: safePosition,
          playbackRate: safeRate,
          isStreaming: isTrackStreaming(activeTrack),
          manageAudioFocus: isActiveDevice && useSettingsStore.getState().audioBackend !== 'web'
        }).catch((err) => {
          console.warn('[MediaSession] plugin:mediaSession|setPlaybackState failed:', err);
        });
      } else if (isTauriDesktop()) {
        invoke('desktop_media_set_state', {
          isPlaying: isCurrentlyPlaying,
          position: safePosition,
          playbackRate: safeRate
        }).catch(() => {});
      } else if ('mediaSession' in navigator && navigator.mediaSession.setPositionState) {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: safeRate,
          position: safePosition
        });
      }
    } catch {
      // Ignore errors from rapid updates or unsupported browsers
    }
  };

  const handleSeek = (targetSeconds: number) => {
    const state = useAudioStore.getState();
    const cur = usePlayerStore.getState().queue[usePlayerStore.getState().currentIndex];
    const duration = state.duration || (cur ? cur.duration : 0) || (currentTrack ? currentTrack.duration : 0) || 1;
    const clampedTime = Math.max(0, Math.min(duration, targetSeconds));
    const newVal = duration > 0 ? clampedTime / duration : 0;

    state.setProgress(newVal * 100);
    state.handleSeekEnd(newVal);
    updatePositionState(clampedTime, duration, usePlayerStore.getState().playbackRate || 1);
  };

  const handleSeekOffset = (offset: number) => {
    const state = useAudioStore.getState();
    const duration = state.duration || (currentTrack ? currentTrack.duration : 0) || 1;
    const currentTime = (state.progress / 100) * duration;
    handleSeek(currentTime + offset);
  };

  useEffect(() => {
    // Rust owns OS MediaSession metadata & actions natively in Rust mode.
    if (isNativeAudio) return;
    let cancelled = false;
    if (currentTrack) {
      const { title, artist, album, coverUrl, artwork } = buildTrackMetadataPayload(currentTrack);
      const metadata = { title, artist, album, artwork };
      const effectiveDuration = currentTrack.duration || 0;
      metadataTrackIdRef.current = currentTrack.id;
      metadataDurationRef.current = effectiveDuration;

      if (isTauriMobile()) {
        if (isActiveDevice) {
          void syncMobileMetadata(currentTrack, effectiveDuration, () => cancelled);
        } else {
          metadataTrackIdRef.current = null;
          metadataDurationRef.current = 0;
          void stopMobileMediaSession();
        }
      } else if (isTauriDesktop()) {
        invoke('desktop_media_set_metadata', {
          title: metadata.title,
          artist: metadata.artist,
          album: metadata.album,
          duration: effectiveDuration,
          artwork: coverUrl
        }).catch(() => {});
      }

      if ((!isTauri() || audioBackend === 'web') && 'mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata(metadata);
        navigator.mediaSession.setActionHandler('play', () => setIsPlaying(true));
        navigator.mediaSession.setActionHandler('pause', () => setIsPlaying(false));
        try {
          navigator.mediaSession.setActionHandler('stop', () => setIsPlaying(false));
        } catch {
          // 'stop' may not be supported by some browsers
        }
        navigator.mediaSession.setActionHandler('previoustrack', () => prevTrack());
        navigator.mediaSession.setActionHandler('nexttrack', () => nextTrack());
        navigator.mediaSession.setActionHandler('seekbackward', () => handleSeekOffset(-15));
        navigator.mediaSession.setActionHandler('seekforward', () => handleSeekOffset(15));
        try {
          navigator.mediaSession.setActionHandler('seekto', (details) => {
            if (details && typeof details.seekTime === 'number' && !isNaN(details.seekTime)) {
              handleSeek(details.seekTime);
            }
          });
        } catch {
          // 'seekto' may not be supported by some older browsers
        }
      }
    } else {
      metadataTrackIdRef.current = null;
      metadataDurationRef.current = 0;
      if (isTauriMobile()) {
        void stopMobileMediaSession();
      } else if (isTauriDesktop()) {
        invoke('desktop_media_set_state', {
          isPlaying: false,
          position: 0,
          playbackRate: 0
        }).catch(() => {});
      }
      if ((!isTauri() || audioBackend === 'web') && 'mediaSession' in navigator) {
        navigator.mediaSession.metadata = null;
      }
    }
    return () => {
      cancelled = true;
    };
  }, [currentTrack, setIsPlaying, nextTrack, prevTrack, audioBackend, isActiveDevice, isNativeAudio]);

  useEffect(() => {
    // Rust owns OS MediaSession actions natively in Rust mode.
    if (isNativeAudio) return;
    let isSubscribed = true;

    let lastActionTime = 0;
    let lastActionType = '';

    const executePlay = () => {
      usePlayerStore.getState().setIsPlaying(true);
    };
    const executePause = () => {
      usePlayerStore.getState().setIsPlaying(false);
      const engine = getAudioEngine();
      if (engine) engine.pause();
    };

    const handleAction = (payload: { action: string; seekTime?: number }) => {
      if (!payload || !payload.action) return;

      // Passive mobile remotes do not own an active MediaSession; ignore any teardown/stop
      // events (e.g. from plugin:mediaSession|stop) so they never send remote pause to Desktop.
      if (isTauriMobile()) {
        const holad = useHoladStore.getState();
        const isLocalActive = holad.roomId === null || holad.activeDeviceId === null || holad.activeDeviceId === holad.deviceId;
        if (!isLocalActive) return;
      }

      const action = String(payload.action).trim().toLowerCase();
      if (!action) return;

      const now = Date.now();
      // Debounce duplicate events arriving within 250ms for the same action
      if (action === lastActionType && now - lastActionTime < 250) {
        return;
      }
      lastActionTime = now;
      lastActionType = action;

      switch (action) {
        case 'play':
          executePlay();
          break;
        case 'pause':
        case 'stop':
          executePause();
          break;
        case 'toggle':
        case 'playpause':
        case 'play_pause':
        case 'mediaplaypause':
        case 'headsethook':
        case 'headset_hook': {
          const playing = usePlayerStore.getState().isPlaying;
          if (playing) {
            executePause();
          } else {
            executePlay();
          }
          break;
        }
        case 'previoustrack':
        case 'previous':
        case 'prev':
        case 'skiptoprevious':
        case 'skip_to_previous':
          usePlayerStore.getState().prevTrack();
          break;
        case 'nexttrack':
        case 'next':
        case 'skiptonext':
        case 'skip_to_next':
          usePlayerStore.getState().nextTrack();
          break;
        case 'seekforward':
        case 'seek_forward':
        case 'fastforward':
        case 'fast_forward':
          handleSeekOffset(15);
          break;
        case 'seekbackward':
        case 'seek_backward':
        case 'rewind':
          handleSeekOffset(-15);
          break;
        case 'seekto':
        case 'seek_to':
          if (typeof payload.seekTime === 'number' && !isNaN(payload.seekTime)) {
            handleSeek(payload.seekTime);
          }
          break;
        case 'duck': {
          const eng = getAudioEngine();
          if (eng && typeof (eng as any).setVolume === 'function') {
            (eng as any).setVolume(0.2);
          }
          break;
        }
        case 'unduck': {
          const eng = getAudioEngine();
          if (eng && typeof (eng as any).setVolume === 'function') {
            const state = usePlayerStore.getState();
            const isMobile = isMobilePlatform();
            const restoredVolume = isMobile ? state.mobileVolume : state.volume;
            (eng as any).setVolume(restoredVolume, isMobile);
          }
          break;
        }
      }
    };

    const onDirectActionEvent = (event: Event) => {
      const customEvent = event as CustomEvent<{ action: string; seekTime?: number }>;
      if (customEvent && customEvent.detail) {
        handleAction(customEvent.detail);
      }
    };

    const onDirectPlayEvent = () => handleAction({ action: 'play' });
    const onDirectPauseEvent = () => handleAction({ action: 'pause' });
    const onDirectNext = () => handleAction({ action: 'nexttrack' });
    const onDirectPrev = () => handleAction({ action: 'previoustrack' });

    window.addEventListener('holad:mediasession:action', onDirectActionEvent);
    window.addEventListener('holad:mediasession:play', onDirectPlayEvent);
    window.addEventListener('holad:mediasession:pause', onDirectPauseEvent);
    window.addEventListener('holad:mediasession:nexttrack', onDirectNext);
    window.addEventListener('holad:mediasession:previoustrack', onDirectPrev);

    let unlistenTauriMedia: (() => void) | undefined;
    let unlistenTauriPluginMedia: (() => void) | undefined;

    const registerTauriEventFallbacks = () => {
      if (!isSubscribed) return;
      import('@tauri-apps/api/event').then(({ listen }) => {
        if (!isSubscribed) return;
        listen<{ action: string; seekTime?: number }>('mediaAction', (event) => {
          if (isSubscribed) handleAction(event.payload);
        }).then(unlisten => {
          if (!isSubscribed) unlisten();
          else unlistenTauriMedia = unlisten;
        }).catch(() => {});

        if (isTauriMobile()) {
          listen<{ action: string; seekTime?: number }>('mediaSession:mediaAction', (event) => {
            if (isSubscribed) handleAction(event.payload);
          }).then(unlisten => {
            if (!isSubscribed) unlisten();
            else unlistenTauriPluginMedia = unlisten;
          }).catch(() => {});
        }
      }).catch(() => {});
    };

    if (isTauriMobile()) {
      registerTauriEventFallbacks();
      import('@tauri-apps/api/core').then(({ Channel, invoke }) => {
        if (!isSubscribed) return;
        try {
          const channel = new Channel<{ action: string; seekTime?: number }>();
          channel.onmessage = (payload) => {
            if (isSubscribed) handleAction(payload);
          };
          invoke('plugin:mediaSession|registerMediaListener', { handler: channel }).catch(() => {
            invoke('plugin:mediaSession|registerListener', { event: 'mediaAction', handler: channel }).catch(() => {});
          });
        } catch (e) {
          console.warn('[MediaSession] channel registration error:', e);
        }
      }).catch(() => {});
    } else if (isTauri()) {
      registerTauriEventFallbacks();
    }

    return () => {
      isSubscribed = false;
      if (unlistenTauriMedia) unlistenTauriMedia();
      if (unlistenTauriPluginMedia) unlistenTauriPluginMedia();
      window.removeEventListener('holad:mediasession:action', onDirectActionEvent);
      window.removeEventListener('holad:mediasession:play', onDirectPlayEvent);
      window.removeEventListener('holad:mediasession:pause', onDirectPauseEvent);
      window.removeEventListener('holad:mediasession:nexttrack', onDirectNext);
      window.removeEventListener('holad:mediasession:previoustrack', onDirectPrev);
    };
  }, [setIsPlaying, nextTrack, prevTrack, isNativeAudio]);




  useEffect(() => {
    // Rust owns OS MediaSession playback state natively in Rust mode.
    if (isNativeAudio) return;
    // Only report 'playing' if this device is the active audio engine, or if it is currently visible
    // When minimized/in tray on a remote device, always report 'paused' so wallpapers and SMTC stay idle
    const shouldReportPlaying = isPlaying && (isActiveDevice || isWindowVisible);
    const state = shouldReportPlaying ? 'playing' : 'paused';
    const effectiveRate = shouldReportPlaying ? (playbackRate || 1) : 0.0;

    if (isTauriMobile()) {
      if (!isActiveDevice) {
        prevMetadataPlayingRef.current = false;
        void stopMobileMediaSession();
        return;
      }
      const audioState = useAudioStore.getState();
      const duration = audioState.duration || currentTrack?.duration || 0;
      const position = duration > 0 ? (audioState.progress / 100) * duration : 0;
      if (shouldReportPlaying && !prevMetadataPlayingRef.current && currentTrack) {
        void syncMobileMetadata(currentTrack, metadataDurationRef.current || duration);
      }
      prevMetadataPlayingRef.current = shouldReportPlaying;
      invoke('plugin:mediaSession|setPlaybackState', {
        isPlaying: shouldReportPlaying,
        position,
        playbackRate: effectiveRate,
        isStreaming: isTrackStreaming(currentTrack),
        manageAudioFocus: isActiveDevice && useSettingsStore.getState().audioBackend !== 'web'
      }).catch((err) => {
        console.warn('[MediaSession] plugin:mediaSession|setPlaybackState failed:', err);
      });
    } else if (isTauriDesktop()) {
      const audioState = useAudioStore.getState();
      const duration = audioState.duration || currentTrack?.duration || 0;
      const position = duration > 0 ? (audioState.progress / 100) * duration : 0;
      invoke('desktop_media_set_state', {
        isPlaying: shouldReportPlaying,
        position,
        playbackRate: effectiveRate
      }).catch(() => {});
    } else if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = state;
    }

    if (currentTrack && (isActiveDevice || (isWindowVisible && !isTauriMobile()))) {
      const audioState = useAudioStore.getState();
      const duration = audioState.duration || currentTrack.duration || 0;
      if (duration > 0) {
        const position = (audioState.progress / 100) * duration;
        updatePositionState(position, duration, playbackRate || 1);
      }
    }
  }, [isPlaying, currentTrack, isActiveDevice, isWindowVisible, playbackRate, isNativeAudio]);

  useEffect(() => {
    if (isNativeAudio || !isTauriMobile()) return;

    const unsubscribePlayer = usePlayerStore.subscribe((state, prevState) => {
      const nextTrackItem = state.queue[state.currentIndex];
      const prevTrackItem = prevState.queue[prevState.currentIndex];
      const holad = useHoladStore.getState();
      const localActive =
        holad.roomId === null ||
        holad.activeDeviceId === null ||
        holad.activeDeviceId === holad.deviceId;

      if (!localActive) return;

      if (nextTrackItem && nextTrackItem.id !== prevTrackItem?.id && metadataTrackIdRef.current !== nextTrackItem.id) {
        const effectiveDuration = nextTrackItem.duration || 0;
        metadataTrackIdRef.current = nextTrackItem.id;
        metadataDurationRef.current = effectiveDuration;
        void syncMobileMetadata(
          nextTrackItem,
          effectiveDuration,
          () => metadataTrackIdRef.current !== nextTrackItem.id
        );
      }
    });

    return () => {
      unsubscribePlayer();
    };
  }, [isNativeAudio]);

  useEffect(() => {
    if (isNativeAudio) return;
    let lastUpdate = 0;
    let lastPosition = -1;

    const unsubscribe = useAudioStore.subscribe((state) => {
      if (!currentTrack) return;

      if (
        isTauriMobile() &&
        state.duration > 0 &&
        metadataTrackIdRef.current === currentTrack.id &&
        metadataDurationRef.current <= 0
      ) {
        metadataDurationRef.current = state.duration;
        void syncMobileMetadata(currentTrack, state.duration);
      }

      if (state.isSeeking) return;
      // Do not emit OS media session position updates if we are just a remote control and minimized/in tray
      if (!isActiveDevice && !getIsWindowVisible()) return;
      // On Tauri mobile, do not spam plugin:mediaSession|setPlaybackState every 1000ms when acting as a passive remote
      if (isTauriMobile() && !isActiveDevice) return;

      const duration = state.duration || currentTrack.duration || 0;
      if (duration <= 0) return;

      const position = (state.progress / 100) * duration;
      const now = Date.now();

      // Throttle bridge updates to at most once every 1000ms,
      // but update immediately if position jumped significantly (e.g. seek)
      if (now - lastUpdate >= 1000 || Math.abs(position - lastPosition) > 2) {
        lastUpdate = now;
        lastPosition = position;
        updatePositionState(position, duration, usePlayerStore.getState().playbackRate || 1);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [currentTrack, isActiveDevice, isNativeAudio]);
}
