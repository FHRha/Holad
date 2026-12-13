import { useState, useEffect, useCallback, useRef } from 'react';
import { getAlbumFull, getCoverArtUrl, starItem, unstarItem, setItemRating, getSimilarSongs } from '../api/subsonic';
import { usePlayerStore } from '../store/playerStore';
import { extractDominantColor } from '../utils/colorExtractor';
import { useSettingsStore } from '../store/settingsStore';
import { useDownloadStore } from '../store/downloadStore';
import { useNetworkStatus } from './useNetworkStatus';
import { subscribeLibraryInvalidation } from '../utils/libraryCache';
import { toast } from 'sonner';
import i18n from '../i18n';

export function useAlbumData(id: string | undefined, observerTarget: React.RefObject<HTMLDivElement | null>) {
  const [album, setAlbum] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(id));
  const [error, setError] = useState<string | null>(null);
  const [dominantColor, setDominantColor] = useState<string>('#181818');
  const [visibleCount, setVisibleCount] = useState(50);
  const [isAddedToQueue, setIsAddedToQueue] = useState(false);
  const [isRadioLoading, setIsRadioLoading] = useState(false);

  const { isOffline } = useNetworkStatus();
  const albumRef = useRef<any>(null);
  const requestIdRef = useRef(0);
  const prevOfflineRef = useRef(isOffline);
  
  const { setQueueAndPlay, playNext, addToQueue, likedAlbumIds, toggleAlbumLike, setIsProcessing } = usePlayerStore();

  const loadAlbum = useCallback(async () => {
    if (!id) {
      setLoading(false);
      return;
    }
    const reqId = ++requestIdRef.current;
    if (!albumRef.current) {
      setLoading(true);
    }
    setError(null);

    const tryDownloadFallback = () => {
      const { downloads } = useDownloadStore.getState();
      const downloadedAlbum = downloads[id];
      if (!downloadedAlbum) return null;
      const childTracks = Object.values(downloads).filter(
        d => d.type === 'track' && (d.albumId === id || d.album === downloadedAlbum.name)
      );
      return {
        id: downloadedAlbum.id,
        name: downloadedAlbum.name,
        title: downloadedAlbum.name,
        artist: downloadedAlbum.artist || 'Unknown Artist',
        coverArt: downloadedAlbum.localCoverArtUri || downloadedAlbum.coverArt,
        songCount: childTracks.length,
        duration: childTracks.reduce((acc, t) => acc + (t.duration || 0), 0),
        song: childTracks.map(t => ({
          id: t.id,
          title: t.name,
          artist: t.artist || downloadedAlbum.artist,
          album: downloadedAlbum.name,
          albumId: id,
          coverArt: t.localCoverArtUri || downloadedAlbum.localCoverArtUri || t.coverArt,
          duration: t.duration || 0,
          bitRate: (t as any).bitRate,
          suffix: (t as any).suffix,
          year: (t as any).year || (downloadedAlbum as any).year
        }))
      };
    };

    try {
      const data = await getAlbumFull(id);
      if (requestIdRef.current !== reqId) return;
      if (data) {
        albumRef.current = data;
        setAlbum(data);
        setError(null);
        const coverUrl = getCoverArtUrl(data.coverArt || data.id, 600);
        extractDominantColor(coverUrl).then(color => {
          if (requestIdRef.current === reqId) {
            setDominantColor(color);
          }
        });
      } else {
        const fallback = tryDownloadFallback();
        if (fallback) {
          albumRef.current = fallback;
          setAlbum(fallback);
          setError(null);
        } else if (!albumRef.current) {
          setError(i18n.t('views.album_load_error', 'Не удалось загрузить альбом'));
        }
      }
    } catch (err: any) {
      if (requestIdRef.current !== reqId) return;
      console.error('Failed to fetch full album online, falling back to download store:', err);
      const fallback = tryDownloadFallback();
      if (fallback) {
        albumRef.current = fallback;
        setAlbum(fallback);
        setError(null);
      } else if (!albumRef.current) {
        setError(err?.message || i18n.t('views.album_load_error', 'Не удалось загрузить альбом'));
      }
    } finally {
      if (requestIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [id]);

  useEffect(() => {
    albumRef.current = null;
    setAlbum(null);
    setError(null);
    setLoading(Boolean(id));
    void loadAlbum();
    return () => {
      requestIdRef.current += 1;
    };
  }, [id, loadAlbum]);

  useEffect(() => {
    if (!id) return;
    return subscribeLibraryInvalidation(() => {
      void loadAlbum();
    });
  }, [id, loadAlbum]);

  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = isOffline;
    if (wasOffline && !isOffline && id) {
      void loadAlbum();
    }
  }, [isOffline, id, loadAlbum]);

  useEffect(() => {
    if (!album) return;
    const handleRatingUpdate = (e: any) => {
      if (e.detail.id === album.id) {
        setAlbum((prev: any) => ({ ...prev, userRating: e.detail.rating }));
      }
    };
    window.addEventListener('rating-updated', handleRatingUpdate);
    return () => window.removeEventListener('rating-updated', handleRatingUpdate);
  }, [album]);

  useEffect(() => {
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0].isIntersecting && album?.song && visibleCount < album.song.length) {
          setVisibleCount(prev => prev + 50);
        }
      },
      { threshold: 0.1, rootMargin: '200px' }
    );

    if (observerTarget.current) {
      observer.observe(observerTarget.current);
    }

    return () => observer.disconnect();
  }, [album, visibleCount, observerTarget]);

  const isLiked = album ? likedAlbumIds.includes(album.id) : false;

  const getMappedTracks = () => {
    if (!album || !album.song) return [];
    return album.song.map((t: any) => ({
      id: t.id,
      title: t.title,
      artist: t.artist || album.artist,
      album: album.name,
      albumId: album.id,
      artistId: t.artistId || album.artistId,
      coverArt: getCoverArtUrl(album.coverArt || t.coverArt || t.id, 300),
      duration: t.duration,
      userRating: t.userRating,
      bitRate: t.bitRate,
      suffix: t.suffix,
      year: t.year || album.year
    }));
  };

  const handlePlayAll = () => {
    const tracks = getMappedTracks();
    if (tracks.length === 0) return;
    setQueueAndPlay(tracks, 0);
  };

  const handlePlayNext = () => {
    const tracks = getMappedTracks();
    if (tracks.length === 0) return;
    playNext(tracks);
  };

  const handleAddToEnd = () => {
    const tracks = getMappedTracks();
    if (tracks.length === 0) return;
    addToQueue(tracks);
    setIsAddedToQueue(true);
    setTimeout(() => setIsAddedToQueue(false), 2000);
  };

  const handlePlaySong = (index: number) => {
    const tracks = getMappedTracks();
    if (tracks.length === 0) return;
    const action = useSettingsStore.getState().clickAction;
    
    if (action === 'play_next') {
      playNext([tracks[index]]);
    } else {
      setQueueAndPlay(tracks, index);
    }
  };

  const handleLike = () => {
    if (!album) return;
    toggleAlbumLike(album.id);
    if (isLiked) unstarItem(album.id, true);
    else starItem(album.id, true);
  };

  const handleRate = (val: number) => {
    if (!album) return;
    const newRating = album.userRating === val ? 0 : val;
    setAlbum({ ...album, userRating: newRating });
    setItemRating(album.id, newRating);
  };

  const handleAlbumRadio = async () => {
    if (!album) return;
    setIsRadioLoading(true);
    setIsProcessing(true);
    try {
      const albumTracks = getMappedTracks();
      const tracksData = await getSimilarSongs(album.id);
      
      let mapped: any[] = [];
      if (tracksData && tracksData.length > 0) {
        mapped = tracksData.map((t: any) => ({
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
      }
      
      const combined = [...albumTracks, ...mapped];
      if (combined.length > 0) {
        setQueueAndPlay(combined, 0);
      } else {
        toast.error(i18n.t('views.radio_no_tracks'));
      }
    } catch (e) {
      console.error(e);
      toast.error(i18n.t('views.radio_error'));
    } finally {
      setIsRadioLoading(false);
      setIsProcessing(false);
    }
  };

  return {
    album,
    loading,
    error,
    retry: loadAlbum,
    dominantColor,
    visibleCount,
    isLiked,
    isAddedToQueue,
    isRadioLoading,
    handlePlayAll,
    handlePlayNext,
    handleAddToEnd,
    handleLike,
    handleRate,
    handlePlaySong,
    handleAlbumRadio
  };
}
