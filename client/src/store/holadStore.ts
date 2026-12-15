import { create } from 'zustand';
import { toast } from 'sonner';
import i18n from '../i18n';
import { usePlayerStore } from './playerStore';
import { useAudioStore } from './audioStore';
import { useSettingsStore } from './settingsStore';
import { useHistoryStore } from './historyStore';
import { useAuthStore } from './authStore';
import { getCoverArtUrl } from '../api/subsonic';
import { syncHistoryWithServer, pushHistoryBatch } from '../api/history';
import {
  createConnectTransport,
  type ConnectTransport,
  type TransportSocketAdapter,
} from '../services/connectTransport';
import {
  generateDeviceId,
  getDeviceName,
  handleRemoteCommand,
  setupPlaybackSubscriptions,
  cleanupPlaybackSubscriptions,
  setIsApplyingRemoteState as setSyncApplyingRemoteState,
  getCurrentPositionMs,
} from '../connect';
import { pushActivePlaybackSnapshot } from '../connect/playbackSyncService';
import type { PlaybackSnapshot, HoladDevice, HoladAuthErrorPayload } from '../connect/types';

export type { HoladDevice };

export const MAX_RECONNECT_ATTEMPTS = 5;

export interface HoladState {
  socket: TransportSocketAdapter | null;
  devices: HoladDevice[];
  activeDeviceId: string | null;
  deviceId: string;
  deviceName: string;
  roomId: string | null;
  connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
  connectError: string | null;
  reconnectAttempts: number;
  snapshot: PlaybackSnapshot | null;
  clientOffset: number;
  isRemotePlaying: boolean;
  lastPausedAt: number | null;
  connect: (roomId: string, isAutoRetry?: boolean) => void;
  refreshDevices: () => void;
  disconnect: (keepError?: boolean) => void;
  transferPlayback: (targetDeviceId: string) => void;
  setActiveDevice: (deviceId: string) => void;
  sendRemoteCommand: (type: string, payload?: any) => void;
  triggerManualSync: () => Promise<void>;
  isApplyingRemoteState: boolean;
  setIsApplyingRemoteState: (val: boolean) => void;
  setupStoreSubscriptions: () => void;
}

let uiTickerTimer: ReturnType<typeof setInterval> | null = null;
let visibilityListenerAttached = false;
let fallbackToSocketIo = false;
let lastOfflinePendingToastAt = 0;
const OFFLINE_PENDING_TOAST_COOLDOWN_MS = 15000;
const OFFLINE_PENDING_TOAST_DELAY_MS = 8000;
let offlinePendingToastTimer: ReturnType<typeof setTimeout> | null = null;

function clearOfflinePendingToastTimer() {
  if (offlinePendingToastTimer) {
    clearTimeout(offlinePendingToastTimer);
    offlinePendingToastTimer = null;
  }
}

function showOfflinePendingToast(deviceName: string) {
  const now = Date.now();
  if (now - lastOfflinePendingToastAt < OFFLINE_PENDING_TOAST_COOLDOWN_MS) {
    return;
  }
  lastOfflinePendingToastAt = now;
  const fallback = `${deviceName} disconnected from Holad Connect, but is still marked as primary. Wait for the check to finish or switch the primary device manually.`;
  const message = i18n?.t
    ? i18n.t('player.primary_device_offline_pending', { device: deviceName, defaultValue: fallback })
    : fallback;
  toast.warning(message, {
    id: 'holad-primary-offline-pending',
    duration: 6000,
    className: 'max-w-[calc(100vw-2rem)] sm:max-w-md break-words whitespace-normal',
  });
}

function notifyActiveDeviceOfflinePending(deviceName: string, immediate = false) {
  if (immediate) {
    clearOfflinePendingToastTimer();
    showOfflinePendingToast(deviceName);
    return;
  }
  if (offlinePendingToastTimer) {
    return;
  }
  offlinePendingToastTimer = setTimeout(() => {
    offlinePendingToastTimer = null;
    showOfflinePendingToast(deviceName);
  }, OFFLINE_PENDING_TOAST_DELAY_MS);
}

function recalculatePassiveProgress() {
  const { snapshot, clientOffset, activeDeviceId, deviceId } = useHoladStore.getState();
  if (!snapshot) return;
  const isPassive = activeDeviceId !== deviceId;
  if (!isPassive) return;

  const audioStore = useAudioStore.getState();
  if (audioStore.isSeeking) return;

  const playerStore = usePlayerStore.getState();
  const currentTrack = (snapshot.queue && snapshot.currentIndex >= 0 && snapshot.currentIndex < snapshot.queue.length)
    ? snapshot.queue[snapshot.currentIndex]
    : playerStore.queue[snapshot.currentIndex];

  const trackDurSec = currentTrack?.duration && currentTrack.duration > 0
    ? currentTrack.duration
    : (audioStore.duration || 1);
  const trackDurationMs = trackDurSec * 1000;

  if (snapshot.isPlaying) {
    const nowServer = Date.now() - clientOffset;
    const elapsed = (nowServer - snapshot.timestamp) * (snapshot.playbackRate || 1);
    const posMs = Math.min(snapshot.positionMs + Math.max(0, elapsed), trackDurationMs);
    audioStore.setProgress((posMs / trackDurationMs) * 100);
  } else {
    audioStore.setProgress((Math.min(snapshot.positionMs, trackDurationMs) / trackDurationMs) * 100);
  }
}

function startPassiveTicker() {
  stopPassiveTicker();
  if (typeof window === 'undefined') return;

  ensureVisibilityListener();

  if (typeof document !== 'undefined' && document.hidden) {
    return;
  }

  uiTickerTimer = setInterval(() => {
    const { snapshot, activeDeviceId, deviceId } = useHoladStore.getState();
    const isPassive = activeDeviceId !== deviceId;
    if (!snapshot || !isPassive || !snapshot.isPlaying) {
      stopPassiveTicker();
      return;
    }
    recalculatePassiveProgress();
  }, 250);
}

function stopPassiveTicker() {
  if (uiTickerTimer) {
    clearInterval(uiTickerTimer);
    uiTickerTimer = null;
  }
}

function ensureVisibilityListener() {
  if (visibilityListenerAttached || typeof document === 'undefined') return;
  visibilityListenerAttached = true;

  document.addEventListener('visibilitychange', () => {
    const { snapshot, activeDeviceId, deviceId } = useHoladStore.getState();
    const isPassive = activeDeviceId !== deviceId;
    const shouldRun = Boolean(snapshot && isPassive && snapshot.isPlaying);

    if (document.hidden) {
      stopPassiveTicker();
    } else {
      if (shouldRun) {
        recalculatePassiveProgress();
        startPassiveTicker();
      }
    }
  });
}

export const useHoladStore = create<HoladState>((set, get) => {
  let transport: ConnectTransport | null = null;
  let socket: TransportSocketAdapter | null = null;
  let hasRequestedHistory = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAttemptedRoomId: string | null = null;
  let onlineListenerAttached = false;
  let lastExplicitRemotePlayAt = 0;

  const ensureOnlineListener = () => {
    if (onlineListenerAttached || typeof window === 'undefined') return;
    onlineListenerAttached = true;
    window.addEventListener('online', () => {
      const state = get();
      if (lastAttemptedRoomId && (state.connectionStatus === 'error' || state.connectionStatus === 'disconnected')) {
        state.refreshDevices();
      }
    });
  };

  const deviceId = generateDeviceId();
  const deviceName = getDeviceName();

  return {
    socket: null,
    devices: [],
    activeDeviceId: null,
    deviceId,
    deviceName,
    roomId: null,
    connectionStatus: 'disconnected',
    connectError: null,
    reconnectAttempts: 0,
    snapshot: null,
    clientOffset: 0,
    isRemotePlaying: false,
    lastPausedAt: null,
    isApplyingRemoteState: false,

    setIsApplyingRemoteState: (val: boolean) => {
      setSyncApplyingRemoteState(val);
      set({ isApplyingRemoteState: val });
    },

    connect: (roomId: string, isAutoRetry = false) => {
      const normalizedRoom = (roomId || '').trim().toLowerCase();
      if (!normalizedRoom) return;

      lastAttemptedRoomId = normalizedRoom;
      ensureOnlineListener();

      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }

      const scheduleReconnect = (reason: string) => {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }

        const currentAttempts = get().reconnectAttempts;
        if (currentAttempts < MAX_RECONNECT_ATTEMPTS) {
          const nextAttempt = currentAttempts + 1;
          const delay = Math.min(1000 * Math.pow(2, currentAttempts), 16000);
          console.warn(`[Holad] Connection dropped (${reason}). Reconnecting in ${delay}ms (attempt ${nextAttempt}/${MAX_RECONNECT_ATTEMPTS})...`);

          set({
            reconnectAttempts: nextAttempt,
            connectionStatus: 'connecting',
            connectError: null,
          });

          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            const targetRoom = get().roomId || lastAttemptedRoomId;
            if (targetRoom) {
              get().connect(targetRoom, true);
            }
          }, delay);
        } else {
          console.error(`[Holad] Connection failed after ${MAX_RECONNECT_ATTEMPTS} attempts: ${reason}`);
          if (transport) {
            transport.disconnect();
            transport = null;
          } else if (socket) {
            socket.disconnect();
          }
          socket = null;
          set({
            connectionStatus: 'error',
            connectError: `Connection failed after ${MAX_RECONNECT_ATTEMPTS} attempts (${reason})`,
            roomId: null,
            socket: null,
            devices: [],
            activeDeviceId: null,
          });
        }
      };

      const emitJoinRoom = (targetSocket: TransportSocketAdapter, targetRoom: string) => {
        const { user, salt, token, url } = useAuthStore.getState();
        const demoSessionId = typeof window !== 'undefined'
          ? (sessionStorage.getItem('holad_demo_session_id') || undefined)
          : undefined;

        targetSocket.emit('holad_joinRoom', {
          roomId: targetRoom,
          deviceId,
          deviceName,
          auth: { user, salt, token, url },
          demoSessionId,
        });
      };

      if (!isAutoRetry) {
        set({ reconnectAttempts: 0 });
      }

      if (get().connectionStatus === 'disconnected' || (!socket && !get().socket)) {
        set({ connectError: null, roomId: normalizedRoom });
      }

      const existingSocket = socket || get().socket;
      if (existingSocket) {
        if (get().roomId === normalizedRoom && existingSocket.connected) {
          emitJoinRoom(existingSocket, normalizedRoom);
          return;
        }
        if (transport) {
          transport.disconnect();
          transport = null;
        } else if (socket) {
          socket.disconnect();
        }
        socket = null;
      }

      set({ connectionStatus: 'connecting', connectError: null, roomId: normalizedRoom });

      const { user, salt, token, url } = useAuthStore.getState();
      const demoSessionId = typeof window !== 'undefined'
        ? (sessionStorage.getItem('holad_demo_session_id') || undefined)
        : undefined;

      transport = createConnectTransport(fallbackToSocketIo);
      socket = transport.connect({
        roomId: normalizedRoom,
        deviceId,
        deviceName,
        auth: { user, salt, token, url },
        demoSessionId,
      });

      set({ socket, roomId: normalizedRoom });

      socket.on('connect', () => {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        set({ connectionStatus: 'connected', connectError: null, reconnectAttempts: 0 });

        // NTP-light ping immediately upon connection
        socket!.emit('holad_ping', { t0: performance.now() });

        if (!socket!.isNative) {
          emitJoinRoom(socket!, normalizedRoom);
        }
      });

      socket.on('connect_ws_status', (payload: { status?: string; attempt?: number }) => {
        if (payload?.status === 'reconnecting' || payload?.status === 'connecting') {
          set({
            connectionStatus: 'connecting',
            connectError: null,
            reconnectAttempts: typeof payload.attempt === 'number' ? payload.attempt : get().reconnectAttempts,
          });
        }
      });

      socket.on('connect_ws_fallback', (payload: { error?: string }) => {
        console.warn('[Holad] Native WebSocket unavailable, falling back to Socket.IO:', payload?.error || 'unknown');
        fallbackToSocketIo = true;
        if (transport) {
          transport.disconnect();
          transport = null;
        }
        socket = null;
        get().connect(normalizedRoom, false);
      });

      // NTP-light pong handler
      socket.on('holad_pong', (data: { t0?: number; serverTime: number }) => {
        if (typeof data?.t0 === 'number' && typeof data?.serverTime === 'number') {
          const rtt = performance.now() - data.t0;
          const offset = Date.now() - (data.serverTime + rtt / 2);
          set({ clientOffset: offset });
        }
      });

      socket.on('connect_error', (err: any) => {
        const errorMsg = err?.message || 'Connection error';
        console.warn('[Holad] Socket connect_error:', errorMsg);
        scheduleReconnect(errorMsg);
      });

      socket.on('disconnect', (reason: string) => {
        console.warn('[Holad] Socket disconnected:', reason);
        if (reason === 'io client disconnect') {
          return;
        }
        const st = get();
        const ps = usePlayerStore.getState();
        if (ps.isPlaying && ps.queue.length > 0 && (st.activeDeviceId === st.deviceId || st.activeDeviceId === null)) {
          ps.setHasActiveOfflinePlayback(true);
        }
        scheduleReconnect(reason);
      });

      socket.on('holad_authError', (payload: HoladAuthErrorPayload | string) => {
        const message = typeof payload === 'string'
          ? payload
          : payload?.message || 'Authentication failed';
        console.error('[Holad] Auth Error:', message);
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        lastAttemptedRoomId = null;
        set({ connectionStatus: 'error', connectError: message, reconnectAttempts: MAX_RECONNECT_ATTEMPTS });
        get().disconnect(true);
      });

      socket.on('holad_devices', (data: any) => {
        const rawDevices = (data as any)?.devices ?? (Array.isArray(data) ? data : []);
        const deviceList: HoladDevice[] = Array.isArray(rawDevices) ? rawDevices : [];
        const newActive = (data as any)?.activeDeviceId ?? null;

        const previousActive = get().activeDeviceId;
        const previousDevices = get().devices;

        if (!hasRequestedHistory && deviceList.length > 1) {
          hasRequestedHistory = true;
          console.log('[Holad] Emitting requestHistory because there are other devices in the room');
          socket!.emit('holad_remoteCommand', { type: 'requestHistory' });
        }

        if (newActive && newActive !== deviceId) {
          socket!.emit('holad_requestState');
          const nextActiveDev = deviceList.find(d => d.id === newActive);
          const prevActiveDev = previousDevices.find(d => d.id === newActive);
          if (nextActiveDev?.isOfflinePending) {
            if (!prevActiveDev?.isOfflinePending) {
              notifyActiveDeviceOfflinePending(nextActiveDev.name, false);
            }
          } else {
            clearOfflinePendingToastTimer();
          }
        } else {
          clearOfflinePendingToastTimer();
        }

        // Strictly respect server SSOT activeDeviceId. Never self-proclaim active!
        set({ devices: deviceList, activeDeviceId: newActive });

        if (newActive === deviceId && previousActive !== deviceId && previousActive !== null && usePlayerStore.getState().isSessionHydrated) {
          stopPassiveTicker();
          const playerStore = usePlayerStore.getState();
          const audioStore = useAudioStore.getState();

          if (playerStore.queue.length > 0 && playerStore.currentIndex >= 0) {
            const track = playerStore.queue[playerStore.currentIndex];
            const duration = audioStore.duration || track?.duration;
            if (duration) {
              const targetTime = (audioStore.progress / 100) * duration;
              playerStore.setInitialPosition(targetTime * 1000);
            }
          }
        } else if (newActive === deviceId && previousActive === null && !get().isApplyingRemoteState) {
          const currentSnapshot = get().snapshot;
          const playerStore = usePlayerStore.getState();
          if (
            currentSnapshot &&
            (!Array.isArray(currentSnapshot.queue) || currentSnapshot.queue.length === 0) &&
            playerStore.isSessionHydrated &&
            playerStore.queue.length > 0
          ) {
            pushActivePlaybackSnapshot(socket, get().roomId || normalizedRoom, deviceId, get().lastPausedAt);
          }
        } else if (newActive !== deviceId) {
          const snapshot = get().snapshot;
          if (snapshot && snapshot.isPlaying) {
            startPassiveTicker();
          } else {
            stopPassiveTicker();
          }
        }
      });

      socket.on('holad_syncState', (state: any) => {
        if (!state) return;
        setSyncApplyingRemoteState(true);
        set({ isApplyingRemoteState: true });

        const playerStore = usePlayerStore.getState();
        const currentSnapshot = get().snapshot;
        const snapshot: PlaybackSnapshot = {
          roomId: state.roomId ?? get().roomId ?? '',
          activeDeviceId: state.activeDeviceId !== undefined ? state.activeDeviceId : get().activeDeviceId,
          trackId: state.trackId ?? (state.queue && state.currentIndex >= 0 ? state.queue[state.currentIndex]?.id : null),
          currentIndex: typeof state.currentIndex === 'number' ? state.currentIndex : (currentSnapshot?.currentIndex ?? 0),
          queue: Array.isArray(state.queue) ? state.queue : (currentSnapshot?.queue ?? []),
          positionMs: typeof state.positionMs === 'number'
            ? state.positionMs
            : (typeof state.currentTime === 'number' ? Math.round(state.currentTime * 1000) : 0),
          timestamp: typeof state.timestamp === 'number' ? state.timestamp : Date.now(),
          isPlaying: typeof state.isPlaying === 'boolean' ? state.isPlaying : (currentSnapshot?.isPlaying ?? false),
          playbackRate: typeof state.playbackRate === 'number' ? state.playbackRate : (currentSnapshot?.playbackRate ?? 1),
          version: typeof state.version === 'number' ? state.version : ((currentSnapshot?.version ?? 0) + 1),
          isShuffle: typeof state.isShuffle === 'boolean'
            ? state.isShuffle
            : (typeof state.is_shuffled === 'boolean' ? state.is_shuffled : currentSnapshot?.isShuffle),
          repeatMode: (state.repeatMode === 'none' || state.repeatMode === 'all' || state.repeatMode === 'one')
            ? state.repeatMode
            : (state.repeatMode === 'off' ? 'none' : currentSnapshot?.repeatMode),
          queueVersion: typeof state.queueVersion === 'string'
            ? state.queueVersion
            : (typeof state.queue_version === 'string' ? state.queue_version : currentSnapshot?.queueVersion),
        };

        const isOtherDeviceActivelyPlaying =
          Boolean(snapshot.activeDeviceId) &&
          snapshot.activeDeviceId !== get().deviceId &&
          snapshot.isPlaying === true;

        const shouldReconcileLocalPlayback =
          playerStore.hasActiveOfflinePlayback ||
          (playerStore.isPlaying &&
            playerStore.queue.length > 0 &&
            !isOtherDeviceActivelyPlaying &&
            get().activeDeviceId === null);

        // If client has active offline playback (or active local playback after reconnect reset) that was not yet reconciled:
        if (shouldReconcileLocalPlayback) {
          if (isOtherDeviceActivelyPlaying) {
            playerStore.setHasActiveOfflinePlayback(false);
            playerStore.setIsSessionHydrated(true);
          } else {
            const positionMs = getCurrentPositionMs(playerStore);
            socket!.emit('holad_reconcileOffline', {
              roomId: get().roomId || snapshot.roomId,
              deviceId: get().deviceId,
              queue: playerStore.queue,
              currentIndex: playerStore.currentIndex,
              positionMs,
              isPlaying: playerStore.isPlaying,
              playbackRate: playerStore.playbackRate || 1,
              isShuffle: playerStore.isShuffle,
              repeatMode: playerStore.repeatMode,
              queueVersion: playerStore.queueVersion || '',
            });
            playerStore.setHasActiveOfflinePlayback(false);
            playerStore.setIsSessionHydrated(true);

            setTimeout(() => {
              setSyncApplyingRemoteState(false);
              set({ isApplyingRemoteState: false });
            }, 50);
            return;
          }
        }

        const currentActive = get().activeDeviceId;
        const newActive = snapshot.activeDeviceId;
        const updates: Partial<HoladState> = {
          snapshot,
          isRemotePlaying: snapshot.isPlaying,
          lastPausedAt: snapshot.isPlaying ? null : (state.lastPausedAt ?? Date.now()),
        };

        if (newActive !== undefined && newActive !== currentActive) {
          updates.activeDeviceId = newActive;
        }
        set(updates);

        // Backward compatibility for colors/themes
        const settingsStore = useSettingsStore.getState();
        if (settingsStore.syncTheme) {
          if (typeof state.accentColor === 'string' && state.accentColor.trim() !== '' && state.accentColor !== settingsStore.accentColor) {
            settingsStore.setAccentColor(state.accentColor);
          }
          if (Array.isArray(state.customColors)) {
            for (let i = 0; i < 3; i++) {
              const col = state.customColors[i];
              if (typeof col === 'string' && col.trim() !== '' && col !== settingsStore.customColors[i]) {
                settingsStore.setCustomColor(i, col);
              }
            }
          }
        }

        const myDeviceId = get().deviceId || deviceId;
        const effectiveActive = newActive !== undefined ? newActive : currentActive;
        const isPassive = effectiveActive !== myDeviceId;

        const serverQueue = Array.isArray(snapshot.queue) ? snapshot.queue : [];
        const mappedQueue = serverQueue.map((t: any) => ({
          id: t.id,
          title: t.title || '',
          artist: t.artist || '',
          album: t.album || '',
          albumId: t.albumId,
          artistId: t.artistId,
          coverArt: t.coverArt || (t.id ? getCoverArtUrl(t.id, 300) : ''),
          duration: t.duration || 0,
          bitRate: t.bitRate,
          suffix: t.suffix,
        }));

        let targetIndex = snapshot.currentIndex;
        if (targetIndex < 0 || targetIndex >= mappedQueue.length) {
          targetIndex = mappedQueue.length > 0 ? 0 : -1;
        }

        const audioStore = useAudioStore.getState();
        const currentTrack = mappedQueue[targetIndex];

        // If server returns empty queue, do NOT wipe local queue if we have tracks locally from cache / persistent store
        const hasServerQueue = mappedQueue.length > 0;
        const hasLocalQueue = playerStore.queue && playerStore.queue.length > 0;
        if (!hasServerQueue && hasLocalQueue) {
          console.log('[Holad] Server snapshot has empty queue; preserving local persistent queue of', playerStore.queue.length, 'tracks');
          if (!playerStore.isSessionHydrated) {
            playerStore.setIsSessionHydrated(true);
          }
          if (effectiveActive === myDeviceId && socket) {
            pushActivePlaybackSnapshot(socket, snapshot.roomId || get().roomId || normalizedRoom, myDeviceId, get().lastPausedAt);
          }
          setTimeout(() => {
            setSyncApplyingRemoteState(false);
            set({ isApplyingRemoteState: false });
          }, 50);
          return;
        }

        const snapshotExtra = {
          ...(typeof snapshot.isShuffle === 'boolean' ? { isShuffle: snapshot.isShuffle } : {}),
          ...(snapshot.repeatMode ? { repeatMode: snapshot.repeatMode } : {}),
          ...(typeof snapshot.queueVersion === 'string' ? { queueVersion: snapshot.queueVersion } : {}),
        };

        if (isPassive) {
          usePlayerStore.setState({
            queue: mappedQueue,
            originalQueue: mappedQueue,
            currentIndex: targetIndex,
            isPlaying: snapshot.isPlaying,
            isSessionHydrated: true,
            ...snapshotExtra,
          });

          const trackDurSec = currentTrack?.duration && currentTrack.duration > 0
            ? currentTrack.duration
            : (audioStore.duration || 1);
          const trackDurationMs = trackDurSec * 1000;

          if (currentTrack?.duration && audioStore.duration !== currentTrack.duration) {
            audioStore.setDuration(currentTrack.duration);
          }

          // Dead-Reckoning calculation
          const nowServer = Date.now() - get().clientOffset;
          const elapsed = (nowServer - snapshot.timestamp) * (snapshot.playbackRate || 1);
          const calculatedPosMs = snapshot.isPlaying
            ? Math.min(snapshot.positionMs + Math.max(0, elapsed), trackDurationMs)
            : Math.min(snapshot.positionMs, trackDurationMs);

          const currentLocalPosMs = (audioStore.progress / 100) * trackDurationMs;

          const prevTrackId = playerStore.queue[playerStore.currentIndex]?.id;
          const nextTrackId = currentTrack?.id;
          const isSameTrack = prevTrackId && nextTrackId
            ? prevTrackId === nextTrackId
            : playerStore.currentIndex === targetIndex;

          const isCloseEnough = snapshot.isPlaying && isSameTrack && Math.abs(calculatedPosMs - currentLocalPosMs) < 800;

          if (!isCloseEnough && !audioStore.isSeeking) {
            audioStore.setProgress((calculatedPosMs / trackDurationMs) * 100);
          }

          if (snapshot.isPlaying) {
            startPassiveTicker();
          } else {
            stopPassiveTicker();
          }
        } else {
          stopPassiveTicker();

          const localCurrentTrack = playerStore.queue?.[playerStore.currentIndex];
          const localTrackId = localCurrentTrack?.id ?? null;
          const snapshotTrackId = snapshot.trackId ?? currentTrack?.id ?? null;
          const trackMismatch = Boolean(localTrackId && snapshotTrackId && localTrackId !== snapshotTrackId);
          const justSwitchedLocally =
            typeof playerStore.playbackUpdatedAt === 'number' &&
            (Date.now() - playerStore.playbackUpdatedAt) < 2000;
          const becameActive = currentActive !== effectiveActive && effectiveActive === myDeviceId;
          const hasRecentExplicitRemotePlay = (Date.now() - lastExplicitRemotePlayAt) < 5000;
          const isExplicitTakeoverPlay =
            effectiveActive === myDeviceId &&
            snapshot.isPlaying &&
            !playerStore.isPlaying &&
            hasRecentExplicitRemotePlay;
          if (isExplicitTakeoverPlay) {
            lastExplicitRemotePlayAt = 0;
          }
          const shouldGuardAutoPlay =
            (becameActive || !playerStore.isSessionHydrated) &&
            !playerStore.isPlaying &&
            !isExplicitTakeoverPlay &&
            (playerStore.playActionId === 0 || becameActive);
          const nextIsPlaying = shouldGuardAutoPlay
            ? false
            : (!playerStore.isSessionHydrated
                ? (playerStore.playActionId > 0 ? playerStore.isPlaying : false)
                : (becameActive ? (isExplicitTakeoverPlay ? snapshot.isPlaying : playerStore.isPlaying) : snapshot.isPlaying));
          const protectActivePosition =
            playerStore.isSessionHydrated &&
            !becameActive &&
            (trackMismatch || justSwitchedLocally);

          const trackDur = currentTrack?.duration || 0;

          const nowServer = Date.now() - get().clientOffset;
          const elapsedSec = snapshot.isPlaying ? ((nowServer - snapshot.timestamp) * (snapshot.playbackRate || 1)) / 1000 : 0;
          const currentPosSec = Math.max(0, (snapshot.positionMs / 1000) + elapsedSec);
          const currentPosMs = Math.round(currentPosSec * 1000);

          const preserveActiveQueue =
            !isPassive &&
            playerStore.isSessionHydrated &&
            !becameActive &&
            !isOtherDeviceActivelyPlaying &&
            hasLocalQueue &&
            playerStore.currentIndex >= 0;

          if (preserveActiveQueue) {
            // Active hydrated device is the source of truth for its own playing/paused queue
            usePlayerStore.setState({
              isPlaying: nextIsPlaying,
              ...snapshotExtra,
            });
          } else if (protectActivePosition) {
            // Protect active device from stale SSOT echo seeking the new track to the old track's position
            if (!trackMismatch) {
              usePlayerStore.setState({
                queue: mappedQueue,
                originalQueue: mappedQueue,
                currentIndex: targetIndex,
                isPlaying: nextIsPlaying,
                isSessionHydrated: true,
                ...snapshotExtra,
              });
            }
          } else {
            if (trackDur > 0) {
              audioStore.setDuration(trackDur);
              audioStore.setProgress(Math.min(100, (currentPosSec / trackDur) * 100));
            }

            usePlayerStore.setState({
              queue: mappedQueue,
              originalQueue: mappedQueue,
              currentIndex: targetIndex,
              isPlaying: nextIsPlaying,
              initialPosition: currentPosMs,
              isSessionHydrated: true,
              ...(isExplicitTakeoverPlay ? { playActionId: playerStore.playActionId + 1 } : {}),
              ...snapshotExtra,
            });
          }
        }

        // Continuous mirroring: keep local storage in sync (skip if stale active-device track mismatch)
        const isStaleActiveMismatch = !isPassive && playerStore.isSessionHydrated &&
          Boolean(playerStore.queue?.[playerStore.currentIndex]?.id) &&
          Boolean(snapshot.trackId ?? currentTrack?.id) &&
          playerStore.queue?.[playerStore.currentIndex]?.id !== (snapshot.trackId ?? currentTrack?.id);
        if (currentTrack && !isStaleActiveMismatch) {
          try {
            localStorage.setItem('holad_track', currentTrack.id);
            localStorage.setItem('holad_time', (snapshot.positionMs / 1000).toString());
          } catch {}
        }

        setTimeout(() => {
          setSyncApplyingRemoteState(false);
          set({ isApplyingRemoteState: false });
        }, 50);
      });

      socket.on('holad_syncSettings', (settings: any) => {
        setSyncApplyingRemoteState(true);
        set({ isApplyingRemoteState: true });

        const settingsStore = useSettingsStore.getState();
        if (settingsStore.syncTheme) {
          if (typeof settings.accentColor === 'string' && settings.accentColor.trim() !== '' && settings.accentColor !== settingsStore.accentColor) {
            settingsStore.setAccentColor(settings.accentColor);
          }
          if (Array.isArray(settings.customColors)) {
            for (let i = 0; i < 3; i++) {
              const col = settings.customColors[i];
              if (typeof col === 'string' && col.trim() !== '' && col !== settingsStore.customColors[i]) {
                settingsStore.setCustomColor(i, col);
              }
            }
          }
        }

        setTimeout(() => {
          setSyncApplyingRemoteState(false);
          set({ isApplyingRemoteState: false });
        }, 50);
      });

      socket.on('holad_remoteCommand', (command: { type: string; payload?: any }) => {
        handleRemoteCommand(command, {
          socket: get().socket || socket,
          deviceId: get().deviceId || deviceId,
          roomId: get().roomId,
          activeDeviceId: get().activeDeviceId,
          lastPausedAt: get().lastPausedAt,
        });
      });

      socket.on('preferencesUpdated', (payload: any) => {
        handleRemoteCommand({ type: 'preferencesUpdated', payload }, {
          socket: get().socket || socket,
          deviceId: get().deviceId || deviceId,
          roomId: get().roomId,
          activeDeviceId: get().activeDeviceId,
          lastPausedAt: get().lastPausedAt,
        });
      });

      socket.on('holad_libraryUpdated', () => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('holad:library-updated'));
        }
      });

      get().setupStoreSubscriptions();
    },

    setupStoreSubscriptions: () => {
      setupPlaybackSubscriptions();
    },

    refreshDevices: () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      set({ reconnectAttempts: 0 });

      const currentSocket = socket || get().socket;
      const currentRoom = get().roomId || lastAttemptedRoomId;
      if (currentSocket && currentSocket.connected && currentRoom) {
        const { user, salt, token, url } = useAuthStore.getState();
        const demoSessionId = typeof window !== 'undefined'
          ? (sessionStorage.getItem('holad_demo_session_id') || undefined)
          : undefined;

        currentSocket.emit('holad_joinRoom', {
          roomId: currentRoom,
          deviceId,
          deviceName,
          auth: { user, salt, token, url },
          demoSessionId,
        });
      } else {
        const { user } = useAuthStore.getState();
        const targetRoom = currentRoom || user;
        if (targetRoom) {
          get().connect(targetRoom);
        }
      }
    },

    disconnect: (keepError = false) => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      hasRequestedHistory = false;
      clearOfflinePendingToastTimer();
      lastOfflinePendingToastAt = 0;
      setSyncApplyingRemoteState(false);
      stopPassiveTicker();

      if (transport) {
        transport.disconnect();
        transport = null;
        socket = null;
      } else if (socket) {
        socket.disconnect();
        socket = null;
      }

      cleanupPlaybackSubscriptions();

      const currentStatus = get().connectionStatus;
      const currentError = get().connectError;
      const preserveError = keepError || currentStatus === 'error';
      if (!keepError && currentStatus !== 'error') {
        lastAttemptedRoomId = null;
      }

      set({
        socket: null,
        devices: [],
        activeDeviceId: null,
        roomId: null,
        connectionStatus: preserveError ? 'error' : 'disconnected',
        connectError: preserveError ? currentError : null,
        reconnectAttempts: 0,
        snapshot: null,
        isRemotePlaying: false,
        lastPausedAt: null,
        isApplyingRemoteState: false,
      });
    },

    transferPlayback: (targetDeviceId: string) => {
      const currentSocket = get().socket || socket;
      if (currentSocket) {
        currentSocket.emit('holad_transferPlayback', { targetDeviceId });
      }
    },

    setActiveDevice: (id: string) => {
      get().transferPlayback(id);
      const currentSocket = get().socket || socket;
      if (currentSocket) {
        currentSocket.emit('holad_setActiveDevice', id);
      }
    },

    sendRemoteCommand: (type: string, payload?: any) => {
      const state = get();
      if (type !== 'requestHistory' && state.activeDeviceId && state.activeDeviceId !== state.deviceId) {
        const activeDev = state.devices.find(d => d.id === state.activeDeviceId);
        if (activeDev?.isOfflinePending) {
          notifyActiveDeviceOfflinePending(activeDev.name, true);
        }
      }
      if (
        type === 'play' ||
        type === 'next' ||
        type === 'prev' ||
        type === 'previous' ||
        type === 'setTrack' ||
        type === 'setQueue'
      ) {
        lastExplicitRemotePlayAt = Date.now();
      }
      const currentSocket = state.socket || socket;
      if (currentSocket) {
        currentSocket.emit('holad_remoteCommand', { type, payload });
      }
    },

    triggerManualSync: async () => {
      const state = get();
      if (!state.roomId) return;

      const historyStore = useHistoryStore.getState();
      const pendingHistory = historyStore.pendingOfflineHistory || [];

      try {
        if (pendingHistory.length > 0) {
          console.log('[Holad] Pushing pending offline history for manual sync...');
          const ok = await pushHistoryBatch(pendingHistory);
          if (ok) {
            historyStore.clearPendingOfflineHistory();
          }
        }
        await syncHistoryWithServer();
      } catch (err) {
        console.error('[Holad] Failed to sync history during manual sync:', err);
      }

      const currentSocket = state.socket || socket;
      if (currentSocket) {
        currentSocket.emit('holad_remoteCommand', { type: 'requestHistory' });
      }
    },
  };
});
