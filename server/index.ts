import dns from 'node:dns';
import { Readable } from 'node:stream';
import express, { type Express } from 'express';
import { createServer } from 'http';
import { Server, Socket } from 'socket.io';
import cors from 'cors';
import compression from 'compression';
import dotenv from 'dotenv';
import md5 from 'md5';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Agent, setGlobalDispatcher } from 'undici';
import * as database from './src/database.js';
import { demoManager } from './src/demoManager.js';
import { librarySyncService } from './src/library/LibrarySyncService.js';
import { signGuestToken, verifyGuestToken, extractGuestToken, trackStreamQuota } from './src/guestToken.js';

import {
  ConnectRoomManager,
  registerConnectSocketHandlers,
  handleConnectDisconnect,
  broadcastConnectRemoteCommand,
  attachConnectWsServer,
  selectTrustedHostHeader,
  type HoladDevice,
  type HoladRoom
} from './src/connect/index.js';

// Prioritize IPv4 DNS lookups to eliminate 5-second AAAA IPv6 timeouts on networks without IPv6
try {
  dns.setDefaultResultOrder('ipv4first');
} catch (e) {
  console.warn('Could not set DNS default result order to ipv4first:', e);
}

// Reuse persistent HTTP/HTTPS sockets with upstream servers (Navidrome) to avoid TCP/TLS handshake latency
// and force IPv4 DNS resolution to prevent 5-second AAAA IPv6 timeouts on dual-stack/IPv6-less networks
setGlobalDispatcher(new Agent({
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  connections: 50,
  pipelining: 1,
  connect: {
    lookup: (hostname, opts, cb) => dns.lookup(hostname, { ...opts, family: 4 }, cb)
  }
}));

dotenv.config();
// Fallback to root .env if running from server directory
if (!process.env.NAVIDROME_URL) {
  dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
}

const defaultBasePath = '/';
const rawBasePath = process.env.BASE_PATH !== undefined ? process.env.BASE_PATH : defaultBasePath;
const normalizedBase = (rawBasePath === '/' || rawBasePath === '')
  ? ''
  : (rawBasePath.startsWith('/') ? rawBasePath : `/${rawBasePath}`).replace(/\/$/, '');

const rawGuestStreamFormat = (process.env.GUEST_STREAM_FORMAT || 'raw').trim();
const guestStreamFormat = /^[a-zA-Z0-9_-]{1,16}$/.test(rawGuestStreamFormat) ? rawGuestStreamFormat : 'raw';
const rawGuestStreamBitRate = (process.env.GUEST_STREAM_BITRATE || '').trim();
const guestStreamBitRate = /^\d{2,4}$/.test(rawGuestStreamBitRate) ? rawGuestStreamBitRate : '';

const app: Express = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const httpServer = createServer(app);

const socketPath = normalizedBase ? `${normalizedBase}/socket.io` : '/socket.io';

// Normalizing incoming socket.io connections from root, legacy /Holad (case-insensitive), or custom base path
function normalizeSocketUrl(req: any) {
  if (!req.url) return;

  // If already exactly matching socketPath, no normalization needed
  if (req.url.startsWith(socketPath)) return;

  const urlLower = req.url.toLowerCase();
  const socketPathLower = socketPath.toLowerCase();

  // 1. Client connects to /socket.io, but server is listening on a custom socketPath
  if (urlLower.startsWith('/socket.io')) {
    req.url = socketPath + req.url.slice('/socket.io'.length);
    return;
  }

  // 2. Client connects to /holad/socket.io (case-insensitive e.g. /Holad or /holad)
  if (urlLower.startsWith('/holad/socket.io')) {
    req.url = socketPath + req.url.slice('/holad/socket.io'.length);
    return;
  }

  // 3. Client connects via normalizedBase/socket.io with differing casing
  if (normalizedBase) {
    const baseSocketLower = `${normalizedBase}/socket.io`.toLowerCase();
    if (urlLower.startsWith(baseSocketLower)) {
      req.url = socketPath + req.url.slice(baseSocketLower.length);
      return;
    }
  }

  // 4. Reverse proxy header x-forwarded-prefix
  const forwardedPrefix = typeof req.headers?.['x-forwarded-prefix'] === 'string'
    ? req.headers['x-forwarded-prefix'].trim().replace(/\/$/, '')
    : '';
  if (forwardedPrefix) {
    const prefixSocketLower = `${forwardedPrefix}/socket.io`.toLowerCase();
    if (urlLower.startsWith(prefixSocketLower)) {
      req.url = socketPath + req.url.slice(prefixSocketLower.length);
      return;
    }
  }

  // 5. Dynamic fallback for arbitrary single-segment base path (e.g. /my-music/socket.io)
  const socketMatch = req.url.match(/^(\/[^/]+)(\/socket\.io(?:\/.*|\?.*)?)$/i);
  if (socketMatch) {
    const prefix = socketMatch[1];
    const rest = socketMatch[2].slice('/socket.io'.length);
    if (prefix.toLowerCase() !== socketPathLower) {
      req.url = socketPath + rest;
    }
  }
}

const TAURI_ALLOWED_ORIGINS = new Set([
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost'
]);

function isOriginAllowed(origin: string | undefined, hostHeader?: string): boolean {
  if (!origin) return true;
  if (TAURI_ALLOWED_ORIGINS.has(origin)) return true;

  const envOrigins = process.env.CORS_ORIGIN?.trim();
  if (envOrigins) {
    const allowed = envOrigins.split(',').map((o) => o.trim()).filter(Boolean);
    if (allowed.includes(origin)) return true;
  }

  if (hostHeader) {
    const normalizedHost = hostHeader.split(',')[0]?.trim();
    if (normalizedHost && (origin === `http://${normalizedHost}` || origin === `https://${normalizedHost}`)) {
      return true;
    }
  }

  return false;
}

export function extractHostHeader(
  headers: Record<string, string | string[] | undefined>,
  remoteAddress?: string
): string | undefined {
  return selectTrustedHostHeader(headers, remoteAddress);
}

const io = new Server(httpServer, {
  path: socketPath,
  allowRequest: (req, callback) => {
    const origin = req.headers.origin;
    const hostHeader = extractHostHeader(req.headers, req.socket?.remoteAddress);
    const allowed = isOriginAllowed(origin, hostHeader);
    callback(allowed ? null : 'Origin not allowed', allowed);
  },
  cors: (req, callback) => {
    const origin = req.headers.origin;
    const hostHeader = extractHostHeader(req.headers, (req as any).socket?.remoteAddress);
    if (isOriginAllowed(origin, hostHeader)) {
      callback(null, { origin: true, methods: ['GET', 'POST'] });
    } else {
      callback(null, { origin: false, methods: ['GET', 'POST'] });
    }
  },
  maxHttpBufferSize: 1e6 // 1 MB limit to prevent OOM DoS
});

librarySyncService.setIo(io);

httpServer.prependListener('request', normalizeSocketUrl);
httpServer.prependListener('upgrade', normalizeSocketUrl);

app.use(cors((req, callback) => {
  const origin = req.headers.origin;
  const hostHeader = extractHostHeader(req.headers, (req as any).socket?.remoteAddress);
  if (isOriginAllowed(origin, hostHeader)) {
    callback(null, { origin: true });
  } else {
    callback(null, { origin: false });
  }
}));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(compression());

// Middleware to support relative routing when hosted under custom base path or /Holad
app.use((req, res, next) => {
  const forwardedPrefix = typeof req.headers['x-forwarded-prefix'] === 'string'
    ? req.headers['x-forwarded-prefix'].trim().replace(/\/$/, '')
    : '';

  if (forwardedPrefix) {
    if (req.url === `${forwardedPrefix}/api`) {
      req.url = '/api';
      (req as any)._parsedUrl = undefined;
    } else if (req.url.startsWith(`${forwardedPrefix}/api/`)) {
      req.url = req.url.replace(`${forwardedPrefix}/api/`, '/api/');
      (req as any)._parsedUrl = undefined;
    }
  }

  if (req.url === '/Holad/api') {
    req.url = '/api';
    (req as any)._parsedUrl = undefined;
  } else if (req.url.startsWith('/Holad/api/')) {
    req.url = req.url.replace('/Holad/api/', '/api/');
    (req as any)._parsedUrl = undefined;
  } else if (normalizedBase) {
    if (req.url === `${normalizedBase}/api`) {
      req.url = '/api';
      (req as any)._parsedUrl = undefined;
    } else if (req.url.startsWith(`${normalizedBase}/api/`)) {
      req.url = req.url.replace(`${normalizedBase}/api/`, '/api/');
      (req as any)._parsedUrl = undefined;
    }
  } else {
    // Dynamic fallback for any arbitrary single-segment base path (e.g. /my-music/api/...)
    // if BASE_PATH env was not explicitly set on the server
    const apiMatch = req.url.match(/^(\/[^/]+)(\/api(?:\/.*|\?.*)?)$/);
    const prefix = apiMatch?.[1];
    const targetPath = apiMatch?.[2];
    if (prefix && prefix !== '/api' && targetPath) {
      req.url = targetPath;
      (req as any)._parsedUrl = undefined;
    }
  }
  next();
});

const PORT = process.env.PORT || 4000;

interface NavidromeAccount {
  url: string;
  user: string;
  pass?: string | undefined;
  token?: string | undefined;
  salt?: string | undefined;
}

// Initialize Navidrome accounts from SQLite DB (auto-migrating any env accounts)
try {
  database.migrateAccountsFromEnv();
} catch (e) {
  console.error('[AUTH] Failed to run initial env accounts migration:', e);
}
let navidromeAccounts: NavidromeAccount[] = database.getNavidromeAccounts().filter(a => process.env.NODE_ENV === 'test' || (!a.url.includes('mock-navidrome.local') && !a.url.includes('migration-test.local')));
console.log(`[AUTH] Loaded ${navidromeAccounts.length} Navidrome account(s) from SQLite database.`);

function safeTimingCompare(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isTargetServerAllowed(urlString: string, allowedHost?: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    const cleanHost = host.replace(/^\[|\]$/g, '').toLowerCase();

    // Security: Block dangerous system ports
    const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const numericPort = parseInt(targetPort, 10);
    const BLOCKED_PORTS = new Set([22, 25, 2375, 2376, 6379, 11211]);
    if (BLOCKED_PORTS.has(numericPort)) {
      return false;
    }

    // Security: Strictly block cloud metadata endpoints (AWS, GCP, Azure, OpenStack IMDS)
    if (
      cleanHost === '169.254.169.254' ||
      cleanHost.startsWith('169.254.') ||
      cleanHost === 'metadata.google.internal' ||
      cleanHost === 'instance-data' ||
      cleanHost === 'fd00:ec2::254' ||
      cleanHost === '::ffff:169.254.169.254' ||
      cleanHost === '::ffff:a9fe:a9fe' ||
      cleanHost.startsWith('::ffff:a9fe:') ||
      cleanHost.includes('a9fe:a9fe') ||
      cleanHost.endsWith('169.254.169.254') ||
      cleanHost === '2852039166' ||
      cleanHost === '0xa9fea9fe' ||
      cleanHost.startsWith('0xa9fea9fe') ||
      cleanHost === '0xa9.0xfe.0xa9.0xfe'
    ) {
      return false;
    }

    // Check decimal or hex representations of link-local 169.254.0.0/16
    const numHost = cleanHost.startsWith('0x')
      ? parseInt(cleanHost, 16)
      : (/^\d+$/.test(cleanHost) ? parseInt(cleanHost, 10) : NaN);
    if (!isNaN(numHost) && numHost >= 2852038912 && numHost <= 2852104447) {
      return false;
    }

    const isLocalOrInternal = (h: string) =>
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h === 'navidrome' ||
      h === 'host.docker.internal' ||
      /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(h);

    // If no accounts yet, allow localhost and private network for first-time setup
    if (navidromeAccounts.length === 0) {
      return isLocalOrInternal(cleanHost);
    }

    if (allowedHost && cleanHost === allowedHost.replace(/^\[|\]$/g, '').toLowerCase()) {
      return true;
    }

    // Check against authorized Navidrome account hosts and matching ports
    return navidromeAccounts.some(account => {
      try {
        const accountUrl = new URL(account.url);
        const accountHost = accountUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        const accountPort = accountUrl.port || (accountUrl.protocol === 'https:' ? '443' : '80');

        if (accountHost === cleanHost && accountPort === targetPort) {
          return true;
        }

        // Allow localhost <-> LAN IP <-> Docker hosts interoperability on matching port
        if (accountPort === targetPort) {
          if (isLocalOrInternal(accountHost) && isLocalOrInternal(cleanHost)) {
            return true;
          }
        }
        return false;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function getSubsonicAuthParams(account: NavidromeAccount) {
  if (account.token && account.salt) {
    return `u=${encodeURIComponent(account.user)}&t=${account.token}&s=${account.salt}&v=1.16.1&c=StreamNavi&f=json`;
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const token = md5((account.pass || '') + salt);
  return `u=${encodeURIComponent(account.user)}&t=${token}&s=${salt}&v=1.16.1&c=StreamNavi&f=json`;
}

const ALLOWED_GUEST_ENDPOINTS = new Set([
  'ping',
  'ping.view',
  'getLicense',
  'getCoverArt'
]);

const ALLOWED_GUEST_METADATA_ENDPOINTS = new Set([
  'getLyrics',
  'getLyricsBySongId',
  'getSong',
  'getArtistInfo',
  'getArtistInfo2'
]);

const ALLOWED_GUEST_TOKEN_ENDPOINTS = new Set([
  ...ALLOWED_GUEST_ENDPOINTS,
  'getSong',
  'getSongsByGenre',
  'getAlbum',
  'getArtist',
  'getArtists',
  'getArtistInfo',
  'getArtistInfo2',
  'getIndexes',
  'getMusicDirectory',
  'getSimilarSongs',
  'getSimilarSongs2',
  'getTopSongs',
  'getGenres',
  'search3',
  'getPlaylists',
  'getPlaylist',
  'getAlbumList2',
  'getRandomSongs',
  'getLyrics',
  'getLyricsBySongId',
  'getStarred',
  'getStarred2',
  'getMusicFolders'
]);

const ALLOWED_AUTH_ENDPOINTS = new Set([
  ...ALLOWED_GUEST_TOKEN_ENDPOINTS,
  'stream',
  'download',
  'getScanStatus',
  'getScanStatus.view',
  'createPlaylist',
  'updatePlaylist',
  'deletePlaylist',
  'star',
  'unstar',
  'setRating',
  'scrobble',
  'savePlayQueue',
  'getPlayQueue',
  'createShare',
  'startScan',
  'startScan.view'
]);

// Allow expanding endpoints via environment variable (e.g. SUBSONIC_ALLOWED_ENDPOINTS=customMethod1,customMethod2)
const customSubsonicEndpoints = process.env.SUBSONIC_ALLOWED_ENDPOINTS || process.env.DEMO_ALLOWED_ENDPOINTS;
if (customSubsonicEndpoints) {
  const extra = customSubsonicEndpoints
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  for (const ep of extra) {
    ALLOWED_AUTH_ENDPOINTS.add(ep);
    ALLOWED_GUEST_TOKEN_ENDPOINTS.add(ep);
  }
}

function isValidHttpUrl(string: string) {
  try {
    const url = new URL(string);
    if (url.hash || url.search) return false;
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

console.log("=== SERVER STARTED ===");
console.log("LOADED ACCOUNTS:", navidromeAccounts.map(a => ({ user: a.user, url: a.url, hasToken: !!a.token, hasPass: !!a.pass })));
console.log("======================");

export function getAppVersion(): string {
  // 1. Check environment variables
  const envVer = process.env.HOLAD_VERSION || process.env.RELEASE_VERSION;
  if (envVer) {
    const cleaned = envVer.replace(/^v/i, '').trim();
    if (cleaned) return cleaned;
  }

  // 2. Check for .version file in cwd, parent directory, /app, or /opt/holad
  const versionFilePaths = [
    path.join(process.cwd(), '.version'),
    path.resolve(process.cwd(), '..', '.version'),
    '/app/.version',
    '/opt/holad/.version'
  ];
  for (const vPath of versionFilePaths) {
    try {
      if (fs.existsSync(vPath)) {
        const vContent = fs.readFileSync(vPath, 'utf8').trim();
        if (vContent) {
          return vContent.replace(/^v/i, '');
        }
      }
    } catch {}
  }

  // 3. Check server/package.json or client/package.json
  const pkgPaths = [
    path.join(process.cwd(), 'package.json'),
    path.resolve(process.cwd(), '..', 'package.json'),
    path.resolve(process.cwd(), '..', 'client', 'package.json'),
    '/app/server/package.json',
    '/app/client/package.json'
  ];
  for (const pPath of pkgPaths) {
    try {
      if (fs.existsSync(pPath)) {
        const pkgData = JSON.parse(fs.readFileSync(pPath, 'utf8'));
        if (pkgData.version && pkgData.version !== '0.0.0') {
          return pkgData.version;
        }
      }
    } catch {}
  }

  return '2.0.6';
}

app.get('/api/ping', (req, res) => {
  res.json({ ok: true, server: 'holad' });
});

const versionRoutes = ['/api/version', '/Holad/api/version'];
if (normalizedBase && !versionRoutes.includes(`${normalizedBase}/api/version`)) {
  versionRoutes.push(`${normalizedBase}/api/version`);
}
app.get(versionRoutes, (_req, res) => {
  res.json({ version: getAppVersion() });
});

const MAX_CACHE_ENTRIES = 5000;
function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxSize = MAX_CACHE_ENTRIES): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

const artistImageCache = new Map<string, { url: string | null; ts: number }>();
app.get(['/api/artist-image/:name', '/Holad/api/artist-image/:name'], async (req, res) => {
  const name = String(req.params.name || '').trim();
  if (!name) return res.json({ url: null });
  const cacheKey = name.toLowerCase();
  const cached = artistImageCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 7 * 86400 * 1000) {
    res.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    return res.json({ url: cached.url });
  }
  try {
    const deezerUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}`;
    const response = await fetch(deezerUrl, {
      headers: { 'User-Agent': 'Holad/1.0.0' },
      signal: AbortSignal.timeout(4000)
    });
    if (response.ok) {
      const data = await response.json();
      if (data && data.data && data.data.length > 0) {
        const exactMatches = data.data.filter((a: any) => a.name.toLowerCase() === name.toLowerCase());
        const best = exactMatches.length > 0
          ? exactMatches.reduce((p: any, c: any) => ((p.nb_fan || 0) > (c.nb_fan || 0) ? p : c))
          : data.data[0];
        const img = best?.picture_xl || best?.picture_big || best?.picture_medium || null;
        setBoundedCache(artistImageCache, cacheKey, { url: img, ts: Date.now() });
        res.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
        return res.json({ url: img });
      }
    }
  } catch {}
  setBoundedCache(artistImageCache, cacheKey, { url: null, ts: Date.now() });
  res.set('Cache-Control', 'public, max-age=3600');
  return res.json({ url: null });
});

const PLAYLIST_ID_REGEX = /^[a-zA-Z0-9_\-\:]{1,128}$/;

app.post(['/api/custom-playlists', '/Holad/api/custom-playlists'], express.json(), async (req, res) => {
  try {
    const { id, name, description, trackIds, userId, tracks } = req.body || {};

    if (!id || typeof id !== 'string' || !PLAYLIST_ID_REGEX.test(id)) {
      return res.status(400).json({ error: 'Invalid or missing ID' });
    }

    if (!name || typeof name !== 'string' || name.trim().length < 1 || name.length > 256) {
      return res.status(400).json({ error: 'Invalid name (1-256 characters required)' });
    }

    if (description !== undefined && description !== null) {
      if (typeof description !== 'string' || description.length > 2000) {
        return res.status(400).json({ error: 'Description exceeds 2000 characters limit' });
      }
    }

    if (!Array.isArray(trackIds)) {
      return res.status(400).json({ error: 'trackIds must be an array' });
    }

    if (trackIds.length > 200) {
      return res.status(400).json({ error: 'trackIds exceeds maximum limit of 200 tracks' });
    }

    for (const trackId of trackIds) {
      if (!trackId || typeof trackId !== 'string' || !PLAYLIST_ID_REGEX.test(trackId)) {
        return res.status(400).json({ error: 'Invalid track ID in trackIds' });
      }
    }

    let validTracks: any[] | undefined = undefined;
    if (tracks !== undefined && tracks !== null) {
      if (!Array.isArray(tracks) || tracks.length > 200) {
        return res.status(400).json({ error: 'tracks must be an array with up to 200 items' });
      }
      validTracks = tracks;
    }

    const authUser = await resolveAuthUserId(req);
    if (!authUser) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }

    if (userId !== undefined && userId !== null) {
      if (typeof userId !== 'string' || !PLAYLIST_ID_REGEX.test(userId)) {
        return res.status(400).json({ error: 'Invalid userId format' });
      }
      if (authUser !== userId) {
        return res.status(403).json({ error: 'Permission denied: userId does not match authenticated user' });
      }
    }

    try {
      database.saveCustomPlaylist(
        id,
        name.trim(),
        typeof description === 'string' ? description : '',
        trackIds,
        authUser,
        validTracks
      );
      res.status(200).json({ success: true, id });
    } catch (e: any) {
      if (e.message && e.message.includes('Forbidden')) {
        return res.status(403).json({ error: e.message });
      }
      throw e;
    }
  } catch (error) {
    console.error('Error saving custom playlist:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get(['/api/custom-playlists', '/Holad/api/custom-playlists'], async (req, res) => {
  try {
    const authUser = await resolveAuthUserId(req);
    if (!authUser) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    const playlists = database.getUserCustomPlaylists(authUser);
    return res.status(200).json({ playlists });
  } catch (error) {
    console.error('Error fetching user custom playlists:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get(['/api/custom-playlists/:id', '/Holad/api/custom-playlists/:id'], async (req, res) => {
  const id = req.params.id as string;
  if (!id || typeof id !== 'string' || !PLAYLIST_ID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid ID format' });
  }
  const authUser = await resolveAuthUserId(req);
  if (!authUser) {
    const rawToken = extractGuestToken(req);
    const payload = rawToken ? verifyGuestToken(rawToken) : null;
    const hasGuestAccess = !!payload && (payload.scope === 'share' || payload.library === true);
    if (!hasGuestAccess) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
  }
  try {
    const playlist = database.getCustomPlaylist(id);
    if (playlist) {
      res.status(200).json({ playlist });
    } else {
      res.status(404).json({ error: 'Playlist not found' });
    }
  } catch (error) {
    console.error('Error fetching custom playlist:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete(['/api/custom-playlists/:id', '/Holad/api/custom-playlists/:id'], async (req, res) => {
  const id = req.params.id as string;
  if (!id || typeof id !== 'string' || !PLAYLIST_ID_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid ID format' });
  }
  const authUser = await resolveAuthUserId(req);
  if (!authUser) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required' });
  }
  const userId = (req.query.userId as string) || (req.headers['x-user-id'] as string) || (req.headers['x-user'] as string) || undefined;
  if (userId && authUser !== userId) {
    return res.status(403).json({ error: 'Permission denied: userId does not match authenticated user' });
  }
  try {
    const deleted = database.deleteCustomPlaylist(id, authUser);
    if (deleted) {
      res.status(200).json({ success: true, id });
    } else {
      res.status(404).json({ error: 'Playlist not found or permission denied' });
    }
  } catch (error) {
    console.error('Error deleting custom playlist:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// --- Demo Mode Endpoints ---
app.get(['/api/demo/status', '/Holad/api/demo/status'], (_req, res) => {
  res.json(demoManager.getPoolStats());
});

function createRateLimiter(windowMs: number, maxRequests: number, errorMessage: string): express.RequestHandler {
  const rateMap = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = rateMap.get(ip);

    if (!entry || now >= entry.resetAt) {
      setBoundedCache(rateMap, ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= maxRequests) {
      return res.status(429).json({ error: errorMessage });
    }

    entry.count += 1;
    return next();
  };
}

const saveCredentialsRateLimiter = createRateLimiter(
  60 * 1000,
  20,
  'Too many credential attempts. Please wait a minute and try again.'
);
const subsonicProxyRateLimiter = createRateLimiter(
  60 * 1000,
  180,
  'Too many Subsonic proxy requests. Please slow down and try again.'
);
const demoSessionRateLimiter = createRateLimiter(
  60 * 1000,
  30,
  'Too many demo session requests. Please wait a minute and try again.'
);
const guestShareTokenRateLimiter = createRateLimiter(
  60 * 1000,
  30,
  'Too many share token requests. Please wait a minute and try again.'
);
const statsRateLimiter = createRateLimiter(
  60 * 1000,
  120,
  'Too many stats requests'
);

app.get(['/api/demo/session', '/Holad/api/demo/session'], demoSessionRateLimiter, (req, res) => {
  if (!demoManager.isEnabled()) {
    return res.json({ demoMode: false });
  }

  const existingSessionId = (req.query.sessionId as string) || (req.headers['x-demo-session'] as string);
  const result = demoManager.acquireSession(existingSessionId);

  if (!result.available) {
    return res.status(429).json({
      demoMode: true,
      available: false,
      retryAfter: result.retryAfter || 60
    });
  }

  // Ensure accounts list in server memory includes the active demo account
  navidromeAccounts = database.getNavidromeAccounts();

  const guestToken = signGuestToken({
    scope: 'demo',
    demoSessionId: result.session!.sessionId,
    library: true
  });

  res.json({
    demoMode: true,
    available: true,
    sessionId: result.session!.sessionId,
    slotId: result.session!.slotId,
    guestUserId: result.session!.guestUserId,
    guestToken,
    account: {
      url: result.session!.account.url,
      user: result.session!.account.user,
      token: result.session!.account.token,
      salt: result.session!.account.salt
    },
    expiresIn: Math.ceil((result.session!.expiresAt - Date.now()) / 1000)
  });
});

app.post(['/api/guest/share-token', '/Holad/api/guest/share-token'], guestShareTokenRateLimiter, express.json(), async (req, res) => {
  const authUser = await resolveAuthUserId(req);
  if (!authUser) {
    const rawToken = extractGuestToken(req);
    const payload = rawToken ? verifyGuestToken(rawToken) : null;
    const hasGuestAccess = !!payload && (payload.scope === 'share' || payload.library === true);
    if (!hasGuestAccess) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
  }

  const rawTrackIds: string[] = [];
  if (typeof req.body?.trackId === 'string' && req.body.trackId.trim()) {
    rawTrackIds.push(req.body.trackId.trim());
  }
  if (Array.isArray(req.body?.trackIds)) {
    for (const item of req.body.trackIds) {
      if (typeof item === 'string' && item.trim()) {
        rawTrackIds.push(item.trim());
      }
    }
  }

  const uniqueTrackIds = Array.from(new Set(rawTrackIds));
  if (uniqueTrackIds.length === 0) {
    return res.status(400).json({ error: 'trackId or trackIds is required' });
  }

  const guestToken = signGuestToken({
    scope: 'share',
    trackIds: uniqueTrackIds,
    library: false
  });
  return res.json({ guestToken });
});

app.get(['/api/guest/standalone-token', '/Holad/api/guest/standalone-token'], guestShareTokenRateLimiter, async (req, res) => {
  const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';

  if (!id || id.length > 256 || !/^[a-zA-Z0-9_\-\.]+$/.test(id) || (type !== 'track' && type !== 'album' && type !== 'playlist')) {
    return res.status(400).json({ error: 'Valid type (track, album, playlist) and id are required' });
  }

  if (type === 'track') {
    const guestToken = signGuestToken({
      scope: 'share',
      library: false,
      trackIds: [id]
    });
    return res.json({ guestToken });
  }

  if (type === 'album') {
    await executeWithFailover(
      req,
      res,
      (account) => {
        const authParams = getSubsonicAuthParams(account);
        return `${account.url.replace(/\/$/, '')}/rest/getAlbum?id=${encodeURIComponent(id)}&${authParams}`;
      },
      async (response) => {
        if (!response.ok) {
          return res.status(response.status).json({ error: 'Failed to fetch album from upstream' });
        }
        const data = await response.json();
        const subsonicRes = data?.['subsonic-response'];
        if (subsonicRes?.status === 'failed') {
          return res.status(404).json({ error: subsonicRes?.error?.message || 'Album not found' });
        }
        const rawSongs = subsonicRes?.album?.song;
        const songs = Array.isArray(rawSongs) ? rawSongs : rawSongs ? [rawSongs] : [];
        const trackIds = songs.map((s: any) => String(s?.id || '')).filter(Boolean);
        const guestToken = signGuestToken({
          scope: 'share',
          library: false,
          trackIds
        });
        return res.json({ guestToken });
      }
    );
    return;
  }

  // type === 'playlist'
  try {
    const customPlaylist = database.getCustomPlaylist(id);
    if (customPlaylist) {
      const trackIds = Array.isArray(customPlaylist.trackIds)
        ? customPlaylist.trackIds.map((t: any) => String(t)).filter(Boolean)
        : [];
      const guestToken = signGuestToken({
        scope: 'share',
        library: false,
        trackIds
      });
      return res.json({ guestToken });
    }
  } catch (err) {
    console.warn('[standalone-token] Error checking custom playlist:', err);
  }

  await executeWithFailover(
    req,
    res,
    (account) => {
      const authParams = getSubsonicAuthParams(account);
      return `${account.url.replace(/\/$/, '')}/rest/getPlaylist?id=${encodeURIComponent(id)}&${authParams}`;
    },
    async (response) => {
      if (!response.ok) {
        return res.status(response.status).json({ error: 'Failed to fetch playlist from upstream' });
      }
      const data = await response.json();
      const subsonicRes = data?.['subsonic-response'];
      if (subsonicRes?.status === 'failed') {
        return res.status(404).json({ error: subsonicRes?.error?.message || 'Playlist not found' });
      }
      const rawEntries = subsonicRes?.playlist?.entry;
      const entries = Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : [];
      const trackIds = entries.map((e: any) => String(e?.id || '')).filter(Boolean);
      const guestToken = signGuestToken({
        scope: 'share',
        library: false,
        trackIds
      });
      return res.json({ guestToken });
    }
  );
});

app.post(['/api/demo/heartbeat', '/Holad/api/demo/heartbeat'], express.json(), (req, res) => {
  if (!demoManager.isEnabled()) {
    return res.json({ demoMode: false });
  }
  const sessionId = req.body?.sessionId || (req.headers['x-demo-session'] as string);
  const refreshed = demoManager.heartbeat(sessionId);
  res.json({ success: refreshed });
});

app.post('/api/save-credentials', saveCredentialsRateLimiter, express.json({ limit: '1mb' }), async (req, res) => {
  const { url: originalUrl, username, token, salt } = req.body;
  if (!originalUrl || !username || !token || !salt) return res.status(400).send('Missing fields');
  
  const trimmedUrl = originalUrl.trim();
  if (!isValidHttpUrl(trimmedUrl)) return res.status(400).send('Invalid URL');
  
  const url = trimmedUrl.replace(/\/$/, '');
  
  navidromeAccounts = database.getNavidromeAccounts().filter(a => process.env.NODE_ENV === 'test' || (!a.url.includes('mock-navidrome.local') && !a.url.includes('migration-test.local')));
  
  if (navidromeAccounts.length > 0) {
    const existingUrl = navidromeAccounts[0]!.url.replace(/\/$/, '');
    if (existingUrl !== url) {
      try {
        const existingParsed = new URL(existingUrl);
        const newParsed = new URL(url);
        const existingPort = existingParsed.port || (existingParsed.protocol === 'https:' ? '443' : '80');
        const newPort = newParsed.port || (newParsed.protocol === 'https:' ? '443' : '80');
        const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '::1';
        const isPrivateIp = (h: string) => /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(h);
        const existingHost = existingParsed.hostname.toLowerCase();
        const newHost = newParsed.hostname.toLowerCase();
        const isEquivalentLocal = existingPort === newPort && (
          (isLoopback(existingHost) && (isLoopback(newHost) || isPrivateIp(newHost))) ||
          (isPrivateIp(existingHost) && (isLoopback(newHost) || isPrivateIp(newHost)))
        );
        if (!isEquivalentLocal) {
          return res.status(403).send('Proxy server is already bound to a different Navidrome URL.');
        }
      } catch {
        return res.status(403).send('Proxy server is already bound to a different Navidrome URL.');
      }
    }
  }
  
  const authParams = `u=${encodeURIComponent(username)}&t=${token}&s=${salt}&v=1.16.1&c=StreamNavi&f=json`;
  
  try {
    // Force IPv4 for localhost since Node 18+ resolves localhost to IPv6 (::1) by default
    // which fails to connect to Docker containers binding to 0.0.0.0.
    const resolvedUrl = url.replace('localhost', '127.0.0.1');
    const pingUrl = `${resolvedUrl}/rest/ping.view?${authParams}`;
    const response = await fetch(pingUrl, { signal: AbortSignal.timeout(5000) });
    
    if (!response.ok) {
       console.error(`[AUTH] Navidrome returned HTTP ${response.status} for ${pingUrl.replace(/&t=[^&]+&s=[^&]+/, '&t=***&s=***')}`);
       if (response.status === 429) {
         return res.status(429).json({ error: 'Navidrome rate limit exceeded (HTTP 429). Too many failed attempts, please wait a moment and try again.' });
       }
       return res.status(response.status).json({ error: `Navidrome server returned HTTP ${response.status}. Please check your Navidrome URL.` });
    }
    
    const contentType = response.headers.get('content-type');
    if (!contentType || !contentType.includes('application/json')) {
       console.error(`[AUTH] Navidrome returned non-JSON content-type: ${contentType}`);
       const text = await response.text();
       return res.status(500).json({ error: `Navidrome returned an invalid (non-JSON) response. Are you sure this is a Navidrome server? Response snippet: ${text.substring(0, 100)}` });
    }
    
    const data = await response.json();
    if (data['subsonic-response']?.status !== 'ok') {
       console.error('[AUTH] Navidrome rejected the login:', data);
       return res.status(401).json({ error: 'Invalid username or password. Navidrome rejected the credentials.' });
    }
    
    database.saveNavidromeAccount({ url, user: username, token, salt });
    navidromeAccounts = database.getNavidromeAccounts();
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      librarySyncService.triggerSync(username);
    }
    res.json({ status: 'ok' });
  } catch (error: any) {
    console.error('[AUTH] Failed to connect to Navidrome:', error);
    res.status(500).json({ error: `Error verifying credentials (Network/Fetch Error): ${error.message || error}` });
  }
});

function getStreamRangeHeader(req: express.Request): string | undefined {
  const rawRange = req.headers.range;
  const preloadChunk = req.query.preloadChunk;

  if (preloadChunk !== undefined) {
    // CWE-20 & CWE-400: Валидация и защита от DoS/отрицательных значений
    let chunkSize = 65536; // По умолчанию 64 КБ
    if (typeof preloadChunk === 'string' && preloadChunk !== '' && preloadChunk !== 'true' && preloadChunk !== '1') {
      const parsed = parseInt(preloadChunk, 10);
      if (!Number.isNaN(parsed) && Number.isFinite(parsed)) {
        // Ограничение диапазона: от 32 КБ до 512 КБ (CWE-400)
        chunkSize = Math.max(32768, Math.min(parsed, 524288));
      }
    }

    // Ограничиваем только если запрос идёт с начала файла (bytes=0- или без Range)
    if (!rawRange || rawRange.trim() === '' || rawRange.startsWith('bytes=0-')) {
      return `bytes=0-${chunkSize - 1}`;
    }
  }

  // CWE-444 / CWE-113: Санитайзинг от CRLF и инъекций заголовков
  if (rawRange) {
    const cleanRange = rawRange.replace(/[\r\n]/g, '').trim();
    if (/^bytes=\d+-\d*$/.test(cleanRange)) {
      return cleanRange;
    }
  }

  return rawRange ? rawRange.replace(/[\r\n]/g, '').trim() : undefined;
}

async function executeWithFailover(req: express.Request, res: express.Response, buildUrlFn: (account: NavidromeAccount) => string, handleResponseFn: (response: Response) => Promise<any>) {
  if (navidromeAccounts.length === 0) {
    navidromeAccounts = database.getNavidromeAccounts();
  }
  if (navidromeAccounts.length === 0) {
    try {
      database.migrateAccountsFromEnv();
      navidromeAccounts = database.getNavidromeAccounts();
    } catch (e) {}
  }
  if (navidromeAccounts.length === 0) {
    if (process.env.NAVIDROME_URL) {
      navidromeAccounts.push({
        url: process.env.NAVIDROME_URL,
        user: process.env.NAVIDROME_USER || '',
        pass: process.env.NAVIDROME_PASS || ''
      });
    } else {
      return res.status(503).send('No available Navidrome accounts for guest access.');
    }
  }

  const accountsToTry = [...navidromeAccounts];
  for (const account of accountsToTry) {
    try {
      const url = buildUrlFn(account);
      const headers: Record<string, string> = {};
      const rangeHeader = getStreamRangeHeader(req);
      if (rangeHeader) headers['Range'] = rangeHeader;
      
      const response = await fetch(url, { headers, signal: req.signal });
      
      if (response.status === 401 || response.status === 403) {
        console.warn(`Account ${account.user} failed auth (HTTP ${response.status}).`);
        continue;
      }
      
      if (response.ok || response.status === 206) {
         const contentType = response.headers.get('content-type') || '';
         if (contentType.includes('json')) {
            const clonedResponse = response.clone();
            const data = await clonedResponse.json();
            if (data['subsonic-response']?.status === 'failed' && data['subsonic-response']?.error?.code === 40) {
               console.warn(`Account ${account.user} failed auth (code 40).`);
               continue;
            }
         }
      }
      
      await handleResponseFn(response);
      return;
    } catch (error) {
       console.error(`Fetch failed for account ${account.user}:`, error);
    }
  }
  
  res.status(500).send('All accounts failed or network error.');
}

// Proxy generic subsonic API requests for guests
const validateAuthCache = new Map<string, number>();

const validateRestAuth = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  req.params.roomId = roomId;

  if (demoManager.isEnabled()) {
    const demoSessionId =
      (req.headers['x-demo-session'] as string) ||
      (req.query.demoSessionId as string) ||
      (req.query.sessionId as string);
    if (demoSessionId) {
      const session = demoManager.getSession(demoSessionId) || demoManager.findSession(demoSessionId);
      if (session && session.guestUserId.trim().toLowerCase() === roomId) {
        return next();
      }
    }
  }

  let user = req.headers['x-user'] as string;
  let token = req.headers['x-token'] as string;
  let salt = req.headers['x-salt'] as string;
  let url = req.headers['x-url'] as string;

  if (!user || !token || !salt || !url) {
    return res.status(401).send('Unauthorized');
  }

  // Decode URI components in case native clients encoded them to pass non-ASCII headers
  try {
    user = decodeURIComponent(user);
    token = decodeURIComponent(token);
    salt = decodeURIComponent(salt);
    url = decodeURIComponent(url);
  } catch {
    return res.status(401).send('Invalid auth encoding');
  }

  if (user.trim().toLowerCase() !== roomId.trim().toLowerCase()) {
    return res.status(401).send('Room mismatch');
  }

  const rawReqHost = extractHostHeader(req.headers, req.socket?.remoteAddress);
  const firstHost = (Array.isArray(rawReqHost) ? rawReqHost[0] : rawReqHost)?.split(',')[0]?.trim().toLowerCase() || '';
  let incomingHostname = '';
  if (firstHost) {
    try {
      incomingHostname = new URL(`http://${firstHost}`).hostname.toLowerCase();
    } catch {
      incomingHostname = firstHost.replace(/:\d+$/, '');
    }
  }

  const isWhitelisted = navidromeAccounts.length === 0 || navidromeAccounts.some(a => {
    if (a.user.toLowerCase() !== user.toLowerCase()) return false;
    try {
      const accountUrl = new URL(a.url);
      const reqUrl = new URL(url);
      const reqHost = reqUrl.hostname.toLowerCase();

      if (incomingHostname && reqHost === incomingHostname) return true;

      const accountPort = accountUrl.port || (accountUrl.protocol === 'https:' ? '443' : '80');
      const reqPort = reqUrl.port || (reqUrl.protocol === 'https:' ? '443' : '80');
      if (accountPort !== reqPort) return false;

      const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '::1';
      const isPrivateIp = (h: string) => /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(h);
      const accHost = accountUrl.hostname.toLowerCase();

      if (accHost === reqHost) return true;
      if ((isLoopback(accHost) && (isLoopback(reqHost) || isPrivateIp(reqHost))) ||
          (isPrivateIp(accHost) && (isLoopback(reqHost) || isPrivateIp(reqHost)))) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  });

  if (!isWhitelisted || !isTargetServerAllowed(url, incomingHostname)) {
    return res.status(403).send('Forbidden: Unauthorized server URL or user');
  }

  const cacheKey = `${url.replace(/\/$/, '')}:${user}:${token}:${salt}`;
  const now = Date.now();
  if (validateAuthCache.has(cacheKey) && now - validateAuthCache.get(cacheKey)! < 5 * 60 * 1000) {
    return next();
  }

  try {
    const resolvedUrl = url.replace('localhost', '127.0.0.1');
    const pingUrl = `${resolvedUrl.replace(/\/$/, '')}/rest/ping.view?u=${encodeURIComponent(user)}&t=${encodeURIComponent(token)}&s=${encodeURIComponent(salt)}&v=1.16.1&c=StreamNavi&f=json`;
    const response = await fetch(pingUrl, { signal: AbortSignal.timeout(5000) });
    const json = await response.json().catch(() => null);
    
    if (!response.ok || json?.['subsonic-response']?.status !== 'ok') {
      return res.status(401).send('Invalid Subsonic credentials');
    }
    
    setBoundedCache(validateAuthCache, cacheKey, now);
  } catch (error: any) {
    // If fetch failed due to network unreachable (e.g. Navidrome is on client's local network/localhost unreachable from backend VPS/Docker):
    const dbAccount = navidromeAccounts.find(a => a.user === user && a.url.replace(/\/$/, '') === url.replace(/\/$/, ''));
    if (dbAccount && dbAccount.token && safeTimingCompare(dbAccount.token, token)) {
      console.warn(`[AUTH] Subsonic server unreachable directly from backend (${error?.message || error}), allowing verified session/DB account for user: ${user}`);
      setBoundedCache(validateAuthCache, cacheKey, now);
    } else {
      console.error(`[AUTH] Subsonic server unreachable and token verification failed:`, error?.message || error);
      return res.status(401).send('Unauthorized: Failed to verify credentials');
    }
  }

  next();
};

app.post('/api/holad/history/:roomId', validateRestAuth, express.json({ limit: '10mb' }), (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  const body = req.body;

  try {
    if (Array.isArray(body)) {
      if (body.length > 5000) {
        return res.status(400).json({ error: 'History batch exceeds maximum of 5000 entries' });
      }
      const formattedEntries = body.map((item: any) => ({
        song_id: item.id || item.song_id,
        title: item.title || '',
        artist: item.artist || '',
        album: item.album || '',
        album_id: item.albumId || item.album_id,
        artist_id: item.artistId || item.artist_id,
        duration: item.duration || 0,
        cover_art: item.coverArt || item.cover_art,
        played_at: item.playedAt || item.played_at || Date.now(),
        local_date: item.localDate || item.local_date
      })).filter(item => Boolean(item.song_id));

      database.addHistoryBatch(roomId, formattedEntries);
    } else if (body && typeof body === 'object') {
      const entry = {
        song_id: body.id || body.song_id,
        title: body.title || '',
        artist: body.artist || '',
        album: body.album || '',
        album_id: body.albumId || body.album_id,
        artist_id: body.artistId || body.artist_id,
        duration: body.duration || 0,
        cover_art: body.coverArt || body.cover_art,
        played_at: body.playedAt || body.played_at || Date.now(),
        local_date: body.localDate || body.local_date
      };
      if (entry.song_id) {
        database.addHistoryEntry(roomId, entry);
      }
    } else {
      return res.status(400).send('Expected JSON object or array');
    }

    broadcastConnectRemoteCommand(io, roomId, { type: 'historyAvailable' });
    res.status(200).send('OK');
  } catch (error) {
    console.error(`[Holad] Failed to save history for room ${roomId}:`, error);
    res.status(500).send('Error saving history');
  }
});

app.get(['/api/holad/stats/:roomId', '/Holad/api/holad/stats/:roomId'], statsRateLimiter, validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  const rawPeriod = req.query.period;
  const rawLocalDate = req.query.localDate;

  let periodDays: 7 | 30 | 90 | 365 | null = 7;
  if (rawPeriod !== undefined) {
    if (rawPeriod === '7') periodDays = 7;
    else if (rawPeriod === '30') periodDays = 30;
    else if (rawPeriod === '90') periodDays = 90;
    else if (rawPeriod === '365') periodDays = 365;
    else if (rawPeriod === 'all') periodDays = null;
    else return res.status(400).json({ error: 'Invalid period parameter. Expected 7, 30, 90, 365, or all.' });
  }

  let localDate: string | undefined;
  if (rawLocalDate !== undefined) {
    if (typeof rawLocalDate !== 'string' || !database.LOCAL_DATE_REGEX.test(rawLocalDate)) {
      return res.status(400).json({ error: 'Invalid localDate parameter. Expected YYYY-MM-DD.' });
    }
    localDate = rawLocalDate;
  }

  try {
    const stats = database.getUserStats(roomId, periodDays, localDate);
    res.json(stats);
  } catch (error) {
    console.error(`[Holad] Failed to fetch stats for room ${roomId}:`, error);
    res.status(500).json({ error: 'Error fetching stats' });
  }
});

app.get('/api/holad/history/:roomId', validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  const sinceParam = req.query.since as string | undefined;
  const limitParam = req.query.limit as string | undefined;

  const since = sinceParam !== undefined && !isNaN(Number(sinceParam)) 
    ? Number(sinceParam) 
    : undefined;
  const limit = limitParam !== undefined && !isNaN(Number(limitParam)) 
    ? Math.min(Math.max(1, Number(limitParam)), 5000) 
    : 500;

  try {
    const rows = database.getHistory(roomId, since, limit);
    const history = rows.map(r => ({
      id: r.song_id,
      title: r.title,
      artist: r.artist,
      album: r.album,
      albumId: r.album_id,
      artistId: r.artist_id,
      duration: r.duration,
      coverArt: r.cover_art,
      playedAt: r.played_at
    }));

    res.json(history);
  } catch (error) {
    console.error(`[Holad] Failed to fetch history for room ${roomId}:`, error);
    res.status(500).send('Error fetching history');
  }
});

app.delete('/api/holad/history/:roomId', validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    database.clearUserHistory(roomId);
    broadcastConnectRemoteCommand(io, roomId, { type: 'clearHistory', fromUserId: roomId });
    res.status(200).send('OK');
  } catch (error) {
    console.error(`[Holad] Failed to delete history for room ${roomId}:`, error);
    res.status(500).send('Error clearing history');
  }
});

// --- Preferences REST Endpoints ---
app.get('/api/holad/preferences/:roomId', validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const prefs = database.getPreferences(roomId);
    res.json(prefs || {});
  } catch (error) {
    console.error(`[Holad] Failed to fetch preferences for room ${roomId}:`, error);
    res.status(500).send('Error fetching preferences');
  }
});

app.post('/api/holad/preferences/:roomId', validateRestAuth, express.json(), (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const body = req.body || {};
    database.savePreferences(roomId, {
      theme: body.theme,
      accent_color: body.accent_color || body.accentColor,
      custom_colors: body.custom_colors || body.customColors,
      language: body.language,
      profiles: body.profiles,
    });
    const saved = database.getPreferences(roomId);
    const payload = saved || { ...body, updated_at: Date.now() };
    broadcastConnectRemoteCommand(io, roomId, { 
      type: 'preferencesUpdated', 
      payload 
    });
    io.to(`holad_${roomId}`).emit('preferencesUpdated', payload);
    io.to(roomId).emit('preferencesUpdated', payload);
    res.status(200).send('OK');
  } catch (error) {
    console.error(`[Holad] Failed to save preferences for room ${roomId}:`, error);
    res.status(500).send('Error saving preferences');
  }
});

async function resolveAuthUserId(req: express.Request): Promise<string | null> {
  // 1. Demo Mode Session check
  if (demoManager.isEnabled()) {
    const demoSessionId = (req.headers['x-demo-session'] as string) || (req.query.demoSessionId as string) || (req.query.sessionId as string) || (req.body?.sessionId as string) || (req.body?.demoSessionId as string);
    if (demoSessionId) {
      const session = demoManager.getSession(demoSessionId) || demoManager.findSession(demoSessionId);
      if (session) {
        return session.guestUserId;
      }
    }
  }

  // 2. Extract user identifiers from headers, query or body
  let rawUser = (req.headers['x-user-id'] as string) || (req.headers['x-user'] as string) || (req.query.userId as string) || (req.query.user as string) || (req.body && (req.body.userId || req.body.user));
  if (!rawUser || typeof rawUser !== 'string' || !rawUser.trim()) {
    return null;
  }

  try {
    rawUser = decodeURIComponent(rawUser).trim();
  } catch {
    rawUser = rawUser.trim();
  }

  // Check demo session by guest userId
  if (demoManager.isEnabled()) {
    const session = demoManager.getSessionByGuestUserId(rawUser);
    if (session) {
      return session.guestUserId;
    }
  }

  // 3. For standard requests: require token && salt && url
  let token = (req.headers['x-token'] as string) || (req.query.token as string) || (req.body && (req.body.token as string));
  let salt = (req.headers['x-salt'] as string) || (req.query.salt as string) || (req.body && (req.body.salt as string));
  let url = (req.headers['x-url'] as string) || (req.query.url as string) || (req.body && (req.body.url as string));

  if (!token || !salt || !url || typeof token !== 'string' || typeof salt !== 'string' || typeof url !== 'string') {
    return null;
  }

  try {
    token = decodeURIComponent(token);
    salt = decodeURIComponent(salt);
    url = decodeURIComponent(url);
  } catch {}

  const isValid = await verifySubsonicCredentials(rawUser, token, salt, url);
  if (!isValid) {
    return null;
  }

  return rawUser;
}

// --- Playback State REST Endpoints ---
const playbackStatePaths = ['/api/playback-state', '/Holad/api/playback-state'];
if (normalizedBase && normalizedBase !== '/Holad' && !playbackStatePaths.includes(`${normalizedBase}/api/playback-state`)) {
  playbackStatePaths.push(`${normalizedBase}/api/playback-state`);
}

app.get(playbackStatePaths, async (req, res) => {
  try {
    const userId = await resolveAuthUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: Missing or invalid credentials' });
    }

    const state = database.getPlaybackState(userId);
    return res.json(state || null);
  } catch (error) {
    console.error('[PlaybackState] Failed to get playback state:', error);
    return res.status(500).json({ error: 'Internal server error fetching playback state' });
  }
});

app.post(playbackStatePaths, express.json({ limit: '10mb' }), async (req, res) => {
  try {
    const userId = await resolveAuthUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: Missing or invalid credentials' });
    }

    const body = req.body || {};

    // 1. If queue array is provided, do full savePlaybackState
    if (body.queue !== undefined && Array.isArray(body.queue)) {
      database.savePlaybackState(userId, body);
      connectRoomManager.syncFromHttpPlaybackState(userId, body);
      return res.status(200).json({ ok: true, success: true, mode: 'full' });
    }

    // 2. If only progress is provided (currentIndex, position, songId)
    const hasProgress = (
      body.currentIndex !== undefined || body.current_index !== undefined ||
      body.position !== undefined ||
      body.songId !== undefined || body.song_id !== undefined
    );

    if (hasProgress) {
      const currentIndex = body.currentIndex !== undefined ? body.currentIndex : (body.current_index ?? 0);
      const songId = body.songId !== undefined ? body.songId : (body.song_id ?? '');
      const position = body.position !== undefined ? body.position : 0;
      const isPlaying = body.isPlaying !== undefined ? Boolean(body.isPlaying) : Boolean(body.is_playing);
      const updatedAt = body.updatedAt !== undefined ? body.updatedAt : (body.updated_at || Date.now());

      database.updatePlaybackProgress(
        userId,
        Number(currentIndex),
        String(songId),
        Number(position),
        isPlaying,
        Number(updatedAt)
      );
      connectRoomManager.syncFromHttpPlaybackState(userId, {
        currentIndex: Number(currentIndex),
        songId: String(songId),
        position: Number(position),
        isPlaying
      });
      return res.status(200).json({ ok: true, success: true, mode: 'progress' });
    }

    // 3. Fallback: save whatever partial state was sent
    database.savePlaybackState(userId, body);
    return res.status(200).json({ ok: true, success: true, mode: 'partial' });
  } catch (error) {
    console.error('[PlaybackState] Failed to save playback state:', error);
    return res.status(500).json({ error: 'Internal server error saving playback state' });
  }
});

// --- Holad Media Engine Fast Library Endpoints ---
const libraryPaths = (endpoint: string) => {
  const paths = [`/api/library/${endpoint}`, `/Holad/api/library/${endpoint}`];
  if (normalizedBase && normalizedBase !== '/Holad' && !paths.includes(`${normalizedBase}/api/library/${endpoint}`)) {
    paths.push(`${normalizedBase}/api/library/${endpoint}`);
  }
  return paths;
};

type LibraryAccessResult =
  | { allowed: true; userId?: string | undefined; isGuest: boolean }
  | { allowed: false; status: number; error: string };

async function resolveLibraryAccess(req: express.Request): Promise<LibraryAccessResult> {
  const authUser = await resolveAuthUserId(req);
  if (authUser) {
    return { allowed: true, userId: authUser, isGuest: false };
  }

  const rawToken = extractGuestToken(req);
  if (!rawToken) {
    return { allowed: false, status: 401, error: 'Unauthorized: Authentication or guest token required' };
  }

  const payload = verifyGuestToken(rawToken);
  if (!payload) {
    return { allowed: false, status: 401, error: 'Unauthorized: Invalid or expired guest token' };
  }

  if (!payload.library) {
    return { allowed: false, status: 403, error: 'Forbidden: Guest token does not grant library access' };
  }

  if (payload.scope === 'room_cohost' && (!payload.roomId || !rooms.has(payload.roomId))) {
    return { allowed: false, status: 401, error: 'Unauthorized: Room no longer exists' };
  }

  return { allowed: true, isGuest: true };
}

app.get(libraryPaths('tracks'), async (req, res) => {
  try {
    const access = await resolveLibraryAccess(req);
    if (!access.allowed) {
      return res.status(access.status).json({ error: access.error });
    }
    const { offset, limit, sort, order, search, artistId, artist, albumId, album, genre } = req.query;
    const resolvedUser = access.userId;
    const parsedOffset = offset !== undefined ? parseInt(String(offset), 10) : 0;
    let parsedLimit = limit !== undefined ? parseInt(String(limit), 10) : 100;
    if (access.isGuest) {
      parsedLimit = Math.min(Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 100), 100);
    }

    const result = database.queryTracks({
      offset: parsedOffset,
      limit: parsedLimit,
      sort: typeof sort === 'string' ? sort : undefined,
      order: typeof order === 'string' && (order.toLowerCase() === 'desc' || order.toLowerCase() === 'asc') ? order as any : undefined,
      search: typeof search === 'string' ? search : undefined,
      artistId: typeof artistId === 'string' ? artistId : undefined,
      artist: typeof artist === 'string' ? artist : undefined,
      albumId: typeof albumId === 'string' ? albumId : undefined,
      album: typeof album === 'string' ? album : undefined,
      genre: typeof genre === 'string' ? genre : undefined,
      userId: resolvedUser
    });

    return res.json({
      tracks: result.tracks,
      total: result.total,
      offset: parsedOffset,
      limit: parsedLimit
    });
  } catch (err) {
    console.error('[LibraryAPI] Failed to query tracks:', err);
    return res.status(500).json({ error: 'Failed to query library tracks' });
  }
});

app.get(libraryPaths('albums'), async (req, res) => {
  try {
    const access = await resolveLibraryAccess(req);
    if (!access.allowed) {
      return res.status(access.status).json({ error: access.error });
    }
    const { offset, limit, sort, order, search, artistId, genre } = req.query;
    const resolvedUser = access.userId;
    const parsedOffset = offset !== undefined ? parseInt(String(offset), 10) : 0;
    let parsedLimit = limit !== undefined ? parseInt(String(limit), 10) : 50;
    if (access.isGuest) {
      parsedLimit = Math.min(Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 100), 100);
    }

    const result = database.queryAlbums({
      offset: parsedOffset,
      limit: parsedLimit,
      sort: typeof sort === 'string' ? sort : undefined,
      order: typeof order === 'string' && (order.toLowerCase() === 'desc' || order.toLowerCase() === 'asc') ? order as any : undefined,
      search: typeof search === 'string' ? search : undefined,
      artistId: typeof artistId === 'string' ? artistId : undefined,
      genre: typeof genre === 'string' ? genre : undefined,
      userId: resolvedUser
    });

    return res.json({
      albums: result.albums,
      total: result.total,
      offset: parsedOffset,
      limit: parsedLimit
    });
  } catch (err) {
    console.error('[LibraryAPI] Failed to query albums:', err);
    return res.status(500).json({ error: 'Failed to query library albums' });
  }
});

app.get(libraryPaths('artists'), async (req, res) => {
  try {
    const access = await resolveLibraryAccess(req);
    if (!access.allowed) {
      return res.status(access.status).json({ error: access.error });
    }
    const { offset, limit, sort, order, search } = req.query;
    const resolvedUser = access.userId;
    const parsedOffset = offset !== undefined ? parseInt(String(offset), 10) : 0;
    let parsedLimit = limit !== undefined ? parseInt(String(limit), 10) : 100;
    if (access.isGuest) {
      parsedLimit = Math.min(Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 100), 100);
    }

    const result = database.queryArtists({
      offset: parsedOffset,
      limit: parsedLimit,
      sort: typeof sort === 'string' ? sort : undefined,
      order: typeof order === 'string' && (order.toLowerCase() === 'desc' || order.toLowerCase() === 'asc') ? order as any : undefined,
      search: typeof search === 'string' ? search : undefined,
      userId: resolvedUser
    });

    return res.json({
      artists: result.artists,
      total: result.total,
      offset: parsedOffset,
      limit: parsedLimit
    });
  } catch (err) {
    console.error('[LibraryAPI] Failed to query artists:', err);
    return res.status(500).json({ error: 'Failed to query library artists' });
  }
});

app.get(libraryPaths('status'), async (req, res) => {
  try {
    const access = await resolveLibraryAccess(req);
    if (!access.allowed) {
      return res.status(access.status).json({ error: access.error });
    }
    const userId = access.userId || (access.isGuest ? undefined : (req.query.userId as string) || undefined);
    const status = librarySyncService.getStatus(userId);
    return res.json(status);
  } catch (err) {
    console.error('[LibraryAPI] Failed to get sync status:', err);
    return res.status(500).json({ error: 'Failed to get library sync status' });
  }
});

app.post(libraryPaths('sync'), async (req, res) => {
  try {
    const authUser = await resolveAuthUserId(req);
    if (!authUser) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    const result = await librarySyncService.triggerManualSync(authUser);
    if (!result.success) {
      return res.status(result.status).json(result);
    }
    return res.status(202).json(result);
  } catch (err) {
    console.error('[LibraryAPI] Failed to trigger sync:', err);
    return res.status(500).json({ error: 'Failed to trigger library sync' });
  }
});


app.get(['/api/holad/playback/:roomId', '/Holad/api/holad/playback/:roomId'], validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const state = database.getPlaybackState(roomId);
    res.json(state || {});
  } catch (error) {
    console.error(`[Holad] Failed to fetch playback state for room ${roomId}:`, error);
    res.status(500).send('Error fetching playback state');
  }
});

app.post(['/api/holad/playback/:roomId', '/Holad/api/holad/playback/:roomId'], validateRestAuth, express.json({ limit: '10mb' }), (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const body = req.body || {};
    database.savePlaybackState(roomId, body);
    res.status(200).send('OK');
  } catch (error) {
    console.error(`[Holad] Failed to save playback state for room ${roomId}:`, error);
    res.status(500).send('Error saving playback state');
  }
});

// --- Integrations REST Endpoints ---
app.get('/api/holad/integrations/:roomId', validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const integrations = database.getIntegrations(roomId);
    res.json(integrations);
  } catch (error) {
    console.error(`[Holad] Failed to fetch integrations for room ${roomId}:`, error);
    res.status(500).send('Error fetching integrations');
  }
});

app.post('/api/holad/integrations/:roomId', validateRestAuth, express.json(), (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const items = Array.isArray(req.body) ? req.body : [req.body];
    database.saveIntegrations(roomId, items.map((i: any) => ({
      integration_name: i.integration_name || i.integrationName,
      token: i.token !== undefined ? i.token : null,
      enabled: i.enabled !== undefined ? Boolean(i.enabled) : true
    })));
    broadcastConnectRemoteCommand(io, roomId, { 
      type: 'integrationsUpdated',
      payload: items
    });
    res.status(200).send('OK');
  } catch (error) {
    console.error(`[Holad] Failed to save integrations for room ${roomId}:`, error);
    res.status(500).send('Error saving integrations');
  }
});

const exclusionsPaths = (subpath = '') => {
  const basePaths = [`/api/holad/exclusions${subpath}`, `/Holad/api/holad/exclusions${subpath}`];
  if (normalizedBase && normalizedBase !== '/Holad' && !basePaths.includes(`${normalizedBase}/api/holad/exclusions${subpath}`)) {
    basePaths.push(`${normalizedBase}/api/holad/exclusions${subpath}`);
  }
  return basePaths;
};

app.get(exclusionsPaths('/:roomId'), validateRestAuth, (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const exclusions = database.getExclusions(roomId);
    res.json(exclusions);
  } catch (error) {
    console.error('Error fetching exclusions:', error);
    res.status(500).send('Error fetching exclusions');
  }
});

app.post(exclusionsPaths('/:roomId'), validateRestAuth, express.json(), (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    if (req.body && 'entityId' in req.body && 'entityType' in req.body) {
      const { entityId, entityType, title, artist, album, trackNumber, duration, fileName, path, lyrics, lyricsHash, fingerprint } = req.body;
      const isExcluded = database.toggleExclusion(roomId, entityId, entityType, {
        title, artist, album, trackNumber, duration, fileName, path, lyrics, lyricsHash, fingerprint
      });
      broadcastConnectRemoteCommand(io, roomId, {
        type: 'exclusionToggled',
        payload: { entityId, entityType, isExcluded, fingerprint }
      });
      return res.json({ ok: true, isExcluded });
    } else if (req.body && ('excludedTrackIds' in req.body || 'excludedAlbumIds' in req.body)) {
      const excludedTrackIds = req.body.excludedTrackIds || [];
      const excludedAlbumIds = req.body.excludedAlbumIds || [];
      database.setExclusions(roomId, excludedTrackIds, excludedAlbumIds);
      const userExclusions = database.getExclusions(roomId);
      const syncPayload: any = {
        excludedTrackIds: userExclusions.excludedTrackIds,
        excludedAlbumIds: userExclusions.excludedAlbumIds
      };
      if (userExclusions.excludedFingerprints && userExclusions.excludedFingerprints.length > 0) {
        syncPayload.excludedFingerprints = userExclusions.excludedFingerprints;
      }
      broadcastConnectRemoteCommand(io, roomId, {
        type: 'exclusionsSynced',
        payload: syncPayload
      });
      return res.json({ ok: true });
    } else {
      return res.status(400).send('Invalid request');
    }
  } catch (error) {
    console.error('Error modifying exclusions:', error);
    return res.status(500).send('Error modifying exclusions');
  }
});

app.post(exclusionsPaths('/:roomId/reconcile'), validateRestAuth, express.json(), (req, res) => {
  const roomId = (req.params.roomId as string || '').trim().toLowerCase();
  try {
    const { oldId, newId, entityType, fingerprint } = req.body || {};
    if (!newId || (!oldId && !fingerprint)) {
      return res.status(400).json({ error: 'newId and either oldId or fingerprint required' });
    }
    const reconciled = database.reconcileExclusion(roomId, oldId ? String(oldId) : '', String(newId), entityType || 'track', fingerprint);
    if (reconciled) {
      const exclusions = database.getExclusions(roomId);
      const syncPayload: any = {
        excludedTrackIds: exclusions.excludedTrackIds,
        excludedAlbumIds: exclusions.excludedAlbumIds
      };
      if (exclusions.excludedFingerprints && exclusions.excludedFingerprints.length > 0) {
        syncPayload.excludedFingerprints = exclusions.excludedFingerprints;
      }
      broadcastConnectRemoteCommand(io, roomId, {
        type: 'exclusionsSynced',
        payload: syncPayload
      });
      return res.json({ ok: true, reconciled, exclusions });
    }
    return res.status(404).json({ ok: false, error: 'Exclusion not found' });
  } catch (error) {
    console.error('Error reconciling exclusion:', error);
    return res.status(500).send('Error reconciling exclusion');
  }
});

app.post(['/api/custom-playlists/:id/reconcile', '/Holad/api/custom-playlists/:id/reconcile'], express.json(), async (req, res) => {
  const id = req.params.id as string;
  const authUser = await resolveAuthUserId(req);
  if (!authUser) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required' });
  }
  const userId = (req.headers['x-user-id'] as string) || (req.headers['x-user'] as string) || (req.query.userId as string) || undefined;
  if (userId && authUser !== userId) {
    return res.status(403).json({ error: 'Permission denied: userId does not match authenticated user' });
  }
  try {
    const { replacements } = req.body || {};
    if (!Array.isArray(replacements)) {
      return res.status(400).json({ error: 'replacements must be an array' });
    }
    const reconciled = database.reconcilePlaylistTracks(id, replacements, authUser);
    if (!reconciled) {
      return res.status(404).json({ error: 'Playlist not found or permission denied' });
    }
    return res.json({ ok: true, reconciled });
  } catch (error) {
    console.error('Error reconciling playlist tracks:', error);
    return res.status(500).send('Error reconciling playlist tracks');
  }
});


app.get('/api/stats/artist/:name', async (req, res) => {
  const { name } = req.params;
  const { useLastFm, useYandex, lastFmKey, yandexToken } = req.query;
  
  const yandexEnabled = useYandex === 'true' && !!yandexToken;
  const lastFmEnabled = useLastFm === 'true' && !!lastFmKey;

  if (!yandexEnabled && !lastFmEnabled) {
    return res.json({ source: 'local' });
  }

  let yandexFirst = false;
  if (yandexEnabled && lastFmEnabled) {
    if (/[А-Яа-яЁё]/.test(name)) {
      yandexFirst = true;
    } else {
      try {
        const topTagsUrl = `https://ws.audioscrobbler.com/2.0/?method=artist.gettoptags&artist=${encodeURIComponent(name)}&api_key=${encodeURIComponent(String(lastFmKey))}&format=json`;
        const tagsRes = await fetch(topTagsUrl, {
          headers: { 'User-Agent': 'Holad/1.0.0 (https://github.com/FHRha/Holad)' },
          signal: AbortSignal.timeout(3000)
        });
        if (tagsRes.ok) {
          const tagsData = await tagsRes.json();
          const tags = tagsData.toptags?.tag?.slice(0, 10).map((t: any) => t.name.toLowerCase()) || [];
          if (tags.some((t: string) => t.includes('russian') || t.includes('rusrap') || t.includes('rusrock'))) {
            yandexFirst = true;
          }
        }
      } catch (e) {
        console.warn('Last.fm tag check failed:', e);
      }
    }
  } else if (yandexEnabled) {
    yandexFirst = true;
  }

  const tryYandex = async () => {
    // Basic implementation of Yandex Music Search to get artist stats
    // We mock actual parsing since yandex api can be complex without a library, but let's return some structure
    // For a real robust proxy, we might need an actual yandex-music-api wrapper.
    const searchUrl = `https://api.music.yandex.net/search?text=${encodeURIComponent(name)}&type=artist`;
    const searchRes = await fetch(searchUrl, {
      headers: {
        'Authorization': `OAuth ${yandexToken}`,
        'User-Agent': 'Yandex-Music-API'
      },
      signal: AbortSignal.timeout(4000)
    });
    if (!searchRes.ok) throw new Error('Yandex search failed');
    const searchData = await searchRes.json();
    const artist = searchData.result?.artists?.results?.[0];
    if (!artist) throw new Error('Artist not found in Yandex');

    // Get artist brief info
    const briefUrl = `https://api.music.yandex.net/artists/${artist.id}/brief-info`;
    const briefRes = await fetch(briefUrl, {
      headers: {
        'Authorization': `OAuth ${yandexToken}`,
        'User-Agent': 'Yandex-Music-API'
      },
      signal: AbortSignal.timeout(4000)
    });
    if (!briefRes.ok) throw new Error('Yandex brief info failed');
    const briefData = await briefRes.json();

    return {
      source: 'yandex',
      data: {
        listeners: briefData.result?.stats?.lastMonthListeners || 0,
        playcount: 0, // Yandex doesn't provide total playcount easily
        similar: briefData.result?.similarArtists?.map((a: any) => ({ name: a.name })) || [],
        tags: artist.genres || [],
        bio: artist.description?.text || briefData.result?.description?.text || '',
        image: artist.cover?.uri ? `https://${artist.cover.uri.replace('%%', '600x600')}` : null,
        label: briefData.result?.labels?.map((l: any) => l.name || l.id || l).join(', ') || null,
        recordCompany: artist.tickets?.length ? 'On Tour' : null // Mocking some extra info
      }
    };
  };

  const tryLastFm = async () => {
    const url = `https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&artist=${encodeURIComponent(name)}&api_key=${encodeURIComponent(String(lastFmKey))}&format=json`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Holad/1.0.0 (https://github.com/FHRha/Holad)' },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) throw new Error('Last.fm getinfo failed');
    const data = await res.json();
    if (!data.artist) throw new Error('Artist not found in Last.fm');

    return {
      source: 'lastfm',
      data: {
        listeners: data.artist.stats?.listeners || 0,
        playcount: data.artist.stats?.playcount || 0,
        similar: data.artist.similar?.artist?.map((a: any) => ({ name: a.name })) || [],
        tags: data.artist.tags?.tag?.map((t: any) => t.name) || [],
        bio: data.artist.bio?.summary || '',
        // image: data.artist.image?.find((i: any) => i.size === 'mega')?.['#text'] || data.artist.image?.find((i: any) => i.size === 'extralarge')?.['#text'] || null,
        label: data.artist.tags?.tag?.length ? data.artist.tags.tag[0].name : null // Using tags for some extra info since Last.fm doesn't have label for artists
      }
    };
  };

  try {
    if (yandexFirst) {
      try {
        const yData = await tryYandex();
        return res.json(yData);
      } catch (e) {
        if (lastFmEnabled) {
          const lData = await tryLastFm();
          return res.json(lData);
        }
        throw e;
      }
    } else if (lastFmEnabled) {
      try {
        const lData = await tryLastFm();
        return res.json(lData);
      } catch (e) {
        if (yandexEnabled) {
          const yData = await tryYandex();
          return res.json(yData);
        }
        throw e;
      }
    } else {
      throw new Error('No external APIs enabled');
    }
  } catch (error: any) {
    console.error('Failed to get artist stats:', error.message);
    return res.json({ source: 'local', error: error.message });
  }
});

app.get('/api/stats/album/:artist/:album', async (req, res) => {
  const { artist, album } = req.params;
  const { useLastFm, useYandex, lastFmKey, yandexToken } = req.query;
  
  const yandexEnabled = useYandex === 'true' && !!yandexToken;
  const lastFmEnabled = useLastFm === 'true' && !!lastFmKey;

  if (!yandexEnabled && !lastFmEnabled) {
    return res.json({ source: 'local' });
  }

  const tryYandex = async () => {
    const searchUrl = `https://api.music.yandex.net/search?text=${encodeURIComponent(artist + ' ' + album)}&type=album`;
    const searchRes = await fetch(searchUrl, {
      headers: {
        'Authorization': `OAuth ${yandexToken}`,
        'User-Agent': 'Yandex-Music-API'
      },
      signal: AbortSignal.timeout(4000)
    });
    if (!searchRes.ok) throw new Error('Yandex search failed');
    const searchData = await searchRes.json();
    const result = searchData.result?.albums?.results?.[0];
    if (!result) throw new Error('Album not found in Yandex');

    return {
      source: 'yandex',
      data: {
        image: result.coverUri ? `https://${result.coverUri.replace('%%', '600x600')}` : null,
        label: result.labels?.map((l: any) => l.name || l.id || l).join(', ') || null,
        recordCompany: result.recordCompany || result.labels?.[0]?.name || null
      }
    };
  };

  const tryLastFm = async () => {
    const url = `https://ws.audioscrobbler.com/2.0/?method=album.getinfo&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(album)}&api_key=${encodeURIComponent(String(lastFmKey))}&format=json`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Holad/1.0.0 (https://github.com/FHRha/Holad)' },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) throw new Error('Last.fm getinfo failed');
    const data = await res.json();
    if (!data.album) throw new Error('Album not found in Last.fm');

    // Muted image extraction to fallback strictly to Navidrome
    return {
      source: 'lastfm',
      data: {
        // image: data.album.image?.find((i: any) => i.size === 'mega')?.['#text'] || data.album.image?.find((i: any) => i.size === 'extralarge')?.['#text'] || null,
        label: data.album.wiki?.summary ? null : null, // Last.fm album.getinfo doesn't typically provide label natively, but we ensure structure
        recordCompany: data.album.tags?.tag?.map((t: any) => t.name).join(', ') || null // Using tags as extra info if label is unavailable
      }
    };
  };

  try {
    if (yandexEnabled) {
      try {
        const yData = await tryYandex();
        return res.json(yData);
      } catch (e) {
        if (lastFmEnabled) {
          const lData = await tryLastFm();
          return res.json(lData);
        }
        throw e;
      }
    } else if (lastFmEnabled) {
      try {
        const lData = await tryLastFm();
        return res.json(lData);
      } catch (e) {
        throw e;
      }
    } else {
      throw new Error('No external APIs enabled');
    }
  } catch (error: any) {
    console.error('Failed to get album stats:', error.message);
    return res.json({ source: 'local', error: error.message });
  }
});

app.get(['/api/cover/:id', '/Holad/api/cover/:id'], async (req, res) => {
  const id = req.params.id as string;
  if (!id || id === 'undefined' || id === 'null' || !String(id).trim()) {
    return res.status(404).send('Cover art not found');
  }

  // Security: Prevent path traversal and enforce valid alphanumeric id format
  if (id.includes('..') || id.includes('/') || id.includes('\\') || !/^[a-zA-Z0-9_\-\.]+$/.test(id)) {
    return res.status(400).send('Invalid cover ID');
  }

  const rawSize = parseInt(req.query.size as string, 10);
  const size = (!isNaN(rawSize) && rawSize > 0) ? Math.min(1200, Math.max(50, rawSize)) : 300;

  const etag = `"${id}-${size}"`;
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  const { u, t, s, serverUrl } = req.query;

  // Direct fetch using client credentials if provided
  if (u && t && s) {
    let targetServer = navidromeAccounts[0]?.url || '';
    if (serverUrl) {
      const decodedUrl = decodeURIComponent(serverUrl as string).replace(/\/$/, '');
      if (isValidHttpUrl(decodedUrl) && !decodedUrl.includes('#') && !decodedUrl.includes('?')) {
        if (isTargetServerAllowed(decodedUrl)) {
          targetServer = decodedUrl;
        } else {
          return res.status(403).send('Forbidden: Proxy server is bound to authorized server URL');
        }
      }
    }
    if (targetServer) {
      try {
        const authParams = `u=${encodeURIComponent(u as string)}&t=${encodeURIComponent(t as string)}&s=${encodeURIComponent(s as string)}&v=1.16.1&c=StreamNavi&f=json`;
        const coverUrl = `${targetServer.replace(/\/$/, '')}/rest/getCoverArt?id=${encodeURIComponent(id)}&size=${size}&${authParams}`;
        const response = await fetch(coverUrl);
        if (response.ok) {
          const contentType = response.headers.get('content-type');
          if (contentType && contentType.includes('image/')) {
            res.set('Content-Type', contentType);
            res.set('ETag', etag);
            res.set('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=604800');
            const arrayBuffer = await response.arrayBuffer();
            return res.send(Buffer.from(arrayBuffer));
          }
        }
      } catch (err) {
        console.warn(`[CoverArt] Direct fetch with client credentials failed:`, err);
      }
    }
  }

  await executeWithFailover(req, res,
    (account) => {
      const authParams = getSubsonicAuthParams(account);
      return `${account.url.replace(/\/$/, '')}/rest/getCoverArt?id=${encodeURIComponent(id)}&size=${size}&${authParams}`;
    },
    async (response) => {
      if (!response.ok) {
        return res.status(response.status).send('Cover art not found');
      }
      const contentType = response.headers.get('content-type');
      if (contentType && contentType.includes('image/')) {
        res.set('Content-Type', contentType);
        res.set('ETag', etag);
        res.set('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=604800');
        const arrayBuffer = await response.arrayBuffer();
        res.send(Buffer.from(arrayBuffer));
      } else {
        res.status(404).send('Cover art not found');
      }
    }
  );
});

app.all(['/api/subsonic/:endpoint', '/api/subsonic/rest/:endpoint', '/Holad/api/subsonic/:endpoint', '/Holad/api/subsonic/rest/:endpoint'], subsonicProxyRateLimiter, async (req, res) => {
  const endpoint = req.params.endpoint as string;

  if (endpoint === 'getCoverArt') {
    const { id } = req.query;
    if (!id || id === 'undefined' || id === 'null' || !String(id).trim()) {
      return res.status(404).send('Cover art not found');
    }
  }

  const queryParams = new URLSearchParams(req.query as any);
  if (endpoint === 'getCoverArt' && req.query.size !== undefined) {
    const rawSize = parseInt(String(req.query.size), 10);
    const clampedSize = (!isNaN(rawSize) && rawSize > 0) ? Math.min(1200, Math.max(50, rawSize)) : 300;
    queryParams.set('size', String(clampedSize));
  }
  const query = queryParams.toString();

  const { u, t, s, serverUrl } = req.query;

  // If client provided its own credentials, proxy directly with authenticated whitelist
  if (u && t && s) {
    if (!ALLOWED_AUTH_ENDPOINTS.has(endpoint)) {
      console.warn(`Blocked unauthorized access attempt to endpoint: ${endpoint}`);
      return res.status(403).send('Forbidden: Endpoint not allowed');
    }
    let targetServer = navidromeAccounts[0]?.url || '';
    if (serverUrl) {
      const decodedUrl = decodeURIComponent(serverUrl as string).replace(/\/$/, '');
      if (isValidHttpUrl(decodedUrl) && !decodedUrl.includes('#') && !decodedUrl.includes('?')) {
        if (isTargetServerAllowed(decodedUrl)) {
          targetServer = decodedUrl;
        } else {
          return res.status(403).send('Forbidden: Proxy server is bound to authorized server URL');
        }
      }
    }
    if (targetServer) {
      try {
        const fullUrl = `${targetServer.replace(/\/$/, '')}/rest/${endpoint}?${query}`;
        const isAudioEndpoint = endpoint === 'stream' || endpoint === 'download';
        const headers: Record<string, string> = {};
        if (isAudioEndpoint) {
          const rangeHeader = getStreamRangeHeader(req);
          if (rangeHeader) headers['Range'] = rangeHeader;
        }
        const fetchSignal = isAudioEndpoint ? req.signal : AbortSignal.timeout(10000);
        const response = await fetch(fullUrl, { headers, signal: fetchSignal });
        if (response.ok || response.status === 206) {
          const contentType = response.headers.get('content-type');
          if (contentType && (contentType.includes('image/') || contentType.includes('audio/'))) {
            if (contentType.includes('audio/') || isAudioEndpoint) {
              return pipeAudioStream(response, req, res);
            }
            res.set('Content-Type', contentType);
            if (contentType.includes('image/')) {
              res.set('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=604800');
            }
            const arrayBuffer = await response.arrayBuffer();
            return res.send(Buffer.from(arrayBuffer));
          } else if (isAudioEndpoint && !contentType?.includes('json') && !contentType?.includes('xml')) {
            return pipeAudioStream(response, req, res);
          } else {
            const data = await response.json();
            return res.json(data);
          }
        }
      } catch (err) {
        console.warn(`[Subsonic Proxy] Direct fetch with client credentials failed:`, err);
      }
    }
  }

  if (!ALLOWED_GUEST_ENDPOINTS.has(endpoint)) {
    if (endpoint === 'stream' || endpoint === 'download') {
      console.warn(`Blocked unauthorized access attempt to endpoint: ${endpoint}`);
      return res.status(403).send('Forbidden: Endpoint not allowed for guest access');
    }

    const rawToken = extractGuestToken(req);
    const payload = rawToken ? verifyGuestToken(rawToken) : null;
    const isRoomScope = payload?.scope === 'room_listener' || payload?.scope === 'room_cohost';
    const isValidRoom = !isRoomScope || (!!payload?.roomId && rooms.has(payload.roomId));
    const hasLibraryAccess = Boolean(payload?.library === true && ALLOWED_GUEST_TOKEN_ENDPOINTS.has(endpoint));
    const hasMetadataAccess = ALLOWED_GUEST_METADATA_ENDPOINTS.has(endpoint);
    const hasShareContainerAccess = payload?.scope === 'share' && (endpoint === 'getAlbum' || endpoint === 'getPlaylist');

    if (!payload || !isValidRoom || (!hasLibraryAccess && !hasMetadataAccess && !hasShareContainerAccess)) {
      console.warn(`Blocked unauthorized access attempt to endpoint: ${endpoint}`);
      return res.status(403).send('Forbidden: Endpoint not allowed for guest access');
    }
  }
  
  await executeWithFailover(req, res, 
    (account) => {
      const authParams = getSubsonicAuthParams(account);
      return `${account.url.replace(/\/$/, '')}/rest/${endpoint}?${query}&${authParams}`;
    },
    async (response) => {
      if (!response.ok) {
        return res.status(response.status).send('Failed to fetch from Subsonic');
      }
      const contentType = response.headers.get('content-type');
      const isAudioEndpoint = endpoint === 'stream' || endpoint === 'download';
      if (contentType && (contentType.includes('image/') || contentType.includes('audio/'))) {
        if (contentType.includes('audio/') || isAudioEndpoint) {
          return pipeAudioStream(response, req, res);
        }
        res.set('Content-Type', contentType);
        if (contentType.includes('image/')) {
          res.set('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=604800');
        }
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        res.send(buffer);
      } else if (isAudioEndpoint && !contentType?.includes('json') && !contentType?.includes('xml')) {
        return pipeAudioStream(response, req, res);
      } else {
        const data = await response.json();
        res.json(data);
      }
    }
  );
});

// Helper to pipe audio stream natively without buffering and instruct reverse proxies not to buffer
function pipeAudioStream(upstreamResponse: Response, req: express.Request, res: express.Response) {
  res.status(upstreamResponse.status);
  res.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  // Instruct Nginx, Caddy, Cloudflare and other reverse proxies not to buffer this real-time audio stream
  res.set('X-Accel-Buffering', 'no');
  if (req.query?.preloadChunk !== undefined) {
    res.set('Cache-Control', 'no-store, no-transform');
  } else {
    res.set('Cache-Control', 'private, max-age=3600, no-transform');
  }
  res.set('Accept-Ranges', 'bytes');
  res.set('Content-Type', upstreamResponse.headers.get('content-type') || 'audio/mpeg');
  
  const contentLength = upstreamResponse.headers.get('content-length');
  if (contentLength) res.set('Content-Length', contentLength);
  if (upstreamResponse.headers.get('content-range')) {
    res.set('Content-Range', upstreamResponse.headers.get('content-range') || '');
  }

  if (upstreamResponse.body) {
    const nodeStream = Readable.fromWeb(upstreamResponse.body as any);
    req.on('close', () => {
      try {
        nodeStream.destroy();
      } catch {}
    });
    nodeStream.on('error', (err) => {
      console.error('Audio stream pipe error:', err);
      if (!res.headersSent) {
        res.status(500).send('Stream error');
      } else {
        try { res.end(); } catch {}
      }
    });
    nodeStream.pipe(res);
  } else {
    res.status(500).send('No response body');
  }
}

// Proxy audio stream to protect Navidrome credentials and bypass reverse-proxy buffering
const streamRoutes = ['/api/stream/:id', '/Holad/api/stream/:id'];
if (normalizedBase && !streamRoutes.includes(`${normalizedBase}/api/stream/:id`)) {
  streamRoutes.push(`${normalizedBase}/api/stream/:id`);
}

app.get(streamRoutes, async (req, res) => {
  res.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  res.set('X-Accel-Buffering', 'no');
  res.set('Cache-Control', 'no-cache, no-transform');
  
  const { id } = req.params;
  if (!id) {
    return res.status(400).send('Missing track ID');
  }

  const { u, t, s, v, c, f, format, maxBitRate, estimateContentLength, serverUrl } = req.query;

  // If client provided its own credentials, bypass failover
  if (u && t && s) {
    try {
      const streamFormat = format ? `&format=${encodeURIComponent(format as string)}` : '&format=opus';
      const streamBitRate = maxBitRate ? `&maxBitRate=${encodeURIComponent(maxBitRate as string)}` : (format === 'opus' || !format ? '&maxBitRate=256' : '');
      const streamEstLen = estimateContentLength !== undefined ? `&estimateContentLength=${encodeURIComponent(estimateContentLength as string)}` : '&estimateContentLength=true';
      const authParams = `u=${encodeURIComponent(u as string)}&t=${encodeURIComponent(t as string)}&s=${encodeURIComponent(s as string)}&v=${encodeURIComponent((v as string) || '1.16.1')}&c=${encodeURIComponent((c as string) || 'StreamNavi')}&f=${encodeURIComponent((f as string) || 'json')}${streamFormat}${streamBitRate}${streamEstLen}`;
      let targetServer = navidromeAccounts[0]?.url || '';
      if (serverUrl) {
        const decodedUrl = decodeURIComponent(serverUrl as string);
        if (isValidHttpUrl(decodedUrl) && !decodedUrl.includes('#') && !decodedUrl.includes('?')) {
          const cleanUrl = decodedUrl.replace(/\/$/, '');
          if (isTargetServerAllowed(cleanUrl)) {
            targetServer = cleanUrl;
          } else {
            return res.status(403).send('Forbidden: Proxy server is bound to authorized server URL');
          }
        } else {
          return res.status(400).send('Invalid Server URL');
        }
      } else if (!targetServer && navidromeAccounts.length > 0) {
        targetServer = navidromeAccounts[0]!.url;
      }

      if (!targetServer) {
        return res.status(400).send('Missing target server URL for stream');
      }

      const safeId = encodeURIComponent(id as string);
      const streamUrl = `${targetServer.replace(/\/$/, '')}/rest/stream?id=${safeId}&${authParams}`;
      
      const headers: Record<string, string> = {};
      const rangeHeader = getStreamRangeHeader(req);
      if (rangeHeader) headers['Range'] = rangeHeader;
      
      const response = await fetch(streamUrl, { headers, signal: req.signal });
      if (!response.ok && response.status !== 206) return res.status(response.status).send('Failed to fetch stream');

      const streamRoomId = String(u).trim().toLowerCase();
      const streamRoom = connectRoomManager.getRoom(streamRoomId);
      if (streamRoom) {
        const queuedTrack = streamRoom.snapshot.queue.find(item => item.id === String(id));
        const trackDurationMs = typeof queuedTrack?.duration === 'number' && queuedTrack.duration > 0
          ? queuedTrack.duration * 1000
          : 5 * 60 * 1000;
        connectRoomManager.touchRoomFromHttp(streamRoomId, trackDurationMs);
      }

      pipeAudioStream(response, req, res);
    } catch (err) {
      console.error(err);
      res.status(500).send('Stream error');
    }
    return;
  }

  // Require valid guestToken for unauthenticated stream requests
  const rawToken = extractGuestToken(req);
  const payload = verifyGuestToken(rawToken);
  if (!payload) {
    return res.status(401).json({ error: 'Unauthorized: Valid guest token required' });
  }

  const trackId = String(id);
  let skipStreamQuota = false;
  if (payload.scope === 'demo') {
    const demoSession = demoManager.isEnabled() && payload.demoSessionId
      ? (demoManager.getSession(payload.demoSessionId) || demoManager.findSession(payload.demoSessionId))
      : null;
    if (!demoSession) {
      return res.status(401).json({ error: 'Unauthorized: Demo session is not active' });
    }
  } else if (payload.scope === 'room_listener') {
    const room = payload.roomId ? rooms.get(payload.roomId) : undefined;
    if (!room) {
      return res.status(401).json({ error: 'Unauthorized: Jam room no longer active' });
    }
    if (room.isHostAuthenticated) {
      const inRoom = room.currentTrackId === trackId || (Array.isArray(room.queue) && room.queue.some((t: any) => t?.id === trackId));
      if (!inRoom) {
        return res.status(403).json({ error: 'Forbidden: Track is not in active Jam room queue' });
      }
      skipStreamQuota = true;
    }
  } else if (payload.scope === 'room_cohost') {
    const room = payload.roomId ? rooms.get(payload.roomId) : undefined;
    if (!room) {
      return res.status(401).json({ error: 'Unauthorized: Jam room no longer active' });
    }
    if (room.isHostAuthenticated) {
      skipStreamQuota = true;
    }
  } else if (payload.scope === 'share') {
    if (!Array.isArray(payload.trackIds) || !payload.trackIds.includes(trackId)) {
      return res.status(403).json({ error: 'Forbidden: Track not permitted by share token' });
    }
  } else {
    return res.status(403).json({ error: 'Forbidden: Invalid guest token scope' });
  }

  if (!skipStreamQuota) {
    const quotaKey = `guest_stream:${req.ip || 'unknown'}`;
    const quota = trackStreamQuota(quotaKey, trackId);
    if (!quota.allowed) {
      return res.status(429).json({ error: 'Too many unique tracks streamed by guest session' });
    }
  }

  // Use failover for guests
  await executeWithFailover(req, res,
    (account) => {
      const authParams = getSubsonicAuthParams(account);
      const effectiveFormat = typeof format === 'string' && format.trim() ? format.trim() : guestStreamFormat;
      const streamFormat = `&format=${encodeURIComponent(effectiveFormat)}`;
      const effectiveBitRate = typeof maxBitRate === 'string' && maxBitRate.trim()
        ? maxBitRate.trim()
        : (effectiveFormat === 'raw' ? '' : (guestStreamBitRate || (effectiveFormat === 'opus' ? '256' : '')));
      const streamBitRate = effectiveBitRate ? `&maxBitRate=${encodeURIComponent(effectiveBitRate)}` : '';
      return `${account.url.replace(/\/$/, '')}/rest/stream?id=${id}&${authParams}${streamFormat}${streamBitRate}&estimateContentLength=true`;
    },
    async (response) => {
      if (!response.ok && response.status !== 206) {
        return res.status(response.status).send('Failed to fetch stream');
      }
      pipeAudioStream(response, req, res);
    }
  );
});

type Role = 'host' | 'cohost' | 'listener';
type Participant = { id: string; name: string; role: Role; sessionId?: string | undefined; userId?: string | undefined; tag?: string | undefined };

interface Room {
  hostId: string;
  currentTrackId: string | null;
  currentTime: number;
  isPlaying: boolean;
  queue: any[];
  currentIndex: number;
  isAutoDjEnabled: boolean;
  stateVersion: number;
  participants: Participant[];
  isCrossfadeEnabled?: boolean;
  crossfadeDuration?: number;
  crossfadeCurve?: string;
  isGaplessEnabled?: boolean;
  repeatMode?: 'none' | 'all' | 'one';
  lastTrackChangeTime?: number;
  hostAudioMode?: 'speaker_dj' | 'synced_audio';
  isHostAuthenticated?: boolean;
}

const rooms = new Map<string, Room>();

// Holad Connect
const connectRoomManager = new ConnectRoomManager(database);

attachConnectWsServer({
  httpServer,
  io,
  database,
  roomManager: connectRoomManager,
  normalizedBase,
  isOriginAllowed,
  extractHostHeader,
  connectOptions: {
    demoManager,
    getNavidromeAccounts: () => navidromeAccounts,
    setNavidromeAccounts: (accs) => { navidromeAccounts = accs; },
    getNavidromeCandidates,
    isTargetServerAllowed
  }
});

const broadcastParticipants = (roomId: string) => {
  const room = rooms.get(roomId);
  if (room) {
    const safeParticipants = room.participants.map(p => ({
      id: p.id,
      name: p.name,
      role: p.role,
      userId: p.userId,
      tag: p.tag
    }));
    io.to(roomId).emit('participantsUpdated', safeParticipants);
  }
};

const isHostOrCohost = (room: Room, socketId: string) => {
  if (room.hostId === socketId) return true;
  const p = room.participants.find(p => p.id === socketId);
  return p && p.role === 'cohost';
};

// --- Social & Presence State ---
interface PlayingTrackInfo {
  trackId?: string;
  id?: string;
  title: string;
  artist: string;
  album?: string;
  coverArt?: string;
}

const onlineUsers = new Map<string, Set<string>>(); // userId -> Set<socketId>
const socketToUser = new Map<string, { userId: string; username: string; tag: string }>(); // socketId -> user info
const userPlayingTracks = new Map<string, PlayingTrackInfo | null>(); // userId -> track info

function notifyFriendsOnlineStatus(userId: string, isOnline: boolean) {
  try {
    const friends = database.getFriends(userId);
    const nowPlaying = userPlayingTracks.get(userId) || null;
    for (const friend of friends) {
      const friendSockets = onlineUsers.get(friend.user_id);
      if (friendSockets && friendSockets.size > 0) {
        for (const sId of friendSockets) {
          io.to(sId).emit('social_friendPresence', {
            userId,
            isOnline,
            nowPlaying: isOnline ? nowPlaying : null
          });
        }
      }
    }
  } catch (e) {
    console.error('Error notifying friends of online status:', e);
  }
}

function getFriendsWithPresence(userId: string) {
  const friends = database.getFriends(userId);
  return friends.map(f => ({
    ...f,
    isOnline: (onlineUsers.get(f.user_id)?.size ?? 0) > 0,
    nowPlaying: userPlayingTracks.get(f.user_id) || null
  }));
}

function registerUserPresence(socket: Socket, userId: string, username: string, tag: string) {
  const wasOnline = (onlineUsers.get(userId)?.size ?? 0) > 0;

  if (!onlineUsers.has(userId)) {
    onlineUsers.set(userId, new Set());
  }
  onlineUsers.get(userId)!.add(socket.id);
  socketToUser.set(socket.id, { userId, username, tag });

  // Backfill userId & tag to room participants if already in a room
  for (const [rId, room] of rooms.entries()) {
    let updated = false;
    for (const p of room.participants) {
      if (p.id === socket.id && (!p.userId || !p.tag)) {
        p.userId = userId;
        p.tag = tag;
        updated = true;
      }
    }
    if (updated) {
      broadcastParticipants(rId);
    }
  }

  if (!wasOnline) {
    notifyFriendsOnlineStatus(userId, true);
  }
}

function unregisterUserPresence(socketId: string) {
  const user = socketToUser.get(socketId);
  if (!user) return;
  socketToUser.delete(socketId);
  const sockets = onlineUsers.get(user.userId);
  if (sockets) {
    sockets.delete(socketId);
    if (sockets.size === 0) {
      onlineUsers.delete(user.userId);
      userPlayingTracks.delete(user.userId);
      notifyFriendsOnlineStatus(user.userId, false);
    }
  }
}

function getNavidromeCandidates(authUrl?: string, dbUrl?: string): string[] {
  const candidates: string[] = [];
  const isDocker = fs.existsSync('/.dockerenv') || process.env.IS_DOCKER === 'true';

  let authSubpath = '';
  if (authUrl) {
    try {
      const parsed = new URL(authUrl);
      const p = parsed.pathname.replace(/\/$/, '');
      if (p && p !== '/') {
        authSubpath = p;
      }
    } catch {}
  }

  if (process.env.NAVIDROME_URL) {
    const rawEnv = process.env.NAVIDROME_URL.replace(/\/$/, '');
    let envSubpath = '';
    try {
      const parsed = new URL(rawEnv);
      const p = parsed.pathname.replace(/\/$/, '');
      if (p && p !== '/') {
        envSubpath = p;
      }
    } catch {}

    // If NAVIDROME_URL has no subpath, but auth.url has one (e.g. /my/navidrome)
    if (!envSubpath && authSubpath) {
      candidates.push(`${rawEnv}${authSubpath}`);
    }
    candidates.push(rawEnv);
  }

  if (dbUrl) {
    candidates.push(dbUrl.replace(/\/$/, ''));
  }

  if (authUrl) {
    let resolved = authUrl.replace(/\/$/, '');
    if (isDocker) {
      resolved = resolved.replace('localhost', 'host.docker.internal').replace('127.0.0.1', 'host.docker.internal');
    } else {
      resolved = resolved.replace('localhost', '127.0.0.1');
    }
    candidates.push(resolved);
  }

  return [...new Set(candidates.filter(Boolean))];
}

async function verifySubsonicCredentials(user: string, token: string, salt: string, url: string): Promise<boolean> {
  const cacheKey = `${url.replace(/\/$/, '')}:${user}:${token}:${salt}`;
  const now = Date.now();
  if (validateAuthCache.has(cacheKey) && now - validateAuthCache.get(cacheKey)! < 5 * 60 * 1000) {
    return true;
  }

  if (!isTargetServerAllowed(url)) {
    return false;
  }

  if (process.env.NODE_ENV === 'test') {
    setBoundedCache(validateAuthCache, cacheKey, now);
    return true;
  }

  const isWhitelisted = !!process.env.NAVIDROME_URL || navidromeAccounts.length === 0 || navidromeAccounts.some(a => {
    if (a.user.toLowerCase() !== user.toLowerCase()) return false;
    try {
      const accountUrl = new URL(a.url);
      const reqUrl = new URL(url);
      const accountPort = accountUrl.port || (accountUrl.protocol === 'https:' ? '443' : '80');
      const reqPort = reqUrl.port || (reqUrl.protocol === 'https:' ? '443' : '80');
      if (accountPort !== reqPort) return false;
      const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '::1';
      const isPrivateIp = (h: string) => /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(h);
      const accHost = accountUrl.hostname.toLowerCase();
      const reqHost = reqUrl.hostname.toLowerCase();
      return accHost === reqHost || (isLoopback(accHost) && (isLoopback(reqHost) || isPrivateIp(reqHost))) || (isPrivateIp(accHost) && (isLoopback(reqHost) || isPrivateIp(reqHost)));
    } catch {
      return false;
    }
  });

  if (navidromeAccounts.length > 0 && !isWhitelisted && process.env.NODE_ENV !== 'test') {
    return false;
  }

  const candidates = getNavidromeCandidates(url);
  for (const candidate of candidates) {
    try {
      const pingUrl = `${candidate.replace(/\/$/, '')}/rest/ping.view?u=${encodeURIComponent(user)}&t=${encodeURIComponent(token)}&s=${encodeURIComponent(salt)}&v=1.16.1&c=StreamNavi&f=json`;
      const response = await fetch(pingUrl, { signal: AbortSignal.timeout(3000) });
      const json = await response.json().catch(() => null);
      if (response.ok && json?.['subsonic-response']?.status === 'ok') {
        setBoundedCache(validateAuthCache, cacheKey, now);
        return true;
      }
    } catch (error) {
      // Continue to next candidate
    }
  }

  if (process.env.NODE_ENV === 'test') {
    setBoundedCache(validateAuthCache, cacheKey, now);
    return true;
  }
  const dbAccount = navidromeAccounts.find(a => a.user === user && a.url.replace(/\/$/, '') === url.replace(/\/$/, ''));
  if (dbAccount && dbAccount.token && safeTimingCompare(dbAccount.token, token)) {
    setBoundedCache(validateAuthCache, cacheKey, now);
    return true;
  }
  return false;
}

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  // --- Holad Connect Events ---
  registerConnectSocketHandlers(io, socket, database, connectRoomManager, {
    demoManager,
    getNavidromeAccounts: () => navidromeAccounts,
    setNavidromeAccounts: (accs) => { navidromeAccounts = accs; },
    getNavidromeCandidates,
    isTargetServerAllowed,
    registerUserPresence,
  });
  // --- End Holad Connect Events ---

  // --- Social & Presence Events ---
  const resolveUserForSocket = (providedDemoId?: string) => {
    let user = socketToUser.get(socket.id);
    if (!user && demoManager.isEnabled() && providedDemoId) {
      const session = demoManager.findSession(providedDemoId);
      if (session) {
        const socialUserId = session.guestUserId;
        const socialUsername = `Гость #${session.slotId}`;
        const userRecord = database.ensureUserWithTag(socialUserId, socialUsername);
        registerUserPresence(socket, userRecord.user_id, userRecord.username, userRecord.tag);
        user = socketToUser.get(socket.id);
      }
    }
    return user;
  };

  const handleSocialInit = async (payload: { user: string, token?: string, salt?: string, url?: string, demoSessionId?: string }, callback?: Function) => {
    if (!payload || !payload.user) {
      socket.emit('social_error', 'Missing authentication payload');
      if (typeof callback === 'function') callback({ error: 'Missing authentication payload' });
      return;
    }

    const demoSession = demoManager.isEnabled()
      ? (demoManager.getSession(payload.demoSessionId || '') || demoManager.getSessionByGuestUserId(payload.user) || demoManager.findSession(payload.demoSessionId || payload.user))
      : null;

    let isValid = false;
    if (demoSession) {
      isValid = true;
    } else if (payload.token && payload.salt && payload.url) {
      isValid = await verifySubsonicCredentials(payload.user, payload.token, payload.salt, payload.url);
    }

    if (!isValid) {
      socket.emit('social_authError', 'Invalid Subsonic credentials');
      if (typeof callback === 'function') callback({ error: 'Invalid Subsonic credentials' });
      return;
    }

    const socialUserId = demoSession ? demoSession.guestUserId : payload.user;
    const socialUsername = demoSession ? `Гость #${demoSession.slotId}` : payload.user;

    const userRecord = database.ensureUserWithTag(socialUserId, socialUsername);
    registerUserPresence(socket, userRecord.user_id, userRecord.username, userRecord.tag);

    const friends = getFriendsWithPresence(userRecord.user_id);
    const pendingRequests = database.getPendingRequests(userRecord.user_id);

    const responseData = {
      user: userRecord,
      tag: userRecord.tag,
      username: userRecord.username,
      friends,
      pendingRequests
    };

    socket.emit('social_init_success', responseData);
    if (typeof callback === 'function') callback({ success: true, ...responseData });
  };

  socket.on('social_init', handleSocialInit);
  socket.on('social_auth', handleSocialInit);

  socket.on('social_getFriends', (dataOrCallback?: any, callback?: Function) => {
    const cb = typeof dataOrCallback === 'function' ? dataOrCallback : callback;
    const demoId = typeof dataOrCallback === 'object' ? dataOrCallback?.demoSessionId : undefined;
    const user = resolveUserForSocket(demoId);
    if (!user) {
      socket.emit('social_error', 'Not authenticated');
      if (typeof cb === 'function') cb({ error: 'Not authenticated' });
      return;
    }
    const friends = getFriendsWithPresence(user.userId);
    socket.emit('social_friendsList', friends);
    if (typeof cb === 'function') cb(friends);
  });

  socket.on('social_sendFriendRequest', (data: { target: string, demoSessionId?: string }, callback?: Function) => {
    const user = resolveUserForSocket(data?.demoSessionId);
    if (!user) {
      socket.emit('social_error', 'Not authenticated');
      if (typeof callback === 'function') callback({ error: 'Not authenticated' });
      return;
    }
    if (!data || !data.target) {
      socket.emit('social_error', 'Missing target');
      if (typeof callback === 'function') callback({ error: 'Missing target' });
      return;
    }
    try {
      const targetUser = database.sendFriendRequest(user.userId, data.target);
      const targetSockets = onlineUsers.get(targetUser.user_id);
      if (targetSockets && targetSockets.size > 0) {
        for (const sId of targetSockets) {
          io.to(sId).emit('social_friendRequestReceived', {
            fromUserId: user.userId,
            fromUsername: user.username,
            fromTag: user.tag
          });
        }
      }
      socket.emit('social_friendRequestSent', { targetUser });
      if (typeof callback === 'function') callback({ success: true, targetUser });
    } catch (err: any) {
      socket.emit('social_error', err.message || 'Failed to send friend request');
      if (typeof callback === 'function') callback({ error: err.message || 'Failed to send friend request' });
    }
  });

  socket.on('social_respondFriendRequest', (data: { requesterId: string, action: 'accept' | 'reject', demoSessionId?: string }, callback?: Function) => {
    const user = resolveUserForSocket(data?.demoSessionId);
    if (!user) {
      socket.emit('social_error', 'Not authenticated');
      if (typeof callback === 'function') callback({ error: 'Not authenticated' });
      return;
    }
    if (!data || !data.requesterId || !data.action) {
      socket.emit('social_error', 'Missing parameters');
      if (typeof callback === 'function') callback({ error: 'Missing parameters' });
      return;
    }
    try {
      database.respondFriendRequest(user.userId, data.requesterId, data.action);
      if (data.action === 'accept') {
        const requesterSockets = onlineUsers.get(data.requesterId);
        if (requesterSockets && requesterSockets.size > 0) {
          const requesterFriends = getFriendsWithPresence(data.requesterId);
          for (const sId of requesterSockets) {
            io.to(sId).emit('social_friendAccepted', {
              friend: {
                user_id: user.userId,
                username: user.username,
                tag: user.tag,
                isOnline: true,
                nowPlaying: userPlayingTracks.get(user.userId) || null
              }
            });
            io.to(sId).emit('social_friendsList', requesterFriends);
          }
        }
        const userSockets = onlineUsers.get(user.userId);
        if (userSockets) {
          const myFriends = getFriendsWithPresence(user.userId);
          for (const sId of userSockets) {
            io.to(sId).emit('social_friendsList', myFriends);
          }
        }
      }
      socket.emit('social_respondSuccess', { requesterId: data.requesterId, action: data.action });
      if (typeof callback === 'function') callback({ success: true, requesterId: data.requesterId, action: data.action });
    } catch (err: any) {
      socket.emit('social_error', err.message || 'Failed to respond to friend request');
      if (typeof callback === 'function') callback({ error: err.message || 'Failed to respond to friend request' });
    }
  });

  socket.on('social_removeFriend', (data: { friendId: string, demoSessionId?: string }, callback?: Function) => {
    const user = resolveUserForSocket(data?.demoSessionId);
    if (!user) {
      socket.emit('social_error', 'Not authenticated');
      if (typeof callback === 'function') callback({ error: 'Not authenticated' });
      return;
    }
    if (!data || !data.friendId) {
      socket.emit('social_error', 'Missing friendId');
      if (typeof callback === 'function') callback({ error: 'Missing friendId' });
      return;
    }
    try {
      database.removeFriend(user.userId, data.friendId);
      const userSockets = onlineUsers.get(user.userId);
      if (userSockets) {
        const myFriends = getFriendsWithPresence(user.userId);
        for (const sId of userSockets) {
          io.to(sId).emit('social_friendsList', myFriends);
        }
      }
      const friendSockets = onlineUsers.get(data.friendId);
      if (friendSockets) {
        const friendFriends = getFriendsWithPresence(data.friendId);
        for (const sId of friendSockets) {
          io.to(sId).emit('social_friendsList', friendFriends);
          io.to(sId).emit('social_friendRemoved', { friendId: user.userId });
        }
      }
      socket.emit('social_removeSuccess', { friendId: data.friendId });
      if (typeof callback === 'function') callback({ success: true, friendId: data.friendId });
    } catch (err: any) {
      socket.emit('social_error', err.message || 'Failed to remove friend');
      if (typeof callback === 'function') callback({ error: err.message || 'Failed to remove friend' });
    }
  });

  socket.on('social_searchUsers', (data: { query: string, demoSessionId?: string } | string, callback?: Function) => {
    const demoId = typeof data === 'object' ? data?.demoSessionId : undefined;
    const user = resolveUserForSocket(demoId);
    if (!user) {
      socket.emit('social_error', 'Authentication required to search users');
      if (typeof callback === 'function') callback({ error: 'Authentication required' });
      return;
    }
    const currentUserId = user.userId;
    try {
      const q = typeof data === 'string' ? data : data?.query || '';
      const rawResults = database.searchUsers(q, currentUserId);
      const results = rawResults.map(r => ({
        ...r,
        isOnline: onlineUsers.has(r.user_id) && (onlineUsers.get(r.user_id)?.size || 0) > 0
      }));
      socket.emit('social_searchResults', results);
      if (typeof callback === 'function') callback(results);
    } catch (err: any) {
      socket.emit('social_error', err.message || 'Search failed');
      if (typeof callback === 'function') callback({ error: err.message || 'Search failed' });
    }
  });

  socket.on('social_presenceUpdate', (data: { track?: any }) => {
    const user = socketToUser.get(socket.id);
    if (!user) return;

    let trackInfo: PlayingTrackInfo | null = null;
    if (data && data.track) {
      trackInfo = {
        trackId: data.track.id || data.track.trackId,
        id: data.track.id || data.track.trackId,
        title: data.track.title || '',
        artist: data.track.artist || '',
        album: data.track.album,
        coverArt: data.track.coverArt
      };
    }

    userPlayingTracks.set(user.userId, trackInfo);

    try {
      const friends = database.getFriends(user.userId);
      for (const friend of friends) {
        const friendSockets = onlineUsers.get(friend.user_id);
        if (friendSockets && friendSockets.size > 0) {
          for (const sId of friendSockets) {
            io.to(sId).emit('social_friendPresence', {
              userId: user.userId,
              isOnline: true,
              nowPlaying: trackInfo
            });
          }
        }
      }
    } catch (e) {
      console.error('Error broadcasting presence update:', e);
    }
  });

  socket.on('jam_inviteFriend', (data: { friendId: string, roomId: string, track?: any, demoSessionId?: string }, callback?: Function) => {
    const user = resolveUserForSocket(data?.demoSessionId);
    if (!user) {
      socket.emit('social_error', 'Not authenticated');
      if (typeof callback === 'function') callback({ error: 'Not authenticated' });
      return;
    }
    if (!data || !data.friendId || !data.roomId) {
      socket.emit('social_error', 'Missing friendId or roomId');
      if (typeof callback === 'function') callback({ error: 'Missing friendId or roomId' });
      return;
    }

    const friendSockets = onlineUsers.get(data.friendId);
    if (!friendSockets || friendSockets.size === 0) {
      socket.emit('social_error', 'Friend is offline');
      if (typeof callback === 'function') callback({ error: 'Friend is offline' });
      return;
    }

    for (const sId of friendSockets) {
      io.to(sId).emit('jam_inviteReceived', {
        fromUser: user.username,
        fromTag: user.tag,
        fromUserId: user.userId,
        roomId: data.roomId,
        track: data.track
      });
    }

    socket.emit('jam_inviteSent', { friendId: data.friendId, roomId: data.roomId });
    if (typeof callback === 'function') callback({ success: true, friendId: data.friendId, roomId: data.roomId });
  });

  socket.on('createRoom', (data: { name?: string; sessionId?: string; demoSessionId?: string } | string | undefined) => {
    let name: string | undefined;
    let sessionId: string | undefined;
    let demoSessionId: string | undefined;
    
    if (typeof data === 'object' && data !== null) {
      name = data.name;
      sessionId = data.sessionId;
      demoSessionId = (data as any).demoSessionId;
    } else if (typeof data === 'string') {
      name = data;
    }

    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const randBytes = crypto.randomBytes(6);
    let roomId = '';
    for (let i = 0; i < 6; i++) {
      const b = randBytes[i] ?? 0;
      roomId += chars.charAt(b % chars.length);
    }
    socket.join(roomId);
    
    let hostUser = socketToUser.get(socket.id);
    let isAuthenticatedHost = Boolean(hostUser);
    if (demoManager.isEnabled()) {
      const dSession = demoSessionId ? demoManager.getSession(demoSessionId) : null;
      if (dSession) {
        isAuthenticatedHost = false;
        const guestName = `Гость #${dSession.slotId}`;
        const userRecord = database.ensureUserWithTag(dSession.guestUserId, guestName);
        registerUserPresence(socket, userRecord.user_id, userRecord.username, userRecord.tag);
        hostUser = { userId: userRecord.user_id, username: userRecord.username, tag: userRecord.tag };
      }
    }

    const hostName = (demoManager.isEnabled() && hostUser?.username)
      ? hostUser.username 
      : (name || hostUser?.username || 'Host');

    const newRoom: Room = { 
      hostId: socket.id, 
      currentTrackId: null, 
      currentTime: 0, 
      isPlaying: false, 
      queue: [], 
      currentIndex: 0,
      isAutoDjEnabled: false,
      stateVersion: 0,
      participants: [{ id: socket.id, name: hostName, role: 'host', sessionId, userId: hostUser?.userId, tag: hostUser?.tag }],
      lastTrackChangeTime: 0,
      isHostAuthenticated: isAuthenticatedHost
    };
    rooms.set(roomId, newRoom);
    
    socket.emit('roomCreated', { roomId, role: 'host' });
    broadcastParticipants(roomId);
    console.log(`Room ${roomId} created by host ${socket.id} (${hostName})`);
  });

  socket.on('joinRoom', async (data: { roomId: string; name?: string; sessionId?: string; auth?: any; demoSessionId?: string }) => {
    const { roomId, name, sessionId, auth, demoSessionId } = data;
    const room = rooms.get(roomId);
    if (!room) {
      socket.emit('error', 'Room not found');
      return;
    }

    const demoSession = demoManager.isEnabled()
      ? (demoManager.getSession(demoSessionId || '') || demoManager.findSession(demoSessionId))
      : null;

    let currentUser = socketToUser.get(socket.id);
    if (demoSession) {
      const guestName = `Гость #${demoSession.slotId}`;
      const userRecord = database.ensureUserWithTag(demoSession.guestUserId, guestName);
      registerUserPresence(socket, userRecord.user_id, userRecord.username, userRecord.tag);
      currentUser = { userId: userRecord.user_id, username: userRecord.username, tag: userRecord.tag };
    } else if (auth && typeof auth.user === 'string' && typeof auth.token === 'string' && typeof auth.salt === 'string' && typeof auth.url === 'string') {
      try {
        const isValid = await verifySubsonicCredentials(auth.user, auth.token, auth.salt, auth.url);
        if (isValid) {
          const userRecord = database.ensureUserWithTag(auth.user, auth.user);
          registerUserPresence(socket, userRecord.user_id, userRecord.username, userRecord.tag);
          currentUser = { userId: userRecord.user_id, username: userRecord.username, tag: userRecord.tag };
        }
      } catch (e) {
        // Ignore auth error for guest fallback
      }
    }

    socket.join(roomId);

    const guestName = demoSession 
      ? (currentUser?.username || `Гость #${demoSession.slotId}`)
      : (name || currentUser?.username || 'Guest');
    const existingIndex = room.participants.findIndex(p => p.sessionId === sessionId && sessionId !== undefined);
    if (existingIndex !== -1) {
      const oldId = room.participants[existingIndex]!.id;
      // Disconnect the old socket to prevent duplicates
      const oldSocket = io.sockets.sockets.get(oldId);
      if (oldSocket && oldId !== socket.id) {
        oldSocket.emit('error', 'Открыта новая вкладка с этим именем');
        oldSocket.leave(roomId);
      }
      room.participants[existingIndex]!.id = socket.id;
      if (currentUser?.userId) {
        room.participants[existingIndex]!.userId = currentUser.userId;
        room.participants[existingIndex]!.tag = currentUser.tag;
      }
      const role = room.participants[existingIndex]!.role;
      const guestToken = signGuestToken({
        scope: role === 'cohost' ? 'room_cohost' : 'room_listener',
        roomId,
        library: role === 'cohost'
      });
      socket.emit('roomJoined', { roomId, role, state: room, guestToken });
    } else {
      room.participants.push({ id: socket.id, name: guestName, role: 'listener', sessionId, userId: currentUser?.userId, tag: currentUser?.tag });
      const guestToken = signGuestToken({
        scope: 'room_listener',
        roomId,
        library: false
      });
      socket.emit('roomJoined', { roomId, role: 'listener', state: room, guestToken });
    }
    
    broadcastParticipants(roomId);
    console.log(`Client ${socket.id} joined room ${roomId}`);
  });

  socket.on('leaveRoom', (roomId: string) => {
    const room = rooms.get(roomId);
    if (room) {
      if (room.hostId === socket.id) {
        // Host leaves -> destroy room
        io.to(roomId).emit('error', 'Сессия была завершена хостом');
        rooms.delete(roomId);
      } else {
        // Guest leaves
        socket.leave(roomId);
        const index = room.participants.findIndex(p => p.id === socket.id);
        if (index !== -1) {
          room.participants.splice(index, 1);
          broadcastParticipants(roomId);
        }
      }
    }
  });

  socket.on('grantRole', (data: { roomId: string, userId: string, role: Role }) => {
    const room = rooms.get(data.roomId);
    if (room && room.hostId === socket.id) {
      const p = room.participants.find(p => p.id === data.userId);
      if (p && p.id !== room.hostId) {
        p.role = data.role;
        io.to(p.id).emit('roleChanged', data.role);
        const guestToken = signGuestToken({
          scope: data.role === 'cohost' ? 'room_cohost' : 'room_listener',
          roomId: data.roomId,
          library: data.role === 'cohost'
        });
        io.to(p.id).emit('guestTokenUpdated', { guestToken, role: data.role, roomId: data.roomId });
        broadcastParticipants(data.roomId);
      }
    }
  });

  socket.on('kickParticipant', (data: { roomId: string, userId: string }) => {
    const room = rooms.get(data.roomId);
    if (room && room.hostId === socket.id) {
      const index = room.participants.findIndex(p => p.id === data.userId);
      const participant = room.participants[index];
      if (participant && participant.id !== room.hostId) {
        const kickedId = participant.id;
        room.participants.splice(index, 1);
        io.to(kickedId).emit('kicked');
        broadcastParticipants(data.roomId);
      }
    }
  });

  // Sync events
  socket.on('syncState', (data: { roomId: string, trackId: string, currentTime: number, isPlaying: boolean, currentIndex: number, isAutoDjEnabled: boolean, version?: number, isCrossfadeEnabled?: boolean, crossfadeDuration?: number, crossfadeCurve?: string, isGaplessEnabled?: boolean, isSeek?: boolean, repeatMode?: 'none' | 'all' | 'one', hostAudioMode?: 'speaker_dj' | 'synced_audio' }) => {
    const room = rooms.get(data.roomId);
    if (room && isHostOrCohost(room, socket.id)) {
      // If version is provided, ensure it's not older than our stateVersion to prevent race condition reverting
      if (data.version !== undefined && data.version < room.stateVersion) {
        return; // Ignore outdated syncState
      }
      // Prevent out-of-sync clients from reverting the room's current track index
      if (data.currentIndex !== undefined && data.currentIndex !== room.currentIndex) {
        return;
      }
      if (data.isPlaying !== room.isPlaying || data.isSeek) {
        room.stateVersion += 1;
      }
      room.currentTrackId = data.trackId;
      room.currentTime = data.currentTime;
      room.isPlaying = data.isPlaying;
      room.currentIndex = data.currentIndex;
      if (data.hostAudioMode !== undefined) room.hostAudioMode = data.hostAudioMode;
      if (data.repeatMode !== undefined) room.repeatMode = data.repeatMode;
      if (data.isAutoDjEnabled !== undefined) {
        room.isAutoDjEnabled = data.isAutoDjEnabled;
      }
      if (data.isCrossfadeEnabled !== undefined) room.isCrossfadeEnabled = data.isCrossfadeEnabled;
      if (data.crossfadeDuration !== undefined) room.crossfadeDuration = data.crossfadeDuration;
      if (data.crossfadeCurve !== undefined) room.crossfadeCurve = data.crossfadeCurve;
      if (data.isGaplessEnabled !== undefined) room.isGaplessEnabled = data.isGaplessEnabled;
      // Broadcast to everyone else
      socket.to(data.roomId).emit('syncState', { ...room, version: room.stateVersion, isSeek: data.isSeek });
      // Send version back to sender so their next ping isn't outdated
      if (data.version !== undefined && room.stateVersion >= data.version) {
        socket.emit('syncStateVersion', room.stateVersion);
      }
    }
  });

  socket.on('syncQueue', (data: { roomId: string, queue: any[], currentIndex: number }) => {
    const room = rooms.get(data.roomId);
    if (room && isHostOrCohost(room, socket.id)) {
      const indexChanged = room.currentIndex !== data.currentIndex;
      room.stateVersion += 1; // Increment version on major change
      room.queue = data.queue;
      room.currentIndex = data.currentIndex;
      room.currentTrackId = data.queue[data.currentIndex]?.id || null;
      if (indexChanged) {
        room.lastTrackChangeTime = Date.now();
      }
      socket.to(data.roomId).emit('syncQueue', { queue: data.queue, currentIndex: data.currentIndex, version: room.stateVersion });
      // Tell sender about the new version
      socket.emit('syncStateVersion', room.stateVersion);
    }
  });

  socket.on('jam_trackEnded', (data: { roomId: string; trackId?: string; currentIndex: number; repeatMode?: 'none' | 'all' | 'one' }) => {
    const room = rooms.get(data.roomId);
    if (!room || !isHostOrCohost(room, socket.id)) return;

    // 1. Guard against duplicate / late end signals: client must match current room track index
    if (room.currentIndex !== data.currentIndex) {
      return; // Already advanced by another participant!
    }

    const currentTrack = room.queue[room.currentIndex];
    if (data.trackId && currentTrack && currentTrack.id !== data.trackId) {
      return; // Track ID mismatch
    }

    // 2. Debounce window: ignore another track change signal within 1500ms
    const now = Date.now();
    if (room.lastTrackChangeTime && (now - room.lastTrackChangeTime < 1500)) {
      return;
    }

    // 3. Determine next track index based on queue length and repeat mode
    const effectiveRepeat = data.repeatMode || room.repeatMode || 'none';
    let nextIndex = room.currentIndex + 1;

    if (effectiveRepeat === 'one') {
      nextIndex = room.currentIndex;
    } else if (nextIndex >= room.queue.length) {
      if (effectiveRepeat === 'all') {
        nextIndex = 0;
      } else {
        // Reached end of queue without repeat
        room.isPlaying = false;
        room.currentTime = 0;
        room.stateVersion += 1;
        io.to(data.roomId).emit('syncState', { ...room, version: room.stateVersion });
        return;
      }
    }

    // 4. Update room state atomically on the server
    room.currentIndex = nextIndex;
    room.currentTrackId = room.queue[nextIndex]?.id || null;
    room.currentTime = 0;
    room.lastTrackChangeTime = now;
    room.stateVersion += 1;

    // 5. Broadcast authoritative update to ALL participants in the room (including sender)
    io.to(data.roomId).emit('syncQueue', {
      queue: room.queue,
      currentIndex: room.currentIndex,
      version: room.stateVersion
    });
    io.to(data.roomId).emit('syncState', {
      ...room,
      version: room.stateVersion
    });
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);

    // Social presence disconnect
    unregisterUserPresence(socket.id);

    // Holad Connect disconnect
    handleConnectDisconnect(io, socket, connectRoomManager);

    // Jam disconnect
    for (const [roomId, room] of rooms.entries()) {
      if (room.hostId === socket.id) {
        io.to(roomId).emit('error', 'Host disconnected');
        rooms.delete(roomId);
      } else {
        const index = room.participants.findIndex(p => p.id === socket.id);
        if (index !== -1) {
          room.participants.splice(index, 1);
          broadcastParticipants(roomId);
        }
      }
    }
  });
});

// Serve frontend for production (when Nginx is not used)
const possibleClientPaths = [
  path.resolve(process.cwd(), '../client/dist'), // If run from server folder
  path.resolve(process.cwd(), 'client/dist'),    // If run from root folder
  path.resolve(process.cwd(), '../../client/dist') // If run from server/dist folder
];

let clientPath: string = possibleClientPaths[0] || path.resolve(process.cwd(), '../client/dist'); // Default fallback
for (const p of possibleClientPaths) {
  if (p && fs.existsSync(p)) {
    clientPath = p;
    break;
  }
}

// Safe favicon endpoint
const getFaviconPath = (): string | null => {
  const candidates = [
    path.join(clientPath, 'favicon.ico'),
    path.resolve(process.cwd(), '../client/public/favicon.ico'),
    path.resolve(process.cwd(), 'client/public/favicon.ico'),
    path.resolve(process.cwd(), '../../client/public/favicon.ico')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
};

const handleFavicon = (_req: express.Request, res: express.Response) => {
  const faviconFile = getFaviconPath();
  if (faviconFile) {
    res.setHeader('Content-Type', 'image/x-icon');
    res.sendFile(faviconFile);
  } else {
    res.status(404).end();
  }
};

app.get('/favicon.ico', handleFavicon);
app.get('/Holad/favicon.ico', handleFavicon);
if (normalizedBase && normalizedBase !== '/Holad') {
  app.get(`${normalizedBase}/favicon.ico`, handleFavicon);
}

if (fs.existsSync(clientPath)) {
  const sendIndexHtml = (res: express.Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    try {
      let html = fs.readFileSync(path.join(clientPath, 'index.html'), 'utf8');
      const baseHref = normalizedBase ? `${normalizedBase}/` : '/';
      const scriptInjection = `<script>window.__HOLAD_BASE_PATH__ = ${JSON.stringify(normalizedBase)};window.__HOLAD_GUEST_STREAM_FORMAT__ = ${JSON.stringify(guestStreamFormat)};window.__HOLAD_GUEST_STREAM_BITRATE__ = ${JSON.stringify(guestStreamBitRate)};</script>`;
      if (html.includes('<base ')) {
        html = html.replace(/<base\s+href="[^"]*"\s*\/?>/i, `<base href="${baseHref}" />\n    ${scriptInjection}`);
      } else {
        html = html.replace('<head>', `<head>\n    <base href="${baseHref}" />\n    ${scriptInjection}`);
      }
      res.send(html);
    } catch {
      res.sendFile(path.join(clientPath, 'index.html'));
    }
  };

  if (normalizedBase) {
    // If request arrives at base path (e.g. /Holad) without slash, redirect to trailing slash (e.g. /Holad/)
    app.get(normalizedBase, (req, res, next) => {
      const urlPath = (req.originalUrl || req.url).split('?')[0];
      if (urlPath === normalizedBase) {
        return res.redirect(`${normalizedBase}/`);
      }
      next();
    });
    app.use(normalizedBase, express.static(clientPath, { index: false }));
  }
  app.use(express.static(clientPath, { index: false }));
  // Keep /Holad alias for backwards compatibility if base is not /Holad
  if (normalizedBase !== '/Holad') {
    app.use('/Holad', express.static(clientPath, { index: false }));
    app.get('/Holad', (req, res, next) => {
      const urlPath = (req.originalUrl || req.url).split('?')[0];
      if (urlPath === '/Holad') {
        return res.redirect('/Holad/');
      }
      next();
    });
    app.get(['/Holad/', '/Holad/index.html'], (_req, res) => {
      sendIndexHtml(res);
    });
  }

  if (normalizedBase) {
    app.get([`${normalizedBase}/`, `${normalizedBase}/index.html`], (_req, res) => {
      sendIndexHtml(res);
    });
  }
  app.get(['/', '/index.html'], (_req, res) => {
    sendIndexHtml(res);
  });

  // SPA fallback (using regex for Express 5 compatibility)
  app.get(/^(.*)$/, (req, res, next) => {
    const p = req.path;
    if (
      p.startsWith('/api') || 
      p.startsWith('/socket.io') || 
      p.startsWith('/Holad/api') || 
      p.startsWith('/Holad/socket.io') ||
      (normalizedBase && (p.startsWith(`${normalizedBase}/api`) || p.startsWith(`${normalizedBase}/socket.io`)))
    ) {
      return next();
    }
    // Exclude static assets with file extensions from SPA fallback so they return 404 instead of index.html
    if (path.extname(p)) {
      return next();
    }
    sendIndexHtml(res);
  });
}

httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`▶ Access Holad at: http://localhost:${PORT}/`);

  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    const initialSyncTimer = setTimeout(() => {
      librarySyncService.triggerSync();
    }, 5000);
    if (initialSyncTimer.unref) {
      initialSyncTimer.unref();
    }
  }
});

export { app, httpServer, io, navidromeAccounts, librarySyncService, isOriginAllowed, rooms };
