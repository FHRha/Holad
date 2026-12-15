import { createServer, type Server as HttpServer } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { io as SocketIoClient, type Socket as ClientSocket } from 'socket.io-client';
import { WebSocket } from 'ws';
import { Server as SocketIoServer } from 'socket.io';
import * as database from '../src/database.js';
import { httpServer, isOriginAllowed, extractHostHeader } from '../index.js';
import { ConnectRoomManager } from '../src/connect/ConnectRoomManager.js';
import { attachConnectWsServer } from '../src/connect/connectWsHandler.js';
import { createConnectHandlers, isTrustedProxyAddress, selectTrustedHostHeader } from '../src/connect/connectCore.js';

interface WsFrame {
  event: string;
  data: any;
}

function connectRawWs(
  url: string,
  headers?: Record<string, string>
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function waitForWsEvent(
  ws: WebSocket,
  targetEvent: string,
  timeoutMs = 3000
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timed out waiting for WS event: ${targetEvent}`));
    }, timeoutMs);

    const onMessage = (raw: Buffer | string) => {
      try {
        const parsed: WsFrame = JSON.parse(raw.toString());
        if (parsed.event === targetEvent) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(parsed.data);
        }
      } catch {
        // ignore non-JSON
      }
    };

    ws.on('message', onMessage);
  });
}

function sendWsEvent(ws: WebSocket, event: string, data: unknown): void {
  ws.send(JSON.stringify({ event, data }));
}

describe('Holad Connect Raw WebSocket (/api/connect-ws) Tests', () => {
  let port: number;
  const user = 'connect_ws_user';
  const auth = {
    user,
    token: 'ws-mock-token',
    salt: 'ws-mock-salt',
    url: 'http://mock-navidrome.local'
  };

  beforeAll(async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/rest/ping.view')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            'subsonic-response': { status: 'ok' }
          })
        } as any;
      }
      return { ok: false, status: 500 } as any;
    });

    database.saveNavidromeAccount({
      url: auth.url,
      user: auth.user,
      token: auth.token,
      salt: auth.salt
    });

    await new Promise<void>((resolve) => {
      if (httpServer.listening) {
        const addr = httpServer.address();
        port = typeof addr === 'object' && addr ? addr.port : 4000;
        resolve();
      } else {
        httpServer.listen(0, () => {
          const addr = httpServer.address();
          port = typeof addr === 'object' && addr ? addr.port : 4000;
          resolve();
        });
      }
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('rejects upgrade with 403 Forbidden for disallowed Origin', async () => {
    const statusCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/connect-ws`, {
        headers: { Origin: 'https://evil.example.com' }
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode || 0);
        ws.terminate();
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 403 rejection, but connection opened'));
      });
      ws.once('error', () => {
        // handled by unexpected-response
      });
    });

    expect(statusCode).toBe(403);
  });

  it('allows upgrade with no Origin, tauri://localhost, and http://tauri.localhost', async () => {
    const wsNoOrigin = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    wsNoOrigin.close();

    const wsTauriScheme = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`, {
      Origin: 'tauri://localhost'
    });
    wsTauriScheme.close();

    const wsTauriHttp = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`, {
      Origin: 'http://tauri.localhost'
    });
    wsTauriHttp.close();
  });

  it('rejects pre-auth messages before holad_joinRoom succeeds', async () => {
    const ws = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    try {
      const authErrorPromise = waitForWsEvent(ws, 'holad_authError');
      sendWsEvent(ws, 'holad_ping', { t0: 12345 });
      const err = await authErrorPromise;
      expect(err.code).toBe('UNAUTHENTICATED');
    } finally {
      ws.close();
    }
  });

  it('closes unauthenticated sockets after authTimeoutMs with code 4001', async () => {
    const isolatedHttp: HttpServer = createServer();
    const isolatedIo = new SocketIoServer(isolatedHttp);
    const isolatedRoomMgr = new ConnectRoomManager(database);
    const { close } = attachConnectWsServer({
      httpServer: isolatedHttp,
      io: isolatedIo,
      database,
      roomManager: isolatedRoomMgr,
      isOriginAllowed,
      extractHostHeader: (h) => (Array.isArray(h.host) ? h.host[0] : h.host),
      authTimeoutMs: 80
    });

    await new Promise<void>((resolve) => isolatedHttp.listen(0, resolve));
    const addr = isolatedHttp.address();
    const isolatedPort = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const closeCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${isolatedPort}/api/connect-ws`);
        ws.once('close', (code) => resolve(code));
        ws.once('error', reject);
      });
      expect(closeCode).toBe(4001);
    } finally {
      close();
      isolatedIo.close();
      isolatedHttp.close();
    }
  });

  it('authenticates holad_joinRoom, emits holad_devices and holad_syncState, and supports holad_ping', async () => {
    const ws = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    try {
      const devicesPromise = waitForWsEvent(ws, 'holad_devices');
      const syncStatePromise = waitForWsEvent(ws, 'holad_syncState');

      sendWsEvent(ws, 'holad_joinRoom', {
        roomId: user,
        deviceId: 'ws-dev-1',
        deviceName: 'WS Desktop',
        auth
      });

      const [devicesPayload, snapshot] = await Promise.all([devicesPromise, syncStatePromise]);
      expect(devicesPayload.activeDeviceId).toBe('ws-dev-1');
      expect(devicesPayload.devices.some((d: any) => d.id === 'ws-dev-1')).toBe(true);
      expect(snapshot.roomId).toBe(user);

      const pongPromise = waitForWsEvent(ws, 'holad_pong');
      sendWsEvent(ws, 'holad_ping', { t0: 987654 });
      const pong = await pongPromise;
      expect(pong.t0).toBe(987654);
      expect(typeof pong.serverTime).toBe('number');
    } finally {
      ws.close();
    }
  });

  it('rejects holad_joinRoom with disallowed IMDS URL and allows matching allowedHost', async () => {
    const wsBlocked = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    const errPromise = waitForWsEvent(wsBlocked, 'holad_authError');
    const closePromise = new Promise<number>((resolve) => {
      wsBlocked.once('close', (code) => resolve(code));
    });

    sendWsEvent(wsBlocked, 'holad_joinRoom', {
      roomId: user,
      deviceId: 'ws-imds',
      deviceName: 'Evil Device',
      auth: { ...auth, url: 'http://169.254.169.254/latest/meta-data' }
    });

    const [err, closeCode] = await Promise.all([errPromise, closePromise]);
    expect(err.code).toBe('AUTH_FAILED');
    expect(closeCode).toBe(4003);

    // Test allowedHost pass-through when Host header matches auth.url hostname
    const wsHostAllowed = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`, {
      Host: 'localhost:4533'
    });
    try {
      const devicesPromise = waitForWsEvent(wsHostAllowed, 'holad_devices');
      sendWsEvent(wsHostAllowed, 'holad_joinRoom', {
        roomId: user,
        deviceId: 'ws-host-pass',
        deviceName: 'Host Pass Device',
        auth: { ...auth, url: 'http://localhost:4533' }
      });
      const devices = await devicesPromise;
      expect(devices.devices.some((d: any) => d.id === 'ws-host-pass')).toBe(true);
    } finally {
      wsHostAllowed.close();
    }
  });

  it('supports cross-transport sync between Socket.IO client and raw ws client in the same room', async () => {
    const crossUser = 'connect_ws_cross_user';
    const crossAuth = { ...auth, user: crossUser };
    database.saveNavidromeAccount({
      url: crossAuth.url,
      user: crossAuth.user,
      token: crossAuth.token,
      salt: crossAuth.salt
    });

    const sioClient: ClientSocket = SocketIoClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket']
    });
    await new Promise<void>((resolve) => sioClient.once('connect', resolve));

    const wsClient = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);

    try {
      // 1. Socket.IO joins first and becomes activeDeviceId
      const sioDevicesPromise = new Promise<any>((resolve) => {
        sioClient.once('holad_devices', resolve);
      });
      sioClient.emit('holad_joinRoom', {
        roomId: crossUser,
        deviceId: 'sio-dev-1',
        deviceName: 'Browser Player',
        auth: crossAuth
      });
      await sioDevicesPromise;

      // 2. Raw WS joins same room -> Socket.IO should receive updated holad_devices
      const sioUpdatedDevicesPromise = new Promise<any>((resolve) => {
        sioClient.on('holad_devices', (payload) => {
          if (payload.devices.some((d: any) => d.id === 'ws-dev-2')) {
            resolve(payload);
          }
        });
      });
      const wsDevicesPromise = waitForWsEvent(wsClient, 'holad_devices');

      sendWsEvent(wsClient, 'holad_joinRoom', {
        roomId: crossUser,
        deviceId: 'ws-dev-2',
        deviceName: 'Tauri Native',
        auth: crossAuth
      });

      const [sioDevices, wsDevices] = await Promise.all([
        sioUpdatedDevicesPromise,
        wsDevicesPromise
      ]);
      expect(sioDevices.devices.some((d: any) => d.id === 'ws-dev-2')).toBe(true);
      expect(wsDevices.devices.some((d: any) => d.id === 'sio-dev-1')).toBe(true);

      // 3. Raw WS transfers playback to itself, then sends holad_updateSnapshot -> Socket.IO receives holad_syncState
      const wsTransferDevicesPromise = waitForWsEvent(wsClient, 'holad_devices');
      sendWsEvent(wsClient, 'holad_transferPlayback', { targetDeviceId: 'ws-dev-2' });
      const transferred = await wsTransferDevicesPromise;
      expect(transferred.activeDeviceId).toBe('ws-dev-2');

      const sioSyncPromise = new Promise<any>((resolve) => {
        sioClient.on('holad_syncState', (snap) => {
          if (snap.trackId === 'cross-transport-track') {
            resolve(snap);
          }
        });
      });
      sendWsEvent(wsClient, 'holad_updateSnapshot', {
        trackId: 'cross-transport-track',
        isPlaying: true,
        positionMs: 4200
      });
      const syncedSnap = await sioSyncPromise;
      expect(syncedSnap.trackId).toBe('cross-transport-track');
      expect(syncedSnap.positionMs).toBe(4200);

      // 4. Socket.IO sends holad_remoteCommand -> Raw WS receives holad_remoteCommand
      const wsCmdPromise = waitForWsEvent(wsClient, 'holad_remoteCommand');
      sioClient.emit('holad_remoteCommand', { type: 'pause' });
      const wsCmd = await wsCmdPromise;
      expect(wsCmd.type).toBe('pause');
      expect(wsCmd.fromDeviceId).toBe('sio-dev-1');

      // 5. Raw WS sends holad_remoteCommand -> Socket.IO receives holad_remoteCommand
      const sioCmdPromise = new Promise<any>((resolve) => {
        sioClient.on('holad_remoteCommand', (cmd) => {
          if (cmd.type === 'volumeChange') {
            resolve(cmd);
          }
        });
      });
      sendWsEvent(wsClient, 'holad_remoteCommand', { type: 'volumeChange', payload: 0.75 });
      const sioCmd = await sioCmdPromise;
      expect(sioCmd.type).toBe('volumeChange');
      expect(sioCmd.payload).toBe(0.75);
      expect(sioCmd.fromDeviceId).toBe('ws-dev-2');
    } finally {
      sioClient.disconnect();
      wsClient.close();
    }
  });

  it('survives malformed JSON and rejects oversized payloads (> 1 MiB)', async () => {
    const ws = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    try {
      const devicesPromise = waitForWsEvent(ws, 'holad_devices');
      sendWsEvent(ws, 'holad_joinRoom', {
        roomId: user,
        deviceId: 'ws-resilience',
        deviceName: 'Resilience Test',
        auth
      });
      await devicesPromise;

      // Send malformed JSON
      ws.send('{not valid json!!!');
      ws.send(JSON.stringify({ noEventField: true }));

      // Connection should still be alive and respond to holad_ping
      const pongPromise = waitForWsEvent(ws, 'holad_pong');
      sendWsEvent(ws, 'holad_ping', { t0: 555 });
      const pong = await pongPromise;
      expect(pong.t0).toBe(555);

      // Send oversized payload (> 1 MiB) -> ws should close with 1009
      const closeCode = await new Promise<number>((resolve) => {
        ws.once('close', (code) => resolve(code));
        const hugeString = 'a'.repeat(1024 * 1024 + 1024);
        ws.send(JSON.stringify({ event: 'holad_ping', data: { hugeString } }));
      });
      expect(closeCode).toBe(1009);
    } finally {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    }
  });

  it('rejects holad_joinRoom with empty, whitespace, or non-string deviceId or invalid deviceName', async () => {
    const invalidPayloads = [
      { roomId: user, deviceId: '', deviceName: 'Valid Name', auth },
      { roomId: user, deviceId: '   ', deviceName: 'Valid Name', auth },
      { roomId: user, deviceId: 12345 as any, deviceName: 'Valid Name', auth },
      { roomId: user, deviceId: 'valid-dev-1', deviceName: undefined as any, auth }
    ];

    for (const payload of invalidPayloads) {
      const ws = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
      try {
        const errPromise = waitForWsEvent(ws, 'holad_authError');
        const closePromise = new Promise<number>((resolve) => {
          ws.once('close', (code) => resolve(code));
        });
        sendWsEvent(ws, 'holad_joinRoom', payload);
        const [err, closeCode] = await Promise.all([errPromise, closePromise]);
        expect(err.code).toBe('AUTH_FAILED');
        expect(closeCode).toBe(4003);
      } finally {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      }
    }
  });

  it('blocks cross-room IDOR on holad_heartbeat, holad_transferPlayback, and holad_leave', async () => {
    const userA = 'idor_user_a';
    const userB = 'idor_user_b';
    const authA = { ...auth, user: userA };
    const authB = { ...auth, user: userB };
    database.saveNavidromeAccount({ url: authA.url, user: authA.user, token: authA.token, salt: authA.salt });
    database.saveNavidromeAccount({ url: authB.url, user: authB.user, token: authB.token, salt: authB.salt });

    const wsA = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    const wsB = await connectRawWs(`ws://127.0.0.1:${port}/api/connect-ws`);
    try {
      const joinA = waitForWsEvent(wsA, 'holad_devices');
      sendWsEvent(wsA, 'holad_joinRoom', {
        roomId: userA,
        deviceId: 'dev-a',
        deviceName: 'Device A',
        auth: authA
      });
      await joinA;

      const joinB = waitForWsEvent(wsB, 'holad_devices');
      sendWsEvent(wsB, 'holad_joinRoom', {
        roomId: userB,
        deviceId: 'dev-b',
        deviceName: 'Device B',
        auth: authB
      });
      const devicesB = await joinB;
      expect(devicesB.activeDeviceId).toBe('dev-b');

      // Listen on wsB for any unexpected state/device changes triggered by wsA
      const unexpectedEvents: string[] = [];
      const onUnexpected = (raw: Buffer | string) => {
        try {
          const parsed: WsFrame = JSON.parse(raw.toString());
          if (parsed.event === 'holad_syncState' || parsed.event === 'holad_devices') {
            unexpectedEvents.push(parsed.event);
          }
        } catch {
          // ignore
        }
      };
      wsB.on('message', onUnexpected);

      // 1. Cross-room holad_heartbeat
      sendWsEvent(wsA, 'holad_heartbeat', {
        roomId: userB,
        deviceId: 'dev-b',
        trackId: 'hijacked-track',
        positionMs: 99999,
        isPlaying: true
      });

      // 2. Cross-room holad_transferPlayback
      sendWsEvent(wsA, 'holad_transferPlayback', {
        roomId: userB,
        targetDeviceId: 'dev-a'
      });

      // 3. Cross-room holad_leave
      sendWsEvent(wsA, 'holad_leave', {
        roomId: userB,
        deviceId: 'dev-b'
      });

      // Give event loop time to process any broadcasts if they had occurred
      await new Promise((r) => setTimeout(r, 150));
      wsB.off('message', onUnexpected);
      expect(unexpectedEvents).toEqual([]);

      // Verify room B still works normally for userB
      const transferB = waitForWsEvent(wsB, 'holad_devices');
      sendWsEvent(wsB, 'holad_transferPlayback', { roomId: userB, targetDeviceId: 'dev-b' });
      const roomBAfter = await transferB;
      expect(roomBAfter.activeDeviceId).toBe('dev-b');
      expect(roomBAfter.devices.some((d: any) => d.id === 'dev-b')).toBe(true);
    } finally {
      wsA.close();
      wsB.close();
    }
  });

  it('ignores X-Forwarded-Host from untrusted public remoteAddress and trusts loopback/private or TRUST_PROXY=true', async () => {
    const prevTrustProxy = process.env.TRUST_PROXY;
    try {
      delete process.env.TRUST_PROXY;
      const headers = {
        'x-forwarded-host': 'evil.attacker.com',
        host: 'holad.internal:3001'
      };

      // Public IP -> ignore X-Forwarded-Host, return Host
      expect(isTrustedProxyAddress('203.0.113.5')).toBe(false);
      expect(extractHostHeader(headers, '203.0.113.5')).toBe('holad.internal:3001');
      expect(selectTrustedHostHeader(headers, undefined)).toBe('holad.internal:3001');

      // Loopback / private IPs -> trust X-Forwarded-Host
      for (const trustedIp of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.0.0.4', '172.16.5.10', '192.168.1.20']) {
        expect(isTrustedProxyAddress(trustedIp)).toBe(true);
        expect(extractHostHeader(headers, trustedIp)).toBe('evil.attacker.com');
      }

      // TRUST_PROXY=true -> trust X-Forwarded-Host even from public IP
      process.env.TRUST_PROXY = 'true';
      expect(extractHostHeader(headers, '203.0.113.5')).toBe('evil.attacker.com');
    } finally {
      if (prevTrustProxy === undefined) {
        delete process.env.TRUST_PROXY;
      } else {
        process.env.TRUST_PROXY = prevTrustProxy;
      }
    }

    // Verify connectWsHandler / createConnectHandlers rejects SSRF when getHandshakeHost uses untrusted remoteAddress
    const isTargetServerAllowed = vi.fn((targetUrl: string, incomingHost?: string) => {
      try {
        return new URL(targetUrl).hostname === incomingHost;
      } catch {
        return false;
      }
    });
    const emitted: Array<{ event: string; data: any }> = [];
    const handlers = createConnectHandlers(
      null,
      {
        id: 'ws_untrusted_proxy_test',
        emit: (event, data) => emitted.push({ event, data }),
        disconnect: vi.fn(),
        joinRoom: vi.fn(),
        getHandshakeHost: () =>
          selectTrustedHostHeader(
            { 'x-forwarded-host': '169.254.169.254', host: 'holad.internal:3001' },
            '198.51.100.42'
          )?.split(':')[0] || '',
        getHoladData: () => undefined,
        setHoladData: vi.fn()
      },
      database,
      new ConnectRoomManager(),
      { isTargetServerAllowed }
    );

    const joined = await handlers.handleJoinRoom({
      roomId: user,
      deviceId: 'ssrf-dev-1',
      deviceName: 'SSRF Test',
      auth: { ...auth, url: 'http://169.254.169.254' }
    });
    expect(joined).toBe(false);
    expect(isTargetServerAllowed).toHaveBeenCalledWith('http://169.254.169.254', 'holad.internal');
    expect(emitted.some((e) => e.event === 'holad_authError' && e.data?.code === 'AUTH_FAILED')).toBe(true);
  });

  it('accepts connections on /socket.io/connect-ws and /my/socket.io/connect-ws without engine.io interference', async () => {
    for (const path of ['/socket.io/connect-ws', '/my/socket.io/connect-ws']) {
      const ws = await connectRawWs(`ws://127.0.0.1:${port}${path}`);
      try {
        const devicesPromise = waitForWsEvent(ws, 'holad_devices');
        sendWsEvent(ws, 'holad_joinRoom', {
          roomId: user,
          deviceId: `ws-sio-path-${path}`,
          deviceName: 'SIO Path Test',
          auth
        });
        const devices = await devicesPromise;
        expect(devices.devices.some((d: any) => d.id === `ws-sio-path-${path}`)).toBe(true);
      } finally {
        ws.close();
      }
    }
  });
});
