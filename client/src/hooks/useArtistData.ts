import { useState, useEffect } from 'react';
import { getArtist, getTopSongs, getArtistInfo, getCoverArtUrl, searchAll, getAlbum } from '../api/subsonic';
import { getExternalArtistStats } from '../api/externalApi';
import { usePlayerStore } from '../store/playerStore';
import type { Track } from '../store/playerStore';
import { splitArtists } from '../components/common/ArtistLinks';
import { subscribeLibraryInvalidation } from '../utils/libraryCache';

const MAX_RADIO_ALBUMS = 20;

function isTrackByArtist(
  song: any,
  artistId: string,
  artistName?: string,
  albumArtistId?: string
): boolean {
  if (!song) return false;
  if (song.artistId === artistId) return true;

  const normalizedTarget = artistName?.trim().toLowerCase();
  if (normalizedTarget && typeof song.artist === 'string') {
    const normalizedSongArtist = song.artist.trim().toLowerCase();
    if (normalizedSongArtist === normalizedTarget) return true;
    const contributors = splitArtists(song.artist);
    if (contributors.some(part => part.toLowerCase() === normalizedTarget)) {
      return true;
    }
  }

  if (albumArtistId === artistId && !song.artistId) {
    return true;
  }

  return false;
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function useArtistData(id: string | undefined) {
  const { setQueueAndPlay } = usePlayerStore();

  const [artist, setArtist] = useState<any>(null);
  const [artistInfo, setArtistInfo] = useState<any>(null);
  const [externalStats, setExternalStats] = useState<any>(null);
  const [topSongs, setTopSongs] = useState<Track[]>([]);
  const [loading, setLoading] = useState(true);
  const [tracksLoading, setTracksLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  // Extract ID from slug like "Oxxxymiron-12345"
  const actualId = id ? id.split('-').pop() : '';

  useEffect(() => {
    return subscribeLibraryInvalidation(() => {
      setRefreshTick(tick => tick + 1);
    });
  }, []);

  useEffect(() => {
    if (!actualId) return;
    let cancelled = false;
    setLoading(true);
    setTracksLoading(true);
    setTopSongs([]);

    Promise.all([
      getArtist(actualId),
      getArtistInfo(actualId).catch(() => null), // If fails, ignore
    ])
      .then(([artistData, infoData]) => {
        if (cancelled) return;
        setArtist(artistData);
        setArtistInfo(infoData);
        // Render artist header & albums immediately instead of waiting for top songs
        setLoading(false);

        // Fetch top songs and external stats in background after artist info resolves
        if (artistData?.name) {
          getExternalArtistStats(artistData.name)
            .then(stats => {
              if (cancelled) return;
              if (stats && stats.data) {
                stats.data.image = getCoverArtUrl(artistData.coverArt || artistData.id, 600);
              }
              setExternalStats(stats);
            })
            .catch(() => {});

          Promise.all([
            getTopSongs(artistData.name, 1000, artistData.id).catch(() => []),
            searchAll(artistData.name, 1000).catch(() => ({ song: [] })),
          ])
            .then(([topRes, searchRes]) => {
              if (cancelled) return;

              const searchSongs = (searchRes.song || []).filter((s: any) =>
                s.artist?.toLowerCase().includes(artistData.name.toLowerCase())
              );

              // Combine and deduplicate explicitly to keep topRes intact and first
              const uniqueSongs: any[] = [];
              const seenIds = new Set();

              for (const s of topRes) {
                if (!seenIds.has(s.id)) {
                  seenIds.add(s.id);
                  uniqueSongs.push(s);
                }
              }

              for (const s of searchSongs) {
                if (!seenIds.has(s.id)) {
                  seenIds.add(s.id);
                  uniqueSongs.push(s);
                }
              }

              const tracksForQueue: Track[] = uniqueSongs.map((s: any) => ({
                id: s.id,
                title: s.title,
                artist: s.artist,
                album: s.album,
                albumId: s.albumId,
                artistId: s.artistId || artistData.id,
                coverArt: getCoverArtUrl(s.coverArt || s.albumId || s.id, 300),
                duration: s.duration,
                userRating: s.userRating,
                bitRate: s.bitRate,
                suffix: s.suffix,
                year: s.year,
              }));

              setTopSongs(tracksForQueue);
            })
            .finally(() => {
              if (!cancelled) {
                setTracksLoading(false);
              }
            });
        } else {
          setTracksLoading(false);
        }
      })
      .catch(err => {
        console.error(err);
        if (!cancelled) {
          setLoading(false);
          setTracksLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [actualId, refreshTick]);

  const handlePlayArtist = () => {
    if (topSongs.length > 0) {
      setQueueAndPlay(topSongs, 0);
    }
  };

  const handleShuffleArtist = () => {
    if (topSongs.length > 0) {
      const shuffled = [...topSongs].sort(() => Math.random() - 0.5);
      setQueueAndPlay(shuffled, 0);
    }
  };

  const handlePlaySong = (index: number) => {
    setQueueAndPlay(topSongs, index);
  };

  const handlePlayRadio = async () => {
    if (!artist?.id) return;
    try {
      const albumsToFetch = Array.isArray(artist.album)
        ? artist.album.slice(0, MAX_RADIO_ALBUMS)
        : [];

      const albumResults = await Promise.all(
        albumsToFetch.map((album: any) =>
          getAlbum(album.id)
            .then(songs => ({
              songs: Array.isArray(songs) ? songs : [],
              albumArtistId: album.artistId as string | undefined,
            }))
            .catch(() => ({
              songs: [],
              albumArtistId: album.artistId as string | undefined,
            }))
        )
      );

      const candidateSongs: any[] = [];
      for (const s of topSongs) {
        if (isTrackByArtist(s, artist.id, artist.name)) {
          candidateSongs.push(s);
        }
      }
      for (const { songs, albumArtistId } of albumResults) {
        for (const s of songs) {
          if (isTrackByArtist(s, artist.id, artist.name, albumArtistId)) {
            candidateSongs.push(s);
          }
        }
      }

      const uniqueMap = new Map<string, any>();
      for (const s of candidateSongs) {
        if (s?.id && !uniqueMap.has(s.id)) {
          uniqueMap.set(s.id, s);
        }
      }

      const shuffledRadio = shuffleArray(Array.from(uniqueMap.values()));

      const tracksForQueue: Track[] = shuffledRadio.map((s: any) => ({
        id: s.id,
        title: s.title,
        artist: s.artist,
        album: s.album,
        albumId: s.albumId,
        artistId: s.artistId || artist.id,
        coverArt: getCoverArtUrl(s.coverArt || s.albumId || s.id, 300),
        duration: s.duration,
        userRating: s.userRating,
        bitRate: s.bitRate,
        suffix: s.suffix,
        year: s.year,
      }));

      if (tracksForQueue.length > 0) {
        setQueueAndPlay(tracksForQueue, 0);
      }
    } catch (err) {
      console.error('Radio error', err);
    }
  };

  return {
    artist,
    artistInfo,
    externalStats,
    topSongs,
    loading,
    tracksLoading,
    handlePlayArtist,
    handleShuffleArtist,
    handlePlaySong,
    handlePlayRadio,
  };
}
