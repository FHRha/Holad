import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { BatteryCharging, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriMobile } from '../../utils/platform';
import { appendSessionLog } from '../../services/sessionLogService';

const STORAGE_KEY = 'holad_battery_prompt_dismissed';

export default function BatteryOptimizationModal() {
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (!isTauriMobile()) return;
    try {
      if (localStorage.getItem(STORAGE_KEY) === '1') return;
    } catch {
      return;
    }

    let mounted = true;
    const check = async () => {
      try {
        const res = await invoke<{ ignoring: boolean }>(
          'plugin:mediaSession|isIgnoringBatteryOptimizations'
        );
        if (mounted && res?.ignoring === false) {
          setIsOpen(true);
        }
      } catch (err: any) {
        appendSessionLog('warn', 'Battery', `modal check failed: ${err?.message || err}`);
      }
    };

    const timer = setTimeout(() => {
      void check();
    }, 1500);

    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, []);

  const dismiss = () => {
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {}
    setIsOpen(false);
  };

  const handleAllow = () => {
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {}
    setIsOpen(false);
    invoke('plugin:mediaSession|requestIgnoreBatteryOptimizations').catch((err: any) => {
      appendSessionLog('error', 'Battery', `modal request failed: ${err?.message || err}`);
    });
  };

  if (!isOpen) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[210] flex items-center justify-center bg-black/70 backdrop-blur-md p-4"
      onClick={dismiss}
      data-testid="battery-optimization-modal"
    >
      <div
        className="bg-card w-full max-w-sm rounded-2xl shadow-2xl border border-border p-5 flex flex-col gap-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
              <BatteryCharging size={20} />
            </div>
            <h2 className="text-base font-bold text-foreground leading-tight">
              Разрешить работу в фоне
            </h2>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Закрыть"
            className="p-1.5 rounded-full text-secondary hover:text-foreground hover:bg-foreground/10 transition-colors shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        <p className="text-xs sm:text-sm text-secondary leading-relaxed">
          Отключите ограничения батареи для Holad, чтобы Android не обрывал Holad Connect и воспроизведение музыки при погашенном экране.
        </p>

        <p className="text-[11px] text-secondary/80 leading-snug bg-foreground/[0.04] border border-border/60 rounded-xl px-3 py-2">
          Если закроете это окно, включить разрешение можно позже в разделе{' '}
          <span className="text-foreground font-semibold">Настройки → Платформа</span>.
        </p>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={dismiss}
            className="flex-1 py-2.5 px-3 rounded-xl bg-foreground/[0.05] hover:bg-foreground/[0.1] border border-border text-foreground text-xs sm:text-sm font-semibold transition-colors"
          >
            Позже
          </button>
          <button
            type="button"
            onClick={handleAllow}
            className="flex-1 py-2.5 px-3 rounded-xl bg-primary text-primary-foreground hover:opacity-90 text-xs sm:text-sm font-bold transition-opacity"
          >
            Разрешить
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
