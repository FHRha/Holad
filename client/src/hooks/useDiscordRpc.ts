import { useEffect, useRef } from 'react';
import { usePlayerStore } from '../store/playerStore';
import { useAudioStore } from '../store/audioStore';
import { useSettingsStore } from '../store/settingsStore';
import { useAuthStore } from '../store/authStore';
import { useIsActiveDevice } from './useIsActiveDevice';
import { getAuthParams } from '../api/subsonic-core';
import { invoke } from '@tauri-apps/api/core';
import { isTauriDesktop } from '../utils/platform';

export interface DiscordActivity {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  position?: number;
  is_playing: boolean;
  cover_url?: string;
}

export function isPublicWebUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
  const lower = url.toLowerCase();
  return !(
    lower.includes('localhost') ||
    lower.includes('127.0.0.1') ||
    lower.includes('::1') ||
    lower.includes('192.168.') ||
    lower.includes('10.') ||
    lower.includes('.local') ||
    lower.includes('.lan')
  );
}

const publicCoverCache = new Map<string, string>();

export async function resolveDiscordCover(track: {
  id: string;
  title: string;
  artist: string;
  album?: string;
  coverArt?: string;
}): Promise<string | undefined> {
  const cacheKey = `${track.artist} - ${track.album || track.title}`.trim().toLowerCase();
  if (publicCoverCache.has(cacheKey)) {
    return publicCoverCache.get(cacheKey);
  }

  // 1. Direct public track coverArt
  if (isPublicWebUrl(track.coverArt)) {
    publicCoverCache.set(cacheKey, track.coverArt!);
    return track.coverArt;
  }

  // 2. Direct public Navidrome server
  const { url, user, token, salt, isAuthenticated } = useAuthStore.getState();
  if (isAuthenticated && url && isPublicWebUrl(url) && user && token && salt) {
    const auth = getAuthParams();
    const coverId = track.coverArt || track.id;
    const directUrl = `${url.replace(/\/$/, '')}/rest/getCoverArt?id=${encodeURIComponent(coverId)}&size=512&${auth}`;
    publicCoverCache.set(cacheKey, directUrl);
    return directUrl;
  }

  // 3. Fallback: Search iTunes for high-res (600x600) cover on Apple global CDN
  const query = `${track.artist} ${track.album || track.title}`.trim();
  if (!query) return undefined;

  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&limit=1`,
      { signal: AbortSignal.timeout(3000) }
    );
    if (res.ok) {
      const data = await res.json();
      const rawArt = data.results?.[0]?.artworkUrl100;
      if (rawArt && typeof rawArt === 'string') {
        const highRes = rawArt.replace(/100x100bb\.(jpg|png)/i, '600x600bb.$1');
        publicCoverCache.set(cacheKey, highRes);
        return highRes;
      }
    }
  } catch {
    // Network timeout or offline
  }

  // 4. Fallback: Search Deezer CDN for cover
  try {
    const res = await fetch(
      `https://api.deezer.com/search?q=${encodeURIComponent(query)}`,
      { signal: AbortSignal.timeout(3000) }
    );
    if (res.ok) {
      const data = await res.json();
      const rawArt = data.data?.[0]?.album?.cover_big || data.data?.[0]?.album?.cover_medium;
      if (rawArt && typeof rawArt === 'string') {
        publicCoverCache.set(cacheKey, rawArt);
        return rawArt;
      }
    }
  } catch {
    // Ignore
  }

  return undefined;
}

export function useDiscordRpc() {
  const currentTrack = usePlayerStore((state) => state.queue[state.currentIndex]);
  const isPlaying = usePlayerStore((state) => state.isPlaying);
  const enableDiscordRpc = useSettingsStore((state) => state.enableDiscordRpc);
  const discordClientId = useSettingsStore((state) => state.discordClientId);
  const isActiveDevice = useIsActiveDevice();
  const duration = useAudioStore((state) => state.duration);
  const isSeeking = useAudioStore((state) => state.isSeeking);

  const lastKeyRef = useRef<string>('');
  const prevIsSeekingRef = useRef<boolean>(false);
  const lastSyncRef = useRef<{ trackId: string; position: number; timestamp: number } | null>(null);

  // 1. Sync enableDiscordRpc toggle with backend
  useEffect(() => {
    if (!isTauriDesktop()) return;
    invoke('set_discord_rpc_enabled', { enabled: enableDiscordRpc }).catch(() => {});
  }, [enableDiscordRpc]);

  // 2. Sync discordClientId with backend
  useEffect(() => {
    if (!isTauriDesktop()) return;
    invoke('set_discord_client_id', { clientId: discordClientId?.trim() || '' }).catch(() => {});
  }, [discordClientId]);

  // 3. Broadcast track, playback, and seek/drift position changes to Discord
  useEffect(() => {
    if (!isTauriDesktop()) return;

    if (!enableDiscordRpc || !currentTrack || !isActiveDevice || !isPlaying) {
      prevIsSeekingRef.current = isSeeking;
      lastSyncRef.current = null;
      if (lastKeyRef.current !== 'cleared') {
        lastKeyRef.current = 'cleared';
        invoke('update_discord_activity', { activity: null }).catch(() => {});
      }
      return;
    }

    if (isSeeking) {
      prevIsSeekingRef.current = true;
      return;
    }

    const seekJustFinished = prevIsSeekingRef.current;
    prevIsSeekingRef.current = false;

    const audioDuration = duration || currentTrack.duration || 0;
    const progress = useAudioStore.getState().progress || 0;
    const currentPosition = Math.max(0, (progress / 100) * audioDuration);

    const cacheKey = `${currentTrack.artist} - ${currentTrack.album || currentTrack.title}`.trim().toLowerCase();
    const initialCover = publicCoverCache.get(cacheKey) || (isPublicWebUrl(currentTrack.coverArt) ? currentTrack.coverArt : undefined);

    const sendActivity = (pos: number, coverUrl?: string) => {
      const safePos = pos >= 0 ? pos : 0;
      const activity: DiscordActivity = {
        title: currentTrack.title || 'Unknown Title',
        artist: currentTrack.artist || 'Unknown Artist',
        album: currentTrack.album || undefined,
        duration: audioDuration > 0 ? audioDuration : undefined,
        position: safePos,
        is_playing: true,
        cover_url: coverUrl,
      };
      lastKeyRef.current = `${currentTrack.id}_true_${Math.round(audioDuration)}_${Math.round(safePos)}_${coverUrl || 'none'}`;
      lastSyncRef.current = {
        trackId: currentTrack.id,
        position: safePos,
        timestamp: Date.now(),
      };
      invoke('update_discord_activity', { activity }).catch(() => {});
    };

    const key = `${currentTrack.id}_${isPlaying}_${Math.round(audioDuration)}_${Math.round(currentPosition)}_${initialCover || 'none'}`;
    if (seekJustFinished || lastKeyRef.current !== key) {
      sendActivity(currentPosition, initialCover);
    }

    // If initial cover is missing, resolve asynchronously in the background
    if (!initialCover) {
      const activeTrackId = currentTrack.id;
      resolveDiscordCover(currentTrack).then((resolvedUrl) => {
        if (!resolvedUrl) return;
        const nowCurrent = usePlayerStore.getState().queue[usePlayerStore.getState().currentIndex];
        const nowPlaying = usePlayerStore.getState().isPlaying;
        if (nowCurrent?.id === activeTrackId && nowPlaying && !useAudioStore.getState().isSeeking) {
          const nowDuration = useAudioStore.getState().duration || nowCurrent.duration || 0;
          const nowProgress = useAudioStore.getState().progress || 0;
          const nowPos = Math.max(0, (nowProgress / 100) * nowDuration);

          const updatedActivity: DiscordActivity = {
            title: nowCurrent.title || 'Unknown Title',
            artist: nowCurrent.artist || 'Unknown Artist',
            album: nowCurrent.album || undefined,
            duration: nowDuration > 0 ? nowDuration : undefined,
            position: nowPos,
            is_playing: true,
            cover_url: resolvedUrl,
          };

          lastKeyRef.current = `${activeTrackId}_true_${Math.round(nowDuration)}_${Math.round(nowPos)}_${resolvedUrl}`;
          lastSyncRef.current = {
            trackId: activeTrackId,
            position: nowPos,
            timestamp: Date.now(),
          };
          invoke('update_discord_activity', { activity: updatedActivity }).catch(() => {});
        }
      }).catch(() => {});
    }

    // Subscribe to audio progress to sync position on noticeable drift (> 2.5s) without tick spam
    const unsubscribe = useAudioStore.subscribe((state, prevState) => {
      if (state.progress === prevState.progress || state.isSeeking) return;
      const activeDuration = state.duration || currentTrack.duration || 0;
      if (activeDuration <= 0) return;

      const lastSync = lastSyncRef.current;
      if (!lastSync || lastSync.trackId !== currentTrack.id) return;

      const actualPos = Math.max(0, (state.progress / 100) * activeDuration);
      const expectedPos = lastSync.position + (Date.now() - lastSync.timestamp) / 1000;

      if (Math.abs(actualPos - expectedPos) > 2.5) {
        const latestCover = publicCoverCache.get(cacheKey) || (isPublicWebUrl(currentTrack.coverArt) ? currentTrack.coverArt : undefined);
        sendActivity(actualPos, latestCover);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [
    currentTrack?.id,
    currentTrack?.title,
    currentTrack?.artist,
    currentTrack?.album,
    currentTrack?.coverArt,
    isPlaying,
    isSeeking,
    enableDiscordRpc,
    isActiveDevice,
    duration,
  ]);
}
