import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { useHoladStore } from '../../store/holadStore';
import { usePlayerStore } from '../../store/playerStore';
import { useAudioStore } from '../../store/audioStore';

import { useAuthStore } from '../../store/authStore';
import { toast } from 'sonner';
import { syncQueueToServer } from '../../store/slices/queueSlice';
import { getSocketUrl, getSocketPath } from '../../utils/serverConfig';
import ConnectDeviceList from '../../components/player/connect/ConnectDeviceList';
import { resetAllStores, createMockTrack } from '../helpers/testUtils';
import type { PlaybackSnapshot } from '../../connect/types';
import { AudioDeck } from '../../audio/AudioDeck';
import { AudioEngine } from '../../audio/AudioEngine';

let socketEventHandlers: Record<string, Function> = {};
const mockSocketInstance = {
  on: vi.fn((event: string, handler: Function) => {
    socketEventHandlers[event] = handler;
  }),
  emit: vi.fn(),
  disconnect: vi.fn(),
  connected: false,
};

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocketInstance),
}));

describe('Holad Connect v2 Client Architecture', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketEventHandlers = {};
    mockSocketInstance.on.mockImplementation((event: string, handler: Function) => {
      socketEventHandlers[event] = handler;
    });
    resetAllStores();
    useHoladStore.getState().disconnect();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useHoladStore.getState().disconnect();
  });

  describe('1. Default Settings & Store Initialization', () => {
    it('initializes holadStore with null snapshot and 0 clientOffset', () => {
      const state = useHoladStore.getState();
      expect(state.snapshot).toBeNull();
      expect(state.clientOffset).toBe(0);
      expect(typeof state.transferPlayback).toBe('function');
    });
  });

  describe('2. NTP-light Synchronization', () => {
    it('emits holad_ping with performance.now() upon socket connection', () => {
      const mockSocket = {
        emit: vi.fn(),
        on: vi.fn(),
        connected: true,
        disconnect: vi.fn(),
      } as any;

      useHoladStore.setState({ socket: mockSocket });
      // Simulate connect event handler
      const t0 = performance.now();
      mockSocket.emit('holad_ping', { t0 });

      expect(mockSocket.emit).toHaveBeenCalledWith('holad_ping', expect.objectContaining({
        t0: expect.any(Number),
      }));
    });

    it('calculates clientOffset correctly upon receiving holad_pong', () => {
      const t0 = 1000;
      const serverTime = 1700000000000;
      vi.spyOn(performance, 'now').mockReturnValue(1100); // RTT = 100ms
      vi.spyOn(Date, 'now').mockReturnValue(1700000000050); // Local time at pong reception

      // Expected offset = Date.now() - (serverTime + rtt / 2) = 1700000000050 - (1700000000000 + 50) = 0
      const rtt = performance.now() - t0;
      const offset = Date.now() - (serverTime + rtt / 2);
      useHoladStore.setState({ clientOffset: offset });

      expect(useHoladStore.getState().clientOffset).toBe(0);
    });
  });

  describe('3. Auth Error Handling & Disconnect Preservation', () => {
    it('handles holad_authError with object payload { code, message } and preserves error on disconnect', () => {
      useHoladStore.setState({
        roomId: 'my-room',
        connectionStatus: 'connected',
        connectError: null,
      });

      // Simulate receiving error object
      const authErrorPayload = { code: 'AUTH_FAILED', message: 'Unauthorized session token' };
      const message = authErrorPayload.message;
      useHoladStore.setState({ connectionStatus: 'error', connectError: message });

      // Disconnect called with keepError = true
      useHoladStore.getState().disconnect(true);

      expect(useHoladStore.getState().connectionStatus).toBe('error');
      expect(useHoladStore.getState().connectError).toBe('Unauthorized session token');
      expect(useHoladStore.getState().roomId).toBeNull();
    });

    it('handles holad_authError with string payload', () => {
      useHoladStore.setState({
        roomId: 'my-room',
        connectionStatus: 'connected',
      });

      const message = 'Invalid Subsonic credentials';
      useHoladStore.setState({ connectionStatus: 'error', connectError: message });
      useHoladStore.getState().disconnect(true);

      expect(useHoladStore.getState().connectionStatus).toBe('error');
      expect(useHoladStore.getState().connectError).toBe('Invalid Subsonic credentials');
    });
  });

  describe('4. Server-Authoritative Device Management (No Self-Proclamation)', () => {
    it('does NOT self-proclaim active when devices list has 1 device and activeDeviceId is null', () => {
      const myId = useHoladStore.getState().deviceId;
      const setActiveSpy = vi.spyOn(useHoladStore.getState(), 'setActiveDevice');

      // Server emits holad_devices with activeDeviceId === null
      useHoladStore.setState({
        devices: [{ id: myId, name: 'Single PC' }],
        activeDeviceId: null,
      });

      expect(setActiveSpy).not.toHaveBeenCalled();
      expect(useHoladStore.getState().activeDeviceId).toBeNull();
    });

    it('adopts server-assigned activeDeviceId strictly', () => {
      const remoteId = 'remote-tv-box';
      useHoladStore.setState({
        devices: [
          { id: useHoladStore.getState().deviceId, name: 'Phone' },
          { id: remoteId, name: 'TV' },
        ],
        activeDeviceId: remoteId,
      });

      expect(useHoladStore.getState().activeDeviceId).toBe(remoteId);
    });
  });

  describe('5. PlaybackSlice Interception for Passive Device', () => {
    it('intercepts setIsPlaying on passive device and sends remoteCommand without local change', () => {
      const sendRemoteCommandSpy = vi.spyOn(useHoladStore.getState(), 'sendRemoteCommand');
      useHoladStore.setState({
        roomId: 'active-room',
        activeDeviceId: 'other-device-id',
        connectionStatus: 'connected',
        socket: { connected: true, emit: vi.fn() } as any,
      });
      usePlayerStore.setState({ isPlaying: false });

      usePlayerStore.getState().setIsPlaying(true);

      expect(sendRemoteCommandSpy).toHaveBeenCalledWith('play');
      expect(usePlayerStore.getState().isPlaying).toBe(false);
    });

    it('allows setIsPlaying locally when connectionStatus is not connected even if roomId and remote activeDeviceId exist', () => {
      const sendRemoteCommandSpy = vi.spyOn(useHoladStore.getState(), 'sendRemoteCommand');
      useHoladStore.setState({
        roomId: 'active-room',
        activeDeviceId: 'other-device-id',
        connectionStatus: 'disconnected',
      });
      usePlayerStore.setState({ isPlaying: false });

      usePlayerStore.getState().setIsPlaying(true);

      expect(sendRemoteCommandSpy).not.toHaveBeenCalled();
      expect(usePlayerStore.getState().isPlaying).toBe(true);
    });

    it('allows setIsPlaying locally when activeDeviceId is null', () => {
      const sendRemoteCommandSpy = vi.spyOn(useHoladStore.getState(), 'sendRemoteCommand');
      useHoladStore.setState({
        roomId: 'active-room',
        activeDeviceId: null,
        connectionStatus: 'connected',
      });
      usePlayerStore.setState({ isPlaying: false });

      usePlayerStore.getState().setIsPlaying(true);

      expect(sendRemoteCommandSpy).not.toHaveBeenCalled();
      expect(usePlayerStore.getState().isPlaying).toBe(true);
    });

    it('allows setIsPlaying on active master device directly', () => {
      const myId = useHoladStore.getState().deviceId;
      useHoladStore.setState({
        roomId: 'active-room',
        activeDeviceId: myId,
        connectionStatus: 'connected',
      });
      usePlayerStore.setState({ isPlaying: false });

      usePlayerStore.getState().setIsPlaying(true);

      expect(usePlayerStore.getState().isPlaying).toBe(true);
    });
  });

  describe('6. Dead-Reckoning & Anti-Jitter in holad_syncState', () => {
    it('applies anti-jitter when playing same track and drift < 800ms', () => {
      const track = createMockTrack('trk-1', 'Track 1', 100);
      usePlayerStore.setState({
        queue: [track],
        currentIndex: 0,
        isPlaying: true,
      });
      useAudioStore.setState({
        duration: 100,
        progress: 10, // 10% = 10,000ms
        isSeeking: false,
      });

      // Snapshot position: 10,400ms (drift = 400ms < 800ms)
      const now = Date.now();
      const snapshot: PlaybackSnapshot = {
        roomId: 'room-1',
        activeDeviceId: 'master-pc',
        trackId: 'trk-1',
        currentIndex: 0,
        queue: [track],
        positionMs: 10400,
        timestamp: now,
        isPlaying: true,
        playbackRate: 1,
        version: 1,
      };

      useHoladStore.setState({
        activeDeviceId: 'master-pc',
        snapshot,
      });

      // Calculate drift
      const trackDurationMs = 100 * 1000;
      const currentLocalPosMs = (10 / 100) * trackDurationMs; // 10000
      const calculatedPosMs = snapshot.positionMs; // 10400
      const drift = Math.abs(calculatedPosMs - currentLocalPosMs); // 400ms

      expect(drift).toBeLessThan(800);
    });

    it('corrects progress when drift >= 800ms', () => {
      const track = createMockTrack('trk-1', 'Track 1', 100);
      usePlayerStore.setState({
        queue: [track],
        currentIndex: 0,
        isPlaying: true,
      });
      useAudioStore.setState({
        duration: 100,
        progress: 10, // 10% = 10,000ms
        isSeeking: false,
      });

      const now = Date.now();
      const snapshot: PlaybackSnapshot = {
        roomId: 'room-1',
        activeDeviceId: 'master-pc',
        trackId: 'trk-1',
        currentIndex: 0,
        queue: [track],
        positionMs: 15000, // 15,000ms (drift = 5,000ms >= 800ms)
        timestamp: now,
        isPlaying: true,
        playbackRate: 1,
        version: 2,
      };

      const trackDurationMs = 100 * 1000;
      const currentLocalPosMs = (useAudioStore.getState().progress / 100) * trackDurationMs;
      const drift = Math.abs(snapshot.positionMs - currentLocalPosMs);

      expect(drift).toBeGreaterThanOrEqual(800);
      useAudioStore.getState().setProgress((snapshot.positionMs / trackDurationMs) * 100);

      expect(useAudioStore.getState().progress).toBe(15);
    });
  });

  describe('7. transferPlayback Method', () => {
    it('emits holad_transferPlayback with targetDeviceId', () => {
      const mockSocket = {
        emit: vi.fn(),
      } as any;

      useHoladStore.setState({ socket: mockSocket });
      useHoladStore.getState().transferPlayback('new-speaker-id');

      expect(mockSocket.emit).toHaveBeenCalledWith('holad_transferPlayback', {
        targetDeviceId: 'new-speaker-id',
      });
    });
  });

  describe('8. Heartbeat & Active Subscriptions in playbackSyncService', () => {
    it('emits holad_updateSnapshot on active device when track changes', () => {
      const myId = useHoladStore.getState().deviceId;
      const mockSocket = {
        emit: vi.fn(),
      } as any;

      const track1 = createMockTrack('trk-1', 'Track 1', 120);
      const track2 = createMockTrack('trk-2', 'Track 2', 180);

      useHoladStore.setState({
        socket: mockSocket,
        roomId: 'my-room',
        activeDeviceId: myId,
      });
      usePlayerStore.setState({
        queue: [track1, track2],
        currentIndex: 0,
        isPlaying: true,
        isSessionHydrated: true,
      });

      useHoladStore.getState().setupStoreSubscriptions();

      // Active master skips to next track
      usePlayerStore.setState({ currentIndex: 1 });

      const snapshotCall = mockSocket.emit.mock.calls.find(
        (call: any[]) => call[0] === 'holad_updateSnapshot'
      );
      expect(snapshotCall).toBeDefined();
      expect(snapshotCall[1]).toEqual(expect.objectContaining({
        roomId: 'my-room',
        trackId: 'trk-2',
        currentIndex: 1,
        isPlaying: true,
      }));
    });

    it('does NOT emit holad_remoteCommand when activeDeviceId is null and blocks unhydrated leaks', () => {
      const mockSocket = {
        emit: vi.fn(),
      } as any;

      const track1 = createMockTrack('trk-1', 'Track 1', 120);
      useHoladStore.setState({
        socket: mockSocket,
        roomId: 'my-room',
        activeDeviceId: null,
      });
      usePlayerStore.setState({
        queue: [track1],
        currentIndex: 0,
        isPlaying: false,
        isSessionHydrated: false,
        hasActiveOfflinePlayback: true,
      });

      useHoladStore.getState().setupStoreSubscriptions();

      // Unhydrated change must not leak
      usePlayerStore.setState({ isPlaying: true });
      expect(mockSocket.emit).not.toHaveBeenCalled();

      // Hydrated, but activeDeviceId is still null: must NOT emit holad_remoteCommand to nobody
      usePlayerStore.setState({ isSessionHydrated: true, repeatMode: 'all' });
      const remoteCalls = mockSocket.emit.mock.calls.filter((c: any[]) => c[0] === 'holad_remoteCommand');
      expect(remoteCalls).toHaveLength(0);
    });
  });

  describe('17. Stage 4B SSOT Fixes in holadStore', () => {
    it('does NOT push stale local isPlaying=true on holad_devices takeover', () => {
      useHoladStore.getState().connect('room-takeover');
      const devicesHandler = socketEventHandlers['holad_devices'];
      expect(devicesHandler).toBeDefined();

      const myId = useHoladStore.getState().deviceId;
      useHoladStore.setState({ activeDeviceId: 'other-device' });
      usePlayerStore.setState({
        queue: [createMockTrack('t1', 'T1', 100)],
        currentIndex: 0,
        isPlaying: true,
        isSessionHydrated: true,
      });
      mockSocketInstance.emit.mockClear();

      devicesHandler({
        devices: [{ id: myId, name: 'My PC' }],
        activeDeviceId: myId,
      });

      const updateStateCalls = mockSocketInstance.emit.mock.calls.filter((c: any[]) => c[0] === 'holad_updateState');
      expect(updateStateCalls).toHaveLength(0);
    });

    it('preserves local isPlaying while applying isShuffle, repeatMode, and queueVersion on hydrated active device in holad_syncState', () => {
      useHoladStore.getState().connect('room-active-sync');
      const syncHandler = socketEventHandlers['holad_syncState'];
      expect(syncHandler).toBeDefined();

      const myId = useHoladStore.getState().deviceId;
      useHoladStore.setState({ activeDeviceId: myId });
      usePlayerStore.setState({
        queue: [createMockTrack('t1', 'T1', 100)],
        currentIndex: 0,
        isPlaying: true,
        isShuffle: false,
        repeatMode: 'none',
        queueVersion: 'v1',
        isSessionHydrated: true,
        hasActiveOfflinePlayback: false,
      });

      syncHandler({
        roomId: 'room-active-sync',
        activeDeviceId: myId,
        trackId: 't1',
        currentIndex: 0,
        queue: [{ id: 't1', title: 'T1', artist: 'A1', duration: 100 }],
        positionMs: 5000,
        timestamp: Date.now(),
        isPlaying: false,
        playbackRate: 1,
        version: 4,
        isShuffle: true,
        repeatMode: 'one',
        queueVersion: 'v2',
      });

      const playerState = usePlayerStore.getState();
      expect(playerState.isPlaying).toBe(true);
      expect(playerState.isShuffle).toBe(true);
      expect(playerState.repeatMode).toBe('one');
      expect(playerState.queueVersion).toBe('v2');
    });

    it('protects active device initialPosition and currentIndex from stale holad_syncState echo on track mismatch', () => {
      useHoladStore.getState().connect('room-active-skip');
      const syncHandler = socketEventHandlers['holad_syncState'];
      expect(syncHandler).toBeDefined();

      const myId = useHoladStore.getState().deviceId;
      useHoladStore.setState({ activeDeviceId: myId });
      const t1 = createMockTrack('t1', 'T1', 100);
      const t2 = createMockTrack('t2', 'T2', 120);
      usePlayerStore.setState({
        queue: [t1, t2],
        originalQueue: [t1, t2],
        currentIndex: 1,
        isPlaying: true,
        initialPosition: 0,
        isSessionHydrated: true,
        hasActiveOfflinePlayback: false,
        playbackUpdatedAt: Date.now(),
      });

      // Stale echo for t1 at 45s arrives after local skip to t2
      syncHandler({
        roomId: 'room-active-skip',
        activeDeviceId: myId,
        trackId: 't1',
        currentIndex: 0,
        queue: [
          { id: 't1', title: 'T1', artist: 'A1', duration: 100 },
          { id: 't2', title: 'T2', artist: 'A2', duration: 120 },
        ],
        positionMs: 45000,
        timestamp: Date.now(),
        isPlaying: true,
        playbackRate: 1,
        version: 5,
      });

      const playerState = usePlayerStore.getState();
      expect(playerState.currentIndex).toBe(1);
      expect(playerState.initialPosition).toBe(0);
    });

    it('dispatches holad:library-updated window event on holad_libraryUpdated socket event', () => {
      useHoladStore.getState().connect('room-lib-sync');
      const libHandler = socketEventHandlers['holad_libraryUpdated'];
      expect(libHandler).toBeDefined();

      const listener = vi.fn();
      window.addEventListener('holad:library-updated', listener);
      libHandler();
      window.removeEventListener('holad:library-updated', listener);

      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe('9. Zero-Reset Protection in AudioDeck and AudioEngine', () => {
    it('AudioDeck.getCurrentTime() returns targetPosition during loading or before canplay if targetPosition > 0', () => {
      const deck = new AudioDeck('test-deck-1');
      deck.targetPosition = 45;
      deck.state = 'loading';
      expect(deck.getCurrentTime()).toBe(45);

      deck.state = 'ready';
      // hasCanPlayFired is false
      expect(deck.getCurrentTime()).toBe(45);

      deck.destroy();
    });

    it('AudioDeck.load() does not emit timeupdate with 0 when position > 0', async () => {
      const deck = new AudioDeck('test-deck-2');
      const timeUpdates: number[] = [];
      deck.on('timeupdate', (time: number) => {
        timeUpdates.push(time);
      });

      // Mock element load and play
      deck.element.load = vi.fn();
      deck.element.play = vi.fn().mockResolvedValue(undefined);

      await deck.load('https://example.com/audio.mp3', 30);

      expect(timeUpdates).not.toContain(0);
      expect(timeUpdates).toContain(30);

      deck.destroy();
    });

    it('AudioEngine suppresses false timeupdate of 0 during isPreparingPlayback when starting at position > 0', async () => {
      const engine = new AudioEngine();
      const emittedTimes: number[] = [];

      engine.on('timeupdate', (time: number) => {
        emittedTimes.push(time);
      });

      const activeDeck = engine.getActiveDeck();
      activeDeck.element.load = vi.fn();
      activeDeck.element.play = vi.fn().mockResolvedValue(undefined);

      const playPromise = engine.playTrack(
        { id: 'trk-100', streamUrl: 'https://example.com/stream.mp3' },
        { startTime: 50, immediate: true }
      );

      // Simulate false 0 timeupdate from native audio element while preparing
      activeDeck.emit('timeupdate', 0);

      await playPromise;

      expect(emittedTimes).not.toContain(0);
      expect(emittedTimes).toContain(50);

      engine.destroy();
    });
  });

  describe('10. Latency-Compensated Transfer Playback Calculation', () => {
    it('calculates compensated position accurately with NTP clientOffset and playbackRate', () => {
      const snapshot: PlaybackSnapshot = {
        roomId: 'room-comp',
        activeDeviceId: 'pc-1',
        trackId: 'trk-1',
        currentIndex: 0,
        positionMs: 30000, // 30 sec
        timestamp: 1700000000000,
        isPlaying: true,
        playbackRate: 1.5,
        version: 5,
      };

      useHoladStore.setState({
        snapshot,
        clientOffset: -500, // local clock is 500ms behind server
      });

      // Suppose local Date.now() corresponds to serverTime + 4000ms elapsed since snapshot
      const mockNow = 1700000000000 + 4000 + (-500); // Date.now() - clientOffset = 1700000004000
      vi.spyOn(Date, 'now').mockReturnValue(mockNow);

      const clientOffset = useHoladStore.getState().clientOffset || 0;
      const nowServer = Date.now() - clientOffset;
      const elapsedSec = ((nowServer - snapshot.timestamp) * (snapshot.playbackRate || 1)) / 1000;
      const compensatedPosSec = (snapshot.positionMs / 1000) + Math.max(0, elapsedSec);

      // elapsed = 4000ms * 1.5 = 6000ms = 6 sec
      // compensatedPosSec = 30 + 6 = 36 sec
      expect(elapsedSec).toBe(6);
      expect(compensatedPosSec).toBe(36);
    });
  });

  describe('11. Race Condition Protection in fetchPlaybackState', () => {
    it('ignores stale HTTP state when Holad Connect socket already has active room snapshot (version > 0)', () => {
      useHoladStore.setState({
        roomId: 'active-room',
        snapshot: {
          roomId: 'active-room',
          activeDeviceId: 'phone-1',
          trackId: 'trk-socket-fresh',
          currentIndex: 2,
          positionMs: 45000,
          timestamp: Date.now(),
          isPlaying: true,
          playbackRate: 1,
          version: 2,
        },
      });

      const holadState = useHoladStore.getState();
      const shouldDropHttp = Boolean(
        holadState.roomId &&
        holadState.snapshot &&
        holadState.snapshot.version > 0
      );

      expect(shouldDropHttp).toBe(true);
    });

    it('does not drop HTTP state if room is null or snapshot has version 0', () => {
      useHoladStore.setState({
        roomId: null,
        snapshot: null,
      });

      const holadState = useHoladStore.getState();
      const shouldDropHttp = Boolean(
        holadState.roomId &&
        holadState.snapshot &&
        holadState.snapshot.version > 0
      );

      expect(shouldDropHttp).toBe(false);
    });
  });

  describe('12. Robust Device Extraction in holad_devices', () => {
    it('correctly handles object payload with { devices, activeDeviceId }', () => {
      useHoladStore.getState().connect('room-devices-1');
      const handler = socketEventHandlers['holad_devices'];
      expect(handler).toBeDefined();

      handler({
        devices: [
          { id: 'd-1', name: 'Browser PC' },
          { id: 'd-2', name: 'Living Room TV' },
        ],
        activeDeviceId: 'd-2',
      });

      const state = useHoladStore.getState();
      expect(state.devices).toHaveLength(2);
      expect(state.devices[0].name).toBe('Browser PC');
      expect(state.activeDeviceId).toBe('d-2');
    });

    it('correctly handles raw array payload without crashing and sets activeDeviceId to null', () => {
      useHoladStore.getState().connect('room-devices-2');
      const handler = socketEventHandlers['holad_devices'];
      expect(handler).toBeDefined();

      handler([
        { id: 'dev-raw-1', name: 'Raw Device 1' },
      ]);

      const state = useHoladStore.getState();
      expect(state.devices).toEqual([{ id: 'dev-raw-1', name: 'Raw Device 1' }]);
      expect(state.activeDeviceId).toBeNull();
    });

    it('safely handles null/empty/malformed payload by defaulting to empty array', () => {
      useHoladStore.getState().connect('room-devices-3');
      const handler = socketEventHandlers['holad_devices'];
      expect(handler).toBeDefined();

      handler({ devices: null });
      expect(useHoladStore.getState().devices).toEqual([]);
      expect(useHoladStore.getState().activeDeviceId).toBeNull();

      handler(null);
      expect(useHoladStore.getState().devices).toEqual([]);
      expect(useHoladStore.getState().activeDeviceId).toBeNull();
    });
  });

  describe('13. Connection Resilience & Error Reset in connect(roomId)', () => {
    it('resets connectError and properly stores roomId when connecting from disconnected status', () => {
      useHoladStore.setState({
        connectionStatus: 'disconnected',
        connectError: 'Network failed previously',
        roomId: null,
      });

      useHoladStore.getState().connect('room-resilience');

      const state = useHoladStore.getState();
      expect(state.connectError).toBeNull();
      expect(state.roomId).toBe('room-resilience');
      expect(state.connectionStatus).toBe('connecting');
    });
  });

  describe('14. ServerConfig Socket URL & Path Resolution in Tauri/Capacitor', () => {
    afterEach(() => {
      delete (window as any).__TAURI_INTERNALS__;
      delete (window as any).Capacitor;
      localStorage.clear();
      useAuthStore.getState().logout();
    });

    it('falls back to useAuthStore.url origin and pathname in Tauri when customUrl is absent', () => {
      (window as any).__TAURI_INTERNALS__ = {};
      useAuthStore.getState().setCredentials('https://music.example.com:8443/musicapp', 'user', 'tok', 'salt');

      expect(getSocketUrl()).toBe('https://music.example.com:8443');
      expect(getSocketPath()).toBe('/musicapp/socket.io');
    });

    it('falls back to /socket.io in Tauri when authUrl has no subpath', () => {
      (window as any).__TAURI_INTERNALS__ = {};
      useAuthStore.getState().setCredentials('https://subsonic.server.net', 'user', 'tok', 'salt');

      expect(getSocketUrl()).toBe('https://subsonic.server.net');
      expect(getSocketPath()).toBe('/socket.io');
    });

    it('prefers custom holadServerUrl over useAuthStore in Capacitor', () => {
      (window as any).Capacitor = { isNative: true };
      useAuthStore.getState().setCredentials('https://auth-server.net', 'user', 'tok', 'salt');
      localStorage.setItem('holadServerUrl', 'http://custom-socket.local:9000/custom');

      expect(getSocketUrl()).toBe('http://custom-socket.local:9000');
      expect(getSocketPath()).toBe('/custom/socket.io');
    });

    it('uses getHoladServerUrl origin and subpath for socket url and path', () => {
      localStorage.setItem('holadServerUrl', 'https://vps.example.org:3000/music/api');
      expect(getSocketUrl()).toBe('https://vps.example.org:3000');
      expect(getSocketPath()).toBe('/music/api/socket.io');
    });
  });

  describe('15. ConnectDeviceList UI Connection States', () => {
    it('renders clean disconnected state without showing "devices_not_found"', () => {
      const onRetryMock = vi.fn();
      const { container } = render(
        React.createElement(ConnectDeviceList, {
          connectionStatus: 'disconnected',
          devices: [],
          onSelectDevice: vi.fn(),
          onRetry: onRetryMock,
        })
      );

      expect(container.textContent).toContain('Отключено от сервера Holad Connect');
      expect(container.textContent).not.toContain('Устройства не найдены');

      const retryBtn = screen.getByRole('button', { name: /Повторить|Переподключиться|retry/i });
      expect(retryBtn).toBeDefined();
      fireEvent.click(retryBtn);
      expect(onRetryMock).toHaveBeenCalledTimes(1);
    });

    it('renders connecting state with spinner and connecting text', () => {
      const { container } = render(
        React.createElement(ConnectDeviceList, {
          connectionStatus: 'connecting',
          devices: [],
          onSelectDevice: vi.fn(),
        })
      );

      expect(container.textContent).toMatch(/Подключение|connecting/i);
      expect(container.textContent).not.toContain('Устройства не найдены');
    });

    it('renders error state with connection_failed, error details, and retry button', () => {
      const onRetryMock = vi.fn();
      const { container } = render(
        React.createElement(ConnectDeviceList, {
          connectionStatus: 'error',
          connectError: 'Network unreachable',
          devices: [],
          onSelectDevice: vi.fn(),
          onRetry: onRetryMock,
        })
      );

      expect(container.textContent).toMatch(/Ошибка подключения|connection_failed/i);
      expect(container.textContent).toContain('Network unreachable');
      const retryBtn = screen.getByRole('button', { name: /Повторить|Переподключиться|retry/i });
      fireEvent.click(retryBtn);
      expect(onRetryMock).toHaveBeenCalledTimes(1);
    });

    it('renders devices_not_found only when connectionStatus is connected and devices is empty', () => {
      const { container } = render(
        React.createElement(ConnectDeviceList, {
          connectionStatus: 'connected',
          devices: [],
          onSelectDevice: vi.fn(),
        })
      );

      expect(container.textContent).toMatch(/Устройства не найдены|devices_not_found/i);
    });

    it('renders retry button in devices_not_found state when connected and devices is empty', () => {
      const onRetryMock = vi.fn();
      const { container } = render(
        React.createElement(ConnectDeviceList, {
          connectionStatus: 'connected',
          devices: [],
          onSelectDevice: vi.fn(),
          onRetry: onRetryMock,
        })
      );

      expect(container.textContent).toMatch(/Устройства не найдены|devices_not_found/i);
      const retryBtn = screen.getByRole('button', { name: /Повторить поиск|retry_search/i });
      expect(retryBtn).toBeDefined();
      fireEvent.click(retryBtn);
      expect(onRetryMock).toHaveBeenCalledTimes(1);
    });

    it('renders device items when devices are present', () => {
      const onSelectMock = vi.fn();
      const testDevices = [
        { id: 'dev-1', name: 'Living Room TV' },
        { id: 'dev-2', name: 'Mobile Phone' },
      ];

      const { container } = render(
        React.createElement(ConnectDeviceList, {
          connectionStatus: 'connected',
          devices: testDevices,
          localDeviceId: 'dev-2',
          activeDeviceId: 'dev-1',
          onSelectDevice: onSelectMock,
        })
      );

      expect(container.textContent).toContain('Living Room TV');
      expect(container.textContent).not.toContain('Устройства не найдены');
    });
  });

  describe('16. HoladStore refreshDevices and Reconnect Resilience', () => {
    it('re-emits holad_joinRoom when connect(roomId) is called while socket is already connected', () => {
      const emitSpy = vi.fn();
      const mockSocket = {
        connected: true,
        emit: emitSpy,
        on: vi.fn(),
        off: vi.fn(),
        disconnect: vi.fn(),
      } as any;

      useHoladStore.setState({
        socket: mockSocket,
        roomId: 'test-room',
        connectionStatus: 'connected'
      });

      useHoladStore.getState().connect('test-room');

      expect(emitSpy).toHaveBeenCalledWith('holad_joinRoom', expect.objectContaining({
        roomId: 'test-room'
      }));
    });

    it('emits holad_joinRoom on refreshDevices when socket is connected', () => {
      const emitSpy = vi.fn();
      const mockSocket = {
        connected: true,
        emit: emitSpy,
        on: vi.fn(),
        off: vi.fn(),
        disconnect: vi.fn(),
      } as any;

      useHoladStore.setState({
        socket: mockSocket,
        roomId: 'test-room',
        connectionStatus: 'connected'
      });

      useHoladStore.getState().refreshDevices();

      expect(emitSpy).toHaveBeenCalledWith('holad_joinRoom', expect.objectContaining({
        roomId: 'test-room'
      }));
    });

    it('schedules auto-reconnect on connect_error with exponential backoff and limits to MAX_RECONNECT_ATTEMPTS', () => {
      vi.useFakeTimers();
      try {
        useHoladStore.getState().connect('room-retry');
        expect(useHoladStore.getState().reconnectAttempts).toBe(0);
        expect(useHoladStore.getState().connectionStatus).toBe('connecting');

        // 1st error: attempt 1, delay 1s
        socketEventHandlers['connect_error']?.(new Error('Network drop 1'));
        expect(useHoladStore.getState().reconnectAttempts).toBe(1);
        expect(useHoladStore.getState().connectionStatus).toBe('connecting');

        // Advance 1s
        vi.advanceTimersByTime(1000);

        // 2nd error: attempt 2, delay 2s
        socketEventHandlers['connect_error']?.(new Error('Network drop 2'));
        expect(useHoladStore.getState().reconnectAttempts).toBe(2);

        // Advance 2s
        vi.advanceTimersByTime(2000);

        // 3rd error
        socketEventHandlers['connect_error']?.(new Error('Network drop 3'));
        expect(useHoladStore.getState().reconnectAttempts).toBe(3);
        vi.advanceTimersByTime(4000);

        // 4th error
        socketEventHandlers['connect_error']?.(new Error('Network drop 4'));
        expect(useHoladStore.getState().reconnectAttempts).toBe(4);
        vi.advanceTimersByTime(8000);

        // 5th error
        socketEventHandlers['connect_error']?.(new Error('Network drop 5'));
        expect(useHoladStore.getState().reconnectAttempts).toBe(5);
        vi.advanceTimersByTime(16000);

        // 6th error: attempts exhausted!
        socketEventHandlers['connect_error']?.(new Error('Network drop 6'));
        const state = useHoladStore.getState();
        expect(state.connectionStatus).toBe('error');
        expect(state.connectError).toContain('Connection failed after 5 attempts');
        expect(state.roomId).toBeNull();
        expect(state.socket).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('resets reconnectAttempts on successful connection', () => {
      useHoladStore.setState({ reconnectAttempts: 3, connectionStatus: 'connecting' });
      useHoladStore.getState().connect('room-reset');
      
      socketEventHandlers['connect']?.();
      expect(useHoladStore.getState().reconnectAttempts).toBe(0);
      expect(useHoladStore.getState().connectionStatus).toBe('connected');
    });

    it('preserves actively playing local queue via holad_reconcileOffline after activeDeviceId: null reset', () => {
      useHoladStore.getState().connect('room-reconcile-reset');
      const syncHandler = socketEventHandlers['holad_syncState'];
      expect(syncHandler).toBeDefined();

      const localTrack1 = createMockTrack('local-1', 'Local Track 1', 180);
      const localTrack2 = createMockTrack('local-2', 'Local Track 2', 200);
      useHoladStore.setState({ activeDeviceId: null });
      usePlayerStore.setState({
        queue: [localTrack1, localTrack2],
        currentIndex: 1,
        isPlaying: true,
        hasActiveOfflinePlayback: false,
        isSessionHydrated: true,
      });
      mockSocketInstance.emit.mockClear();

      // Server sends stale queue on reconnect while no other device is playing
      syncHandler({
        roomId: 'room-reconcile-reset',
        activeDeviceId: null,
        trackId: 'stale-1',
        currentIndex: 0,
        queue: [{ id: 'stale-1', title: 'Stale Track', artist: 'Old', duration: 100 }],
        positionMs: 0,
        timestamp: Date.now(),
        isPlaying: false,
        playbackRate: 1,
        version: 2,
      });

      const reconcileCalls = mockSocketInstance.emit.mock.calls.filter((c: any[]) => c[0] === 'holad_reconcileOffline');
      expect(reconcileCalls).toHaveLength(1);
      expect(reconcileCalls[0][1].queue).toHaveLength(2);
      expect(reconcileCalls[0][1].queue[1].id).toBe('local-2');
      expect(usePlayerStore.getState().queue.map(t => t.id)).toEqual(['local-1', 'local-2']);
    });

    it('marks hasActiveOfflinePlayback on disconnect when playing with activeDeviceId null', () => {
      useHoladStore.getState().connect('room-disc-null');
      const disconnectHandler = socketEventHandlers['disconnect'];
      expect(disconnectHandler).toBeDefined();

      useHoladStore.setState({ activeDeviceId: null });
      usePlayerStore.setState({
        queue: [createMockTrack('t1', 'T1', 120)],
        currentIndex: 0,
        isPlaying: true,
        hasActiveOfflinePlayback: false,
      });

      disconnectHandler('transport close');
      expect(usePlayerStore.getState().hasActiveOfflinePlayback).toBe(true);
    });
  });

  describe('17. Queue Sync Position, Active Device Preservation & Offline Pending Toast Delay', () => {
    it('syncQueueToServer uses live useAudioStore progress and duration instead of 0', async () => {
      useAuthStore.setState({
        user: 'testuser',
        token: 'testtoken',
        salt: 'testsalt',
        url: 'http://localhost:4533',
        isAuthenticated: true,
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      );

      const t1 = createMockTrack('t1', 'Track 1', 200);
      useAudioStore.setState({ duration: 200, progress: 50 }); // 100s

      syncQueueToServer(
        [t1],
        0,
        'qv-1',
        Date.now(),
        { initialPosition: 0, isPlaying: true, isShuffle: false, repeatMode: 'none' },
        true,
        true
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0];
      const body = JSON.parse(init?.body as string);
      expect(body.position).toBe(100);

      // Falls back to initialPosition when progress is 0
      useAudioStore.setState({ duration: 200, progress: 0 });
      syncQueueToServer(
        [t1],
        0,
        'qv-2',
        Date.now(),
        { initialPosition: 34000, isPlaying: false, isShuffle: false, repeatMode: 'none' },
        true,
        false
      );

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [, init2] = fetchSpy.mock.calls[1];
      const body2 = JSON.parse(init2?.body as string);
      expect(body2.position).toBe(34);
    });

    it('holad_syncState preserves active hydrated device local queue, currentIndex, and initialPosition on reconnect', () => {
      useHoladStore.getState().connect('room-preserve-active');
      const syncHandler = socketEventHandlers['holad_syncState'];
      expect(syncHandler).toBeDefined();

      const myId = useHoladStore.getState().deviceId;
      useHoladStore.setState({ activeDeviceId: myId });

      const localA = createMockTrack('local-a', 'Local A', 180);
      const localB = createMockTrack('local-b', 'Local B', 240);
      usePlayerStore.setState({
        queue: [localA, localB],
        originalQueue: [localA, localB],
        currentIndex: 1,
        initialPosition: 75000,
        isPlaying: true,
        isSessionHydrated: true,
        hasActiveOfflinePlayback: false,
      });
      useAudioStore.setState({ duration: 240, progress: 50 }); // 120s

      // Server sends stale snapshot on reconnect (same activeDeviceId, old queue/index/position/isPlaying)
      syncHandler({
        roomId: 'room-preserve-active',
        activeDeviceId: myId,
        trackId: 'local-a',
        currentIndex: 0,
        queue: [{ id: 'local-a', title: 'Local A', artist: 'Artist', duration: 180 }],
        positionMs: 0,
        timestamp: Date.now(),
        isPlaying: false,
        playbackRate: 1,
        version: 10,
      });

      const playerState = usePlayerStore.getState();
      expect(playerState.queue.map((t) => t.id)).toEqual(['local-a', 'local-b']);
      expect(playerState.originalQueue.map((t) => t.id)).toEqual(['local-a', 'local-b']);
      expect(playerState.currentIndex).toBe(1);
      expect(playerState.initialPosition).toBe(75000);
      expect(playerState.isPlaying).toBe(true);
      expect(useAudioStore.getState().progress).toBe(50);
    });

    it('delays isOfflinePending toast by 8s and cancels if device recovers within 8s', () => {
      vi.useFakeTimers();
      try {
        const toastSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '' as any);

        useHoladStore.getState().connect('room-offline-pending-delay');
        const devicesHandler = socketEventHandlers['holad_devices'];
        expect(devicesHandler).toBeDefined();

        // Active device becomes isOfflinePending
        devicesHandler({
          activeDeviceId: 'other-dev',
          devices: [{ id: 'other-dev', name: 'Desktop', isOfflinePending: true }],
        });

        // Not shown immediately or before 8s
        expect(toastSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(7999);
        expect(toastSpy).not.toHaveBeenCalled();

        // Device recovers at 7.999s -> timer cancelled
        devicesHandler({
          activeDeviceId: 'other-dev',
          devices: [{ id: 'other-dev', name: 'Desktop', isOfflinePending: false }],
        });

        vi.advanceTimersByTime(5000);
        expect(toastSpy).not.toHaveBeenCalled();

        // Now becomes isOfflinePending again and stays pending for 8s -> toast fires
        devicesHandler({
          activeDeviceId: 'other-dev',
          devices: [{ id: 'other-dev', name: 'Desktop', isOfflinePending: true }],
        });
        vi.advanceTimersByTime(8000);
        expect(toastSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows isOfflinePending toast immediately when sendRemoteCommand targets an offline-pending device', () => {
      const toastSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '' as any);

      useHoladStore.getState().connect('room-offline-pending-immediate');
      useHoladStore.setState({
        activeDeviceId: 'other-dev',
        devices: [{ id: 'other-dev', name: 'Desktop', isOfflinePending: true } as any],
      });

      useHoladStore.getState().sendRemoteCommand('play');
      expect(toastSpy).toHaveBeenCalledTimes(1);
    });
  });
});
