import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { Track } from './playerStore';
import { isClientOffline } from '../utils/networkStatus';

export interface PlayHistoryEntry extends Track {
  playedAt: number; // timestamp
}

interface HistoryState {
  history: PlayHistoryEntry[];
  pendingOfflineHistory: PlayHistoryEntry[];
  addTrackToHistory: (track: Track, customPlayedAt?: number) => void;
  setHistory: (entries: PlayHistoryEntry[]) => void;
  syncHistoryData: (entries: PlayHistoryEntry[]) => void;
  addPendingOfflineHistory: (entry: PlayHistoryEntry) => void;
  removePendingOfflineHistory: (trackId: string, playedAt: number) => void;
  clearPendingOfflineHistory: () => void;
  clearHistory: () => void;
}

export const useHistoryStore = create<HistoryState>()(
  persist(
    (set) => ({
      history: [],
      pendingOfflineHistory: [],
      addTrackToHistory: (track, customPlayedAt) => {
        const offline = isClientOffline();
        set((state) => {
          const now = customPlayedAt || Date.now();
          
          // Prevent duplicate logging if the same track was added less than 5 minutes ago
          const lastEntry = state.history[0];
          if (lastEntry && lastEntry.id === track.id && (now - lastEntry.playedAt) < 5 * 60 * 1000) {
             return state;
          }

          const newEntry: PlayHistoryEntry = {
            ...track,
            playedAt: now,
          };

          // Keep up to 500 recent plays
          const newHistory = [newEntry, ...state.history].slice(0, 500);

          let nextPending = state.pendingOfflineHistory;
          if (offline) {
            const alreadyPending = nextPending.some(
              (p) => p.id === newEntry.id && Math.abs(p.playedAt - newEntry.playedAt) < 5000
            );
            if (!alreadyPending) {
              nextPending = [newEntry, ...nextPending].slice(0, 5000);
            }
          }
          
          return { history: newHistory, pendingOfflineHistory: nextPending };
        });
      },
      setHistory: (entries) => {
        const safeEntries = Array.isArray(entries) ? [...entries] : [];
        safeEntries.sort((a, b) => b.playedAt - a.playedAt);
        const deduped: PlayHistoryEntry[] = [];
        for (const e of safeEntries) {
          const isDuplicate = deduped.some(existing =>
            existing.id === e.id &&
            Math.abs(existing.playedAt - e.playedAt) < 5 * 60 * 1000
          );
          if (!isDuplicate) {
            deduped.push(e);
          }
        }
        set({ history: deduped.slice(0, 500) });
      },
      syncHistoryData: (entries) => {
        set((state) => {
          const merged = [...state.history, ...entries];
          // Sort descending by playedAt
          merged.sort((a, b) => b.playedAt - a.playedAt);
          
          const newHistory: PlayHistoryEntry[] = [];
          
          for (const e of merged) {
            // Deduplicate if same track was played within 5 minutes
            const isDuplicate = newHistory.some(existing => 
              existing.id === e.id && 
              Math.abs(existing.playedAt - e.playedAt) < 5 * 60 * 1000
            );
            
            if (!isDuplicate) {
              newHistory.push(e);
            }
          }
          
          return { history: newHistory.slice(0, 500) };
        });
      },
      addPendingOfflineHistory: (entry) => {
        set((state) => {
          const exists = state.pendingOfflineHistory.some(
            (p) => p.id === entry.id && Math.abs(p.playedAt - entry.playedAt) < 5000
          );
          if (exists) return state;
          return {
            pendingOfflineHistory: [entry, ...state.pendingOfflineHistory].slice(0, 5000),
          };
        });
      },
      removePendingOfflineHistory: (trackId, playedAt) => {
        set((state) => ({
          pendingOfflineHistory: state.pendingOfflineHistory.filter(
            (p) => !(p.id === trackId && Math.abs(p.playedAt - playedAt) < 5000)
          ),
        }));
      },
      clearPendingOfflineHistory: () => set({ pendingOfflineHistory: [] }),
      clearHistory: () => set({ history: [], pendingOfflineHistory: [] }),
    }),
    {
      name: 'holad-history',
      storage: createJSONStorage(() => localStorage),
    }
  )
);

// --- Analytical Helper Functions ---

export function formatLocalDate(ts: number = Date.now()): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getFilteredHistory(history: PlayHistoryEntry[], days: number | null): PlayHistoryEntry[] {
  if (days === null) return history;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return history.filter(h => h.playedAt >= cutoff);
}

export function calculateStats(history: PlayHistoryEntry[], fullHistoryForStreak?: PlayHistoryEntry[]) {
  let totalListeningSeconds = 0;
  const artistCounts = new Map<string, number>();
  const trackCounts = new Map<string, number>();
  const albumCounts = new Map<string, number>();

  // Helper maps for case-insensitive tracking and metadata consolidation
  const artistCaseMap = new Map<string, string>(); // lowercase -> original case
  const artistIdMap = new Map<string, string>(); // lowercase -> first seen artistId
  const trackMetaMap = new Map<string, { title: string; artist: string; coverArt: string; playedAt: number }>();

  history.forEach(entry => {
    totalListeningSeconds += entry.duration || 0;

    // Top Artist
    if (entry.artist) {
      const artistParts = entry.artist.split(/\s*[;\\/,•]\s*|\s+feat\.?\s+|\s+ft\.?\s+|\s*&\s*|\s+x\s+/i)
        .map(p => p.trim())
        .filter(p => p.length > 0);

      artistParts.forEach((part, index) => {
        const lowerPart = part.toLowerCase();
        // Remember original case if not seen
        if (!artistCaseMap.has(lowerPart)) {
          artistCaseMap.set(lowerPart, part);
        }
        if (index === 0 && entry.artistId && !artistIdMap.has(lowerPart)) {
          artistIdMap.set(lowerPart, entry.artistId);
        }

        // Key by lowerPart only so solo + feat tracks merge cleanly
        artistCounts.set(lowerPart, (artistCounts.get(lowerPart) || 0) + 1);
      });
    }

    // Top Track (group by entry.id, retaining latest metadata)
    const trackKey = `${entry.id}`;
    trackCounts.set(trackKey, (trackCounts.get(trackKey) || 0) + 1);
    const existingMeta = trackMetaMap.get(trackKey);
    if (!existingMeta || entry.playedAt >= existingMeta.playedAt) {
      trackMetaMap.set(trackKey, {
        title: entry.title || '',
        artist: entry.artist || '',
        coverArt: entry.coverArt || '',
        playedAt: entry.playedAt,
      });
    }

    // Top Album
    if (entry.album) {
      let existingKey = '';
      if (entry.albumId) {
         existingKey = Array.from(albumCounts.keys()).find(k => k.startsWith(`${entry.albumId}|||`)) || '';
      } else {
         existingKey = Array.from(albumCounts.keys()).find(k => k.startsWith(`|||${entry.album}|||`)) || '';
      }
      if (!existingKey) {
         existingKey = `${entry.albumId || ''}|||${entry.album}|||${entry.artist || ''}|||${entry.coverArt || ''}`;
      }
      albumCounts.set(existingKey, (albumCounts.get(existingKey) || 0) + 1);
    }
  });

  const getTop = (map: Map<string, number>, limit = 5) => {
    return Array.from(map.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, count]) => ({ key, count }));
  };

  const getTopTracks = (limit = 5) => {
    return Array.from(trackCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id, count]) => {
        const meta = trackMetaMap.get(id);
        return {
          key: `${id}|||${meta?.title || ''}|||${meta?.artist || ''}|||${meta?.coverArt || ''}`,
          count,
        };
      });
  };

  const getTopArtists = (limit = 5) => {
    return Array.from(artistCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([lowerKey, count]) => {
        const displayName = artistCaseMap.get(lowerKey) || lowerKey;
        const id = artistIdMap.get(lowerKey);
        return {
          key: id ? `${id}|||${displayName}` : displayName,
          count,
        };
      });
  };

  // Daily tracking for streaks using local calendar dates
  const streakSource = fullHistoryForStreak || history;
  const dailyPlays = new Set<string>();
  streakSource.forEach(entry => {
    dailyPlays.add(formatLocalDate(entry.playedAt));
  });

  // Calculate Streak via pure local calendar day stepping
  let streak = 0;
  const now = new Date();
  const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayStr = formatLocalDate(cursor.getTime());

  if (dailyPlays.has(todayStr)) {
    while (dailyPlays.has(formatLocalDate(cursor.getTime()))) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }
  } else {
    cursor.setDate(cursor.getDate() - 1);
    while (dailyPlays.has(formatLocalDate(cursor.getTime()))) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    }
  }

  return {
    totalPlays: history.length,
    totalListeningSeconds,
    uniqueArtists: artistCounts.size,
    streak,
    topArtists: getTopArtists(50),
    topTracks: getTopTracks(50),
    topAlbums: getTop(albumCounts, 50)
  };
}
