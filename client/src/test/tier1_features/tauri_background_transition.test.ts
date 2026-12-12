import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { usePlayerStore } from '../../store/playerStore';
import { useSettingsStore } from '../../store/settingsStore';
import { createMockTrack, resetAllStores } from '../helpers/testUtils';

const listenHandlers = new Map<string, (event: { payload: any }) => void>();
const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (...args: any[]) => invokeMock(...args),
    Channel: class MockChannel {
        onmessage: ((data: any) => void) | null = null;
    },
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async (eventName: string, cb: (event: { payload: any }) => void) => {
        listenHandlers.set(eventName, cb);
        return () => {
            listenHandlers.delete(eventName);
        };
    }),
}));

import { TauriAudioBackend } from '../../audio/TauriAudioBackend';

async function createBackend(): Promise<TauriAudioBackend> {
    const existing = (TauriAudioBackend as any).instance as TauriAudioBackend | null;
    if (existing) {
        existing.destroy();
        (TauriAudioBackend as any).instance = null;
    }
    listenHandlers.clear();
    const backend = TauriAudioBackend.getInstance();
    await vi.waitFor(() => {
        expect(listenHandlers.has('track-ended')).toBe(true);
        expect(listenHandlers.has('playback-state-changed')).toBe(true);
        expect(listenHandlers.has('track-transitioned')).toBe(true);
    });
    return backend;
}

describe('TauriAudioBackend Mobile Background Auto-Next & Gapless', () => {
    let originalHiddenDescriptor: PropertyDescriptor | undefined;

    beforeEach(() => {
        resetAllStores();
        invokeMock.mockReset();
        invokeMock.mockResolvedValue({
            status: 'playing',
            currentTime: 0,
            duration: 180,
            volume: 1,
            isPlaying: true,
            bufferedPercent: 100,
        });
        originalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
    });

    afterEach(() => {
        const existing = (TauriAudioBackend as any).instance as TauriAudioBackend | null;
        if (existing) {
            existing.destroy();
            (TauriAudioBackend as any).instance = null;
        }
        if (originalHiddenDescriptor) {
            Object.defineProperty(document, 'hidden', originalHiddenDescriptor);
        } else {
            delete (document as any).hidden;
        }
        vi.useRealTimers();
    });

    it('fires ended even if playback-state-changed with status paused arrived right before track-ended when not manually paused', async () => {
        const backend = await createBackend();
        const track1 = {
            ...createMockTrack('t1', 'Track 1', 180),
            streamUrl: 'http://localhost:4000/api/stream/t1?gt=tok1',
        };

        usePlayerStore.setState({
            queue: [track1],
            currentIndex: 0,
            isPlaying: true,
            playActionId: 1,
        });

        await backend.playTrack(track1, { autoplay: true });

        const endedSpy = vi.fn();
        backend.on('ended', endedSpy);

        // Simulate transient buffering/pause right at EOF before track-ended arrives
        listenHandlers.get('playback-state-changed')!({
            payload: {
                status: 'paused',
                isPlaying: false,
                currentTime: 179.9,
                duration: 180,
                volume: 1,
            },
        });

        listenHandlers.get('track-ended')!({
            payload: {
                status: 'ended',
                isPlaying: false,
                currentTime: 180,
                duration: 180,
                volume: 1,
                url: 'http://localhost:4000/api/stream/t1?gt=tok2',
                generation: 1,
            },
        });

        expect(endedSpy).toHaveBeenCalledTimes(1);
        expect(endedSpy).toHaveBeenCalledWith('t1');
    });

    it('does NOT fire ended if pause() was explicitly called (userPaused = true)', async () => {
        const backend = await createBackend();
        const track1 = {
            ...createMockTrack('t1', 'Track 1', 180),
            streamUrl: 'http://localhost:4000/api/stream/t1?gt=tok1',
        };

        usePlayerStore.setState({
            queue: [track1],
            currentIndex: 0,
            isPlaying: true,
            playActionId: 1,
        });

        await backend.playTrack(track1, { autoplay: true });

        const endedSpy = vi.fn();
        backend.on('ended', endedSpy);

        backend.pause();

        listenHandlers.get('track-ended')!({
            payload: {
                status: 'ended',
                isPlaying: false,
                currentTime: 180,
                duration: 180,
                volume: 1,
                url: 'http://localhost:4000/api/stream/t1?gt=tok1',
                generation: 2,
            },
        });

        expect(endedSpy).not.toHaveBeenCalled();
    });

    it('does NOT get blocked by a stale isTransitioningActive when transitionStartedAt is past (crossfadeDuration + 1.5) * 1000', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

        const backend = await createBackend();
        backend.updateSettings({ isCrossfadeEnabled: true, crossfadeDuration: 3 });

        const track1 = {
            ...createMockTrack('t1', 'Track 1', 180),
            streamUrl: 'http://localhost:4000/api/stream/t1',
        };

        usePlayerStore.setState({
            queue: [track1],
            currentIndex: 0,
            isPlaying: true,
            playActionId: 1,
        });

        await backend.playTrack(track1, { autoplay: true, immediate: true });

        // Simulate a stale transition flag whose setTimeout was throttled by mobile OS
        (backend as any).isTransitioningActive = true;
        (backend as any).transitionStartedAt = Date.now();

        expect(backend.isTransitioning()).toBe(true);

        // Advance wall clock without firing setTimeout (simulating suspended/throttled JS timers)
        vi.setSystemTime(new Date('2026-01-01T00:00:05.000Z')); // +5.0s > (3 + 1.5)s = 4.5s

        const endedSpy = vi.fn();
        backend.on('ended', endedSpy);

        listenHandlers.get('track-ended')!({
            payload: {
                status: 'ended',
                isPlaying: false,
                currentTime: 180,
                duration: 180,
                volume: 1,
                url: 'http://localhost:4000/api/stream/t1',
                generation: 3,
            },
        });

        expect(backend.isTransitioning()).toBe(false);
        expect(endedSpy).toHaveBeenCalledTimes(1);
        expect(endedSpy).toHaveBeenCalledWith('t1');
    });

    it('respects preloadLookahead and preloadMode in background before calling audio_preload and audio_queue_gapless', async () => {
        Object.defineProperty(document, 'hidden', {
            configurable: true,
            get: () => true,
        });

        const backend = await createBackend();
        backend.updateSettings({ preloadNextTrack: true, preloadLookaheadSeconds: 15 });
        useSettingsStore.setState({ preloadMode: 'always' });

        const track1 = {
            ...createMockTrack('t1', 'Track 1', 100),
            streamUrl: 'http://localhost:4000/api/stream/t1',
        };
        const track2 = {
            ...createMockTrack('t2', 'Track 2', 100),
            streamUrl: 'http://localhost:4000/api/stream/t2',
        };
        const track3 = {
            ...createMockTrack('t3', 'Track 3', 100),
            streamUrl: 'http://localhost:4000/api/stream/t3',
        };

        usePlayerStore.setState({
            queue: [track1, track2, track3],
            currentIndex: 0,
            repeatMode: 'off',
            isPlaying: true,
            playActionId: 1,
        });

        await backend.playTrack(track1, { autoplay: true });

        expect(invokeMock).not.toHaveBeenCalledWith('audio_preload', expect.anything());
        expect(invokeMock).not.toHaveBeenCalledWith('audio_queue_gapless', expect.anything());

        // Advance playback into preloadLookahead (duration = 100, currentTime = 90, status = 'playing')
        listenHandlers.get('timeupdate')!({
            payload: {
                status: 'playing',
                isPlaying: true,
                currentTime: 90,
                duration: 100,
                volume: 1,
                url: track1.streamUrl,
            },
        });

        await vi.waitFor(() => {
            expect(invokeMock).toHaveBeenCalledWith('audio_preload', { url: track2.streamUrl });
            expect(invokeMock).toHaveBeenCalledWith('audio_queue_gapless', { url: track2.streamUrl });
        });

        invokeMock.mockClear();

        // Advance to track 2 and disable preloading
        useSettingsStore.setState({ preloadMode: 'disabled' });
        usePlayerStore.setState({ currentIndex: 1 });
        listenHandlers.get('track-transitioned')!({
            payload: {
                status: 'playing',
                isPlaying: true,
                currentTime: 0,
                duration: 100,
                volume: 1,
                url: track2.streamUrl,
            },
        });

        listenHandlers.get('timeupdate')!({
            payload: {
                status: 'playing',
                isPlaying: true,
                currentTime: 90,
                duration: 100,
                volume: 1,
                url: track2.streamUrl,
            },
        });

        await Promise.resolve();
        expect(invokeMock).not.toHaveBeenCalledWith('audio_preload', expect.anything());
        expect(invokeMock).not.toHaveBeenCalledWith('audio_queue_gapless', expect.anything());
    });
});
