import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getSessionLogs,
  getSessionLogLevel,
  setSessionLogLevel,
  getSessionLogFilePath,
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
    await setSessionLogLevel('info');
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

  it('caps the web in-memory ring buffer at 1000 entries and clears cleanly', async () => {
    setTauriMode(false);

    for (let i = 0; i < 1020; i++) {
      appendSessionLog('info', 'test', `msg-${i}`);
    }

    const entries = await getSessionLogs();
    expect(entries).toHaveLength(1000);
    expect(entries[0].message).toBe('msg-20');
    expect(entries[999].message).toBe('msg-1019');
    expect(mockInvoke).not.toHaveBeenCalled();

    await clearSessionLogs();
    expect(await getSessionLogs()).toHaveLength(0);
  });

  it('filters web logs by minLevel and supports verbosity toggle', async () => {
    setTauriMode(false);
    expect(await getSessionLogLevel()).toBe('info');

    // DEBUG entries are ignored while recording level is 'info'
    appendSessionLog('debug', 'ws', 'trace-ignored');
    appendSessionLog('info', 'ws', 'connected');
    appendSessionLog('warn', 'ws', 'slow');
    appendSessionLog('error', 'ws', 'failed');

    expect((await getSessionLogs()).map((e) => e.message)).toEqual([
      'connected',
      'slow',
      'failed',
    ]);

    expect(await setSessionLogLevel('debug')).toBe('debug');
    expect(await getSessionLogLevel()).toBe('debug');

    appendSessionLog('debug', 'ws', 'trace-kept');
    expect((await getSessionLogs('debug')).map((e) => e.message)).toEqual([
      'connected',
      'slow',
      'failed',
      'trace-kept',
    ]);
    expect((await getSessionLogs('info')).map((e) => e.message)).toEqual([
      'connected',
      'slow',
      'failed',
    ]);
    expect((await getSessionLogs('warn')).map((e) => e.message)).toEqual([
      'slow',
      'failed',
    ]);
    expect((await getSessionLogs('error')).map((e) => e.message)).toEqual([
      'failed',
    ]);
  });

  it('returns null for session log file path in web mode', async () => {
    setTauriMode(false);
    expect(await getSessionLogFilePath()).toBeNull();
  });

  it('delegates to Tauri commands when isTauri() is true', async () => {
    setTauriMode(true);
    mockInvoke.mockResolvedValueOnce([
      { tsMs: 1000, level: 'WARN', scope: 'ws', message: 'Reconnecting' },
    ]);

    const entries = await getSessionLogs('warn');
    expect(mockInvoke).toHaveBeenCalledWith('app_get_session_logs', { minLevel: 'warn' });
    expect(entries).toEqual([
      { tsMs: 1000, level: 'WARN', scope: 'ws', message: 'Reconnecting' },
    ]);

    mockInvoke.mockResolvedValueOnce('debug');
    expect(await getSessionLogLevel()).toBe('debug');
    expect(mockInvoke).toHaveBeenCalledWith('app_get_session_log_level');

    mockInvoke.mockResolvedValueOnce('debug');
    expect(await setSessionLogLevel('debug')).toBe('debug');
    expect(mockInvoke).toHaveBeenCalledWith('app_set_session_log_level', { level: 'debug' });

    mockInvoke.mockResolvedValueOnce('/data/user/0/com.holad.app/logs/session.log');
    expect(await getSessionLogFilePath()).toBe('/data/user/0/com.holad.app/logs/session.log');
    expect(mockInvoke).toHaveBeenCalledWith('app_get_session_log_file_path');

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
