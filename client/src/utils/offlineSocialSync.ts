import { starItem, unstarItem } from '../api/subsonic/social';
import { syncToggleExclusion, type ExclusionMetaInput } from '../api/exclusions';

const PENDING_LIKES_KEY = 'holad_pending_likes';
const PENDING_EXCLUSIONS_KEY = 'holad_pending_exclusions';
const PENDING_OFFLINE_EXCLUSIONS_FLAG = 'holad_pending_offline_exclusions';

export interface PendingLike {
  id: string;
  isAlbum: boolean;
  liked: boolean;
}

export interface PendingExclusion {
  entityId: string;
  entityType: 'track' | 'album';
  meta?: ExclusionMetaInput & { album?: string; artist?: string; fingerprint?: string };
}

const readJsonArray = <T>(key: string): T[] => {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const writeJsonArray = <T>(key: string, items: T[]) => {
  try {
    if (typeof localStorage === 'undefined') return;
    if (items.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(items));
    }
  } catch {
    // ignore storage errors
  }
};

export const queuePendingLike = (id: string, isAlbum: boolean, liked: boolean): void => {
  const existing = readJsonArray<PendingLike>(PENDING_LIKES_KEY).filter(
    (item) => !(item.id === id && Boolean(item.isAlbum) === Boolean(isAlbum))
  );
  existing.push({ id, isAlbum: Boolean(isAlbum), liked: Boolean(liked) });
  writeJsonArray(PENDING_LIKES_KEY, existing);
};

export const hasPendingLikes = (): boolean => {
  return readJsonArray<PendingLike>(PENDING_LIKES_KEY).length > 0;
};

export const flushPendingLikes = async (): Promise<void> => {
  const pending = readJsonArray<PendingLike>(PENDING_LIKES_KEY);
  if (pending.length === 0) return;

  const remaining: PendingLike[] = [];
  for (const item of pending) {
    try {
      const ok = item.liked
        ? await starItem(item.id, item.isAlbum, false)
        : await unstarItem(item.id, item.isAlbum, false);
      if (ok === false) {
        remaining.push(item);
      }
    } catch {
      remaining.push(item);
    }
  }

  writeJsonArray(PENDING_LIKES_KEY, remaining);
};

export const queuePendingExclusion = (
  entityId: string,
  entityType: 'track' | 'album',
  meta?: PendingExclusion['meta']
): void => {
  const existing = readJsonArray<PendingExclusion>(PENDING_EXCLUSIONS_KEY).filter(
    (item) => !(item.entityId === entityId && item.entityType === entityType)
  );
  existing.push({ entityId, entityType, meta });
  writeJsonArray(PENDING_EXCLUSIONS_KEY, existing);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PENDING_OFFLINE_EXCLUSIONS_FLAG, 'true');
    }
  } catch {
    // ignore storage errors
  }
};

export const hasPendingOfflineExclusions = (): boolean => {
  try {
    if (typeof localStorage === 'undefined') return false;
    return (
      localStorage.getItem(PENDING_OFFLINE_EXCLUSIONS_FLAG) === 'true' ||
      readJsonArray<PendingExclusion>(PENDING_EXCLUSIONS_KEY).length > 0
    );
  } catch {
    return false;
  }
};

export const flushPendingExclusions = async (): Promise<void> => {
  const pending = readJsonArray<PendingExclusion>(PENDING_EXCLUSIONS_KEY);
  if (pending.length === 0) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(PENDING_OFFLINE_EXCLUSIONS_FLAG);
      }
    } catch {
      // ignore
    }
    return;
  }

  const remaining: PendingExclusion[] = [];
  for (const item of pending) {
    try {
      const res = await syncToggleExclusion(item.entityId, item.entityType, item.meta);
      if (res === null) {
        remaining.push(item);
      }
    } catch {
      remaining.push(item);
    }
  }

  writeJsonArray(PENDING_EXCLUSIONS_KEY, remaining);
  try {
    if (typeof localStorage !== 'undefined') {
      if (remaining.length === 0) {
        localStorage.removeItem(PENDING_OFFLINE_EXCLUSIONS_FLAG);
      } else {
        localStorage.setItem(PENDING_OFFLINE_EXCLUSIONS_FLAG, 'true');
      }
    }
  } catch {
    // ignore
  }
};
