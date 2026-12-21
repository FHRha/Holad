import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X, RefreshCw, Copy, Check, Trash2, ScrollText, Download } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriMobile } from '../../utils/platform';
import {
  getSessionLogs,
  getSessionLogLevel,
  setSessionLogLevel,
  getSessionLogFilePath,
  clearSessionLogs,
  formatSessionLogsText,
  type SessionLogEntry,
  type SessionLogLevel,
} from '../../services/sessionLogService';

export interface SessionLogsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const FILTER_OPTIONS: { level: SessionLogLevel; label: string }[] = [
  { level: 'debug', label: 'ALL' },
  { level: 'info', label: 'INFO' },
  { level: 'warn', label: 'WARN' },
  { level: 'error', label: 'ERROR' },
];

const LEVEL_RANK: Record<SessionLogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function getEntryRank(level: string): number {
  const lower = (level || 'info').toLowerCase();
  if (lower === 'debug') return LEVEL_RANK.debug;
  if (lower === 'warn' || lower === 'warning') return LEVEL_RANK.warn;
  if (lower === 'error') return LEVEL_RANK.error;
  return LEVEL_RANK.info;
}

function formatEntryTime(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function getLevelBadgeClass(level: string): string {
  const normalized = (level || 'INFO').toUpperCase();
  if (normalized === 'ERROR') {
    return 'bg-red-500/15 text-red-400 border-red-500/30';
  }
  if (normalized === 'WARN' || normalized === 'WARNING') {
    return 'bg-amber-500/15 text-amber-400 border-amber-500/30';
  }
  if (normalized === 'DEBUG') {
    return 'bg-foreground/10 text-secondary border-border';
  }
  return 'bg-primary/10 text-primary border-primary/20';
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to hidden textarea below
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export default function SessionLogsModal({ isOpen, onClose }: SessionLogsModalProps) {
  const [entries, setEntries] = useState<SessionLogEntry[]>([]);
  const [filterLevel, setFilterLevel] = useState<SessionLogLevel>('debug');
  const [recordLevel, setRecordLevel] = useState<SessionLogLevel>('info');
  const [updatingLevel, setUpdatingLevel] = useState(false);
  const [logFilePath, setLogFilePath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getSessionLogs();
      setEntries(data);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setCopied(false);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      return;
    }
    void loadLogs();
    void getSessionLogLevel().then((lvl) => setRecordLevel(lvl));
    void getSessionLogFilePath().then((p) => setLogFilePath(p));
  }, [isOpen, loadLogs]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const filteredEntries = useMemo(() => {
    const minRank = LEVEL_RANK[filterLevel];
    if (minRank === 0) return entries;
    return entries.filter((entry) => getEntryRank(entry.level) >= minRank);
  }, [entries, filterLevel]);

  const handleToggleRecordLevel = async () => {
    if (updatingLevel) return;
    const nextLevel: SessionLogLevel = recordLevel === 'debug' ? 'info' : 'debug';
    setUpdatingLevel(true);
    try {
      const applied = await setSessionLogLevel(nextLevel);
      setRecordLevel(applied);
    } finally {
      setUpdatingLevel(false);
    }
  };

  const handleCopy = async () => {
    const text = formatSessionLogsText(filteredEntries);
    if (!text) return;
    const ok = await copyTextWithFallback(text);
    if (!ok) return;
    setCopied(true);
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, 2000);
  };

  const handleDownload = async () => {
    const text = formatSessionLogsText(filteredEntries);
    if (!text) return;
    setSaveError(null);
    setSavedPath(null);

    if (isTauriMobile()) {
      try {
        const res = await invoke<{ path?: string }>('plugin:mediaSession|saveLogFile', {
          content: text,
          fileName: 'holad-session.log',
        });
        setSavedPath(res?.path || 'Downloads/holad-session.log');
      } catch (err: any) {
        setSaveError(String(err?.message || err || 'Не удалось сохранить файл'));
      }
      return;
    }

    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'holad-session.log';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setSavedPath('holad-session.log');
  };

  const handleClear = async () => {
    await clearSessionLogs();
    setEntries([]);
    setCopied(false);
  };

  if (!isOpen) return null;

  const isDebugRecording = recordLevel === 'debug';

  const modal = (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 backdrop-blur-md p-3 sm:p-4 pt-[max(0.75rem,var(--safe-area-inset-top))] pb-[max(0.75rem,var(--safe-area-inset-bottom))] pl-[max(0.75rem,var(--safe-area-inset-left))] pr-[max(0.75rem,var(--safe-area-inset-right))]"
      onClick={onClose}
      data-testid="session-logs-modal"
    >
      <div
        className="bg-card w-full max-w-2xl max-h-[85vh] rounded-2xl shadow-2xl border border-border flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3 sm:px-5 sm:py-4 border-b border-border flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0">
              <ScrollText size={18} />
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-bold text-foreground truncate">
                Логи приложения
              </h2>
              <p className="text-[11px] text-secondary truncate">
                {entries.length > 0
                  ? filteredEntries.length === entries.length
                    ? `Записей: ${entries.length}`
                    : `Показано: ${filteredEntries.length} из ${entries.length}`
                  : 'Текущая сессия'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="p-2 rounded-full text-secondary hover:text-foreground hover:bg-foreground/10 transition-colors shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        {/* Filter & Verbosity Controls */}
        <div className="px-3 py-2 sm:px-5 sm:py-2.5 border-b border-border/70 bg-foreground/[0.02] flex flex-col gap-1.5 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1 flex-wrap" role="group" aria-label="Фильтр уровней">
              {FILTER_OPTIONS.map((opt) => {
                const active = filterLevel === opt.level;
                return (
                  <button
                    key={opt.level}
                    type="button"
                    onClick={() => setFilterLevel(opt.level)}
                    className={`px-2 py-1 rounded-lg text-[10px] sm:text-[11px] font-semibold uppercase tracking-wide border transition-colors ${
                      active
                        ? 'bg-primary/15 text-primary border-primary/30'
                        : 'bg-foreground/[0.03] text-secondary border-border/70 hover:text-foreground hover:bg-foreground/[0.07]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => void handleToggleRecordLevel()}
              disabled={updatingLevel}
              title="Переключить уровень записи логов"
              className={`px-2.5 py-1 rounded-lg text-[10px] sm:text-[11px] font-semibold border transition-colors disabled:opacity-50 ${
                isDebugRecording
                  ? 'bg-amber-500/15 text-amber-400 border-amber-500/30 hover:bg-amber-500/20'
                  : 'bg-foreground/[0.04] text-secondary border-border hover:text-foreground hover:bg-foreground/[0.08]'
              }`}
            >
              {isDebugRecording ? 'Запись: DEBUG (всё)' : 'Запись: INFO'}
            </button>
          </div>

          {logFilePath && (
            <p
              className="text-[10px] text-secondary/80 font-mono truncate"
              title={`${logFilePath} (перезаписывается при запуске, макс. 512 КБ)`}
            >
              Файл: {logFilePath} · макс. 512 КБ, перезаписывается при запуске
            </p>
          )}
        </div>

        {/* Log List */}
        <div className="flex-1 min-h-[200px] overflow-y-auto p-3 sm:p-4 font-mono text-[11px] sm:text-xs">
          {loading && entries.length === 0 ? (
            <div className="h-full min-h-[160px] flex items-center justify-center text-secondary">
              Загрузка…
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="h-full min-h-[160px] flex flex-col items-center justify-center text-center gap-2 px-4 text-secondary">
              <ScrollText size={28} className="opacity-40" />
              <p className="text-xs sm:text-sm font-medium text-foreground">
                {entries.length === 0 ? 'Логов пока нет' : 'Нет записей для выбранного фильтра'}
              </p>
              <p className="text-[11px] sm:text-xs text-secondary max-w-sm leading-relaxed">
                {entries.length === 0
                  ? 'Логи хранятся только в рамках текущей сессии: они сохраняются при сворачивании и очищаются при закрытии приложения.'
                  : 'Попробуйте выбрать более подробный уровень фильтра (ALL или INFO).'}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {filteredEntries.map((entry, idx) => {
                const level = (entry.level || 'INFO').toUpperCase();
                return (
                  <div
                    key={`${entry.tsMs}-${idx}`}
                    className="flex flex-col gap-1 px-2.5 py-2 rounded-lg bg-foreground/[0.03] border border-border/60"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-secondary shrink-0 tabular-nums text-[10px] sm:text-[11px]">
                        {formatEntryTime(entry.tsMs)}
                      </span>
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[9px] sm:text-[10px] font-semibold uppercase leading-none shrink-0 ${getLevelBadgeClass(level)}`}
                      >
                        {level}
                      </span>
                      <span className="text-primary/90 font-semibold text-[10px] sm:text-[11px] break-all">
                        [{entry.scope}]
                      </span>
                    </div>
                    <div className="text-foreground whitespace-pre-wrap break-words leading-snug text-[11px] sm:text-xs">
                      {entry.message}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-3 py-3 sm:px-5 sm:py-3.5 border-t border-border flex flex-col gap-2 shrink-0">
          {(savedPath || saveError) && (
            <div
              className={`text-[11px] px-2.5 py-1.5 rounded-lg border ${
                saveError
                  ? 'bg-red-500/10 border-red-500/30 text-red-400'
                  : 'bg-primary/10 border-primary/20 text-primary'
              }`}
            >
              {saveError ? `Ошибка сохранения: ${saveError}` : `Сохранено: ${savedPath}`}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadLogs()}
              disabled={loading}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-foreground/[0.05] hover:bg-foreground/[0.1] border border-border text-foreground text-xs font-semibold transition-colors disabled:opacity-50"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              <span>Обновить</span>
            </button>

            <button
              type="button"
              onClick={() => void handleCopy()}
              disabled={filteredEntries.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-primary/10 hover:bg-primary/20 border border-primary/20 text-primary text-xs font-semibold transition-colors disabled:opacity-40"
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? 'Скопировано!' : 'Копировать'}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleDownload()}
              disabled={filteredEntries.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-foreground/[0.05] hover:bg-foreground/[0.1] border border-border text-foreground text-xs font-semibold transition-colors disabled:opacity-40"
            >
              <Download size={14} />
              <span>Скачать .log</span>
            </button>

            <button
              type="button"
              onClick={() => void handleClear()}
              disabled={entries.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-foreground/[0.05] hover:bg-red-500/15 border border-border hover:border-red-500/30 text-secondary hover:text-red-400 text-xs font-semibold transition-colors disabled:opacity-40"
            >
              <Trash2 size={14} />
              <span>Очистить</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-2 rounded-xl bg-foreground/[0.05] hover:bg-foreground/[0.1] border border-border text-foreground text-xs font-semibold transition-colors"
          >
            Закрыть
          </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
