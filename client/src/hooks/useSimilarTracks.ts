import { useState, useEffect } from 'react';
import { getSimilarSongs, getCoverArtUrl } from '../api/subsonic';
import type { Track } from '../store/playerStore';
import { useAuthStore } from '../store/authStore';

export function useSimilarTracks(trackId: string | undefined) {
  const isAuthenticated = useAuthStore(s => s.isAuthenticated);
  const [similarTracks, setSimilarTracks] = useState<Track[]>([]);

  useEffect(() => {
    if (trackId && isAuthenticated) {
      getSimilarSongs(trackId).then(songs => {
        const mapped = songs.map(t => ({
          id: t.id,
          title: t.title,
          artist: t.artist,
          album: t.album,
          albumId: t.albumId,
          artistId: t.artistId,
          coverArt: getCoverArtUrl(t.coverArt || t.id, 300),
          duration: t.duration,
          bitRate: t.bitRate,
          suffix: t.suffix
        }));
        setSimilarTracks(mapped);
      });
    } else {
      setSimilarTracks([]);
    }
  }, [trackId, isAuthenticated]);

  return { similarTracks };
}
