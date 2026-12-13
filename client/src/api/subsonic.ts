export * from './subsonic-core';
export * from './subsonic/tracks';
export * from './subsonic/albums';
export * from './subsonic/social';
export * from './subsonic/playlists';
export * from './subsonic/system';

import { buildUrl, getBaseUrl, getAuthParams, fetchWithRetry } from './subsonic-core';
import { useAuthStore } from '../store/authStore';
import { useSettingsStore } from '../store/settingsStore';
import { getHoladServerUrl } from '../utils/serverConfig';

import { isTauri } from '../utils/platform';
import { getGuestToken } from './guestToken';

export const getDownloadUrl = (id: string) => {
  return `${getBaseUrl()}/rest/download?id=${id}&${getAuthParams()}`;
};

export const getStreamUrl = (id: string, options?: { preloadChunk?: boolean }) => {
  const { isAuthenticated, url } = useAuthStore.getState();
  const { streamingQuality } = useSettingsStore.getState();
  const proxyUrl = getHoladServerUrl();
  const params = getAuthParams();
  const targetServerUrl = url ? url.replace(/\/$/, '') : '';

  let formatParam = 'format=opus&maxBitRate=256';
  if (streamingQuality === 'raw') {
    formatParam = 'format=raw';
  } else if (streamingQuality === 'opus-192') {
    formatParam = 'format=opus&maxBitRate=192';
  } else if (streamingQuality === 'opus-128') {
    formatParam = 'format=opus&maxBitRate=128';
  } else if (streamingQuality === 'mp3-320') {
    formatParam = 'format=mp3&maxBitRate=320';
  } else {
    formatParam = 'format=opus&maxBitRate=256';
  }

  const chunkParam = options?.preloadChunk ? '&preloadChunk=65536' : '';

  if (!isAuthenticated) {
    const guestFormat =
      (typeof window !== 'undefined' && (window as any).__HOLAD_GUEST_STREAM_FORMAT__) || 'raw';
    const guestBitRate =
      (typeof window !== 'undefined' && (window as any).__HOLAD_GUEST_STREAM_BITRATE__) || '';
    let guestFormatParam = `format=${encodeURIComponent(guestFormat)}`;
    if (guestFormat !== 'raw') {
      const br = guestBitRate || (guestFormat === 'opus' ? '256' : '');
      if (br) guestFormatParam += `&maxBitRate=${encodeURIComponent(br)}`;
    }
    const guestToken = getGuestToken();
    const gtParam = guestToken ? `&gt=${encodeURIComponent(guestToken)}` : '';
    return `${proxyUrl}/api/stream/${id}?${guestFormatParam}${chunkParam}${gtParam}`;
  }

  // On native Tauri clients (Desktop or Mobile) or when targetServerUrl is set without a web proxy,
  // stream directly from Subsonic server to avoid WebView proxy/CORS issues or non-existent tauri.localhost streaming endpoints.
  if ((isTauri() || (!proxyUrl || proxyUrl.includes('tauri.localhost'))) && targetServerUrl) {
    return `${targetServerUrl}/rest/stream?id=${id}&${params}&${formatParam}&estimateContentLength=true`;
  }

  return `${proxyUrl}/api/stream/${id}?serverUrl=${encodeURIComponent(targetServerUrl)}&${params}&${formatParam}&estimateContentLength=true${chunkParam}`;
};

// Moved to social.ts

/**
 * @deprecated Holad uses SSOT PlaybackState API instead of Subsonic getPlayQueue
 */
export const getPlayQueue = async () => {
  return null;
};

/**
 * @deprecated Holad uses SSOT PlaybackState API instead of Subsonic savePlayQueue
 */
export const savePlayQueue = async (_trackIds: string[], _currentId: string, _positionMillis: number, _useKeepalive = false) => {
  return;
};

export const getArtists = async () => {
  const url = buildUrl('getArtists');
  const res = await fetchWithRetry(url);
  const data = await res.json();
  const index = data['subsonic-response']?.artists?.index || [];
  const artists: any[] = [];
  index.forEach((group: any) => {
    if (group.artist) {
      artists.push(...group.artist);
    }
  });
  return artists; // array of { id, name, ... }
};

export const getArtist = async (id: string) => {
  const url = buildUrl('getArtist', { id });
  const res = await fetchWithRetry(url);
  const data = await res.json();
  return data['subsonic-response']?.artist;
};

export const getTopSongs = async (artist: string, count: number = 1000, artistId?: string): Promise<any[]> => {
  const params: Record<string, string> = { count: count.toString() };
  if (artist) params.artist = artist;
  if (artistId) params.id = artistId;
  const url = buildUrl('getTopSongs', params);
  try {
    const response = await fetchWithRetry(url);
    const data = await response.json();
    return data['subsonic-response']?.topSongs?.song || [];
  } catch (error) {
    console.error("Error fetching top songs", error);
    return [];
  }
};

export const getSimilarSongs = async (id: string, count: number = 50): Promise<any[]> => {
  const url = buildUrl('getSimilarSongs2', { id, count: count.toString() });
  try {
    const response = await fetchWithRetry(url);
    const data = await response.json();
    return data['subsonic-response']?.similarSongs2?.song || [];
  } catch (error) {
    console.error("Error fetching similar songs", error);
    return [];
  }
};

export const getLyrics = async (artist: string, title: string): Promise<string | null> => {
  const url = buildUrl('getLyrics', { artist, title });
  try {
    const response = await fetchWithRetry(url);
    const data = await response.json();
    return data['subsonic-response']?.lyrics?.value || null;
  } catch (error) {
    console.error("Error fetching lyrics", error);
    return null;
  }
};

export const getLyricsBySongId = async (id: string): Promise<any> => {
  const url = buildUrl('getLyricsBySongId', { id });
  try {
    const response = await fetchWithRetry(url);
    const data = await response.json();
    return data['subsonic-response']?.lyricsList?.structuredLyrics?.[0]?.line || null;
  } catch (error) {
    console.error("Error fetching structured lyrics", error);
    return null;
  }
};

export const getArtistInfo = async (id: string) => {
  const url = buildUrl('getArtistInfo2', { id });
  const res = await fetchWithRetry(url);
  const data = await res.json();
  return data['subsonic-response']?.artistInfo2;
};
