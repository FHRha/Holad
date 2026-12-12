import crypto from 'crypto';
import type express from 'express';
import { getMasterEncryptionKey } from './db/crypto.js';

export type GuestTokenScope = 'demo' | 'room_listener' | 'room_cohost' | 'share';

export interface GuestTokenPayload {
  scope: GuestTokenScope;
  roomId?: string;
  demoSessionId?: string;
  trackIds?: string[];
  library: boolean;
  exp: number;
  jti: string;
}

export interface SignGuestTokenInput {
  scope: GuestTokenScope;
  roomId?: string;
  demoSessionId?: string;
  trackIds?: string[];
  library: boolean;
}

const VALID_SCOPES = new Set<GuestTokenScope>(['demo', 'room_listener', 'room_cohost', 'share']);
const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_QUOTA_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_QUOTA_ENTRIES = 5000;

interface StreamQuotaEntry {
  trackIds: Set<string>;
  resetAt: number;
}

const streamQuotaMap = new Map<string, StreamQuotaEntry>();

export function signGuestToken(input: SignGuestTokenInput, ttlMs = DEFAULT_TOKEN_TTL_MS): string {
  const payload: GuestTokenPayload = {
    scope: input.scope,
    library: Boolean(input.library),
    exp: Date.now() + ttlMs,
    jti: crypto.randomUUID(),
    ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
    ...(input.demoSessionId !== undefined ? { demoSessionId: input.demoSessionId } : {}),
    ...(input.trackIds !== undefined ? { trackIds: input.trackIds } : {})
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', getMasterEncryptionKey())
    .update(payloadB64)
    .digest('base64url');

  return `${payloadB64}.${sigB64}`;
}

export function verifyGuestToken(token: string | undefined | null): GuestTokenPayload | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > 8192) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }

  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return null;
  }

  const expectedSigB64 = crypto
    .createHmac('sha256', getMasterEncryptionKey())
    .update(payloadB64)
    .digest('base64url');

  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSigB64, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as GuestTokenPayload;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!VALID_SCOPES.has(parsed.scope)) return null;
    if (typeof parsed.library !== 'boolean') return null;
    if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) return null;
    if (typeof parsed.jti !== 'string' || parsed.jti.length === 0) return null;
    if (Date.now() > parsed.exp) return null;
    if (parsed.trackIds !== undefined && !Array.isArray(parsed.trackIds)) return null;

    return parsed;
  } catch {
    return null;
  }
}

export function extractGuestToken(req: express.Request): string | null {
  const headerVal = req.headers['x-guest-token'];
  if (typeof headerVal === 'string' && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  if (Array.isArray(headerVal) && typeof headerVal[0] === 'string' && headerVal[0].trim().length > 0) {
    return headerVal[0].trim();
  }

  const queryVal = req.query?.gt;
  if (typeof queryVal === 'string' && queryVal.trim().length > 0) {
    return queryVal.trim();
  }

  return null;
}

export function trackStreamQuota(
  key: string,
  trackId: string,
  maxUniqueTracks?: number,
  windowMs?: number
): { allowed: boolean; remaining: number } {
  const limit = maxUniqueTracks ?? (Number(process.env.GUEST_STREAM_TRACK_LIMIT) || 25);
  const window = windowMs ?? DEFAULT_QUOTA_WINDOW_MS;
  const now = Date.now();

  if (limit <= 0) {
    return { allowed: false, remaining: 0 };
  }

  const existing = streamQuotaMap.get(key);
  if (!existing || now >= existing.resetAt) {
    if (!existing && streamQuotaMap.size >= MAX_QUOTA_ENTRIES) {
      // Evict expired entries first, then oldest entry if still full
      for (const [k, v] of streamQuotaMap.entries()) {
        if (now >= v.resetAt) {
          streamQuotaMap.delete(k);
        }
        if (streamQuotaMap.size < MAX_QUOTA_ENTRIES) break;
      }
      if (streamQuotaMap.size >= MAX_QUOTA_ENTRIES) {
        const oldestKey = streamQuotaMap.keys().next().value;
        if (oldestKey !== undefined) {
          streamQuotaMap.delete(oldestKey);
        }
      }
    }

    const entry: StreamQuotaEntry = {
      trackIds: new Set<string>([trackId]),
      resetAt: now + window
    };
    streamQuotaMap.set(key, entry);
    return { allowed: true, remaining: Math.max(0, limit - 1) };
  }

  // Same trackId (e.g. Range seeks) must NOT consume additional quota
  if (existing.trackIds.has(trackId)) {
    return { allowed: true, remaining: Math.max(0, limit - existing.trackIds.size) };
  }

  if (existing.trackIds.size >= limit) {
    return { allowed: false, remaining: 0 };
  }

  existing.trackIds.add(trackId);
  return { allowed: true, remaining: Math.max(0, limit - existing.trackIds.size) };
}
