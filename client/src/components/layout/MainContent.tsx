import { useEffect, useState, useMemo, useRef } from 'react';
import { fetchAlbums, getGenres, fetchFrequentAlbums, fetchRandomTracks } from '../../api/subsonic';
import AlbumCarousel from './AlbumCarousel';
import GenreCarousel from './GenreCarousel';
import TrackCarousel from './TrackCarousel';
import MobileMainContent from './MobileMainContent';
import { HomeSectionSkeleton, Skeleton } from '../common/Skeleton';
import { useTranslation } from 'react-i18next';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';
import { useUIStore } from '../../store/uiStore';
import { getDownloadedAlbums, getOfflineTracks } from '../../store/downloadStore';
import { isMobileDevice } from '../../App';
import {
  getLibraryCacheEpoch,
  subscribeLibraryInvalidation,
  initLibraryAutoRefresh,
} from '../../utils/libraryCache';

interface MainContentCache {
  epoch: number;
  albums: any[];
  randomAlbums: any[];
  recentTracks: any[];
  frequentAlbums: any[];
  genres: any[];
}

let cachedMainContent: MainContentCache | null = null;

function getValidMainContentCache(): MainContentCache | null {
  if (cachedMainContent && cachedMainContent.epoch === getLibraryCacheEpoch()) {
    return cachedMainContent;
  }
  cachedMainContent = null;
  return null;
}

function shuffleList<T>(arr: T[]): T[] {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export default function MainContent() {
  const { t } = useTranslation();
  const initialCache = getValidMainContentCache();
  const [albums, setAlbums] = useState<any[]>(() => initialCache?.albums || []);
  const [randomAlbums, setRandomAlbums] = useState<any[]>(() => initialCache?.randomAlbums || []);
  const [recentTracks, setRecentTracks] = useState<any[]>(() => initialCache?.recentTracks || []);
  const [frequentAlbums, setFrequentAlbums] = useState<any[]>(() => initialCache?.frequentAlbums || []);
  const [genres, setGenres] = useState<any[]>(() => initialCache?.genres || []);
  const [albumsSettled, setAlbumsSettled] = useState(() => Boolean(initialCache));
  const [recentSettled, setRecentSettled] = useState(() => Boolean(initialCache));
  const [genresSettled, setGenresSettled] = useState(() => Boolean(initialCache));
  const [isMobile, setIsMobile] = useState(isMobileDevice);
  const mountedRef = useRef(true);

  useEffect(() => {
    const handleResize = () => setIsMobile(isMobileDevice());
    handleResize();

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);

    let mql: MediaQueryList | null = null;
    if (typeof window.matchMedia === 'function') {
      try {
        mql = window.matchMedia('(max-width: 768px)');
        if (mql.addEventListener) {
          mql.addEventListener('change', handleResize);
        } else if ((mql as any).addListener) {
          (mql as any).addListener(handleResize);
        }
      } catch {}
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
      if (mql) {
        if (mql.removeEventListener) {
          mql.removeEventListener('change', handleResize);
        } else if ((mql as any).removeListener) {
          (mql as any).removeListener(handleResize);
        }
      }
    };
  }, []);

  const { isOffline } = useNetworkStatus();
  const { activeFilter } = useUIStore();
  const isOfflineRef = useRef(isOffline);
  isOfflineRef.current = isOffline;
  const prevOfflineRef = useRef(isOffline);

  const isOfflineMode = isOffline || activeFilter === 'Downloaded' || activeFilter === 'Offline';

  const displayAlbums = useMemo(() => {
    if (isOfflineMode) {
      return getDownloadedAlbums();
    }
    return albums;
  }, [albums, isOfflineMode]);

  const displayGenres = useMemo(() => {
    if (isOfflineMode) {
      const offline = getOfflineTracks();
      return genres.filter(g => 
        offline.some(t => t.genre?.toLowerCase() === g.value.toLowerCase())
      );
    }
    return genres;
  }, [genres, isOfflineMode]);

  const offlineTracks = useMemo(() => {
    if (isOfflineMode) {
      return getOfflineTracks().sort(() => Math.random() - 0.5);
    }
    return [];
  }, [isOfflineMode]);

  const loadContent = () => {
    if (isOfflineRef.current) {
      setAlbumsSettled(true);
      setRecentSettled(true);
      setGenresSettled(true);
      return;
    }

    const currentEpoch = getLibraryCacheEpoch();
    const isCacheValidForCurrentEpoch = cachedMainContent?.epoch === currentEpoch;

    const updateCache = (patch: Partial<MainContentCache>) => {
      const baseCache =
        cachedMainContent && cachedMainContent.epoch === currentEpoch
          ? cachedMainContent
          : null;
      cachedMainContent = {
        epoch: currentEpoch,
        albums: patch.albums ?? baseCache?.albums ?? [],
        randomAlbums: patch.randomAlbums ?? baseCache?.randomAlbums ?? [],
        recentTracks: patch.recentTracks ?? baseCache?.recentTracks ?? [],
        frequentAlbums: patch.frequentAlbums ?? baseCache?.frequentAlbums ?? [],
        genres: patch.genres ?? baseCache?.genres ?? [],
      };
    };

    // Load each section independently so slow endpoints (like frequent size=500) never block the whole Home view
    fetchAlbums()
      .then((albumData) => {
        if (!mountedRef.current) return;
        const newAlbums = albumData || [];
        const cachedRandom =
          isCacheValidForCurrentEpoch && cachedMainContent?.epoch === currentEpoch
            ? cachedMainContent.randomAlbums
            : null;
        const newRandom = cachedRandom?.length ? cachedRandom : shuffleList(newAlbums);
        setAlbums(newAlbums);
        setRandomAlbums(newRandom);
        updateCache({ albums: newAlbums, randomAlbums: newRandom });
      })
      .catch((e) => console.error(e))
      .finally(() => {
        if (mountedRef.current) setAlbumsSettled(true);
      });

    fetchRandomTracks(15)
      .then((recentData) => {
        if (!mountedRef.current) return;
        const newRecent = recentData || [];
        setRecentTracks(newRecent);
        updateCache({ recentTracks: newRecent });
      })
      .catch((e) => console.error(e))
      .finally(() => {
        if (mountedRef.current) setRecentSettled(true);
      });

    fetchFrequentAlbums()
      .then((frequentData) => {
        if (!mountedRef.current) return;
        const newFrequent = frequentData || [];
        setFrequentAlbums(newFrequent);
        updateCache({ frequentAlbums: newFrequent });
      })
      .catch((e) => console.error(e));

    getGenres()
      .then((genreData) => {
        if (!mountedRef.current) return;
        const newGenres = (genreData || []).slice(0, 15);
        setGenres(newGenres);
        updateCache({ genres: newGenres });
      })
      .catch((e) => console.error(e))
      .finally(() => {
        if (mountedRef.current) setGenresSettled(true);
      });
  };

  useEffect(() => {
    mountedRef.current = true;
    initLibraryAutoRefresh();
    loadContent();
    const settleFallbackTimer = setTimeout(() => {
      if (mountedRef.current) {
        setAlbumsSettled(true);
        setRecentSettled(true);
        setGenresSettled(true);
      }
    }, 2500);
    const unsubscribe = subscribeLibraryInvalidation(() => {
      if (mountedRef.current) {
        cachedMainContent = null;
        loadContent();
      }
    });
    return () => {
      mountedRef.current = false;
      clearTimeout(settleFallbackTimer);
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = isOffline;
    if (wasOffline && !isOffline && (albums.length === 0 || recentTracks.length === 0 || genres.length === 0)) {
      cachedMainContent = null;
      loadContent();
    }
  }, [isOffline]);

  // On mobile UA, Android WebView, or screen <= 768px, always render MobileMainContent
  const effectiveIsMobile = isMobile || isMobileDevice();

  const hasInitialContent = isOfflineMode
    ? true
    : effectiveIsMobile
      ? (albums.length > 0 || recentTracks.length > 0 || (albumsSettled && recentSettled))
      : (displayAlbums.length > 0 || albumsSettled);

  if (!hasInitialContent) {
    return <HomeSectionSkeleton isMobile={effectiveIsMobile} />;
  }

  if (effectiveIsMobile) {
    return <MobileMainContent albums={albums} recentTracks={recentTracks} frequentAlbums={frequentAlbums} genres={genres} />;
  }

  return (
    <div className="flex flex-1 flex-col bg-background overflow-y-auto p-4 lg:p-8 hide-scrollbar pt-10">
      {(displayAlbums.length === 0 && offlineTracks.length === 0) ? (
        <div className="animate-home-section flex flex-col items-center justify-center flex-1 h-full min-h-[50vh] text-center opacity-70">
          <div className="w-20 h-20 bg-white/5 rounded-full flex items-center justify-center mb-4">
            <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-secondary"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>
          </div>
          <h2 className="text-xl font-bold text-white mb-2">{t('empty_state.title', 'Здесь пока пусто')}</h2>
          <p className="text-sm text-secondary">{t('empty_state.description', 'Добавьте музыку на сервер или загрузите для оффлайна')}</p>
        </div>
      ) : (
        <>
          <div className="animate-home-section" style={{ animationDelay: '0ms' }}>
            <AlbumCarousel 
              title={isOfflineMode ? t('views.downloaded_albums') : t('common.discover_new')} 
              albums={isOfflineMode ? displayAlbums : (randomAlbums.length > 0 ? randomAlbums : displayAlbums)} 
              variant="hero" 
              baseDelay={0}
            />
          </div>
          <div className="animate-home-section" style={{ animationDelay: '70ms' }}>
            {!isOfflineMode && !genresSettled && displayGenres.length === 0 ? (
              <div className="mb-10 flex flex-col gap-4">
                <div className="flex items-center justify-between">
                  <Skeleton className="h-7 w-52" />
                  <div className="flex gap-2">
                    <Skeleton className="w-8 h-8 rounded-full" />
                    <Skeleton className="w-8 h-8 rounded-full" />
                  </div>
                </div>
                <div className="flex gap-4 overflow-hidden">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div
                      key={i}
                      className="w-[calc(20%-13px)] min-w-[160px] h-[160px] rounded-xl p-4 flex flex-col justify-between bg-foreground/[0.04] shrink-0"
                    >
                      <Skeleton className="h-6 w-2/3" />
                      <div className="flex justify-between items-end">
                        <Skeleton className="h-3.5 w-16" />
                        <Skeleton className="w-10 h-10 rounded-full" />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <GenreCarousel title={t('views.radio_genres')} genres={displayGenres} baseDelay={60} />
            )}
          </div>
          <div className="animate-home-section" style={{ animationDelay: '140ms' }}>
            {isOfflineMode ? (
              <TrackCarousel title={t('views.downloaded_tracks')} tracks={offlineTracks} baseDelay={120} />
            ) : (
              <AlbumCarousel title={t('common.most_played')} albums={displayAlbums} variant="standard" baseDelay={120} />
            )}
          </div>
        </>
      )}
    </div>
  );
}
