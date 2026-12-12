import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { UpdateService, compareVersions, parseSha256Sums } from '../services/UpdateService';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(null),
  convertFileSrc: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  emit: vi.fn(),
}));

describe('compareVersions SemVer', () => {
  it('should compare standard versions correctly', () => {
    expect(compareVersions('2.0.7', '2.0.6')).toBe(1);
    expect(compareVersions('2.0.6', '2.0.7')).toBe(-1);
    expect(compareVersions('v2.0.7', '2.0.7')).toBe(0);
    expect(compareVersions('2.1.0', '2.0.9')).toBe(1);
  });

  it('should prioritize stable releases over pre-releases of same core version', () => {
    expect(compareVersions('2.0.7', '2.0.7-test.1')).toBe(1);
    expect(compareVersions('2.0.7-test.1', '2.0.7')).toBe(-1);
    expect(compareVersions('2.0.7', '2.0.7-beta.1')).toBe(1);
  });

  it('should compare pre-release numbers correctly', () => {
    expect(compareVersions('2.0.7-test.2', '2.0.7-test.1')).toBe(1);
    expect(compareVersions('2.0.7-test.1', '2.0.7-test.2')).toBe(-1);
    expect(compareVersions('2.0.7-beta.1', '2.0.7-alpha.1')).toBe(1);
  });

  it('should correctly prioritize higher core version even if it is a pre-release', () => {
    expect(compareVersions('2.0.8-test.1', '2.0.7')).toBe(1);
    expect(compareVersions('2.0.7', '2.0.8-test.1')).toBe(-1);
  });

  it('should handle multi-digit (>= 10) and up to 3 digits (XXX.YYY.ZZZ) in core versions', () => {
    expect(compareVersions('2.1.10', '2.1.9')).toBe(1);
    expect(compareVersions('2.1.9', '2.1.10')).toBe(-1);
    expect(compareVersions('2.10.0', '2.9.9')).toBe(1);
    expect(compareVersions('10.0.0', '9.9.9')).toBe(1);
    expect(compareVersions('100.200.300', '100.200.299')).toBe(1);
    expect(compareVersions('999.999.999', '999.999.998')).toBe(1);
    expect(compareVersions('999.999.999', '999.999.999')).toBe(0);
  });

  it('should handle multi-digit (>= 10 and 3 digits) in pre-release versions without lexicographical bugs', () => {
    expect(compareVersions('2.1.5-test.10', '2.1.5-test.9')).toBe(1);
    expect(compareVersions('2.1.5-test.10', '2.1.5-test.2')).toBe(1);
    expect(compareVersions('2.1.5-test.10', '2.1.5-test.1')).toBe(1);
    expect(compareVersions('2.1.5-test.11', '2.1.5-test.10')).toBe(1);
    expect(compareVersions('2.1.5-test.100', '2.1.5-test.99')).toBe(1);
    expect(compareVersions('2.1.5-test.999', '2.1.5-test.998')).toBe(1);
  });

  it('should handle zero-padded pre-release numbers and natural token formats', () => {
    expect(compareVersions('2.1.5-test.010', '2.1.5-test.009')).toBe(1);
    expect(compareVersions('2.1.5-test.010', '2.1.5-test.9')).toBe(1);
    expect(compareVersions('2.1.5-test.001', '2.1.5-test.2')).toBe(-1);
    expect(compareVersions('2.1.5-test10', '2.1.5-test9')).toBe(1);
    expect(compareVersions('2.1.5-test10', '2.1.5-test2')).toBe(1);
    expect(compareVersions('2.1.5-test-10', '2.1.5-test-9')).toBe(1);
    expect(compareVersions('2.1.5-beta.10', '2.1.5-beta.2')).toBe(1);
  });

  it('should correctly sort GitHub releases list even when GitHub returns test.10 below test.2', () => {
    const rawGithubTags = [
      'v2.1.5-test.9',
      'v2.1.5-test.8',
      'v2.1.5-test.7',
      'v2.1.5-test.6',
      'v2.1.5-test.5',
      'v2.1.5-test.4',
      'v2.1.5-test.3',
      'v2.1.5-test.2',
      'v2.1.5-test.10',
      'v2.1.5-test.1',
      'v2.1.4'
    ];

    const sorted = [...rawGithubTags].sort((a, b) => compareVersions(b, a));
    expect(sorted[0]).toBe('v2.1.5-test.10');
    expect(sorted[1]).toBe('v2.1.5-test.9');
    expect(sorted[sorted.length - 1]).toBe('v2.1.4');
  });
});

describe('UpdateService Version Resolution', () => {
  const originalGlobalFetch = global.fetch;
  const originalWindowFetch = typeof window !== 'undefined' ? window.fetch : undefined;

  beforeEach(() => {
    UpdateService.clearCachedVersion();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalGlobalFetch;
    if (typeof window !== 'undefined' && originalWindowFetch) {
      window.fetch = originalWindowFetch;
    }
    UpdateService.clearCachedVersion();
  });

  it('should fetch version from server /api/version when in web mode', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/version')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ version: '2.0.6' })
        });
      }
      return Promise.reject(new Error('Unknown url'));
    });
    global.fetch = fetchMock;
    if (typeof window !== 'undefined') window.fetch = fetchMock;

    const version = await UpdateService.getCurrentVersion();
    expect(version).toBe('2.0.6');
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/version'),
      expect.any(Object)
    );
  });

  it('should cache version after first successful fetch', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/version')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ version: '2.0.6' })
        });
      }
      return Promise.reject(new Error('Unknown url'));
    });
    global.fetch = fetchMock;
    if (typeof window !== 'undefined') window.fetch = fetchMock;

    const v1 = await UpdateService.getCurrentVersion();
    const v2 = await UpdateService.getCurrentVersion();

    expect(v1).toBe('2.0.6');
    expect(v2).toBe('2.0.6');
    // Fetch should only have been called once due to caching
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('should fallback to compile-time version if server /api/version fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('Network error'));
    global.fetch = fetchMock;
    if (typeof window !== 'undefined') window.fetch = fetchMock;

    const version = await UpdateService.getCurrentVersion();
    // In test environment, __APP_VERSION__ is defined by Vite or falls back to '2.0.5'
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('UpdateService performUpdate and silent flag', () => {
  beforeEach(() => {
    (window as any).__TAURI_INTERNALS__ = {};
    (invoke as any).mockClear();
  });

  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('should pass silent: true when mode is silent or default', async () => {
    const { useUIStore } = await import('../store/uiStore');
    useUIStore.getState().setUpdateInfo({
      version: '2.1.0',
      notes: 'New release',
      downloadUrl: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      size: 50000000,
      progress: null,
      isPrerelease: false
    });

    await UpdateService.performUpdate('silent');

    expect(invoke).toHaveBeenCalledWith('download_and_install_update', {
      url: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      expectedSha256: null,
      silent: true
    });
  });

  it('should pass silent: false when mode is manual', async () => {
    const { useUIStore } = await import('../store/uiStore');
    useUIStore.getState().setUpdateInfo({
      version: '2.1.0',
      notes: 'New release',
      downloadUrl: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      size: 50000000,
      progress: null,
      isPrerelease: false
    });

    await UpdateService.performUpdate('manual');

    expect(invoke).toHaveBeenCalledWith('download_and_install_update', {
      url: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      expectedSha256: null,
      silent: false
    });
  });

  it('should pass expectedSha256 to download_and_install_update when present', async () => {
    const { useUIStore } = await import('../store/uiStore');
    useUIStore.getState().setUpdateInfo({
      version: '2.1.0',
      notes: 'New release',
      downloadUrl: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      size: 50000000,
      expectedSha256: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      progress: null,
      isPrerelease: false
    });

    await UpdateService.performUpdate('silent');

    expect(invoke).toHaveBeenCalledWith('download_and_install_update', {
      url: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      expectedSha256: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      silent: true
    });
  });

  it('should call unlisten in finally even if invoke rejects and handle listen failure safely on desktop', async () => {
    const { listen } = await import('@tauri-apps/api/event');
    const { useUIStore } = await import('../store/uiStore');
    const unlistenMock = vi.fn();

    useUIStore.getState().setUpdateInfo({
      version: '2.1.0',
      notes: 'New release',
      downloadUrl: 'https://example.com/Holad_2.1.0_x64-setup.exe',
      fileName: 'Holad_2.1.0_x64-setup.exe',
      size: 50000000,
      progress: null,
      isPrerelease: false
    });

    // Case 1: listen succeeds, invoke rejects -> unlisten still called
    (listen as any).mockResolvedValueOnce(unlistenMock);
    (invoke as any).mockRejectedValueOnce(new Error('Install failed'));
    await UpdateService.performUpdate('silent');
    expect(unlistenMock).toHaveBeenCalledTimes(1);
    expect(useUIStore.getState().updateInfo?.progress?.stage).toBe('error');

    // Case 2: listen rejects -> invoke still runs and no unhandled error from unlisten
    (listen as any).mockRejectedValueOnce(new Error('Listen failed'));
    (invoke as any).mockResolvedValueOnce(undefined);
    await UpdateService.performUpdate('silent');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('parseSha256Sums correctly parses sha256 checksums file formats', () => {
    const sums = `
# Release checksums
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  Holad-setup.exe
01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b *Holad_amd64.AppImage
`;
    expect(parseSha256Sums(sums, 'Holad-setup.exe')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(parseSha256Sums(sums, 'Holad_amd64.AppImage')).toBe('01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b');
    expect(parseSha256Sums(sums, 'nonexistent.exe')).toBeUndefined();
    expect(parseSha256Sums('', 'Holad-setup.exe')).toBeUndefined();
  });

  it('checkForUpdates extracts expectedSha256 directly from asset digest', async () => {
    const mockRelease = {
      tag_name: 'v2.5.0',
      body: 'Release notes',
      prerelease: false,
      assets: [
        {
          name: 'Holad_2.5.0_x64-setup.exe',
          browser_download_url: 'https://github.com/FHRha/Holad/releases/download/v2.5.0/Holad_2.5.0_x64-setup.exe',
          size: 15000000,
          digest: 'sha256:b5dc54de69d1d62dac76f542fcbf830df99d8e391c34ca14fcbd88833efd58fc'
        }
      ]
    };

    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('api.github.com/repos/FHRha/Holad/releases')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(mockRelease)
        });
      }
      return Promise.resolve({ ok: false });
    });

    vi.spyOn(UpdateService, 'getCurrentVersion').mockResolvedValue('2.0.0');

    const result = await UpdateService.checkForUpdates(true);
    expect(result.available).toBe(true);
    expect(result.expectedSha256).toBe('b5dc54de69d1d62dac76f542fcbf830df99d8e391c34ca14fcbd88833efd58fc');
  });
});

describe('syncAppLanguageToBackend', () => {
  beforeEach(() => {
    (window as any).__TAURI_INTERNALS__ = {};
    (invoke as any).mockClear();
  });

  afterEach(() => {
    delete (window as any).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('should invoke set_app_language with ru when language starts with ru', async () => {
    const { syncAppLanguageToBackend } = await import('../store/settingsStore');

    await syncAppLanguageToBackend('ru-RU');
    expect(invoke).toHaveBeenCalledWith('set_app_language', { language: 'ru' });
  });

  it('should invoke set_app_language with en when language is not ru', async () => {
    const { syncAppLanguageToBackend } = await import('../store/settingsStore');

    await syncAppLanguageToBackend('en-US');
    expect(invoke).toHaveBeenCalledWith('set_app_language', { language: 'en' });
  });
});

