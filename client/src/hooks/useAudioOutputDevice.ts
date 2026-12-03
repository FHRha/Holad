import { useState, useEffect } from 'react';
import { isTauri, isTauriDesktop, isTauriMobile, isMobilePlatform } from '../utils/platform';
import { usePlayerStore } from '../store/playerStore';
import { useSettingsStore } from '../store/settingsStore';
import { useAudioStore } from '../store/audioStore';
import { useHoladStore } from '../store/holadStore';
import { isJamPath } from '../utils/basePath';
import { savePlaybackState } from '../api/playbackState';
import { getAudioEngine } from '../audio/AudioEngine';

export { isMobilePlatform };

export interface AudioOutputDevice {
  name: string;
  type: 'bluetooth' | 'wired' | 'speaker' | 'remote' | 'default';
  isHeadphones: boolean;
}

let globalOutputDevice: AudioOutputDevice = {
  name: '',
  type: 'speaker',
  isHeadphones: false
};

const listeners = new Set<(device: AudioOutputDevice) => void>();

export function updateGlobalDevice(device: AudioOutputDevice) {
  if (
    globalOutputDevice.name !== device.name ||
    globalOutputDevice.type !== device.type ||
    globalOutputDevice.isHeadphones !== device.isHeadphones
  ) {
    globalOutputDevice = device;
    listeners.forEach((fn) => fn(device));
  }
}

export function cleanRawDeviceLabel(raw: string): string {
  let cleaned = (raw || '').trim();
  const prefixRegex = /^(default|по умолчанию|связь по умолчанию|communications|system default|standard|standart)\s*-\s*/i;
  while (prefixRegex.test(cleaned)) {
    cleaned = cleaned.replace(prefixRegex, '').trim();
  }
  return cleaned;
}

export const DRIVER_JUNK_REGEX = /(микшер|mixer|a2dp|primary-out|audio out|soundcard|realtek audio|realtek|conexant|high definition audio|устройство с поддержкой|sound blaster|generic audio)/i;

export const GENERIC_DEVICE_REGEX = /^(динамик(и)?(\s+(телефона|компьютера))?|наушники|гарнитур[аы]?|головные телефоны|speakers?|headphones?|headset|earphones?|phone speaker|computer speakers?|default|по умолчанию|связь по умолчанию|unknown|audiooutput|primary sound driver|haut-parleur(s)?|écouteurs|casque|altavoz|altavoces|auriculares|lautsprecher|kopfhörer)$/i;

export const BLUETOOTH_KEYWORDS_REGEX = /\b(bluetooth|wireless|bt)\b|bluetooth|wireless/i;
export const HEADPHONES_KEYWORDS_REGEX = /(headphone|headset|earphone|earbuds?|in-ear|iem|pods?|buds?|наушник|гарнитур)/i;

export function isBluetoothLabel(label: string): boolean {
  return BLUETOOTH_KEYWORDS_REGEX.test(label);
}

export function isHeadphonesLabel(label: string): boolean {
  return isBluetoothLabel(label) || HEADPHONES_KEYWORDS_REGEX.test(label);
}

export function isGenericOrDriverJunk(name: string): boolean {
  const trimmed = cleanRawDeviceLabel(name || '');
  if (!trimmed) return true;
  if (GENERIC_DEVICE_REGEX.test(trimmed)) return true;
  if (DRIVER_JUNK_REGEX.test(trimmed)) return true;
  return false;
}

export function getDeviceDisplayName(device: AudioOutputDevice, t: any): string {
  const cleaned = cleanRawDeviceLabel(device.name || '');

  if (isGenericOrDriverJunk(cleaned)) {
    if (device.isHeadphones) {
      if (device.type === 'bluetooth') {
        return t('player.bluetooth_headphones', 'Bluetooth-наушники');
      }
      return t('player.wired_headphones', 'Проводные наушники');
    }

    if (isMobilePlatform()) {
      return t('player.phone_speaker', 'Динамик телефона');
    }
    return t('player.computer_speakers', 'Динамики компьютера');
  }

  return cleaned;
}

export async function promptSelectAudioOutput(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.mediaDevices) {
    if ('selectAudioOutput' in navigator.mediaDevices && typeof (navigator.mediaDevices as any).selectAudioOutput === 'function') {
      try {
        const dev = await (navigator.mediaDevices as any).selectAudioOutput();
        if (dev) {
          if (dev.deviceId) {
            try {
              const engine = getAudioEngine();
              if (engine && typeof (engine as any).setSinkId === 'function') {
                await (engine as any).setSinkId(dev.deviceId);
              }
            } catch (err) {
              console.warn('[AudioDevice] Failed to set sinkId on audio engine:', err);
            }
          }
          if (dev.label) {
            const rawLabel = cleanRawDeviceLabel(dev.label);
            const isBt = isBluetoothLabel(rawLabel);
            const isHp = isHeadphonesLabel(rawLabel);
            const wasHeadphones = globalOutputDevice.isHeadphones;
            updateGlobalDevice({
              name: rawLabel,
              type: isBt ? 'bluetooth' : (isHp ? 'wired' : 'speaker'),
              isHeadphones: isHp
            });
            if (!wasHeadphones && isHp) {
              handleHeadphonesConnected();
            }
          }
          return true;
        }
      } catch {
        // User cancelled or dismissed picker
      }
    }
  }
  return false;
}

export function getAudioOutputDevice(): AudioOutputDevice {
  return globalOutputDevice;
}

let lastHeadphonesDisconnectedAt: number | null = null;
let isHeadphonesDisconnectPause = false;

export function getLastHeadphonesDisconnectedAt(): number | null {
  return lastHeadphonesDisconnectedAt;
}

export function setLastHeadphonesDisconnectedAt(val: number | null): void {
  lastHeadphonesDisconnectedAt = val;
}

/**
 * Global pause handler when headphones are disconnected / unplugged
 */
export function handleHeadphonesDisconnected() {
  console.log('[AudioDevice] Headphones disconnected - pausing playback immediately');
  lastHeadphonesDisconnectedAt = Date.now();
  const store = usePlayerStore.getState();
  const currentTrack = store.queue[store.currentIndex];

  const engine = getAudioEngine();
  let posSec = 0;
  if (engine) {
    const engTime = engine.getCurrentTime();
    if (typeof engTime === 'number' && !isNaN(engTime) && engTime > 0) {
      posSec = Math.round(engTime);
    }
  }
  if (posSec <= 0) {
    const audioState = useAudioStore.getState();
    const dur = audioState.duration || currentTrack?.duration || 0;
    if (dur > 0 && audioState.progress > 0) {
      posSec = Math.round((audioState.progress / 100) * dur);
    }
  }

  if (currentTrack) {
    try {
      localStorage.setItem('holad_track', currentTrack.id);
      localStorage.setItem('holad_time', posSec.toString());
      localStorage.setItem('holad_time_updated', Date.now().toString());
    } catch {
      // ignore
    }
  }

  // Guaranteed flush/save of current position and track with useKeepalive = true before or during engine.pause()
  const holadState = useHoladStore.getState();
  const isDeviceActive = !holadState.roomId || !holadState.activeDeviceId || holadState.activeDeviceId === holadState.deviceId;
  if (currentTrack && store.role !== 'listener' && !isJamPath() && isDeviceActive) {
    const now = Date.now();
    usePlayerStore.setState({ playbackUpdatedAt: now });
    savePlaybackState({
      currentIndex: store.currentIndex >= 0 ? store.currentIndex : 0,
      songId: currentTrack.id,
      position: posSec,
      isPlaying: false,
      updatedAt: now
    }, true).catch(() => {});
  }

  if (holadState.socket?.connected && holadState.roomId && isDeviceActive) {
    const positionMs = posSec * 1000;
    holadState.socket.emit('holad_updateSnapshot', {
      roomId: holadState.roomId,
      trackId: currentTrack?.id ?? null,
      currentIndex: store.currentIndex >= 0 ? store.currentIndex : 0,
      positionMs,
      isPlaying: false,
      playbackRate: store.playbackRate || 1,
      isShuffle: store.isShuffle,
      repeatMode: store.repeatMode,
      queueVersion: store.queueVersion || '',
    });
    holadState.socket.emit('holad_updateState', {
      roomId: holadState.roomId,
      deviceId: holadState.deviceId,
      isPlaying: false,
      currentIndex: store.currentIndex >= 0 ? store.currentIndex : 0,
      currentTime: posSec,
      positionMs,
      lastPausedAt: Date.now(),
    });
  }

  if (store.isPlaying) {
    isHeadphonesDisconnectPause = true;
    store.setIsPlaying(false);
  }
  if (engine) {
    engine.pause();
  }
}

/**
 * Global resume handler when headphones are reconnected (Wear Detection / Reconnect Auto-Resume)
 */
export function handleHeadphonesConnected() {
  const settings = useSettingsStore.getState();
  const autoResume = settings.autoResumeOnHeadphonesConnect ?? false;

  if (
    lastHeadphonesDisconnectedAt !== null &&
    Date.now() - lastHeadphonesDisconnectedAt <= 45_000 &&
    autoResume
  ) {
    console.log('[AudioDevice] Headphones reconnected within 45s window - auto-resuming playback');
    lastHeadphonesDisconnectedAt = null;
    usePlayerStore.getState().setIsPlaying(true);
  }
}

let isInitialized = false;
let cleanupFn: (() => void) | null = null;

export function initAudioDeviceManager(): void {
  if (isInitialized) return;
  isInitialized = true;

  const cleanups: (() => void)[] = [];

  // 1. DOM Custom Event fallback (sent directly by Android WebView)
  const onDomNoisy = () => {
    handleHeadphonesDisconnected();
  };
  const onDomConnected = () => {
    handleHeadphonesConnected();
  };
  const onDomOutputDeviceChanged = (event: Event) => {
    const detail = (event as CustomEvent<any>)?.detail;
    if (!detail) return;
    const wasHeadphones = globalOutputDevice.isHeadphones;
    const isHp = Boolean(detail.isHeadphones ?? detail.is_headphones);
    updateGlobalDevice({
      name: cleanRawDeviceLabel(detail.name || ''),
      type: detail.type || detail.device_type || 'speaker',
      isHeadphones: isHp
    });
    if (wasHeadphones && !isHp && usePlayerStore.getState().isPlaying) {
      handleHeadphonesDisconnected();
    } else if (!wasHeadphones && isHp) {
      handleHeadphonesConnected();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('holad:audiobecomingnoisy', onDomNoisy);
    window.addEventListener('holad:headphonesconnected', onDomConnected);
    window.addEventListener('holad:outputdevicechanged', onDomOutputDeviceChanged);
    cleanups.push(() => {
      window.removeEventListener('holad:audiobecomingnoisy', onDomNoisy);
      window.removeEventListener('holad:headphonesconnected', onDomConnected);
      window.removeEventListener('holad:outputdevicechanged', onDomOutputDeviceChanged);
    });
  }

  // Helper to query and update web, desktop & mobile devices
  const updateDevices = async () => {
    const wasHeadphones = globalOutputDevice.isHeadphones;

    if (isTauriMobile()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const nativeDev = await invoke<any>('plugin:mediaSession|getOutputDevice');
        if (nativeDev && nativeDev.name) {
          const rawLabel = cleanRawDeviceLabel(nativeDev.name);
          const isHp = Boolean(nativeDev.isHeadphones ?? nativeDev.is_headphones);
          updateGlobalDevice({
            name: rawLabel,
            type: nativeDev.type || nativeDev.device_type || 'speaker',
            isHeadphones: isHp
          });
          if (wasHeadphones && !isHp && usePlayerStore.getState().isPlaying) {
            handleHeadphonesDisconnected();
          } else if (!wasHeadphones && isHp) {
            handleHeadphonesConnected();
          }
          return;
        }
      } catch {
        // Fallback below
      }
    } else if (isTauriDesktop()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const nativeDev = await invoke<any>('get_audio_output_device');
        if (nativeDev && nativeDev.name) {
          const rawLabel = cleanRawDeviceLabel(nativeDev.name);
          const isHp = Boolean(nativeDev.is_headphones);
          updateGlobalDevice({
            name: rawLabel,
            type: nativeDev.device_type || 'speaker',
            isHeadphones: isHp
          });
          if (wasHeadphones && !isHp && usePlayerStore.getState().isPlaying) {
            handleHeadphonesDisconnected();
          } else if (!wasHeadphones && isHp) {
            handleHeadphonesConnected();
          }
          return;
        }
      } catch {
        // Fallback to audio_list_output_devices or mediaDevices below
      }

      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const devices = await invoke<any[]>('audio_list_output_devices');
        if (Array.isArray(devices) && devices.length > 0) {
          const active = devices.find((d) => d.isDefault || d.is_default) || devices[0];
          if (active && active.name) {
            const rawLabel = cleanRawDeviceLabel(active.name);
            const isBt = isBluetoothLabel(rawLabel);
            const isHp = isHeadphonesLabel(rawLabel);
            updateGlobalDevice({
              name: rawLabel,
              type: isBt ? 'bluetooth' : (isHp ? 'wired' : 'speaker'),
              isHeadphones: isHp
            });
            if (wasHeadphones && !isHp && usePlayerStore.getState().isPlaying) {
              handleHeadphonesDisconnected();
            } else if (!wasHeadphones && isHp) {
              handleHeadphonesConnected();
            }
            return;
          }
        }
      } catch {
        // Fallback to mediaDevices below
      }
    }

    if (typeof navigator !== 'undefined' && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const outputs = devs.filter((d) => d.kind === 'audiooutput');
        if (outputs.length > 0) {
          const active = outputs.find((d) => d.deviceId === 'default') || outputs[0];
          const rawLabel = cleanRawDeviceLabel(active?.label || '');
          const isBt = isBluetoothLabel(rawLabel);
          const isHp = isHeadphonesLabel(rawLabel);

          updateGlobalDevice({
            name: rawLabel,
            type: isBt ? 'bluetooth' : (isHp ? 'wired' : 'speaker'),
            isHeadphones: isHp
          });
          if (wasHeadphones && !isHp && usePlayerStore.getState().isPlaying) {
            handleHeadphonesDisconnected();
          } else if (!wasHeadphones && isHp) {
            handleHeadphonesConnected();
          }
        }
      } catch {
        // Ignore
      }
    }
  };

  // 3. Tauri Native Bridge & Event Listeners
  if (isTauri()) {
    import('@tauri-apps/api/event').then(({ listen }) => {
      listen<any>('audio-becoming-noisy', () => {
        handleHeadphonesDisconnected();
      }).then((unlisten) => {
        cleanups.push(unlisten);
      }).catch(() => {});

      listen<any>('audio-device-changed', async (event) => {
        const wasHeadphones = globalOutputDevice.isHeadphones;
        const payload = event?.payload;
        if (payload && payload.name) {
          const isHp = Boolean(payload.is_headphones ?? payload.isHeadphones);
          updateGlobalDevice({
            name: cleanRawDeviceLabel(payload.name),
            type: payload.device_type || payload.type || 'speaker',
            isHeadphones: isHp
          });
          if (wasHeadphones && !isHp && usePlayerStore.getState().isPlaying) {
            handleHeadphonesDisconnected();
          } else if (!wasHeadphones && isHp) {
            handleHeadphonesConnected();
          }
        } else {
          await updateDevices();
        }
      }).then((unlisten) => {
        cleanups.push(unlisten);
      }).catch(() => {});
    }).catch(() => {});
  }

  // 4. Web MediaDevices initial detection & event listener
  updateDevices();

  let debounceTimer: any = null;
  const onDeviceChange = () => {
    const wasHeadphones = globalOutputDevice.isHeadphones;
    updateDevices();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      if (wasHeadphones) {
        await updateDevices();
        if (!globalOutputDevice.isHeadphones && usePlayerStore.getState().isPlaying) {
          handleHeadphonesDisconnected();
        }
      }
    }, 250);
  };

  if (typeof navigator !== 'undefined' && navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
    cleanups.push(() => {
      navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
      if (debounceTimer) clearTimeout(debounceTimer);
    });
  }

  // 5. Track manual pause vs headphone disconnect in UI
  const unsubPlayer = usePlayerStore.subscribe((state, prevState) => {
    if (prevState.isPlaying && !state.isPlaying) {
      if (isHeadphonesDisconnectPause) {
        isHeadphonesDisconnectPause = false;
      } else {
        lastHeadphonesDisconnectedAt = null;
      }
    } else if (!prevState.isPlaying && state.isPlaying) {
      lastHeadphonesDisconnectedAt = null;
    }
  });
  cleanups.push(unsubPlayer);

  cleanupFn = () => {
    cleanups.forEach((fn) => {
      try { fn(); } catch {}
    });
    cleanups.length = 0;
  };
}

export function cleanupAudioDeviceManager(): void {
  if (cleanupFn) {
    cleanupFn();
    cleanupFn = null;
  }
  isInitialized = false;
  lastHeadphonesDisconnectedAt = null;
  isHeadphonesDisconnectPause = false;
}

export function useAudioOutputDevice(): AudioOutputDevice {
  if (!isInitialized && typeof window !== 'undefined') {
    initAudioDeviceManager();
  }

  const [device, setDevice] = useState<AudioOutputDevice>(globalOutputDevice);

  useEffect(() => {
    const onChange = (d: AudioOutputDevice) => setDevice(d);
    listeners.add(onChange);
    setDevice(globalOutputDevice);

    return () => {
      listeners.delete(onChange);
    };
  }, []);

  return device;
}
