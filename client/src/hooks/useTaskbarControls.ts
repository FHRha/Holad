import { useEffect, useRef } from 'react';
import { usePlayerStore } from '../store/playerStore';
import { useIsActiveDevice } from './useIsActiveDevice';
import { useWindowVisibility } from './useWindowVisibility';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriDesktop } from '../utils/platform';

export function useTaskbarControls() {
  const isPlaying = usePlayerStore(s => s.isPlaying);
  const nextTrack = usePlayerStore(s => s.nextTrack);
  const prevTrack = usePlayerStore(s => s.prevTrack);
  const prevIsPlayingRef = useRef(false);

  const isActiveDevice = useIsActiveDevice();
  const isWindowVisible = useWindowVisibility();

  // Initialize native taskbar buttons once mounted
  useEffect(() => {
    if (!isTauriDesktop()) return;
    invoke('init_taskbar_buttons').catch((err) =>
      console.warn('Failed to init taskbar buttons:', err)
    );
  }, []);

  // Listen to native Windows Thumbar events
  useEffect(() => {
    // Only runs on Tauri desktop
    if (!isTauriDesktop()) return;

    const unlisten = listen<string>('taskbar-action', (event) => {
      const action = event.payload;
      if (action === 'previoustrack') {
        prevTrack();
      } else if (action === 'nexttrack') {
        nextTrack();
      } else if (action === 'playpause') {
        // Toggle play state directly via store getter to avoid closure staleness
        const currentState = usePlayerStore.getState().isPlaying;
        usePlayerStore.getState().setIsPlaying(!currentState);
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [nextTrack, prevTrack]); // no isPlaying dependency needed due to getState()

  // Update native taskbar when isPlaying changes
  useEffect(() => {
    if (!isTauriDesktop()) return;

    const shouldShowPlaying = isPlaying && (isActiveDevice || isWindowVisible);

    invoke('update_taskbar_state', { isPlaying: shouldShowPlaying })
      .catch((err) => console.warn('Failed to update taskbar state:', err));

    // Only sync audio session when playback actually starts, avoiding unnecessary Explorer refreshes
    if (isActiveDevice && isPlaying && !prevIsPlayingRef.current) {
      invoke('sync_audio_session')
        .catch(() => {});
    }
    prevIsPlayingRef.current = isPlaying;
  }, [isPlaying, isActiveDevice, isWindowVisible]);
}
