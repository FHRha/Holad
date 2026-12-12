import { describe, it, expect, vi, beforeEach } from 'vitest';
import { usePlayerStore } from '../../store/playerStore';
import { useHoladStore } from '../../store/holadStore';
import { handleRemoteCommand } from '../../connect/remoteCommandHandler';
import { starItem } from '../../api/subsonic/social';
import * as subsonicCore from '../../api/subsonic-core';
import * as exclusionsApi from '../../api/exclusions';
import {
  flushPendingLikes,
  hasPendingLikes,
  flushPendingExclusions,
  hasPendingOfflineExclusions,
} from '../../utils/offlineSocialSync';
import type { Track } from '../../types';

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id,
  title: `Track ${id}`,
  artist: `Artist ${id}`,
  album: `Album ${id}`,
  albumId: `album-${id}`,
  duration: 180,
  ...overrides,
});

describe('SSOT Likes & Exclusions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    usePlayerStore.setState({
      likedTrackIds: [],
      likedAlbumIds: [],
      excludedTrackIds: [],
      excludedAlbumIds: [],
      excludedFingerprints: [],
      queue: [],
      originalQueue: [],
      currentIndex: -1,
      repeatMode: 'off',
      isShuffle: false,
      roomId: null,
      role: null,
    });
  });

  it('toggleTrackLike emits likeToggled and starItem failure queues holad_pending_likes + flushPendingLikes retries', async () => {
    const sendRemoteCommandSpy = vi
      .spyOn(useHoladStore.getState(), 'sendRemoteCommand')
      .mockImplementation(() => {});

    usePlayerStore.getState().toggleTrackLike('track-1');
    expect(usePlayerStore.getState().likedTrackIds).toContain('track-1');
    expect(sendRemoteCommandSpy).toHaveBeenCalledWith('likeToggled', {
      id: 'track-1',
      isAlbum: false,
      isLiked: true,
    });

    usePlayerStore.getState().toggleTrackLike('track-1');
    expect(usePlayerStore.getState().likedTrackIds).not.toContain('track-1');
    expect(sendRemoteCommandSpy).toHaveBeenCalledWith('likeToggled', {
      id: 'track-1',
      isAlbum: false,
      isLiked: false,
    });

    const fetchSpy = vi
      .spyOn(subsonicCore, 'fetchWithRetry')
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const ok = await starItem('track-1', false);
    expect(ok).toBe(false);
    expect(hasPendingLikes()).toBe(true);
    expect(JSON.parse(localStorage.getItem('holad_pending_likes') || '[]')).toEqual([
      { id: 'track-1', isAlbum: false, liked: true },
    ]);

    await flushPendingLikes();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(hasPendingLikes()).toBe(false);
    expect(localStorage.getItem('holad_pending_likes')).toBeNull();
  });

  it('handleRemoteCommand applies likeToggled for tracks and albums', () => {
    const ctx = {
      socket: {} as any,
      deviceId: 'dev-1',
      roomId: 'room-1',
      activeDeviceId: 'dev-2',
      lastPausedAt: null,
    };

    handleRemoteCommand(
      { type: 'likeToggled', payload: { id: 't-10', isAlbum: false, isLiked: true } },
      ctx
    );
    expect(usePlayerStore.getState().likedTrackIds).toContain('t-10');

    handleRemoteCommand(
      { type: 'likeToggled', payload: { id: 't-10', isAlbum: false, isLiked: false } },
      ctx
    );
    expect(usePlayerStore.getState().likedTrackIds).not.toContain('t-10');

    handleRemoteCommand(
      { type: 'likeToggled', payload: { id: 'a-20', isAlbum: true, isLiked: true } },
      ctx
    );
    expect(usePlayerStore.getState().likedAlbumIds).toContain('a-20');
  });

  it('nextTrack() and prevTrack() skip isTrackExcluded tracks', () => {
    const t1 = makeTrack('t1');
    const t2 = makeTrack('t2');
    const t3 = makeTrack('t3');

    usePlayerStore.setState({
      queue: [t1, t2, t3],
      originalQueue: [t1, t2, t3],
      currentIndex: 0,
      excludedTrackIds: ['t2'],
      excludedAlbumIds: [],
      excludedFingerprints: [],
    });

    usePlayerStore.getState().nextTrack();
    expect(usePlayerStore.getState().currentIndex).toBe(2);

    usePlayerStore.getState().prevTrack();
    expect(usePlayerStore.getState().currentIndex).toBe(0);
  });

  it('toggleTrackExclude removes excluded track from queue and queues holad_pending_exclusions when syncToggleExclusion fails', async () => {
    const t1 = makeTrack('t1');
    const t2 = makeTrack('t2');
    const t3 = makeTrack('t3');

    usePlayerStore.setState({
      queue: [t1, t2, t3],
      originalQueue: [t1, t2, t3],
      currentIndex: 1,
    });

    const syncSpy = vi
      .spyOn(exclusionsApi, 'syncToggleExclusion')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(true);

    usePlayerStore.getState().toggleTrackExclude('t2', t2);

    const stateAfter = usePlayerStore.getState();
    expect(stateAfter.excludedTrackIds).toContain('t2');
    expect(stateAfter.queue.map((t) => t.id)).toEqual(['t1', 't3']);
    expect(stateAfter.originalQueue.map((t) => t.id)).toEqual(['t1', 't3']);
    expect(stateAfter.currentIndex).toBe(1);

    // Wait for async syncToggleExclusion promise rejection/null handling
    await vi.waitFor(() => {
      expect(hasPendingOfflineExclusions()).toBe(true);
    });
    const pending = JSON.parse(localStorage.getItem('holad_pending_exclusions') || '[]');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ entityId: 't2', entityType: 'track' });

    await flushPendingExclusions();
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(hasPendingOfflineExclusions()).toBe(false);
    expect(localStorage.getItem('holad_pending_exclusions')).toBeNull();
    expect(localStorage.getItem('holad_pending_offline_exclusions')).toBeNull();
  });
});
