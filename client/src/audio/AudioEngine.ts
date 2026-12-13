import { AudioDeck } from './AudioDeck';
import { WebAudioPipeline } from './WebAudioPipeline';
import { PreloadManager } from './PreloadManager';
import { TransitionManager } from './TransitionManager';
import { TauriAudioBackend } from './TauriAudioBackend';
import { isTauri } from '../utils/StorageManager';
import { useSettingsStore } from '../store/settingsStore';
import type { AudioEngineSettings, AudioState, IAudioCore, IAudioDeck, IAudioEngine, IWebAudioPipeline, PlayTrackOptions } from './types';

export class AudioEngine implements IAudioEngine, IAudioCore {
    private static instance: AudioEngine | null = null;

    private decks: [AudioDeck, AudioDeck];
    private activeIndex: 0 | 1 = 0;
    private pipeline: WebAudioPipeline | null = null;
    private preloadManager: PreloadManager;
    private transitionManager: TransitionManager;

    private settings: AudioEngineSettings = {
        isCrossfadeEnabled: true,
        crossfadeDuration: 3,
        crossfadeCurve: 'equalPower',
        crossfadeTension: { x: 0.5, y: 0.707 },
        isGaplessEnabled: false,
        isLoudnessNormalizationEnabled: true,
        preloadNextTrack: true,
        compressorThreshold: -24,
        compressorRatio: 12,
        compressorAttack: 0.003,
        compressorRelease: 0.25,
    };

    private volume: number = 1.0;
    private volumeMultiplier: number = 1.0;
    private currentTrack: any = null;
    private eventListeners: Map<string, Set<(...args: any[]) => void>> = new Map();
    private deckTrackIds: [string | null, string | null] = [null, null];
    private playToken: number = 0;
    private isPlaying: boolean = false;
    private hasPreloadedCurrentTrack: boolean = false;
    private isPreparingPlayback: boolean = false;
    private preparingStartPosition: number = 0;

    constructor(elements?: [HTMLAudioElement, HTMLAudioElement]) {
        const deck0 = new AudioDeck('deck-0', elements?.[0]);
        const deck1 = new AudioDeck('deck-1', elements?.[1]);
        this.decks = [deck0, deck1];

        this.preloadManager = new PreloadManager(15);
        this.transitionManager = new TransitionManager();

        this.initPipeline();
        this.bindDeckEvents(0);
        this.bindDeckEvents(1);
    }

    public static getInstance(): AudioEngine {
        if (!AudioEngine.instance) {
            AudioEngine.instance = new AudioEngine();
        }
        return AudioEngine.instance;
    }

    private initPipeline(): void {
        try {
            if (this.pipeline) {
                this.pipeline.destroy();
                this.pipeline = null;
            }
            this.pipeline = new WebAudioPipeline();
            this.pipeline.attachDeck(0, this.decks[0].element);
            this.pipeline.attachDeck(1, this.decks[1].element);
            this.pipeline.setNormalizationEnabled(this.settings.isLoudnessNormalizationEnabled);
            this.pipeline.setMasterVolume(this.volume, this.volumeMultiplier);
            // We no longer force native volume to 1.0 here, because we want it to follow the master volume
            // for the fallback case.
            this.decks[0].setVolume(this.volume * this.volumeMultiplier);
            this.decks[1].setVolume(this.volume * this.volumeMultiplier);
        } catch (e) {
            console.warn('AudioEngine: Web Audio pipeline initialization fallback:', e);
            this.pipeline = null;
        }
    }

    private bindDeckEvents(deckIndex: 0 | 1): void {
        const deck = this.decks[deckIndex];

        deck.on('elementReplaced', (newEl: HTMLAudioElement) => {
            if (this.pipeline) {
                if (deck.isTainted) {
                    this.pipeline.detachDeck?.(deckIndex);
                    deck.setVolume(this.volume * this.volumeMultiplier);
                } else {
                    this.pipeline.attachDeck(deckIndex, newEl);
                }
            }
        });

        deck.on('timeupdate', (time: number) => {
            if (deckIndex === this.activeIndex) {
                if (this.currentTrack?.id && this.deckTrackIds[deckIndex] !== this.currentTrack.id) {
                    return;
                }
                if (this.isPreparingPlayback && this.preparingStartPosition > 0 && time === 0) {
                    return;
                }
                this.emit('timeupdate', time, this.deckTrackIds[deckIndex]);
                this.checkPreloadThreshold(time, deck.getDuration());
            }
        });

        deck.on('durationchange', (duration: number) => {
            if (deckIndex === this.activeIndex) {
                this.emit('durationchange', duration);
            }
        });

        deck.on('progress', (percent: number) => {
            if (deckIndex === this.activeIndex) {
                this.emit('progress', percent);
            }
        });

        deck.on('statechange', (state: AudioState) => {
            if (deckIndex === this.activeIndex) {
                this.emit('statechange', state);
            }
        });

        deck.on('ended', () => {
            if (deckIndex === this.activeIndex) {
                this.emit('ended', this.deckTrackIds[deckIndex]);
            }
        });

        deck.on('waiting', () => {
            if (deckIndex === this.activeIndex) {
                this.emit('buffering', true);
            }
        });

        deck.on('playing', () => {
            if (deckIndex === this.activeIndex) {
                this.emit('buffering', false);
            }
        });

        deck.on('canplay', () => {
            if (deckIndex === this.activeIndex) {
                this.emit('buffering', false);
            }
        });

        deck.on('error', (err: any) => {
            if (deckIndex === this.activeIndex) {
                this.emit('error', err);
            }
        });
    }

    private checkPreloadThreshold(currentTime: number, duration: number): void {
        if (this.hasPreloadedCurrentTrack || !this.settings.preloadNextTrack) return;
        if (this.isPreparingPlayback || this.transitionManager.getIsTransitioning()) return;

        // Ensure we only trigger preload if the deck actually has the currently active track ID
        if (this.currentTrack?.id && this.deckTrackIds[this.activeIndex] !== this.currentTrack.id) return;

        let effectiveDuration = duration;
        if (!effectiveDuration || isNaN(effectiveDuration) || effectiveDuration <= 0 || !isFinite(effectiveDuration)) {
            effectiveDuration = typeof this.currentTrack?.duration === 'number' ? this.currentTrack.duration : 0;
        }
        if (!effectiveDuration || effectiveDuration <= 0 || !isFinite(effectiveDuration)) return;
        
        const crossfadeSec = this.settings.isCrossfadeEnabled ? this.settings.crossfadeDuration : 0;
        const triggerWindow = Math.max(this.preloadManager.getLookaheadSeconds(), crossfadeSec + 2);
        if (effectiveDuration > triggerWindow && currentTime < 5) return;

        if (this.preloadManager.shouldPreload(currentTime, effectiveDuration, crossfadeSec)) {
            this.hasPreloadedCurrentTrack = true;
            this.emit('requestPreload');
        }
    }

    public initialize(deckElements: [HTMLAudioElement, HTMLAudioElement]): void {
        this.decks[0]?.destroy();
        this.decks[1]?.destroy();

        const deck0 = new AudioDeck('deck-0', deckElements[0]);
        const deck1 = new AudioDeck('deck-1', deckElements[1]);
        this.decks = [deck0, deck1];

        this.activeIndex = 0;
        this.initPipeline();
        this.bindDeckEvents(0);
        this.bindDeckEvents(1);
    }

    public async playTrack(track: any, options: PlayTrackOptions = {}): Promise<void> {
        this.isPreparingPlayback = true;
        this.hasPreloadedCurrentTrack = true;
        this.preloadManager.reset();

        const previousTrack = this.currentTrack;
        this.currentTrack = track;
        const currentToken = ++this.playToken;
        this.isPlaying = true;
        const streamUrl = track?.streamUrl || track?.src || (typeof track === 'string' ? track : '');
        if (!streamUrl) {
            this.isPlaying = false;
            this.isPreparingPlayback = false;
            this.preparingStartPosition = 0;
            this.emit('statechange', 'paused');
            return;
        }
        const position = options.startTime || 0;
        this.preparingStartPosition = position;
        const activeDeck = this.getActiveDeck();
        const standbyDeck = this.getStandbyDeck();
        const trackDuration = typeof track?.duration === 'number' && track.duration > 0 ? track.duration : undefined;

        try {
            if (this.settings.isCrossfadeEnabled && !options.immediate && (activeDeck.getState() === 'playing' || !activeDeck.element.paused)) {
                // Perform crossfade to standby deck
                const outgoingIndex = this.activeIndex;
                const incomingIndex = (1 - this.activeIndex) as 0 | 1;
                const outgoingDeck = this.decks[outgoingIndex];
                const incomingDeck = this.decks[incomingIndex];

                // Abort any active transition cleanly to pause the incoming deck and reset volumes
                // This prevents old audio's timeupdate events from leaking into the new track while loading
                this.transitionManager.abortActiveTransition(outgoingDeck, incomingDeck, this.pipeline || undefined, outgoingIndex, this.volume * this.volumeMultiplier);

                if (trackDuration) {
                    try {
                        (incomingDeck.element as any).duration = trackDuration;
                    } catch { /* Browser restriction fallback: property is read-only or locked */ }
                }

                await this.unlockPipelineWithTimeout();
                if (this.playToken !== currentToken || !this.isPlaying) return;

                this.deckTrackIds[incomingIndex] = track?.id || null;
                await incomingDeck.load(streamUrl, position);
                if (this.playToken !== currentToken || !this.isPlaying) return;

                // R7: Switch activeIndex to incoming track at crossfade start,
                // emitting timeupdate and durationchange immediately so progress slider and lyrics jump to track 2's timing
                this.activeIndex = incomingIndex;
                this.isPreparingPlayback = false;
                this.hasPreloadedCurrentTrack = false;
                this.emit('timeupdate', position, this.deckTrackIds[incomingIndex]);
                this.emit('durationchange', trackDuration || incomingDeck.getDuration() || 0);

                const rawDuration = options.transitionDuration !== undefined ? options.transitionDuration : this.settings.crossfadeDuration;
                const outgoingDur = (outgoingDeck.getDuration() && outgoingDeck.getDuration() > 0 && isFinite(outgoingDeck.getDuration()))
                    ? outgoingDeck.getDuration()
                    : (typeof previousTrack?.duration === 'number' && previousTrack.duration > 0 ? previousTrack.duration : 0);
                const outgoingRemaining = outgoingDur > 0 ? Math.max(0, outgoingDur - outgoingDeck.getCurrentTime()) : undefined;
                const rawDeckDuration = incomingDeck.getDuration();
                const incomingDuration = trackDuration || (rawDeckDuration && rawDeckDuration > 0 && isFinite(rawDeckDuration) ? rawDeckDuration : 0);

                let effectiveDuration = trackDuration !== undefined && trackDuration < 1
                    ? Math.min(rawDuration, Math.max(0.05, trackDuration / 2))
                    : rawDuration;

                if (outgoingRemaining !== undefined) {
                    effectiveDuration = Math.min(effectiveDuration, outgoingRemaining);
                }
                if (incomingDuration > 0) {
                    effectiveDuration = Math.min(effectiveDuration, incomingDuration * 0.4);
                }
                effectiveDuration = Math.max(0.05, effectiveDuration);

                await this.transitionManager.performCrossfade(
                    outgoingDeck,
                    incomingDeck,
                    { duration: effectiveDuration, curve: this.settings.crossfadeCurve, tension: this.settings.crossfadeTension },
                    this.pipeline || undefined,
                    outgoingIndex,
                    this.volume * this.volumeMultiplier
                );
            } else if (
                this.settings.isGaplessEnabled &&
                this.preloadManager.isTrackPreloaded(track?.id) &&
                !((this.getStandbyDeck()?.element?.src || '').includes('preloadChunk='))
            ) {
                // Gapless handover
                const outgoingIndex = this.activeIndex;
                const incomingIndex = (1 - this.activeIndex) as 0 | 1;
                const outgoingDeck = this.decks[outgoingIndex];
                const incomingDeck = this.decks[incomingIndex];

                this.transitionManager.abortActiveTransition(outgoingDeck, incomingDeck, this.pipeline || undefined, outgoingIndex, this.volume * this.volumeMultiplier);

                if (trackDuration) {
                    try {
                        (incomingDeck.element as any).duration = trackDuration;
                    } catch { /* Browser restriction fallback: property is read-only or locked */ }
                }

                await this.unlockPipelineWithTimeout();
                if (this.playToken !== currentToken || !this.isPlaying) return;

                this.deckTrackIds[incomingIndex] = track?.id || null;
                this.activeIndex = incomingIndex;
                this.isPreparingPlayback = false;
                this.hasPreloadedCurrentTrack = false;
                this.emit('timeupdate', position, this.deckTrackIds[incomingIndex]);
                this.emit('durationchange', trackDuration || incomingDeck.getDuration() || 0);

                await this.transitionManager.performGaplessHandover(
                    outgoingDeck,
                    incomingDeck,
                    this.pipeline || undefined,
                    outgoingIndex,
                    this.volume * this.volumeMultiplier
                );
            } else {
                // Standard direct play
                await this.unlockPipelineWithTimeout();
                if (this.playToken !== currentToken || !this.isPlaying) return;

                if (trackDuration) {
                    try {
                        (activeDeck.element as any).duration = trackDuration;
                    } catch { /* Browser restriction fallback: property is read-only or locked */ }
                }
                
                this.deckTrackIds[this.activeIndex] = track?.id || null;

                this.transitionManager.abortActiveTransition(activeDeck, standbyDeck, this.pipeline || undefined, this.activeIndex, this.volume * this.volumeMultiplier);
                await activeDeck.load(streamUrl, position);
                if (this.playToken !== currentToken || !this.isPlaying) return;

                this.emit('timeupdate', position, this.deckTrackIds[this.activeIndex]);
                this.emit('durationchange', trackDuration || activeDeck.getDuration() || 0);

                if (this.pipeline?.isSuspended?.()) {
                    const err = new Error('AudioContext suspended due to autoplay policy');
                    err.name = 'NotAllowedError';
                    throw err;
                }

                await activeDeck.play();
                if (this.pipeline && !activeDeck.isTainted) {
                    this.pipeline.setDeckGain(this.activeIndex, 1.0, 0);
                    this.pipeline.setDeckGain((1 - this.activeIndex) as 0 | 1, 0.0, 0);
                } else if (activeDeck.isTainted) {
                    activeDeck.setVolume(this.volume * this.volumeMultiplier);
                }
                this.isPreparingPlayback = false;
                this.hasPreloadedCurrentTrack = false;
            }
        } catch (err: any) {
            this.isPlaying = false;
            if (err?.name === 'NotAllowedError') {
                this.emit('statechange', 'paused');
                this.emit('pause');
            }
            throw err;
        } finally {
            this.isPreparingPlayback = false;
            this.preparingStartPosition = 0;
        }
    }

    private async unlockPipelineWithTimeout(): Promise<void> {
        if (!this.pipeline) return;
        await Promise.race([
            this.pipeline.unlockContext(),
            new Promise((r) => setTimeout(r, 200))
        ]);
    }

    public async play(url: string, position: number = 0): Promise<void> {
        await this.playTrack({ id: url, streamUrl: url, src: url }, { startTime: position, immediate: true });
    }

    public pause(): void {
        this.isPlaying = false;
        this.transitionManager.getIsTransitioning();
        const activeDeck = this.getActiveDeck();
        const standbyDeck = this.getStandbyDeck();
        const targetActiveIndex = this.activeIndex;
        
        this.transitionManager.abortActiveTransition(activeDeck, standbyDeck, this.pipeline || undefined, targetActiveIndex, this.volume * this.volumeMultiplier);
        this.activeIndex = targetActiveIndex;
        
        this.decks[0].pause();
        this.decks[1].pause();
    }

    public async resume(): Promise<void> {
        const activeDeck = this.getActiveDeck();
        const currentSrc = activeDeck.element.src || '';
        const attrSrc = typeof activeDeck.element.getAttribute === 'function'
            ? activeDeck.element.getAttribute('src')
            : currentSrc;
        const needsTrackLoad = !currentSrc || !attrSrc || currentSrc.startsWith('data:audio/wav') || currentSrc.includes('preloadChunk=');
        if (needsTrackLoad && this.currentTrack) {
            const streamUrl = this.currentTrack?.streamUrl || this.currentTrack?.src || (typeof this.currentTrack === 'string' ? this.currentTrack : '');
            if (!streamUrl) {
                this.isPlaying = false;
                this.emit('statechange', 'paused');
                return;
            }
            const resumePos = this.getCurrentTime() || this.preparingStartPosition || 0;
            await this.playTrack(this.currentTrack, {
                startTime: resumePos,
                immediate: true,
            });
            return;
        }
        this.isPlaying = true;
        if (this.deckTrackIds[this.activeIndex] === null && this.currentTrack?.id) {
            this.deckTrackIds[this.activeIndex] = this.currentTrack.id;
        }
        await this.unlockPipelineWithTimeout();
        try {
            await activeDeck.play();
        } catch (err: any) {
            this.isPlaying = false;
            if (err?.name === 'NotAllowedError') {
                this.emit('statechange', 'paused');
                this.emit('pause');
            }
            throw err;
        }
    }

    public seek(positionSeconds: number): void {
        const activeDeck = this.getActiveDeck();
        const curTrackDur = typeof this.currentTrack?.duration === 'number' ? this.currentTrack.duration : 0;
        activeDeck.seek(positionSeconds, curTrackDur);
        this.emit('timeupdate', positionSeconds, this.deckTrackIds[this.activeIndex]);
    }

    public setVolume(volume: number, _isMobile: boolean = false): void {
        const safeVol = typeof volume === 'number' && !isNaN(volume) && Number.isFinite(volume) ? volume : 1.0;
        this.volume = Math.max(0, Math.min(1, safeVol));
        if (this.pipeline) {
            this.pipeline.setMasterVolume(this.volume, this.volumeMultiplier);
        }
        this.getActiveDeck().setVolume(this.volume * this.volumeMultiplier);
        this.getStandbyDeck().setVolume(this.volume * this.volumeMultiplier);
    }

    public setVolumeMultiplier(multiplier: number): void {
        const safeMul = typeof multiplier === 'number' && !isNaN(multiplier) && Number.isFinite(multiplier) ? multiplier : 1.0;
        this.volumeMultiplier = Math.max(0, safeMul);
        if (this.pipeline) {
            this.pipeline.setMasterVolume(this.volume, this.volumeMultiplier);
        }
        this.getActiveDeck().setVolume(this.volume * this.volumeMultiplier);
        this.getStandbyDeck().setVolume(this.volume * this.volumeMultiplier);
    }

    public setPlaybackRate(rate: number): void {
        this.getActiveDeck().setPlaybackRate(rate);
        this.getStandbyDeck().setPlaybackRate(rate);
    }

    public setLoop(loop: boolean): void {
        this.getActiveDeck().setLoop(loop);
    }

    public async crossfadeTo(url: string, durationSeconds: number, position: number = 0): Promise<void> {
        await this.playTrack({ id: url, streamUrl: url, src: url }, {
            startTime: position,
            transitionDuration: durationSeconds
        });
    }

    public async preload(url: string): Promise<void> {
        await this.preloadNextTrack({ id: url, streamUrl: url, src: url });
    }

    public async preloadNextTrack(track: any): Promise<void> {
        if (!this.settings.preloadNextTrack || !track || !track.id) return;
        if (this.isPreparingPlayback || this.transitionManager.getIsTransitioning()) return;
        if (track.id === this.currentTrack?.id || track.id === this.deckTrackIds[this.activeIndex]) return;

        const standbyDeck = this.getStandbyDeck();
        if (standbyDeck.getState() === 'playing' || !standbyDeck.element.paused) return;

        let trackToPreload = track;
        const rawUrl = track.streamUrl || track.src;
        if (typeof rawUrl === 'string' && rawUrl.includes('/api/stream/') && !rawUrl.includes('preloadChunk=')) {
            const separator = rawUrl.includes('?') ? '&' : '?';
            const boundedUrl = `${rawUrl}${separator}preloadChunk=65536`;
            trackToPreload = {
                ...track,
                ...(track.streamUrl ? { streamUrl: boundedUrl } : {}),
                ...(track.src ? { src: boundedUrl } : {})
            };
        }
        await this.preloadManager.preloadTrack(trackToPreload, standbyDeck);
    }

    public setCurrentTrack(track: any): void {
        if (!track) {
            this.currentTrack = null;
            return;
        }
        const existingUrl = this.currentTrack?.id === track.id
            ? (this.currentTrack?.streamUrl || this.currentTrack?.src)
            : undefined;
        const nextUrl = track.streamUrl || track.src || existingUrl;
        this.currentTrack = nextUrl
            ? { ...track, streamUrl: track.streamUrl || nextUrl, src: track.src || nextUrl }
            : track;
        if (track.id && this.deckTrackIds[this.activeIndex] !== track.id) {
            this.deckTrackIds[this.activeIndex] = track.id;
        }
    }

    public getCurrentTrack(): any {
        return this.currentTrack;
    }

    public updateSettings(newSettings: Partial<AudioEngineSettings>): void {
        this.settings = { ...this.settings, ...newSettings };
        if (newSettings.isCrossfadeEnabled) {
            this.settings.isGaplessEnabled = false;
        } else if (newSettings.isGaplessEnabled) {
            this.settings.isCrossfadeEnabled = false;
        }
        if (newSettings.preloadLookaheadSeconds !== undefined) {
            this.preloadManager.setLookaheadSeconds(newSettings.preloadLookaheadSeconds);
        }
        if (newSettings.isLoudnessNormalizationEnabled !== undefined && this.pipeline) {
            this.pipeline.setNormalizationEnabled(newSettings.isLoudnessNormalizationEnabled);
        }
        if (this.pipeline) {
            this.pipeline.setCompressorSettings({
                threshold: newSettings.compressorThreshold,
                ratio: newSettings.compressorRatio,
                attack: newSettings.compressorAttack,
                release: newSettings.compressorRelease
            });
        }
    }

    public getActiveDeck(): AudioDeck {
        return this.decks[this.activeIndex];
    }

    public getBufferedPercent(knownDuration?: number): number {
        return this.getActiveDeck()?.getBufferedPercent(knownDuration) ?? 0;
    }

    public getStandbyDeck(): AudioDeck {
        return this.decks[(1 - this.activeIndex) as 0 | 1];
    }

    public getDeck(index: number): IAudioDeck | undefined {
        return this.decks[index as 0 | 1];
    }

    public getActiveDeckIndex(): number {
        return this.activeIndex;
    }

    public getActiveTrackId(): string | null {
        return this.deckTrackIds[this.activeIndex];
    }

    public setDeckTrackId(deckIndex: 0 | 1, trackId: string | null): void {
        this.deckTrackIds[deckIndex] = trackId;
        if (trackId && (!this.currentTrack || this.currentTrack.id !== trackId)) {
            this.currentTrack = { id: trackId };
        }
    }

    public getWebAudioPipeline(): IWebAudioPipeline | undefined {
        return this.pipeline || undefined;
    }

    public getCurrentTime(): number {
        return this.getActiveDeck().getCurrentTime();
    }

    public getDuration(): number {
        const deckDur = this.getActiveDeck().getDuration();
        if (deckDur > 0 && isFinite(deckDur)) return deckDur;
        const trackDur = typeof this.currentTrack?.duration === 'number' ? this.currentTrack.duration : 0;
        return trackDur > 0 && isFinite(trackDur) ? trackDur : 0;
    }

    public getState(): AudioState {
        return this.getActiveDeck().getState();
    }

    public isTransitioning(): boolean {
        return this.transitionManager.getIsTransitioning();
    }

    public on(event: string, listener: (...args: any[]) => void): void {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event)!.add(listener);
    }

    public off(event: string, listener: (...args: any[]) => void): void {
        const set = this.eventListeners.get(event);
        if (set) {
            set.delete(listener);
        }
    }

    private emit(event: string, ...args: any[]): void {
        const set = this.eventListeners.get(event);
        if (set) {
            set.forEach((listener) => {
                try {
                    listener(...args);
                } catch (e) {
                    console.error(`AudioEngine event listener error for ${event}:`, e);
                }
            });
        }
    }

    public async setSinkId(sinkId: string): Promise<void> {
        const promises: Promise<void>[] = [];
        for (const deck of this.decks) {
            promises.push(deck.setSinkId(sinkId));
        }
        if (this.pipeline?.context && 'setSinkId' in this.pipeline.context && typeof (this.pipeline.context as any).setSinkId === 'function') {
            promises.push((this.pipeline.context as any).setSinkId(sinkId).catch((err: any) => {
                console.warn('AudioEngine: setSinkId on AudioContext failed:', err);
            }));
        }
        await Promise.all(promises);
    }

    public getAudioContext(): AudioContext | undefined {
        return this.pipeline?.context;
    }

    public getMediaElementSource(): MediaElementAudioSourceNode | undefined {
        const el = this.getActiveDeck().element as any;
        return el._sourceNode;
    }

    public getAnalyserNode(): AnalyserNode | undefined {
        return this.pipeline?.analyserNode;
    }

    public destroy(): void {
        this.isPreparingPlayback = false;
        this.preparingStartPosition = 0;
        this.hasPreloadedCurrentTrack = false;
        this.transitionManager.destroy();
        this.preloadManager.reset();
        this.decks.forEach((deck) => {
            deck.destroy();
            if (deck.element) {
                try {
                    deck.element.src = '';
                    deck.element.removeAttribute('src');
                    Object.defineProperty(deck.element, 'src', { value: '', writable: true, configurable: true });
                } catch { /* Browser restriction fallback: property is read-only or locked */ }
            }
        });
        this.pipeline?.destroy();
        this.eventListeners.clear();
    }
}

export const getAudioEngine = (): IAudioEngine => {
    if (isTauri()) {
        const backend = useSettingsStore.getState().audioBackend;
        if (backend === 'web') {
            return AudioEngine.getInstance();
        }
        return TauriAudioBackend.getInstance();
    }
    return AudioEngine.getInstance();
};

if (typeof window !== 'undefined') {
    (window as any).getAudioEngine = getAudioEngine;
}