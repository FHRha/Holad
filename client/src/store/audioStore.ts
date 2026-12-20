import { create } from 'zustand';

import { useHoladStore } from './holadStore';
import { usePlayerStore } from './playerStore';
import { getAudioEngine } from '../audio/AudioEngine';
import { jamSocket } from '../api/socket';
import { savePlaybackState } from '../api/playbackState';
import { isJamPath } from '../utils/basePath';

interface AudioStore {
  audioElement: HTMLAudioElement | null;
  setAudioElement: (el: HTMLAudioElement | null) => void;
  progress: number;
  setProgress: (val: number) => void;
  buffered: number;
  setBuffered: (val: number) => void;
  duration: number;
  setDuration: (val: number) => void;
  isSeeking: boolean;
  setIsSeeking: (val: boolean) => void;
  handleSeekChange: (val: number) => void;
  handleSeekEnd: (val: number) => void;
}

let activeAudioListener: { el: HTMLAudioElement; handler: () => void; events: string[] } | null = null;

export const useAudioStore = create<AudioStore>((set, get) => ({
  audioElement: null,
  setAudioElement: (el) => {
    if (activeAudioListener) {
      activeAudioListener.events.forEach(evt => {
        activeAudioListener!.el.removeEventListener(evt, activeAudioListener!.handler);
      });
      activeAudioListener = null;
    }

    set({ audioElement: el });

    if (el) {
      let lastSrc = el.currentSrc || el.src;
      let isFullyLoaded = false;

      const updateBuffer = () => {
        const currentSrc = el.currentSrc || el.src;
        if (currentSrc !== lastSrc) {
          lastSrc = currentSrc;
          isFullyLoaded = false;
        } else if (isFullyLoaded && get().buffered === 100) {
          return;
        }

        const currentTrack = usePlayerStore.getState().queue[usePlayerStore.getState().currentIndex];
        const trackDur = currentTrack?.duration && isFinite(currentTrack.duration) && currentTrack.duration > 0 ? currentTrack.duration : 0;
        const validElDur = el.duration && !isNaN(el.duration) && isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
        const stateDur = get().duration > 0 && isFinite(get().duration) ? get().duration : 0;
        const targetDuration = validElDur || trackDur || stateDur;

        if (el.buffered && el.buffered.length > 0 && targetDuration > 0) {
          try {
            const curTime = el.currentTime || 0;
            let currentRangeEnd = 0;
            for (let i = 0; i < el.buffered.length; i++) {
              const start = el.buffered.start(i);
              const end = el.buffered.end(i);
              if (start <= curTime + 1 && end >= curTime) {
                currentRangeEnd = Math.max(currentRangeEnd, end);
              }
            }
            if (currentRangeEnd === 0) {
              for (let i = 0; i < el.buffered.length; i++) {
                const end = el.buffered.end(i);
                if (end > currentRangeEnd) currentRangeEnd = end;
              }
            }
            let pct = Math.min(100, Math.max(0, (currentRangeEnd / targetDuration) * 100));
            if (pct >= 99.5) {
              pct = 100;
              isFullyLoaded = true;
            }
            get().setBuffered(pct);
          } catch {
            // ignore
          }
        } else if (currentSrc !== lastSrc || targetDuration <= 0) {
          get().setBuffered(0);
        }
      };

      const events = ['progress', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'timeupdate', 'seeked'];
      events.forEach(evt => el.addEventListener(evt, updateBuffer));
      activeAudioListener = { el, handler: updateBuffer, events };
      updateBuffer();
    }
  },
  progress: 0,
  setProgress: (progress) => set({ progress }),
  buffered: 0,
  setBuffered: (buffered) => {
    const current = get().buffered;
    if (typeof buffered !== 'number' || !isFinite(buffered)) {
      if (current !== 0) set({ buffered: 0 });
      return;
    }
    if (current === buffered) return;
    if (current > 0 && Math.abs(buffered - current) < 0.5 && buffered !== 100 && buffered !== 0) return;
    set({ buffered });
  },
  duration: 0,
  setDuration: (duration) => set({ duration }),
  isSeeking: false,
  setIsSeeking: (isSeeking) => set({ isSeeking }),
  handleSeekChange: (val) => {
    set({ isSeeking: true, progress: val * 100 });
  },
  handleSeekEnd: (val) => {
    const state = get();
    
    const store = useHoladStore.getState();
    const isDeviceActive = store.roomId === null || (store.activeDeviceId !== null && store.activeDeviceId === store.deviceId);
    
    const currentTrack = usePlayerStore.getState().queue[usePlayerStore.getState().currentIndex];
    const engine = getAudioEngine();
    const engDur = engine.getDuration();
    const validEngDur = engDur > 0 && isFinite(engDur) ? engDur : 0;
    const stateDur = state.duration > 0 && isFinite(state.duration) ? state.duration : 0;
    const trackDur = currentTrack?.duration && isFinite(currentTrack.duration) && currentTrack.duration > 0 ? currentTrack.duration : 0;
    const targetDuration = isDeviceActive
      ? (validEngDur || stateDur || trackDur)
      : (trackDur || stateDur || validEngDur);
    const safeVal = typeof val === 'number' && isFinite(val) ? Math.max(0, Math.min(1, val)) : 0;
    const targetTime = safeVal * targetDuration;

    set({ progress: safeVal * 100 });

    if (isFinite(targetTime)) {
      if (isDeviceActive) {
        engine.seek(targetTime);
      } else {
        const holadState = useHoladStore.getState();
        if (holadState.snapshot) {
          useHoladStore.setState({
            snapshot: {
              ...holadState.snapshot,
              positionMs: Math.round(targetTime * 1000),
              timestamp: Date.now() - (holadState.clientOffset || 0),
            },
          });
        }
        holadState.sendRemoteCommand('seek', targetTime * 1000);
      }

      try {
        localStorage.setItem('holad_time', targetTime.toString());
        localStorage.setItem('holad_time_updated', Date.now().toString());
        if (currentTrack?.id) {
          localStorage.setItem('holad_track', currentTrack.id);
        }
      } catch {
        // ignore storage errors
      }

      const playerState = usePlayerStore.getState();
      if (playerState.role !== 'listener' && !isJamPath() && isDeviceActive) {
        const now = Date.now();
        usePlayerStore.setState({ playbackUpdatedAt: now });
        savePlaybackState({
          position: Math.round(targetTime),
          currentIndex: playerState.currentIndex,
          songId: currentTrack?.id,
          isPlaying: playerState.isPlaying,
          updatedAt: now,
        }).catch(() => {});
      }
      if (playerState.roomId && (playerState.role === 'host' || playerState.role === 'cohost')) {
        jamSocket.syncSeek(targetTime);
      }
    }

    setTimeout(() => {
      set({ isSeeking: false });
    }, 150);
  }
}));
