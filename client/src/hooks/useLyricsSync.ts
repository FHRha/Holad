/* eslint-disable react-hooks/exhaustive-deps */
import { useState, useEffect, useRef } from 'react';
import { getLyrics, getLyricsBySongId } from '../api/subsonic';
import { parseLRC, injectInterludes } from '../utils/lyrics';
import type { LyricLine } from '../utils/lyrics';
import { usePlayerStore, type Track } from '../store/playerStore';
import { useAudioStore } from '../store/audioStore';
import { getAudioEngine } from '../audio/AudioEngine';
import type { AudioState } from '../audio/types';
import { subscribeWindowVisibility, getIsWindowVisible } from './useWindowVisibility';
import { useHoladStore } from '../store/holadStore';

export function useLyricsSync(currentTrack: Track | undefined, _audioElement: HTMLAudioElement | null, isActive: boolean) {
  const [lyricsText, setLyricsText] = useState<string | null>(null);
  const [lrcLines, setLrcLines] = useState<LyricLine[]>([]);
  const [loadingLyrics, setLoadingLyrics] = useState(false);
  const [isUserScrolled, setIsUserScrolled] = useState(false);
  const [activeLyricIndex, setActiveLyricIndex] = useState(-1);
  
  const isAutoScrolling = useRef(false);
  const autoScrollTimeoutRef = useRef<number | null>(null);
  const lyricsContainerRef = useRef<HTMLDivElement>(null);

  // Fetch lyrics when track changes
  useEffect(() => {
    let cancelled = false;
    if (currentTrack) {
      // oxlint-disable-next-line
      setLoadingLyrics(true);
      setLyricsText(null);
      setLrcLines([]);
      activeLyricIndexRef.current = -1;
      setActiveLyricIndex(-1);
      
      getLyricsBySongId(currentTrack.id).then(structuredLine => {
        if (cancelled) return;
        if (structuredLine && structuredLine.length > 0) {
          const firstLine = structuredLine[0];
          const hasTime = firstLine.start !== undefined || firstLine.offset !== undefined || firstLine.time !== undefined;
          
          if (hasTime) {
            const parsed = structuredLine.map((l: any) => {
              const val = Number(l.start ?? l.offset ?? l.time ?? 0);
              return {
                time: val / 1000,
                text: l.value || l.text || ''
              };
            });
            setLrcLines(injectInterludes(parsed.sort((a: any, b: any) => a.time - b.time)));
          } else {
            const text = structuredLine.map((l: any) => l.value || l.text || '').join('\n');
            setLyricsText(text);
          }
          setLoadingLyrics(false);
        } else {
          // oxlint-disable-next-line
          getLyrics(currentTrack.artist, currentTrack.title).then(lyric => {
            if (cancelled) return;
            if (lyric) {
              const parsedLrc = parseLRC(lyric);
              if (parsedLrc.length > 0) {
                setLrcLines(parsedLrc);
              } else {
                setLyricsText(lyric);
              }
            }
            setLoadingLyrics(false);
          }).catch(() => {
            if (!cancelled) setLoadingLyrics(false);
          });
        }
      }).catch(() => {
        if (!cancelled) setLoadingLyrics(false);
      });
    }
    setIsUserScrolled(false);
    return () => {
      cancelled = true;
    };
  }, [currentTrack?.id]);

  const isUserScrolledRef = useRef(false);
  const userScrollTimeoutRef = useRef<number | null>(null);
  const activeLyricIndexRef = useRef(-1);

  const handleUserScroll = () => {
    if (isAutoScrolling.current) {
      // Programmatic auto-scroll is in progress; ignore the resulting scroll events
      return;
    }
    setIsUserScrolled(true);
    isUserScrolledRef.current = true;
    
    if (userScrollTimeoutRef.current) clearTimeout(userScrollTimeoutRef.current);
    
    userScrollTimeoutRef.current = setTimeout(() => {
      setIsUserScrolled(false);
      isUserScrolledRef.current = false;
      
      if (lyricsContainerRef.current) {
        const targetIndex = Math.max(0, activeLyricIndexRef.current);
        const activeElement = lyricsContainerRef.current.children[targetIndex] as HTMLElement;
        if (activeElement) {
          scrollToActiveElement(activeElement);
        }
      }
    }, 4000) as unknown as number;
  };

  const scrollToActiveElement = (activeElement: HTMLElement) => {
    isAutoScrolling.current = true;
    if (autoScrollTimeoutRef.current) clearTimeout(autoScrollTimeoutRef.current);
    
    if (lyricsContainerRef.current) {
      const container = (lyricsContainerRef.current.closest('.overflow-y-auto') || lyricsContainerRef.current.parentElement) as HTMLElement | null;
      if (container) {
        const containerRect = container.getBoundingClientRect();
        const elementRect = activeElement.getBoundingClientRect();
        const targetScroll = container.scrollTop + (elementRect.top - containerRect.top) - (containerRect.height / 2) + (elementRect.height / 2);
        
        container.scrollTo({
          top: Math.round(targetScroll),
          behavior: 'smooth'
        });
      }
    }
    
    autoScrollTimeoutRef.current = setTimeout(() => {
      isAutoScrolling.current = false;
    }, 800) as unknown as number;
  };

  // Karaoke Loop
  useEffect(() => {
    if (lrcLines.length === 0 || !isActive) return;
    
    let rafId: number | null = null;
    // oxlint-disable-next-line
    let lastActiveIndex = activeLyricIndexRef.current;

    const isPlaying = () => {
      const engine = getAudioEngine();
      return usePlayerStore.getState().isPlaying || (engine ? engine.getState() === 'playing' : false);
    };

    const updateCurrentLyric = () => {
      if (!isPlaying() || !getIsWindowVisible()) {
        rafId = null;
        return;
      }

      const audioStore = useAudioStore.getState();
      const duration = currentTrack?.duration || 1;
      let currentTime = (audioStore.progress / 100) * duration;
      const engine = getAudioEngine();
      const holadState = useHoladStore.getState();
      const isLocalActive = !holadState.roomId || holadState.activeDeviceId === holadState.deviceId;
      if (isLocalActive && engine) {
        const engTime = engine.getCurrentTime();
        if (typeof engTime === 'number' && !isNaN(engTime) && engTime >= 0) {
          currentTime = engTime;
        }
      }

      let newIndex = -1;
      for (let i = 0; i < lrcLines.length; i++) {
        if (currentTime >= lrcLines[i].time) {
          newIndex = i;
        } else {
          break;
        }
      }

      if (newIndex >= 0 && lrcLines[newIndex].isInterlude) {
        const line = lrcLines[newIndex];
        const nextLine = lrcLines[newIndex + 1];
        if (nextLine && lyricsContainerRef.current) {
          const progress = Math.max(0, Math.min(1, (currentTime - line.time) / (nextLine.time - line.time)));
          lyricsContainerRef.current.style.setProperty('--interlude-progress', progress.toString());
        }
      }

      if (newIndex !== lastActiveIndex) {
        lastActiveIndex = newIndex;
        activeLyricIndexRef.current = newIndex;
        setActiveLyricIndex(newIndex);
        
        if (lyricsContainerRef.current) {
          const targetIndex = Math.max(0, newIndex);
          const activeElement = lyricsContainerRef.current.children[targetIndex] as HTMLElement;
          
          const classesToRemove = [
            'text-primary',
            'text-secondary/70',
            'text-secondary/50',
            'text-white/40',
            'text-white/30',
            'text-white/60',
            'text-white/80',
            'hover:text-secondary',
            'hover:text-white/50',
            'hover:text-foreground/50',
            'text-primary/40',
            'text-primary/70',
            'scale-105',
            'scale-110',
            'drop-shadow-[0_0_15px_rgba(var(--color-primary-rgb),0.5)]',
            '[text-shadow:0_0_15px_rgba(var(--color-primary-rgb),0.5)]'
          ];
          
          // Direct DOM manipulation for lyric classes
          Array.from(lyricsContainerRef.current.children).forEach((child, idx) => {
            const isSectionHeader = child.textContent?.trim().startsWith('[') || child.textContent?.trim().startsWith('(');
            child.classList.remove(...classesToRemove);
            
            if (idx === newIndex && newIndex >= 0) {
              child.classList.add('text-primary', 'scale-105', '[text-shadow:0_0_15px_rgba(var(--color-primary-rgb),0.5)]');
            } else if (idx < newIndex) {
              if (isSectionHeader) {
                child.classList.add('text-primary/40');
              } else {
                child.classList.add('text-secondary/70');
              }
            } else {
              if (isSectionHeader) {
                child.classList.add('text-primary/70');
              } else {
                child.classList.add('text-secondary/50', 'hover:text-secondary');
              }
            }
          });

          if (activeElement && !isUserScrolledRef.current && newIndex >= 0) {
            scrollToActiveElement(activeElement);
          }
        }
      }
      rafId = requestAnimationFrame(updateCurrentLyric);
    };
    
    if (isPlaying() && getIsWindowVisible()) {
      rafId = requestAnimationFrame(updateCurrentLyric);
    }

    const unsub = usePlayerStore.subscribe((state, prevState) => {
      const playing = state.isPlaying || (getAudioEngine()?.getState() === 'playing');
      const prevPlaying = prevState.isPlaying;
      if (playing && !prevPlaying) {
        if (!rafId && getIsWindowVisible()) {
          rafId = requestAnimationFrame(updateCurrentLyric);
        }
      } else if (!playing && prevPlaying) {
        if (rafId && (!getAudioEngine() || getAudioEngine().getState() !== 'playing')) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      }
    });

    const engine = getAudioEngine();
    const handleEngineState = (state: AudioState) => {
      const playing = state === 'playing' || usePlayerStore.getState().isPlaying;
      if (playing) {
        if (!rafId && getIsWindowVisible()) {
          rafId = requestAnimationFrame(updateCurrentLyric);
        }
      } else {
        if (rafId && !usePlayerStore.getState().isPlaying) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      }
    };
    const onEnginePlay = () => handleEngineState('playing');
    const onEnginePause = () => handleEngineState('paused');

    engine?.on('statechange', handleEngineState);
    engine?.on('playing', onEnginePlay);
    engine?.on('play', onEnginePlay);
    engine?.on('pause', onEnginePause);

    const unsubVis = subscribeWindowVisibility((visible) => {
      if (visible && isPlaying()) {
        if (!rafId) {
          rafId = requestAnimationFrame(updateCurrentLyric);
        }
      } else if (!visible && rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    });

    return () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      unsub();
      unsubVis();
      engine?.off('statechange', handleEngineState);
      engine?.off('playing', onEnginePlay);
      engine?.off('play', onEnginePlay);
      engine?.off('pause', onEnginePause);
    };
  }, [lrcLines, isActive]);

  // Jump to current active line when switching back to lyrics tab
  useEffect(() => {
    if (isActive && lyricsContainerRef.current && lrcLines.length > 0) {
      // oxlint-disable-next-line
      const targetIndex = Math.max(0, activeLyricIndexRef.current);
      const activeElement = lyricsContainerRef.current.children[targetIndex] as HTMLElement;
      if (activeElement && !isUserScrolledRef.current) {
        scrollToActiveElement(activeElement);
      }
    }
  }, [isActive, lrcLines.length]);

  // Observe resize to keep active lyric centered on container layout shifts
  useEffect(() => {
    if (!lyricsContainerRef.current) return;
    const observer = new ResizeObserver(() => {
      if (isActive && lyricsContainerRef.current && lrcLines.length > 0 && !isUserScrolledRef.current && activeLyricIndexRef.current >= 0) {
        const activeElement = lyricsContainerRef.current.children[activeLyricIndexRef.current] as HTMLElement;
        if (activeElement) {
          const container = (lyricsContainerRef.current.closest('.overflow-y-auto') || lyricsContainerRef.current.parentElement) as HTMLElement | null;
          if (container) {
            const containerRect = container.getBoundingClientRect();
            const elementRect = activeElement.getBoundingClientRect();
            const targetScroll = container.scrollTop + (elementRect.top - containerRect.top) - (containerRect.height / 2) + (elementRect.height / 2);
            container.scrollTo({
              top: Math.round(targetScroll),
              behavior: 'auto'
            });
          }
        }
      }
    });
    observer.observe(lyricsContainerRef.current);
    return () => observer.disconnect();
  }, [isActive, lrcLines.length]);

  const forceSync = () => {
    setIsUserScrolled(false);
    isUserScrolledRef.current = false;
    if (userScrollTimeoutRef.current) clearTimeout(userScrollTimeoutRef.current);

    if (lyricsContainerRef.current) {
      const targetIndex = Math.max(0, activeLyricIndexRef.current);
      const activeElement = lyricsContainerRef.current.children[targetIndex] as HTMLElement;
      if (activeElement) {
        scrollToActiveElement(activeElement);
      }
    }
  };

  const handleLyricClick = (time: number) => {
    if (currentTrack) {
      const engine = getAudioEngine();
      if (engine) engine.seek(time);
      setIsUserScrolled(false);
    }
  };

  return {
    lyricsText,
    lrcLines,
    loadingLyrics,
    activeLyricIndex,
    activeLyricIndexRef,
    isUserScrolled,
    lyricsContainerRef,
    handleUserScroll,
    handleLyricClick,
    forceSync,
    setIsUserScrolled
  };
}
