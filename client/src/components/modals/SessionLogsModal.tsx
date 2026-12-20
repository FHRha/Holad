import { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X, RefreshCw, Copy, Check, Trash2, ScrollText } from 'lucide-react';
import {
  getSessionLogs,
  clearSessionLogs,
  formatSessionLogsText,
  type SessionLogEntry,
} from '../../services/sessionLogService';

export interface SessionLogsModalProps {
  isOpen: boolean;
  onClose: () => void;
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
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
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
  }, [isOpen, loadLogs]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const text = formatSessionLogsText(entries);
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

  const handleClear = async () => {
    await clearSessionLogs();
    setEntries([]);
    setCopied(false);
  };

  if (!isOpen) return null;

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
                {entries.length > 0 ? `Записей: ${entries.length}` : 'Текущая сессия'}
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

        {/* Log List */}
        <div className="flex-1 min-h-[200px] overflow-y-auto p-3 sm:p-4 font-mono text-[11px] sm:text-xs">
          {loading && entries.length === 0 ? (
            <div className="h-full min-h-[160px] flex items-center justify-center text-secondary">
              Загрузка…
            </div>
          ) : entries.length === 0 ? (
            <div className="h-full min-h-[160px] flex flex-col items-center justify-center text-center gap-2 px-4 text-secondary">
              <ScrollText size={28} className="opacity-40" />
              <p className="text-xs sm:text-sm font-medium text-foreground">
                Логов пока нет
              </p>
              <p className="text-[11px] sm:text-xs text-secondary max-w-sm leading-relaxed">
                Логи хранятся только в рамках текущей сессии: они сохраняются при сворачивании и очищаются при закрытии приложения.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {entries.map((entry, idx) => {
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
        <div className="px-3 py-3 sm:px-5 sm:py-3.5 border-t border-border flex flex-wrap items-center justify-between gap-2 shrink-0">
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
              disabled={entries.length === 0}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-primary/10 hover:bg-primary/20 border border-primary/20 text-primary text-xs font-semibold transition-colors disabled:opacity-40"
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? 'Скопировано!' : 'Копировать'}</span>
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
  );

  return createPortal(modal, document.body);
}
