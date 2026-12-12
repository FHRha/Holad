import { db } from '../connection.js';

function tableExists(tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

export function deleteUserData(userId: string): void {
  if (!userId) return;
  try {
    db.prepare('DELETE FROM exclusions WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM history WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM preferences WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM playback_state WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM integrations WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE user_id = ?)').run(userId);
    db.prepare('DELETE FROM playlists WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM friends WHERE user_id = ? OR friend_id = ?').run(userId, userId);
    if (tableExists('library_sync_state')) {
      db.prepare('DELETE FROM library_sync_state WHERE user_id = ? OR id = ?').run(userId, userId);
    }
    for (const table of ['cached_tracks', 'cached_albums', 'cached_artists']) {
      if (tableExists(table)) {
        db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
      }
    }
    db.prepare('DELETE FROM users WHERE user_id = ?').run(userId);
  } catch (err) {
    console.error(`[DB] Failed to delete user data for ${userId}:`, err);
  }
}
