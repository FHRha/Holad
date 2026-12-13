import { useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Play, Pause, Heart, MoreHorizontal, Radio, Music, ListPlus, ArrowLeft, Download, Ban, WifiOff, AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getCoverArtUrl, starItem, unstarItem } from '../../api/subsonic';
import { formatDurationVerbose } from '../../utils/timeFormat';
import { usePlayerStore } from '../../store/playerStore';
import { useContextMenuStore } from '../../store/contextMenuStore';
import { useAlbumData } from '../../hooks/useAlbumData';
import ArtistLinks from '../common/ArtistLinks';
import RatingStars from '../common/RatingStars';
import LongPressWrapper from '../common/LongPressWrapper';
import { DetailHeaderSkeleton, TrackListSkeleton, Skeleton } from '../common/Skeleton';
import EmptyState from '../common/EmptyState';
import TrackTableHeader from '../common/TrackTableHeader';
import { useDownloadStore, isItemDownloaded } from '../../store/downloadStore';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';
import { useUIStore } from '../../store/uiStore';
import { isTrackExcluded } from '../../utils/trackFingerprint';

export default function AlbumView() {
  const { t } = useTranslation();
  const { id } = useParams();
  const navigate = useNavigate();
  const observerTarget = useRef<HTMLDivElement>(null);

  const { queue, currentIndex, likedTrackIds, toggleTrackLike, excludedTrackIds, excludedAlbumIds, excludedFingerprints, toggleTrackExclude, toggleAlbumExclude, isPlaying } = usePlayerStore();
  const { openMenu } = useContextMenuStore();
  const openUnignoreModal = useUIStore(state => state.openUnignoreModal);
  const downloads = useDownloadStore(state => state.downloads);
  const { isOffline } = useNetworkStatus();
  const isGuest = usePlayerStore(state => !!state.roomId && state.role !== 'host');

  const {
    album,
    loading,
    error,
    retry,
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
  } = useAlbumData(id, observerTarget);

  if (loading && !album) {
    return (
      <div className="flex-1 overflow-y-auto relative h-full bg-transparent md:bg-background custom-scrollbar">
        <div className="px-4 md:px-8 pt-[calc(1.5rem+var(--safe-area-inset-top))] md:py-10 flex flex-col gap-6 md:gap-10 pb-[calc(8rem+var(--safe-area-inset-bottom))] md:pb-10">
          <div className="relative">
            <button
              onClick={() => navigate(-1)}
              aria-label={t('common.back', 'Назад')}
              className="md:hidden absolute -top-2 left-0 p-2 rounded-full bg-black/40 hover:bg-black/60 text-foreground transition-colors z-20"
            >
              <ArrowLeft size={20} />
            </button>
            <DetailHeaderSkeleton actionsCount={4} />
          </div>
          <div className="flex flex-col lg:flex-row gap-8 lg:gap-12 mt-6">
            <div className="flex-1">
              <TrackListSkeleton count={8} variant="album" />
            </div>
            <div className="w-full lg:w-80 flex flex-col gap-8 shrink-0">
              <div className="flex flex-col gap-3">
                <Skeleton className="h-3.5 w-20" />
                <Skeleton className="h-8 w-28 rounded-full" />
              </div>
              <div className="flex flex-col gap-3">
                <Skeleton className="h-3.5 w-16" />
                <div className="flex gap-2">
                  <Skeleton className="h-7 w-20 rounded-md" />
                  <Skeleton className="h-7 w-16 rounded-md" />
                </div>
              </div>
              <div className="flex flex-col gap-3">
                <Skeleton className="h-3.5 w-24" />
                <Skeleton className="h-8 w-36 rounded" />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!loading && !album) {
    return (
      <div className="flex-1 overflow-y-auto relative h-full bg-transparent md:bg-background custom-scrollbar flex flex-col">
        <div className="px-4 md:px-8 pt-[calc(1.5rem+var(--safe-area-inset-top))] md:py-10 relative">
          <button
            onClick={() => navigate(-1)}
            aria-label={t('common.back', 'Назад')}
            className="md:hidden p-2 rounded-full bg-black/40 hover:bg-black/60 text-foreground transition-colors"
          >
            <ArrowLeft size={20} />
          </button>
        </div>
        <EmptyState
          className="flex-1 py-16 pb-[calc(8rem+var(--safe-area-inset-bottom))] md:pb-16"
          icon={isOffline ? <WifiOff size={48} /> : <AlertCircle size={48} />}
          title={isOffline ? t('views.offline_title', 'Нет подключения к сети') : t('views.album_load_error', 'Не удалось загрузить альбом')}
          description={isOffline ? t('views.offline_desc', 'Проверьте соединение с интернетом и попробуйте снова') : (error || t('views.album_load_error_desc', 'Проверьте подключение к серверу и попробуйте снова'))}
          action={
            <button
              onClick={() => void retry()}
              className="px-6 py-2.5 rounded-full bg-primary text-black font-bold text-sm hover:scale-105 transition-transform"
            >
              {t('common.retry', 'Повторить')}
            </button>
          }
        />
      </div>
    );
  }

  const coverUrl = getCoverArtUrl(album.coverArt || album.id, 600);
  const formatDuration = (seconds: number) => formatDurationVerbose(seconds, t);

  const formatTime = (seconds: number) => {
    if (!seconds) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  return (
    <div className="flex-1 overflow-y-auto relative h-full bg-transparent md:bg-background custom-scrollbar">
      <div
        className="absolute top-0 left-0 right-0 h-[500px] opacity-30 pointer-events-none transition-colors duration-1000"
        style={{ background: `linear-gradient(to bottom, ${dominantColor}, transparent)` }}
      />

      <div className="relative z-10 px-4 md:px-8 pt-[calc(1.5rem+var(--safe-area-inset-top))] md:py-10 flex flex-col gap-6 md:gap-10 min-h-full pb-[calc(8rem+var(--safe-area-inset-bottom))] md:pb-10">
        {(() => {
          const firstSong = album.song?.[0];
          const displayYear = album.year || firstSong?.year || '2023';

          return (
            <div className="flex flex-col md:flex-row gap-6 md:gap-8 items-center md:items-end text-center md:text-left relative">
              <button
                onClick={() => navigate(-1)}
                aria-label={t('common.back', 'Назад')}
                className="md:hidden absolute -top-2 left-0 p-2 rounded-full bg-black/40 hover:bg-black/60 text-foreground transition-colors z-20"
              >
                <ArrowLeft size={20} />
              </button>
              <img src={coverUrl} alt="Album Cover" className="w-48 h-48 md:w-64 md:h-64 rounded-xl shadow-2xl object-cover mx-auto md:mx-0" />

              <div className="flex flex-col gap-2 flex-1 w-full items-center md:items-start">
                <span className="text-xs font-bold tracking-[0.2em] uppercase text-foreground/70">{t('views.album')}</span>
                <h1 className="text-4xl md:text-6xl lg:text-7xl font-black text-foreground tracking-tight leading-tight pt-1 mb-2 line-clamp-2">{album.name}</h1>

                <div className="flex flex-wrap items-center justify-center md:justify-start gap-2 text-xs md:text-sm text-foreground/70 font-medium mb-1">
                  <Music size={14} className="mr-1 hidden md:block" />
                  <span>{displayYear}</span>
                  <span>•</span>
              <span>{album.songCount} {t('views.tracks')}</span>
              <span>•</span>
              <span>{formatDuration(album.duration)}</span>
              <span>•</span>
              <span>{album.playCount || 0} {t('views.plays')}</span>
            </div>

            <div className="text-lg md:text-xl font-bold text-foreground mb-4 w-max"><ArtistLinks artistString={album.artist} artistId={album.artistId} /></div>

            <div className="flex flex-wrap items-center justify-center md:justify-start gap-3 w-full">
              <button
                onClick={handlePlayAll}
                aria-label={t('views.play', 'Воспроизведение')}
                className="w-14 h-14 md:w-auto md:h-auto md:px-8 md:py-3 bg-primary md:bg-foreground text-black md:text-background rounded-full font-bold text-sm flex items-center justify-center gap-2 hover:scale-105 transition-transform shadow-xl"
              >
                <Play fill="currentColor" size={24} className="md:size-18 ml-1 md:ml-0" /> <span className="hidden md:inline">{t('views.play')}</span>
              </button>

              <button onClick={handlePlayNext} className="hidden md:flex bg-foreground/10 text-foreground px-6 py-3 rounded-full font-bold text-sm hover:bg-foreground/20 transition-colors items-center gap-2">
                <ListPlus size={18} /> {t('views.play_next')}
              </button>

              <button onClick={handleAddToEnd} className="hidden md:block bg-foreground/10 text-foreground px-6 py-3 rounded-full font-bold text-sm hover:bg-foreground/20 transition-colors">
                {isAddedToQueue ? t('views.sent') : t('views.add_to_queue')}
              </button>

              <button onClick={handleAlbumRadio} disabled={isRadioLoading} className="hidden md:flex bg-foreground/10 text-foreground px-6 py-3 rounded-full font-bold text-sm hover:bg-foreground/20 transition-colors items-center gap-2">
                {isRadioLoading ? <div className="w-4 h-4 border-2 border-foreground/50 border-t-foreground rounded-full animate-spin" /> : <Radio size={16} />}
                {t('views.album_radio')}
              </button>

              <div className="hidden md:block flex-1" />

              {!isGuest && (
                <>
                  <RatingStars
                    rating={album.userRating || 0}
                    size={24}
                    className="gap-1"
                    starClassName="md:w-5 md:h-5"
                    onRate={handleRate}
                  />

                  <button
                    onClick={handleLike}
                    aria-label={isLiked ? t('player.tooltip_like_remove') : t('player.tooltip_like_add')}
                    className="hover:scale-110 transition-transform ml-2"
                  >
                    <Heart size={28} className={isLiked ? "text-primary" : "text-foreground/70 hover:text-foreground"} fill={isLiked ? "currentColor" : "none"} />
                  </button>

                  <button
                    onClick={() => toggleAlbumExclude(album.id)}
                    aria-label={excludedAlbumIds.includes(album.id) ? t('player.tooltip_exclude_remove') : t('player.tooltip_exclude_add')}
                    className="hover:scale-110 transition-transform ml-2"
                  >
                    <Ban size={28} className={excludedAlbumIds.includes(album.id) ? "text-red-500" : "text-foreground/70 hover:text-foreground"} />
                  </button>
                </>
              )}

              <button
                onClick={(e) => openMenu(e.clientX, e.clientY, album, 'album')}
                aria-label={t('common.more_options', 'Ещё действия')}
                className="text-foreground/70 hover:text-foreground transition-colors ml-2"
              >
                <MoreHorizontal size={28} />
              </button>
            </div>
          </div>
        </div>
        );
        })()}

        <div className="flex flex-col lg:flex-row gap-10 mt-6">
          <div className="flex-1 flex flex-col">
            <TrackTableHeader showActions={!isGuest} />

            {album.song?.slice(0, visibleCount).map((track: any, index: number) => {
              const currentPlaying = queue[currentIndex]?.id === track.id;
              const isTrackLiked = likedTrackIds.includes(track.id);
              const isTrackDownloaded = isItemDownloaded(downloads, track.id, track.albumId || album.id, track);
              const isExcluded = isTrackExcluded(track, excludedTrackIds, excludedAlbumIds, excludedFingerprints);

              return (
                <LongPressWrapper
                  key={track.id}
                  onLongPress={(e: any) => {
                    e.preventDefault();
                    openMenu(e.clientX, e.clientY, { ...track, artistId: track.artistId || album.artistId, coverArt: getCoverArtUrl(track.coverArt || album.id, 300), albumId: album.id }, 'track');
                  }}
                  onClick={() => {
                    if (isExcluded) {
                      openUnignoreModal({
                        ...track,
                        coverArt: track.coverArt || album.coverArt || album.id,
                        artist: track.artist || album.artist
                      }, () => {
                        handlePlaySong(index);
                      });
                    } else {
                      handlePlaySong(index);
                    }
                  }}
                  className={`flex items-center px-2 sm:px-4 py-2 sm:py-3 rounded-lg cursor-pointer group hover:bg-foreground/5 transition-colors ${currentPlaying ? 'bg-foreground/10' : ''}`}
                >
                  <div className="w-8 sm:w-12 text-center text-xs sm:text-sm font-medium text-secondary">
                    {currentPlaying ? (
                      isPlaying ? <Pause size={14} className="text-primary mx-auto stroke-none" fill="currentColor" /> : <Play size={14} className="text-primary mx-auto stroke-none" fill="currentColor" />
                    ) : (
                      <>
                        <span className="group-hover:hidden">{index + 1}</span>
                        <Play size={14} className="hidden group-hover:block mx-auto text-secondary stroke-none" fill="currentColor" />
                      </>
                    )}
                  </div>
                  <div className={`flex-1 flex flex-col min-w-0 pr-2 sm:pr-4 ${isExcluded ? 'opacity-50 grayscale' : ''}`}>
                    <span className={`flex items-center gap-2 text-sm sm:text-base font-semibold truncate ${currentPlaying ? 'text-primary' : 'text-foreground'}`}>
                      <span className="truncate">{track.title}</span>
                      {isTrackDownloaded && <Download size={14} className="text-primary shrink-0" />}
                    </span>
                    <ArtistLinks artistString={track.artist || album.artist} artistId={track.artistId || album.artistId} className="text-xs text-secondary truncate" />
                  </div>
                  {!isGuest && (
                    <div className="hidden md:flex w-24 justify-center gap-4">
                      <Heart
                        size={16}
                        className={`opacity-0 group-hover:opacity-100 transition-opacity ${isTrackLiked ? 'opacity-100 text-primary' : 'text-secondary/50 hover:text-foreground'}`}
                        fill={isTrackLiked ? "currentColor" : "none"}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleTrackLike(track.id);
                          if (isTrackLiked) unstarItem(track.id);
                          else starItem(track.id);
                        }}
                      />
                      <Ban
                        size={16}
                        className={`opacity-0 group-hover:opacity-100 transition-opacity ${isExcluded ? 'opacity-100 text-red-500' : 'text-secondary/50 hover:text-red-400'}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleTrackExclude(track.id, track);
                        }}
                      />
                    </div>
                  )}
                  <div className="w-12 sm:w-16 text-right text-xs sm:text-sm text-secondary font-medium">
                    {formatTime(track.duration)}
                  </div>
                </LongPressWrapper>
              );
            })}

            {album.song && visibleCount < album.song.length && (
              <div ref={observerTarget} className="h-20 w-full flex items-center justify-center">
                <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin"></div>
              </div>
            )}
          </div>

          {(() => {
            const firstSong = album.song?.[0];
            const displayGenre = album.genre || firstSong?.genre;

            return (
              <div className="w-full lg:w-80 flex flex-col gap-8">
                {displayGenre && (
                  <div>
                    <h3 className="text-xs font-bold tracking-widest text-secondary uppercase mb-3">{t('views.genre')}</h3>
                    <div className="inline-block bg-foreground/5 border border-foreground/10 px-4 py-1.5 rounded-full text-sm font-semibold text-foreground">
                      {displayGenre}
                    </div>
                  </div>
                )}

                <div>
              <h3 className="text-xs font-bold tracking-widest text-secondary uppercase mb-3">{t('views.tags')}</h3>
              <div className="flex flex-wrap gap-2">
                <span className="bg-foreground/5 border border-foreground/10 px-3 py-1 rounded-md text-xs font-semibold text-foreground/80 hover:text-foreground hover:bg-foreground/10 cursor-pointer transition-colors">{t('views.album')}</span>
                <span className="bg-foreground/5 border border-foreground/10 px-3 py-1 rounded-md text-xs font-semibold text-foreground/80 hover:text-foreground hover:bg-foreground/10 cursor-pointer transition-colors">official</span>
              </div>
            </div>

            <div>
              <h3 className="text-xs font-bold tracking-widest text-secondary uppercase mb-3">{t('views.label')}</h3>
              <div className="inline-block bg-foreground/5 border border-foreground/10 px-4 py-1.5 rounded text-sm font-semibold text-foreground">
                {t('views.unknown_label')}
              </div>
            </div>
              </div>
            );
          })()}
        </div>
      </div>
    </div>
  );
}
