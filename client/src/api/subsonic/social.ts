import { buildUrl, fetchWithRetry } from '../subsonic-core';
import { queuePendingLike } from '../../utils/offlineSocialSync';

export const starItem = async (id: string, isAlbum = false, queueOnError = true): Promise<boolean> => {
  const paramName = isAlbum ? 'albumId' : 'id';
  const url = buildUrl('star', { [paramName]: id });
  try {
    await fetchWithRetry(url);
    return true;
  } catch (err) {
    if (queueOnError) {
      queuePendingLike(id, isAlbum, true);
      return false;
    }
    throw err;
  }
};

export const unstarItem = async (id: string, isAlbum = false, queueOnError = true): Promise<boolean> => {
  const paramName = isAlbum ? 'albumId' : 'id';
  const url = buildUrl('unstar', { [paramName]: id });
  try {
    await fetchWithRetry(url);
    return true;
  } catch (err) {
    if (queueOnError) {
      queuePendingLike(id, isAlbum, false);
      return false;
    }
    throw err;
  }
};

export const fetchStarred = async () => {
  const url = buildUrl('getStarred2');
  const res = await fetchWithRetry(url);
  const data = await res.json();
  return data['subsonic-response']?.starred2 || data['subsonic-response']?.starred || { song: [], album: [] };
};

export const setItemRating = async (id: string, rating: number) => {
  const url = buildUrl('setRating', { id, rating: rating.toString() });
  await fetchWithRetry(url);
};

