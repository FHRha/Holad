import type {
  HoladDevice,
  HoladRoom,
  HoladDevicesPayload,
  PlaybackSnapshot,
  HoladReconcileOfflinePayload
} from './types.js';

export class ConnectRoomManager {
  public static readonly GRACE_PERIOD_MS = 45000;
  public static readonly MAX_LEASE_EXTENSION_MS = 30 * 60 * 1000;

  private holadRooms = new Map<string, HoladRoom>();
  private holadGraceTimers = new Map<string, NodeJS.Timeout>();
  private graceExpireCallbacks = new Map<string, () => void>();
  private saveDebounceTimers = new Map<string, NodeJS.Timeout>();
  private lastClientVersion = new Map<string, number>();

  constructor(private database?: any) {}

  public setDatabase(database: any): void {
    this.database = database;
  }

  public get rooms(): Map<string, HoladRoom> {
    return this.holadRooms;
  }

  public get graceTimers(): Map<string, NodeJS.Timeout> {
    return this.holadGraceTimers;
  }

  public getRoom(roomId: string): HoladRoom | undefined {
    return this.holadRooms.get(roomId);
  }

  public getSnapshot(roomId: string): PlaybackSnapshot | undefined {
    return this.holadRooms.get(roomId)?.snapshot;
  }

  public getOrCreateRoom(roomId: string): HoladRoom {
    let room = this.holadRooms.get(roomId);
    if (!room) {
      const now = Date.now();
      let snapshot: PlaybackSnapshot = {
        roomId,
        activeDeviceId: null,
        trackId: null,
        currentIndex: 0,
        queue: [],
        positionMs: 0,
        timestamp: now,
        isPlaying: false,
        playbackRate: 1,
        version: 1,
        isShuffle: false,
        repeatMode: 'none',
        queueVersion: ''
      };
      let cachedState: any = null;

      if (this.database && typeof this.database.getPlaybackState === 'function') {
        try {
          const saved = this.database.getPlaybackState(roomId);
          if (saved) {
            const trackId = saved.song_id ?? saved.current_song_id ?? null;
            const currentIndex = typeof saved.current_index === 'number' ? saved.current_index : 0;
            const queue = Array.isArray(saved.queue) ? saved.queue : [];
            const positionMs = (saved.position || 0) * 1000;
            const isShuffle = Boolean(saved.is_shuffled);
            const rawRepeat = saved.repeat_mode;
            const repeatMode: 'none' | 'all' | 'one' =
              rawRepeat === 'all' || rawRepeat === 'one' || rawRepeat === 'none'
                ? rawRepeat
                : 'none';
            const queueVersion = typeof saved.queue_version === 'string' ? saved.queue_version : '';

            snapshot = {
              roomId,
              activeDeviceId: null,
              trackId,
              currentIndex,
              queue,
              positionMs,
              timestamp: now,
              isPlaying: false,
              playbackRate: 1,
              version: 1,
              isShuffle,
              repeatMode,
              queueVersion
            };

            cachedState = {
              trackId,
              currentIndex,
              queue,
              positionMs,
              currentTime: positionMs / 1000,
              isPlaying: false,
              playbackRate: 1,
              version: 1,
              isShuffle,
              repeatMode,
              queueVersion,
              activeDeviceId: null,
              lastPausedAt: null
            };
          }
        } catch (err) {
          console.error(`[ConnectRoomManager] Failed to load playback state for room ${roomId}:`, err);
        }
      }

      room = {
        activeDeviceId: null,
        devices: [],
        cachedState,
        lastPausedAt: null,
        snapshot,
        leaseExpiresAt: null
      };
      this.holadRooms.set(roomId, room);
      this.lastClientVersion.set(roomId, snapshot.version);
    }
    return room;
  }

  public scheduleSavePlaybackState(roomId: string, delayMs: number = 400): void {
    if (!this.database || typeof this.database.savePlaybackState !== 'function') return;
    const existing = this.saveDebounceTimers.get(roomId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.saveDebounceTimers.delete(roomId);
      this.persistPlaybackStateNow(roomId);
    }, delayMs);
    this.saveDebounceTimers.set(roomId, timer);
  }

  public persistPlaybackStateNow(roomId: string): void {
    const timer = this.saveDebounceTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      this.saveDebounceTimers.delete(roomId);
    }
    if (!this.database || typeof this.database.savePlaybackState !== 'function') return;
    const room = this.holadRooms.get(roomId);
    if (!room) return;

    try {
      this.database.savePlaybackState(roomId, {
        song_id: room.snapshot.trackId,
        current_index: typeof room.snapshot.currentIndex === 'number' ? room.snapshot.currentIndex : 0,
        queue: Array.isArray(room.snapshot.queue) ? room.snapshot.queue : [],
        queue_version: room.snapshot.queueVersion ?? '',
        position: Math.round((room.snapshot.positionMs || 0) / 1000),
        is_playing: Boolean(room.snapshot.isPlaying),
        is_shuffled: Boolean(room.snapshot.isShuffle),
        repeat_mode: room.snapshot.repeatMode ?? 'none',
        updated_at: Date.now()
      });
    } catch (err) {
      console.error(`[ConnectRoomManager] Failed to persist playback state for room ${roomId}:`, err);
    }
  }

  public clearSaveDebounceTimer(roomId: string): void {
    const timer = this.saveDebounceTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      this.saveDebounceTimers.delete(roomId);
    }
  }

  public clearAllSaveDebounceTimers(): void {
    for (const [roomId, timer] of this.saveDebounceTimers.entries()) {
      clearTimeout(timer);
    }
    this.saveDebounceTimers.clear();
  }

  public deleteRoom(roomId: string): boolean {
    this.persistPlaybackStateNow(roomId);
    this.clearRoomGraceTimers(roomId);
    this.lastClientVersion.delete(roomId);
    return this.holadRooms.delete(roomId);
  }

  public getTimerKey(roomId: string, deviceId: string): string {
    return `${roomId}:${deviceId}`;
  }

  public hasGraceTimer(roomId: string, deviceId: string): boolean {
    return this.holadGraceTimers.has(this.getTimerKey(roomId, deviceId));
  }

  public clearGraceTimer(roomId: string, deviceId: string): boolean {
    const key = this.getTimerKey(roomId, deviceId);
    this.graceExpireCallbacks.delete(key);
    const timer = this.holadGraceTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.holadGraceTimers.delete(key);
      return true;
    }
    return false;
  }

  public clearRoomGraceTimers(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const [key, timer] of this.holadGraceTimers.entries()) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.holadGraceTimers.delete(key);
        this.graceExpireCallbacks.delete(key);
      }
    }
  }

  public startGracePeriod(
    roomId: string,
    deviceId: string,
    onExpire: () => void,
    timeoutMs: number = ConnectRoomManager.GRACE_PERIOD_MS
  ): void {
    const timerKey = this.getTimerKey(roomId, deviceId);
    if (this.holadGraceTimers.has(timerKey)) {
      clearTimeout(this.holadGraceTimers.get(timerKey)!);
    }
    this.graceExpireCallbacks.set(timerKey, onExpire);
    const timer = setTimeout(() => {
      this.holadGraceTimers.delete(timerKey);
      this.graceExpireCallbacks.delete(timerKey);
      onExpire();
    }, timeoutMs);
    this.holadGraceTimers.set(timerKey, timer);
  }

  public renewLease(roomId: string, deviceId: string): boolean {
    const room = this.holadRooms.get(roomId);
    if (!room) return false;
    if (room.activeDeviceId === deviceId) {
      room.leaseExpiresAt = Math.max(
        room.leaseExpiresAt ?? 0,
        Date.now() + ConnectRoomManager.GRACE_PERIOD_MS
      );
      return true;
    }
    return false;
  }

  public renewLeaseWithDuration(
    roomId: string,
    deviceId: string,
    durationMs: number,
    onExpire?: () => void
  ): boolean {
    const room = this.holadRooms.get(roomId);
    if (!room || room.activeDeviceId !== deviceId) return false;

    const clampedDuration = Math.max(0, Math.min(durationMs || 0, ConnectRoomManager.MAX_LEASE_EXTENSION_MS));
    const targetExpiresAt = Date.now() + clampedDuration + ConnectRoomManager.GRACE_PERIOD_MS;
    room.leaseExpiresAt = Math.max(room.leaseExpiresAt ?? 0, targetExpiresAt);

    const timerKey = this.getTimerKey(roomId, deviceId);
    const cb = onExpire ?? this.graceExpireCallbacks.get(timerKey);
    if (cb && (this.holadGraceTimers.has(timerKey) || onExpire)) {
      const remainingMs = Math.max(ConnectRoomManager.GRACE_PERIOD_MS, room.leaseExpiresAt - Date.now());
      this.startGracePeriod(roomId, deviceId, cb, remainingMs);
    }

    return true;
  }

  public touchRoomFromHttp(roomId: string, extraDurationMs?: number): boolean {
    const normalizedRoom = (roomId || '').trim().toLowerCase();
    const room = this.holadRooms.get(normalizedRoom);
    if (!room || !room.activeDeviceId) return false;

    const clampedExtra = Math.max(0, Math.min(extraDurationMs || 0, ConnectRoomManager.MAX_LEASE_EXTENSION_MS));
    const targetExpiresAt = Date.now() + clampedExtra + ConnectRoomManager.GRACE_PERIOD_MS;
    room.leaseExpiresAt = Math.max(room.leaseExpiresAt ?? 0, targetExpiresAt);

    const timerKey = this.getTimerKey(normalizedRoom, room.activeDeviceId);
    const cb = this.graceExpireCallbacks.get(timerKey);
    if (cb && this.holadGraceTimers.has(timerKey)) {
      const remainingMs = Math.max(ConnectRoomManager.GRACE_PERIOD_MS, room.leaseExpiresAt - Date.now());
      this.startGracePeriod(normalizedRoom, room.activeDeviceId, cb, remainingMs);
    }

    return true;
  }

  public syncFromHttpPlaybackState(roomId: string, body: any): boolean {
    const normalizedRoom = (roomId || '').trim().toLowerCase();
    const room = this.holadRooms.get(normalizedRoom);
    if (!room || !body || typeof body !== 'object') return false;

    const activeOnlineDevice = room.activeDeviceId
      ? room.devices.find(d => d.id === room.activeDeviceId && !d.isOfflinePending)
      : undefined;

    // Do not overwrite an online device that is currently playing
    if (activeOnlineDevice && room.snapshot.isPlaying) {
      return false;
    }

    const now = Date.now();
    if (Array.isArray(body.queue)) {
      room.snapshot.queue = body.queue;
    }
    const nextIndex = body.currentIndex !== undefined ? body.currentIndex : body.current_index;
    if (typeof nextIndex === 'number') {
      room.snapshot.currentIndex = nextIndex;
    }
    const nextSongId = body.songId !== undefined ? body.songId : (body.song_id !== undefined ? body.song_id : body.trackId);
    if (nextSongId !== undefined) {
      room.snapshot.trackId = nextSongId ? String(nextSongId) : null;
    }
    if (typeof body.position === 'number') {
      room.snapshot.positionMs = Math.max(0, Math.round(body.position * 1000));
    } else if (typeof body.positionMs === 'number') {
      room.snapshot.positionMs = Math.max(0, body.positionMs);
    }
    const nextShuffle = typeof body.isShuffled === 'boolean'
      ? body.isShuffled
      : (typeof body.is_shuffled === 'boolean' ? body.is_shuffled : body.isShuffle);
    if (typeof nextShuffle === 'boolean') {
      room.snapshot.isShuffle = nextShuffle;
    }
    const rawRepeat = body.repeatMode ?? body.repeat_mode;
    if (rawRepeat === 'none' || rawRepeat === 'all' || rawRepeat === 'one') {
      room.snapshot.repeatMode = rawRepeat;
    } else if (rawRepeat === 'off') {
      room.snapshot.repeatMode = 'none';
    }
    const qv = body.queueVersion ?? body.queue_version;
    if (typeof qv === 'string') {
      room.snapshot.queueVersion = qv;
    }

    room.snapshot.timestamp = now;
    room.snapshot.version++;
    this.lastClientVersion.set(normalizedRoom, room.snapshot.version);

    if (room.cachedState) {
      room.cachedState = {
        ...room.cachedState,
        trackId: room.snapshot.trackId,
        currentIndex: room.snapshot.currentIndex,
        queue: room.snapshot.queue,
        positionMs: room.snapshot.positionMs,
        currentTime: room.snapshot.positionMs / 1000,
        isShuffle: room.snapshot.isShuffle,
        repeatMode: room.snapshot.repeatMode,
        queueVersion: room.snapshot.queueVersion,
        version: room.snapshot.version,
      };
    }

    this.touchRoomFromHttp(normalizedRoom);
    return true;
  }

  private freezePlayback(room: HoladRoom): void {
    if (room.snapshot.isPlaying) {
      const rate = typeof room.snapshot.playbackRate === 'number' && room.snapshot.playbackRate > 0
        ? room.snapshot.playbackRate
        : 1;
      const elapsed = (Date.now() - room.snapshot.timestamp) * rate;
      room.snapshot.positionMs += Math.max(0, elapsed);
      room.snapshot.isPlaying = false;
      room.lastPausedAt = Date.now();
    }
  }

  public handleLeaseExpiration(roomId: string, deviceId?: string): HoladRoom | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;

    if (deviceId && room.activeDeviceId && room.activeDeviceId !== deviceId) {
      return room;
    }

    // Freeze playback & fix current position
    this.freezePlayback(room);

    // Clean up any offline-pending devices now that the lease has expired
    room.devices = room.devices.filter(d => !d.isOfflinePending);

    // Keep activeDeviceId on the device that was listening; mark lease as expired (null)
    // so another device can take over only if the user explicitly starts playback there.
    room.leaseExpiresAt = null;
    room.snapshot.activeDeviceId = room.activeDeviceId;
    room.snapshot.timestamp = Date.now();
    room.snapshot.version++;

    if (room.cachedState) {
      room.cachedState = {
        ...room.cachedState,
        isPlaying: false,
        positionMs: room.snapshot.positionMs,
        currentTime: room.snapshot.positionMs / 1000,
        activeDeviceId: room.activeDeviceId,
        version: room.snapshot.version,
        lastPausedAt: room.lastPausedAt || Date.now()
      };
    }

    this.scheduleSavePlaybackState(roomId);

    return room;
  }

  public addDevice(roomId: string, device: HoladDevice): HoladRoom {
    const room = this.getOrCreateRoom(roomId);
    this.clearGraceTimer(roomId, device.id);

    room.devices = room.devices.filter(d => d.id !== device.id);
    room.devices.push(device);

    if (!room.activeDeviceId) {
      this.freezePlayback(room);
      room.activeDeviceId = device.id;
      room.snapshot.activeDeviceId = device.id;
      room.leaseExpiresAt = Date.now() + ConnectRoomManager.GRACE_PERIOD_MS;
      room.snapshot.version++;
      room.snapshot.timestamp = Date.now();

      if (room.cachedState) {
        room.cachedState = {
          ...room.cachedState,
          isPlaying: false,
          positionMs: room.snapshot.positionMs,
          currentTime: room.snapshot.positionMs / 1000,
          activeDeviceId: device.id,
          version: room.snapshot.version,
          lastPausedAt: room.lastPausedAt || Date.now()
        };
      }
    } else if (room.activeDeviceId === device.id) {
      this.renewLease(roomId, device.id);
    }

    return room;
  }

  private applyActiveDeviceTransfer(roomId: string, room: HoladRoom, deviceId: string): void {
    const now = Date.now();
    if (room.snapshot.isPlaying && room.snapshot.timestamp > 0) {
      const rate = typeof room.snapshot.playbackRate === 'number' && room.snapshot.playbackRate > 0
        ? room.snapshot.playbackRate
        : 1;
      const elapsed = Math.max(0, now - room.snapshot.timestamp);
      room.snapshot.positionMs += elapsed * rate;
    }

    room.devices = room.devices.filter(d => !d.isOfflinePending || d.id === deviceId);
    room.activeDeviceId = deviceId;
    room.snapshot.activeDeviceId = deviceId;
    room.leaseExpiresAt = now + ConnectRoomManager.GRACE_PERIOD_MS;
    room.snapshot.version++;
    room.snapshot.timestamp = now;
    this.lastClientVersion.set(roomId, room.snapshot.version);

    if (room.cachedState) {
      room.cachedState.activeDeviceId = deviceId;
      room.cachedState.positionMs = room.snapshot.positionMs;
      room.cachedState.currentTime = room.snapshot.positionMs / 1000;
      room.cachedState.version = room.snapshot.version;
    }
  }

  public transferPlayback(roomId: string, targetDeviceId: string): HoladRoom | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;

    const targetDevice = room.devices.find(d => d.id === targetDeviceId);
    if (!targetDevice) return undefined;

    this.clearRoomGraceTimers(roomId);
    this.applyActiveDeviceTransfer(roomId, room, targetDeviceId);

    this.scheduleSavePlaybackState(roomId);

    return room;
  }

  public setActiveDevice(roomId: string, deviceId: string): HoladRoom | undefined {
    const transferred = this.transferPlayback(roomId, deviceId);
    if (transferred) return transferred;

    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;
    this.clearRoomGraceTimers(roomId);
    this.applyActiveDeviceTransfer(roomId, room, deviceId);
    this.scheduleSavePlaybackState(roomId);
    return room;
  }

  public updateSnapshot(
    roomId: string,
    deviceId: string,
    patch: Partial<PlaybackSnapshot>
  ): { updated: boolean; becameActive: boolean; room: HoladRoom } | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;

    let becameActive = false;

    // Allowed from activeDeviceId, initial play in room with null active device,
    // or explicit play from another device after the previous active device's lease expired offline.
    const isActiveOnline = Boolean(room.activeDeviceId && room.devices.some(d => d.id === room.activeDeviceId && !d.isOfflinePending));
    const isActiveInGrace = Boolean(room.activeDeviceId && this.hasGraceTimer(roomId, room.activeDeviceId));
    const canClaimExpiredLease = Boolean(room.activeDeviceId && !isActiveOnline && !isActiveInGrace && patch.isPlaying === true);

    const isCurrentActive = room.activeDeviceId === deviceId;
    if (isCurrentActive) {
      // Authorized active device
    } else if ((!room.activeDeviceId && patch.isPlaying === true) || canClaimExpiredLease) {
      room.devices = room.devices.filter(d => !d.isOfflinePending || d.id === deviceId);
    room.activeDeviceId = deviceId;
      room.snapshot.activeDeviceId = deviceId;
      becameActive = true;
    } else {
      return { updated: false, becameActive: false, room };
    }

    // Version check: reject stale update, while allowing the active device to send updates
    // based on its last known version if the server bumped snapshot.version internally (e.g. heartbeat).
    const minAcceptedVersion = isCurrentActive
      ? (this.lastClientVersion.get(roomId) ?? room.snapshot.version)
      : room.snapshot.version;
    if (typeof patch.version === 'number' && patch.version < minAcceptedVersion) {
      return { updated: false, becameActive, room };
    }

    // Renew lease on valid activity
    room.leaseExpiresAt = Date.now() + ConnectRoomManager.GRACE_PERIOD_MS;

    if (patch.trackId !== undefined) {
      room.snapshot.trackId = patch.trackId;
    }
    if (patch.currentIndex !== undefined) {
      room.snapshot.currentIndex = patch.currentIndex;
    }
    if (patch.queue !== undefined) {
      room.snapshot.queue = patch.queue;
    }
    if (patch.positionMs !== undefined) {
      room.snapshot.positionMs = patch.positionMs;
    }
    if (patch.isPlaying !== undefined) {
      room.snapshot.isPlaying = patch.isPlaying;
    }
    if (patch.playbackRate !== undefined) {
      room.snapshot.playbackRate = patch.playbackRate;
    }
    if (typeof patch.isShuffle === 'boolean') {
      room.snapshot.isShuffle = patch.isShuffle;
    }
    if (patch.repeatMode === 'none' || patch.repeatMode === 'all' || patch.repeatMode === 'one') {
      room.snapshot.repeatMode = patch.repeatMode;
    }
    if (typeof patch.queueVersion === 'string') {
      room.snapshot.queueVersion = patch.queueVersion;
    }

    // activeDeviceId in snapshot is assigned ONLY by server
    room.snapshot.activeDeviceId = room.activeDeviceId;

    room.snapshot.version++;
    room.snapshot.timestamp = Date.now();
    this.lastClientVersion.set(roomId, room.snapshot.version);

    room.cachedState = {
      ...room.cachedState,
      trackId: room.snapshot.trackId,
      currentIndex: room.snapshot.currentIndex,
      queue: room.snapshot.queue,
      positionMs: room.snapshot.positionMs,
      currentTime: room.snapshot.positionMs / 1000,
      isPlaying: room.snapshot.isPlaying,
      playbackRate: room.snapshot.playbackRate,
      isShuffle: room.snapshot.isShuffle,
      repeatMode: room.snapshot.repeatMode,
      queueVersion: room.snapshot.queueVersion,
      version: room.snapshot.version,
      activeDeviceId: room.activeDeviceId,
      lastPausedAt: room.snapshot.isPlaying ? null : (room.lastPausedAt || Date.now())
    };

    this.scheduleSavePlaybackState(roomId);

    return { updated: true, becameActive, room };
  }

  public handleHeartbeat(
    roomId: string,
    deviceId: string,
    data: { positionMs: number; isPlaying?: boolean; playbackRate?: number }
  ): { shouldBroadcast: boolean; snapshot: PlaybackSnapshot } | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;

    if (room.activeDeviceId !== deviceId) {
      return { shouldBroadcast: false, snapshot: room.snapshot };
    }

    // Renew lease
    this.renewLease(roomId, deviceId);

    const rate = typeof room.snapshot.playbackRate === 'number' && room.snapshot.playbackRate > 0
      ? room.snapshot.playbackRate
      : 1;

    const expectedMs = room.snapshot.isPlaying
      ? room.snapshot.positionMs + (Date.now() - room.snapshot.timestamp) * rate
      : room.snapshot.positionMs;

    const drift = Math.abs(data.positionMs - expectedMs);

    const isPlayingChanged = typeof data.isPlaying === 'boolean' && data.isPlaying !== room.snapshot.isPlaying;
    const playbackRateChanged = typeof data.playbackRate === 'number' && data.playbackRate !== room.snapshot.playbackRate;

    if (isPlayingChanged) {
      room.snapshot.isPlaying = data.isPlaying!;
    }
    if (playbackRateChanged) {
      room.snapshot.playbackRate = data.playbackRate!;
    }

    room.snapshot.positionMs = data.positionMs;
    room.snapshot.timestamp = Date.now();

    const shouldBroadcast = drift > 1500 || isPlayingChanged;
    if (shouldBroadcast) {
      room.snapshot.version++;
    }

    if (room.cachedState) {
      room.cachedState.positionMs = room.snapshot.positionMs;
      room.cachedState.currentTime = room.snapshot.positionMs / 1000;
      room.cachedState.isPlaying = room.snapshot.isPlaying;
      room.cachedState.playbackRate = room.snapshot.playbackRate;
      room.cachedState.version = room.snapshot.version;
    }

    return { shouldBroadcast, snapshot: room.snapshot };
  }

  public updateState(
    roomId: string,
    deviceId: string,
    state: any
  ): { updated: boolean; becameActive: boolean; room: HoladRoom } | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;

    const isActiveOnline = Boolean(room.activeDeviceId && room.devices.some(d => d.id === room.activeDeviceId && !d.isOfflinePending));
    const isActiveInGrace = Boolean(room.activeDeviceId && this.hasGraceTimer(roomId, room.activeDeviceId));
    const canClaimExpiredLease = Boolean(room.activeDeviceId && !isActiveOnline && !isActiveInGrace && state?.isPlaying === true);

    if (room.activeDeviceId === deviceId) {
      if (typeof state.lastPausedAt === 'number') {
        room.lastPausedAt = state.lastPausedAt;
      } else if (state.isPlaying === false) {
        if (room.cachedState?.isPlaying === true || room.lastPausedAt == null) {
          room.lastPausedAt = Date.now();
        }
      } else if (state.isPlaying === true) {
        room.lastPausedAt = null;
      }
      room.cachedState = { ...room.cachedState, ...state, lastPausedAt: room.lastPausedAt };
      this.syncSnapshotFromState(room, state);
      this.scheduleSavePlaybackState(roomId);
      return { updated: true, becameActive: false, room };
    } else if ((!room.activeDeviceId && state.isPlaying) || canClaimExpiredLease) {
      room.devices = room.devices.filter(d => !d.isOfflinePending || d.id === deviceId);
    room.activeDeviceId = deviceId;
      room.snapshot.activeDeviceId = deviceId;
      room.leaseExpiresAt = Date.now() + ConnectRoomManager.GRACE_PERIOD_MS;
      room.lastPausedAt = null;
      room.cachedState = { ...room.cachedState, ...state, lastPausedAt: null };
      this.syncSnapshotFromState(room, state);
      this.scheduleSavePlaybackState(roomId);
      return { updated: true, becameActive: true, room };
    }

    return { updated: false, becameActive: false, room };
  }

  private syncSnapshotFromState(room: HoladRoom, state: any): void {
    if (!state || typeof state !== 'object') return;
    if (state.trackId !== undefined) {
      room.snapshot.trackId = state.trackId;
    } else if (state.currentTrack?.id !== undefined) {
      room.snapshot.trackId = state.currentTrack.id;
    } else if (state.songId !== undefined) {
      room.snapshot.trackId = state.songId;
    }

    if (typeof state.currentIndex === 'number') {
      room.snapshot.currentIndex = state.currentIndex;
    }
    if (Array.isArray(state.queue)) {
      room.snapshot.queue = state.queue;
    }
    if (typeof state.positionMs === 'number') {
      room.snapshot.positionMs = state.positionMs;
    } else if (typeof state.currentTime === 'number') {
      room.snapshot.positionMs = Math.round(state.currentTime * 1000);
    }
    if (typeof state.isPlaying === 'boolean') {
      room.snapshot.isPlaying = state.isPlaying;
    }
    if (typeof state.playbackRate === 'number') {
      room.snapshot.playbackRate = state.playbackRate;
    }
    const isShuffleVal = typeof state.isShuffle === 'boolean'
      ? state.isShuffle
      : (typeof state.is_shuffled === 'boolean' ? state.is_shuffled : undefined);
    if (isShuffleVal !== undefined) {
      room.snapshot.isShuffle = isShuffleVal;
    }
    const rawRepeat = state.repeatMode ?? state.repeat_mode;
    if (rawRepeat === 'none' || rawRepeat === 'all' || rawRepeat === 'one') {
      room.snapshot.repeatMode = rawRepeat;
    } else if (rawRepeat === 'off') {
      room.snapshot.repeatMode = 'none';
    }
    const qv = state.queueVersion ?? state.queue_version;
    if (typeof qv === 'string') {
      room.snapshot.queueVersion = qv;
    }
    room.snapshot.activeDeviceId = room.activeDeviceId;
    room.leaseExpiresAt = Date.now() + ConnectRoomManager.GRACE_PERIOD_MS;
    room.snapshot.timestamp = Date.now();
    room.snapshot.version++;
  }

  public updateSettings(roomId: string, settings: any): HoladRoom | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;
    room.cachedState = { ...room.cachedState, ...settings };
    return room;
  }

  public getDevicesPayload(roomId: string): HoladDevicesPayload | undefined {
    const room = this.holadRooms.get(roomId);
    if (!room) return undefined;
    return {
      devices: room.devices,
      activeDeviceId: room.activeDeviceId
    };
  }

  public reconcileOffline(
    roomId: string,
    deviceId: string,
    payload: HoladReconcileOfflinePayload
  ): HoladRoom {
    const room = this.getOrCreateRoom(roomId);

    const isOtherDeviceActivelyPlaying =
      Boolean(room.activeDeviceId) &&
      room.activeDeviceId !== deviceId &&
      room.devices.some(d => d.id === room.activeDeviceId && !d.isOfflinePending) &&
      room.snapshot.isPlaying === true;

    if (isOtherDeviceActivelyPlaying) {
      return room;
    }

    this.clearGraceTimer(roomId, deviceId);

    const existingDevice = room.devices.find(d => d.id === deviceId);
    if (!existingDevice) {
      room.devices.push({
        id: deviceId,
        name: 'Device',
        socketId: ''
      });
    }

    room.devices = room.devices.filter(d => !d.isOfflinePending || d.id === deviceId);
    room.activeDeviceId = deviceId;
    room.snapshot.activeDeviceId = deviceId;

    if (Array.isArray(payload.queue)) {
      room.snapshot.queue = payload.queue;
    }
    if (typeof payload.currentIndex === 'number') {
      room.snapshot.currentIndex = payload.currentIndex;
    }
    if (payload.trackId !== undefined) {
      room.snapshot.trackId = payload.trackId;
    } else if (room.snapshot.queue.length > 0 && room.snapshot.queue[room.snapshot.currentIndex]) {
      const item = room.snapshot.queue[room.snapshot.currentIndex];
      room.snapshot.trackId = item?.id ?? null;
    }

    if (typeof payload.positionMs === 'number') {
      room.snapshot.positionMs = payload.positionMs;
    }
    if (typeof payload.isPlaying === 'boolean') {
      room.snapshot.isPlaying = payload.isPlaying;
    }
    if (typeof payload.playbackRate === 'number' && payload.playbackRate > 0) {
      room.snapshot.playbackRate = payload.playbackRate;
    }
    if (typeof payload.isShuffle === 'boolean') {
      room.snapshot.isShuffle = payload.isShuffle;
    }
    if (payload.repeatMode === 'none' || payload.repeatMode === 'all' || payload.repeatMode === 'one') {
      room.snapshot.repeatMode = payload.repeatMode;
    }
    if (typeof payload.queueVersion === 'string') {
      room.snapshot.queueVersion = payload.queueVersion;
    }

    room.snapshot.version++;
    room.snapshot.timestamp = Date.now();
    room.leaseExpiresAt = Date.now() + ConnectRoomManager.GRACE_PERIOD_MS;

    room.cachedState = {
      ...room.cachedState,
      trackId: room.snapshot.trackId,
      currentIndex: room.snapshot.currentIndex,
      queue: room.snapshot.queue,
      positionMs: room.snapshot.positionMs,
      currentTime: room.snapshot.positionMs / 1000,
      isPlaying: room.snapshot.isPlaying,
      playbackRate: room.snapshot.playbackRate,
      isShuffle: room.snapshot.isShuffle,
      repeatMode: room.snapshot.repeatMode,
      queueVersion: room.snapshot.queueVersion,
      version: room.snapshot.version,
      activeDeviceId: room.activeDeviceId,
      lastPausedAt: room.snapshot.isPlaying ? null : (room.lastPausedAt || Date.now())
    };

    // Immediate save in SQLite
    this.persistPlaybackStateNow(roomId);

    return room;
  }
}
