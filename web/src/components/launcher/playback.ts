export interface Track { id: string; title: string; duration: number }
interface State extends Track {
  position: number;
  speed: number;
  status: 'loading' | 'playing' | 'paused' | 'failed';
}

/** One audio element per library, independent of the filtered rows. */
export class Playback {
  private listeners = new Set<() => void>();
  private media?: HTMLAudioElement;
  private speed = 1;
  private generation = 0;
  private state: State | null = null;
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  constructor(private resolve: (id: string) => Promise<string>, private create = (url: string) => new Audio(url)) {}
  private publish(next: State | null) {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
  close = () => {
    this.generation++;
    const audio = this.media;
    this.media = undefined;
    if (audio) {
      audio.onpause = audio.onplaying = audio.onerror = audio.ontimeupdate = audio.ondurationchange = audio.onended = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    this.publish(null);
  };
  rate = () => this.speed;
  setSpeed(speed: number) {
    this.speed = speed;
    if (this.media) this.media.playbackRate = speed;
    this.publish(this.state ? { ...this.state, speed } : null);
  }
  seek(position: number) {
    if (!this.state) return;
    if (this.media) this.media.currentTime = position;
    this.publish({ ...this.state, position });
  }
  async toggle(track: Track, start?: number) {
    const current = this.state;
    const same = current?.id === track.id;
    if (same && start === undefined) {
      if (current.status === 'loading') return this.close();
      if (current.status === 'playing') {
        this.media?.pause();
        this.publish({ ...current, status: 'paused' });
        return;
      }
    }
    const speed = this.speed;
    const position = start ?? (same ? current.position : 0);
    if (!same || current.status === 'failed' || !this.media) this.close();
    const ticket = ++this.generation;
    this.publish({ ...track, speed, position, status: 'loading' });
    const fail = () => {
      if (ticket === this.generation && this.state) this.publish({ ...this.state, status: 'failed' });
    };
    try {
      if (!this.media) {
        const url = await this.resolve(track.id);
        if (ticket !== this.generation) return;
        this.media = this.create(url);
      }
      const audio = this.media;
      const sync = () => {
        if (ticket !== this.generation || !this.state || this.state.status === 'failed') return;
        this.publish({ ...this.state, position: audio.currentTime,
          duration: Number.isFinite(audio.duration) ? audio.duration : track.duration,
          status: audio.paused ? 'paused' : 'playing' });
      };
      audio.onplaying = audio.onpause = audio.onended = audio.ontimeupdate = audio.ondurationchange = sync;
      audio.onerror = fail;
      audio.playbackRate = this.state?.speed ?? speed;
      const target = audio.ended && start === undefined ? 0 : this.state?.position ?? position;
      if (audio.currentTime !== target) audio.currentTime = target;
      await audio.play();
      sync();
    } catch (error) {
      // Pausing before play() resolves rejects the promise even for valid audio.
      if (error instanceof Error && error.name === 'AbortError' && this.media?.paused) return;
      fail();
    }
  }
}
