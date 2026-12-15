import { io, type Socket } from 'socket.io-client';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '../utils/platform';
import { getBasePath } from '../utils/basePath';
import { getHoladServerUrl, getSocketPath, getSocketUrl } from '../utils/serverConfig';
import { usePlayerStore } from '../store/playerStore';
import { useHoladStore } from '../store/holadStore';

export interface ConnectAuthPayload {
  user: string;
  salt: string;
  token: string;
  url: string;
}

export interface ConnectTransportConnectParams {
  roomId: string;
  deviceId: string;
  deviceName: string;
  auth: ConnectAuthPayload;
  demoSessionId?: string;
}

export interface TransportSocketAdapter {
  connected: boolean;
  isNative?: boolean;
  emit: (event: string, data?: any) => void;
  on: (event: string, handler: (...args: any[]) => void) => void;
  off: (event: string, handler?: (...args: any[]) => void) => void;
  disconnect: () => void;
}

export interface ConnectTransport {
  readonly isNative: boolean;
  connect: (params: ConnectTransportConnectParams) => TransportSocketAdapter;
  disconnect: () => void;
}

/**
 * Returns true when running inside Tauri (Desktop or Android),
 * where the native Rust WebSocket client handles Holad Connect.
 */
export function isNativeTransportAvailable(): boolean {
  return isTauri();
}

/**
 * Builds the native WebSocket URL (`ws://` or `wss://`) for `/socket.io/connect-ws`
 * from `getHoladServerUrl()` (or `window.location.origin` + `getBasePath()`).
 */
export function buildNativeWsUrl(): string {
  const holadUrl = (getHoladServerUrl() || '').trim().replace(/\/$/, '');
  const basePath = (getBasePath() || '').trim().replace(/\/$/, '');
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin.replace(/\/$/, '') : '';

  let httpBase = '';
  if (holadUrl && /^https?:\/\//i.test(holadUrl)) {
    httpBase = holadUrl;
  } else if (holadUrl) {
    const socketOrigin = origin || getSocketUrl().replace(/\/$/, '');
    const pathPart = holadUrl.startsWith('/') ? holadUrl : `/${holadUrl}`;
    httpBase = `${socketOrigin}${pathPart}`;
  } else {
    const socketOrigin = origin || getSocketUrl().replace(/\/$/, '');
    httpBase = `${socketOrigin}${basePath}`;
  }

  let wsBase = httpBase
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
    .replace(/\/$/, '');

  if (!wsBase.endsWith('/socket.io/connect-ws')) {
    wsBase = `${wsBase}/socket.io/connect-ws`;
  }

  return wsBase;
}

function resolveHttpServerUrl(): string | undefined {
  const holadUrl = (getHoladServerUrl() || '').trim().replace(/\/$/, '');
  if (holadUrl && /^https?:\/\//i.test(holadUrl)) {
    return holadUrl;
  }
  const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin.replace(/\/$/, '') : '';
  const basePath = (getBasePath() || '').trim().replace(/\/$/, '');
  if (origin && /^https?:\/\//i.test(origin)) {
    return `${origin}${holadUrl || basePath}`;
  }
  return undefined;
}

class NativeTauriConnectTransport implements ConnectTransport {
  public readonly isNative = true;
  private listeners = new Map<string, Set<(...args: any[]) => void>>();
  private unlistenFns: UnlistenFn[] = [];
  private adapter: TransportSocketAdapter | null = null;
  private manualDisconnect = false;
  private activeSessionToken = 0;
  private currentGeneration = 0;

  private dispatch(event: string, ...args: any[]): void {
    const handlers = this.listeners.get(event);
    if (!handlers || handlers.size === 0) return;
    handlers.forEach((fn) => {
      try {
        fn(...args);
      } catch (err) {
        console.error(`[ConnectTransport] Error in handler for ${event}:`, err);
      }
    });
  }

  private cleanupListeners(): void {
    while (this.unlistenFns.length > 0) {
      const unlisten = this.unlistenFns.pop();
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // ignore
        }
      }
    }
  }

  public connect(params: ConnectTransportConnectParams): TransportSocketAdapter {
    this.cleanupListeners();
    this.listeners.clear();
    this.manualDisconnect = false;
    const sessionToken = ++this.activeSessionToken;

    const adapter: TransportSocketAdapter = {
      connected: false,
      isNative: true,
      emit: (event: string, data?: any) => {
        if (!adapter.connected) return;
        invoke('connect_ws_send', {
          event,
          data: data === undefined ? null : data,
        }).catch((err) => {
          console.warn(`[ConnectTransport] connect_ws_send(${event}) failed:`, err);
        });
      },
      on: (event: string, handler: (...args: any[]) => void) => {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(handler);
      },
      off: (event: string, handler?: (...args: any[]) => void) => {
        if (!handler) {
          this.listeners.delete(event);
          return;
        }
        this.listeners.get(event)?.delete(handler);
      },
      disconnect: () => {
        this.disconnect();
      },
    };

    this.adapter = adapter;

    const wsUrl = buildNativeWsUrl();
    const holadServerUrl = resolveHttpServerUrl();

    const setup = async () => {
      try {
        const registrations: Array<[string, (payload: any) => void]> = [
          ['connect-ws:status', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            if (typeof payload?.generation === 'number') {
              if (payload.generation < this.currentGeneration) return;
              this.currentGeneration = payload.generation;
            }
            const status = payload?.status;
            if (status === 'connected') {
              adapter.connected = true;
              this.dispatch('connect');
            } else if (status === 'reconnecting' || status === 'connecting') {
              const wasConnected = adapter.connected;
              adapter.connected = false;
              if (status === 'reconnecting' && wasConnected) {
                const ps = usePlayerStore.getState();
                const hs = useHoladStore.getState();
                if (ps.isPlaying && ps.queue.length > 0 && hs.activeDeviceId === hs.deviceId) {
                  ps.setHasActiveOfflinePlayback(true);
                }
              }
              this.dispatch('connect_ws_status', payload);
            } else if (status === 'fallback') {
              adapter.connected = false;
              this.cleanupListeners();
              this.dispatch('connect_ws_fallback', payload);
            } else if (status === 'disconnected') {
              const wasConnected = adapter.connected;
              adapter.connected = false;
              if (!this.manualDisconnect && wasConnected) {
                this.dispatch('disconnect', 'transport close');
              }
            }
          }],
          ['connect-ws:event', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            const eventName = payload?.event;
            if (typeof eventName === 'string' && eventName.length > 0) {
              this.dispatch(eventName, payload.data);
            }
          }],
          ['connect-ws:devices', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            this.dispatch('holad_devices', payload);
          }],
          ['connect-ws:sync-state', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            this.dispatch('holad_syncState', payload);
          }],
          ['connect-ws:remote-command', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            this.dispatch('holad_remoteCommand', payload);
          }],
          ['connect-ws:auth-error', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            adapter.connected = false;
            this.dispatch('holad_authError', payload);
          }],
          ['connect-ws:pong', (payload: any) => {
            if (this.activeSessionToken !== sessionToken) return;
            this.dispatch('holad_pong', payload);
          }],
        ];

        for (const [eventName, handler] of registrations) {
          const unlisten = await listen(eventName, (ev) => handler(ev.payload));
          if (this.activeSessionToken !== sessionToken) {
            unlisten();
            return;
          }
          this.unlistenFns.push(unlisten);
        }

        await invoke('connect_ws_connect', {
          config: {
            wsUrl,
            roomId: params.roomId,
            deviceId: params.deviceId,
            deviceName: params.deviceName,
            auth: {
              user: params.auth.user,
              salt: params.auth.salt,
              token: params.auth.token,
              url: params.auth.url,
            },
            demoSessionId: params.demoSessionId,
            holadServerUrl,
          },
        });
      } catch (err: any) {
        if (this.activeSessionToken !== sessionToken) return;
        adapter.connected = false;
        this.dispatch('connect_error', err instanceof Error ? err : new Error(String(err)));
      }
    };

    void setup();
    return adapter;
  }

  public disconnect(): void {
    this.manualDisconnect = true;
    this.activeSessionToken++;
    if (this.adapter) {
      this.adapter.connected = false;
      this.adapter = null;
    }
    this.cleanupListeners();
    this.listeners.clear();
    invoke('connect_ws_disconnect').catch(() => {});
  }
}

class SocketIoConnectTransport implements ConnectTransport {
  public readonly isNative = false;
  private socket: Socket | null = null;

  public connect(_params: ConnectTransportConnectParams): TransportSocketAdapter {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }

    const sock = io(getSocketUrl(), {
      path: getSocketPath(),
      transports: ['websocket', 'polling'],
      reconnection: false,
      timeout: 10000,
    });

    this.socket = sock;
    return sock as unknown as TransportSocketAdapter;
  }

  public disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
  }
}

export function createConnectTransport(forceSocketIo = false): ConnectTransport {
  if (!forceSocketIo && isNativeTransportAvailable()) {
    return new NativeTauriConnectTransport();
  }
  return new SocketIoConnectTransport();
}
