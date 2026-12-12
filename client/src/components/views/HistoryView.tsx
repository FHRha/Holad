import { useState, useMemo, useEffect } from 'react';
import { useHistoryStore, getFilteredHistory, calculateStats } from '../../store/historyStore';
import { Clock, Play, Music, Users, Star, Flame, Calendar, Trophy, ChevronLeft, Disc, Download, RefreshCw } from 'lucide-react';
import TrackImage from '../common/TrackImage';
import ArtistLinks from '../common/ArtistLinks';
import ArtistAvatar from '../common/ArtistAvatar';
import Dropdown from '../common/Dropdown';
import { getCoverArtUrl } from '../../api/subsonic';
import { usePlayerStore } from '../../store/playerStore';
import { useHoladStore } from '../../store/holadStore';
import { useAuthStore } from '../../store/authStore';
import { syncHistoryWithServer, fetchUserStats, type UserStats } from '../../api/history';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useDownloadStore, isItemDownloaded } from '../../store/downloadStore';
import { useContextMenuStore } from '../../store/contextMenuStore';
import LongPressWrapper from '../common/LongPressWrapper';
import { formatDurationVerbose } from '../../utils/timeFormat';
function formatDuration(seconds: number, t: any) {
  return formatDurationVerbose(seconds, t);
}

function timeAgo(timestamp: number, t: any) {
  const diff = Math.floor((Date.now() - timestamp) / 1000);
  if (diff < 60) return t('views.time_just_now');
  if (diff < 3600) return `${Math.floor(diff / 60)} ${t('views.time_mins_ago')}`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} ${t('views.time_hours_ago')}`;
  if (diff < 86400 * 2) return t('views.time_yesterday');
  return `${Math.floor(diff / 86400)} ${t('views.time_days_ago')}`;
}

const getImageUrl = (idOrUrl: string | undefined, size: number) => {
  if (!idOrUrl) return '';
  if (idOrUrl.startsWith('http')) return idOrUrl;
  return getCoverArtUrl(idOrUrl, size);
};

export default function HistoryView() {
  const { t } = useTranslation();
  const history = useHistoryStore(s => s.history);
  const setQueueAndPlay = usePlayerStore(s => s.setQueueAndPlay);
  const navigate = useNavigate();
  const downloads = useDownloadStore(state => state.downloads);
  const { openMenu } = useContextMenuStore();
  const isAuthenticated = useAuthStore(s => s.isAuthenticated);

  const [period, setPeriod] = useState<7 | 30 | 90 | null>(7); // null = all time
  const [topLimit, setTopLimit] = useState<number>(5);
  const [isSyncing, setIsSyncing] = useState(false);
  const [serverStats, setServerStats] = useState<UserStats | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      setServerStats(null);
      return;
    }
    let cancelled = false;
    fetchUserStats(period).then((data) => {
      if (!cancelled) {
        setServerStats(data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [period, isAuthenticated]);

  const filteredHistory = useMemo(() => getFilteredHistory(history, period), [history, period]);
  const localStats = useMemo(() => calculateStats(filteredHistory, history), [filteredHistory, history]);
  const stats = serverStats ?? localStats;

  const periods: { label: string; value: 7 | 30 | 90 | null }[] = [
    { label: t('views.period_7d'), value: 7 },
    { label: t('views.period_30d'), value: 30 },
    { label: t('views.period_90d'), value: 90 },
    { label: t('views.period_all'), value: null }
  ];

  const handleManualSync = async () => {
    setIsSyncing(true);
    try {
      await syncHistoryWithServer();
      await useHoladStore.getState().triggerManualSync();
      if (isAuthenticated) {
        const data = await fetchUserStats(period);
        if (data) setServerStats(data);
      }
      // wait a bit for animation
      await new Promise(r => setTimeout(r, 1000));
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <div className="flex flex-col px-6 pt-[calc(1.5rem+var(--safe-area-inset-top))] md:pt-6 pb-safe-nav md:pb-32 overflow-y-auto overflow-x-hidden w-full h-full text-foreground bg-background/50">
      <div className="flex flex-col md:flex-row md:items-center justify-between mb-8 gap-4">
        <div className="flex items-center gap-3 relative">
          <button onClick={() => navigate(-1)} className="md:hidden p-2 -ml-2 text-secondary hover:text-foreground transition-colors">
            <ChevronLeft size={28} />
          </button>
          <div className="w-12 h-12 rounded-2xl bg-primary/20 hidden md:flex items-center justify-center text-primary shrink-0">
            <Clock size={28} />
          </div>
          <div>
            <h1 className="text-2xl md:text-3xl font-bold tracking-tight">{t('views.history_title')}</h1>
            <p className="text-secondary text-sm font-medium mt-1">{t('views.history_desc')}</p>
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-2 lg:gap-3 w-full md:w-auto">
          <button 
            onClick={handleManualSync}
            disabled={isSyncing}
            className="p-2 rounded-xl bg-foreground/5 hover:bg-foreground/10 transition-colors text-secondary hover:text-foreground shrink-0 disabled:opacity-50"
            title={t('views.manual_sync') || "Sync History"}
          >
            <RefreshCw size={20} className={isSyncing ? "animate-spin" : ""} />
          </button>
          <Dropdown
            options={periods}
            value={period}
            onChange={(val) => setPeriod(val)}
            className="flex-1 md:w-40"
          />
          <Dropdown
            options={[5, 10, 20, 50].map(l => ({ label: `${t('views.top')}${l}`, value: l }))}
            value={topLimit}
            onChange={(val) => setTopLimit(val)}
            className="w-28 md:w-32 shrink-0"
          />
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 md:gap-4 mb-8">
        <StatBlock icon={<Music size={24} />} value={stats.totalPlays} label={t('views.stat_tracks')} color="text-blue-400" bg="bg-blue-400/10" />
        <StatBlock icon={<Clock size={24} />} value={formatDuration(stats.totalListeningSeconds, t)} label={t('views.stat_time')} color="text-primary" bg="bg-primary/10" />
        <StatBlock icon={<Users size={24} />} value={stats.uniqueArtists} label={t('views.stat_artists')} color="text-pink-400" bg="bg-pink-400/10" />
        <StatBlock icon={<Flame size={24} />} value={`${stats.streak} ${t('views.days_abbr')}`} label={t('views.stat_streak')} color="text-orange-400" bg="bg-orange-400/10" />
      </div>

      <div className="flex flex-col lg:flex-row gap-8">
        <div className="flex-[1.5] flex flex-col gap-8">
          
          <section className="bg-card/80 backdrop-blur-xl border border-white/5 rounded-2xl p-5">
            <div className="flex items-center gap-2 mb-4">
              <Trophy size={20} className="text-yellow-500" />
              <h2 className="text-xl font-bold">{t('views.top_artists')}</h2>
            </div>
            <div className="flex flex-col gap-3">
              {stats.topArtists.slice(0, topLimit).map((artist, i) => {
                const [artistId, artistName] = artist.key.includes('|||') ? artist.key.split('|||') : ['', artist.key];
                return (
                <div key={artist.key} className="flex items-center justify-between p-2 rounded-xl hover:bg-foreground/5 transition-colors cursor-pointer" onClick={() => {
                  if (artistId) navigate(`/artist/${artistId}`);
                  else navigate(`/search?q=${encodeURIComponent(artistName)}`);
                }}>
                  <div className="flex items-center gap-4">
                    <span className="text-xl font-black text-foreground/20 w-6 text-center">{i + 1}</span>
                    <ArtistAvatar artistName={artistName} artistId={artistId} className="w-10 h-10 rounded-full bg-foreground/10 flex items-center justify-center overflow-hidden shrink-0" fallbackSize={20} />
                    <span className="font-bold text-[15px]">{artistName}</span>
                  </div>
                  <span className="text-sm font-bold text-secondary bg-foreground/5 px-2.5 py-1 rounded-md">{artist.count} {t('views.times')}</span>
                </div>
                );
              })}
              {stats.topArtists.length === 0 && <span className="text-secondary text-sm">{t('views.no_data')}</span>}
            </div>
          </section>

          <section className="bg-card/80 backdrop-blur-xl border border-white/5 rounded-2xl p-5">
            <div className="flex items-center gap-2 mb-4">
              <Star size={20} className="text-primary" />
              <h2 className="text-xl font-bold">{t('views.top_tracks')}</h2>
            </div>
            <div className="flex flex-col gap-2">
              {stats.topTracks.slice(0, topLimit).map((track, i) => {
                const [id, title, artist, coverArt] = track.key.split('|||');
                return (
                  <LongPressWrapper 
                    key={id} 
                    className="flex items-center p-2 rounded-xl hover:bg-foreground/5 transition-colors group cursor-pointer" 
                    onClick={() => {
                      const t = filteredHistory.find(h => h.id === id);
                      if (t) setQueueAndPlay([t], 0);
                    }}
                    onLongPress={(e: any) => {
                      e.preventDefault?.();
                      const t = filteredHistory.find(h => h.id === id);
                      openMenu(e.clientX, e.clientY, t || { id, title, artist, coverArt: getImageUrl(coverArt, 300) }, 'track');
                    }}
                  >
                    <span className="text-xl font-black text-foreground/20 w-6 text-center mr-2">{i + 1}</span>
                    <TrackImage src={getImageUrl(coverArt, 100)} className="w-10 h-10 rounded-md mr-3 object-cover shadow-sm" alt={title} trackId={id} />
                    <div className="flex flex-col min-w-0 flex-1">
                      <span className="flex items-center gap-2 font-bold text-[15px] truncate">
                        <span className="truncate">{title}</span>
                        {isItemDownloaded(downloads, id, undefined, { id, title, artist, coverArt }) && <Download size={14} className="text-primary shrink-0" />}
                      </span>
                      <ArtistLinks artistString={artist} className="text-xs text-secondary truncate" />
                    </div>
                    <span className="text-sm font-bold text-secondary bg-foreground/5 px-2.5 py-1 rounded-md">{track.count} {t('views.times')}</span>
                  </LongPressWrapper>
                );
              })}
              {stats.topTracks.length === 0 && <span className="text-secondary text-sm">{t('views.no_data')}</span>}
            </div>
          </section>

          <section className="bg-card/80 backdrop-blur-xl border border-white/5 rounded-2xl p-5">
            <div className="flex items-center gap-2 mb-4">
              <Disc size={20} className="text-purple-400" />
              <h2 className="text-xl font-bold">{t('views.top_albums')}</h2>
            </div>
            <div className="flex flex-col gap-2">
              {stats.topAlbums.slice(0, topLimit).map((album, i) => {
                const [id, title, artist, coverArt] = album.key.split('|||');
                return (
                  <LongPressWrapper 
                    key={id} 
                    className="flex items-center p-2 rounded-xl hover:bg-foreground/5 transition-colors group cursor-pointer" 
                    onClick={() => navigate(`/album/${id}`)}
                    onLongPress={(e: any) => {
                      e.preventDefault?.();
                      openMenu(e.clientX, e.clientY, { id, name: title, title, artist, coverArt: getImageUrl(coverArt || id, 300) }, 'album');
                    }}
                  >
                    <span className="text-xl font-black text-foreground/20 w-6 text-center mr-2">{i + 1}</span>
                    <TrackImage src={getImageUrl(coverArt || id, 100)} className="w-10 h-10 rounded-md mr-3 object-cover shadow-sm" alt={title} trackId={id} />
                    <div className="flex flex-col min-w-0 flex-1">
                      <span className="font-bold text-[15px] truncate">{title}</span>
                      <ArtistLinks artistString={artist} className="text-xs text-secondary truncate" />
                    </div>
                    <span className="text-sm font-bold text-secondary bg-foreground/5 px-2.5 py-1 rounded-md">{album.count} {t('views.times')}</span>
                  </LongPressWrapper>
                );
              })}
              {stats.topAlbums.length === 0 && <span className="text-secondary text-sm">{t('views.no_data')}</span>}
            </div>
          </section>
        </div>

        <div className="flex-1 flex flex-col">
          <section className="bg-card/80 backdrop-blur-xl border border-white/5 rounded-2xl p-5 flex-1 flex flex-col h-[600px]">
            <div className="flex items-center gap-2 mb-4">
              <Calendar size={20} className="text-green-400" />
              <h2 className="text-xl font-bold">{t('views.recently_played')}</h2>
            </div>
            
            <div className="flex flex-col overflow-y-auto hide-scrollbar gap-1 pr-2">
              {filteredHistory.slice(0, 100).map((entry, idx) => (
                <LongPressWrapper 
                  key={entry.playedAt.toString() + idx} 
                  className="flex items-center p-2 rounded-xl hover:bg-foreground/5 transition-colors cursor-pointer group"
                  onClick={() => setQueueAndPlay([entry], 0)}
                  onLongPress={(e: any) => {
                    e.preventDefault?.();
                    openMenu(e.clientX, e.clientY, { ...entry, coverArt: getImageUrl(entry.coverArt || entry.id, 300) }, 'track');
                  }}
                >
                  <div className="relative w-12 h-12 mr-3 flex-shrink-0">
                    <TrackImage src={getImageUrl(entry.coverArt || entry.id, 100)} className="w-full h-full rounded-md object-cover" alt={entry.title} trackId={entry.id} />
                    <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 rounded-md transition-opacity">
                      <Play fill="currentColor" size={20} className="text-secondary" />
                    </div>
                  </div>
                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="flex items-center gap-2 font-bold text-[14px] truncate">
                      <span className="truncate">{entry.title}</span>
                      {isItemDownloaded(downloads, entry.id, entry.albumId, entry) && <Download size={14} className="text-primary shrink-0" />}
                    </span>
                    <ArtistLinks artistString={entry.artist} className="text-[12px] text-secondary truncate" />
                  </div>
                  <span className="text-[11px] font-medium text-secondary/60 whitespace-nowrap ml-2">
                    {timeAgo(entry.playedAt, t)}
                  </span>
                </LongPressWrapper>
              ))}
              {filteredHistory.length === 0 && (
                <div className="flex flex-col items-center justify-center flex-1 text-secondary opacity-50 py-20">
                  <Clock size={48} className="mb-4" />
                  <span className="font-bold text-lg">{t('views.history_empty')}</span>
                </div>
              )}
            </div>
          </section>
        </div>

      </div>
    </div>
  );
}

function StatBlock({ icon, value, label, color, bg }: { icon: React.ReactNode, value: string | number, label: string, color: string, bg: string }) {
  return (
    <div className="bg-card/80 backdrop-blur-xl border border-white/5 rounded-2xl p-3 md:p-5 flex items-center gap-3 md:gap-4 hover:-translate-y-1 transition-transform">
      <div className={`w-10 h-10 md:w-12 md:h-12 rounded-full ${bg} ${color} flex items-center justify-center flex-shrink-0`}>
        {icon}
      </div>
      <div className="flex flex-col min-w-0">
        <span className="text-lg md:text-2xl font-black leading-tight text-white">{value}</span>
        <span className="text-xs md:text-sm font-medium text-secondary truncate">{label}</span>
      </div>
    </div>
  );
}
