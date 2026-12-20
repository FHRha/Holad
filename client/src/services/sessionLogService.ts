import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '../utils/platform';

export type SessionLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface SessionLogEntry {
  tsMs: number;
  level: string;
  scope: string;
  message: string;
}

const MAX_WEB_SESSION_LOGS = 1000;
const webSessionLogs: SessionLogEntry[] = [];
let webMinLogLevel: SessionLogLevel = 'info';

const LEVEL_RANK: Record<SessionLogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function normalizeLogLevel(level?: string): SessionLogLevel {
  const lower = (level || 'info').toLowerCase();
  if (lower === 'debug') return 'debug';
  if (lower === 'warn' || lower === 'warning') return 'warn';
  if (lower === 'error') return 'error';
  return 'info';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export async function getSessionLogs(minLevel?: SessionLogLevel): Promise<SessionLogEntry[]> {
  if (isTauri()) {
    try {
      const entries = await invoke<SessionLogEntry[]>('app_get_session_logs', {
        minLevel,
      });
      return Array.isArray(entries) ? entries : [];
    } catch {
      return [];
    }
  }
  if (!minLevel) {
    return [...webSessionLogs];
  }
  const minRank = LEVEL_RANK[normalizeLogLevel(minLevel)];
  return webSessionLogs.filter(
    (entry) => LEVEL_RANK[normalizeLogLevel(entry.level)] >= minRank
  );
}

export async function getSessionLogLevel(): Promise<SessionLogLevel> {
  if (isTauri()) {
    try {
      const level = await invoke<string>('app_get_session_log_level');
      return normalizeLogLevel(level);
    } catch {
      return 'info';
    }
  }
  return webMinLogLevel;
}

export async function setSessionLogLevel(level: SessionLogLevel): Promise<SessionLogLevel> {
  const normalized = normalizeLogLevel(level);
  if (isTauri()) {
    try {
      const updated = await invoke<string>('app_set_session_log_level', {
        level: normalized,
      });
      return normalizeLogLevel(updated);
    } catch {
      return normalized;
    }
  }
  webMinLogLevel = normalized;
  return webMinLogLevel;
}

export async function getSessionLogFilePath(): Promise<string | null> {
  if (isTauri()) {
    try {
      const path = await invoke<string | null>('app_get_session_log_file_path');
      return typeof path === 'string' && path.length > 0 ? path : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function clearSessionLogs(): Promise<void> {
  if (isTauri()) {
    await invoke('app_clear_session_logs').catch(() => {});
    return;
  }
  webSessionLogs.length = 0;
}

export function appendSessionLog(level: string, scope: string, message: string): void {
  const normalized = normalizeLogLevel(level);
  const upperLevel = normalized.toUpperCase();
  if (isTauri()) {
    invoke('app_append_session_log', {
      level: upperLevel,
      scope,
      message,
    }).catch(() => {});
    return;
  }

  if (LEVEL_RANK[normalized] < LEVEL_RANK[webMinLogLevel]) {
    return;
  }

  webSessionLogs.push({
    tsMs: Date.now(),
    level: upperLevel,
    scope,
    message,
  });

  if (webSessionLogs.length > MAX_WEB_SESSION_LOGS) {
    webSessionLogs.splice(0, webSessionLogs.length - MAX_WEB_SESSION_LOGS);
  }
}

export function formatSessionLogsText(entries: SessionLogEntry[]): string {
  return entries
    .map((entry) => {
      const d = new Date(entry.tsMs);
      const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
      const level = (entry.level || 'INFO').toUpperCase();
      return `[${time}] [${level}] [${entry.scope}] ${entry.message}`;
    })
    .join('\n');
}
