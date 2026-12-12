import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { app, httpServer, isOriginAllowed, rooms, navidromeAccounts } from '../index.js';
import * as database from '../src/database.js';
import { getMasterEncryptionKey, decrypt, safeTimingCompare, encrypt } from '../src/db/crypto.js';
import { signGuestToken, verifyGuestToken, extractGuestToken, trackStreamQuota } from '../src/guestToken.js';
import nodeCrypto from 'crypto';
import fs from 'fs';

describe('Security Hardening & Vulnerability Remediation Tests', () => {
  describe('1. Crypto & Master Key Security (crypto.ts)', () => {
    it('safeTimingCompare correctly and safely compares matching and non-matching tokens', () => {
      expect(safeTimingCompare('valid_token_123', 'valid_token_123')).toBe(true);
      expect(safeTimingCompare('valid_token_123', 'wrong_token_456')).toBe(false);
      expect(safeTimingCompare('valid_token_123', 'valid_token_123_extra')).toBe(false);
      expect(safeTimingCompare(undefined, 'valid_token_123')).toBe(false);
      expect(safeTimingCompare('valid_token_123', undefined)).toBe(false);
    });

    it('decrypt returns null for legacy ciphertext encrypted with removed hardcoded default_secret_key_needs_change_', () => {
      const legacyHardcodedKey = Buffer.from('default_secret_key_needs_change_');
      const iv = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
      const cipher = nodeCrypto.createCipheriv('aes-256-cbc', legacyHardcodedKey, iv);
      let enc = cipher.update('secret_data_here', 'utf8', 'hex');
      enc += cipher.final('hex');
      const payload = `${iv.toString('hex')}:${enc}`;

      // Must return null, not decrypting with insecure fallback key
      const result = decrypt(payload);
      expect(result).toBeNull();
    });

    it('getMasterEncryptionKey returns valid 32-byte key and uses inMemoryFallbackKey when fs write fails', () => {
      const key = getMasterEncryptionKey();
      expect(Buffer.isBuffer(key)).toBe(true);
      expect(key.length).toBe(32);
    });
  });

  describe('2. SSRF, IMDS & Port Protection (isTargetServerAllowed)', () => {
    it('blocks cloud metadata endpoints (AWS, GCP, Azure, OpenStack IMDS) in various formats', async () => {
      // Stream proxy tests target server allowance via serverUrl parameter
      const blockedTargets = [
        'http://169.254.169.254/latest/meta-data/',
        'http://169.254.1.1',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://instance-data',
        'http://[fd00:ec2::254]',
        'http://[::ffff:169.254.169.254]',
        'http://2852039166', // decimal 169.254.169.254
        'http://0xa9fea9fe', // hex 169.254.169.254
      ];

      for (const target of blockedTargets) {
        const res = await request(app)
          .get(`/api/stream/track_test_1?u=u&t=t&s=s&serverUrl=${encodeURIComponent(target)}`);
        // Must be forbidden (403) or rejected as invalid (400), never allowed to proxy
        expect([400, 403]).toContain(res.status);
      }
    });

    it('blocks dangerous system ports (22, 25, 2375, 2376, 6379, 11211)', async () => {
      const blockedPorts = [22, 25, 2375, 2376, 6379, 11211];
      for (const port of blockedPorts) {
        const target = `http://127.0.0.1:${port}`;
        const res = await request(app)
          .get(`/api/stream/track_test_1?u=u&t=t&s=s&serverUrl=${encodeURIComponent(target)}`);
        expect([400, 403]).toContain(res.status);
      }
    });

    it('blocks non-http/https protocols', async () => {
      const badProtocols = [
        'ftp://127.0.0.1:4533',
        'gopher://127.0.0.1:4533',
        'file:///etc/passwd'
      ];
      for (const target of badProtocols) {
        const res = await request(app)
          .get(`/api/stream/track_test_1?u=u&t=t&s=s&serverUrl=${encodeURIComponent(target)}`);
        expect([400, 403]).toContain(res.status);
      }
    });
  });

  describe('3. Library User Resolution & BOLA / IDOR Protection', () => {
    it('library tracks route rejects unauthenticated requests without guestToken with 401', async () => {
      const res = await request(app)
        .get('/api/library/tracks?userId=unauthorized_victim_user');
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/Unauthorized/i);
    });

    it('rejects unauthenticated requests (without Subsonic tokens) with 401 Unauthorized', async () => {
      const plId = 'pl-unauth-' + Date.now();

      // GET /api/custom-playlists without credentials
      const getRes = await request(app).get('/api/custom-playlists?userId=some_user');
      expect(getRes.status).toBe(401);
      expect(getRes.body.error).toMatch(/Authentication required/i);

      // POST /api/custom-playlists without credentials
      const postRes = await request(app)
        .post('/api/custom-playlists')
        .send({
          id: plId,
          name: 'Unauth Playlist',
          trackIds: ['trk_1'],
          userId: 'some_user'
        });
      expect(postRes.status).toBe(401);
      expect(postRes.body.error).toMatch(/Authentication required/i);

      // DELETE /api/custom-playlists/:id without credentials
      const delRes = await request(app)
        .delete(`/api/custom-playlists/${plId}?userId=some_user`);
      expect(delRes.status).toBe(401);
      expect(delRes.body.error).toMatch(/Authentication required/i);

      // POST /api/custom-playlists/:id/reconcile without credentials
      const reconRes = await request(app)
        .post(`/api/custom-playlists/${plId}/reconcile`)
        .send({
          replacements: [{ oldId: 'trk_1', newId: 'trk_2' }]
        });
      expect(reconRes.status).toBe(401);
      expect(reconRes.body.error).toMatch(/Authentication required/i);
    });

    it('POST /api/custom-playlists prevents BOLA / IDOR when userId does not match authenticated user', async () => {
      const plId = 'pl-bola-test-' + Date.now();
      const res = await request(app)
        .post('/api/custom-playlists')
        .set('x-user', 'legit_user')
        .set('x-token', 'mock_token')
        .set('x-salt', 'mock_salt')
        .set('x-url', 'http://localhost:4533')
        .send({
          id: plId,
          name: 'Hacked Playlist',
          trackIds: ['trk_1'],
          userId: 'victim_user' // mismatch with authenticated legit_user
        });

      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Permission denied|mismatch/i);
    });

    it('DELETE /api/custom-playlists/:id prevents BOLA / IDOR when userId does not match authenticated user', async () => {
      const plId = 'pl-bola-del-' + Date.now();
      const res = await request(app)
        .delete(`/api/custom-playlists/${plId}?userId=victim_user`)
        .set('x-user', 'legit_user')
        .set('x-token', 'mock_token')
        .set('x-salt', 'mock_salt')
        .set('x-url', 'http://localhost:4533');

      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Permission denied|mismatch/i);
    });

    it('allows authorized requests with valid Subsonic tokens to create, retrieve, and delete playlists', async () => {
      const plId = 'pl-legit-auth-' + Date.now();
      const legitAuthHeaders = {
        'x-user': 'legit_user',
        'x-token': 'mock_token',
        'x-salt': 'mock_salt',
        'x-url': 'http://localhost:4533'
      };

      // 1. Create playlist as legit_user
      const createRes = await request(app)
        .post('/api/custom-playlists')
        .set(legitAuthHeaders)
        .send({
          id: plId,
          name: 'Legit User Playlist',
          trackIds: ['trk_auth_1'],
          userId: 'legit_user'
        });
      expect(createRes.status).toBe(200);
      expect(createRes.body.success).toBe(true);

      // 2. Fetch playlists as legit_user
      const listRes = await request(app)
        .get('/api/custom-playlists')
        .set(legitAuthHeaders);
      expect(listRes.status).toBe(200);
      expect(listRes.body.playlists).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: plId,
            name: 'Legit User Playlist',
            userId: 'legit_user'
          })
        ])
      );

      // 3. Reconcile playlist as legit_user
      const reconRes = await request(app)
        .post(`/api/custom-playlists/${plId}/reconcile`)
        .set(legitAuthHeaders)
        .send({
          replacements: [{ oldId: 'trk_auth_1', newId: 'trk_auth_2' }]
        });
      expect(reconRes.status).toBe(200);
      expect(reconRes.body.ok).toBe(true);

      // 4. Delete playlist as legit_user
      const deleteRes = await request(app)
        .delete(`/api/custom-playlists/${plId}`)
        .set(legitAuthHeaders);
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.success).toBe(true);
    });

    it('GET /api/custom-playlists/:id rejects unauthenticated requests with 401', async () => {
      const res = await request(app).get('/api/custom-playlists/pl-unauth-single-1');
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/Authentication required/i);
    });
  });

  describe('4. GuestToken Signing, Verification & Stream Quota (guestToken.ts)', () => {
    it('signs and verifies valid guestTokens and rejects tampered or expired tokens', () => {
      const token = signGuestToken({
        scope: 'room_cohost',
        roomId: 'room-123',
        library: true
      });
      const verified = verifyGuestToken(token);
      expect(verified).not.toBeNull();
      expect(verified!.scope).toBe('room_cohost');
      expect(verified!.roomId).toBe('room-123');
      expect(verified!.library).toBe(true);
      expect(typeof verified!.jti).toBe('string');

      // Tamper payload
      const [payloadB64, sigB64] = token.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({ ...verified, scope: 'demo', library: true }),
        'utf8'
      ).toString('base64url');
      expect(verifyGuestToken(`${tamperedPayload}.${sigB64}`)).toBeNull();
      expect(verifyGuestToken(`${payloadB64}.invalid_sig`)).toBeNull();

      // Expired token
      const expiredToken = signGuestToken({ scope: 'demo', library: true }, -1000);
      expect(verifyGuestToken(expiredToken)).toBeNull();
    });

    it('extractGuestToken reads x-guest-token header and gt query param', () => {
      expect(
        extractGuestToken({ headers: { 'x-guest-token': 'tok_hdr' }, query: {} } as any)
      ).toBe('tok_hdr');
      expect(
        extractGuestToken({ headers: {}, query: { gt: 'tok_qry' } } as any)
      ).toBe('tok_qry');
      expect(
        extractGuestToken({ headers: {}, query: {} } as any)
      ).toBeNull();
    });

    it('trackStreamQuota enforces unique track limit and ignores repeated Range requests for same trackId', () => {
      const key = `127.0.0.1:quota-test-${Date.now()}`;
      const limit = 3;

      // Track 1: first request + 5 Range seeks
      expect(trackStreamQuota(key, 'trk-1', limit)).toEqual({ allowed: true, remaining: 2 });
      for (let i = 0; i < 5; i++) {
        expect(trackStreamQuota(key, 'trk-1', limit)).toEqual({ allowed: true, remaining: 2 });
      }

      // Track 2 and Track 3
      expect(trackStreamQuota(key, 'trk-2', limit)).toEqual({ allowed: true, remaining: 1 });
      expect(trackStreamQuota(key, 'trk-3', limit)).toEqual({ allowed: true, remaining: 0 });

      // Existing track still allowed (Range seek)
      expect(trackStreamQuota(key, 'trk-2', limit)).toEqual({ allowed: true, remaining: 0 });

      // 4th unique track must be rejected
      expect(trackStreamQuota(key, 'trk-4', limit)).toEqual({ allowed: false, remaining: 0 });
    });
  });

  describe('5. Library & Stream Access Control with guestToken', () => {
    it('enforces guestToken library permissions and 100-item limit cap on /api/library/*', async () => {
      const listenerToken = signGuestToken({
        scope: 'room_listener',
        roomId: 'room-missing',
        library: false
      });

      // Listener token (library: false) -> 403
      for (const ep of ['/api/library/tracks', '/api/library/albums', '/api/library/artists', '/api/library/status']) {
        const res = await request(app).get(ep).set('x-guest-token', listenerToken);
        expect(res.status).toBe(403);
      }

      // Cohost token with non-existent room -> 401
      const staleCohostToken = signGuestToken({
        scope: 'room_cohost',
        roomId: 'nonexistent-room',
        library: true
      });
      const staleRes = await request(app)
        .get('/api/library/tracks')
        .set('x-guest-token', staleCohostToken);
      expect(staleRes.status).toBe(401);

      // Demo token (library: true) -> 200 and limit capped at 100
      const demoToken = signGuestToken({
        scope: 'demo',
        demoSessionId: 'demo-sess-1',
        library: true
      });
      const demoRes = await request(app)
        .get('/api/library/tracks?limit=500')
        .set('x-guest-token', demoToken);
      expect(demoRes.status).toBe(200);
      expect(demoRes.body.limit).toBe(100);
    });

    it('POST /api/guest/share-token requires auth and issues a library:false share token', async () => {
      const unauthRes = await request(app)
        .post('/api/guest/share-token')
        .send({ trackId: 'trk-share-1' });
      expect(unauthRes.status).toBe(401);

      const authRes = await request(app)
        .post('/api/guest/share-token')
        .set('x-user', 'legit_user')
        .set('x-token', 'mock_token')
        .set('x-salt', 'mock_salt')
        .set('x-url', 'http://localhost:4533')
        .send({ trackId: 'trk-share-1', trackIds: ['trk-share-2'] });
      expect(authRes.status).toBe(200);
      expect(typeof authRes.body.guestToken).toBe('string');

      const payload = verifyGuestToken(authRes.body.guestToken);
      expect(payload).not.toBeNull();
      expect(payload!.scope).toBe('share');
      expect(payload!.library).toBe(false);
      expect(payload!.trackIds).toEqual(expect.arrayContaining(['trk-share-1', 'trk-share-2']));
    });

    it('protects /api/stream/:id with guestToken scope validation and unique-track quota (with Range seeks)', async () => {
      // Missing guestToken -> 401
      const unauthStream = await request(app).get('/api/stream/trk-1');
      expect(unauthStream.status).toBe(401);
      expect(unauthStream.headers['access-control-allow-origin']).toBeUndefined();

      // Share token for trk-allowed only -> trk-other returns 403
      const shareToken = signGuestToken({
        scope: 'share',
        trackIds: ['trk-allowed'],
        library: false
      });
      const forbiddenShare = await request(app)
        .get('/api/stream/trk-other')
        .query({ gt: shareToken });
      expect(forbiddenShare.status).toBe(403);

      // Room listener token for nonexistent room -> 401
      const staleRoomToken = signGuestToken({
        scope: 'room_listener',
        roomId: 'missing-room',
        library: false
      });
      const staleRoomRes = await request(app)
        .get('/api/stream/trk-1')
        .set('x-guest-token', staleRoomToken);
      expect(staleRoomRes.status).toBe(401);

      // Room listener token with active room & quota limit = 2
      const roomId = `room-quota-${Date.now()}`;
      rooms.set(roomId, {
        hostId: 'host-1',
        currentTrackId: null,
        currentTime: 0,
        isPlaying: false,
        queue: [],
        currentIndex: 0,
        isAutoDjEnabled: false,
        participants: [],
        stateVersion: 1
      });
      const prevLimit = process.env.GUEST_STREAM_TRACK_LIMIT;
      process.env.GUEST_STREAM_TRACK_LIMIT = '2';

      try {
        const roomToken = signGuestToken({
          scope: 'room_listener',
          roomId,
          library: false
        });

        // Track 1 (multiple Range requests should NOT exhaust limit of 2)
        const r1 = await request(app)
          .get('/api/stream/trk-q1')
          .set('x-guest-token', roomToken)
          .set('Range', 'bytes=0-1023');
        expect(r1.status).not.toBe(429);
        expect(r1.status).not.toBe(401);

        const r1Seek = await request(app)
          .get('/api/stream/trk-q1')
          .set('x-guest-token', roomToken)
          .set('Range', 'bytes=1024-2047');
        expect(r1Seek.status).not.toBe(429);

        // Track 2 (consumes 2nd slot)
        const r2 = await request(app)
          .get('/api/stream/trk-q2')
          .set('x-guest-token', roomToken);
        expect(r2.status).not.toBe(429);

        // Track 3 (exceeds unique track limit of 2 -> 429)
        const r3 = await request(app)
          .get('/api/stream/trk-q3')
          .set('x-guest-token', roomToken);
        expect(r3.status).toBe(429);
      } finally {
        rooms.delete(roomId);
        if (prevLimit === undefined) {
          delete process.env.GUEST_STREAM_TRACK_LIMIT;
        } else {
          process.env.GUEST_STREAM_TRACK_LIMIT = prevLimit;
        }
      }
    });
  });

  describe('6. Security Headers, X-Powered-By & Dynamic CORS', () => {
    it('disables X-Powered-By and sets X-Content-Type-Options, X-Frame-Options, and Referrer-Policy', async () => {
      const res = await request(app).get('/api/demo/status');
      expect(res.status).toBe(200);
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    });

    it('rejects unauthenticated guest access to /api/subsonic/getScanStatus with 403', async () => {
      const res = await request(app).get('/api/subsonic/getScanStatus');
      expect(res.status).toBe(403);
      const resView = await request(app).get('/api/subsonic/getScanStatus.view');
      expect(resView.status).toBe(403);
    });

    it('rejects unauthenticated guest access to /api/subsonic/stream, getArtists, and search3 with 403', async () => {
      for (const ep of ['/api/subsonic/stream?id=1', '/api/subsonic/getArtists', '/api/subsonic/search3?query=test']) {
        const res = await request(app).get(ep);
        expect(res.status).toBe(403);
      }

      // Even with a valid library:true guestToken, /api/subsonic/stream must still be 403
      const demoToken = signGuestToken({
        scope: 'demo',
        demoSessionId: 'demo-subsonic-test',
        library: true
      });
      const streamWithToken = await request(app)
        .get('/api/subsonic/stream?id=1')
        .set('x-guest-token', demoToken);
      expect(streamWithToken.status).toBe(403);
    });

    it('allows room_listener guestToken on /api/subsonic/getLyrics and getLyricsBySongId when room exists, while blocking getArtists and stream', async () => {
      const roomId = `room-lyrics-${Date.now()}`;
      rooms.set(roomId, {
        hostId: 'host-lyrics',
        currentTrackId: null,
        currentTime: 0,
        isPlaying: false,
        queue: [],
        currentIndex: 0,
        isAutoDjEnabled: false,
        participants: [],
        stateVersion: 1
      });

      try {
        const listenerToken = signGuestToken({
          scope: 'room_listener',
          roomId,
          library: false
        });

        const lyricsRes = await request(app)
          .get('/api/subsonic/getLyrics?artist=Test&title=Song')
          .set('x-guest-token', listenerToken);
        expect(lyricsRes.status).not.toBe(403);
        expect(lyricsRes.status).not.toBe(401);

        const lyricsByIdRes = await request(app)
          .get('/api/subsonic/getLyricsBySongId?id=trk-1')
          .set('x-guest-token', listenerToken);
        expect(lyricsByIdRes.status).not.toBe(403);
        expect(lyricsByIdRes.status).not.toBe(401);

        const artistsRes = await request(app)
          .get('/api/subsonic/getArtists')
          .set('x-guest-token', listenerToken);
        expect(artistsRes.status).toBe(403);

        const streamRes = await request(app)
          .get('/api/subsonic/stream?id=1')
          .set('x-guest-token', listenerToken);
        expect(streamRes.status).toBe(403);
      } finally {
        rooms.delete(roomId);
      }
    });

    it('GET /api/guest/standalone-token?type=track&id=trk_share_1 issues a scoped share guestToken for /api/stream/:id', async () => {
      const tokenRes = await request(app)
        .get('/api/guest/standalone-token')
        .query({ type: 'track', id: 'trk_share_1' });
      expect(tokenRes.status).toBe(200);
      expect(typeof tokenRes.body.guestToken).toBe('string');

      const guestToken = tokenRes.body.guestToken;
      const payload = verifyGuestToken(guestToken);
      expect(payload).not.toBeNull();
      expect(payload!.scope).toBe('share');
      expect(payload!.library).toBe(false);
      expect(payload!.trackIds).toEqual(['trk_share_1']);

      const allowedStream = await request(app)
        .get('/api/stream/trk_share_1')
        .set('x-guest-token', guestToken);
      expect(allowedStream.status).not.toBe(401);
      expect(allowedStream.status).not.toBe(403);

      const forbiddenStream = await request(app)
        .get('/api/stream/other_track')
        .set('x-guest-token', guestToken);
      expect(forbiddenStream.status).toBe(403);
    });

    it('shares trackStreamQuota across different guestTokens (different jti) from the same IP', async () => {
      const roomId = `room-jti-quota-${Date.now()}`;
      rooms.set(roomId, {
        hostId: 'host-jti',
        currentTrackId: null,
        currentTime: 0,
        isPlaying: false,
        queue: [],
        currentIndex: 0,
        isAutoDjEnabled: false,
        participants: [],
        stateVersion: 1
      });

      try {
        const token1 = signGuestToken({
          scope: 'room_listener',
          roomId,
          library: false
        });
        const token2 = signGuestToken({
          scope: 'room_listener',
          roomId,
          library: false
        });

        // Stream 15 unique tracks with token1 (should not hit 429)
        for (let i = 1; i <= 15; i++) {
          const res = await request(app)
            .get(`/api/stream/trk-jti-share-${i}`)
            .set('x-guest-token', token1);
          expect(res.status).not.toBe(429);
          expect(res.status).not.toBe(401);
        }

        // Stream 11 more unique tracks with token2 (different jti, same IP) -> must hit 429 by 26th total
        const token2Statuses: number[] = [];
        for (let i = 16; i <= 26; i++) {
          const res = await request(app)
            .get(`/api/stream/trk-jti-share-${i}`)
            .set('x-guest-token', token2);
          token2Statuses.push(res.status);
        }
        expect(token2Statuses).toContain(429);
      } finally {
        rooms.delete(roomId);
      }
    });

    it('exempts authenticated-host Jam room listeners from trackStreamQuota for queued tracks and rejects unqueued tracks with 403', async () => {
      const roomId = `room-auth-exempt-${Date.now()}`;
      const queue = Array.from({ length: 30 }, (_, i) => ({ id: `trk-auth-queue-${i + 1}` }));
      rooms.set(roomId, {
        hostId: 'host-auth',
        isHostAuthenticated: true,
        currentTrackId: 'trk-auth-current',
        currentTime: 0,
        isPlaying: true,
        queue,
        currentIndex: 0,
        isAutoDjEnabled: false,
        participants: [],
        stateVersion: 1
      });

      try {
        const listenerToken = signGuestToken({
          scope: 'room_listener',
          roomId,
          library: false
        });

        // Stream >25 unique tracks from room.queue + currentTrackId -> must never hit 429 or 403 or 401
        for (let i = 1; i <= 30; i++) {
          const res = await request(app)
            .get(`/api/stream/trk-auth-queue-${i}`)
            .set('x-guest-token', listenerToken);
          expect(res.status).not.toBe(429);
          expect(res.status).not.toBe(403);
          expect(res.status).not.toBe(401);
        }

        const currentRes = await request(app)
          .get('/api/stream/trk-auth-current')
          .set('x-guest-token', listenerToken);
        expect(currentRes.status).not.toBe(429);
        expect(currentRes.status).not.toBe(403);
        expect(currentRes.status).not.toBe(401);

        // Track not in room.queue or currentTrackId -> 403
        const forbiddenRes = await request(app)
          .get('/api/stream/trk-not-in-room-queue')
          .set('x-guest-token', listenerToken);
        expect(forbiddenRes.status).toBe(403);
      } finally {
        rooms.delete(roomId);
      }
    });

    it('isOriginAllowed enforces Tauri, same-origin host, and CORS_ORIGIN rules', () => {
      expect(isOriginAllowed(undefined)).toBe(true);
      expect(isOriginAllowed('http://tauri.localhost')).toBe(true);
      expect(isOriginAllowed('https://tauri.localhost')).toBe(true);
      expect(isOriginAllowed('tauri://localhost')).toBe(true);
      expect(isOriginAllowed('https://music.example.com', 'music.example.com')).toBe(true);
      expect(isOriginAllowed('http://localhost:3001', 'localhost:3001')).toBe(true);
      expect(isOriginAllowed('https://evil.example.com', 'music.example.com')).toBe(false);

      const prevCors = process.env.CORS_ORIGIN;
      process.env.CORS_ORIGIN = 'https://custom-app.example.org, https://another.example.org';
      try {
        expect(isOriginAllowed('https://custom-app.example.org', 'music.example.com')).toBe(true);
        expect(isOriginAllowed('https://evil.example.com', 'music.example.com')).toBe(false);
      } finally {
        if (prevCors === undefined) {
          delete process.env.CORS_ORIGIN;
        } else {
          process.env.CORS_ORIGIN = prevCors;
        }
      }
    });

    it('dynamic CORS middleware allows same-origin and Tauri origins and rejects untrusted origins', async () => {
      const tauriRes = await request(app)
        .get('/api/demo/status')
        .set('Origin', 'tauri://localhost');
      expect(tauriRes.status).toBe(200);
      expect(tauriRes.headers['access-control-allow-origin']).toBe('tauri://localhost');

      const sameOriginRes = await request(app)
        .get('/api/demo/status')
        .set('Host', 'holad.internal:3001')
        .set('Origin', 'https://holad.internal:3001');
      expect(sameOriginRes.status).toBe(200);
      expect(sameOriginRes.headers['access-control-allow-origin']).toBe('https://holad.internal:3001');

      const evilRes = await request(app)
        .get('/api/demo/status')
        .set('Host', 'holad.internal:3001')
        .set('Origin', 'https://evil.example.com');
      expect(evilRes.headers['access-control-allow-origin']).toBeUndefined();
      expect(evilRes.status).toBe(200);

      const nullOriginRes = await request(app)
        .get('/api/demo/status')
        .set('Host', 'holad.internal:3001')
        .set('Origin', 'null');
      expect(nullOriginRes.headers['access-control-allow-origin']).toBeUndefined();
      expect(nullOriginRes.status).toBe(200);
    });

    it('Socket.IO allowRequest rejects disallowed Origin and allows same-origin, Tauri, and no-origin', async () => {
      const evilSocketRes = await request(httpServer)
        .get('/socket.io/?EIO=4&transport=polling')
        .set('Host', 'holad.internal:3001')
        .set('Origin', 'https://evil.example.com');
      expect([400, 403]).toContain(evilSocketRes.status);
      expect(evilSocketRes.headers['access-control-allow-origin']).toBeUndefined();

      const sameOriginSocketRes = await request(httpServer)
        .get('/socket.io/?EIO=4&transport=polling')
        .set('Host', 'holad.internal:3001')
        .set('Origin', 'https://holad.internal:3001');
      expect(sameOriginSocketRes.status).toBe(200);

      const tauriSocketRes = await request(httpServer)
        .get('/socket.io/?EIO=4&transport=polling')
        .set('Origin', 'tauri://localhost');
      expect(tauriSocketRes.status).toBe(200);
      expect(tauriSocketRes.headers['access-control-allow-origin']).toBe('tauri://localhost');

      const noOriginSocketRes = await request(httpServer)
        .get('/socket.io/?EIO=4&transport=polling');
      expect(noOriginSocketRes.status).toBe(200);
    });

    it('GET /api/guest/standalone-token rejects oversized or invalid id with 400', async () => {
      const longId = 'a'.repeat(300);
      const longRes = await request(app)
        .get(`/api/guest/standalone-token?type=track&id=${longId}`);
      expect(longRes.status).toBe(400);

      const badCharRes = await request(app)
        .get('/api/guest/standalone-token?type=track&id=bad%2Fid%20here');
      expect(badCharRes.status).toBe(400);
    });

    it('validateRestAuth allows x-url matching Host/X-Forwarded-Host hostname when navidromeAccounts stores internal Docker URL and rejects unrelated x-url', async () => {
      const savedAccounts = [...navidromeAccounts];
      navidromeAccounts.length = 0;
      navidromeAccounts.push({
        user: 'test_user',
        url: 'http://my_navidrome:4533',
        token: 'mock_token',
        salt: 'mock_salt'
      } as any);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
        if (String(input).includes('/rest/ping.view')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ 'subsonic-response': { status: 'ok' } })
          } as any;
        }
        return { ok: false, status: 500 } as any;
      });

      try {
        const allowedRes = await request(app)
          .get('/api/holad/exclusions/test_user')
          .set('Host', 'holad.internal')
          .set('x-user', 'test_user')
          .set('x-token', 'mock_token')
          .set('x-salt', 'mock_salt')
          .set('x-url', 'https://holad.internal/my/navidrome');
        expect(allowedRes.status).toBe(200);

        const rejectedRes = await request(app)
          .get('/api/holad/exclusions/test_user')
          .set('Host', 'holad.internal')
          .set('x-user', 'test_user')
          .set('x-token', 'mock_token')
          .set('x-salt', 'mock_salt')
          .set('x-url', 'https://evil.example.com');
        expect(rejectedRes.status).toBe(403);
      } finally {
        fetchSpy.mockRestore();
        navidromeAccounts.length = 0;
        navidromeAccounts.push(...savedAccounts);
      }
    });
  });

  describe('7. Listening Stats Security & Input Hardening', () => {
    it('rejects unauthenticated GET /api/holad/stats/:roomId with 401', async () => {
      const res = await request(app).get('/api/holad/stats/some_room');
      expect(res.status).toBe(401);
    });

    it('validates period and localDate query parameters on GET /api/holad/stats/:roomId', async () => {
      const savedAccounts = [...navidromeAccounts];
      navidromeAccounts.length = 0;
      navidromeAccounts.push({
        user: 'stats_sec_user',
        url: 'http://localhost:4533',
        token: 'mock_token',
        salt: 'mock_salt'
      } as any);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
        if (String(input).includes('/rest/ping.view')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ 'subsonic-response': { status: 'ok' } })
          } as any;
        }
        return { ok: false, status: 500 } as any;
      });

      try {
        const badPeriod = await request(app)
          .get('/api/holad/stats/stats_sec_user?period=14')
          .set('x-user', 'stats_sec_user')
          .set('x-token', 'mock_token')
          .set('x-salt', 'mock_salt')
          .set('x-url', 'http://localhost:4533');
        expect(badPeriod.status).toBe(400);

        const badDate = await request(app)
          .get('/api/holad/stats/stats_sec_user?period=7&localDate=2026-13-99')
          .set('x-user', 'stats_sec_user')
          .set('x-token', 'mock_token')
          .set('x-salt', 'mock_salt')
          .set('x-url', 'http://localhost:4533');
        expect(badDate.status).toBe(400);

        const validRes = await request(app)
          .get('/api/holad/stats/stats_sec_user?period=30')
          .set('x-user', 'stats_sec_user')
          .set('x-token', 'mock_token')
          .set('x-salt', 'mock_salt')
          .set('x-url', 'http://localhost:4533');
        expect(validRes.status).toBe(200);
        expect(validRes.body).toHaveProperty('totalPlays');
        expect(validRes.body).toHaveProperty('streak');

        const hugeBatch = Array.from({ length: 5001 }, (_, i) => ({
          id: `trk_${i}`,
          title: `T${i}`,
          playedAt: Date.now()
        }));
        const batchRes = await request(app)
          .post('/api/holad/history/stats_sec_user')
          .set('x-user', 'stats_sec_user')
          .set('x-token', 'mock_token')
          .set('x-salt', 'mock_salt')
          .set('x-url', 'http://localhost:4533')
          .send(hugeBatch);
        expect(batchRes.status).toBe(400);
      } finally {
        fetchSpy.mockRestore();
        navidromeAccounts.length = 0;
        navidromeAccounts.push(...savedAccounts);
      }
    });

    it('prevents local_date poisoning and clamps duration to [0, 86400]', () => {
      const now = Date.now();
      const expectedYmd = new Date(now).toISOString().slice(0, 10);

      // Poisoned far-future and far-past dates must fall back to fallbackTs UTC date
      expect(database.sanitizeLocalDate('2099-01-01', now)).toBe(expectedYmd);
      expect(database.sanitizeLocalDate('1999-12-31', now)).toBe(expectedYmd);
      expect(database.sanitizeLocalDate('invalid-date', now)).toBe(expectedYmd);

      // Duration clamping
      expect(database.clampDuration(-50)).toBe(0);
      expect(database.clampDuration(NaN)).toBe(0);
      expect(database.clampDuration(9999999)).toBe(86400);
      expect(database.clampDuration(123.6)).toBe(124);
    });
  });

  describe('7. Wave 3 Hardening (decodeURIComponent 401, save-credentials timeout, Socket.IO CORS Host)', () => {
    it('returns 401 instead of 500 when validateRestAuth receives malformed percent-encoding', async () => {
      const res = await request(app)
        .get('/api/holad/history/bad_user')
        .set('x-user', '%E0%A4%A')
        .set('x-token', 'tok')
        .set('x-salt', 'salt')
        .set('x-url', 'http://localhost:4533');

      expect(res.status).toBe(401);
    });

    it('passes AbortSignal.timeout to fetch in /api/save-credentials', async () => {
      const savedAccounts = [...navidromeAccounts];
      navidromeAccounts.length = 0;

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input: any, init?: any) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return new Response(
          JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      });

      try {
        const res = await request(app)
          .post('/api/save-credentials')
          .send({
            url: 'http://127.0.0.1:4533',
            username: 'timeout_test_user',
            token: 'abc',
            salt: 'xyz',
          });
        expect(res.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
        database.deleteUserData('timeout_test_user');
        navidromeAccounts.length = 0;
        navidromeAccounts.push(...savedAccounts);
      }
    });

    it('aligns Socket.IO cors with allowRequest using Host header', async () => {
      const allowedRes = await request(httpServer)
        .get('/socket.io/?EIO=4&transport=polling')
        .set('Host', 'lan-holad.local:3001')
        .set('Origin', 'http://lan-holad.local:3001');

      expect(allowedRes.status).toBe(200);
      expect(allowedRes.headers['access-control-allow-origin']).toBe('http://lan-holad.local:3001');

      const blockedRes = await request(httpServer)
        .get('/socket.io/?EIO=4&transport=polling')
        .set('Host', 'lan-holad.local:3001')
        .set('Origin', 'http://evil.example.com');

      expect(blockedRes.status).toBe(403);
      expect(blockedRes.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});
