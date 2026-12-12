import { db, type SqliteDatabase } from '../connection.js';
import { ensureUserExists } from './socialTable.js';
import type { HistoryRecord, UserStats } from '../types.js';

export const LOCAL_DATE_REGEX = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_DURATION_SECONDS = 86400;
const MAX_FUTURE_SKEW_MS = 60_000;
const MAX_BATCH_SIZE = 5000;
const DEFAULT_HISTORY_RETENTION = 500;

export interface NormalizedArtist {
  key: string;
  name: string;
  artistId: string | null;
}

/**
 * Splits a multi-artist string on common separators and deduplicates by lowercase name,
 * preserving primaryArtistId only for the primary (index 0) artist.
 */
export function splitAndNormalizeArtists(
  artistStr?: string,
  primaryArtistId?: string | null
): NormalizedArtist[] {
  if (!artistStr || typeof artistStr !== 'string') return [];

  const parts = artistStr
    .split(/\s*(?:;|\/|,|•|&|\b(?:feat|ft)\.?(?=\s|$)|\s+x\s+)\s*/i)
    .map(p => p.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const result: NormalizedArtist[] = [];

  for (let i = 0; i < parts.length; i++) {
    const name = parts[i] ?? '';
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    result.push({
      key,
      name,
      artistId: i === 0 && primaryArtistId ? String(primaryArtistId) : null,
    });
  }

  return result;
}

/**
 * Clamps track duration to a finite integer in [0, 86400] seconds.
 */
export function clampDuration(duration: unknown): number {
  const n = Number(duration);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_DURATION_SECONDS, Math.round(n));
}

/**
 * Clamps played_at timestamp to (0, now + 60_000].
 */
export function clampPlayedAt(playedAt: unknown, now = Date.now()): number {
  const n = Number(playedAt);
  if (!Number.isFinite(n) || n <= 0) return now;
  return Math.min(Math.round(n), now + MAX_FUTURE_SKEW_MS);
}

/**
 * Formats a Unix ms timestamp as UTC YYYY-MM-DD.
 */
export function formatUtcYmd(ts: number): string {
  const safeTs = Number.isFinite(ts) ? ts : Date.now();
  return new Date(safeTs).toISOString().slice(0, 10);
}

function parseYmdParts(ymd: string): [number, number, number] {
  const parts = ymd.split('-');
  return [Number(parts[0] ?? 0), Number(parts[1] ?? 0), Number(parts[2] ?? 0)];
}

function isValidCalendarYmd(ymd: string): boolean {
  if (!LOCAL_DATE_REGEX.test(ymd)) return false;
  const [y, m, d] = parseYmdParts(ymd);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Validates client-supplied localDate (YYYY-MM-DD) and ensures it is within +-2 days
 * of fallbackTs to prevent arbitrary past/future date poisoning.
 */
export function sanitizeLocalDate(localDate: unknown, fallbackTs: number): string {
  const fallbackYmd = formatUtcYmd(fallbackTs);
  if (typeof localDate !== 'string' || !isValidCalendarYmd(localDate)) {
    return fallbackYmd;
  }

  const [y, m, d] = parseYmdParts(localDate);
  const [fy, fm, fd] = parseYmdParts(fallbackYmd);
  const parsedMs = Date.UTC(y, m - 1, d);
  const fallbackDayMs = Date.UTC(fy, fm - 1, fd);

  if (Math.abs(parsedMs - fallbackDayMs) > 2 * 86_400_000) {
    return fallbackYmd;
  }

  return localDate;
}

/**
 * Pure YYYY-MM-DD calendar arithmetic without local timezone or DST drift.
 */
function addDaysToYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = parseYmdParts(ymd);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export interface StatsEntryInput {
  song_id: string;
  title?: string | null | undefined;
  artist?: string | null | undefined;
  album?: string | null | undefined;
  album_id?: string | null | undefined;
  artist_id?: string | null | undefined;
  cover_art?: string | null | undefined;
}

/**
 * Atomically increments stats_daily and stats_plays for a single play event.
 */
export function recordStatsPlay(
  database: SqliteDatabase,
  userId: string,
  entry: StatsEntryInput,
  playedAt: number,
  localDate: string,
  duration: number,
  now = Date.now()
): void {
  const period = localDate.slice(0, 7);

  database.prepare(`
    INSERT INTO stats_daily (user_id, local_date, plays, listening_seconds, updated_at)
    VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(user_id, local_date) DO UPDATE SET
      plays = stats_daily.plays + 1,
      listening_seconds = stats_daily.listening_seconds + excluded.listening_seconds,
      updated_at = MAX(stats_daily.updated_at, excluded.updated_at)
  `).run(userId, localDate, duration, now);

  const upsertPlayStmt = database.prepare(`
    INSERT INTO stats_plays (
      user_id, period, entity_type, entity_key, entity_id,
      title, subtitle, cover_art, play_count, listening_seconds, last_played_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(user_id, period, entity_type, entity_key) DO UPDATE SET
      entity_id = COALESCE(stats_plays.entity_id, excluded.entity_id),
      title = CASE
        WHEN excluded.last_played_at >= stats_plays.last_played_at AND excluded.title != ''
        THEN excluded.title
        ELSE stats_plays.title
      END,
      subtitle = CASE
        WHEN excluded.last_played_at >= stats_plays.last_played_at AND excluded.subtitle IS NOT NULL AND excluded.subtitle != ''
        THEN excluded.subtitle
        ELSE stats_plays.subtitle
      END,
      cover_art = COALESCE(excluded.cover_art, stats_plays.cover_art),
      play_count = stats_plays.play_count + 1,
      listening_seconds = stats_plays.listening_seconds + excluded.listening_seconds,
      last_played_at = MAX(stats_plays.last_played_at, excluded.last_played_at)
  `);

  const title = entry.title || '';
  const artistStr = entry.artist || '';
  const coverArt = entry.cover_art || null;

  // 1. Track stat
  upsertPlayStmt.run(
    userId,
    period,
    'track',
    entry.song_id,
    entry.song_id,
    title,
    artistStr,
    coverArt,
    duration,
    playedAt
  );

  // 2. Artist stats (normalized & deduplicated)
  const artists = splitAndNormalizeArtists(artistStr, entry.artist_id);
  for (const art of artists) {
    upsertPlayStmt.run(
      userId,
      period,
      'artist',
      art.key,
      art.artistId,
      art.name,
      null,
      coverArt,
      duration,
      playedAt
    );
  }

  // 3. Album stat
  const albumName = (entry.album || '').trim();
  if (albumName) {
    const albumKey = entry.album_id ? String(entry.album_id) : albumName.toLowerCase();
    upsertPlayStmt.run(
      userId,
      period,
      'album',
      albumKey,
      entry.album_id || null,
      albumName,
      artistStr,
      coverArt,
      duration,
      playedAt
    );
  }
}

export function pruneUserHistory(userId: string, maxEntries = DEFAULT_HISTORY_RETENTION): void {
  userId = (userId || '').trim().toLowerCase();
  if (!userId) return;
  try {
    db.prepare(`
      DELETE FROM history 
      WHERE user_id = ? AND rowid NOT IN (
        SELECT rowid FROM history WHERE user_id = ? ORDER BY played_at DESC LIMIT ?
      )
    `).run(userId, userId, maxEntries);
  } catch (err) {
    console.error(`[DB] Error pruning history for user ${userId}:`, err);
  }
}

export function addHistoryEntry(userId: string, entry: HistoryRecord): boolean {
  userId = (userId || '').trim().toLowerCase();
  if (!userId || !entry || !entry.song_id) return false;
  ensureUserExists(userId);

  const now = Date.now();
  const playedAt = clampPlayedAt(entry.played_at, now);
  const duration = clampDuration(entry.duration);
  const localDate = sanitizeLocalDate(entry.local_date, playedAt);

  const tx = db.transaction(() => {
    // Deduplication: check last played track for this user with same song_id
    const lastEntry = db.prepare(`
      SELECT song_id, played_at FROM history 
      WHERE user_id = ? AND song_id = ? 
      ORDER BY played_at DESC LIMIT 1
    `).get(userId, entry.song_id) as { song_id: string; played_at: number | string } | undefined;

    if (lastEntry) {
      const lastTime = typeof lastEntry.played_at === 'number'
        ? lastEntry.played_at
        : new Date(lastEntry.played_at).getTime();
      if (Math.abs(playedAt - lastTime) < 5 * 60 * 1000) {
        return false; // Skip duplicate within 5 mins
      }
    }

    db.prepare(`
      INSERT INTO history (user_id, song_id, title, artist, album, album_id, artist_id, duration, cover_art, played_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      entry.song_id,
      entry.title || '',
      entry.artist || '',
      entry.album || '',
      entry.album_id || null,
      entry.artist_id || null,
      duration,
      entry.cover_art || null,
      playedAt
    );

    recordStatsPlay(db, userId, entry, playedAt, localDate, duration, now);
    pruneUserHistory(userId, DEFAULT_HISTORY_RETENTION);
    return true;
  });

  return tx();
}

export function addHistoryBatch(userId: string, entries: HistoryRecord[]): number {
  userId = (userId || '').trim().toLowerCase();
  if (!userId || !Array.isArray(entries) || entries.length === 0) return 0;
  ensureUserExists(userId);

  const cappedEntries = entries.slice(0, MAX_BATCH_SIZE);
  const now = Date.now();
  let insertedCount = 0;

  const insertStmt = db.prepare(`
    INSERT INTO history (user_id, song_id, title, artist, album, album_id, artist_id, duration, cover_art, played_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const sorted = [...cappedEntries].sort((a, b) => (a.played_at || 0) - (b.played_at || 0));

  const transaction = db.transaction(() => {
    for (const entry of sorted) {
      if (!entry || !entry.song_id) continue;
      const playedAt = clampPlayedAt(entry.played_at, now);
      const duration = clampDuration(entry.duration);
      const localDate = sanitizeLocalDate(entry.local_date, playedAt);

      const lastEntry = db.prepare(`
        SELECT song_id, played_at FROM history 
        WHERE user_id = ? AND song_id = ? 
        ORDER BY played_at DESC LIMIT 1
      `).get(userId, entry.song_id) as { song_id: string; played_at: number | string } | undefined;

      if (lastEntry) {
        const lastTime = typeof lastEntry.played_at === 'number'
          ? lastEntry.played_at
          : new Date(lastEntry.played_at).getTime();
        if (Math.abs(playedAt - lastTime) < 5 * 60 * 1000) {
          continue;
        }
      }

      insertStmt.run(
        userId,
        entry.song_id,
        entry.title || '',
        entry.artist || '',
        entry.album || '',
        entry.album_id || null,
        entry.artist_id || null,
        duration,
        entry.cover_art || null,
        playedAt
      );

      recordStatsPlay(db, userId, entry, playedAt, localDate, duration, now);
      insertedCount++;
    }

    pruneUserHistory(userId, DEFAULT_HISTORY_RETENTION);
  });

  transaction();
  return insertedCount;
}

export function getHistory(userId: string, since?: number, limit = DEFAULT_HISTORY_RETENTION): HistoryRecord[] {
  userId = (userId || '').trim().toLowerCase();
  if (!userId) return [];
  ensureUserExists(userId);

  const safeLimit = Math.min(Math.max(1, limit), 5000);

  let rows: any[];
  if (since !== undefined && since !== null && !isNaN(since)) {
    rows = db.prepare(`
      SELECT rowid as id, song_id, title, artist, album, album_id, artist_id, duration, cover_art, played_at 
      FROM history 
      WHERE user_id = ? AND played_at > ? 
      ORDER BY played_at DESC 
      LIMIT ?
    `).all(userId, since, safeLimit);
  } else {
    rows = db.prepare(`
      SELECT rowid as id, song_id, title, artist, album, album_id, artist_id, duration, cover_art, played_at 
      FROM history 
      WHERE user_id = ? 
      ORDER BY played_at DESC 
      LIMIT ?
    `).all(userId, safeLimit);
  }

  return rows.map(r => ({
    id: r.id,
    song_id: r.song_id,
    title: r.title || '',
    artist: r.artist || '',
    album: r.album || '',
    album_id: r.album_id || undefined,
    artist_id: r.artist_id || undefined,
    duration: r.duration || 0,
    cover_art: r.cover_art || undefined,
    played_at: typeof r.played_at === 'number' ? r.played_at : new Date(r.played_at).getTime()
  }));
}

export function clearUserHistory(userId: string): void {
  userId = (userId || '').trim().toLowerCase();
  if (!userId) return;
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM history WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM stats_daily WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM stats_plays WHERE user_id = ?').run(userId);
  });
  tx();
}

interface AggregatedPlayRow {
  entity_key: string;
  entity_id: string | null;
  title: string;
  subtitle: string | null;
  cover_art: string | null;
  count: number;
}

export function getUserStats(
  userId: string,
  periodDays: 7 | 30 | 90 | 365 | null,
  clientLocalDate?: string
): UserStats {
  userId = (userId || '').trim().toLowerCase();
  if (!userId) {
    return {
      totalPlays: 0,
      totalListeningSeconds: 0,
      uniqueArtists: 0,
      streak: 0,
      topArtists: [],
      topTracks: [],
      topAlbums: [],
    };
  }

  const today = sanitizeLocalDate(clientLocalDate, Date.now());
  const cutoffDate = periodDays !== null ? addDaysToYmd(today, -(periodDays - 1)) : null;
  const cutoffMonth = cutoffDate ? cutoffDate.slice(0, 7) : null;

  // 1. Streak across ALL stats_daily rows using pure YYYY-MM-DD calendar math
  const dailyRows = db.prepare(`
    SELECT local_date
    FROM stats_daily
    WHERE user_id = ? AND plays > 0
  `).all(userId) as { local_date: string }[];

  const activeDates = new Set(dailyRows.map(r => r.local_date));
  const yesterday = addDaysToYmd(today, -1);

  let streak = 0;
  let cursor: string | null = activeDates.has(today)
    ? today
    : activeDates.has(yesterday)
      ? yesterday
      : null;

  while (cursor && activeDates.has(cursor)) {
    streak++;
    cursor = addDaysToYmd(cursor, -1);
  }

  // 2. Total plays & listening seconds from stats_daily
  const totalsRow = (cutoffDate
    ? db.prepare(`
        SELECT
          COALESCE(SUM(plays), 0) AS totalPlays,
          COALESCE(SUM(listening_seconds), 0) AS totalListeningSeconds
        FROM stats_daily
        WHERE user_id = ? AND local_date >= ?
      `).get(userId, cutoffDate)
    : db.prepare(`
        SELECT
          COALESCE(SUM(plays), 0) AS totalPlays,
          COALESCE(SUM(listening_seconds), 0) AS totalListeningSeconds
        FROM stats_daily
        WHERE user_id = ?
      `).get(userId)) as { totalPlays: number; totalListeningSeconds: number };

  // 3. Unique artists from stats_plays
  const uniqueArtistsRow = (cutoffMonth
    ? db.prepare(`
        SELECT COUNT(DISTINCT entity_key) AS cnt
        FROM stats_plays
        WHERE user_id = ? AND entity_type = 'artist' AND period >= ?
      `).get(userId, cutoffMonth)
    : db.prepare(`
        SELECT COUNT(DISTINCT entity_key) AS cnt
        FROM stats_plays
        WHERE user_id = ? AND entity_type = 'artist'
      `).get(userId)) as { cnt: number };

  // 4. Top artists, tracks, albums (LIMIT 50)
  const queryTop = (entityType: 'artist' | 'track' | 'album'): AggregatedPlayRow[] => {
    if (cutoffMonth) {
      return db.prepare(`
        SELECT
          entity_key,
          MAX(entity_id) AS entity_id,
          MAX(title) AS title,
          MAX(subtitle) AS subtitle,
          MAX(cover_art) AS cover_art,
          SUM(play_count) AS count
        FROM stats_plays
        WHERE user_id = ? AND entity_type = ? AND period >= ?
        GROUP BY entity_key
        ORDER BY count DESC, MAX(last_played_at) DESC
        LIMIT 50
      `).all(userId, entityType, cutoffMonth) as AggregatedPlayRow[];
    }
    return db.prepare(`
      SELECT
        entity_key,
        MAX(entity_id) AS entity_id,
        MAX(title) AS title,
        MAX(subtitle) AS subtitle,
        MAX(cover_art) AS cover_art,
        SUM(play_count) AS count
      FROM stats_plays
      WHERE user_id = ? AND entity_type = ?
      GROUP BY entity_key
      ORDER BY count DESC, MAX(last_played_at) DESC
      LIMIT 50
    `).all(userId, entityType) as AggregatedPlayRow[];
  };

  const topArtists = queryTop('artist').map(r => ({
    key: r.entity_id ? `${r.entity_id}|||${r.title}` : r.title,
    count: r.count,
  }));

  const topTracks = queryTop('track').map(r => ({
    key: `${r.entity_id || r.entity_key}|||${r.title}|||${r.subtitle || ''}|||${r.cover_art || ''}`,
    count: r.count,
  }));

  const topAlbums = queryTop('album').map(r => ({
    key: `${r.entity_id || ''}|||${r.title}|||${r.subtitle || ''}|||${r.cover_art || ''}`,
    count: r.count,
  }));

  return {
    totalPlays: totalsRow.totalPlays || 0,
    totalListeningSeconds: totalsRow.totalListeningSeconds || 0,
    uniqueArtists: uniqueArtistsRow.cnt || 0,
    streak,
    topArtists,
    topTracks,
    topAlbums,
  };
}
