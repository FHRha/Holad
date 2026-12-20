import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getSessionLogs,
  clearSessionLogs,
  appendSessionLog,
  formatSessionLogsText,
} from '../../services/sessionLogService';
import {
  isNativeTransportAvailable,
  createConnectTransport,
} from '../../services/connectTransport';

const mockInvoke = vi.fn().mockResolvedValue(undefined);

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: any[]) => mockInvoke(...args),
  Channel: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
    disconnect: vi.fn(),
    connected: false,
  })),
}));

function setTauriMode(enabled: boolean) {
  if (enabled) {
    (window as any).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as any).__TAURI_INTERNALS__;
  }
}

describe('sessionLogService & hard transport split', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setTauriMode(false);
    await clearSessionLogs();
  });

  afterEach(() => {
    setTauriMode(false);
  });

  it('formats log entries as [HH:MM:SS.mmm] [LEVEL] [scope] message', () => {
    const d = new Date(2026, 0, 1, 9, 5, 7, 42);
    const text = formatSessionLogsText([
      { tsMs: d.getTime(), level: 'info', scope: 'connect', message: 'Connected' },
      { tsMs: d.getTime() + 1000, level: 'ERROR', scope: 'audio', message: 'Decode failed' },
    ]);

    expect(text).toBe(
      '[09:05:07.042] [INFO] [connect] Connected\n[09:05:08.042] [ERROR] [audio] Decode failed'
    );
  });

  it('caps the web in-memory ring buffer at 500 entries and clears cleanly', async () => {
    setTauriMode(false);

    for (let i = 0; i < 520; i++) {
      appendSessionLog('info', 'test', `msg-${i}`);
    }

    const entries = await getSessionLogs();
    expect(entries).toHaveLength(500);
    expect(entries[0].message).toBe('msg-20');
    expect(entries[499].message).toBe('msg-519');
    expect(mockInvoke).not.toHaveBeenCalled();

    await clearSessionLogs();
    expect(await getSessionLogs()).toHaveLength(0);
  });

  it('delegates to Tauri commands when isTauri() is true', async () => {
    setTauriMode(true);
    mockInvoke.mockResolvedValueOnce([
      { tsMs: 1000, level: 'WARN', scope: 'ws', message: 'Reconnecting' },
    ]);

    const entries = await getSessionLogs();
    expect(mockInvoke).toHaveBeenCalledWith('app_get_session_logs');
    expect(entries).toEqual([
      { tsMs: 1000, level: 'WARN', scope: 'ws', message: 'Reconnecting' },
    ]);

    appendSessionLog('warn', 'ui', 'Slow frame');
    expect(mockInvoke).toHaveBeenCalledWith('app_append_session_log', {
      level: 'WARN',
      scope: 'ui',
      message: 'Slow frame',
    });

    await clearSessionLogs();
    expect(mockInvoke).toHaveBeenCalledWith('app_clear_session_logs');
  });

  it('enforces hard transport split: Tauri always native, Web always Socket.IO', () => {
    setTauriMode(true);
    expect(isNativeTransportAvailable()).toBe(true);
    expect(createConnectTransport().isNative).toBe(true);

    setTauriMode(false);
    expect(isNativeTransportAvailable()).toBe(false);
    expect(createConnectTransport().isNative).toBe(false);
  });
});
