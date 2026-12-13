import type { Server, Socket } from 'socket.io';
import { ConnectRoomManager } from './ConnectRoomManager.js';
import { safeTimingCompare } from '../db/crypto.js';
import type {
  HoladJoinRoomPayload,
  HoladLeavePayload,
  HoladRemoteCommand,
  SocketHoladData,
  ConnectSocketHandlerOptions,
  PlaybackSnapshot,
  HoladHeartbeatPayload,
  HoladTransferPlaybackPayload,
  HoladPingPayload,
  HoladReconcileOfflinePayload
} from './types.js';
import { demoManager as defaultDemoManager } from '../demoManager.js';

export function broadcastConnectRemoteCommand(
  io: Server,
  roomId: string,
  command: HoladRemoteCommand | { type: string; payload?: any; [key: string]: any }
): void {
  const normalizedRoom = (roomId || '').trim().toLowerCase();
  io.to(`holad_${normalizedRoom}`).emit('holad_remoteCommand', command);
}

export function handleConnectDisconnect(
  io: Server,
  socket: Socket,
  roomManager: ConnectRoomManager
): void {
  const holadData = (socket as any).holadData as SocketHoladData | undefined;
  if (!holadData) return;

  const { roomId, deviceId } = holadData;
  const room = roomManager.getRoom(roomId);
  if (!room) return;

  const disconnectingDevice = room.devices.find(d => d.socketId === socket.id);
  const hasOtherActiveSocket = room.devices.some(
    d => d.id === deviceId && d.socketId !== socket.id && !d.isOfflinePending
  );
  const shouldKeepOfflinePending = Boolean(
    disconnectingDevice &&
    room.activeDeviceId === deviceId &&
    !hasOtherActiveSocket &&
    (room.snapshot.isPlaying || (room.leaseExpiresAt && room.leaseExpiresAt > Date.now()))
  );

  if (shouldKeepOfflinePending) {
    room.devices = room.devices.map(d =>
      d.socketId === socket.id ? { ...d, socketId: '', isOfflinePending: true } : d
    );
  } else {
    room.devices = room.devices.filter(d => d.socketId !== socket.id);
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
        io.to(`holad_${roomId}`).emit('holad_devices', {
          devices: currentRoom.devices,
          activeDeviceId: currentRoom.activeDeviceId
        });
        io.to(`holad_${roomId}`).emit('holad_syncState', currentRoom.snapshot);
        if (currentRoom.devices.length === 0) {
          roomManager.deleteRoom(roomId);
        }
      }
    }, remainingLeaseMs);
  }

  io.to(`holad_${roomId}`).emit('holad_devices', {
    devices: room.devices,
    activeDeviceId: room.activeDeviceId
  });

  if (room.devices.length === 0 && !roomManager.hasGraceTimer(roomId, deviceId)) {
    roomManager.deleteRoom(roomId);
  }
}

export function registerConnectSocketHandlers(
  io: Server,
  socket: Socket,
  database: any,
  roomManager: ConnectRoomManager,
  options?: ConnectSocketHandlerOptions
): void {
  socket.on('holad_joinRoom', async (data: HoladJoinRoomPayload) => {
    try {
      const { roomId, deviceId, deviceName, auth, demoSessionId } = data || {};

      if (!auth || typeof auth.user !== 'string' || typeof auth.salt !== 'string' || typeof auth.token !== 'string' || typeof auth.url !== 'string') {
        socket.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Missing or invalid authentication credentials' });
        socket.disconnect();
        return;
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
        socket.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Room mismatch: You can only join your own room' });
        socket.disconnect();
        return;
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
        socket.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Unauthorized server URL' });
        socket.disconnect();
        return;
      }

      const rawHandshakeHost = socket.handshake?.headers?.['x-forwarded-host'] || socket.handshake?.headers?.host;
      const firstHandshakeHost = (Array.isArray(rawHandshakeHost) ? rawHandshakeHost[0] : rawHandshakeHost)?.split(',')[0]?.trim().toLowerCase() || '';
      let incomingHost = '';
      if (firstHandshakeHost) {
        try {
          incomingHost = new URL(`http://${firstHandshakeHost}`).hostname.toLowerCase();
        } catch {
          incomingHost = firstHandshakeHost.replace(/:\d+$/, '');
        }
      }

      if (options?.isTargetServerAllowed && !options.isTargetServerAllowed(auth.url.replace(/\/$/, ''), incomingHost)) {
        socket.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Unauthorized server URL' });
        socket.disconnect();
        return;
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
        } catch (error: any) {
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
            socket.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Invalid Subsonic credentials' });
            socket.disconnect();
            return;
          }
        }
      } else if (!isPingSuccessful) {
        if (isKnownUser && isRoomAuthorized) {
          console.warn(`[Holad] Subsonic ping unreachable for ${auth.url}, but known user '${auth.user}' provided valid credentials for room '${normalizedRoom}'. Allowing device connection in fallback mode.`);
        } else {
          socket.emit('holad_authError', { code: 'AUTH_FAILED', message: 'Invalid Subsonic credentials or unverified server' });
          socket.disconnect();
          return;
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

      socket.join(`holad_${normalizedRoom}`);

      const room = roomManager.addDevice(normalizedRoom, {
        id: deviceId,
        name: deviceName,
        socketId: socket.id
      });

      (socket as any).holadData = { roomId: normalizedRoom, deviceId };

      // Register user presence for social features
      if (options?.registerUserPresence) {
        const socialUserId = demoSession ? demoSession.guestUserId : auth.user;
        const socialUsername = demoSession ? `Гость #${demoSession.slotId}` : auth.user;
        const userRecord = database.ensureUserWithTag(socialUserId, socialUsername);
        options.registerUserPresence(socket, userRecord.user_id, userRecord.username, userRecord.tag);
      }

      const devicesPayload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      socket.emit('holad_devices', devicesPayload);
      io.to(`holad_${normalizedRoom}`).emit('holad_devices', devicesPayload);

      // SSOT: Emit PlaybackSnapshot to newly connected client
      socket.emit('holad_syncState', room.snapshot);

      if (room.activeDeviceId && room.activeDeviceId !== deviceId) {
        const activeDev = room.devices.find(d => d.id === room.activeDeviceId);
        if (activeDev) {
          io.to(activeDev.socketId).emit('holad_remoteCommand', {
            type: 'requestState',
            fromUserId: normalizedRoom,
            fromDeviceId: deviceId
          });
        }
      }

      // Sync current exclusions from DB to newly joined device
      try {
        const userExclusions = database.getExclusions(normalizedRoom);
        socket.emit('holad_remoteCommand', {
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
          socket.emit('holad_remoteCommand', {
            type: 'preferencesUpdated',
            payload: prefs
          });
        }
      } catch (e) {
        console.error('[Holad] Failed to sync preferences on joinRoom:', e);
      }
    } catch (err) {
      console.error('[Holad] joinRoom error:', err);
    }
  });

  // NTP-light ping/pong
  socket.on('holad_ping', (data: HoladPingPayload) => {
    socket.emit('holad_pong', { t0: data?.t0, serverTime: Date.now() });
  });

  // Heartbeat handler for drift correction and lease renewal
  socket.on('holad_heartbeat', (data: HoladHeartbeatPayload) => {
    const holadData = (socket as any).holadData as SocketHoladData | undefined;
    const targetRoomId = (data?.roomId || holadData?.roomId || '').trim().toLowerCase();
    const targetDeviceId = data?.deviceId || holadData?.deviceId;
    if (!targetRoomId || !targetDeviceId) return;

    const result = roomManager.handleHeartbeat(targetRoomId, targetDeviceId, data);
    if (result && result.shouldBroadcast) {
      socket.to(`holad_${targetRoomId}`).emit('holad_syncState', result.snapshot);
    }
  });

  // Explicit playback transfer to target device
  socket.on('holad_transferPlayback', (data: HoladTransferPlaybackPayload) => {
    const holadData = (socket as any).holadData as SocketHoladData | undefined;
    const targetRoomId = (data?.roomId || holadData?.roomId || '').trim().toLowerCase();
    const targetDeviceId = data?.targetDeviceId;
    if (!targetRoomId || !targetDeviceId) return;

    const room = roomManager.transferPlayback(targetRoomId, targetDeviceId);
    if (room) {
      const payload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      io.to(`holad_${targetRoomId}`).emit('holad_devices', payload);
      io.to(`holad_${targetRoomId}`).emit('holad_syncState', room.snapshot);
    }
  });

  socket.on('holad_setActiveDevice', (deviceId: string) => {
    const data = (socket as any).holadData as SocketHoladData | undefined;
    if (!data) return;
    const room = roomManager.setActiveDevice(data.roomId, deviceId);
    if (room) {
      const payload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      socket.emit('holad_devices', payload);
      io.to(`holad_${data.roomId}`).emit('holad_devices', payload);
      io.to(`holad_${data.roomId}`).emit('holad_syncState', room.snapshot);
    }
  });

  // Reconcile playback state after offline playback
  socket.on('holad_reconcileOffline', (payload: HoladReconcileOfflinePayload) => {
    const holadData = (socket as any).holadData as SocketHoladData | undefined;
    const targetRoomId = (payload?.roomId || holadData?.roomId || '').trim().toLowerCase();
    const targetDeviceId = payload?.deviceId || holadData?.deviceId;
    if (!holadData || !targetRoomId || !targetDeviceId) return;
    if (holadData.roomId.toLowerCase() !== targetRoomId) return;

    const room = roomManager.reconcileOffline(targetRoomId, targetDeviceId, payload);
    if (room) {
      const devicesPayload = { devices: room.devices, activeDeviceId: room.activeDeviceId };
      io.to(`holad_${targetRoomId}`).emit('holad_devices', devicesPayload);
      io.to(`holad_${targetRoomId}`).emit('holad_syncState', room.snapshot);
    }
  });

  socket.on('holad_updateSnapshot', (patch: Partial<PlaybackSnapshot>) => {
    const data = (socket as any).holadData as SocketHoladData | undefined;
    if (!data) return;
    const result = roomManager.updateSnapshot(data.roomId, data.deviceId, patch);
    if (result && result.updated) {
      if (result.becameActive) {
        const payload = { devices: result.room.devices, activeDeviceId: result.room.activeDeviceId };
        io.to(`holad_${data.roomId}`).emit('holad_devices', payload);
      }
      socket.to(`holad_${data.roomId}`).emit('holad_syncState', result.room.snapshot);
    }
  });

  socket.on('holad_requestState', () => {
    const data = (socket as any).holadData as SocketHoladData | undefined;
    if (!data) return;
    const room = roomManager.getRoom(data.roomId);
    if (room) {
      socket.emit('holad_syncState', room.snapshot);
      if (room.activeDeviceId && room.activeDeviceId !== data.deviceId) {
        const activeDev = room.devices.find(d => d.id === room.activeDeviceId);
        if (activeDev) {
          io.to(activeDev.socketId).emit('holad_remoteCommand', {
            type: 'requestState',
            fromUserId: data.roomId,
            fromDeviceId: data.deviceId
          });
        }
      }
    }
  });

  socket.on('holad_updateState', (state: any) => {
    const data = (socket as any).holadData as SocketHoladData | undefined;
    if (!data) return;
    const result = roomManager.updateState(data.roomId, data.deviceId, state);
    if (result && result.updated) {
      if (result.becameActive) {
        const payload = { devices: result.room.devices, activeDeviceId: result.room.activeDeviceId };
        io.to(`holad_${data.roomId}`).emit('holad_devices', payload);
      }
      socket.to(`holad_${data.roomId}`).emit('holad_syncState', result.room.snapshot);
    }
  });

  socket.on('holad_updateSettings', (settings: any) => {
    const data = (socket as any).holadData as SocketHoladData | undefined;
    if (!data) return;
    const room = roomManager.updateSettings(data.roomId, settings);
    if (room) {
      io.to(`holad_${data.roomId}`).emit('holad_syncSettings', settings);
    }
  });

  socket.on('holad_remoteCommand', (command: { type: string; payload?: any; [key: string]: any }) => {
    const data = (socket as any).holadData as SocketHoladData | undefined;
    if (!data) return;
    const normalizedRoom = (data.roomId || '').trim().toLowerCase();

    if (command?.type === 'exclusionToggled' && command?.payload) {
      try {
        const {
          entityId,
          entityType,
          isExcluded,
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
            io.to(`holad_${normalizedRoom}`).emit('holad_devices', devicesPayload);
            io.to(`holad_${normalizedRoom}`).emit('holad_syncState', snap);
            return;
          }
        }
      }
    }

    io.to(`holad_${normalizedRoom}`).emit('holad_remoteCommand', {
      ...command,
      fromUserId: normalizedRoom,
      fromDeviceId: data.deviceId
    });
  });

  socket.on('holad_syncTime', (data: any) => {
    const holadData = (socket as any).holadData as SocketHoladData | undefined;
    if (!holadData) return;
    socket.to(`holad_${holadData.roomId}`).emit('holad_syncTime', data);
  });

  socket.on('holad_leave', (data: HoladLeavePayload) => {
    const rawRoom = data?.roomId || (socket as any).holadData?.roomId;
    const rawDevice = data?.deviceId || (socket as any).holadData?.deviceId;
    if (!rawRoom || !rawDevice) return;
    const normalizedRoom = typeof rawRoom === 'string' ? rawRoom.trim().toLowerCase() : '';
    if (!normalizedRoom) return;
    const room = roomManager.getRoom(normalizedRoom);
    if (room) {
      roomManager.clearGraceTimer(normalizedRoom, rawDevice);
      room.devices = room.devices.filter(d => d.id !== rawDevice && d.socketId !== socket.id);
      if (room.activeDeviceId === rawDevice) {
        // Hold 45 second grace period timer
        roomManager.startGracePeriod(normalizedRoom, rawDevice, () => {
          const currentRoom = roomManager.getRoom(normalizedRoom);
          if (currentRoom && currentRoom.activeDeviceId === rawDevice) {
            roomManager.handleLeaseExpiration(normalizedRoom, rawDevice);
            io.to(`holad_${normalizedRoom}`).emit('holad_devices', {
              devices: currentRoom.devices,
              activeDeviceId: currentRoom.activeDeviceId
            });
            io.to(`holad_${normalizedRoom}`).emit('holad_syncState', currentRoom.snapshot);
            if (currentRoom.devices.length === 0) {
              roomManager.deleteRoom(normalizedRoom);
            }
          }
        });
      }
      io.to(`holad_${normalizedRoom}`).emit('holad_devices', {
        devices: room.devices,
        activeDeviceId: room.activeDeviceId
      });
      if (room.devices.length === 0 && !roomManager.hasGraceTimer(normalizedRoom, rawDevice)) {
        roomManager.deleteRoom(normalizedRoom);
      }
    }
  });
}
