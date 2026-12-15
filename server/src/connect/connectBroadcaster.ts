import type { Server } from 'socket.io';
import type { SocketHoladData } from './types.js';

export interface ConnectTransportClient {
  id: string;
  emit: (event: string, data: unknown) => void;
  disconnect: () => void;
  joinRoom: (roomId: string) => void;
  getHandshakeHost: () => string;
  getHoladData: () => SocketHoladData | undefined;
  setHoladData: (data: SocketHoladData) => void;
  rawSocket?: any;
}

export interface WsClientHandle {
  id: string;
  roomId: string | null;
  emit: (event: string, data: unknown) => void;
}

export class ConnectBroadcaster {
  private wsClientsById = new Map<string, WsClientHandle>();
  private wsRooms = new Map<string, Set<WsClientHandle>>();

  registerWsClient(client: WsClientHandle): void {
    this.wsClientsById.set(client.id, client);
  }

  joinWsRoom(roomId: string, client: WsClientHandle): void {
    const normalizedRoom = (roomId || '').trim().toLowerCase();
    if (!normalizedRoom) return;

    if (client.roomId && client.roomId !== normalizedRoom) {
      this.leaveWsRoom(client.roomId, client);
    }

    client.roomId = normalizedRoom;
    let roomSet = this.wsRooms.get(normalizedRoom);
    if (!roomSet) {
      roomSet = new Set<WsClientHandle>();
      this.wsRooms.set(normalizedRoom, roomSet);
    }
    roomSet.add(client);
  }

  leaveWsRoom(roomId: string, client: WsClientHandle): void {
    const normalizedRoom = (roomId || '').trim().toLowerCase();
    if (!normalizedRoom) return;
    const roomSet = this.wsRooms.get(normalizedRoom);
    if (roomSet) {
      roomSet.delete(client);
      if (roomSet.size === 0) {
        this.wsRooms.delete(normalizedRoom);
      }
    }
    if (client.roomId === normalizedRoom) {
      client.roomId = null;
    }
  }

  unregisterWsClient(client: WsClientHandle): void {
    if (client.roomId) {
      this.leaveWsRoom(client.roomId, client);
    }
    this.wsClientsById.delete(client.id);
  }

  emitToRoom(io: Server | null | undefined, roomId: string, event: string, data: unknown): void {
    const normalizedRoom = (roomId || '').trim().toLowerCase();
    if (!normalizedRoom) return;

    if (io) {
      io.to(`holad_${normalizedRoom}`).emit(event, data);
    }

    const roomSet = this.wsRooms.get(normalizedRoom);
    if (roomSet) {
      for (const wsClient of roomSet) {
        wsClient.emit(event, data);
      }
    }
  }

  emitToRoomExcept(
    io: Server | null | undefined,
    roomId: string,
    excludeClient: ConnectTransportClient,
    event: string,
    data: unknown
  ): void {
    const normalizedRoom = (roomId || '').trim().toLowerCase();
    if (!normalizedRoom) return;

    if (io) {
      if (excludeClient.rawSocket && typeof excludeClient.rawSocket.to === 'function') {
        excludeClient.rawSocket.to(`holad_${normalizedRoom}`).emit(event, data);
      } else {
        io.to(`holad_${normalizedRoom}`).emit(event, data);
      }
    }

    const roomSet = this.wsRooms.get(normalizedRoom);
    if (roomSet) {
      for (const wsClient of roomSet) {
        if (wsClient.id !== excludeClient.id) {
          wsClient.emit(event, data);
        }
      }
    }
  }

  emitToClient(
    io: Server | null | undefined,
    targetSocketId: string,
    event: string,
    data: unknown
  ): void {
    if (!targetSocketId) return;
    const wsClient = this.wsClientsById.get(targetSocketId);
    if (wsClient) {
      wsClient.emit(event, data);
      return;
    }
    if (io) {
      io.to(targetSocketId).emit(event, data);
    }
  }
}

export const connectBroadcaster = new ConnectBroadcaster();
