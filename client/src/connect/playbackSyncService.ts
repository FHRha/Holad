import { Socket } from 'socket.io-client';
import { usePlayerStore } from '../store/playerStore';
import { useAudioStore } from '../store/audioStore';
import { useSettingsStore } from '../store/settingsStore';
import { getAudioEngine } from '../audio/AudioEngine';
import { useHoladStore } from '../store/holadStore';
import type { PlaybackSnapshot, TrackCompact } from './types';

let isApplyingRemoteState = false;
let unsubscribeStore: (() => void) | null = null;
let unsubscribeSettings: (() => void) | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let debounceTimer: any = null;
let lastSyncTimestamp = 0;

/**
 * Returns whether remote state is currently being applied to prevent echo loops.
 */
export function getIsApplyingRemoteState(): boolean {
  return isApplyingRemoteState;
}

/**
 * Sets the remote state application flag and keeps the Zustand store synchronized.
 */
export function setIsApplyingRemoteState(val: boolean): void {
  isApplyingRemoteState = val;
  try {
    const store = useHoladStore.getState();
    if (store && store.isApplyingRemoteState !== val) {
      useHoladStore.setState({ isApplyingRemoteState: val });
    }
  } catch {
    // Store might not be initialized yet
  }
}

/**
 * Returns the current playback position in milliseconds.
 */
export function getCurrentPositionMs(playerStore: any): number {
  const engine = getAudioEngine();
  if (engine) {
    const t = engine.getCurrentTime();
    if (typeof t === 'number' && isFinite(t) && t > 0) {
      return Math.round(t * 1000);
    }
  }
  const audioStore = useAudioStore.getState();
  const track = playerStore.queue?.[playerStore.currentIndex];
  const duration = audioStore.duration || track?.duration || 0;
  return Math.round(((audioStore.progress / 100) * duration) * 1000);
}

/**
 * Starts the 8-second background heartbeat when this device is the active master.
 */
export function startHeartbeat(socket: Socket | null, roomId: string | null, deviceId: string): void {
  stopHeartbeat();
  if (!socket || !roomId) return;

  heartbeatTimer = setInterval(() => {
    const holad = useHoladStore.getState();
    const currentSocket = holad.socket || socket;
    const currentRoom = holad.roomId || roomId;
    const currentDevice = holad.deviceId || deviceId;

    if (!currentSocket || !currentRoom || holad.activeDeviceId !== currentDevice) {
      stopHeartbeat();
      return;
    }

    const playerStore = usePlayerStore.getState();
    const positionMs = getCurrentPositionMs(playerStore);

    currentSocket.emit('holad_heartbeat', {
      roomId: currentRoom,
      deviceId: currentDevice,
      positionMs,
      isPlaying: playerStore.isPlaying,
      playbackRate: playerStore.playbackRate || 1,
    });
  }, 8000);
}

/**
 * Stops the background heartbeat.
 */
export function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/**
 * Throttles or debounces high-frequency room state emissions to avoid flooding the socket.
 */
export function throttledSyncState(
  socket: Socket | null,
  roomId: string | null,
  deviceId: string,
  state: any,
  intervalMs = 300
): void {
  if (!socket || !roomId) return;
  const now = Date.now();
  if (now - lastSyncTimestamp >= intervalMs) {
    lastSyncTimestamp = now;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    socket.emit('holad_updateState', { roomId, deviceId, ...state });
  } else {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      lastSyncTimestamp = Date.now();
      debounceTimer = null;
      socket.emit('holad_updateState', { roomId, deviceId, ...state });
    }, intervalMs - (now - lastSyncTimestamp));
  }
}

/**
 * Cleans up existing subscriptions to player and settings stores.
 */
export function cleanupPlaybackSubscriptions(): void {
  stopHeartbeat();
  if (unsubscribeStore) {
    unsubscribeStore();
    unsubscribeStore = null;
  }
  if (unsubscribeSettings) {
    unsubscribeSettings();
    unsubscribeSettings = null;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

/**
 * Pushes the active master's current playback state and compact queue to the room SSOT.
 */
export function pushActivePlaybackSnapshot(
  socket: Socket | null,
  roomId: string | null,
  deviceId: string,
  lastPausedAt: number | null = null,
  overridePositionMs?: number
): void {
  if (!socket || !roomId) return;
  const state = usePlayerStore.getState();
  const positionMs = typeof overridePositionMs === 'number'
    ? overridePositionMs
    : (state.initialPosition && state.initialPosition > 0
        ? Math.round(state.initialPosition)
        : getCurrentPositionMs(state));
  const currentTrack = state.queue?.[state.currentIndex];

  const compactQueue: TrackCompact[] = (state.queue || []).map(t => ({
    id: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album,
    duration: t.duration,
    coverArt: t.coverArt,
  }));

  const patch: Partial<PlaybackSnapshot> = {
    roomId,
    trackId: currentTrack?.id ?? null,
    currentIndex: state.currentIndex,
    queue: compactQueue,
    positionMs,
    isPlaying: state.isPlaying,
    playbackRate: state.playbackRate || 1,
    isShuffle: state.isShuffle,
    repeatMode: state.repeatMode,
    queueVersion: state.queueVersion || '',
  };

  socket.emit('holad_updateSnapshot', patch);

  socket.emit('holad_updateState', {
    roomId,
    deviceId,
    isPlaying: state.isPlaying,
    currentIndex: state.currentIndex,
    queue: state.queue,
    currentTime: positionMs / 1000,
    positionMs,
    playbackRate: state.playbackRate || 1,
    isShuffle: state.isShuffle,
    repeatMode: state.repeatMode,
    queueVersion: state.queueVersion || '',
    accentColor: useSettingsStore.getState().accentColor,
    customColors: useSettingsStore.getState().customColors,
    lastPausedAt: !state.isPlaying ? (lastPausedAt || Date.now()) : null,
  });
}

/**
 * Subscribes to local player and settings store changes.
 * Propagates local state changes to connected Holad room peers when this device
 * is the active master, or forwards remote control commands when another device is active.
 */
export function setupPlaybackSubscriptions(): void {
  cleanupPlaybackSubscriptions();

  unsubscribeStore = usePlayerStore.subscribe((state, prevState) => {
    if (isApplyingRemoteState || useHoladStore.getState().isApplyingRemoteState) return;
    if (!state.isSessionHydrated) return;

    const holad = useHoladStore.getState();
    const currentActive = holad.activeDeviceId;
    const currentDeviceId = holad.deviceId;
    const currentSocket = holad.socket;
    const roomId = holad.roomId;

    if (!currentSocket || !roomId) {
      stopHeartbeat();
      return;
    }

    if (currentActive === currentDeviceId) {
      // 1. ACTIVE MASTER DEVICE
      if (!heartbeatTimer) {
        startHeartbeat(currentSocket, roomId, currentDeviceId);
      }

      const isPlayingChanged = state.isPlaying !== prevState?.isPlaying;
      const indexChanged = state.currentIndex !== prevState?.currentIndex;
      const queueChanged = state.queue !== prevState?.queue || state.queue?.length !== prevState?.queue?.length;
      const rateChanged = state.playbackRate !== prevState?.playbackRate;
      const shuffleChanged = state.isShuffle !== prevState?.isShuffle;
      const repeatChanged = state.repeatMode !== prevState?.repeatMode;
      const queueVersionChanged = state.queueVersion !== prevState?.queueVersion;
      const justHydratedWithEmptyServer =
        !prevState?.isSessionHydrated &&
        state.isSessionHydrated &&
        state.queue.length > 0 &&
        (!holad.snapshot || !Array.isArray(holad.snapshot.queue) || holad.snapshot.queue.length === 0);

      if (isPlayingChanged || indexChanged || queueChanged || rateChanged || shuffleChanged || repeatChanged || queueVersionChanged || justHydratedWithEmptyServer) {
        const prevTrackId = prevState?.queue?.[prevState?.currentIndex]?.id;
        const nextTrackId = state.queue?.[state.currentIndex]?.id;
        const trackChanged = indexChanged || (prevTrackId !== nextTrackId);
        // On track/index change, engine.getCurrentTime() may still hold the previous track's position
        // before the engine finishes loading the new track; use initialPosition (in ms, 0 on skip).
        const positionMs = trackChanged ? Math.round(state.initialPosition || 0) : getCurrentPositionMs(state);

        pushActivePlaybackSnapshot(currentSocket, roomId, currentDeviceId, holad.lastPausedAt, positionMs);
      }
    } else if (currentActive) {
      // 2. PASSIVE DEVICE (another device is active)
      stopHeartbeat();

      const queueChanged = state.queue !== prevState?.queue || state.queue?.length !== prevState?.queue?.length;
      const indexChanged = state.currentIndex !== prevState?.currentIndex;
      const isPlayingChanged = state.isPlaying !== prevState?.isPlaying;
      const shuffleChanged = state.isShuffle !== prevState?.isShuffle;
      const repeatChanged = state.repeatMode !== prevState?.repeatMode;
      const rateChanged = state.playbackRate !== prevState?.playbackRate;

      if (shuffleChanged) {
        currentSocket.emit('holad_remoteCommand', {
          type: 'shuffle',
          payload: state.isShuffle,
        });
      } else if (queueChanged) {
        currentSocket.emit('holad_remoteCommand', {
          type: 'setQueue',
          payload: { queue: state.queue, currentIndex: state.currentIndex },
        });
      } else if (indexChanged && state.currentIndex >= 0) {
        currentSocket.emit('holad_remoteCommand', {
          type: 'setTrack',
          payload: state.currentIndex,
        });
      }

      if (isPlayingChanged) {
        currentSocket.emit('holad_remoteCommand', {
          type: state.isPlaying ? 'play' : 'pause',
        });
      }

      if (repeatChanged) {
        currentSocket.emit('holad_remoteCommand', {
          type: 'repeat',
          payload: state.repeatMode,
        });
      }

      if (rateChanged) {
        currentSocket.emit('holad_remoteCommand', {
          type: 'playbackRate',
          payload: state.playbackRate,
        });
      }
    } else {
      stopHeartbeat();
    }
  });

  unsubscribeSettings = useSettingsStore.subscribe((state, prevState) => {
    if (isApplyingRemoteState || useHoladStore.getState().isApplyingRemoteState) return;

    const accentColorChanged = state.accentColor !== prevState?.accentColor;
    const customColorsChanged = state.customColors !== prevState?.customColors;
    const holad = useHoladStore.getState();
    const currentSocket = holad.socket;
    const currentDeviceId = holad.deviceId;

    if (accentColorChanged || customColorsChanged) {
      currentSocket?.emit('holad_updateSettings', {
        roomId: holad.roomId,
        deviceId: currentDeviceId,
        accentColor: state.accentColor,
        customColors: state.customColors,
      });
    }
  });
}
