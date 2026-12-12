import { toast } from 'sonner';
import { isTauri, isTauriDesktop, isTauriMobile } from '../utils/platform';
import { useUIStore, type UpdateProgress } from '../store/uiStore';
import { openExternalLink } from '../utils/linkHelper';
import { getHoladServerUrl } from '../utils/serverConfig';
import { useSettingsStore } from '../store/settingsStore';
import i18n from '../i18n';

export function parseSha256Sums(content: string, targetFileName: string): string | undefined {
    if (!content || !targetFileName) return undefined;
    const lines = content.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        // Format: <hash>  <filename> or <hash> *<filename>
        const match = trimmed.match(/^([a-fA-F0-9]{64})\s+[*.]?\/?(.*)$/);
        if (match) {
            const hash = match[1].toLowerCase();
            const fn = match[2].trim().replace(/^.*[\\\/]/, ''); // clean basename
            if (fn.toLowerCase() === targetFileName.toLowerCase()) {
                return hash;
            }
        }
    }
    return undefined;
}

export function compareVersions(v1: string, v2: string): number {
    const parse = (v: string) => {
        const clean = (v || '').replace(/^v/i, '').trim();
        const [core, ...preParts] = clean.split('-');
        const pre = preParts.length > 0 ? preParts.join('-') : null;
        const coreNums = core.split('.').map(n => parseInt(n, 10) || 0);
        while (coreNums.length < 3) coreNums.push(0);
        return { coreNums, pre };
    };

    const p1 = parse(v1);
    const p2 = parse(v2);

    const maxLen = Math.max(p1.coreNums.length, p2.coreNums.length);
    for (let i = 0; i < maxLen; i++) {
        const n1 = p1.coreNums[i] || 0;
        const n2 = p2.coreNums[i] || 0;
        if (n1 > n2) return 1;
        if (n1 < n2) return -1;
    }

    // Core numbers are equal:
    // Normal release (no pre-release) has higher precedence than a pre-release
    if (!p1.pre && p2.pre) return 1;
    if (p1.pre && !p2.pre) return -1;
    if (!p1.pre && !p2.pre) return 0;

    // Both have pre-release identifiers, compare segment by segment (split by . or -)
    const parts1 = p1.pre!.split(/[.-]/);
    const parts2 = p2.pre!.split(/[.-]/);
    const maxPreLen = Math.max(parts1.length, parts2.length);

    for (let i = 0; i < maxPreLen; i++) {
        const seg1 = parts1[i];
        const seg2 = parts2[i];
        if (seg1 === undefined) return -1;
        if (seg2 === undefined) return 1;

        const isDigits1 = /^\d+$/.test(seg1);
        const isDigits2 = /^\d+$/.test(seg2);

        if (isDigits1 && isDigits2) {
            const num1 = parseInt(seg1, 10);
            const num2 = parseInt(seg2, 10);
            if (num1 > num2) return 1;
            if (num1 < num2) return -1;
        } else if (isDigits1 && !isDigits2) {
            return -1;
        } else if (!isDigits1 && isDigits2) {
            return 1;
        } else {
            // Natural sort with numeric collation to support tokens like test10 vs test9, beta10 vs beta2
            const cmp = seg1.localeCompare(seg2, undefined, { numeric: true, sensitivity: 'base' });
            if (cmp !== 0) return cmp > 0 ? 1 : -1;
        }
    }
    return 0;
}

function getPlatform(): 'windows' | 'linux' | 'android' | 'other' {
    if (isTauriMobile()) return 'android';
    const ua = (typeof navigator !== 'undefined' ? navigator.userAgent : '').toLowerCase();
    const plat = (typeof navigator !== 'undefined' ? (navigator as any).platform || '' : '').toLowerCase();
    if (ua.includes('android')) return 'android';
    if (plat.startsWith('win') || ua.includes('windows')) return 'windows';
    if (plat.startsWith('linux') || ua.includes('linux')) return 'linux';
    return 'other';
}

export class UpdateService {
    private static readonly SNOOZE_KEY = 'update_snooze_until';
    private static readonly GITHUB_RELEASES_API = 'https://api.github.com/repos/FHRha/Holad/releases/latest';
    private static cachedServerVersion: string | null = null;

    static clearCachedVersion(): void {
        this.cachedServerVersion = null;
    }

    static isSnoozed(): boolean {
        const snoozeUntil = localStorage.getItem(this.SNOOZE_KEY);
        if (!snoozeUntil) return false;
        
        const snoozeDate = new Date(snoozeUntil);
        return new Date() < snoozeDate;
    }

    static snooze() {
        const snoozeDate = new Date();
        snoozeDate.setDate(snoozeDate.getDate() + 7);
        localStorage.setItem(this.SNOOZE_KEY, snoozeDate.toISOString());
    }

    static async getCurrentVersion(): Promise<string> {
        if (isTauri()) {
            try {
                const { getVersion } = await import('@tauri-apps/api/app');
                const version = await getVersion();
                if (version && version !== '0.0.0') {
                    return version;
                }
            } catch (e) {
                console.warn('Could not read Tauri app version:', e);
            }
        }

        // Web mode: return cached server version if available
        if (this.cachedServerVersion) {
            return this.cachedServerVersion;
        }

        // Try querying the backend /api/version endpoint
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 2000);
            const serverUrl = getHoladServerUrl();
            const res = await fetch(`${serverUrl}/api/version`, {
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            if (res.ok) {
                const data = await res.json();
                if (data?.version && data.version !== '0.0.0') {
                    this.cachedServerVersion = data.version;
                    return data.version;
                }
            }
        } catch {
            // Endpoint unreachable or offline; fallback to compile-time define
        }

        if (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__ && __APP_VERSION__ !== '0.0.0') {
            return __APP_VERSION__;
        }

        return '2.0.6';
    }

    static async checkForUpdates(manualCheck = false): Promise<{ 
        available: boolean; 
        version?: string; 
        notes?: string; 
        downloadUrl?: string; 
        fileName?: string; 
        size?: number;
        expectedSha256?: string;
        isPrerelease?: boolean;
    }> {
        if (!manualCheck && this.isSnoozed()) {
            return { available: false };
        }

        let loadingToastId: string | number | undefined;
        try {
            if (manualCheck) {
                loadingToastId = toast.loading(i18n.t('update.checking', 'Checking for updates...'));
            }

            const includePrereleases = useSettingsStore.getState().includePrereleases;
            // Fetch list of releases so we can sort them by SemVer ourselves,
            // avoiding GitHub API ASCII sorting where e.g. test.10 is sorted below test.2
            const apiUrl = includePrereleases
                ? 'https://api.github.com/repos/FHRha/Holad/releases?per_page=50'
                : this.GITHUB_RELEASES_API;

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);
            let response: Response;
            try {
                response = await fetch(apiUrl, { signal: controller.signal });
            } finally {
                clearTimeout(timeoutId);
            }

            if (!response.ok) {
                if (loadingToastId !== undefined) toast.dismiss(loadingToastId);
                if (manualCheck) toast.error(i18n.t('update.check_failed', 'Failed to check for updates (API error).'));
                return { available: false };
            }
            
            const rawData = await response.json();
            let data: any = null;
            if (Array.isArray(rawData)) {
                const validReleases = rawData.filter((r: any) => {
                    if (!r || r.draft || !r.tag_name) return false;
                    if (!includePrereleases && (r.prerelease || r.tag_name.includes('-'))) return false;
                    return true;
                });

                if (validReleases.length > 0) {
                    // Sort descending: newest SemVer version first
                    validReleases.sort((a: any, b: any) => compareVersions(b.tag_name, a.tag_name));
                    data = validReleases[0];
                }
            } else {
                data = rawData;
            }

            if (!data) {
                if (loadingToastId !== undefined) toast.dismiss(loadingToastId);
                if (manualCheck) toast.error(i18n.t('update.check_failed', 'No release found.'));
                return { available: false };
            }

            const latestVersion = data.tag_name || '';
            const notes = data.body || '';
            const isPrerelease = Boolean(data.prerelease || latestVersion.includes('-'));
            const currentVersion = await this.getCurrentVersion();
            
            if (!manualCheck && (currentVersion === '0.0.0' || import.meta.env.DEV)) {
                if (loadingToastId !== undefined) toast.dismiss(loadingToastId);
                return { available: false, version: latestVersion, notes, isPrerelease };
            }

            const isNewer = compareVersions(latestVersion, currentVersion) > 0;
            // If user is currently on a pre-release and turned off pre-releases, allow switching back to latest stable release
            const isStableRollback = !includePrereleases && currentVersion.includes('-') && !isPrerelease && compareVersions(latestVersion, currentVersion) !== 0;
            const isAvailable = isNewer || isStableRollback;
            console.log(`[UpdateService] Current: "${currentVersion}", Latest: "${latestVersion}", isPrerelease: ${isPrerelease}, isNewer: ${isNewer}, isStableRollback: ${isStableRollback}`);
            
            if (loadingToastId !== undefined) toast.dismiss(loadingToastId);

            if (isAvailable) {
                const platform = getPlatform();
                const assets: any[] = Array.isArray(data.assets) ? data.assets : [];

                let targetAsset: any = null;
                if (platform === 'windows') {
                    targetAsset = assets.find((a: any) => a.name?.endsWith('-setup.exe')) 
                               || assets.find((a: any) => a.name?.endsWith('.exe'))
                               || assets.find((a: any) => a.name?.endsWith('.msi'));
                } else if (platform === 'linux') {
                    let pkgType = 'appimage';
                    if (isTauriDesktop()) {
                        try {
                            const { invoke } = await import('@tauri-apps/api/core');
                            pkgType = await invoke<string>('get_linux_package_type');
                        } catch {
                            // Fallback to AppImage if command unavailable
                        }
                    }
                    if (pkgType === 'deb') {
                        targetAsset = assets.find((a: any) => a.name?.endsWith('.deb'))
                                   || assets.find((a: any) => a.name?.endsWith('.AppImage'));
                    } else {
                        targetAsset = assets.find((a: any) => a.name?.endsWith('.AppImage'))
                                   || assets.find((a: any) => a.name?.endsWith('.deb'));
                    }
                } else if (platform === 'android') {
                    targetAsset = assets.find((a: any) => a.name?.endsWith('.apk'));
                }

                if (!targetAsset && assets.length > 0) {
                    targetAsset = assets[0];
                }

                const downloadUrl = targetAsset?.browser_download_url;
                const fileName = targetAsset?.name;
                const size = targetAsset?.size;

                let expectedSha256: string | undefined;
                if (targetAsset?.digest && typeof targetAsset.digest === 'string') {
                    const rawDigest = targetAsset.digest.trim();
                    if (rawDigest.toLowerCase().startsWith('sha256:')) {
                        expectedSha256 = rawDigest.slice(7).toLowerCase();
                    } else if (/^[a-f0-9]{64}$/i.test(rawDigest)) {
                        expectedSha256 = rawDigest.toLowerCase();
                    }
                }

                if (!expectedSha256 && fileName) {
                    const sumsAsset = assets.find((a: any) => 
                        a.name === 'SHA256SUMS' || 
                        a.name?.toLowerCase() === 'sha256sums.txt' || 
                        a.name?.toLowerCase() === 'sha256sums'
                    );
                    if (sumsAsset?.browser_download_url) {
                        try {
                            const sumsController = new AbortController();
                            const sumsTimeout = setTimeout(() => sumsController.abort(), 8000);
                            try {
                                const sumsRes = await fetch(sumsAsset.browser_download_url, { signal: sumsController.signal });
                                if (sumsRes.ok) {
                                    const sumsContent = await sumsRes.text();
                                    expectedSha256 = parseSha256Sums(sumsContent, fileName);
                                }
                            } finally {
                                clearTimeout(sumsTimeout);
                            }
                        } catch (e) {
                            console.warn('[UpdateService] Failed to fetch or parse SHA256SUMS:', e);
                        }
                    }
                }

                useUIStore.getState().setUpdateInfo({ 
                    version: latestVersion, 
                    notes, 
                    downloadUrl,
                    fileName,
                    size,
                    expectedSha256,
                    progress: null,
                    isPrerelease
                });
                useUIStore.getState().setUpdateModalOpen(true);

                return {
                    available: true,
                    version: latestVersion,
                    notes,
                    downloadUrl,
                    fileName,
                    size,
                    expectedSha256,
                    isPrerelease
                };
            } else if (manualCheck) {
                toast.success(i18n.t('update.up_to_date', 'You are on the latest version!'));
            }
            
            return {
                available: false,
                version: latestVersion,
                notes,
                isPrerelease
            };
        } catch (error) {
            console.error('Failed to check for updates', error);
            if (loadingToastId !== undefined) toast.dismiss(loadingToastId);
            if (manualCheck) toast.error(i18n.t('update.check_failed', 'Failed to check for updates (Network error).'));
            return { available: false };
        }
    }

    static async performUpdate(mode: 'silent' | 'manual' = 'silent') {
        const info = useUIStore.getState().updateInfo;
        
        if (!info?.downloadUrl || !info?.fileName) {
            toast.error(i18n.t('update.download_failed', 'Failed to download update'));
            return;
        }

        if (isTauriDesktop()) {
            let unlisten: (() => void) | undefined;
            try {
                useUIStore.getState().setUpdateProgress({
                    stage: 'downloading',
                    percent: 0,
                    downloaded: 0,
                    total: info.size || 0
                });

                const { listen } = await import('@tauri-apps/api/event');
                const { invoke } = await import('@tauri-apps/api/core');

                unlisten = await listen<UpdateProgress>('update-download-progress', (event) => {
                    useUIStore.getState().setUpdateProgress(event.payload);
                }).catch(() => undefined);

                await invoke('download_and_install_update', {
                    url: info.downloadUrl,
                    fileName: info.fileName,
                    expectedSha256: info.expectedSha256 || null,
                    silent: mode === 'silent'
                });
            } catch (err: any) {
                console.error('Desktop update error:', err);
                const errorStr = typeof err === 'string' ? err : err?.message || 'Update failed';
                useUIStore.getState().setUpdateProgress({
                    stage: 'error',
                    percent: 0,
                    downloaded: 0,
                    total: 0,
                    error: errorStr
                });
                toast.error(errorStr);
            } finally {
                if (unlisten) unlisten();
            }
        } else if (isTauriMobile()) {
            let unlistenTauri: (() => void) | undefined;
            const onApkProgress = (event: Event) => {
                const customEvent = event as CustomEvent<UpdateProgress>;
                if (customEvent?.detail) {
                    useUIStore.getState().setUpdateProgress(customEvent.detail);
                }
            };
            try {
                useUIStore.getState().setUpdateProgress({
                    stage: 'downloading',
                    percent: 0,
                    downloaded: 0,
                    total: info.size || 0
                });

                window.addEventListener('holad:apkdownloadprogress', onApkProgress);

                const { listen } = await import('@tauri-apps/api/event');
                const { invoke } = await import('@tauri-apps/api/core');

                unlistenTauri = await listen<UpdateProgress>('update-download-progress', (event) => {
                    if (event.payload) {
                        useUIStore.getState().setUpdateProgress(event.payload);
                    }
                }).catch(() => undefined);

                let expectedSha256 = info.expectedSha256;
                if (!expectedSha256 && info.downloadUrl && info.fileName) {
                    try {
                        const lastSlash = info.downloadUrl.lastIndexOf('/');
                        if (lastSlash > 0) {
                            const sumsUrl = `${info.downloadUrl.slice(0, lastSlash + 1)}SHA256SUMS`;
                            const sumsController = new AbortController();
                            const sumsTimeout = setTimeout(() => sumsController.abort(), 8000);
                            try {
                                const sumsRes = await fetch(sumsUrl, { signal: sumsController.signal });
                                if (sumsRes.ok) {
                                    const sumsContent = await sumsRes.text();
                                    expectedSha256 = parseSha256Sums(sumsContent, info.fileName);
                                }
                            } finally {
                                clearTimeout(sumsTimeout);
                            }
                        }
                    } catch (e) {
                        console.warn('[UpdateService] Fallback SHA256SUMS fetch failed:', e);
                    }
                }

                const res = await invoke<{ stage?: string; filePath?: string }>('plugin:apkUpdater|downloadAndInstall', {
                    url: info.downloadUrl,
                    fileName: info.fileName,
                    sha256: expectedSha256 || null
                });

                if (res?.stage === 'permission_required') {
                    const prev = useUIStore.getState().updateInfo?.progress;
                    useUIStore.getState().setUpdateProgress({
                        stage: 'permission_required',
                        percent: 100,
                        downloaded: prev?.downloaded || info.size || 0,
                        total: prev?.total || info.size || 0,
                        filePath: res.filePath || prev?.filePath
                    });
                }
            } catch (err: any) {
                console.error('Mobile update error:', err);
                const errorStr = typeof err === 'string' ? err : err?.message || 'Update failed';
                useUIStore.getState().setUpdateProgress({
                    stage: 'error',
                    percent: 0,
                    downloaded: 0,
                    total: 0,
                    error: errorStr
                });
                toast.error(errorStr);
            } finally {
                window.removeEventListener('holad:apkdownloadprogress', onApkProgress);
                if (unlistenTauri) unlistenTauri();
            }
        } else {
            openExternalLink(info.downloadUrl);
        }
    }

    static async requestInstallPermission() {
        if (isTauriMobile()) {
            try {
                const { invoke } = await import('@tauri-apps/api/core');
                await invoke('plugin:apkUpdater|openInstallSettings');
            } catch (err: any) {
                console.error('Failed to open install settings:', err);
                const errorStr = typeof err === 'string' ? err : err?.message || 'Failed to open install settings';
                toast.error(errorStr);
            }
        }
    }

    static async installDownloadedApk(filePath: string) {
        if (isTauriMobile()) {
            try {
                const { invoke } = await import('@tauri-apps/api/core');
                const res = await invoke<{ stage?: string; filePath?: string }>('plugin:apkUpdater|installApk', {
                    filePath
                });
                if (res?.stage === 'permission_required') {
                    const info = useUIStore.getState().updateInfo;
                    const prev = info?.progress;
                    useUIStore.getState().setUpdateProgress({
                        stage: 'permission_required',
                        percent: 100,
                        downloaded: prev?.downloaded || info?.size || 0,
                        total: prev?.total || info?.size || 0,
                        filePath: res.filePath || filePath
                    });
                }
            } catch (err: any) {
                console.error('Failed to install APK:', err);
                const errorStr = typeof err === 'string' ? err : err?.message || 'Failed to install APK';
                toast.error(errorStr);
            }
        }
    }
}
