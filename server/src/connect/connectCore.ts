import type { Server } from 'socket.io';
import { ConnectRoomManager } from './ConnectRoomManager.js';
import { safeTimingCompare } from '../db/crypto.js';
import { demoManager as defaultDemoManager } from '../demoManager.js';
import { connectBroadcaster, type ConnectTransportClient } from './connectBroadcaster.js';
import type {
  HoladJoinRoomPayload,
  HoladLeavePayload,
  ConnectSocketHandlerOptions,
  PlaybackSnapshot,
  HoladHeartbeatPayload,
  HoladTransferPlaybackPayload,
  HoladPingPayload,
  HoladReconcileOfflinePayload
} from './types.js';

export function isTrustedProxyAddress(remoteAddress: string | undefined): boolean {
  if (process.env.TRUST_PROXY === 'true') return true;
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase().replace(/^::ffff:/, '');
  if (!normalized) return false;
  if (normalized === '::1' || normalized === 'localhost' || /^127\./.test(normalized)) {
    return true;
  }
  if (/^10\./.test(normalized)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(normalized)) return true;
  if (/^192\.168\./.test(normalized)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;
  return false;
}

export function selectTrustedHostHeader(
  headers: Record<string, string | string[] | undefined>,
  remoteAddress?: string
): string | undefined {
  const rawHost = isTrustedProxyAddress(remoteAddress)
    ? (headers['x-forwarded-host'] || headers.host)
    : headers.host;
  return Array.isArray(rawHost) ? rawHost[0] : rawHost;
}

export function extractIncomingHost(rawHandshakeHost: string | string[] | undefined): string {
  const firstHandshakeHost = (Array.isArray(rawHandshakeHost) ? rawHandshakeHost[0] : rawHandshakeHost)
    ?.split(',')[0]
    ?.trim()
    .toLowerCase() || '';
  if (!firstHandshakeHost) return '';
  try {
    return new URL(`http://${firstHandshakeHost}`).hostname.toLowerCase();
  } catch {
    return firstHandshakeHost.replace(/:\d+$/, '');
  }
}

export function handleConnectClientDisconnect(
  io: Server | null | undefined,
  client: ConnectTransportClient,
  roomManager: ConnectRoomManager
): void {
  const holadData = client.getHoladData();
  if (!holadData) return;

  const { roomId, deviceId } = holadData;
  const room = roomManager.getRoom(roomId);
  if (!room) return;

  const disconnectingDevice = room.devices.find(d => d.socketId === client.id);
  const hasOtherActiveSocket = room.devices.some(
    d => d.id === deviceId && d.socketId !== client.id && !d.isOfflinePending
  );
  const shouldKeepOfflinePending = Boolean(
    disconnectingDevice &&
    room.activeDeviceId === deviceId &&
    !hasOtherActiveSocket &&
    (room.snapshot.isPlaying || (room.leaseExpiresAt && room.leaseExpiresAt > Date.now()))
  );

  if (shouldKeepOfflinePending) {
    room.devices = room.devices.map(d =>
      d.socketId === client.id ? { ...d, socketId: '', isOfflinePending: true } : d
    );
  } else {
    room.devices = room.devices.filter(d => d.socketId !== client.id);
  }

  if (room.activeDeviceId === deviceId && !room.devices.some(d => d.id === deviceId && !d.isOfflinePending)) {
    // The active device disconnected!
    // Hold a Grace Period (at least 45s, or remaining stream lease) for network blips / mobile sleep / background playback.
    const remainingLeaseMs = room.leaseExpiresAt && room.leaseExpiresAt > Date.now()
      ? Math.max(
          ConnectRoomManager.GRACE_PERIOD_MS,
          Math.min(
            room.leaseExpiresAt - Date.now(),
            ConnectRoomManager.MAX_LEASE_EXTENSION_MS + ConnectRoomManager.GRACE_PERIOD_MS
          )
        )
      : ConnectRoomManager.GRACE_PERIOD_MS;

    roomManager.startGracePeriod(roomId, deviceId, () => {
      const currentRoom = roomManager.getRoom(roomId);
      if (currentRoom && currentRoom.activeDeviceId === deviceId) {
        // Grace period expired without reconnect.
        // Server does NOT transfer sound to another device automatically!
        roomManager.handleLeaseExpiration(roomId, deviceId);
        connectBroadcaster.emitToRoom(io, roomId, 'holad_devices', {
          devices: currentRoom.devices,
          activeDeviceId: currentRoom.activeDeviceId
        });
        connectBroadcaster.emitToRoom(io, roomId, 'holad_syncState', currentRoom.snapshot);
        if (currentRoom.devices.length === 0) {
          roomManager.deleteRoom(roomId);
        }
      }
    }, remainingLeaseMs);
  }

  connectBroadcaster.emitToRoom(io, roomId, 'holad_devices', {
    devices: room.devices,
    activeDeviceId: room.activeDeviceId
  });

  if (room.devices.length === 0 && !roomManager.hasGraceTimer(roomId, deviceId)) {
    roomManager.deleteRoom(roomId);
  }
}

export function createConnectHandlers(
  io: Server | null | undefined,
  client: ConnectTransportClient,
  database: any,
  roomManager: ConnectRoomManager,
  options?: ConnectSocketHandlerOptions
) {
  const handleJoinRoom = async (data: HoladJoinRoomPayload): Promise<boolean> => {
    try {
      const { roomId, deviceId, deviceName, auth, demoSessionId } = data || {};

      if (!auth || typeof auth.user !== 'string' || typeof auth.salt !== 'string' || typeof auth.token !== 'string' || typeof auth.url !== 'string') {
        client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Missing or invalid authentication credentials' });
        client.disconnect();
        return false;
      }

      if (typeof deviceId !== 'string' || deviceId.trim().length === 0 || typeof deviceName !== 'string') {
        client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Missing or invalid device information' });
        client.disconnect();
        return false;
      }

      const demoMgr = options?.demoManager ?? defaultDemoManager;
      const demoSession = demoMgr?.isEnabled()
        ? (demoSessionId ? demoMgr.getSession(demoSessionId) : demoMgr.getSessionByGuestUserId(roomId))
        : null;

      const rawRoom = (typeof roomId === 'string' ? roomId : '').trim();
      const authUserClean = auth.user.trim().toLowerCase();
      const normalizedRoom = rawRoom ? rawRoom.toLowerCase() : authUserClean;

      const isDemoMatch = !!demoSession && (
        normalizedRoom === demoSession.guestUserId.toLowerCase() ||
        (authUserClean === demoSession.account.user.toLowerCase() && normalizedRoom === demoSession.guestUserId.toLowerCase())
      );

      if (!isDemoMatch && authUserClean !== normalizedRoom) {
        client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Room mismatch: You can only join your own room' });
        client.disconnect();
        return false;
      }

      let accounts = options?.getNavidromeAccounts ? options.getNavidromeAccounts() : database.getNavidromeAccounts();
      if (accounts.length === 0) {
        accounts = database.getNavidromeAccounts();
        if (options?.setNavidromeAccounts) {
          options.setNavidromeAccounts(accounts);
        }
      }

      const dbAccount = accounts.find((a: any) =>
        a.user.toLowerCase() === authUserClean && (
          (a.token && safeTimingCompare(a.token, auth.token)) ||
          (a.url && a.url.replace(/\/$/, '') === auth.url.replace(/\/$/, ''))
        )
      ) || accounts.find((a: any) => a.user.toLowerCase() === authUserClean);
      const isEnvUser = !!process.env.NAVIDROME_USER && process.env.NAVIDROME_USER.toLowerCase() === authUserClean;
      const isKnownUser = !!dbAccount || isEnvUser || isDemoMatch;

      const isWhitelisted = !!process.env.NAVIDROME_URL || accounts.length === 0 || isKnownUser || authUserClean === normalizedRoom || accounts.some((a: any) => a.url.replace(/\/$/, '') === auth.url.replace(/\/$/, ''));
      if (!isWhitelisted) {
        client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Unauthorized server URL' });
        client.disconnect();
        return false;
      }

      const incomingHost = client.getHandshakeHost();

      if (options?.isTargetServerAllowed && !options.isTargetServerAllowed(auth.url.replace(/\/$/, ''), incomingHost)) {
        client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Unauthorized server URL' });
        client.disconnect();
        return false;
      }

      // Try resolving URL candidates for Subsonic verification
      const candidates = options?.getNavidromeCandidates
        ? options.getNavidromeCandidates(auth.url, dbAccount?.url)
        : [auth.url];
      let resolvedUrl = candidates[0] || auth.url;
      let isPingSuccessful = false;

      for (const candidate of candidates) {
        if (options?.isTargetServerAllowed && !options.isTargetServerAllowed(candidate.replace(/\/$/, ''), incomingHost)) {
          continue;
        }
        try {
          const pingUrl = `${candidate.replace(/\/$/, '')}/rest/ping.view?u=${encodeURIComponent(auth.user)}&t=${encodeURIComponent(auth.token)}&s=${encodeURIComponent(auth.salt)}&v=1.16.1&c=StreamNavi&f=json`;
          const response = await fetch(pingUrl, { signal: AbortSignal.timeout(3000) });
          const json = await response.json().catch(() => null);
          if (response.ok && json?.['subsonic-response']?.status === 'ok') {
            isPingSuccessful = true;
            resolvedUrl = candidate;
            break;
          }
        } catch {
          // Continue to next candidate
        }
      }

      const hasValidAuth = Boolean(auth.user && auth.salt && auth.token && auth.url);
      const isRoomAuthorized = hasValidAuth && (authUserClean === normalizedRoom || isDemoMatch);
      const isTokenMatched = Boolean(
        accounts.some((a: any) =>
          a.user.toLowerCase() === authUserClean &&
          a.token &&
          safeTimingCompare(a.token, auth.token)
        )
      );

      if (dbAccount) {
        if (!isPingSuccessful && !isTokenMatched) {
          if (isRoomAuthorized) {
            console.warn(`[Holad] Subsonic ping unreachable for ${auth.url}, but user '${auth.user}' provided valid credentials for room '${normalizedRoom}'. Allowing device connection in fallback mode.`);
          } else {
            client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Invalid Subsonic credentials' });
            client.disconnect();
            return false;
          }
        }
      } else if (!isPingSuccessful) {
        if (isKnownUser && isRoomAuthorized) {
          console.warn(`[Holad] Subsonic ping unreachable for ${auth.url}, but known user '${auth.user}' provided valid credentials for room '${normalizedRoom}'. Allowing device connection in fallback mode.`);
        } else {
          client.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Invalid Subsonic credentials or unverified server' });
          client.disconnect();
          return false;
        }
      }

      // Register or refresh account in DB only if this user is an authorized account on an allowed target server
      try {
        const cleanAuthUrl = resolvedUrl.replace(/\/$/, '');
        const isAllowed = options?.isTargetServerAllowed ? options.isTargetServerAllowed(cleanAuthUrl, incomingHost) : true;
        const shouldSaveAccount = isPingSuccessful || (Boolean(dbAccount) && isTokenMatched);
        if (isAllowed && shouldSaveAccount) {
          database.saveNavidromeAccount({
            url: cleanAuthUrl,
            user: auth.user,
            token: auth.token,
            salt: auth.salt
          });
          const updated = database.getNavidromeAccounts();
          if (options?.setNavidromeAccounts) {
            options.setNavidromeAccounts(updated);
          }
        }
      } catch (e) {
        console.warn('[Holad] Failed to auto-save account on joinRoom:', e);
      }

      client.joinRoom(normalizedRoom);

      const room = roomManager.addDevice(normalizedRoom, {
        id: deviceId,
        name: deviceName,
        socketId: client.id
      });

      client.setHoladData({ roomId: normalizedRoom, deviceId });

      // Register user presence for social features (Socket.IO sockets)
      if (options?.registerUserPresence && client.rawSocket) {
        const socialUserId = demoSession ? demoSession.guestUserId : auth.user;
        const socialUsername = demoSession ? `Гость #${demoSession.slotId}` : auth.user;
        const userRecord = database.ensureUserWithTag(socialUserId, socialUsername);
        options.registerUserPresence(client.rawSocket, userRecord.user_id, userRecord.username, userRecord.tag);
      }

      const devicesPayload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      client.emit('holad_devices', devicesPayload);
      connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_devices', devicesPayload);

      // SSOT: Emit PlaybackSnapshot to newly connected client
      client.emit('holad_syncState', room.snapshot);

      if (room.activeDeviceId && room.activeDeviceId !== deviceId) {
        const activeDev = room.devices.find(d => d.id === room.activeDeviceId);
        if (activeDev) {
          connectBroadcaster.emitToClient(io, activeDev.socketId, 'holad_remoteCommand', {
            type: 'requestState',
            fromUserId: normalizedRoom,
            fromDeviceId: deviceId
          });
        }
      }

      // Sync current exclusions from DB to newly joined device
      try {
        const userExclusions = database.getExclusions(normalizedRoom);
        client.emit('holad_remoteCommand', {
          type: 'exclusionsSynced',
          payload: userExclusions
        });
      } catch (e) {
        console.error('[Holad] Failed to sync exclusions on joinRoom:', e);
      }

      // Sync current preferences & profiles from DB to newly joined device
      try {
        const prefs = typeof database?.getPreferences === 'function' ? database.getPreferences(normalizedRoom) : null;
        if (prefs) {
          client.emit('holad_remoteCommand', {
            type: 'preferencesUpdated',
            payload: prefs
          });
        }
      } catch (e) {
        console.error('[Holad] Failed to sync preferences on joinRoom:', e);
      }

      return true;
    } catch (err) {
      console.error('[Holad] joinRoom error:', err);
      return false;
    }
  };

  const handlePing = (data: HoladPingPayload) => {
    client.emit('holad_pong', { t0: data?.t0, serverTime: Date.now() });
  };

  const handleHeartbeat = (data: HoladHeartbeatPayload) => {
    const holadData = client.getHoladData();
    if (!holadData) return;
    if (data?.roomId !== undefined && typeof data.roomId !== 'string') return;
    const targetRoomId = (data?.roomId || holadData.roomId || '').trim().toLowerCase();
    const targetDeviceId = data?.deviceId || holadData.deviceId;
    if (!targetRoomId || !targetDeviceId) return;
    if (holadData.roomId.toLowerCase() !== targetRoomId) return;

    const result = roomManager.handleHeartbeat(targetRoomId, targetDeviceId, data);
    if (result && result.shouldBroadcast) {
      connectBroadcaster.emitToRoomExcept(io, targetRoomId, client, 'holad_syncState', result.snapshot);
    }
  };

  const handleTransferPlayback = (data: HoladTransferPlaybackPayload) => {
    const holadData = client.getHoladData();
    if (!holadData) return;
    if (data?.roomId !== undefined && typeof data.roomId !== 'string') return;
    const targetRoomId = (data?.roomId || holadData.roomId || '').trim().toLowerCase();
    const targetDeviceId = data?.targetDeviceId;
    if (!targetRoomId || !targetDeviceId) return;
    if (holadData.roomId.toLowerCase() !== targetRoomId) return;

    const room = roomManager.transferPlayback(targetRoomId, targetDeviceId);
    if (room) {
      const payload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      connectBroadcaster.emitToRoom(io, targetRoomId, 'holad_devices', payload);
      connectBroadcaster.emitToRoom(io, targetRoomId, 'holad_syncState', room.snapshot);
    }
  };

  const handleSetActiveDevice = (deviceId: string) => {
    const data = client.getHoladData();
    if (!data) return;
    const room = roomManager.setActiveDevice(data.roomId, deviceId);
    if (room) {
      const payload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      client.emit('holad_devices', payload);
      connectBroadcaster.emitToRoom(io, data.roomId, 'holad_devices', payload);
      connectBroadcaster.emitToRoom(io, data.roomId, 'holad_syncState', room.snapshot);
    }
  };

  const handleReconcileOffline = (payload: HoladReconcileOfflinePayload) => {
    const holadData = client.getHoladData();
    const targetRoomId = (payload?.roomId || holadData?.roomId || '').trim().toLowerCase();
    const targetDeviceId = payload?.deviceId || holadData?.deviceId;
    if (!holadData || !targetRoomId || !targetDeviceId) return;
    if (holadData.roomId.toLowerCase() !== targetRoomId) return;

    const room = roomManager.reconcileOffline(targetRoomId, targetDeviceId, payload);
    if (room) {
      const devicesPayload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      connectBroadcaster.emitToRoom(io, targetRoomId, 'holad_devices', devicesPayload);
      connectBroadcaster.emitToRoom(io, targetRoomId, 'holad_syncState', room.snapshot);
    }
  };

  const handleUpdateSnapshot = (patch: Partial<PlaybackSnapshot>) => {
    const data = client.getHoladData();
    if (!data) return;
    const result = roomManager.updateSnapshot(data.roomId, data.deviceId, patch);
    if (result && result.updated) {
      if (result.becameActive) {
        const payload = { devices: result.room.devices, activeDeviceId: result.room.activeDeviceId };
        connectBroadcaster.emitToRoom(io, data.roomId, 'holad_devices', payload);
      }
      connectBroadcaster.emitToRoomExcept(io, data.roomId, client, 'holad_syncState', result.room.snapshot);
    }
  };

  const handleRequestState = () => {
    const data = client.getHoladData();
    if (!data) return;
    const room = roomManager.getRoom(data.roomId);
    if (room) {
      client.emit('holad_syncState', room.snapshot);
      if (room.activeDeviceId && room.activeDeviceId !== data.deviceId) {
        const activeDev = room.devices.find(d => d.id === room.activeDeviceId);
        if (activeDev) {
          connectBroadcaster.emitToClient(io, activeDev.socketId, 'holad_remoteCommand', {
            type: 'requestState',
            fromUserId: data.roomId,
            fromDeviceId: data.deviceId
          });
        }
      }
    }
  };

  const handleUpdateState = (state: any) => {
    const data = client.getHoladData();
    if (!data) return;
    const result = roomManager.updateState(data.roomId, data.deviceId, state);
    if (result && result.updated) {
      if (result.becameActive) {
        const payload = { devices: result.room.devices, activeDeviceId: result.room.activeDeviceId };
        connectBroadcaster.emitToRoom(io, data.roomId, 'holad_devices', payload);
      }
      connectBroadcaster.emitToRoomExcept(io, data.roomId, client, 'holad_syncState', result.room.snapshot);
    }
  };

  const handleUpdateSettings = (settings: any) => {
    const data = client.getHoladData();
    if (!data) return;
    const room = roomManager.updateSettings(data.roomId, settings);
    if (room) {
      connectBroadcaster.emitToRoom(io, data.roomId, 'holad_syncSettings', settings);
    }
  };

  const handleRemoteCommand = (command: { type: string; payload?: any; [key: string]: any }) => {
    const data = client.getHoladData();
    if (!data) return;
    const normalizedRoom = (data.roomId || '').trim().toLowerCase();

    if (command?.type === 'exclusionToggled' && command?.payload) {
      try {
        const {
          entityId,
          entityType,
          fingerprint,
          title,
          artist,
          album,
          trackNumber,
          duration,
          fileName,
          path,
          lyrics,
          lyricsHash
        } = command.payload;
        if (entityId && entityType && typeof database?.toggleExclusion === 'function') {
          database.toggleExclusion(normalizedRoom, entityId, entityType, {
            title,
            artist,
            album,
            trackNumber,
            duration,
            fileName,
            path,
            lyrics,
            lyricsHash,
            fingerprint
          });
        }
      } catch (err) {
        console.error('[Holad] Failed to save exclusion on holad_remoteCommand:', err);
      }
    }

    const explicitTakeoverCommands = new Set(['play', 'next', 'prev', 'previous', 'setTrack', 'setQueue']);
    if (command?.type && explicitTakeoverCommands.has(command.type)) {
      const room = roomManager.getRoom(normalizedRoom);
      if (room && room.activeDeviceId && room.activeDeviceId !== data.deviceId) {
        const isActiveOnline = room.devices.some(d => d.id === room.activeDeviceId && !d.isOfflinePending);
        if (!isActiveOnline) {
          const updatedRoom = roomManager.transferPlayback(normalizedRoom, data.deviceId);
          if (updatedRoom) {
            const snap = updatedRoom.snapshot;
            if (command.type === 'play') {
              snap.isPlaying = true;
            } else if (command.type === 'next' && snap.queue.length > 0) {
              let nextIdx = snap.currentIndex + 1;
              if (nextIdx >= snap.queue.length && snap.repeatMode === 'all') {
                nextIdx = 0;
              }
              if (nextIdx >= 0 && nextIdx < snap.queue.length) {
                snap.currentIndex = nextIdx;
                snap.trackId = snap.queue[nextIdx]?.id ?? null;
                snap.positionMs = 0;
                snap.isPlaying = true;
              }
            } else if ((command.type === 'prev' || command.type === 'previous') && snap.queue.length > 0) {
              const prevIdx = snap.currentIndex > 0 ? snap.currentIndex - 1 : 0;
              snap.currentIndex = prevIdx;
              snap.trackId = snap.queue[prevIdx]?.id ?? null;
              snap.positionMs = 0;
              snap.isPlaying = true;
            } else if (command.type === 'setTrack' && typeof command.payload === 'number') {
              const idx = command.payload;
              if (idx >= 0 && idx < snap.queue.length) {
                snap.currentIndex = idx;
                snap.trackId = snap.queue[idx]?.id ?? null;
                snap.positionMs = 0;
                snap.isPlaying = true;
              }
            } else if (command.type === 'setQueue' && Array.isArray(command.payload?.queue)) {
              const nextQueue = command.payload.queue;
              const nextIdx = typeof command.payload?.currentIndex === 'number'
                ? Math.max(0, Math.min(command.payload.currentIndex, Math.max(0, nextQueue.length - 1)))
                : 0;
              snap.queue = nextQueue;
              snap.currentIndex = nextIdx;
              snap.trackId = nextQueue[nextIdx]?.id ?? null;
              snap.positionMs = 0;
              snap.isPlaying = true;
            }
            snap.timestamp = Date.now();
            snap.version++;
            if (updatedRoom.cachedState) {
              updatedRoom.cachedState.isPlaying = snap.isPlaying;
              updatedRoom.cachedState.currentIndex = snap.currentIndex;
              updatedRoom.cachedState.trackId = snap.trackId;
              updatedRoom.cachedState.positionMs = snap.positionMs;
              updatedRoom.cachedState.currentTime = snap.positionMs / 1000;
              updatedRoom.cachedState.queue = snap.queue;
              updatedRoom.cachedState.lastPausedAt = snap.isPlaying ? null : (updatedRoom.cachedState.lastPausedAt || Date.now());
            }
            roomManager.scheduleSavePlaybackState(normalizedRoom);
            const devicesPayload = { devices: updatedRoom.devices, activeDeviceId: updatedRoom.activeDeviceId };
            connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_devices', devicesPayload);
            connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_syncState', snap);
            return;
          }
        }
      }
    }

    connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_remoteCommand', {
      ...command,
      fromUserId: normalizedRoom,
      fromDeviceId: data.deviceId
    });
  };

  const handleSyncTime = (data: any) => {
    const holadData = client.getHoladData();
    if (!holadData) return;
    connectBroadcaster.emitToRoomExcept(io, holadData.roomId, client, 'holad_syncTime', data);
  };

  const handleLeave = (data: HoladLeavePayload) => {
    const holadData = client.getHoladData();
    if (!holadData) return;
    if (data?.roomId !== undefined && typeof data.roomId !== 'string') return;
    const rawRoom = data?.roomId || holadData.roomId;
    const rawDevice = data?.deviceId || holadData.deviceId;
    if (!rawRoom || !rawDevice) return;
    const normalizedRoom = typeof rawRoom === 'string' ? rawRoom.trim().toLowerCase() : '';
    if (!normalizedRoom || holadData.roomId.toLowerCase() !== normalizedRoom) return;
    const room = roomManager.getRoom(normalizedRoom);
    if (room) {
      roomManager.clearGraceTimer(normalizedRoom, rawDevice);
      room.devices = room.devices.filter(d => d.id !== rawDevice && d.socketId !== client.id);
      if (room.activeDeviceId === rawDevice) {
        // Hold 45 second grace period timer
        roomManager.startGracePeriod(normalizedRoom, rawDevice, () => {
          const currentRoom = roomManager.getRoom(normalizedRoom);
          if (currentRoom && currentRoom.activeDeviceId === rawDevice) {
            roomManager.handleLeaseExpiration(normalizedRoom, rawDevice);
            connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_devices', {
              devices: currentRoom.devices,
              activeDeviceId: currentRoom.activeDeviceId
            });
            connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_syncState', currentRoom.snapshot);
            if (currentRoom.devices.length === 0) {
              roomManager.deleteRoom(normalizedRoom);
            }
          }
        });
      }
      connectBroadcaster.emitToRoom(io, normalizedRoom, 'holad_devices', {
        devices: room.devices,
        activeDeviceId: room.activeDeviceId
      });
      if (room.devices.length === 0 && !roomManager.hasGraceTimer(normalizedRoom, rawDevice)) {
        roomManager.deleteRoom(normalizedRoom);
      }
    }
  };

  const handleEvent = async (event: string, data: any): Promise<void> => {
    switch (event) {
      case 'holad_joinRoom':
        await handleJoinRoom(data);
        break;
      case 'holad_ping':
        handlePing(data);
        break;
      case 'holad_heartbeat':
        handleHeartbeat(data);
        break;
      case 'holad_transferPlayback':
        handleTransferPlayback(data);
        break;
      case 'holad_setActiveDevice':
        handleSetActiveDevice(data);
        break;
      case 'holad_reconcileOffline':
        handleReconcileOffline(data);
        break;
      case 'holad_updateSnapshot':
        handleUpdateSnapshot(data);
        break;
      case 'holad_requestState':
        handleRequestState();
        break;
      case 'holad_updateState':
        handleUpdateState(data);
        break;
      case 'holad_updateSettings':
        handleUpdateSettings(data);
        break;
      case 'holad_remoteCommand':
        handleRemoteCommand(data);
        break;
      case 'holad_syncTime':
        handleSyncTime(data);
        break;
      case 'holad_leave':
      case 'holad_leaveRoom':
        handleLeave(data);
        break;
    }
  };

  const handleDisconnect = () => {
    handleConnectClientDisconnect(io, client, roomManager);
  };

  return {
    handleJoinRoom,
    handleEvent,
    handleDisconnect
  };
}
