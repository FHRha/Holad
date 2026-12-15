import type { Server, Socket } from 'socket.io';
import { ConnectRoomManager } from './ConnectRoomManager.js';
import { connectBroadcaster, type ConnectTransportClient } from './connectBroadcaster.js';
import {
  createConnectHandlers,
  extractIncomingHost,
  handleConnectClientDisconnect,
  selectTrustedHostHeader
} from './connectCore.js';
import type {
  HoladRemoteCommand,
  SocketHoladData,
  ConnectSocketHandlerOptions
} from './types.js';

function createSocketIoClientAdapter(socket: Socket): ConnectTransportClient {
  return {
    id: socket.id,
    rawSocket: socket,
    emit: (event: string, data: unknown) => {
      socket.emit(event, data);
    },
    disconnect: () => {
      socket.disconnect();
    },
    joinRoom: (roomId: string) => {
      socket.join(`holad_${roomId}`);
    },
    getHandshakeHost: () => {
      const remoteAddress = socket.request?.socket?.remoteAddress || socket.handshake?.address;
      const rawHandshakeHost = selectTrustedHostHeader(
        (socket.handshake?.headers || {}) as Record<string, string | string[] | undefined>,
        remoteAddress
      );
      return extractIncomingHost(rawHandshakeHost);
    },
    getHoladData: () => (socket as any).holadData as SocketHoladData | undefined,
    setHoladData: (data: SocketHoladData) => {
      (socket as any).holadData = data;
    }
  };
}

export function broadcastConnectRemoteCommand(
  io: Server,
  roomId: string,
  command: HoladRemoteCommand | { type: string; payload?: any; [key: string]: any }
): void {
  connectBroadcaster.emitToRoom(io, roomId, 'holad_remoteCommand', command);
}

export function handleConnectDisconnect(
  io: Server,
  socket: Socket,
  roomManager: ConnectRoomManager
): void {
  const client = createSocketIoClientAdapter(socket);
  handleConnectClientDisconnect(io, client, roomManager);
}

const SOCKET_IO_CONNECT_EVENTS = [
  'holad_joinRoom',
  'holad_ping',
  'holad_heartbeat',
  'holad_transferPlayback',
  'holad_setActiveDevice',
  'holad_reconcileOffline',
  'holad_updateSnapshot',
  'holad_requestState',
  'holad_updateState',
  'holad_updateSettings',
  'holad_remoteCommand',
  'holad_syncTime',
  'holad_leave',
  'holad_leaveRoom'
] as const;

export function registerConnectSocketHandlers(
  io: Server,
  socket: Socket,
  database: any,
  roomManager: ConnectRoomManager,
  options?: ConnectSocketHandlerOptions
): void {
  const client = createSocketIoClientAdapter(socket);
  const handlers = createConnectHandlers(io, client, database, roomManager, options);

  for (const event of SOCKET_IO_CONNECT_EVENTS) {
    socket.on(event, (data: any) => {
      void handlers.handleEvent(event, data);
    });
  }
}
