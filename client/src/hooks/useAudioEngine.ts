import { useEffect, useRef, useState, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { usePlayerStore } from '../store/playerStore';
import { preloadTrackAssets } from '../utils/assetPreloader';
import { useAudioStore } from '../store/audioStore';
import { useHoladStore } from '../store/holadStore';
import { useIsActiveDevice } from './useIsActiveDevice';
import { useHistoryStore } from '../store/historyStore';
import { pushHistoryEntry } from '../api/history';
import { savePlaybackState } from '../api/playbackState';
import { useSettingsStore } from '../store/settingsStore';
import { useDownloadStore } from '../store/downloadStore';
import { getStreamUrl, getCoverArtUrl } from '../api/subsonic';
import { isOffline } from '../utils/networkStatus';
import { useTrackSource } from './useTrackSource';
import { isTauri, isTauriDesktop, isTauriMobile, isMobilePlatform } from '../utils/platform';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { IAudioEngine } from '../audio/types';
import { getAudioEngine } from '../audio/AudioEngine';
import { useSocialStore } from '../store/socialStore';
import { jamSocket } from '../api/socket';
import { isJamPath } from '../utils/basePath';

const scheduleIdle = typeof requestIdleCallback !== 'undefined' ? requestIdleCallback : (cb: Function) => setTimeout(cb, 500);
const cancelIdle = (id: ReturnType<typeof scheduleIdle> | null | undefined) => {
  if (id == null) return;
  if (typeof cancelIdleCallback !== 'undefined' && typeof requestIdleCallback !== 'undefined') {
    cancelIdleCallback(id as number);
  } else {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  }
};

let lastAudioSessionSyncTime = 0;
const triggerAudioSessionSync = () => {
  if (!isTauri()) return;
  const now = Date.now();
  if (now - lastAudioSessionSyncTime < 2000) return;
  lastAudioSessionSyncTime = now;
  invoke('sync_audio_session').catch(() => {});
};

export interface NativeQueueItemPayload {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  streamUrl: string;
  coverUrl?: string;
  isUnavailable?: boolean;
}

export interface NativeQueueChangedPayload {
  currentIndex: number;
  trackId: string | null;
  isPlaying: boolean;
  positionSec: number;
}

export interface NativePlaybackStateChangedPayload {
  isPlaying?: boolean;
  positionSec?: number;
  trackId?: string;
  error?: string;
}

function toLocalFileUri(filePath: string): string {
  if (!filePath) return '';
  if (/^(file|https?|blob|asset):/i.test(filePath)) return filePath;
  const normalized = filePath
    .replace(/\\/g, '/')
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${normalized}`;
  }
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

export function buildNativeQueueItems(
  queue: any[],
  currentTrackId?: string | null,
  resolvedCurrentSrc?: string
): NativeQueueItemPayload[] {
  const downloads = useDownloadStore.getState().downloads || {};
  return (queue || [])
    .filter((t) => Boolean(t?.id))
    .map((track) => {
      const downloadEntry = downloads[track.id];
      const downloadedUri =
        downloadEntry?.status === 'completed' && downloadEntry.path
          ? toLocalFileUri(downloadEntry.path)
          : '';
      const resolvedSrc =
        track.id === currentTrackId && resolvedCurrentSrc
          ? resolvedCurrentSrc
          : (downloadedUri || track.streamUrl || track.src || getStreamUrl(track.id));
      const coverUrl = track.coverArt
        ? (/^https?:\/\//i.test(track.coverArt) ? track.coverArt : getCoverArtUrl(track.coverArt, 300))
        : (track.id ? getCoverArtUrl(track.id, 300) : undefined);
      return {
        id: String(track.id),
        title: String(track.title || ''),
        artist: String(track.artist || ''),
        album: String(track.album || ''),
        duration: typeof track.duration === 'number' && isFinite(track.duration) ? track.duration : 0,
        streamUrl: resolvedSrc,
        isUnavailable: Boolean(track.isUnavailable),
        ...(coverUrl ? { coverUrl } : {}),
      };
    });
}

export function applyNativeQueueChanged(
  payload: NativeQueueChangedPayload,
  refs: {
    prevTrackIdRef: { current: string | null };
    loadedNativeTrackIdRef: { current: string | null };
    prevIsPlayingRef: { current: boolean };
    latestTrackIdRef: { current: string | null };
    latestPositionRef: { current: number };
    restoredLocalStorageTrackIdRef?: { current: string | null };
    engine: IAudioEngine;
  }
): void {
  if (!payload || typeof payload.currentIndex !== 'number') return;
  const pStore = usePlayerStore.getState();
  const queue = pStore.queue || [];

  let targetIndex = payload.currentIndex;
  if (payload.trackId) {
    const byId = queue.findIndex((t: any) => t?.id === payload.trackId);
    if (byId >= 0) {
      targetIndex = byId;
    }
  }

  const targetTrack = targetIndex >= 0 && targetIndex < queue.length ? queue[targetIndex] : null;
  const nextTrackId = targetTrack?.id ?? payload.trackId ?? null;
  const posSec = typeof payload.positionSec === 'number' && isFinite(payload.positionSec) && payload.positionSec >= 0
    ? payload.positionSec
    : 0;

  if (nextTrackId) {
    // Guard against redundant audio_load when Rust has already initiated playback for this track
    refs.prevTrackIdRef.current = nextTrackId;
    refs.loadedNativeTrackIdRef.current = nextTrackId;
    refs.latestTrackIdRef.current = nextTrackId;
    refs.latestPositionRef.current = posSec;
    if (refs.restoredLocalStorageTrackIdRef) {
      refs.restoredLocalStorageTrackIdRef.current = nextTrackId;
    }
    if (targetTrack && refs.engine.getActiveTrackId?.() !== nextTrackId) {
      refs.engine.setCurrentTrack?.(targetTrack);
    }
  }

  const nextIsPlaying = Boolean(payload.isPlaying);
  refs.prevIsPlayingRef.current = nextIsPlaying;

  const dur = targetTrack?.duration && targetTrack.duration > 0 ? targetTrack.duration : useAudioStore.getState().duration || 1;
  useAudioStore.getState().setDuration(dur);
  useAudioStore.getState().setProgress(dur > 0 ? Math.min(100, (posSec / dur) * 100) : 0);

  usePlayerStore.setState({
    ...(targetIndex >= 0 && targetIndex < queue.length ? { currentIndex: targetIndex } : {}),
    isPlaying: nextIsPlaying,
    initialPosition: 0,
    ...(nextIsPlaying && pStore.playActionId === 0 ? { playActionId: pStore.playActionId + 1 } : {}),
  });
}

export function applyNativePlaybackStateChanged(
  payload: NativePlaybackStateChangedPayload,
  refs: {
    prevIsPlayingRef: { current: boolean };
    latestPositionRef: { current: number };
  }
): void {
  if (!payload) return;

  if (payload.error) {
    console.warn('[useAudioEngine] Native playback error:', payload.error, payload.trackId ? `(track: ${payload.trackId})` : '');
  }

  if (typeof payload.isPlaying === 'boolean') {
    refs.prevIsPlayingRef.current = payload.isPlaying;
    const pStore = usePlayerStore.getState();
    usePlayerStore.setState({
      isPlaying: payload.isPlaying,
      ...(payload.isPlaying && pStore.playActionId === 0 ? { playActionId: pStore.playActionId + 1 } : {}),
    });
  }

  if (typeof payload.positionSec === 'number' && isFinite(payload.positionSec) && payload.positionSec >= 0) {
    refs.latestPositionRef.current = payload.positionSec;
    const audioStore = useAudioStore.getState();
    const dur = audioStore.duration;
    if (dur > 0) {
      audioStore.setProgress(Math.min(100, (payload.positionSec / dur) * 100));
    }
  }
}

export function useAudioEngine(audioRefs: [React.RefObject<HTMLAudioElement | null>, React.RefObject<HTMLAudioElement | null>], currentTrack: any) {
  const {
    isPlaying,
    setIsPlaying,
    nextTrack,
    volume,
    mobileVolume,
    volumeMultiplier,
    role,
    roomId,
    playbackRate,
    sleepTimer,
    setSleepTimer,
    initialPosition,
    setInitialPosition,
    repeatMode,
    hostSettings,
  } = usePlayerStore(
    useShallow((s) => ({
      isPlaying: s.isPlaying,
      setIsPlaying: s.setIsPlaying,
      nextTrack: s.nextTrack,
      volume: s.volume,
      mobileVolume: s.mobileVolume,
      volumeMultiplier: s.volumeMultiplier,
      role: s.role,
      roomId: s.roomId,
      playbackRate: s.playbackRate,
      sleepTimer: s.sleepTimer,
      setSleepTimer: s.setSleepTimer,
      initialPosition: s.initialPosition,
      setInitialPosition: s.setInitialPosition,
      repeatMode: s.repeatMode,
      hostSettings: s.hostSettings,
    }))
  );

  const audioMode = useSocialStore(s => s.audioMode);
  const isSpeakerDj = roomId !== null && audioMode === 'speaker_dj';

  const setAudioElement = useAudioStore(s => s.setAudioElement);
  const setProgress = useAudioStore(s => s.setProgress);
  const duration = useAudioStore(s => s.duration);
  const setDuration = useAudioStore(s => s.setDuration);
  const isSeeking = useAudioStore(s => s.isSeeking);
  const setIsSeeking = useAudioStore(s => s.setIsSeeking);
  const handleSeekChange = useAudioStore(s => s.handleSeekChange);
  const handleSeekEnd = useAudioStore(s => s.handleSeekEnd);



  const isHoladConnected = useHoladStore(s => s.roomId !== null);
  const isActiveDevice = useIsActiveDevice();

  const { src: audioSrc, trackId: srcTrackId, isLoading: srcLoading, isAvailable } = useTrackSource(isActiveDevice && !isSpeakerDj ? currentTrack : null);

  const audioBackend = useSettingsStore(s => s.audioBackend);
  const [activeIndex, setActiveIndex] = useState<0 | 1>(0);
  const engineRef = useRef<IAudioEngine>(getAudioEngine());
  const prevBackendRef = useRef(audioBackend);
  const loadedNativeTrackIdRef = useRef<string | null>(null);
  const prevTrackIdRef = useRef<string | null>(null);
  const backendSwitchPositionRef = useRef<number>(0);
  const [webEngineInitTick, setWebEngineInitTick] = useState(0);
  const standbyPreloadCancelRef = useRef<(() => void) | null>(null);

  const cancelStandbyPreload = useCallback(() => {
    if (standbyPreloadCancelRef.current) {
      standbyPreloadCancelRef.current();
      standbyPreloadCancelRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (prevBackendRef.current !== audioBackend) {
      const prevEngine = engineRef.current;
      let savedPos = prevEngine.getCurrentTime();
      if (!(savedPos > 0 && isFinite(savedPos))) {
        if (latestPositionRef.current > 0 && isFinite(latestPositionRef.current)) {
          savedPos = latestPositionRef.current;
        } else {
          const audioState = useAudioStore.getState();
          const dur = audioState.duration || currentTrackRef.current?.duration || 0;
          if (audioState.progress > 0 && dur > 0) {
            savedPos = (audioState.progress / 100) * dur;
          }
        }
      }
      if (savedPos > 0 && isFinite(savedPos)) {
        backendSwitchPositionRef.current = savedPos;
      }
      cancelStandbyPreload();
      prevEngine.pause();
      prevBackendRef.current = audioBackend;
      engineRef.current = getAudioEngine();
      isInitializedRef.current = false;
      loadedNativeTrackIdRef.current = null;
      prevTrackIdRef.current = null;
    }
  }, [audioBackend, cancelStandbyPreload]);

  // Apply saved audio output device on startup/backend switch for Tauri Desktop
  useEffect(() => {
    if (!isTauriDesktop() || audioBackend === 'web') return;
    const savedDeviceId = useSettingsStore.getState().audioOutputDeviceId;
    if (savedDeviceId && savedDeviceId !== 'default') {
      engineRef.current.setSinkId?.(savedDeviceId).catch((err) => {
        console.warn('[useAudioEngine] Failed to apply saved audioOutputDeviceId:', err);
      });
    }
  }, [audioBackend]);

  // Recover native output sink on Tauri Mobile startup/backend switch
  useEffect(() => {
    if (!isTauriMobile() || audioBackend === 'web') return;
    invoke('audio_recover_output_sink').catch(() => {});
  }, [audioBackend]);

  const isInitializedRef = useRef<boolean>(false);
  const prevIsPlayingRef = useRef<boolean>(isPlaying);

  const lastLocalStorageWriteRef = useRef<number>(0);
  const latestPositionRef = useRef<number>(initialPosition > 0 ? Math.round(initialPosition / 1000) : 0);
  const latestTrackIdRef = useRef<string | null>(currentTrack?.id || null);

  const recoveryAttemptsRef = useRef<number>(0);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bufferingWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const needsOnlineRecoveryRef = useRef<boolean>(false);
  const lastTimeUpdateAtRef = useRef<number>(0);
  const isActiveDeviceRef = useRef<boolean>(isActiveDevice);
  useEffect(() => {
    isActiveDeviceRef.current = isActiveDevice;
  }, [isActiveDevice]);
  const audioSrcRef = useRef<string>(audioSrc);
  useEffect(() => {
    audioSrcRef.current = audioSrc;
  }, [audioSrc]);

  const queueForNativeSync = usePlayerStore(s => s.queue);
  const currentIndexForNativeSync = usePlayerStore(s => s.currentIndex);
  const isShuffleForNativeSync = usePlayerStore(s => s.isShuffle);
  const jamRoomIdForNativeSync = usePlayerStore(s => s.roomId);
  const jamRoleForNativeSync = usePlayerStore(s => s.role);
  const playActionIdForNativeSync = usePlayerStore(s => s.playActionId);
  const holadConnectionStatus = useHoladStore(s => s.connectionStatus);
  const holadActiveDeviceId = useHoladStore(s => s.activeDeviceId);
  const holadDeviceId = useHoladStore(s => s.deviceId);
  const isExplicitlyPassive =
    holadConnectionStatus === 'connected' &&
    Boolean(holadActiveDeviceId) &&
    holadActiveDeviceId !== holadDeviceId;
  const isJamFollower = Boolean(
    jamRoomIdForNativeSync &&
    jamRoleForNativeSync !== 'host' &&
    jamRoleForNativeSync !== 'cohost'
  );
  const lastNativeQueueSigRef = useRef<string>('');
  const nativeQueueRevisionRef = useRef<number>(0);
  const lastSyncedPlayActionIdRef = useRef<number>(playActionIdForNativeSync);
  const lastSyncedQueueIdsSigRef = useRef<string>('');
  const lastSyncedCurrentIndexRef = useRef<number>(currentIndexForNativeSync);

  // Sync declarative queue state to Rust (single source of truth in Rust mode)
  useEffect(() => {
    if (!isTauri() || audioBackend === 'web') return;

    const items = buildNativeQueueItems(
      queueForNativeSync,
      currentTrack?.id || null,
      audioSrc || undefined
    );
    const normalizedRepeat = repeatMode === 'none' ? 'off' : repeatMode;
    const queueIdsSig = items.map((i) => i.id).join(',');
    const sig = `${currentIndexForNativeSync}|${normalizedRepeat}|${isShuffleForNativeSync}|${isJamFollower}|${isSpeakerDj}|${isExplicitlyPassive}|${items.map((i) => `${i.id}:${i.streamUrl}:${i.isUnavailable ? 1 : 0}`).join(',')}`;
    const playActionChanged = playActionIdForNativeSync !== lastSyncedPlayActionIdRef.current;
    if (sig === lastNativeQueueSigRef.current && !playActionChanged) return;

    const isExplicitAction =
      playActionChanged ||
      queueIdsSig !== lastSyncedQueueIdsSigRef.current ||
      currentIndexForNativeSync !== lastSyncedCurrentIndexRef.current;

    const sendSync = () => {
      lastNativeQueueSigRef.current = sig;
      lastSyncedPlayActionIdRef.current = playActionIdForNativeSync;
      lastSyncedQueueIdsSigRef.current = queueIdsSig;
      lastSyncedCurrentIndexRef.current = currentIndexForNativeSync;
      const revision = ++nativeQueueRevisionRef.current;
      invoke('audio_sync_native_queue', {
        items,
        currentIndex: currentIndexForNativeSync,
        repeatMode: normalizedRepeat,
        isShuffle: isShuffleForNativeSync,
        isJamFollower,
        isSpeakerDj,
        revision,
        force: isExplicitAction,
        isExplicitlyPassive,
      }).catch((err) => {
        console.warn('[useAudioEngine] audio_sync_native_queue failed:', err);
      });
    };

    if (isExplicitAction) {
      sendSync();
      return;
    }

    const timer = setTimeout(sendSync, 100);
    return () => clearTimeout(timer);
  }, [
    audioBackend,
    queueForNativeSync,
    currentIndexForNativeSync,
    repeatMode,
    isShuffleForNativeSync,
    isJamFollower,
    isSpeakerDj,
    isExplicitlyPassive,
    playActionIdForNativeSync,
    currentTrack?.id,
    audioSrc,
  ]);

  // Listen for native-queue-changed, native-playback-state-changed, and native-sleep-timer-ended from Rust
  useEffect(() => {
    if (!isTauri() || audioBackend === 'web') return;

    let disposed = false;
    let unlistenQueueFn: UnlistenFn | null = null;
    let unlistenStateFn: UnlistenFn | null = null;
    let unlistenSleepFn: UnlistenFn | null = null;

    listen<NativeQueueChangedPayload>('native-queue-changed', (event) => {
      if (disposed || !event.payload) return;
      applyNativeQueueChanged(event.payload, {
        prevTrackIdRef,
        loadedNativeTrackIdRef,
        prevIsPlayingRef,
        latestTrackIdRef,
        latestPositionRef,
        restoredLocalStorageTrackIdRef,
        engine: engineRef.current,
      });
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenQueueFn = unlisten;
      }
    }).catch(() => {});

    listen<NativePlaybackStateChangedPayload>('native-playback-state-changed', (event) => {
      if (disposed || !event.payload) return;
      applyNativePlaybackStateChanged(event.payload, {
        prevIsPlayingRef,
        latestPositionRef,
      });
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenStateFn = unlisten;
      }
    }).catch(() => {});

    listen('native-sleep-timer-ended', () => {
      if (disposed) return;
      prevIsPlayingRef.current = false;
      usePlayerStore.getState().setSleepTimer(null);
      usePlayerStore.getState().setIsPlaying(false);
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unlistenSleepFn = unlisten;
      }
    }).catch(() => {});

    return () => {
      disposed = true;
      if (unlistenQueueFn) {
        unlistenQueueFn();
      }
      if (unlistenStateFn) {
        unlistenStateFn();
      }
      if (unlistenSleepFn) {
        unlistenSleepFn();
      }
    };
  }, [audioBackend]);

  const clearRecoveryTimers = useCallback(() => {
    if (recoveryTimerRef.current) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
    if (bufferingWatchdogRef.current) {
      clearTimeout(bufferingWatchdogRef.current);
      bufferingWatchdogRef.current = null;
    }
  }, []);

  const flushPositionToLocalStorage = useCallback((updateTimestamp = true) => {
    if (latestTrackIdRef.current) {
      try {
        let posToSave = latestPositionRef.current;
        if (posToSave <= 0) {
          const activeEngineTrackId = engineRef.current.getActiveTrackId();
          if (!activeEngineTrackId || activeEngineTrackId === latestTrackIdRef.current) {
            const engTime = engineRef.current.getCurrentTime();
            if (engTime > 0) {
              posToSave = engTime;
            } else {
              const aStore = useAudioStore.getState();
              const dur = aStore.duration || 0;
              if (dur > 0 && aStore.progress > 0) {
                posToSave = (aStore.progress / 100) * dur;
              }
            }
          }
        }
        if (posToSave <= 0) {
          const savedTime = localStorage.getItem('holad_time');
          const savedTrack = localStorage.getItem('holad_track');
          if (savedTime && savedTrack === latestTrackIdRef.current) {
            const parsed = parseFloat(savedTime);
            if (!isNaN(parsed) && parsed > 0) {
              posToSave = parsed;
            }
          }
        }
        latestPositionRef.current = posToSave;
        localStorage.setItem('holad_time', posToSave.toString());
        localStorage.setItem('holad_track', latestTrackIdRef.current);
        if (updateTimestamp && (usePlayerStore.getState().isPlaying || prevIsPlayingRef.current)) {
          localStorage.setItem('holad_time_updated', Date.now().toString());
        }
        lastLocalStorageWriteRef.current = performance.now();
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  const flushPlaybackProgressToServer = useCallback((useKeepalive = false) => {
      const isJamUrl = isJamPath();
      const pStore = usePlayerStore.getState();
      const trk = pStore.queue[pStore.currentIndex];
      if (trk && pStore.role !== 'listener' && !isJamUrl) {
        const holadState = useHoladStore.getState();
        if (holadState.roomId && holadState.activeDeviceId && holadState.activeDeviceId !== holadState.deviceId) {
          return;
        }
        let posSec = Math.round(latestPositionRef.current || engineRef.current.getCurrentTime() || 0);
        if (posSec <= 0) {
          const aStore = useAudioStore.getState();
          const dur = aStore.duration || trk.duration || 0;
          if (dur > 0 && aStore.progress > 0) {
            posSec = Math.round((aStore.progress / 100) * dur);
          } else {
            const savedTime = localStorage.getItem('holad_time');
            const savedTrack = localStorage.getItem('holad_track');
            if (savedTime && savedTrack === trk.id) {
              const parsed = parseFloat(savedTime);
              if (!isNaN(parsed) && parsed > 0) {
                posSec = Math.round(parsed);
              }
            }
          }
        }
        const now = Date.now();
        usePlayerStore.setState({ playbackUpdatedAt: now });
        savePlaybackState({
          currentIndex: pStore.currentIndex,
          songId: trk.id,
          position: posSec,
          isPlaying: pStore.isPlaying,
          updatedAt: now
        }, useKeepalive).catch(() => {});
      }
    }, []);
  
    // Flush track position & progress on page unload / pagehide / visibilitychange / mobile backgrounding
    useEffect(() => {
      const handleUnload = () => {
        if (usePlayerStore.getState().isPlaying) {
          flushPositionToLocalStorage(true);
          flushPlaybackProgressToServer(true);
        } else {
          flushPositionToLocalStorage(false);
        }
      };
  
      const handleVisibilityChange = () => {
        if (document.visibilityState === 'hidden') {
          if (usePlayerStore.getState().isPlaying) {
            flushPositionToLocalStorage(true);
            flushPlaybackProgressToServer(true);
          } else {
            flushPositionToLocalStorage(false);
          }
        }
      };
  
      window.addEventListener('beforeunload', handleUnload);
      window.addEventListener('pagehide', handleUnload);
      document.addEventListener('visibilitychange', handleVisibilityChange);
  
      return () => {
        window.removeEventListener('beforeunload', handleUnload);
        window.removeEventListener('pagehide', handleUnload);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        handleUnload();
      };
    }, [flushPositionToLocalStorage, flushPlaybackProgressToServer]);

  // Sync latestPositionRef when initialPosition is set/updated
  useEffect(() => {
    if (initialPosition > 0) {
      latestPositionRef.current = Math.round(initialPosition / 1000);
      if (currentTrack?.id) {
        latestTrackIdRef.current = currentTrack.id;
      }
    }
  }, [initialPosition, currentTrack?.id]);

  // Sync latestPositionRef when seeking completes in audioStore
  useEffect(() => {
    const unsub = useAudioStore.subscribe((state, prevState) => {
      if (prevState.isSeeking && !state.isSeeking) {
        const curDur = state.duration || currentTrackRef.current?.duration || 0;
        if (curDur > 0) {
          const targetPos = (state.progress / 100) * curDur;
          latestPositionRef.current = targetPos;
          if (currentTrackRef.current?.id) {
            latestTrackIdRef.current = currentTrackRef.current.id;
          }
        }
      }
    });
    return unsub;
  }, []);

  // Initialize AudioEngine with dual elements
  useEffect(() => {
    if (isTauri() && audioBackend !== 'web') {
      isInitializedRef.current = true;
      return;
    }
    const el0 = audioRefs[0]?.current;
    const el1 = audioRefs[1]?.current;
    if (el0 && el1 && !isInitializedRef.current) {
      engineRef.current.initialize([el0, el1]);
      isInitializedRef.current = true;
      setAudioElement(el0);
      setWebEngineInitTick((t) => t + 1);

      const onPlay = () => triggerAudioSessionSync();
      el0.addEventListener('play', onPlay);
      el0.addEventListener('playing', onPlay);
      el1.addEventListener('play', onPlay);
      el1.addEventListener('playing', onPlay);

      const onSeeked = () => {
        const curTime = engineRef.current.getCurrentTime();
        if (typeof curTime === 'number' && !isNaN(curTime) && curTime >= 0) {
          latestPositionRef.current = curTime;
          if (currentTrackRef.current?.id) {
            latestTrackIdRef.current = currentTrackRef.current.id;
          }
        }
      };
      el0.addEventListener('seeked', onSeeked);
      el1.addEventListener('seeked', onSeeked);
    }
  }, [audioRefs, setAudioElement, audioBackend, Boolean(currentTrack)]);

  // Sync settings with AudioEngine
  const settings = useSettingsStore(
    useShallow((s) => ({
      isCrossfadeEnabled: s.isCrossfadeEnabled,
      crossfadeDuration: s.crossfadeDuration,
      crossfadeCurve: s.crossfadeCurve,
      crossfadeTension: s.crossfadeTension,
      isGaplessEnabled: s.isGaplessEnabled,
      isLoudnessNormalizationEnabled: s.isLoudnessNormalizationEnabled,
      preloadNextTrack: s.preloadNextTrack,
      preloadMode: s.preloadMode,
      preloadLookahead: s.preloadLookahead,
      preloadCovers: s.preloadCovers,
      compressorThreshold: s.compressorThreshold,
      compressorRatio: s.compressorRatio,
      compressorAttack: s.compressorAttack,
      compressorRelease: s.compressorRelease,
    }))
  );
  
  const effectiveSettings = {
    isCrossfadeEnabled: role === 'listener' && hostSettings ? (hostSettings.isCrossfadeEnabled ?? settings.isCrossfadeEnabled) : settings.isCrossfadeEnabled,
    crossfadeDuration: role === 'listener' && hostSettings ? (hostSettings.crossfadeDuration ?? settings.crossfadeDuration) : settings.crossfadeDuration,
    crossfadeCurve: role === 'listener' && hostSettings ? (hostSettings.crossfadeCurve ?? settings.crossfadeCurve) : settings.crossfadeCurve,
    crossfadeTension: settings.crossfadeTension,
    isGaplessEnabled: role === 'listener' && hostSettings ? (hostSettings.isGaplessEnabled ?? settings.isGaplessEnabled) : settings.isGaplessEnabled,
    isLoudnessNormalizationEnabled: settings.isLoudnessNormalizationEnabled,
    preloadNextTrack: settings.preloadNextTrack && settings.preloadMode !== 'disabled',
    preloadLookaheadSeconds: settings.preloadLookahead,
    compressorThreshold: settings.compressorThreshold,
    compressorRatio: settings.compressorRatio,
    compressorAttack: settings.compressorAttack,
    compressorRelease: settings.compressorRelease,
  };

  useEffect(() => {
    engineRef.current.updateSettings({
      isCrossfadeEnabled: effectiveSettings.isCrossfadeEnabled,
      crossfadeDuration: effectiveSettings.crossfadeDuration,
      crossfadeCurve: effectiveSettings.crossfadeCurve,
      crossfadeTension: effectiveSettings.crossfadeTension,
      isGaplessEnabled: effectiveSettings.isGaplessEnabled,
      isLoudnessNormalizationEnabled: effectiveSettings.isLoudnessNormalizationEnabled,
      preloadNextTrack: effectiveSettings.preloadNextTrack,
      preloadLookaheadSeconds: effectiveSettings.preloadLookaheadSeconds,
      compressorThreshold: effectiveSettings.compressorThreshold,
      compressorRatio: effectiveSettings.compressorRatio,
      compressorAttack: effectiveSettings.compressorAttack,
      compressorRelease: effectiveSettings.compressorRelease,
    });
  }, [
    effectiveSettings.isCrossfadeEnabled,
    effectiveSettings.crossfadeDuration,
    effectiveSettings.crossfadeCurve,
    effectiveSettings.crossfadeTension?.x,
    effectiveSettings.crossfadeTension?.y,
    effectiveSettings.isGaplessEnabled,
    effectiveSettings.isLoudnessNormalizationEnabled,
    effectiveSettings.preloadNextTrack,
    effectiveSettings.preloadLookaheadSeconds,
    effectiveSettings.compressorThreshold,
    effectiveSettings.compressorRatio,
    effectiveSettings.compressorAttack,
    effectiveSettings.compressorRelease,
  ]);

  // Sync transition settings to Rust when settings or volumeMultiplier change in Rust mode
  useEffect(() => {
    if (!isTauri() || audioBackend === 'web') return;
    let networkPreloadAllowed = settings.preloadMode !== 'disabled';
    if (settings.preloadMode === 'wifi_only' && typeof navigator !== 'undefined' && (navigator as any).connection) {
      const conn = (navigator as any).connection;
      if (conn.type === 'cellular' || ['slow-2g', '2g', '3g', '4g'].includes(conn.effectiveType) || conn.saveData) {
        networkPreloadAllowed = false;
      }
    }
    invoke('audio_set_transition_settings', {
      crossfadeEnabled: Boolean(effectiveSettings.isCrossfadeEnabled && !effectiveSettings.isGaplessEnabled),
      crossfadeDurationSecs: effectiveSettings.crossfadeDuration || 0,
      crossfadeCurve: effectiveSettings.crossfadeCurve || 'equalPower',
      crossfadeTensionX: effectiveSettings.crossfadeTension?.x,
      crossfadeTensionY: effectiveSettings.crossfadeTension?.y,
      gaplessEnabled: Boolean(effectiveSettings.isGaplessEnabled),
      preloadEnabled: Boolean(effectiveSettings.preloadNextTrack || effectiveSettings.isGaplessEnabled),
      preloadLookaheadSecs: effectiveSettings.preloadLookaheadSeconds ?? 15,
      networkPreloadAllowed,
      volumeMultiplier: typeof volumeMultiplier === 'number' && isFinite(volumeMultiplier) ? Math.max(0, volumeMultiplier) : 1.0,
    }).catch(() => {});
  }, [
    audioBackend,
    effectiveSettings.isCrossfadeEnabled,
    effectiveSettings.crossfadeDuration,
    effectiveSettings.crossfadeCurve,
    effectiveSettings.crossfadeTension?.x,
    effectiveSettings.crossfadeTension?.y,
    effectiveSettings.isGaplessEnabled,
    effectiveSettings.preloadNextTrack,
    effectiveSettings.preloadLookaheadSeconds,
    settings.preloadMode,
    volumeMultiplier,
  ]);

  // Volume calculations and updates
  const getScaledVolume = useCallback(() => {
    const isMobile = isMobilePlatform();
    const store = usePlayerStore.getState();
    const activeVol = isMobile ? store.mobileVolume : store.volume;
    const vol = typeof activeVol === 'number' ? Math.max(0, Math.min(1, activeVol)) : 1.0;
    const multiplier = typeof store.volumeMultiplier === 'number' ? Math.max(0, store.volumeMultiplier) : 1.0;
    return { vol, multiplier, isMobile };
  }, []);

  useEffect(() => {
    const { vol, multiplier, isMobile } = getScaledVolume();
    if ((engineRef.current as any)?.consumeNativeVolumeHandled?.(vol)) {
      return;
    }
    engineRef.current.setVolume(vol, isMobile);
    engineRef.current.setVolumeMultiplier(multiplier);
  }, [getScaledVolume, volume, mobileVolume, volumeMultiplier, audioBackend]);

  useEffect(() => {
    engineRef.current.setPlaybackRate(playbackRate);
  }, [playbackRate, audioBackend]);

  useEffect(() => {
    engineRef.current.setLoop(repeatMode === 'one');
  }, [repeatMode, audioBackend]);

  // Preload next track
  const preloadUpcomingTrack = useCallback(() => {
    if (!isActiveDevice) return;
    if (!settings.preloadNextTrack || settings.preloadMode === 'disabled') return;
    if (engineRef.current.isTransitioning()) return;

    // If wifi_only is selected, check if connection is cellular or metered
    if (settings.preloadMode === 'wifi_only') {
      if (typeof navigator !== 'undefined' && (navigator as any).connection) {
        const conn = (navigator as any).connection;
        if (conn.type === 'cellular' || conn.saveData) return;
      }
    }

    const q = usePlayerStore.getState().queue;
    const idx = usePlayerStore.getState().currentIndex;
    const rMode = usePlayerStore.getState().repeatMode;
    let nextIdx = idx + 1;
    if (nextIdx >= q.length) {
      if (rMode === 'all') {
        nextIdx = 0;
      } else {
        return;
      }
    }
    const nextTrk = q[nextIdx];
    if (nextTrk && currentTrack && nextTrk.id !== currentTrack.id && engineRef.current.getActiveTrackId() === currentTrack.id) {
      scheduleIdle(() => {
        engineRef.current.preloadNextTrack(nextTrk).catch(() => {});
        if (settings.preloadCovers) {
          preloadTrackAssets(nextTrk, [120, 300]).catch(() => {});
        }
      });
    }
  }, [isActiveDevice, settings.preloadNextTrack, settings.preloadMode, settings.preloadCovers, currentTrack]);

  // Handle Track Source Changes & Playback Transitions
  const gaplessTransitionedTrackIdRef = useRef<string | null>(null);
  const crossfadeTriggeredRef = useRef<string | null>(null);
  const prevActiveDeviceRef = useRef<boolean>(isActiveDevice);

  const playActionId = usePlayerStore(s => s.playActionId);
  const isSessionHydrated = usePlayerStore(s => s.isSessionHydrated);

  useEffect(() => {
    cancelStandbyPreload();
    return () => {
      cancelStandbyPreload();
    };
  }, [currentTrack?.id, playActionId, cancelStandbyPreload]);

  useEffect(() => {
    if (!currentTrack) {
      cancelStandbyPreload();
      engineRef.current.pause();
      engineRef.current.setDeckTrackId?.(0, null);
      engineRef.current.setDeckTrackId?.(1, null);
      engineRef.current.setCurrentTrack?.(null);
      prevTrackIdRef.current = null;
      loadedNativeTrackIdRef.current = null;
      latestPositionRef.current = 0;
      latestTrackIdRef.current = null;
      prevIsPlayingRef.current = false;
      setProgress(0);
      setDuration(0);
      return;
    }

    const isNativeAudio = isTauri() && audioBackend !== 'web';
    if (!isNativeAudio && !isInitializedRef.current) return;
    const isPassiveAudio = !isActiveDevice || isSpeakerDj;
    let effectiveAudioSrc = isPassiveAudio ? '' : audioSrc;
    let effectiveIsAvailable = isPassiveAudio ? true : isAvailable;

    if (!isPassiveAudio) {
      if (srcLoading || srcTrackId !== currentTrack.id) {
        const hasLocalDownload = Boolean(useDownloadStore.getState().downloads[currentTrack.id]?.path);
        if (isNativeAudio && !hasLocalDownload && !isOffline()) {
          effectiveAudioSrc = getStreamUrl(currentTrack.id);
          effectiveIsAvailable = true;
        } else {
          if (prevTrackIdRef.current !== currentTrack.id) {
            if (!isNativeAudio && (!effectiveSettings.isCrossfadeEnabled || !usePlayerStore.getState().isPlaying)) {
              engineRef.current.pause();
            }
          }
          return;
        }
      }

      // oxlint-disable-next-line
      if (!effectiveIsAvailable) {
        setIsPlaying(false);
        engineRef.current.pause();
        console.warn('This track is not available offline');
        return;
      }
      if (!effectiveAudioSrc) {
        if (prevTrackIdRef.current !== currentTrack.id) {
          engineRef.current.pause();
        }
        return;
      }
    }
    
    const wasActiveDevice = prevActiveDeviceRef.current;
    const didDeviceBecomeActive = isActiveDevice && !wasActiveDevice;
    prevActiveDeviceRef.current = isActiveDevice;
    
    if (prevTrackIdRef.current === currentTrack.id && !didDeviceBecomeActive) return;

    if (
      gaplessTransitionedTrackIdRef.current === currentTrack.id &&
      engineRef.current.getActiveTrackId() === currentTrack.id
    ) {
      gaplessTransitionedTrackIdRef.current = null;
      prevTrackIdRef.current = currentTrack.id;
      crossfadeTriggeredRef.current = null;
      if (isTauri() && audioBackend !== 'web') {
        loadedNativeTrackIdRef.current = currentTrack.id;
      }
      if (isActiveDevice) {
        scheduleIdle(() => {
          preloadTrackAssets(currentTrack, [120, 300]).catch(() => {});
          preloadUpcomingTrack();
        });
      }
      const engDur = engineRef.current.getDuration();
      if (engDur > 0 && isFinite(engDur)) {
        useAudioStore.getState().setDuration(engDur);
      }
      triggerAudioSessionSync();
      return;
    }

    const isAutoSkip = crossfadeTriggeredRef.current === prevTrackIdRef.current;
    crossfadeTriggeredRef.current = null;
    prevTrackIdRef.current = currentTrack.id;
    if (isActiveDevice) {
      scheduleIdle(() => { preloadTrackAssets(currentTrack, [120, 300]).catch(() => {}); });
    }

    const isPlayingStore = usePlayerStore.getState().isPlaying;
    const isCrossfade = effectiveSettings.isCrossfadeEnabled;
    const durationSec = isAutoSkip ? effectiveSettings.crossfadeDuration : 2;
    
    // Check if the engine was actually playing previously to avoid crossfading when resuming/unpausing
    // Use prevIsPlayingRef to avoid being tricked by queueSlice's triggerPlay() which calls .play() blindly
    const wasPlayingEngine = prevIsPlayingRef.current;
    const isMidTransition = engineRef.current.isTransitioning();

    const snapshot = useHoladStore.getState().snapshot;

    const isJamFollower = Boolean(usePlayerStore.getState().roomId && role !== 'host');
    // A track should only be actively played if the user explicitly commanded playback (playActionId > 0),
    // if the engine was already physically playing across track changes (wasPlayingEngine),
    // or if this client is a Jam follower syncing to the host.
    const isActivelyPlaying = isPlayingStore && (isJamFollower || wasPlayingEngine || playActionId > 0);

    if (isActivelyPlaying && isActiveDevice && !isSpeakerDj) {
      const isNativeAudio = isTauri() && audioBackend !== 'web';
      const activeDeckIdx = engineRef.current.getActiveDeckIndex();
      const activeDeckEl = audioRefs[activeDeckIdx]?.current;
      const isEnginePlayingNow = engineRef.current.getState() === 'playing' || (activeDeckEl ? !activeDeckEl.paused : false);
      const shouldCrossfade = isCrossfade && wasPlayingEngine && isEnginePlayingNow && !didDeviceBecomeActive && !isMidTransition;
      const nextDeckIdx = (!isNativeAudio && shouldCrossfade ? (1 - activeDeckIdx) : activeDeckIdx) as 0 | 1;
      setActiveIndex(nextDeckIdx);
      if (!isNativeAudio) {
        const targetEl = audioRefs[nextDeckIdx]?.current;
        if (targetEl) setAudioElement(targetEl);
      }

      const startTimeSec = initialPosition > 0 ? initialPosition / 1000 : backendSwitchPositionRef.current;

      cancelStandbyPreload();
      triggerAudioSessionSync();
      if (isNativeAudio) {
        loadedNativeTrackIdRef.current = null;
      }
      engineRef.current.playTrack(
        { ...currentTrack, streamUrl: effectiveAudioSrc },
        {
          startTime: startTimeSec,
          immediate: !shouldCrossfade,
          transitionDuration: durationSec,
          crossfade: shouldCrossfade,
        }
      ).then(() => {
        backendSwitchPositionRef.current = 0;
        if (isNativeAudio) {
          loadedNativeTrackIdRef.current = currentTrack.id;
        }
        const newActiveIdx = engineRef.current.getActiveDeckIndex();
        setActiveIndex(newActiveIdx as 0 | 1);
        if (!isNativeAudio) {
          const newEl = audioRefs[newActiveIdx]?.current;
          if (newEl) setAudioElement(newEl);
        }
        triggerAudioSessionSync();
      }).catch((e) => {
        console.warn('Track playback initiation error:', e);
        if (e?.name === 'NotAllowedError') {
          setIsPlaying(false);
          engineRef.current.pause();
          return;
        }
        if (currentTrackRef.current?.id === currentTrack.id) {
          prevTrackIdRef.current = null;
          engineRef.current.pause();
        }
        if (usePlayerStore.getState().isPlaying && isActiveDeviceRef.current) {
          scheduleStreamRecovery('playTrack-error', e);
        } else {
          engineRef.current.pause();
        }
      });

      if (initialPosition > 0) {
        setInitialPosition(0);
      }
    } else {
      const isNativeAudio = isTauri() && audioBackend !== 'web';
      const activeDeckIdx = engineRef.current.getActiveDeckIndex();
      setActiveIndex(activeDeckIdx as 0 | 1);
      if (!isNativeAudio) {
        const activeEl = audioRefs[activeDeckIdx]?.current;
        if (activeEl) setAudioElement(activeEl);
      }

      engineRef.current.setDeckTrackId?.(activeDeckIdx as 0 | 1, currentTrack.id);
      (engineRef.current as any).setCurrentTrack?.(
        effectiveAudioSrc ? { ...currentTrack, streamUrl: effectiveAudioSrc, src: effectiveAudioSrc } : currentTrack
      );

      let targetPosSec = initialPosition > 0 ? initialPosition / 1000 : backendSwitchPositionRef.current;
      if (targetPosSec <= 0 && currentTrack?.id) {
        if (snapshot && snapshot.trackId === currentTrack.id && snapshot.positionMs > 0) {
          targetPosSec = snapshot.positionMs / 1000;
        } else {
          const savedTrack = localStorage.getItem('holad_track');
          const savedTime = localStorage.getItem('holad_time');
          if (savedTrack === currentTrack.id && savedTime) {
            const parsed = parseFloat(savedTime);
            if (!isNaN(parsed) && parsed > 0) {
              targetPosSec = parsed;
            }
          }
        }
      }

      if (targetPosSec > 0) {
        const dur = currentTrack.duration && currentTrack.duration > 0 ? currentTrack.duration : 1;
        useAudioStore.getState().setDuration(dur);
        useAudioStore.getState().setProgress((targetPosSec / dur) * 100);
        latestPositionRef.current = targetPosSec;
        latestTrackIdRef.current = currentTrack.id;
      }

      // On passive clients or in speaker_dj mode, ensure decks remain paused and do NOT load audio
      if (!isActiveDevice || isSpeakerDj) {
        if (wasActiveDevice || prevIsPlayingRef.current || engineRef.current.getState() === 'playing') {
          engineRef.current.pause();
        }
        return;
      }

      if (isNativeAudio) {
        // Preload track in native audio backend paused in standby without autoplay
        loadedNativeTrackIdRef.current = null;
        cancelStandbyPreload();
        const idleHandle = scheduleIdle(() => {
          standbyPreloadCancelRef.current = null;
          engineRef.current.playTrack(
            { ...currentTrack, streamUrl: effectiveAudioSrc },
            {
              startTime: targetPosSec,
              autoplay: false,
              immediate: true,
              crossfade: false,
            }
          ).then(() => {
            backendSwitchPositionRef.current = 0;
            loadedNativeTrackIdRef.current = currentTrack.id;
          }).catch(() => {});
        });
        standbyPreloadCancelRef.current = () => cancelIdle(idleHandle);
        return;
      }

      // For raw streams, let <audio preload="metadata"> use native Range requests without truncating to 64KB,
      // so pressing Play resumes immediately from the same stream without reloading from scratch.
      const isRawStream = effectiveAudioSrc.includes('format=raw');
      const preloadAudioSrc = !isRawStream && effectiveAudioSrc.includes('/api/stream/') && !effectiveAudioSrc.includes('preloadChunk=')
        ? `${effectiveAudioSrc}&preloadChunk=65536`
        : effectiveAudioSrc;
      const deck = (engineRef.current as any).getActiveDeck?.();
      if (deck) {
        cancelStandbyPreload();
        const idleHandle = scheduleIdle(() => {
          standbyPreloadCancelRef.current = null;
          deck.load(preloadAudioSrc, targetPosSec, 'metadata').then(() => {
            backendSwitchPositionRef.current = 0;
          }).catch(() => {});
        });
        standbyPreloadCancelRef.current = () => cancelIdle(idleHandle);
      }
    }
  }, [currentTrack, srcTrackId, audioSrc, srcLoading, isActiveDevice, isSpeakerDj, audioRefs, setAudioElement, effectiveSettings.isCrossfadeEnabled, effectiveSettings.crossfadeDuration, initialPosition, setInitialPosition, setIsPlaying, playActionId, isAvailable, audioBackend, cancelStandbyPreload, webEngineInitTick, role, setProgress, setDuration]);

  const restoredLocalStorageTrackIdRef = useRef<string | null>(null);

  // Handle async initialPosition restoring for the first track
  useEffect(() => {
    const currentIsPlaying = usePlayerStore.getState().isPlaying;
    if (currentTrack?.id && (currentIsPlaying || prevIsPlayingRef.current)) {
      restoredLocalStorageTrackIdRef.current = currentTrack.id;
    }

    let posMs = initialPosition;
    if (
      posMs <= 0 &&
      currentTrack?.id &&
      !currentIsPlaying &&
      !prevIsPlayingRef.current &&
      restoredLocalStorageTrackIdRef.current !== currentTrack.id
    ) {
      const savedTrack = localStorage.getItem('holad_track');
      const savedTime = localStorage.getItem('holad_time');
      if (savedTrack === currentTrack.id && savedTime) {
        const parsedSec = parseFloat(savedTime);
        if (!isNaN(parsedSec) && parsedSec > 0) {
          posMs = Math.round(parsedSec * 1000);
        }
      }
    }

    if (posMs > 0 && currentTrack && audioSrc && !srcLoading) {
      const posSec = posMs / 1000;
      latestPositionRef.current = Math.round(posSec);
      if (currentTrack?.id) {
        latestTrackIdRef.current = currentTrack.id;
        if (initialPosition <= 0) {
          restoredLocalStorageTrackIdRef.current = currentTrack.id;
        }
      }
      const dur = currentTrack.duration && currentTrack.duration > 0 ? currentTrack.duration : 1;
      if (!currentIsPlaying) {
        if (isActiveDevice) {
          const isNativeAudio = isTauri() && audioBackend !== 'web';
          const deck = (engineRef.current as any).getActiveDeck?.();
          if (deck) {
            deck.seek(posSec, dur);
          } else if (isNativeAudio && loadedNativeTrackIdRef.current === currentTrack.id) {
            engineRef.current.seek(posSec);
          }
        }
        useAudioStore.getState().setDuration(dur);
        useAudioStore.getState().setProgress((posSec / dur) * 100);
      }
      if (initialPosition > 0) {
        setInitialPosition(0);
      }
    } else if (
      initialPosition <= 0 &&
      currentTrack?.id &&
      audioSrc &&
      !srcLoading &&
      !currentIsPlaying &&
      !prevIsPlayingRef.current
    ) {
      restoredLocalStorageTrackIdRef.current = currentTrack.id;
    }
  }, [initialPosition, currentTrack, audioSrc, srcLoading, isActiveDevice, setInitialPosition, audioBackend]);

  const previousTrackIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (currentTrack?.id && previousTrackIdRef.current && currentTrack.id !== previousTrackIdRef.current) {
      if (latestTrackIdRef.current === previousTrackIdRef.current) {
        flushPositionToLocalStorage(false);
      }
      const nextInitialPos = initialPosition > 0 ? Math.round(initialPosition / 1000) : 0;
      if (initialPosition <= 0) {
        setProgress(0);
      }
      setDuration(currentTrack.duration || 0);
      latestTrackIdRef.current = currentTrack.id;
      latestPositionRef.current = nextInitialPos;
      accumulatedTimeRef.current = 0;
      syncedRef.current = false;
      try {
        localStorage.setItem('holad_track', currentTrack.id);
        localStorage.setItem('holad_time', nextInitialPos.toString());
        lastLocalStorageWriteRef.current = performance.now();
      } catch {
        // ignore storage errors
      }
      flushPlaybackProgressToServer(false);
    } else if (currentTrack?.id && !previousTrackIdRef.current) {
      latestTrackIdRef.current = currentTrack.id;
      if (initialPosition > 0) {
        latestPositionRef.current = Math.round(initialPosition / 1000);
      }
    }
    previousTrackIdRef.current = currentTrack?.id || null;
  }, [currentTrack?.id, initialPosition, flushPositionToLocalStorage, flushPlaybackProgressToServer]);
  
    // Handle play/pause toggle
    useEffect(() => {
      if (!currentTrack) {
        prevIsPlayingRef.current = false;
        return;
      }
  
      const isHydrated = isSessionHydrated || usePlayerStore.getState().isSessionHydrated;
      const currentPlayActionId = usePlayerStore.getState().playActionId;
      const hasUserTriggeredPlayback = currentPlayActionId > 0 || prevIsPlayingRef.current;

      if (isPlaying && !isHydrated) {
        prevIsPlayingRef.current = false;
        return;
      }

      if (isPlaying && isActiveDevice && !isSpeakerDj && isHydrated && hasUserTriggeredPlayback) {
        if (!prevIsPlayingRef.current) {
          cancelStandbyPreload();
          triggerAudioSessionSync();
          if (currentTrack && engineRef.current.getActiveTrackId() !== currentTrack.id) {
            const fallbackSrc =
              audioSrcRef.current ||
              currentTrack.streamUrl ||
              currentTrack.src ||
              (!isOffline() ? getStreamUrl(currentTrack.id) : '');
            if (fallbackSrc) {
              engineRef.current.setCurrentTrack?.({ ...currentTrack, streamUrl: fallbackSrc, src: fallbackSrc });
            }
          }
          engineRef.current.resume().then(() => {
            triggerAudioSessionSync();
          }).catch((e) => {
            console.error('Playback resume error:', e);
            if (e?.name === 'NotAllowedError') {
              setIsPlaying(false);
            }
          });
        }
      } else if (!isPlaying) {
        if (prevIsPlayingRef.current) {
          flushPositionToLocalStorage(true);
          flushPlaybackProgressToServer(true);
        }
        engineRef.current.pause();
      } else if (isPlaying && (!isActiveDevice || isSpeakerDj || !hasUserTriggeredPlayback)) {
        if (prevIsPlayingRef.current || engineRef.current.getState() === 'playing') {
          engineRef.current.pause();
        }
      }
      prevIsPlayingRef.current = isPlaying;
    }, [isPlaying, currentTrack, isActiveDevice, isSpeakerDj, isSessionHydrated, flushPositionToLocalStorage, flushPlaybackProgressToServer, playActionId, setIsPlaying, cancelStandbyPreload, audioBackend, webEngineInitTick]);

  

  // Audio mode dynamic change in Jam
  useEffect(() => {
    if (roomId !== null) {
      if (audioMode === 'speaker_dj') {
        engineRef.current.pause();
      } else if (audioMode === 'synced_audio' && isPlaying && isActiveDevice) {
        const currentProgress = useAudioStore.getState().progress;
        const engDur = engineRef.current.getDuration();
        const validEngDur = engDur > 0 && isFinite(engDur) ? engDur : 0;
        const validTrackDur = currentTrack?.duration && isFinite(currentTrack.duration) && currentTrack.duration > 0 ? currentTrack.duration : 0;
        const dur = validEngDur || validTrackDur || 0;
        if (dur > 0 && currentProgress > 0) {
          const targetTime = (currentProgress / 100) * dur;
          engineRef.current.seek(targetTime);
        }
        engineRef.current.resume().catch(() => {});
      }
    }
  }, [audioMode, roomId, isPlaying, isActiveDevice, currentTrack?.duration]);

  // Broadcast current playing track to friends (only when actively playing)
  useEffect(() => {
    if (currentTrack && isPlaying) {
      jamSocket.emit('social_presenceUpdate', {
        track: {
          id: currentTrack.id,
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album,
          coverArt: currentTrack.coverArt
        }
      });
    } else {
      jamSocket.emit('social_presenceUpdate', { track: null });
    }
  }, [currentTrack?.id, isPlaying]);

  // Sleep timer: sync declaratively to Rust in native mode; execute in JS in web mode
  useEffect(() => {
    const isNativeAudio = isTauri() && audioBackend !== 'web';
    if (isNativeAudio) {
      const mode: 'none' | 'time' | 'track_end' =
        sleepTimer.type === 'time' && sleepTimer.endTime
          ? 'time'
          : sleepTimer.type === 'track_end'
          ? 'track_end'
          : 'none';
      invoke('audio_set_sleep_timer', {
        mode,
        endTimeMs: mode === 'time' ? sleepTimer.endTime : null,
      }).catch(() => {});
      return;
    }

    let interval: ReturnType<typeof setInterval>;
    if (sleepTimer.type === 'time' && sleepTimer.endTime && isPlaying) {
      interval = setInterval(() => {
        if (Date.now() >= sleepTimer.endTime!) {
          setIsPlaying(false);
          setSleepTimer(null);
        }
      }, 1000);
    }
    return () => clearInterval(interval);
  }, [audioBackend, sleepTimer, isPlaying, setIsPlaying, setSleepTimer]);

  // Unlock audio context safely on first user gesture without premature playback
  useEffect(() => {
    if (isTauri() && audioBackend !== 'web') return;
    const handleInteraction = () => {
      if (isTauri() && useSettingsStore.getState().audioBackend !== 'web') return;
      engineRef.current.getWebAudioPipeline()?.unlockContext();
      // Force unlock empty HTML Audio elements only on mobile when queue is empty,
      // so desktop clicks never overwrite src with data:audio/wav or trigger CSP warnings.
      const pState = usePlayerStore.getState();
      const engState = engineRef.current.getState();
      const isPlaybackStartingOrActive =
        !isMobilePlatform() || pState.queue.length > 0 || pState.isPlaying || engState === 'playing' || engState === 'loading';
      const silentWav = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
      if (!isPlaybackStartingOrActive && audioRefs[0].current && audioRefs[0].current.paused && !audioRefs[0].current.src) {
        audioRefs[0].current.src = silentWav;
        audioRefs[0].current.play().then(() => {
          const curStore = usePlayerStore.getState();
          const curEngState = engineRef.current.getState();
          if (!curStore.isPlaying && curEngState !== 'playing' && curEngState !== 'loading' && audioRefs[0].current?.src === silentWav) {
            audioRefs[0].current.pause();
          }
        }).catch(() => {});
      }
      if (!isPlaybackStartingOrActive && audioRefs[1].current && audioRefs[1].current.paused && !audioRefs[1].current.src) {
        audioRefs[1].current.src = silentWav;
        audioRefs[1].current.play().then(() => {
          if (audioRefs[1].current?.src === silentWav) {
            audioRefs[1].current.pause();
          }
        }).catch(() => {});
      }
      
      document.removeEventListener('click', handleInteraction);
      document.removeEventListener('touchstart', handleInteraction);
      document.removeEventListener('pointerdown', handleInteraction);
      document.removeEventListener('keydown', handleInteraction);
    };
    document.addEventListener('click', handleInteraction);
    document.addEventListener('touchstart', handleInteraction, { passive: true });
    document.addEventListener('pointerdown', handleInteraction, { passive: true });
    document.addEventListener('keydown', handleInteraction, { passive: true });
    return () => {
      document.removeEventListener('click', handleInteraction);
      document.removeEventListener('touchstart', handleInteraction);
      document.removeEventListener('pointerdown', handleInteraction);
      document.removeEventListener('keydown', handleInteraction);
    };
  }, [audioBackend, audioRefs]);

  const currentTrackRef = useRef(currentTrack);
  useEffect(() => {
    currentTrackRef.current = currentTrack;
  }, [currentTrack]);

  const isPlayingRef = useRef(isPlaying);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const roleRef = useRef(role);
  useEffect(() => {
    roleRef.current = role;
  }, [role]);

  const attemptStreamRecovery = useCallback((reason: string) => {
    const track = currentTrackRef.current;
    if (!track || !usePlayerStore.getState().isPlaying || !isActiveDeviceRef.current) return;
    if (isOffline()) {
      needsOnlineRecoveryRef.current = true;
      return;
    }
    const isNativeAudio = isTauri() && useSettingsStore.getState().audioBackend !== 'web';
    const streamUrl = audioSrcRef.current || track.streamUrl || track.src || (isNativeAudio ? getStreamUrl(track.id) : '');
    if (!streamUrl) return;

    const resumePos = Math.max(0, latestPositionRef.current || engineRef.current.getCurrentTime() || 0);
    console.warn(`[useAudioEngine] Recovering stream (${reason}) from ${resumePos.toFixed(1)}s`);
    engineRef.current.playTrack(
      { ...track, streamUrl },
      {
        startTime: resumePos,
        autoplay: true,
        immediate: true,
        crossfade: false,
      }
    ).then(() => {
      recoveryAttemptsRef.current = 0;
      needsOnlineRecoveryRef.current = false;
    }).catch((err) => {
      if (err?.name === 'NotAllowedError') {
        setIsPlaying(false);
        return;
      }
      if (!usePlayerStore.getState().isPlaying || !isActiveDeviceRef.current) return;
      if (isOffline()) {
        needsOnlineRecoveryRef.current = true;
        return;
      }
      if (recoveryAttemptsRef.current >= 4) {
        needsOnlineRecoveryRef.current = true;
        return;
      }
      if (recoveryTimerRef.current) return;
      const delays = [1500, 3000, 6000, 12000];
      const delay = delays[Math.min(recoveryAttemptsRef.current, delays.length - 1)];
      recoveryAttemptsRef.current += 1;
      recoveryTimerRef.current = setTimeout(() => {
        recoveryTimerRef.current = null;
        attemptStreamRecovery(`retry:${reason}`);
      }, delay);
    });
  }, [setIsPlaying]);

  const scheduleStreamRecovery = useCallback((reason: string, err?: any) => {
    if (err?.name === 'NotAllowedError') {
      setIsPlaying(false);
      return;
    }
    if (!usePlayerStore.getState().isPlaying || !isActiveDeviceRef.current || !currentTrackRef.current) return;
    if (isOffline()) {
      needsOnlineRecoveryRef.current = true;
      return;
    }
    if (recoveryAttemptsRef.current >= 4) {
      needsOnlineRecoveryRef.current = true;
      return;
    }
    if (recoveryTimerRef.current) return;
    const delays = [1500, 3000, 6000, 12000];
    const delay = delays[Math.min(recoveryAttemptsRef.current, delays.length - 1)];
    recoveryAttemptsRef.current += 1;
    recoveryTimerRef.current = setTimeout(() => {
      recoveryTimerRef.current = null;
      attemptStreamRecovery(reason);
    }, delay);
  }, [attemptStreamRecovery, setIsPlaying]);

  useEffect(() => {
    recoveryAttemptsRef.current = 0;
    needsOnlineRecoveryRef.current = false;
    clearRecoveryTimers();
    return () => {
      clearRecoveryTimers();
    };
  }, [currentTrack?.id, clearRecoveryTimers]);

  useEffect(() => {
    if (!isPlaying) {
      recoveryAttemptsRef.current = 0;
      needsOnlineRecoveryRef.current = false;
      clearRecoveryTimers();
    }
  }, [isPlaying, clearRecoveryTimers]);

  useEffect(() => {
    const handleOnline = () => {
      if (isTauri() && useSettingsStore.getState().audioBackend !== 'web') return;
      if (needsOnlineRecoveryRef.current && usePlayerStore.getState().isPlaying && isActiveDeviceRef.current && currentTrackRef.current) {
        recoveryAttemptsRef.current = 0;
        attemptStreamRecovery('network-online');
      }
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [attemptStreamRecovery]);

  // Save progress to Holad server (every 6s during playback in web mode; localStorage only in Rust mode)
  useEffect(() => {
    const interval = setInterval(() => {
      const isJamUrl = isJamPath();
      if (currentTrackRef.current && roleRef.current !== 'listener' && !isJamUrl && isPlayingRef.current) {
        flushPositionToLocalStorage();
        if (!isTauri() || useSettingsStore.getState().audioBackend === 'web') {
          flushPlaybackProgressToServer(false);
        }
      }
    }, 6000);
    return () => clearInterval(interval);
  }, [flushPositionToLocalStorage, flushPlaybackProgressToServer]);

  // Time and playback updates
  const accumulatedTimeRef = useRef(0);
  const lastTimeRef = useRef(0);
  const trackIdRef = useRef<string | null>(null);
  const syncedRef = useRef<boolean>(false);
  const isSeekingRef = useRef(isSeeking);
  useEffect(() => {
    isSeekingRef.current = isSeeking;
  }, [isSeeking]);

  useEffect(() => {
    const engine = engineRef.current;

    const handleTimeUpdate = (currentTime: number, emittedTrackId?: string) => {
      if (emittedTrackId && currentTrack && emittedTrackId !== currentTrack.id) return;
      if (!isSeekingRef.current && currentTrack && isActiveDevice) {
        recoveryAttemptsRef.current = 0;
        needsOnlineRecoveryRef.current = false;
        lastTimeUpdateAtRef.current = Date.now();
        if (bufferingWatchdogRef.current) {
          clearTimeout(bufferingWatchdogRef.current);
          bufferingWatchdogRef.current = null;
        }
        if (trackIdRef.current !== currentTrack.id) {
          trackIdRef.current = currentTrack.id;
          accumulatedTimeRef.current = 0;
          lastTimeRef.current = currentTime;
          syncedRef.current = false;
        }

        const delta = Math.abs(currentTime - lastTimeRef.current);
        if (delta > 0 && delta < 1) {
          accumulatedTimeRef.current += delta;
        }
        lastTimeRef.current = currentTime;

        const engDur = engine.getDuration();
        const validEngDur = engDur > 0 && isFinite(engDur) ? engDur : 0;
        const validTrackDur = currentTrack.duration && isFinite(currentTrack.duration) && currentTrack.duration > 0 ? currentTrack.duration : 0;
        const dur = validEngDur || validTrackDur || 1;
        if (duration !== dur) setDuration(dur);

        const pct = (currentTime / dur) * 100;
        setProgress(pct);

        latestPositionRef.current = currentTime;
        latestTrackIdRef.current = currentTrack.id;

        const now = performance.now();
        if (now - lastLocalStorageWriteRef.current >= 2500) {
          flushPositionToLocalStorage();
        }

        if (!syncedRef.current && (accumulatedTimeRef.current >= 30 || accumulatedTimeRef.current / currentTrack.duration >= 0.5)) {
          syncedRef.current = true;
          const now = Date.now();
          useHistoryStore.getState().addTrackToHistory(currentTrack, now);
          pushHistoryEntry(currentTrack, now).catch(err => console.warn('[History] Push error:', err));
          useHoladStore.getState().sendRemoteCommand('syncHistory', { track: currentTrack, playedAt: now });
        }

        // Auto crossfade trigger (web mode only; Rust owns auto-crossfade in native mode)
        if (!isTauri() || audioBackend === 'web') {
          const pStore = usePlayerStore.getState();
          const isJamSession = Boolean(pStore.roomId);
          const canAdvanceTrack = !isJamSession || pStore.role === 'host' || pStore.role === 'cohost';
          const isEngineOnCurrentTrack = engine.getActiveTrackId() === currentTrack.id;
          const actualDur = validEngDur || validTrackDur || 0;

          const effectiveCrossfade = actualDur <= 3
            ? 0
            : Math.min(effectiveSettings.crossfadeDuration, actualDur * 0.35);

          if (
            canAdvanceTrack &&
            isEngineOnCurrentTrack &&
            effectiveSettings.isCrossfadeEnabled &&
            effectiveCrossfade > 0 &&
            actualDur > 0 &&
            currentTrack.id !== crossfadeTriggeredRef.current &&
            !engine.isTransitioning()
          ) {
            const remaining = actualDur - currentTime;
            if (remaining >= 0 && remaining <= effectiveCrossfade && currentTime > 0) {
              crossfadeTriggeredRef.current = currentTrack.id;
              if (isJamSession) {
                jamSocket.trackEnded(currentTrack.id, pStore.currentIndex, pStore.repeatMode);
              } else {
                nextTrack();
              }
            }
          }
        }
      }
    };

    const handleEnded = (emittedTrackId?: string) => {
      flushPositionToLocalStorage();
      // In Rust mode, Rust owns track advancement, premature-EOF recovery, and sleep timer
      if (isTauri() && audioBackend !== 'web') return;
      if (!currentTrack) return;
      if (emittedTrackId && emittedTrackId !== currentTrack.id) return;
      const pStore = usePlayerStore.getState();
      if (!pStore.isPlaying) return;
      const isJamSession = Boolean(pStore.roomId);
      if (isJamSession && pStore.role !== 'host' && pStore.role !== 'cohost') return;
      if (role === 'listener') return;
      if (sleepTimer.type === 'track_end') {
        setIsPlaying(false);
        setSleepTimer(null);
        return;
      }

      if (engine.isTransitioning()) return;
      if (crossfadeTriggeredRef.current === currentTrack.id) {
        // If nextTrack() already switched to another track in the store, don't advance again.
        // Otherwise crossfade did not actually start/advance, so allow normal end handling.
        const storeCurrentTrack = pStore.queue[pStore.currentIndex];
        if (storeCurrentTrack?.id !== currentTrack.id) return;
        crossfadeTriggeredRef.current = null;
      }

      const deck = (engine as any).getActiveDeck?.();
      const currentTime = deck ? deck.getCurrentTime() : engine.getCurrentTime();
      const engDur = engine.getDuration();
      const actualDur = (engDur > 0 && isFinite(engDur)) ? engDur : (currentTrack.duration || 0);

      // Защита от преждевременного EOF / обрыва сетевого стрима при переключении аудиоустройств или паузе
      if (actualDur > 3 && currentTime < actualDur - 2.5) {
        console.warn(`[AudioEngine] Premature stream end detected at ${currentTime.toFixed(1)}s / ${actualDur.toFixed(1)}s. Recovering stream instead of skipping track.`);
        if (isOffline()) {
          needsOnlineRecoveryRef.current = true;
          return;
        }
        if (deck) {
          deck.load(audioSrc, currentTime, 'auto').then(() => {
            if (usePlayerStore.getState().isPlaying) {
              deck.play().catch(() => {});
            }
          }).catch((err: any) => {
            scheduleStreamRecovery('premature-ended', err);
          });
        } else {
          const streamUrl = audioSrc || currentTrack.streamUrl || currentTrack.src || (isTauri() && audioBackend !== 'web' && !isOffline() ? getStreamUrl(currentTrack.id) : '');
          if (streamUrl) {
            engine.playTrack(
              { ...currentTrack, streamUrl },
              { startTime: currentTime, autoplay: true, immediate: true, crossfade: false }
            ).catch((err: any) => {
              scheduleStreamRecovery('native-premature-ended', err);
            });
          }
        }
        return;
      }
      
      if (isJamSession) {
        jamSocket.trackEnded(currentTrack.id, pStore.currentIndex, pStore.repeatMode);
      } else {
        nextTrack();
      }
    };

    const handleRequestPreload = () => {
      if (!isActiveDevice) return;
      preloadUpcomingTrack();
    };

    const handleProgress = (pct: number) => {
      if (!isActiveDevice) return;
      if (typeof pct === 'number' && isFinite(pct)) {
        useAudioStore.getState().setBuffered(pct);
      }
    };

    const handleTrackTransitioned = (newTrackId?: string | null) => {
      flushPositionToLocalStorage();
      // In Rust mode, Rust drives queue transitions via native-queue-changed
      if (isTauri() && audioBackend !== 'web') return;
      const pStore = usePlayerStore.getState();
      if (!pStore.isPlaying) return;
      const isJamSession = Boolean(pStore.roomId);
      if (isJamSession && pStore.role !== 'host' && pStore.role !== 'cohost') return;
      if (role === 'listener') return;
      if (sleepTimer.type === 'track_end') {
        setIsPlaying(false);
        setSleepTimer(null);
        return;
      }

      if (newTrackId) {
        gaplessTransitionedTrackIdRef.current = newTrackId;
      }

      const storeCurrentTrack = pStore.queue[pStore.currentIndex];
      if (newTrackId && storeCurrentTrack?.id === newTrackId) {
        return;
      }

      if (isJamSession && currentTrack) {
        jamSocket.trackEnded(currentTrack.id, pStore.currentIndex, pStore.repeatMode);
      } else {
        nextTrack();
      }
    };

    const handleError = (err: any) => {
      // In Rust mode, Rust owns retry/recovery
      if (isTauri() && audioBackend !== 'web') return;
      if (usePlayerStore.getState().isPlaying && isActiveDevice) {
        scheduleStreamRecovery('engine-error', err);
      }
    };

    const handleBuffering = (isBuffering: boolean) => {
      // In Rust mode, Rust owns buffering watchdog recovery
      if (isTauri() && audioBackend !== 'web') return;
      if (isBuffering && usePlayerStore.getState().isPlaying && isActiveDevice) {
        if (!bufferingWatchdogRef.current) {
          const bufferedAtStart = engine.getBufferedPercent?.(duration || currentTrack.duration) ?? 0;
          bufferingWatchdogRef.current = setTimeout(() => {
            bufferingWatchdogRef.current = null;
            const bufferedNow = engine.getBufferedPercent?.(duration || currentTrack.duration) ?? 0;
            const bufferGrowing = bufferedNow > bufferedAtStart + 1;
            if (
              !bufferGrowing &&
              usePlayerStore.getState().isPlaying &&
              isActiveDeviceRef.current &&
              Date.now() - lastTimeUpdateAtRef.current >= 11500
            ) {
              attemptStreamRecovery('buffering-watchdog');
            }
          }, 12000);
        }
      } else if (!isBuffering && bufferingWatchdogRef.current) {
        clearTimeout(bufferingWatchdogRef.current);
        bufferingWatchdogRef.current = null;
      }
    };

    engine.on('timeupdate', handleTimeUpdate);
    engine.on('ended', handleEnded);
    engine.on('requestPreload', handleRequestPreload);
    engine.on('progress', handleProgress);
    engine.on('trackTransitioned', handleTrackTransitioned);
    engine.on('error', handleError);
    engine.on('buffering', handleBuffering);

    return () => {
      engine.off('timeupdate', handleTimeUpdate);
      engine.off('ended', handleEnded);
      engine.off('requestPreload', handleRequestPreload);
      engine.off('progress', handleProgress);
      engine.off('trackTransitioned', handleTrackTransitioned);
      engine.off('error', handleError);
      engine.off('buffering', handleBuffering);
    };
  }, [currentTrack, isActiveDevice, duration, role, sleepTimer, effectiveSettings.isCrossfadeEnabled, effectiveSettings.crossfadeDuration, nextTrack, preloadUpcomingTrack, setDuration, setProgress, setIsPlaying, setSleepTimer, flushPositionToLocalStorage, audioSrc, audioBackend, scheduleStreamRecovery, attemptStreamRecovery]);

  // Holad Syncing: only broadcast if there are multiple devices in the room (remote controller/listener)
  const holadDevices = useHoladStore(s => s.devices);
  const hasRemoteDevices = holadDevices.length > 1;

  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    if (isPlaying && isActiveDevice && isHoladConnected && hasRemoteDevices) {
      const emitSync = () => {
        const roomId = useHoladStore.getState().roomId;
        if (roomId) {
          useHoladStore.getState().socket?.emit('holad_syncTime', {
            roomId,
            currentTime: engineRef.current.getCurrentTime(),
          });
        }
      };

      // Emit immediately on resume/track start
      emitSync();

      // Drift sync interval every 12 seconds
      interval = setInterval(emitSync, 12000);
    }
    return () => clearInterval(interval);
  }, [isPlaying, isActiveDevice, isHoladConnected, hasRemoteDevices]);

  const handleCustomSeekEnd = useCallback((val: number) => {
    const dur = duration || currentTrack?.duration || 0;
    if (dur > 0 && typeof val === 'number' && isFinite(val)) {
      const safeVal = Math.max(0, Math.min(1, val));
      latestPositionRef.current = safeVal * dur;
      if (currentTrack?.id) {
        latestTrackIdRef.current = currentTrack.id;
      }
    }
    handleSeekEnd(val);
  }, [duration, currentTrack?.id, currentTrack?.duration, handleSeekEnd]);

  return {
    get progress() {
      return useAudioStore.getState().progress;
    },
    setProgress,
    duration,
    setDuration,
    isSeeking,
    setIsSeeking,
    handleSeekChange,
    handleSeekEnd: handleCustomSeekEnd,
    activeIndex,
  };
}
