import type { CrossfadeCurve, IWebAudioPipeline } from './types';
import { calculateCrossfadeGains } from './crossfade';

export class WebAudioPipeline implements IWebAudioPipeline {
    public readonly context: AudioContext;
    public readonly masterGainNode: GainNode;
    public readonly compressorNode: DynamicsCompressorNode;
    public readonly analyserNode: AnalyserNode;

    private deckSources: [MediaElementAudioSourceNode | null, MediaElementAudioSourceNode | null] = [null, null];
    private deckGains: [GainNode, GainNode];
    private deckElements: [HTMLAudioElement | null, HTMLAudioElement | null] = [null, null];
    private deckListeners: [(() => void) | null, (() => void) | null] = [null, null];
    private sleepTimer: ReturnType<typeof setTimeout> | null = null;
    private normalizationEnabled: boolean = true;
    private masterVolume: number = 1.0;
    private volumeMultiplier: number = 1.0;

    constructor() {
        // Reuse global context or create new
        this.context = (window as any)._globalAudioContext || new (window.AudioContext || (window as any).webkitAudioContext)();
        if (!(window as any)._globalAudioContext) {
            (window as any)._globalAudioContext = this.context;
        }

        // Create master gain
        this.masterGainNode = this.context.createGain();
        this.masterGainNode.gain.setValueAtTime(1.0, this.context.currentTime);

        // Create dynamics compressor for Loudness Normalization
        this.compressorNode = this.context.createDynamicsCompressor();
        this.compressorNode.threshold.setValueAtTime(-18, this.context.currentTime);
        this.compressorNode.knee.setValueAtTime(30, this.context.currentTime);
        this.compressorNode.ratio.setValueAtTime(3, this.context.currentTime);
        this.compressorNode.attack.setValueAtTime(0.003, this.context.currentTime);
        this.compressorNode.release.setValueAtTime(0.25, this.context.currentTime);

        // Create analyser node for visualizer
        this.analyserNode = this.context.createAnalyser();
        this.analyserNode.fftSize = 256;
        this.analyserNode.smoothingTimeConstant = 0.8;

        // Create dedicated deck gain nodes
        const gain0 = this.context.createGain();
        gain0.gain.setValueAtTime(1.0, this.context.currentTime);
        const gain1 = this.context.createGain();
        gain1.gain.setValueAtTime(1.0, this.context.currentTime);
        this.deckGains = [gain0, gain1];

        // Wire graph:
        // Deck Gains -> Compressor -> Master Gain -> Analyser -> Destination
        this.reconnectGraph();

        // Schedule auto-sleep if no audio starts within 3 seconds
        this.scheduleSleep(3000);
    }

    public isAnyDeckPlaying(): boolean {
        return this.deckElements.some((el) => el && !el.paused && !el.ended);
    }

    public scheduleSleep(delayMs: number = 3000): void {
        this.cancelSleepTimer();
        this.sleepTimer = setTimeout(() => {
            if (!this.isAnyDeckPlaying() && this.context.state === 'running') {
                this.context.suspend().catch((e) => console.warn('AudioContext auto-suspend warning:', e));
            }
        }, delayMs);
    }

    public cancelSleepTimer(): void {
        if (this.sleepTimer !== null) {
            clearTimeout(this.sleepTimer);
            this.sleepTimer = null;
        }
    }

    public async resume(): Promise<void> {
        this.cancelSleepTimer();
        if (this.context.state === 'suspended' || (this.context.state as string) === 'interrupted') {
            try {
                await this.context.resume();
            } catch (e) {
                console.warn('AudioContext resume failed:', e);
            }
        }
    }

    private reconnectGraph(): void {
        try {
            // Disconnect deck gains first
            this.deckGains[0].disconnect();
            this.deckGains[1].disconnect();
            this.compressorNode.disconnect();
            this.masterGainNode.disconnect();
            this.analyserNode.disconnect();

            if (this.normalizationEnabled) {
                // Route through compressor
                this.deckGains[0].connect(this.compressorNode);
                this.deckGains[1].connect(this.compressorNode);
                this.compressorNode.connect(this.masterGainNode);
            } else {
                // Bypass compressor directly to master gain
                this.deckGains[0].connect(this.masterGainNode);
                this.deckGains[1].connect(this.masterGainNode);
            }

            this.masterGainNode.connect(this.analyserNode);
            this.analyserNode.connect(this.context.destination);
        } catch (e) {
            console.warn('WebAudioPipeline reconnectGraph warning:', e);
        }
    }

    public attachDeck(deckIndex: 0 | 1, element: HTMLAudioElement): void {
        try {
            // Clean up previous listeners if any
            if (this.deckListeners[deckIndex]) {
                this.deckListeners[deckIndex]!();
                this.deckListeners[deckIndex] = null;
            }

            this.deckElements[deckIndex] = element;

            if (this.deckSources[deckIndex]) {
                try {
                    this.deckSources[deckIndex]?.disconnect();
                } catch {}
            }

            const onPlay = () => {
                this.cancelSleepTimer();
                this.resume();
            };
            const onPauseOrEnded = () => {
                if (!this.isAnyDeckPlaying()) {
                    this.scheduleSleep(3000);
                }
            };

            element.addEventListener('play', onPlay);
            element.addEventListener('playing', onPlay);
            element.addEventListener('pause', onPauseOrEnded);
            element.addEventListener('ended', onPauseOrEnded);

            this.deckListeners[deckIndex] = () => {
                element.removeEventListener('play', onPlay);
                element.removeEventListener('playing', onPlay);
                element.removeEventListener('pause', onPauseOrEnded);
                element.removeEventListener('ended', onPauseOrEnded);
            };

            // Check if element already has a source node attached
            const audioEl = element as any;
            let source = audioEl._sourceNode;

            if (!source) {
                source = this.context.createMediaElementSource(element);
                audioEl._sourceNode = source;
            }

            this.deckSources[deckIndex] = source;
            source.connect(this.deckGains[deckIndex]);
        } catch (e) {
            console.warn(`WebAudioPipeline attachDeck ${deckIndex} warning:`, e);
        }
    }

    public detachDeck(deckIndex: 0 | 1): void {
        try {
            if (this.deckListeners[deckIndex]) {
                this.deckListeners[deckIndex]!();
                this.deckListeners[deckIndex] = null;
            }
            if (this.deckSources[deckIndex]) {
                try {
                    this.deckSources[deckIndex]?.disconnect();
                } catch {}
                this.deckSources[deckIndex] = null;
            }
            this.deckElements[deckIndex] = null;
        } catch (e) {
            console.warn(`WebAudioPipeline detachDeck ${deckIndex} warning:`, e);
        }
    }

    private safeCancel(param: AudioParam, time: number) {
        try {
            if (typeof (param as any).cancelAndHoldAtTime === 'function') {
                (param as any).cancelAndHoldAtTime(time);
            } else {
                const val = param.value;
                param.cancelScheduledValues(time);
                param.setValueAtTime(val, time);
            }
        } catch (e) {
            try {
                param.cancelScheduledValues(time);
            } catch (e2) {
                // Ignore, browser refuses to cancel (e.g. active curve in Firefox)
            }
        }
    }

    public setDeckGain(deckIndex: 0 | 1, gain: number, rampDuration: number = 0): void {
        if (!this.deckGains || !this.deckGains[deckIndex]) return;
        this.resume();
        if (!this.isAnyDeckPlaying()) {
            this.scheduleSleep(3000);
        }
        const safeGain = typeof gain === 'number' && !isNaN(gain) && Number.isFinite(gain) ? gain : 0;
        const target = Math.max(0, Math.min(1, safeGain));
        const gainParam = this.deckGains[deckIndex].gain;
        const now = this.context.currentTime;

        this.safeCancel(gainParam, now);

        try {
            if (rampDuration > 0) {
                gainParam.linearRampToValueAtTime(target, now + rampDuration);
            } else {
                gainParam.setValueAtTime(target, now);
            }
        } catch (e) {
            try { gainParam.value = target; } catch (e2) {}
        }
    }

    public getDeckGain(deckIndex: 0 | 1): number {
        return this.deckGains[deckIndex].gain.value;
    }

    public setMasterVolume(volume: number, multiplier: number = 1.0, rampDuration: number = 0): void {
        this.resume();
        if (!this.isAnyDeckPlaying()) {
            this.scheduleSleep(3000);
        }
        const safeVol = typeof volume === 'number' && !isNaN(volume) && Number.isFinite(volume) ? volume : 0;
        const safeMul = typeof multiplier === 'number' && !isNaN(multiplier) && Number.isFinite(multiplier) ? multiplier : 1.0;
        this.masterVolume = Math.max(0, Math.min(1, safeVol));
        this.volumeMultiplier = Math.max(0, safeMul);
        const finalGain = this.masterVolume * this.volumeMultiplier;

        const gainParam = this.masterGainNode.gain;
        const now = this.context.currentTime;

        this.safeCancel(gainParam, now);

        try {
            if (rampDuration > 0) {
                gainParam.linearRampToValueAtTime(finalGain, now + rampDuration);
            } else {
                gainParam.setTargetAtTime(finalGain, now, 0.015);
            }
        } catch (e) {
            try { gainParam.value = finalGain; } catch (e2) {}
        }
    }

    public setNormalizationEnabled(enabled: boolean): void {
        if (this.normalizationEnabled !== enabled) {
            this.normalizationEnabled = enabled;
            this.reconnectGraph();
        }
    }

    public setCompressorSettings(settings: { threshold?: number; ratio?: number; attack?: number; release?: number }): void {
        const now = this.context.currentTime;
        if (settings.threshold !== undefined) {
            this.compressorNode.threshold.setTargetAtTime(settings.threshold, now, 0.015);
        }
        if (settings.ratio !== undefined) {
            this.compressorNode.ratio.setTargetAtTime(settings.ratio, now, 0.015);
        }
        if (settings.attack !== undefined) {
            this.compressorNode.attack.setTargetAtTime(settings.attack, now, 0.015);
        }
        if (settings.release !== undefined) {
            this.compressorNode.release.setTargetAtTime(settings.release, now, 0.015);
        }
    }

    public scheduleCrossfade(
        outgoingDeckIndex: 0 | 1,
        incomingDeckIndex: 0 | 1,
        duration: number,
        curve: CrossfadeCurve = 'equalPower',
        startTime: number,
        tension?: { x: number; y: number }
    ): void {
        if (!this.deckGains || !this.deckGains[outgoingDeckIndex] || !this.deckGains[incomingDeckIndex]) return;
        const outGainParam = this.deckGains[outgoingDeckIndex].gain;
        const inGainParam = this.deckGains[incomingDeckIndex].gain;

        const effectiveStartTime = Math.max(startTime, this.context.currentTime + 0.01);

        // Cancel previous automation
        this.safeCancel(outGainParam, effectiveStartTime);
        this.safeCancel(inGainParam, effectiveStartTime);

        try {
            if (curve === 'linear') {
                outGainParam.setValueAtTime(outGainParam.value, effectiveStartTime);
                inGainParam.setValueAtTime(inGainParam.value, effectiveStartTime);
                outGainParam.linearRampToValueAtTime(0, effectiveStartTime + duration);
                inGainParam.linearRampToValueAtTime(1, effectiveStartTime + duration);
            } else if (curve === 'equalPower' && (!tension || (Math.abs(tension.x - 0.5) < 0.005 && Math.abs(tension.y - 0.707) < 0.005))) {
                const steps = 30;
                const outCurve = new Float32Array(steps);
                const inCurve = new Float32Array(steps);
                
                for (let i = 0; i < steps; i++) {
                    const t = i / (steps - 1);
                    outCurve[i] = Math.cos(t * 0.5 * Math.PI);
                    inCurve[i] = Math.cos((1 - t) * 0.5 * Math.PI);
                }
                
                outGainParam.setValueCurveAtTime(outCurve, effectiveStartTime, duration);
                inGainParam.setValueCurveAtTime(inCurve, effectiveStartTime, duration);
            } else {
                const steps = 30;
                const outCurve = new Float32Array(steps);
                const inCurve = new Float32Array(steps);
                const effTension = tension || (curve === 'exponential' ? { x: 0.5, y: 0.35 } : { x: 0.5, y: 0.707 });

                for (let i = 0; i < steps; i++) {
                    const t = i / (steps - 1);
                    const gains = calculateCrossfadeGains(t, curve, effTension);
                    outCurve[i] = gains.outGain;
                    inCurve[i] = gains.inGain;
                }

                outGainParam.setValueCurveAtTime(outCurve, effectiveStartTime, duration);
                inGainParam.setValueCurveAtTime(inCurve, effectiveStartTime, duration);
            }
        } catch (e) {
            try {
                outGainParam.cancelScheduledValues(effectiveStartTime);
                inGainParam.cancelScheduledValues(effectiveStartTime);
                outGainParam.setValueAtTime(0, effectiveStartTime);
                inGainParam.setValueAtTime(1, effectiveStartTime);
                outGainParam.value = 0;
                inGainParam.value = 1;
            } catch (e2) {}
        }
    }

    public async unlockContext(): Promise<void> {
        await this.resume();
    }

    public isSuspended(): boolean {
        return this.context.state === 'suspended' || (this.context.state as string) === 'interrupted';
    }

    public getFrequencyData(array: any): void {
        this.analyserNode.getByteFrequencyData(array);
    }

    public destroy(): void {
        this.cancelSleepTimer();
        this.deckListeners.forEach((cleanup, idx) => {
            if (cleanup) cleanup();
            this.deckListeners[idx] = null;
        });
        this.deckElements = [null, null];
        try {
            this.deckSources.forEach((src) => {
                if (src) src.disconnect();
            });
            this.deckGains.forEach((g) => g.disconnect());
            this.compressorNode.disconnect();
            this.masterGainNode.disconnect();
            this.analyserNode.disconnect();
        } catch (e) {
            console.warn('WebAudioPipeline destruction warning:', e);
        }
    }
}
