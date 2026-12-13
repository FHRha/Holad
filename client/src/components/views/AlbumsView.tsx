import { useEffect, useState, useRef } from 'react';
import { fetchAlbums } from '../../api/subsonic';
import { fetchLibraryAlbums } from '../../api/library';
import { useTranslation } from 'react-i18next';
import AlbumCard from '../common/AlbumCard';
import AlbumRow from '../common/AlbumRow';
import { useNavigate, useLocation } from 'react-router-dom';
import { useUIStore } from '../../store/uiStore';
import { usePlayerStore } from '../../store/playerStore';
import { useDownloadStore, isItemDownloaded, getDownloadedAlbums } from '../../store/downloadStore';
import { useContextMenuStore } from '../../store/contextMenuStore';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';
import { VirtuosoGrid } from 'react-virtuoso';
import { CardGridSkeleton, Skeleton } from '../common/Skeleton';
import {
  getLibraryCacheEpoch,
  subscribeLibraryInvalidation,
} from '../../utils/libraryCache';

interface AlbumsViewCache {
  epoch: number;
  albums: any[];
  hasMore: boolean;
}

let cachedAlbumsData: AlbumsViewCache | null = null;

function getValidAlbumsCache(): AlbumsViewCache | null {
  if (cachedAlbumsData && cachedAlbumsData.epoch === getLibraryCacheEpoch()) {
    return cachedAlbumsData;
  }
  cachedAlbumsData = null;
  return null;
}

export default function AlbumsView({ viewMode = 'grid' }: { viewMode?: 'grid' | 'list' }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isInsideLibrary = useLocation().pathname.startsWith('/library');
  const activeFilter = useUIStore(s => s.activeFilter);
  const role = usePlayerStore(state => state.role);
  const { isOffline } = useNetworkStatus();
  const downloads = useDownloadStore(state => state.downloads);
  const { openMenu } = useContextMenuStore();
  const initialCache = getValidAlbumsCache();
  const [albums, setAlbums] = useState<any[]>(() => initialCache?.albums || []);
  const [loading, setLoading] = useState(() => !initialCache);

  const [hasMore, setHasMore] = useState(() => initialCache ? initialCache.hasMore : true);
  const [loadingMore, setLoadingMore] = useState(false);
  const virtuosoRef = useRef<any>(null);
  const loadInitialRef = useRef<((isBackground?: boolean) => Promise<void>) | null>(null);
  const prevOfflineRef = useRef(isOffline);

  useEffect(() => {
    let isMounted = true;
    const loadInitial = async (isBackground = false) => {
      if (!isBackground && !getValidAlbumsCache()) {
        setLoading(true);
      }
      try {
        const currentEpoch = getLibraryCacheEpoch();
        let incoming: any[] = [];
        try {
          const libRes = await fetchLibraryAlbums({ limit: 50, offset: 0 }, 5000);
          if (libRes && Array.isArray(libRes.albums) && libRes.albums.length > 0) {
            incoming = libRes.albums;
          }
        } catch (libErr) {
          console.warn('[AlbumsView] Library cache unavailable, falling back to Subsonic API:', libErr);
        }

        if (incoming.length === 0) {
          const data = await fetchAlbums(0, 50);
          incoming = data || [];
        }
        if (!isMounted) return;
        setAlbums(incoming);
        const more = incoming.length >= 50;
        setHasMore(more);
        cachedAlbumsData = {
          epoch: currentEpoch,
          albums: incoming,
          hasMore: more,
        };
      } catch (err) {
        console.error('Failed to fetch albums, falling back to downloaded albums:', err);
        if (!isMounted) return;
        const downloaded = getDownloadedAlbums().map(d => ({
          id: d.id,
          name: d.name,
          title: d.name,
          artist: d.artist || 'Unknown Artist',
          coverArt: d.localCoverArtUri || d.coverArt || d.id,
          songCount: d.totalTrackCount || d.completedTrackCount || 0
        }));
        setAlbums(downloaded);
        setHasMore(false);
      } finally {
        if (isMounted) setLoading(false);
      }
    };
    loadInitialRef.current = loadInitial;
    loadInitial(false);
    const unsubscribe = subscribeLibraryInvalidation(() => {
      if (isMounted) {
        void loadInitial(true);
      }
    });
    return () => {
      isMounted = false;
      loadInitialRef.current = null;
      unsubscribe();
    };
  }, [role]);

  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = isOffline;
    if (wasOffline && !isOffline && (albums.length === 0 || !hasMore)) {
      cachedAlbumsData = null;
      void loadInitialRef.current?.(albums.length > 0);
    }
  }, [isOffline]);

  const loadMoreAlbums = async () => {
    if (loadingMore || !hasMore || loading) return;
    setLoadingMore(true);
    try {
      let incomingData: any[] = [];
      try {
        const libRes = await fetchLibraryAlbums({ limit: 50, offset: albums.length });
        if (libRes && Array.isArray(libRes.albums) && libRes.albums.length > 0) {
          incomingData = libRes.albums;
        }
      } catch {
        // Fallback
      }

      if (incomingData.length === 0) {
        incomingData = (await fetchAlbums(albums.length, 50)) || [];
      }

      if (incomingData.length < 50) setHasMore(false);
      setAlbums(prev => {
        const existingIds = new Set(prev.map(a => a.id));
        const incoming = incomingData.filter((a: any) => !existingIds.has(a.id));
        const combined = [...prev, ...incoming];
        if (cachedAlbumsData) {
          cachedAlbumsData.albums = combined;
          cachedAlbumsData.hasMore = incomingData.length >= 50;
        }
        return combined;
      });
    } catch (err) {
      console.error('Failed to load more albums:', err);
    } finally {
      setLoadingMore(false);
    }
  };

  const topPaddingClass = isInsideLibrary ? 'pt-4' : 'pt-[calc(1rem+var(--safe-area-inset-top))] md:pt-4';

  if (loading) {
    return (
      <div className="flex-1 overflow-hidden flex flex-col bg-transparent relative">
        <div className={`px-4 ${topPaddingClass} md:px-8 shrink-0`}>
          <Skeleton className="h-8 w-40 mb-8 hidden md:block" />
        </div>
        <div className="flex-1 overflow-y-auto px-4 md:px-8 pb-[calc(5rem+var(--safe-area-inset-bottom))] md:pb-8 hide-scrollbar">
          <CardGridSkeleton count={12} viewMode={viewMode} withAlphabetBar />
        </div>
      </div>
    );
  }

  const finalAlbums = (() => {
    let result = albums;
    if (activeFilter === 'Favorites') {
      result = albums.filter(a => a.userRating && a.userRating >= 4);
    } else if (activeFilter === 'Downloaded' || activeFilter === 'Offline' || isOffline) {
      result = albums.filter(a => isItemDownloaded(downloads, a.id, a.id, a));
    }
    return result;
  })();

  // Generate unique first letters for the scrollbar
  const letters = Array.from(new Set(finalAlbums.map(a => {
    const title = a.name || a.title || '';
    const firstChar = title.charAt(0).toUpperCase();
    return /[A-ZА-Я]/.test(firstChar) ? firstChar : '#';
  }))).sort();


  const scrollToLetter = (letter: string) => {
    const index = finalAlbums.findIndex(a => {
      const firstChar = (a.name || a.title || '').charAt(0).toUpperCase();
      const l = /[A-ZА-Я]/.test(firstChar) ? firstChar : '#';
      return l === letter;
    });
    if (index !== -1 && virtuosoRef.current) {
      virtuosoRef.current.scrollToIndex({ index, behavior: 'smooth', align: 'start' });
    }
  };

  return (
    <div className="flex-1 overflow-hidden flex flex-col bg-transparent relative">
      <div className={`px-4 ${topPaddingClass} md:px-8 shrink-0`}>
        <h1 className="text-2xl font-bold mb-8 text-foreground hidden md:block">{t('views.albums')}</h1>
      </div>
      
      <div className="flex-1 overflow-hidden px-4 md:px-8 md:pb-8">
        <VirtuosoGrid
          ref={virtuosoRef}
          data={finalAlbums}
          computeItemKey={(index) => finalAlbums[index]?.id || index}
          endReached={loadMoreAlbums}
          className="h-full custom-scrollbar"
          listClassName={
            viewMode === 'grid' 
              ? "grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 md:gap-6 pr-6 md:pr-0 pb-[calc(5rem+var(--safe-area-inset-bottom))] md:pb-0"
              : "flex flex-col gap-4 pr-6 md:pr-0 pb-[calc(5rem+var(--safe-area-inset-bottom))] md:pb-0"
          }
          itemContent={(index: number, album: any) => {
            const firstChar = (album.name || album.title || '').charAt(0).toUpperCase();
          const letter = /[A-ZА-Я]/.test(firstChar) ? firstChar : '#';
          const prevFirstChar = index > 0 ? (finalAlbums[index-1].name || finalAlbums[index-1].title || '').charAt(0).toUpperCase() : '';
          const prevLetter = /[A-ZА-Я]/.test(prevFirstChar) ? prevFirstChar : '#';
          const isFirstOfLetter = index === 0 || letter !== prevLetter;

          if (viewMode === 'list') {
            return (
              <AlbumRow
                key={album.id}
                album={album}
                id={isFirstOfLetter ? `letter-${letter}` : undefined}
                className="scroll-mt-24 w-full"
                onClick={() => navigate(`/album/${album.id}`)}
                onLongPress={(e: any) => {
                  e.preventDefault?.();
                  openMenu(e.clientX, e.clientY, album, 'album');
                }}
              />
            );
          }

          return (
            <div key={album.id} id={isFirstOfLetter ? `letter-${letter}` : undefined} className="scroll-mt-24 w-full">
              <AlbumCard album={album} />
            </div>
          );
        }}
      />
      </div>

      <div className="md:hidden fixed right-0 top-[220px] bottom-[180px] w-6 flex flex-col items-center justify-between z-20 pointer-events-none">
        <div className="flex flex-col items-center gap-1 my-auto pointer-events-auto h-full overflow-y-auto hide-scrollbar py-2">
          {letters.map((letter, idx) => (
            <button 
              key={idx} 
              onClick={() => scrollToLetter(letter)}
              className="text-[10px] font-bold text-primary hover:scale-125 transition-transform py-0.5"
            >
              {letter}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
