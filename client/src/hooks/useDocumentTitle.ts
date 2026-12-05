import { useEffect } from 'react';
import { usePlayerStore } from '../store/playerStore';

export function useDocumentTitle() {
  const currentTrack = usePlayerStore(s => s.queue[s.currentIndex]);
  const isPlaying = usePlayerStore(s => s.isPlaying);

  useEffect(() => {
    if (currentTrack && isPlaying) {
      document.title = `${currentTrack.title} - ${currentTrack.artist}`;
    } else {
      document.title = 'Holad';
    }
  }, [currentTrack, isPlaying]);
}
