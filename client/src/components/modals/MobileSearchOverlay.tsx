import { motion, AnimatePresence } from 'framer-motion';
/* eslint-disable react-hooks/exhaustive-deps */
import { useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Play, Music, Disc, Users, ArrowLeft, Search } from 'lucide-react';
import { getCoverArtUrl } from '../../api/subsonic';
import { formatTime } from '../../utils/timeFormat';
import { formatArtistName } from '../../utils/formatters';
import { useGlobalSearch } from '../../hooks/useGlobalSearch';
import { useUIStore } from '../../store/uiStore';
import { useTranslation } from 'react-i18next';
import TrackImage from '../common/TrackImage';
import ArtistLinks from '../common/ArtistLinks';
import { useContextMenuStore } from '../../store/contextMenuStore';
import LongPressWrapper from '../common/LongPressWrapper';
import LoadingSpinner from '../common/LoadingSpinner';

export default function MobileSearchOverlay() {
  const { t } = useTranslation();
  const { isSearchOpen, setSearchOpen } = useUIStore();
  const { openMenu } = useContextMenuStore();
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<HTMLDivElement>(null);

  const {
    query,
    setQuery,
    results,
    loading,
    handlePlaySong,
    navigateToAlbum,
    navigateToArtist
  } = useGlobalSearch(inputRef, containerRef, sessionRef);

  useEffect(() => {
    if (isSearchOpen && window.innerWidth < 768) {
      // Auto focus after a short delay to allow transition
      setTimeout(() => {
        inputRef.current?.focus();
      }, 100);
    } else {
      // oxlint-disable-next-line
      if (query.trim() === '') {
        setQuery('');
      }
    }
  }, [isSearchOpen, setQuery]);

  // Handled declaratively via AnimatePresence

  const overlay = (
    <AnimatePresence>
      {isSearchOpen && (
        <motion.div 
          key="mobile-search-overlay"
          id="mobile-search-overlay"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 16 }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          className="md:hidden fixed inset-0 z-[100] flex flex-col bg-gradient-to-b from-black via-black/95 to-primary/30 transform-gpu pt-[var(--safe-area-inset-top)] pb-[var(--safe-area-inset-bottom)] pl-[var(--safe-area-inset-left)] pr-[var(--safe-area-inset-right)]"
        >
      <div className="flex items-center gap-2 px-3 py-3 border-b border-white/5 bg-background">
        <button 
          onClick={() => setSearchOpen(false)}
          className="p-2 text-secondary hover:text-foreground transition-colors"
        >
          <ArrowLeft size={24} />
        </button>
        <div className="flex-1 relative flex items-center bg-foreground/10 rounded-xl px-3 py-2">
          <input 
            ref={inputRef}
            type="text" 
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('topbar.search')}
            className="flex-1 bg-transparent border-none outline-none text-[15px] text-white placeholder-secondary font-medium"
          />
          {query && (
            <button 
              onClick={() => { setQuery(''); inputRef.current?.focus(); }}
              className="p-1 text-secondary hover:text-foreground transition-colors"
            >
              <X size={18} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4 hide-scrollbar">
        {!query && (
          <div className="h-full flex flex-col items-center justify-center opacity-70 px-8 text-center -mt-20">
            <Search size={56} className="mb-6 text-primary" />
            <h3 className="text-xl font-bold mb-2 text-white">{t('views.search_favorite_music')}</h3>
            <p className="text-sm text-secondary font-medium">{t('views.search_desc')}</p>
          </div>
        )}
        {loading && (
          <div className="flex justify-center items-center py-12">
            <LoadingSpinner size="md" />
          </div>
        )}

        {!loading && query.trim().length >= 2 && results.song.length === 0 && results.album.length === 0 && results.artist.length === 0 && (
          <div className="text-center text-secondary py-12 text-sm">
            {t('common.search_not_found')} «{query}»
          </div>
        )}

        {!loading && (
          <div className="space-y-8 pb-32">
            {results.song.length > 0 && (
              <section>
                <h3 className="text-sm font-bold tracking-widest text-secondary mb-4 flex items-center gap-2">
                  <Music size={16} /> {t('sidebar.tracks')}
                </h3>
                <div className="flex flex-col gap-2">
                  {results.song.slice(0, 5).map(track => (
                    <LongPressWrapper 
                      key={track.id}
                      className="group flex items-center gap-3 p-2 rounded-xl bg-white/5 hover:bg-foreground/10 transition-colors active:scale-[0.98]"
                      onClick={() => {
                        handlePlaySong(track);
                        setSearchOpen(false);
                      }}
                      onLongPress={(e: any) => {
                        e.preventDefault?.();
                        openMenu(e.clientX, e.clientY, { ...track, coverArt: getCoverArtUrl(track.coverArt || track.albumId || track.id, 300) }, 'track');
                      }}
                    >
                      <div className="relative w-12 h-12 rounded-lg overflow-hidden flex-shrink-0">
                        <TrackImage src={getCoverArtUrl(track.coverArt || track.albumId || track.id, 100)} className="w-full h-full object-cover" alt="" trackId={track.id} />
                        <div className="absolute inset-0 bg-black/50 flex items-center justify-center opacity-0">
                          <Play size={16} fill="currentColor" />
                        </div>
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-[15px] text-white truncate">{track.title}</p>
                        <div className="text-[13px] text-secondary truncate flex items-center gap-1">
                          <ArtistLinks 
                            artistString={track.artist} 
                            artistId={track.artistId} 
                            onLinkClick={() => setSearchOpen(false)}
                            className="hover:text-foreground transition-colors relative z-10"
                          />
                          <span className="pointer-events-none">• {track.album}</span>
                        </div>
                      </div>
                      <div className="text-[13px] text-secondary font-medium">
                        {formatTime(track.duration)}
                      </div>
                    </LongPressWrapper>
                  ))}
                </div>
              </section>
            )}

            {results.album.length > 0 && (
              <section>
                <h3 className="text-sm font-bold tracking-widest text-secondary mb-4 flex items-center gap-2">
                  <Disc size={16} /> {t('sidebar.albums')}
                </h3>
                <div className="grid grid-cols-2 gap-3">
                  {results.album.slice(0, 4).map(album => (
                    <LongPressWrapper 
                      key={album.id}
                      className="group relative rounded-xl overflow-hidden active:scale-[0.98] transition-transform"
                      onClick={() => {
                        navigateToAlbum(album.id);
                        setSearchOpen(false);
                      }}
                      onLongPress={(e: any) => {
                        e.preventDefault?.();
                        openMenu(e.clientX, e.clientY, album, 'album');
                      }}
                    >
                      <div className="aspect-square bg-[#282828]">
                        <TrackImage src={getCoverArtUrl(album.coverArt || album.id, 300)} className="w-full h-full object-cover" alt="" trackId={album.id} />
                      </div>
                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent flex flex-col justify-end p-3">
                        <p className="font-bold text-sm text-white truncate drop-shadow-md">{album.name}</p>
                        <p className="text-xs text-white/80 truncate drop-shadow-md">{formatArtistName(album.artist)}</p>
                      </div>
                    </LongPressWrapper>
                  ))}
                </div>
              </section>
            )}

            {results.artist.length > 0 && (
              <section>
                <h3 className="text-sm font-bold tracking-widest text-secondary mb-4 flex items-center gap-2">
                  <Users size={16} /> {t('sidebar.artists')}
                </h3>
                <div className="flex flex-wrap gap-2">
                  {results.artist.map(artist => (
                    <div 
                      key={artist.id}
                      onClick={() => navigateToArtist(artist)}
                      className="px-3 py-2 rounded-full bg-white/5 hover:bg-foreground/10 active:bg-white/20 border border-white/5 cursor-pointer text-sm font-medium transition-colors"
                    >
                      {formatArtistName(artist.name)}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return typeof document !== 'undefined' ? createPortal(overlay, document.body) : null;
}
