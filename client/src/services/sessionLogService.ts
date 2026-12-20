import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '../utils/platform';

export interface SessionLogEntry {
  tsMs: number;
  level: string;
  scope: string;
  message: string;
}

const MAX_WEB_SESSION_LOGS = 500;
const webSessionLogs: SessionLogEntry[] = [];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export async function getSessionLogs(): Promise<SessionLogEntry[]> {
  if (isTauri()) {
    try {
      const entries = await invoke<SessionLogEntry[]>('app_get_session_logs');
      return Array.isArray(entries) ? entries : [];
    } catch {
      return [];
    }
  }
  return [...webSessionLogs];
}

export async function clearSessionLogs(): Promise<void> {
  if (isTauri()) {
    await invoke('app_clear_session_logs').catch(() => {});
    return;
  }
  webSessionLogs.length = 0;
}

export function appendSessionLog(level: string, scope: string, message: string): void {
  const normalizedLevel = (level || 'INFO').toUpperCase();
  if (isTauri()) {
    invoke('app_append_session_log', {
      level: normalizedLevel,
      scope,
      message,
    }).catch(() => {});
    return;
  }

  webSessionLogs.push({
    tsMs: Date.now(),
    level: normalizedLevel,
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
