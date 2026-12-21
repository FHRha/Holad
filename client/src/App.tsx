import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAppLifecycle } from './hooks/useAppLifecycle';
import Sidebar from './components/layout/Sidebar';
import MainContent from './components/layout/MainContent';
import MobileBottomNav from './components/layout/MobileBottomNav';
import BottomPlayer from './components/player/BottomPlayer';
import RightSidebar from './components/layout/RightSidebar';
import { usePlayerStore } from './store/playerStore';
import ContextMenu from './components/common/ContextMenu';
import LoginView from './components/views/LoginView';
import TopBar from './components/layout/TopBar';
import { GlobalDndProvider } from './components/common/dnd/GlobalDndProvider';
import { ErrorBoundary } from './components/common/ErrorBoundary';

import { useAppInitialization } from './hooks/useAppInitialization';
import { useDocumentTitle } from './hooks/useDocumentTitle';
import { useTaskbarControls } from './hooks/useTaskbarControls';
import { useTrayIntegration } from './hooks/useTrayIntegration';
import { useDesktopIntegrations } from './hooks/useDesktopIntegrations';
import { useWindowVisibility } from './hooks/useWindowVisibility';
import { useAudioOutputDevice, initAudioDeviceManager } from './hooks/useAudioOutputDevice';
import { useMediaSession } from './hooks/useMediaSession';
import { useDiscordRpc } from './hooks/useDiscordRpc';
import OfflineModeModal from './components/modals/OfflineModeModal';
import { motion, AnimatePresence } from 'framer-motion';
import { preloadAndDecodeImage } from './utils/assetPreloader';
import { getCachedImageUrl } from './utils/imageCache';
import TrayMenu from './components/player/TrayMenu';
import { useSettingsStore } from './store/settingsStore';
import { useUIStore } from './store/uiStore';
import { useDemoStore } from './store/demoStore';
import { useEffect, useState, lazy, Suspense } from 'react';
import { StorageManager } from './utils/StorageManager';
import { isTauri, isTauriDesktop, isMobileClient } from './utils/platform';
import { getCoverArtUrl } from './api/subsonic';
import { applyAppIcon } from './utils/appIconHelper';
import ServerConnectionView from './components/views/ServerConnectionView';
import { useDownloadStore } from './store/downloadStore';
import { Toaster } from 'sonner';
import { getBasePath, isJamPath } from './utils/basePath';

// Dynamic lazy imports for views
const AlbumsView = lazy(() => import('./components/views/AlbumsView'));
const ArtistView = lazy(() => import('./components/views/ArtistView'));
const ArtistsView = lazy(() => import('./components/views/ArtistsView'));
const TracksView = lazy(() => import('./components/views/TracksView'));
const AlbumView = lazy(() => import('./components/views/AlbumView'));
const PlaylistsView = lazy(() => import('./components/views/PlaylistsView'));
const PlaylistDetailView = lazy(() => import('./components/views/PlaylistDetailView'));
const FavoritesView = lazy(() => import('./components/views/FavoritesView'));
const HistoryView = lazy(() => import('./components/views/HistoryView'));
const DownloadsView = lazy(() => import('./components/views/DownloadsView'));
const RadioView = lazy(() => import('./components/views/RadioView'));
const FriendsView = lazy(() => import('./components/views/FriendsView'));
const MobileSettingsView = lazy(() => import('./components/views/MobileSettingsView'));
const JamLayout = lazy(() => import('./components/layout/JamLayout'));
const LibraryView = lazy(() => import('./components/layout/LibraryView'));

// Dynamic lazy imports for modals and overlays
const SettingsModal = lazy(() => import('./components/modals/SettingsModal'));
const NowPlayingModal = lazy(() => import('./components/common/NowPlayingModal'));
const MobileSearchOverlay = lazy(() => import('./components/modals/MobileSearchOverlay'));
const UpdateModal = lazy(() => import('./components/modals/UpdateModal'));
const BatteryOptimizationModal = lazy(() => import('./components/modals/BatteryOptimizationModal'));
const UnignoreTrackModal = lazy(() => import('./components/modals/UnignoreTrackModal'));
const JamJoinDialog = lazy(() => import('./components/modals/JamJoinDialog'));
const DemoCapacityView = lazy(() => import('./components/views/DemoCapacityView'));

export const preloadMobileViews = () => {
  void import('./components/layout/LibraryView');
  void import('./components/views/FavoritesView');
  void import('./components/views/MobileSettingsView');
  void import('./components/views/AlbumsView');
  void import('./components/views/TracksView');
  void import('./components/views/ArtistsView');
  void import('./components/views/PlaylistsView');
};

export const isMobileDevice = isMobileClient;

function LegacyHoladRedirect() {
  const loc = useLocation();
  const target = loc.pathname.replace(/^\/Holad(\/|$)/i, '/') + loc.search;
  return <Navigate to={target || '/'} replace />;
}

// Helper to convert hex to rgb string for Tailwind's opacity to work
function hexToRgb(hex: string) {
  let c = hex.substring(1);
  if (c.length === 3) c = c.split('').map(x => x + x).join('');
  const num = parseInt(c, 16);
  return `${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}`;
}

function MainAppContent() {
  useAppLifecycle();

  // oxlint-disable-next-line
  const location = useLocation();
  // oxlint-disable-next-line
  const { isAuthenticated, isJamRoute } = useAppInitialization();
  // oxlint-disable-next-line
  const roomId = usePlayerStore(state => state.roomId);
  // oxlint-disable-next-line
  const { startPage } = useSettingsStore();
  // oxlint-disable-next-line
  const { isOfflineModalOpen, setOfflineModalOpen } = useUIStore();
  const { isDemoMode, isPoolExhausted, checkDemoSession } = useDemoStore();
  const [demoGraceExpired, setDemoGraceExpired] = useState(false);

  useEffect(() => {
    checkDemoSession();
  }, [checkDemoSession]);

  useEffect(() => {
    if (!isDemoMode || isAuthenticated) {
      setDemoGraceExpired(false);
      return;
    }
    const timer = setTimeout(() => {
      setDemoGraceExpired(true);
    }, 2500);
    return () => clearTimeout(timer);
  }, [isDemoMode, isAuthenticated]);

  useEffect(() => {
    initAudioDeviceManager();
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const run = () => {
      preloadMobileViews();
    };

    if (typeof (window as any).requestIdleCallback === 'function') {
      idleId = (window as any).requestIdleCallback(run, { timeout: 1200 });
    } else {
      timerId = setTimeout(run, 600);
    }

    return () => {
      if (idleId !== null && typeof (window as any).cancelIdleCallback === 'function') {
        (window as any).cancelIdleCallback(idleId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [isAuthenticated]);
  
  // oxlint-disable-next-line
  useTaskbarControls();
  // oxlint-disable-next-line
  useTrayIntegration();
  // oxlint-disable-next-line
  useDesktopIntegrations();
  // oxlint-disable-next-line
  useWindowVisibility();
  // oxlint-disable-next-line
  useAudioOutputDevice();
  // oxlint-disable-next-line
  useMediaSession();
  // oxlint-disable-next-line
  useDiscordRpc();
  
  // oxlint-disable-next-line
  useEffect(() => {
    if (isTauriDesktop()) {
      const initTauri = async () => {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          
          const settings = useSettingsStore.getState();
          
          // Apply closeToTray setting
          await invoke('set_close_to_tray', { enabled: settings.closeToTray ?? true });
          
          // Handle visibility on autostart
          const isAutostart = await invoke<boolean>('is_autostart_launch');
          if (isAutostart && settings.startMinimized === false) {
            await invoke('show_main_window');
          }

          // Sync autostart state with OS registration
          try {
            const { isEnabled, enable, disable } = await import('@tauri-apps/plugin-autostart');
            const osEnabled = await isEnabled();
            if (settings.runOnStartup && !osEnabled) {
              await enable();
            } else if (!settings.runOnStartup && osEnabled) {
              await disable();
            }
          } catch (autostartErr) {
            console.error("Failed to sync autostart with OS:", autostartErr);
          }
        } catch (err) {
          console.error("Tauri initialization error:", err);
        }
      };
      initTauri();
    }
  }, []);

  // oxlint-disable-next-line
  useEffect(() => {
    // Reset any downloads that were stuck in 'downloading' state from a previous crash
    useDownloadStore.getState().resetStuckDownloads();

    // Defer disk verification slightly so startup network/render takes priority
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const runVerify = () => {
      import('./store/downloadStore').then(({ verifyDownloads }) => {
        verifyDownloads().catch(console.error);
      });
    };

    if (typeof (window as any).requestIdleCallback === 'function') {
      idleId = (window as any).requestIdleCallback(runVerify, { timeout: 1500 });
    } else {
      timerId = setTimeout(runVerify, 700);
    }

    return () => {
      if (idleId !== null && typeof (window as any).cancelIdleCallback === 'function') {
        (window as any).cancelIdleCallback(idleId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, []);



  // oxlint-disable-next-line
  useDocumentTitle();

  const isLoginRoute = location.pathname === '/login';

  const [isMobile, setIsMobile] = useState(() => isMobileDevice());

  useEffect(() => {
    const handleResize = () => {
      setIsMobile(isMobileDevice());
    };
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

  const theme = useSettingsStore(state => state.theme);
  const accentColor = useSettingsStore(state => state.accentColor);
  const appIcon = useSettingsStore(state => state.appIcon);

  useEffect(() => {
    applyAppIcon(appIcon);
  }, [appIcon]);

  useEffect(() => {
    const root = document.documentElement;
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

    const updateThemeClasses = () => {
      if (isMobile && !isLoginRoute) {
        root.classList.add('dark');
        root.classList.remove('light');
        return;
      }

      if (theme === 'dark') {
        root.classList.add('dark');
        root.classList.remove('light');
      } else if (theme === 'light') {
        root.classList.remove('dark');
        root.classList.add('light');
      } else {
        if (mediaQuery.matches) {
          root.classList.add('dark');
          root.classList.remove('light');
        } else {
          root.classList.remove('dark');
          root.classList.add('light');
        }
      }
    };

    const applyTheme = () => {
      if (typeof document === 'undefined') return;

      // Use View Transitions API if supported for hardware-accelerated GPU crossfade
      const doc = document as any;
      if (typeof doc.startViewTransition === 'function') {
        doc.startViewTransition(() => {
          updateThemeClasses();
        });
      } else {
        // Fallback: temporarily disable transitions to prevent 10 FPS jank
        const css = document.createElement('style');
        css.appendChild(
          document.createTextNode(
            `*, *::before, *::after {
              -webkit-transition: none !important;
              -moz-transition: none !important;
              -o-transition: none !important;
              -ms-transition: none !important;
              transition: none !important;
            }`
          )
        );
        document.head.appendChild(css);
        updateThemeClasses();
        void window.getComputedStyle(css).opacity;
        requestAnimationFrame(() => {
          document.head.removeChild(css);
        });
      }
    };

    applyTheme();

    if (!isMobile || isLoginRoute) {
      if (theme === 'system' || !theme) {
        const handleChange = () => applyTheme();
        mediaQuery.addEventListener('change', handleChange);
        return () => mediaQuery.removeEventListener('change', handleChange);
      }
    }
  }, [theme, isMobile, isLoginRoute]);

  useEffect(() => {
    const root = document.documentElement;
    const colors: Record<string, string> = {
      green: '#1db954',
      blue: '#3b82f6',
      purple: '#a855f7',
      red: '#ef4444',
      orange: '#f97316',
      pink: '#ec4899',
      yellow: '#eab308'
    };
    
    const hexColor = colors[accentColor] || (accentColor.startsWith('#') ? accentColor : colors.green);
    const rgbStr = hexToRgb(hexColor);
    const rgbSpaceStr = rgbStr.replace(/,/g, '');
    
    root.style.setProperty('--color-primary', rgbSpaceStr); 
    root.style.setProperty('--color-primary-rgb', rgbStr);
  }, [accentColor]);

  const searchParams = new URLSearchParams(location.search);
  const isStandaloneQuery = (searchParams.has('track') && !!searchParams.get('track')) ||
                            (searchParams.has('album') && !!searchParams.get('album')) ||
                            (searchParams.has('playlist') && !!searchParams.get('playlist'));
  const isStandalonePath = location.pathname.startsWith('/jam/track/') ||
                           location.pathname.startsWith('/jam/album/') ||
                           location.pathname.startsWith('/jam/playlist/');
  const validStandalone = isStandaloneQuery || isStandalonePath;

  const showBottomPlayer = !isLoginRoute && (
    (!isJamRoute && isAuthenticated) ||
    (isJamRoute && (!!roomId || validStandalone))
  );

  const showMobileNav = !isLoginRoute && !isJamRoute && isAuthenticated;

  const effectiveToastTheme = isMobile && !isLoginRoute ? 'dark' : (theme === 'dark' ? 'dark' : 'light');

  const isJamUrl = location.pathname.startsWith('/jam') ||
                   location.pathname.startsWith('/join') ||
                   Boolean(searchParams.get('room')) ||
                   Boolean(searchParams.get('jam'));

  if (isPoolExhausted && !isJamUrl) {
    return (
      <div className="flex flex-col h-[100dvh] bg-background text-foreground overflow-hidden font-sans relative">
        <Suspense fallback={<div className="flex-1 bg-background" />}>
          <DemoCapacityView />
        </Suspense>
      </div>
    );
  }

  return (
    <GlobalDndProvider>
      <Toaster theme={effectiveToastTheme} position="bottom-center" richColors style={{ marginBottom: 'var(--safe-area-inset-bottom)' }} />
      <div className="flex flex-col h-[100dvh] bg-background text-foreground overflow-hidden font-sans relative">
        {isMobile && <MobileBackground />}
        <div className="flex flex-1 overflow-hidden relative z-10">
          <Suspense fallback={<div className="flex-1 bg-background" />}>
            <Routes>
              <Route path="/login" element={isDemoMode ? <Navigate to="/" replace /> : (!isAuthenticated ? <LoginView /> : <Navigate to="/" replace />)} />
              <Route path="/jam/*" element={<JamLayout />} />
              <Route path="/join" element={<JamJoinDialog />} />
              
              {/* Backward compatibility redirects for legacy /Holad/* URLs */}
              <Route path="/Holad" element={<Navigate to="/" replace />} />
              <Route path="/Holad/*" element={<LegacyHoladRedirect />} />
              
              <Route path="/*" element={
                isAuthenticated ? (
                <>
                  <Sidebar />
                  <div className="flex-1 overflow-hidden relative">
                    <div className="absolute inset-0 flex flex-col">
                      <div className="hidden md:block">
                        <TopBar />
                      </div>
                      <main className="flex-1 overflow-hidden flex flex-col relative hide-scrollbar">
                        <Suspense fallback={<div className="flex-1 bg-transparent" />}>
                          <motion.div
                            key={location.pathname.startsWith('/library') ? '/library' : location.pathname}
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            transition={{ duration: 0.22, ease: 'easeOut' }}
                            className="flex-1 flex flex-col overflow-hidden h-full transform-gpu will-change-transform"
                          >
                            <Routes location={location}>
                                <Route path="/" element={startPage && startPage !== '/' ? <Navigate to={startPage} replace /> : <MainContent />} />
                                <Route path="/library/*" element={<LibraryView />} />
                                <Route path="/albums" element={<AlbumsView />} />
                                <Route path="/artists" element={<ArtistsView />} />
                                <Route path="/artist/:id" element={<ArtistView />} />
                                <Route path="/tracks" element={<TracksView />} />
                                <Route path="/album/:id" element={<AlbumView />} />
                                <Route path="/playlists" element={<PlaylistsView />} />
                                <Route path="/playlist/:id" element={<PlaylistDetailView />} />
                                <Route path="/favorites" element={<FavoritesView />} />
                                <Route path="/history" element={<HistoryView />} />
                                <Route path="/downloads" element={<DownloadsView />} />
                                <Route path="/radio" element={<RadioView />} />
                                <Route path="/friends" element={<FriendsView />} />
                                <Route path="/settings" element={<MobileSettingsView />} />
                                <Route path="*" element={<MainContent />} />
                              </Routes>
                          </motion.div>
                        </Suspense>
                      </main>
                    </div>
                  </div>
                  <RightSidebar />
                </>
                ) : (isDemoMode && !demoGraceExpired ? (
                  <div className="flex flex-col h-full w-full items-center justify-center bg-background text-foreground">
                    <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
                  </div>
                ) : (
                  <Navigate to="/login" replace />
                ))
              } />
            </Routes>
          </Suspense>

          <Suspense fallback={null}>
            <NowPlayingModal />
            <MobileSearchOverlay />
            <SettingsModal />
            {isOfflineModalOpen && <OfflineModeModal isOpen={isOfflineModalOpen} onClose={() => setOfflineModalOpen(false)} />}
            <UpdateModal />
            <BatteryOptimizationModal />
            <UnignoreTrackModal />
          </Suspense>
        </div>
        
        {showBottomPlayer && <BottomPlayer />}
        {showMobileNav && <MobileBottomNav />}
        
        <ErrorBoundary>
          <ContextMenu />
        </ErrorBoundary>
      </div>
    </GlobalDndProvider>
  );
}

function MobileBackground() {
  const currentTrack = usePlayerStore(s => s.queue[s.currentIndex]);
  const [bgUrl, setBgUrl] = useState<string>('');

  useEffect(() => {
    let isMounted = true;
    if (!currentTrack) {
      setBgUrl('');
      return;
    }

    const resolveBg = async () => {
      // 1. Check local downloaded cover if available
      try {
        const localUri = await StorageManager.getLocalCoverUri(currentTrack.id);
        if (localUri && isMounted) {
          await preloadAndDecodeImage(localUri);
          if (isMounted) setBgUrl(localUri);
          return;
        }
      } catch {}

      // 2. Resolve via getCoverArtUrl
      const coverId = currentTrack.coverArt || currentTrack.albumId || currentTrack.id;
      if (coverId) {
        const rawUrl = getCoverArtUrl(coverId, 160);
        if (rawUrl) {
          try {
            const cachedUrl = await getCachedImageUrl(rawUrl);
            await preloadAndDecodeImage(cachedUrl);
            if (isMounted) setBgUrl(cachedUrl);
          } catch {
            await preloadAndDecodeImage(rawUrl);
            if (isMounted) setBgUrl(rawUrl);
          }
        }
      } else if (isMounted) {
        setBgUrl('');
      }
    };

    resolveBg();
    return () => {
      isMounted = false;
    };
  }, [currentTrack?.id, currentTrack?.albumId, currentTrack?.coverArt]);

  return (
    <div className="md:hidden absolute inset-0 z-0 overflow-hidden pointer-events-none bg-black">
      <AnimatePresence mode="popLayout">
        {bgUrl ? (
          <motion.div 
            key={bgUrl}
            initial={{ opacity: 0 }}
            animate={{ opacity: 0.6 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.8, ease: 'easeInOut' }}
            className="absolute inset-0 bg-cover bg-center blur-[40px] saturate-150 scale-[1.15] transform-gpu will-change-transform"
            style={{ backgroundImage: `url("${bgUrl}")` }}
          />
        ) : (
          <motion.div
            key="empty-bg"
            initial={{ opacity: 0 }}
            animate={{ opacity: 0.4 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.8, ease: 'easeInOut' }}
            className="absolute inset-0 bg-gradient-to-b from-black via-black/90 to-[var(--color-primary)]"
          />
        )}
      </AnimatePresence>
      <div className="absolute inset-0 bg-gradient-to-b from-transparent via-black/50 to-black pointer-events-none" />
    </div>
  );
}

function AppContent() {
  const isTrayMenu = typeof window !== 'undefined' && window.location.hash === '#tray';
  if (isTrayMenu) {
    return <TrayMenu />;
  }
  return <MainAppContent />;
}

// Global event listener for Tauri desktop to prevent F5/Ctrl+R reload
if (isTauriDesktop()) {
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'F5' || (e.ctrlKey && e.key.toLowerCase() === 'r')) {
      e.preventDefault();
    }
  });
}

function App() {
  useEffect(() => {
    const handleTouchEnd = (e: TouchEvent) => {
      const target = e.target as HTMLElement;
      const buttonOrLink = target.closest('button') || target.closest('a');
      if (buttonOrLink) {
        setTimeout(() => {
          if (document.activeElement === buttonOrLink) {
            buttonOrLink.blur();
          }
        }, 150);
      }
    };
    
    if ('ontouchstart' in window || navigator.maxTouchPoints > 0) {
      document.addEventListener('touchend', handleTouchEnd, { passive: true });
      return () => document.removeEventListener('touchend', handleTouchEnd);
    }
  }, []);
  const [serverUrlSet, setServerUrlSet] = useState(!!localStorage.getItem('holadServerUrl'));
  const isHostedOnBackend = 
    !isTauri() ||
    window.location.pathname.toLowerCase().includes('/holad') || 
    isJamPath();
  const needsServerUrl = !serverUrlSet && !isHostedOnBackend;

  
  const isJamRouteGlobal = isJamPath();
  
  if (needsServerUrl && !isJamRouteGlobal) {
    return <ServerConnectionView onConnected={() => setServerUrlSet(true)} />;
  }

  return (
    <Router basename={getBasePath()}>
      <Routes>
        <Route path="/*" element={<AppContent />} />
      </Routes>
    </Router>
  );
}

export default App;
