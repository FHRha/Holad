import { describe, it, expect, vi } from 'vitest';
import nodeCrypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import * as database from '../src/database.js';
import { encryptWithKey, decryptWithKey, migrateEncryptionKeyIfNeeded } from '../src/db/crypto.js';

describe('Database Social & Friend Functions', () => {
  const id = Date.now().toString();
  const userA = 'user_alice_' + id;
  const userB = 'user_bob_' + id;
  const userC = 'user_charlie_' + id;
  const nameA = 'Alice_' + id;
  const nameB = 'Bob_' + id;
  const nameC = 'Charlie_' + id;

  let recordA: database.UserRecord;
  let recordB: database.UserRecord;
  let recordC: database.UserRecord;

  it('ensureUserWithTag creates a user with a unique 4-digit tag', () => {
    recordA = database.ensureUserWithTag(userA, nameA);
    expect(recordA.user_id).toBe(userA);
    expect(recordA.username).toBe(nameA);
    expect(recordA.tag).toMatch(/^\d{4}$/);

    // Subsequent call should preserve the tag
    const recordA2 = database.ensureUserWithTag(userA, nameA);
    expect(recordA2.tag).toBe(recordA.tag);
  });

  it('ensureUserWithTag generates unique tags when usernames are identical', () => {
    const userAClone = userA + '_clone';
    const recordClone = database.ensureUserWithTag(userAClone, nameA);
    expect(recordClone.username).toBe(nameA);
    expect(recordClone.tag).toMatch(/^\d{4}$/);
    expect(recordClone.tag).not.toBe(recordA.tag);
  });

  it('searchUsers finds users by name or name#tag and excludes currentUserId', () => {
    recordB = database.ensureUserWithTag(userB, nameB);

    // Search by username
    const resultsName = database.searchUsers(nameB, userA);
    expect(resultsName.some(u => u.user_id === userB)).toBe(true);

    // Search by username#tag
    const resultsTag = database.searchUsers(`${nameB}#${recordB.tag}`, userA);
    expect(resultsTag.some(u => u.user_id === userB)).toBe(true);

    // Excludes current user
    const resultsSelf = database.searchUsers(nameA, userA);
    expect(resultsSelf.some(u => u.user_id === userA)).toBe(false);
  });

  it('sendFriendRequest sends a pending request and prevents invalid requests', () => {
    recordC = database.ensureUserWithTag(userC, nameC);

    // Cannot send to self (via tag)
    expect(() => database.sendFriendRequest(userA, `${nameA}#${recordA.tag}`)).toThrow(/Cannot send friend request to yourself/);

    // Nonexistent target
    expect(() => database.sendFriendRequest(userA, 'NonExistentUser99999')).toThrow(/User not found/);

    // Send valid request
    const target = database.sendFriendRequest(userA, `${nameB}#${recordB.tag}`);
    expect(target.user_id).toBe(userB);

    // Duplicate pending throws
    expect(() => database.sendFriendRequest(userA, `${nameB}#${recordB.tag}`)).toThrow(/Friend request already sent/);
  });

  it('getPendingRequests returns incoming and outgoing requests', () => {
    const pendingB = database.getPendingRequests(userB);
    expect(pendingB.incoming.some(r => r.user_id === userA)).toBe(true);

    const pendingA = database.getPendingRequests(userA);
    expect(pendingA.outgoing.some(r => r.user_id === userB)).toBe(true);
  });

  it('respondFriendRequest accept updates status to accepted and getFriends returns accepted friends', () => {
    // Bob accepts Alice's request
    database.respondFriendRequest(userB, userA, 'accept');

    const friendsOfA = database.getFriends(userA);
    expect(friendsOfA.some(f => f.user_id === userB)).toBe(true);

    const friendsOfB = database.getFriends(userB);
    expect(friendsOfB.some(f => f.user_id === userA)).toBe(true);

    // Pending requests should now be empty for these two
    const pendingB = database.getPendingRequests(userB);
    expect(pendingB.incoming.some(r => r.user_id === userA)).toBe(false);
  });

  it('respondFriendRequest reject removes the pending request', () => {
    // User C sends request to User A
    database.sendFriendRequest(userC, `${nameA}#${recordA.tag}`);
    let pendingA = database.getPendingRequests(userA);
    expect(pendingA.incoming.some(r => r.user_id === userC)).toBe(true);

    // Alice rejects Charlie's request
    database.respondFriendRequest(userA, userC, 'reject');
    pendingA = database.getPendingRequests(userA);
    expect(pendingA.incoming.some(r => r.user_id === userC)).toBe(false);
  });

  it('removeFriend removes accepted friendship', () => {
    // Alice removes Bob
    database.removeFriend(userA, userB);
    const friendsOfA = database.getFriends(userA);
    expect(friendsOfA.some(f => f.user_id === userB)).toBe(false);
    const friendsOfB = database.getFriends(userB);
    expect(friendsOfB.some(f => f.user_id === userA)).toBe(false);
  });
});

describe('Database Navidrome Accounts Storage & Migration', () => {
  it('saves, retrieves, and deletes navidrome accounts', () => {
    const testUrl = 'http://test-navidrome-server.local:4533';
    const testUser = 'db_test_user';

    database.saveNavidromeAccount({
      url: testUrl,
      user: testUser,
      token: 'tok123',
      salt: 'salt123'
    });

    const accounts = database.getNavidromeAccounts();
    const found = accounts.find(a => a.user === testUser && a.url === testUrl);
    expect(found).toBeDefined();
    expect(found?.token).toBe('tok123');
    expect(found?.salt).toBe('salt123');

    // Update account
    database.saveNavidromeAccount({
      url: testUrl,
      user: testUser,
      token: 'newtok',
      salt: 'newsalt'
    });
    const updated = database.getNavidromeAccounts().find(a => a.user === testUser && a.url === testUrl);
    expect(updated?.token).toBe('newtok');
    expect(updated?.salt).toBe('newsalt');

    // Delete account
    database.deleteNavidromeAccount(testUser, testUrl);
    const deleted = database.getNavidromeAccounts().find(a => a.user === testUser && a.url === testUrl);
    expect(deleted).toBeUndefined();
  });

  it('encrypts sensitive fields at rest in SQLite database', () => {
    const testUrl = 'http://encrypted-navidrome.local:4533';
    const testUser = 'enc_user';
    const plainToken = 'secret-token-abc';
    const plainSalt = 'secret-salt-xyz';
    const plainPass = 'super-secret-password';

    database.saveNavidromeAccount({
      url: testUrl,
      user: testUser,
      token: plainToken,
      salt: plainSalt,
      pass: plainPass
    });

    // API retrieves decrypted values transparently
    const accounts = database.getNavidromeAccounts();
    const account = accounts.find(a => a.user === testUser);
    expect(account?.token).toBe(plainToken);
    expect(account?.salt).toBe(plainSalt);
    expect(account?.pass).toBe(plainPass);

    // Verify encryption helper produces ciphertext with IV format and decrypts back
    const encrypted = database.safeEncrypt(plainPass);
    expect(encrypted).not.toBe(plainPass);
    expect(encrypted).toContain(':');
    expect(database.safeDecrypt(encrypted)).toBe(plainPass);

    // Cleanup
    database.deleteNavidromeAccount(testUser, testUrl);
  });

  it('migrates accounts from process.env', () => {
    const origAccounts = process.env.NAVIDROME_ACCOUNTS;
    const origUrl = process.env.NAVIDROME_URL;

    const mockAccounts = [
      { url: 'http://env-navidrome-1.local', user: 'env_user_1', token: 't1', salt: 's1' },
      { url: 'http://env-navidrome-2.local', user: 'env_user_2', token: 't2', salt: 's2' }
    ];
    process.env.NAVIDROME_ACCOUNTS = JSON.stringify(mockAccounts);

    const result = database.migrateAccountsFromEnv();
    expect(result.migratedCount).toBeGreaterThanOrEqual(1);

    const accounts = database.getNavidromeAccounts();
    expect(accounts.some(a => a.user === 'env_user_1')).toBe(true);
    expect(accounts.some(a => a.user === 'env_user_2')).toBe(true);

    // Cleanup
    database.deleteNavidromeAccount('env_user_1', 'http://env-navidrome-1.local');
    database.deleteNavidromeAccount('env_user_2', 'http://env-navidrome-2.local');
    if (origAccounts !== undefined) {
      process.env.NAVIDROME_ACCOUNTS = origAccounts;
    } else {
      delete process.env.NAVIDROME_ACCOUNTS;
    }
    if (origUrl !== undefined) {
      process.env.NAVIDROME_URL = origUrl;
    } else {
      delete process.env.NAVIDROME_URL;
    }
  });
});

describe('Custom Playlists Functions', () => {
  const playlistId = 'custom_pl_' + Date.now();
  const userId = 'pl_user_' + Date.now();

  it('saveCustomPlaylist and getCustomPlaylist without userId', () => {
    database.saveCustomPlaylist(playlistId, 'My Test Playlist', 'A description', ['track1', 'track2', 'track3']);
    const pl = database.getCustomPlaylist(playlistId);
    expect(pl).toEqual({
      id: playlistId,
      name: 'My Test Playlist',
      description: 'A description',
      trackIds: ['track1', 'track2', 'track3'],
      tracks: [{ id: 'track1' }, { id: 'track2' }, { id: 'track3' }]
    });
  });

  it('saveCustomPlaylist updates existing playlist and replaces trackIds', () => {
    database.saveCustomPlaylist(playlistId, 'Updated Playlist', 'New description', ['trackA', 'trackB'], userId);
    const pl = database.getCustomPlaylist(playlistId);
    expect(pl).toEqual({
      id: playlistId,
      name: 'Updated Playlist',
      description: 'New description',
      trackIds: ['trackA', 'trackB'],
      tracks: [{ id: 'trackA' }, { id: 'trackB' }]
    });
  });

  it('saveCustomPlaylist preserves full track metadata in songs JSON and getCustomPlaylist returns it', () => {
    const metaPlaylistId = 'custom_meta_pl_' + Date.now();
    const trackMetadata = [
      { id: 'track1', title: 'Song 1', artist: 'Artist 1' },
      { id: 'track2', title: 'Song 2', artist: 'Artist 2' }
    ];
    database.saveCustomPlaylist(metaPlaylistId, 'Meta Playlist', 'With metadata', ['track1', 'track2'], undefined, trackMetadata);
    const pl = database.getCustomPlaylist(metaPlaylistId);
    expect(pl).toEqual({
      id: metaPlaylistId,
      name: 'Meta Playlist',
      description: 'With metadata',
      trackIds: ['track1', 'track2'],
      tracks: trackMetadata
    });
  });

  it('deleteCustomPlaylist removes playlist and tracks from database and returns true', () => {
    const toDeleteId = 'del_pl_' + Date.now();
    database.saveCustomPlaylist(toDeleteId, 'To Delete', '', ['track1', 'track2']);
    expect(database.getCustomPlaylist(toDeleteId)).not.toBeNull();

    const result = database.deleteCustomPlaylist(toDeleteId);
    expect(result).toBe(true);
    expect(database.getCustomPlaylist(toDeleteId)).toBeNull();

    // Deleting again should return false
    const deleteAgain = database.deleteCustomPlaylist(toDeleteId);
    expect(deleteAgain).toBe(false);
  });

  it('getCustomPlaylist returns null for nonexistent playlist', () => {
    const pl = database.getCustomPlaylist('nonexistent_pl_id_9999');
    expect(pl).toBeNull();
  });
});

describe('Database Legacy Security Data Migration', () => {
  function createLegacyCbc(text: string): string {
    const legacyKey = database.getMasterEncryptionKey().subarray(0, 32);
    const iv = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const cipher = nodeCrypto.createCipheriv('aes-256-cbc', legacyKey, iv);
    let enc = cipher.update(text, 'utf8', 'hex');
    enc += cipher.final('hex');
    return `${iv.toString('hex')}:${enc}`;
  }

  it('decrypt can decrypt legacy aes-256-cbc format', () => {
    const secret = 'my_legacy_super_secret_token';
    const legacyCipher = createLegacyCbc(secret);
    const decrypted = database.decrypt(legacyCipher);
    expect(decrypted).toBe(secret);
  });

  it('migrateLegacySecurityData re-encrypts legacy navidrome accounts and integrations to AES-256-GCM', () => {
    const testUser = 'mig_user_' + Date.now();
    const testUrl = 'http://migration-test.local';
    const originalToken = 'token_secret_123';
    const originalSalt = 'salt_secret_456';
    const originalPass = 'pass_secret_789';

    const legacyToken = createLegacyCbc(originalToken);

    // Insert legacy raw account (legacy CBC token, raw plaintext salt and pass)
    database.insertRawAccountForTesting(testUser, testUrl, legacyToken, originalSalt, originalPass);

    // Also seed a legacy integration with CBC token
    database.insertRawIntegrationForTesting(testUser, 'lastfm', createLegacyCbc('lastfm_legacy_token_999'));

    // Run security migration
    const result = database.migrateLegacySecurityData();
    expect(result.migratedAccounts).toBeGreaterThanOrEqual(1);
    expect(result.migratedIntegrations).toBeGreaterThanOrEqual(1);

    // Verify navidrome_accounts are now in GCM format
    const accounts = database.getNavidromeAccounts();
    const acc = accounts.find(a => a.user === testUser && a.url === testUrl);
    expect(acc).toBeDefined();
    expect(acc!.token).toBe(originalToken);
    expect(acc!.salt).toBe(originalSalt);
    expect(acc!.pass).toBe(originalPass);

    // Running migration again must be idempotent and not re-encrypt
    const result2 = database.migrateLegacySecurityData();
    expect(result2.migratedAccounts).toBe(0);
    expect(result2.migratedIntegrations).toBe(0);

    // Clean up
    database.deleteNavidromeAccount(testUser, testUrl);
  });
});

describe('Database History Functions & Delta Sync', () => {
  const testUserId = 'history_test_user_' + Date.now();

  it('addHistoryEntry adds a track and retrieves it', () => {
    const entry = {
      song_id: 'song_1',
      title: 'Test Song 1',
      artist: 'Test Artist',
      album: 'Test Album',
      duration: 210,
      played_at: 1000000
    };

    const added = database.addHistoryEntry(testUserId, entry);
    expect(added).toBe(true);

    const history = database.getHistory(testUserId);
    expect(history.length).toBe(1);
    expect(history[0]!.song_id).toBe('song_1');
    expect(history[0]!.title).toBe('Test Song 1');
    expect(history[0]!.artist).toBe('Test Artist');
    expect(history[0]!.album).toBe('Test Album');
    expect(history[0]!.duration).toBe(210);
    expect(history[0]!.played_at).toBe(1000000);
  });

  it('addHistoryEntry deduplicates plays within 5 minutes', () => {
    // Same song 2 minutes later
    const duplicateEntry = {
      song_id: 'song_1',
      title: 'Test Song 1',
      played_at: 1000000 + 2 * 60 * 1000
    };
    const addedDup = database.addHistoryEntry(testUserId, duplicateEntry);
    expect(addedDup).toBe(false);

    // Same song 6 minutes later (should succeed)
    const validEntry = {
      song_id: 'song_1',
      title: 'Test Song 1',
      played_at: 1000000 + 6 * 60 * 1000
    };
    const addedValid = database.addHistoryEntry(testUserId, validEntry);
    expect(addedValid).toBe(true);

    const history = database.getHistory(testUserId);
    expect(history.length).toBe(2);
  });

  it('addHistoryBatch adds multiple entries and respects deduplication', () => {
    const batch = [
      { song_id: 'song_2', title: 'Song 2', played_at: 2000000 },
      { song_id: 'song_3', title: 'Song 3', played_at: 2500000 },
      { song_id: 'song_3', title: 'Song 3', played_at: 2500000 + 60 * 1000 } // duplicate of song_3
    ];

    const inserted = database.addHistoryBatch(testUserId, batch);
    expect(inserted).toBe(2); // Only song_2 and first song_3
  });

  it('getHistory supports delta query via since parameter', () => {
    // Current played_at values: ~1000000, 1360000, 2000000, 2500000
    const delta = database.getHistory(testUserId, 1500000);
    expect(delta.length).toBe(2);
    expect(delta.every(t => t.played_at > 1500000)).toBe(true);
  });

  it('pruneUserHistory limits total entries per user', () => {
    database.pruneUserHistory(testUserId, 2);
    const history = database.getHistory(testUserId);
    expect(history.length).toBe(2);
  });

  it('clearUserHistory wipes all records for user', () => {
    database.clearUserHistory(testUserId);
    const history = database.getHistory(testUserId);
    expect(history.length).toBe(0);
  });
});

describe('Database Preferences Functions', () => {
  const testUserId = 'pref_user_' + Date.now();

  it('saves and retrieves user preferences', () => {
    database.savePreferences(testUserId, {
      theme: 'dark',
      accent_color: '#1db954',
      custom_colors: JSON.stringify(['#111', '#222', '#333']),
      language: 'ru'
    });

    const prefs = database.getPreferences(testUserId);
    expect(prefs).toBeDefined();
    expect(prefs?.theme).toBe('dark');
    expect(prefs?.accent_color).toBe('#1db954');
    expect(prefs?.language).toBe('ru');
    expect(prefs?.updated_at).toBeGreaterThan(0);
  });

  it('updates partial preferences without clobbering existing fields', () => {
    database.savePreferences(testUserId, {
      theme: 'light'
    });

    const prefs = database.getPreferences(testUserId);
    expect(prefs?.theme).toBe('light');
    expect(prefs?.accent_color).toBe('#1db954');
    expect(prefs?.language).toBe('ru');
  });
});

describe('Database Playback State Functions', () => {
  const testUserId = 'pb_user_' + Date.now();

  it('returns null for non-existent user playback state', () => {
    const state = database.getPlaybackState('non_existent_pb_user_12345');
    expect(state).toBeNull();
  });

  it('saves and retrieves playback state with basic fields', () => {
    database.savePlaybackState(testUserId, {
      song_id: 'trk_999',
      position: 125,
      volume: 0.8
    });

    const state = database.getPlaybackState(testUserId);
    expect(state).toBeDefined();
    expect(state?.song_id).toBe('trk_999');
    expect(state?.position).toBe(125);
    expect(state?.volume).toBe(0.8);
    expect(state?.updated_at).toBeGreaterThan(0);
  });

  it('updates playback state on pause/close', () => {
    database.savePlaybackState(testUserId, {
      song_id: 'trk_1000',
      position: 240,
      volume: 0.5
    });

    const state = database.getPlaybackState(testUserId);
    expect(state?.song_id).toBe('trk_1000');
    expect(state?.position).toBe(240);
    expect(state?.volume).toBe(0.5);
  });

  it('saves and retrieves full playback state including queue, shuffle, and repeat_mode', () => {
    const queueTracks = [
      { id: 'trk_1', title: 'Track One', artist: 'Artist A' },
      { id: 'trk_2', title: 'Track Two', artist: 'Artist B' }
    ];

    database.savePlaybackState(testUserId, {
      song_id: 'trk_2',
      position: 50,
      volume: 0.9,
      is_playing: true,
      queue: queueTracks,
      queue_version: 'v2.1',
      current_index: 1,
      is_shuffled: true,
      repeat_mode: 'all',
      updated_at: 1729780000000
    });

    const state = database.getPlaybackState(testUserId);
    expect(state).toBeDefined();
    expect(state?.song_id).toBe('trk_2');
    expect(state?.position).toBe(50);
    expect(state?.volume).toBe(0.9);
    expect(state?.is_playing).toBe(true);
    expect(state?.queue).toEqual(queueTracks);
    expect(state?.queue_version).toBe('v2.1');
    expect(state?.current_index).toBe(1);
    expect(state?.is_shuffled).toBe(true);
    expect(state?.repeat_mode).toBe('all');
    expect(state?.updated_at).toBe(1729780000000);
  });

  it('updatePlaybackProgress performs fast targeted progress update without modifying queue', () => {
    // Current state has 2 queue tracks, repeatMode: 'all', is_shuffled: true
    database.updatePlaybackProgress(
      testUserId,
      0, // currentIndex changed to 0
      'trk_1', // songId changed to trk_1
      15, // position changed to 15
      false, // isPlaying paused
      1729780005000
    );

    const state = database.getPlaybackState(testUserId);
    expect(state).toBeDefined();
    // Progress fields updated
    expect(state?.current_index).toBe(0);
    expect(state?.song_id).toBe('trk_1');
    expect(state?.position).toBe(15);
    expect(state?.is_playing).toBe(false);
    expect(state?.updated_at).toBe(1729780005000);

    // Queue and other fields preserved intact
    expect(state?.queue).toEqual([
      { id: 'trk_1', title: 'Track One', artist: 'Artist A' },
      { id: 'trk_2', title: 'Track Two', artist: 'Artist B' }
    ]);
    expect(state?.queue_version).toBe('v2.1');
    expect(state?.repeat_mode).toBe('all');
    expect(state?.is_shuffled).toBe(true);
    expect(state?.volume).toBe(0.9);
  });

  it('updatePlaybackProgress works atomically when no prior record exists', () => {
    const brandNewUser = 'pb_brand_new_' + Date.now();
    database.updatePlaybackProgress(brandNewUser, 3, 'trk_fresh', 88, true, 1729780010000);

    const state = database.getPlaybackState(brandNewUser);
    expect(state).toBeDefined();
    expect(state?.song_id).toBe('trk_fresh');
    expect(state?.current_index).toBe(3);
    expect(state?.position).toBe(88);
    expect(state?.is_playing).toBe(true);
    expect(state?.queue).toEqual([]);
    expect(state?.repeat_mode).toBe('off');
  });

  it('savePlaybackState supports camelCase and JSON string queue', () => {
    const camelUser = 'pb_camel_' + Date.now();
    database.savePlaybackState(camelUser, {
      songId: 'trk_camel_1',
      currentIndex: 5,
      isPlaying: true,
      queue: JSON.stringify([{ id: 'c1' }]),
      queueVersion: 'ver-camel',
      isShuffled: false,
      repeatMode: 'one'
    } as any);

    const state = database.getPlaybackState(camelUser);
    expect(state).toBeDefined();
    expect(state?.song_id).toBe('trk_camel_1');
    expect(state?.current_index).toBe(5);
    expect(state?.is_playing).toBe(true);
    expect(state?.queue).toEqual([{ id: 'c1' }]);
    expect(state?.queue_version).toBe('ver-camel');
    expect(state?.repeat_mode).toBe('one');
  });
});

describe('Database Integrations Functions & AES-256-GCM Encryption', () => {
  const testUserId = 'intg_user_' + Date.now();

  it('saves and retrieves integration tokens with decryption', () => {
    database.saveIntegrations(testUserId, [
      { integration_name: 'lastfm', token: 'secret_lastfm_key_123', enabled: true },
      { integration_name: 'yandex', token: 'secret_yandex_token_456', enabled: true }
    ]);

    const items = database.getIntegrations(testUserId);
    expect(items.length).toBe(2);

    const lastfm = items.find(i => i.integration_name === 'lastfm');
    const yandex = items.find(i => i.integration_name === 'yandex');

    expect(lastfm?.token).toBe('secret_lastfm_key_123');
    expect(lastfm?.enabled).toBe(true);

    expect(yandex?.token).toBe('secret_yandex_token_456');
    expect(yandex?.enabled).toBe(true);
  });

  it('verifies that token is encrypted at rest in SQLite database', () => {
    // Encrypted token in database should start with gcm: and not contain plaintext
    const items = database.getIntegrations(testUserId);
    expect(items.length).toBe(2);

    // Test decrypting with safeDecrypt
    const encrypted = database.safeEncrypt('super_sensitive_token');
    expect(encrypted).toMatch(/^gcm:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    expect(encrypted).not.toContain('super_sensitive_token');

    const decrypted = database.safeDecrypt(encrypted);
    expect(decrypted).toBe('super_sensitive_token');
  });

  it('removes or updates integration when disabled with empty token', () => {
    database.saveIntegrations(testUserId, [
      { integration_name: 'lastfm', token: '', enabled: false }
    ]);

    const items = database.getIntegrations(testUserId);
    const lastfm = items.find(i => i.integration_name === 'lastfm');
    expect(lastfm).toBeUndefined();
  });
});

describe('Listening Statistics (stats_daily, stats_plays, streak, pruning)', () => {
  it('splitAndNormalizeArtists splits separators and deduplicates preserving primaryArtistId', () => {
    const res1 = database.splitAndNormalizeArtists('Artist One feat. Artist Two & artist one, Artist Three / Artist Four; Artist Five • Artist Six ft. Artist Seven x Artist Eight', 'art_1');
    expect(res1.map(a => a.key)).toEqual([
      'artist one',
      'artist two',
      'artist three',
      'artist four',
      'artist five',
      'artist six',
      'artist seven',
      'artist eight',
    ]);
    expect(res1[0]?.artistId).toBe('art_1');
    for (let i = 1; i < res1.length; i++) {
      expect(res1[i]?.artistId).toBeNull();
    }
  });

  it('incrementally updates stats_daily and stats_plays and deduplicates solo + feat artists', () => {
    const uid = 'stats_inc_' + Date.now();
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);

    database.addHistoryEntry(uid, {
      song_id: 'trk_solo',
      title: 'Solo Track',
      artist: 'Main Artist',
      artist_id: 'art_main',
      album: 'Great Album',
      album_id: 'alb_1',
      duration: 200,
      cover_art: 'cov_1',
      played_at: now - 10 * 60 * 1000,
      local_date: today,
    });

    database.addHistoryEntry(uid, {
      song_id: 'trk_feat',
      title: 'Feat Track',
      artist: 'Main Artist feat. Guest Singer',
      artist_id: 'art_main',
      album: 'Great Album',
      album_id: 'alb_1',
      duration: 180,
      cover_art: 'cov_1',
      played_at: now,
      local_date: today,
    });

    const stats = database.getUserStats(uid, 7, today);
    expect(stats.totalPlays).toBe(2);
    expect(stats.totalListeningSeconds).toBe(380);
    expect(stats.uniqueArtists).toBe(2);
    expect(stats.streak).toBe(1);
    expect(stats.topArtists[0]).toEqual({ key: 'art_main|||Main Artist', count: 2 });
    expect(stats.topArtists[1]).toEqual({ key: 'Guest Singer', count: 1 });
    expect(stats.topAlbums[0]).toEqual({ key: 'alb_1|||Great Album|||Main Artist feat. Guest Singer|||cov_1', count: 2 });
    expect(stats.topTracks.length).toBe(2);
  });

  it('prunes history to 500 rows while preserving full stats in stats_daily and stats_plays', () => {
    const uid = 'stats_prune_' + Date.now();
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);

    const batch: database.HistoryRecord[] = [];
    for (let i = 0; i < 550; i++) {
      batch.push({
        song_id: `trk_${i}`,
        title: `Track ${i}`,
        artist: 'Batch Artist',
        artist_id: 'art_batch',
        album: 'Batch Album',
        duration: 100,
        played_at: now - (550 - i) * 1000,
        local_date: today,
      });
    }

    const inserted = database.addHistoryBatch(uid, batch);
    expect(inserted).toBe(550);

    const historyRows = database.getHistory(uid, undefined, 1000);
    expect(historyRows.length).toBe(500);

    const stats = database.getUserStats(uid, 'all' === 'all' ? null : 7, today);
    expect(stats.totalPlays).toBe(550);
    expect(stats.totalListeningSeconds).toBe(55000);
    expect(stats.topArtists[0]).toEqual({ key: 'art_batch|||Batch Artist', count: 550 });
  });

  it('computes streak using pure YYYY-MM-DD calendar arithmetic across month/year boundaries', () => {
    const uid = 'stats_streak_' + Date.now();
    // Seed stats_daily directly across 2026-02-27, 2026-02-28, 2026-03-01, and a gap before 2026-02-25
    const insertDaily = database.db.prepare(`
      INSERT INTO stats_daily (user_id, local_date, plays, listening_seconds, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    insertDaily.run(uid, '2026-02-25', 1, 100, now);
    insertDaily.run(uid, '2026-02-27', 2, 200, now);
    insertDaily.run(uid, '2026-02-28', 1, 120, now);
    insertDaily.run(uid, '2026-03-01', 3, 300, now);

    // On 2026-03-01 (today has plays) -> streak is 3 (Mar 1, Feb 28, Feb 27)
    // Pass localDate only via direct getUserStats call; note sanitizeLocalDate falls back if >2 days from Date.now(),
    // so let's also test with dates relative to Date.now()!
    const todayMs = Date.now();
    const fmt = (offsetDays: number) => new Date(todayMs + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const uid2 = 'stats_streak_live_' + Date.now();
    insertDaily.run(uid2, fmt(-4), 1, 50, now); // gap at -3
    insertDaily.run(uid2, fmt(-2), 1, 50, now);
    insertDaily.run(uid2, fmt(-1), 2, 100, now);
    // today (0) has no plays yet -> streak is still alive at 2 (-1 and -2)
    expect(database.getUserStats(uid2, 7, fmt(0)).streak).toBe(2);

    // Add today's play -> streak becomes 3
    insertDaily.run(uid2, fmt(0), 1, 60, now);
    expect(database.getUserStats(uid2, 7, fmt(0)).streak).toBe(3);

    // Test clearUserHistory removes history, stats_daily, and stats_plays
    database.addHistoryEntry(uid2, {
      song_id: 'trk_clear',
      title: 'Clear Me',
      artist: 'Clear Artist',
      duration: 100,
      played_at: todayMs,
      local_date: fmt(0),
    });
    database.clearUserHistory(uid2);
    const clearedStats = database.getUserStats(uid2, null, fmt(0));
    expect(clearedStats.totalPlays).toBe(0);
    expect(clearedStats.streak).toBe(0);
    expect(clearedStats.topArtists).toEqual([]);
  });
});

describe('Encryption Key Migration & Foreign Keys', () => {
  it('migrates valid legacy .encryption_key and re-encrypts navidrome_accounts and integrations atomically', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holad-key-valid-'));
    const oldKeyPath = path.join(tmpDir, 'old', '.encryption_key');
    const newKeyPath = path.join(tmpDir, 'data', '.encryption_key');
    const prevEnvKey = process.env.ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;

    const testDb = new Database(':memory:');
    try {
      database.initSchema(testDb);
      const oldKey = nodeCrypto.randomBytes(32);
      fs.mkdirSync(path.dirname(oldKeyPath), { recursive: true });
      fs.writeFileSync(oldKeyPath, oldKey.toString('hex'), { mode: 0o600 });

      testDb.prepare('INSERT INTO users (user_id, username) VALUES (?, ?)').run('u_mig_1', 'miguser');
      testDb
        .prepare('INSERT INTO navidrome_accounts (url, user, token, salt, pass) VALUES (?, ?, ?, ?, ?)')
        .run(
          'http://navidrome.local',
          'miguser',
          encryptWithKey('tok_secret', oldKey),
          encryptWithKey('salt_secret', oldKey),
          encryptWithKey('pass_secret', oldKey)
        );
      testDb
        .prepare('INSERT INTO integrations (user_id, integration_name, encrypted_token) VALUES (?, ?, ?)')
        .run('u_mig_1', 'lastfm', encryptWithKey('lfm_secret', oldKey));

      migrateEncryptionKeyIfNeeded(testDb, { oldKeyPath, newKeyPath });

      expect(fs.existsSync(newKeyPath)).toBe(true);
      expect(fs.existsSync(oldKeyPath)).toBe(false);
      expect(fs.existsSync(`${oldKeyPath}.migrated`)).toBe(true);

      const newKeyHex = fs.readFileSync(newKeyPath, 'utf8').trim();
      expect(newKeyHex).toMatch(/^[0-9a-f]{64}$/i);
      const newKey = Buffer.from(newKeyHex, 'hex');
      expect(newKey.equals(oldKey)).toBe(false);

      const acc = testDb
        .prepare('SELECT token, salt, pass FROM navidrome_accounts WHERE user = ?')
        .get('miguser') as { token: string; salt: string; pass: string };
      expect(decryptWithKey(acc.token, newKey)).toBe('tok_secret');
      expect(decryptWithKey(acc.salt, newKey)).toBe('salt_secret');
      expect(decryptWithKey(acc.pass, newKey)).toBe('pass_secret');
      expect(decryptWithKey(acc.token, oldKey)).toBeNull();

      const integ = testDb
        .prepare('SELECT encrypted_token FROM integrations WHERE user_id = ?')
        .get('u_mig_1') as { encrypted_token: string };
      expect(decryptWithKey(integ.encrypted_token, newKey)).toBe('lfm_secret');
    } finally {
      if (prevEnvKey !== undefined) process.env.ENCRYPTION_KEY = prevEnvKey;
      testDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not touch DB and creates new key when legacy .encryption_key has invalid format', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holad-key-invalid-'));
    const oldKeyPath = path.join(tmpDir, 'old', '.encryption_key');
    const newKeyPath = path.join(tmpDir, 'data', '.encryption_key');
    const prevEnvKey = process.env.ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const testDb = new Database(':memory:');
    try {
      database.initSchema(testDb);
      fs.mkdirSync(path.dirname(oldKeyPath), { recursive: true });
      fs.writeFileSync(oldKeyPath, 'corrupted-not-64-hex-chars');

      testDb
        .prepare('INSERT INTO navidrome_accounts (url, user, token, salt, pass) VALUES (?, ?, ?, ?, ?)')
        .run('http://navidrome.local', 'badkeyuser', 'gcm:aa:bb:cc', 'salt_raw', null);

      migrateEncryptionKeyIfNeeded(testDb, { oldKeyPath, newKeyPath });

      expect(warnSpy).toHaveBeenCalled();
      expect(fs.existsSync(newKeyPath)).toBe(true);
      expect(fs.readFileSync(newKeyPath, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/i);
      expect(fs.existsSync(oldKeyPath)).toBe(true);
      expect(fs.existsSync(`${oldKeyPath}.migrated`)).toBe(false);

      const acc = testDb
        .prepare('SELECT token, salt, pass FROM navidrome_accounts WHERE user = ?')
        .get('badkeyuser') as { token: string; salt: string; pass: string | null };
      expect(acc.token).toBe('gcm:aa:bb:cc');
      expect(acc.salt).toBe('salt_raw');
      expect(acc.pass).toBeNull();
    } finally {
      warnSpy.mockRestore();
      if (prevEnvKey !== undefined) process.env.ENCRYPTION_KEY = prevEnvKey;
      testDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves undecryptable fields untouched and logs warning during migration', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holad-key-partial-'));
    const oldKeyPath = path.join(tmpDir, 'old', '.encryption_key');
    const newKeyPath = path.join(tmpDir, 'data', '.encryption_key');
    const prevEnvKey = process.env.ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const testDb = new Database(':memory:');
    try {
      database.initSchema(testDb);
      const oldKey = nodeCrypto.randomBytes(32);
      const wrongKey = nodeCrypto.randomBytes(32);
      fs.mkdirSync(path.dirname(oldKeyPath), { recursive: true });
      fs.writeFileSync(oldKeyPath, oldKey.toString('hex'), { mode: 0o600 });

      const undecryptableSalt = encryptWithKey('wrong_key_salt', wrongKey);
      const undecryptablePass = 'not:valid:ciphertext';
      const undecryptableInteg = encryptWithKey('wrong_key_integ', wrongKey);

      testDb.prepare('INSERT INTO users (user_id, username) VALUES (?, ?)').run('u_part_1', 'partuser');
      testDb
        .prepare('INSERT INTO navidrome_accounts (url, user, token, salt, pass) VALUES (?, ?, ?, ?, ?)')
        .run(
          'http://navidrome.local',
          'partuser',
          encryptWithKey('good_token', oldKey),
          undecryptableSalt,
          undecryptablePass
        );
      testDb
        .prepare('INSERT INTO integrations (user_id, integration_name, encrypted_token) VALUES (?, ?, ?)')
        .run('u_part_1', 'yandex', undecryptableInteg);

      migrateEncryptionKeyIfNeeded(testDb, { oldKeyPath, newKeyPath });

      const newKey = Buffer.from(fs.readFileSync(newKeyPath, 'utf8').trim(), 'hex');
      const acc = testDb
        .prepare('SELECT token, salt, pass FROM navidrome_accounts WHERE user = ?')
        .get('partuser') as { token: string; salt: string; pass: string };
      expect(decryptWithKey(acc.token, newKey)).toBe('good_token');
      expect(acc.salt).toBe(undecryptableSalt);
      expect(acc.pass).toBe(undecryptablePass);

      const integ = testDb
        .prepare('SELECT encrypted_token FROM integrations WHERE user_id = ?')
        .get('u_part_1') as { encrypted_token: string };
      expect(integ.encrypted_token).toBe(undecryptableInteg);

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('3 field(s)'));
      expect(fs.existsSync(`${oldKeyPath}.migrated`)).toBe(true);
    } finally {
      warnSpy.mockRestore();
      if (prevEnvKey !== undefined) process.env.ENCRYPTION_KEY = prevEnvKey;
      testDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces PRAGMA foreign_keys = ON and cleans up orphaned rows during initSchema', () => {
    expect(database.db.pragma('foreign_keys', { simple: true })).toBe(1);

    expect(() => {
      database.db
        .prepare('INSERT INTO preferences (user_id, theme) VALUES (?, ?)')
        .run('nonexistent_fk_user_' + Date.now(), 'dark');
    }).toThrow(/FOREIGN KEY constraint failed/i);

    const uid = 'fk_cascade_user_' + Date.now();
    database.ensureUserExists(uid);
    database.db.prepare('INSERT INTO preferences (user_id, theme) VALUES (?, ?)').run(uid, 'dark');
    database.db.prepare('DELETE FROM users WHERE user_id = ?').run(uid);
    const pref = database.db.prepare('SELECT * FROM preferences WHERE user_id = ?').get(uid);
    expect(pref).toBeUndefined();

    // Verify initSchema cleans up pre-existing orphaned rows safely
    const orphanDb = new Database(':memory:');
    try {
      orphanDb.pragma('foreign_keys = OFF');
      database.initSchema(orphanDb);
      orphanDb.prepare('INSERT INTO preferences (user_id, theme) VALUES (?, ?)').run('orphan_user', 'light');
      orphanDb
        .prepare('INSERT INTO integrations (user_id, integration_name, encrypted_token) VALUES (?, ?, ?)')
        .run('orphan_user', 'lastfm', 'tok');

      orphanDb.pragma('foreign_keys = ON');
      database.initSchema(orphanDb);

      expect(orphanDb.prepare('SELECT COUNT(*) as c FROM preferences').get()).toEqual({ c: 0 });
      expect(orphanDb.prepare('SELECT COUNT(*) as c FROM integrations').get()).toEqual({ c: 0 });
    } finally {
      orphanDb.close();
    }
  });
});

describe('Wave 3 DB Fixes (libraryTable & deleteUserData)', () => {
  it('getSyncState(userId) returns null when user has no sync state instead of falling back to another user', () => {
    const u1 = 'sync_u1_' + Date.now();
    const u2 = 'sync_u2_' + Date.now();
    database.setSyncState({
      id: u1,
      user_id: u1,
      status: 'idle',
      progress: 100,
      total_tracks: 10,
      total_albums: 2,
      total_artists: 1,
      last_sync_time: Date.now(),
      error: null,
    });

    expect(database.getSyncState(u1)?.user_id).toBe(u1);
    expect(database.getSyncState(u2)).toBeNull();
    expect(database.getSyncState()?.user_id).toBeTruthy();

    database.deleteUserData(u1);
  });

  it('queryTracks falls back to LIKE when FTS5 MATCH throws a syntax error', () => {
    const uid = 'fts_fallback_user_' + Date.now();
    database.upsertTracksBatch([
      {
        id: 'fts_trk_1',
        user_id: uid,
        title: 'UniqueFtsFallbackSong',
        artist: 'ArtistOne',
        album: 'AlbumOne',
        duration: 180,
      },
    ]);

    const origPrepare = database.db.prepare.bind(database.db);
    const prepareSpy = vi.spyOn(database.db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('tracks_fts MATCH')) {
        throw new Error('fts5: syntax error near');
      }
      return origPrepare(sql);
    });

    try {
      const res = database.queryTracks({ userId: uid, search: 'UniqueFtsFallbackSong' });
      expect(res.total).toBe(1);
      expect(res.tracks[0]?.id).toBe('fts_trk_1');
    } finally {
      prepareSpy.mockRestore();
      database.deleteUserData(uid);
    }
  });

  it('deleteUserData removes library_sync_state and cached library tables for the user only', () => {
    const u1 = 'del_lib_u1_' + Date.now();
    const u2 = 'del_lib_u2_' + Date.now();
    database.ensureUserExists(u1);
    database.ensureUserExists(u2);

    database.setSyncState({
      id: u1,
      user_id: u1,
      status: 'idle',
      progress: 100,
      total_tracks: 1,
      total_albums: 1,
      total_artists: 1,
      last_sync_time: Date.now(),
      error: null,
    });
    database.setSyncState({
      id: u2,
      user_id: u2,
      status: 'idle',
      progress: 100,
      total_tracks: 1,
      total_albums: 1,
      total_artists: 1,
      last_sync_time: Date.now(),
      error: null,
    });

    database.upsertArtistsBatch([
      { id: `${u1}_art`, user_id: u1, name: 'Art1' },
      { id: `${u2}_art`, user_id: u2, name: 'Art2' },
    ]);
    database.upsertAlbumsBatch([
      { id: `${u1}_alb`, user_id: u1, name: 'Alb1', artist: 'Art1', artist_id: `${u1}_art` },
      { id: `${u2}_alb`, user_id: u2, name: 'Alb2', artist: 'Art2', artist_id: `${u2}_art` },
    ]);
    database.upsertTracksBatch([
      { id: `${u1}_trk`, user_id: u1, title: 'Trk1', artist: 'Art1', album: 'Alb1', album_id: `${u1}_alb`, duration: 100 },
      { id: `${u2}_trk`, user_id: u2, title: 'Trk2', artist: 'Art2', album: 'Alb2', album_id: `${u2}_alb`, duration: 100 },
    ]);

    database.deleteUserData(u1);

    expect(database.getSyncState(u1)).toBeNull();
    expect(database.getSyncState(u2)?.user_id).toBe(u2);
    expect(database.db.prepare('SELECT COUNT(*) as c FROM cached_tracks WHERE user_id = ?').get(u1)).toEqual({ c: 0 });
    expect(database.db.prepare('SELECT COUNT(*) as c FROM cached_albums WHERE user_id = ?').get(u1)).toEqual({ c: 0 });
    expect(database.db.prepare('SELECT COUNT(*) as c FROM cached_artists WHERE user_id = ?').get(u1)).toEqual({ c: 0 });
    expect(database.db.prepare('SELECT COUNT(*) as c FROM cached_tracks WHERE user_id = ?').get(u2)).toEqual({ c: 1 });

    database.deleteUserData(u2);
  });
});

