import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Server as SocketIoServer } from 'socket.io';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { ConnectRoomManager } from './ConnectRoomManager.js';
import {
  connectBroadcaster,
  type ConnectTransportClient,
  type WsClientHandle
} from './connectBroadcaster.js';
import { createConnectHandlers, extractIncomingHost, selectTrustedHostHeader } from './connectCore.js';
import type { ConnectSocketHandlerOptions, SocketHoladData } from './types.js';

export interface ConnectWsServerOptions {
  httpServer: HttpServer;
  io: SocketIoServer;
  database: any;
  roomManager: ConnectRoomManager;
  normalizedBase?: string;
  isOriginAllowed: (origin: string | undefined, hostHeader?: string) => boolean;
  extractHostHeader: (
    headers: Record<string, string | string[] | undefined>,
    remoteAddress?: string
  ) => string | undefined;
  connectOptions?: ConnectSocketHandlerOptions;
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxMessagesPerSecond?: number;
}

const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_MAX_MESSAGES_PER_SEC = 40;
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB

function rawDataToString(rawData: RawData): string {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8');
  return Buffer.from(rawData).toString('utf8');
}

export function attachConnectWsServer(opts: ConnectWsServerOptions): {
  wss: WebSocketServer;
  close: () => void;
} {
  const {
    httpServer,
    io,
    database,
    roomManager,
    normalizedBase = '',
    isOriginAllowed,
    extractHostHeader,
    connectOptions,
    authTimeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    maxMessagesPerSecond = DEFAULT_MAX_MESSAGES_PER_SEC
  } = opts;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES
  });

  const clientAliveMap = new WeakMap<WebSocket, boolean>();

  const isConnectWsRequest = (req: IncomingMessage): boolean => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      pathname = (req.url || '').split('?')[0] || '';
    }
    const pathLower = pathname.toLowerCase();
    if (pathLower === '/socket.io/connect-ws' || pathLower === '/api/connect-ws') return true;
    if (pathLower === '/holad/socket.io/connect-ws' || pathLower === '/holad/api/connect-ws') return true;
    if (
      normalizedBase &&
      (pathLower === `${normalizedBase.toLowerCase()}/socket.io/connect-ws` ||
        pathLower === `${normalizedBase.toLowerCase()}/api/connect-ws`)
    ) {
      return true;
    }
    const forwardedPrefix = typeof req.headers?.['x-forwarded-prefix'] === 'string'
      ? req.headers['x-forwarded-prefix'].trim().replace(/\/$/, '').toLowerCase()
      : '';
    if (
      forwardedPrefix &&
      (pathLower === `${forwardedPrefix}/socket.io/connect-ws` ||
        pathLower === `${forwardedPrefix}/api/connect-ws`)
    ) {
      return true;
    }
    if (/^\/[^/]+\/(?:socket\.io\/connect-ws|api\/connect-ws)$/i.test(pathname)) return true;
    return false;
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!isConnectWsRequest(req)) {
      return false;
    }

    const origin = req.headers.origin;
    const hostHeader = extractHostHeader(req.headers, req.socket?.remoteAddress);
    if (!isOriginAllowed(origin, hostHeader)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
    return true;
  };

  // Intercept upgrade before engine.io so /socket.io/connect-ws is not hijacked or aborted by Socket.IO
  const existingUpgradeListeners = httpServer.listeners('upgrade').slice() as Array<
    (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  >;
  httpServer.removeAllListeners('upgrade');
  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (onUpgrade(req, socket, head)) {
      return;
    }
    for (const listener of existingUpgradeListeners) {
      listener.call(httpServer, req, socket, head);
    }
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const clientId = `ws_${crypto.randomUUID()}`;
    clientAliveMap.set(ws, true);

    ws.on('pong', () => {
      clientAliveMap.set(ws, true);
    });

    let isAuthenticated = false;
    let holadData: SocketHoladData | undefined;
    let rateWindowStart = Date.now();
    let rateCount = 0;

    const sendFrame = (event: string, data: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ event, data }));
      }
    };

    const wsHandle: WsClientHandle = {
      id: clientId,
      roomId: null,
      emit: sendFrame
    };

    connectBroadcaster.registerWsClient(wsHandle);

    const transportClient: ConnectTransportClient = {
      id: clientId,
      emit: sendFrame,
      disconnect: () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(4003, 'Authentication failed');
        }
      },
      joinRoom: (roomId: string) => {
        connectBroadcaster.joinWsRoom(roomId, wsHandle);
      },
      getHandshakeHost: () => {
        const rawHandshakeHost = selectTrustedHostHeader(req.headers, req.socket?.remoteAddress);
        return extractIncomingHost(rawHandshakeHost);
      },
      getHoladData: () => holadData,
      setHoladData: (data: SocketHoladData) => {
        holadData = data;
      }
    };

    const handlers = createConnectHandlers(io, transportClient, database, roomManager, connectOptions);

    const authTimer = setTimeout(() => {
      if (!isAuthenticated && ws.readyState === WebSocket.OPEN) {
        ws.close(4001, 'Authentication timeout');
      }
    }, authTimeoutMs);
    if (authTimer.unref) {
      authTimer.unref();
    }

    ws.on('message', async (rawData: RawData) => {
      const now = Date.now();
      if (now - rateWindowStart >= 1000) {
        rateWindowStart = now;
        rateCount = 1;
      } else {
        rateCount += 1;
        if (rateCount > maxMessagesPerSecond) {
          return;
        }
      }

      let parsed: any;
      try {
        const text = rawDataToString(rawData);
        parsed = JSON.parse(text);
      } catch {
        return;
      }

      if (!parsed || typeof parsed !== 'object' || typeof parsed.event !== 'string') {
        return;
      }

      const event: string = parsed.event;
      const data: any = parsed.data;

      if (!isAuthenticated && event !== 'holad_joinRoom') {
        sendFrame('holad_authError', {
          code: 'UNAUTHENTICATED',
          message: 'Must authenticate with holad_joinRoom first'
        });
        return;
      }

      if (event === 'holad_joinRoom') {
        const ok = await handlers.handleJoinRoom(data);
        if (ok) {
          isAuthenticated = true;
          clearTimeout(authTimer);
        }
        return;
      }

      await handlers.handleEvent(event, data);
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      handlers.handleDisconnect();
      connectBroadcaster.unregisterWsClient(wsHandle);
    });

    ws.on('error', () => {
      // Prevent unhandled error crashes (e.g. maxPayload exceeded)
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      const alive = clientAliveMap.get(ws);
      if (alive === false) {
        ws.terminate();
        continue;
      }
      clientAliveMap.set(ws, false);
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }
  }, heartbeatIntervalMs);

  if (heartbeatTimer.unref) {
    heartbeatTimer.unref();
  }

  const close = () => {
    clearInterval(heartbeatTimer);
    httpServer.off('upgrade', onUpgrade);
    wss.close();
  };

  wss.on('close', () => {
    clearInterval(heartbeatTimer);
    httpServer.off('upgrade', onUpgrade);
  });

  return { wss, close };
}
