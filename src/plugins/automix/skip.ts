import { openShadow, type Shadow } from './shadow';
import { locateCapture } from './sync';

import type { MusicPlayer } from '@/types/music-player';

/** How long the next song takes to come in after a manual skip or a resume */
const FADE_IN_MS = 3000;
/** How long the skipped song takes to fade out under it */
export const SKIP_OUT_SECONDS = 8;
/** Songs still fading out when another one is skipped are gone this soon */
const HURRY_SECONDS = 1.5;
/** Back to full volume when AutoMix is off */
const OFF_FADE_MS = 200;
const TICK_MS = 250;
const FADE_STEP_MS = 15;
/** Less than this left of a song: it ended on its own, it wasn't skipped */
const NATURAL_END_SECONDS = 1.5;
/** A song change loads the next song this soon after pausing the player */
const PAUSE_BEFORE_LOAD_MS = 30;
/** A pause that lasts this long is the user's */
const PAUSE_CONFIRM_MS = 150;
/** A song AutoMix can't plan a transition for is left this long before its end */
const END_FADE_SECONDS = SKIP_OUT_SECONDS + 1;
/** The copy gets ready this long before that */
const PREPARE_SECONDS = 5;
/** Less than this left to play of a song isn't worth a fade */
const MIN_OUT_SECONDS = 0.5;
/** The copy runs this far ahead of the player; a delay lines it up exactly */
const LEAD_SECONDS = 0.12;
const MAX_DELAY_SECONDS = 0.4;
/** How much of the player's audio is looked for in the copy's */
const MATCH_SECONDS = 0.15;
const MATCH_MIN_SCORE = 0.9;
/** A media element takes a moment to run steadily after a seek */
const SETTLE_MS = 300;
const RECHECK_MS = 3000;
/** The switch from the player to the copy */
const TAKEOVER_SECONDS = 0.008;
/** How long the player is kept going for the switch to be heard first */
const TAKEOVER_WAIT_MS = 25;
/** The song change has to follow the player's stop by then */
const CHANGE_TIMEOUT_MS = 1500;
const PLAYER_PAUSED = 2;

const volumeProperty = Object.getOwnPropertyDescriptor(
  HTMLMediaElement.prototype,
  'volume',
)!;

/** The silent second player of the current song, in step with the real one */
interface SongCopy {
  shadow: Shadow;
  audio: HTMLAudioElement;
  delay: DelayNode;
  gain: GainNode;
  /** Hears the copy before the delay */
  tap: AnalyserNode;
  /** Lined up with the player to the sample */
  aligned: boolean;
  /** Not worth measuring where it is before then */
  measureAt: number;
}

interface SkipHost {
  api: MusicPlayer;
  video: HTMLVideoElement;
  active: () => boolean;
  songTime: () => number;
  songLength: () => number;
  /** The song's end comes without a transition of AutoMix's own */
  endsUnmixed: () => boolean;
  next: () => void;
  /** A transition is playing, and where its own song change is */
  mix: () => { ownChange: boolean; copyPlays: boolean } | null;
  /** The user changed the song during a transition */
  releaseMix: () => void;
}

/**
 * Fades between songs when the user changes them by hand (or when there's no
 * transition planned at a song's end), and fades back in after a pause. The
 * player can only play one song, so the current one is also played, silently,
 * by its Shadow: just before the player stops, that copy takes over and fades
 * out while the player brings the next song in.
 */
export class ManualSkip {
  private context: AudioContext | null = null;
  private source: AudioNode | null = null;
  /** Hears the player */
  private tap: AnalyserNode | null = null;
  /** The player inverted: turned up, it takes the player out exactly */
  private cancel: GainNode | null = null;
  /** The player loads something since it was last paused */
  private loading = false;
  /** The copy has taken over, the song change is on its way */
  private handed: { copy: SongCopy; level: number; timer: number } | null = null;
  private readonly tails = new Set<(seconds: number) => void>();
  private copy: SongCopy | null = null;
  /** What the player had loaded when `copy` was made */
  private copySrc = '';
  private songId: string | null = null;
  private songLength = 0;
  /** The song `fadeAtEnd` has left, so it's only tried once a play */
  private endedFor: string | null = null;
  private lastTime = 0;
  /** Where the song starts on the player's timeline (its own clock is reset before a seek) */
  private songStart = 0;

  /** Volume YouTube Music wants; the element plays at `target * gain` */
  private target: number;
  private gain = 1;
  private fadeTimer: number | undefined;
  /** A song change is coming: have the copy playing and lined up */
  private wanted = false;
  private pauseTimer: number | undefined;
  private readonly timer: number;

  constructor(private readonly host: SkipHost) {
    const { video, api } = host;
    this.target = video.volume;
    this.ownVolume();
    video.addEventListener('emptied', this.follow);
    video.addEventListener('timeupdate', this.onTimeUpdate);
    video.addEventListener('playing', this.onPlaying);
    video.addEventListener('pause', this.onPause);
    this.ownPlayback();
    api.addEventListener('videodatachange', this.follow);
    this.timer = window.setInterval(this.tick, TICK_MS);
    this.follow();
  }

  destroy() {
    const { video, api } = this.host;
    window.clearInterval(this.timer);
    window.clearTimeout(this.pauseTimer);
    this.stopFade();
    video.removeEventListener('emptied', this.follow);
    video.removeEventListener('timeupdate', this.onTimeUpdate);
    video.removeEventListener('playing', this.onPlaying);
    video.removeEventListener('pause', this.onPause);
    api.removeEventListener('videodatachange', this.follow);
    this.dropTails(0.05);
    this.dropHanded(0.05);
    this.dropCopy();
    this.disconnect();
    for (const name of ['volume', 'currentTime', 'pause', 'load']) {
      Reflect.deleteProperty(video, name);
    }
    volumeProperty.set!.call(video, this.target);
  }

  setSource(context: AudioContext, source: AudioNode) {
    if (this.source === source) return;
    this.disconnect();
    this.dropCopy();
    this.context = context;
    this.source = source;
    this.tap = context.createAnalyser();
    this.tap.fftSize = 32768;
    this.cancel = context.createGain();
    this.cancel.gain.value = 0;
    source.connect(this.tap);
    source.connect(this.cancel).connect(context.destination);
  }

  private disconnect() {
    if (this.tap) this.source?.disconnect(this.tap);
    if (this.cancel) this.source?.disconnect(this.cancel);
    this.cancel?.disconnect();
  }

  /**
   * The copy only plays when it's about to be needed: `prepared` tells when
   * it's in step with the player
   */
  prepare(wanted: boolean) {
    this.wanted = wanted;
    this.loadCopy();
    this.syncCopy();
  }

  get prepared() {
    return this.copy?.aligned === true && !this.copy.audio.paused;
  }

  /** AutoMix was turned off: songs just play from here on */
  turnOff() {
    this.wanted = false;
    this.dropTails(0.1);
    this.dropHanded(0.1);
    this.dropCopy();
    if (!this.host.video.paused && !this.host.mix()) this.fadeIn(OFF_FADE_MS);
  }

  /** Something that's fading out: gone at once on a pause */
  addTail(kill: (seconds: number) => void, seconds: number) {
    this.dropTails(HURRY_SECONDS);
    this.tails.add(kill);
    window.setTimeout(() => this.tails.delete(kill), seconds * 1000);
  }

  dropTails(seconds: number) {
    for (const kill of this.tails) kill(seconds);
    this.tails.clear();
  }

  /** A transition is about to take the player's volume over */
  beforeMix() {
    this.dropTails(0.05);
    this.stopFade();
    this.setGain(1);
  }

  /**
   * A transition lets go of the player's volume: carry on from `gain`, or
   * from silence when paused
   */
  takeBack(volume: number, gain: number, fadeMs = 0) {
    this.target = volume;
    this.ownVolume();
    this.stopFade();
    this.setGain(this.host.video.paused ? 0 : gain);
    if (fadeMs && !this.host.video.paused) this.fadeIn(fadeMs);
  }

  /* Player volume ------------------------------------------------------ */

  private ownVolume() {
    const { video } = this.host;
    Object.defineProperty(video, 'volume', {
      configurable: true,
      get: () => this.target,
      set: (volume: number) => {
        // Out of range: let the element throw its own error
        if (!(volume >= 0 && volume <= 1)) volumeProperty.set!.call(video, volume);
        this.target = volume;
        this.setGain(this.gain);
      },
    });
  }

  private setGain(gain: number) {
    this.gain = gain;
    volumeProperty.set!.call(this.host.video, this.target * gain);
  }

  private stopFade() {
    window.clearInterval(this.fadeTimer);
    this.fadeTimer = undefined;
  }

  private fadeIn(ms: number) {
    this.stopFade();
    const from = this.gain;
    const start = performance.now();
    this.fadeTimer = window.setInterval(() => {
      const x = Math.min(1, (performance.now() - start) / ms);
      this.setGain(from + ((1 - from) * x));
      if (x === 1) this.stopFade();
    }, FADE_STEP_MS);
  }

  /** Never leaves the player silent while it plays, whatever got it there */
  private fadeInIfPlaying() {
    const { video } = this.host;
    if (
      this.gain >= 1 ||
      this.fadeTimer !== undefined ||
      this.host.mix() ||
      video.paused ||
      video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
    ) {
      return;
    }
    this.fadeIn(this.host.active() ? FADE_IN_MS : OFF_FADE_MS);
  }

  /* The player's stops --------------------------------------------------- */

  /**
   * Changing the song stops the player within a call, and its events only
   * tell afterwards, when the gap has already been heard. So the calls are
   * caught, for the copy to take over first
   */
  private ownPlayback() {
    const { video } = this.host;
    const { pause, load } = HTMLMediaElement.prototype;
    const time = Object.getOwnPropertyDescriptor(
      HTMLMediaElement.prototype,
      'currentTime',
    )!;
    video.pause = () => {
      if (this.takeOver()) {
        this.loading = false;
        window.setTimeout(() => {
          // Only paused, not stopped to load another song
          if (!this.loading) this.dropHanded(0.01);
        }, PAUSE_BEFORE_LOAD_MS);
      }
      pause.call(video);
    };
    video.load = () => {
      this.takeOver();
      this.loading = true;
      load.call(video);
    };
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time.get!.call(video) as number,
      set: (to: number) => {
        // "Previous" further into a song restarts it, which is a skip as well
        const from = time.get!.call(video) as number;
        const { songStart } = this;
        const restarts =
          to - songStart < 1 && from - songStart > 3 && this.takeOver();
        time.set!.call(video, to);
        if (restarts) {
          this.leaveSong();
          this.lastTime = 0;
        }
      },
    });
  }

  /** Switches from the player to the copy, without a gap or a bump */
  private takeOver() {
    const { video } = this.host;
    const { copy, context, cancel } = this;
    if (
      this.handed ||
      !copy ||
      !context ||
      !cancel ||
      context.state !== 'running' ||
      !this.host.active() ||
      this.host.mix() ||
      video.paused ||
      video.muted ||
      video.seeking ||
      copy.audio.paused ||
      this.gain < 0.01 ||
      this.atNaturalEnd() ||
      this.outSeconds(copy) < MIN_OUT_SECONDS
    ) {
      return false;
    }
    if (!copy.aligned) {
      copy.delay.delayTime.value = Math.min(
        MAX_DELAY_SECONDS,
        Math.max(0, copy.audio.currentTime - video.currentTime),
      );
    }
    const level = this.target * this.gain;
    const now = context.currentTime;
    const done = now + TAKEOVER_SECONDS;
    copy.gain.gain.cancelScheduledValues(now);
    copy.gain.gain.setValueAtTime(0, now);
    copy.gain.gain.linearRampToValueAtTime(level, done);
    // As the same audio comes in, the player's goes out: the sum stays as is
    cancel.gain.cancelScheduledValues(now);
    cancel.gain.setValueAtTime(0, now);
    cancel.gain.linearRampToValueAtTime(-1, done);
    // By then the player has stopped
    cancel.gain.setValueAtTime(0, done + (TAKEOVER_WAIT_MS / 1000) + 0.03);
    this.handed = {
      copy,
      level,
      timer: window.setTimeout(() => this.dropHanded(0.3), CHANGE_TIMEOUT_MS),
    };
    // The audio thread needs a moment to get there, and the player stops as
    // soon as this returns
    const until = performance.now() + TAKEOVER_WAIT_MS;
    while (performance.now() < until);
    return true;
  }

  private dropHanded(seconds: number) {
    const { handed, context } = this;
    if (!handed || !context) return;
    window.clearTimeout(handed.timer);
    this.handed = null;
    this.ramp(handed.copy.gain.gain, 0, seconds);
    // The player has gone on without it: a new one is made when needed
    if (this.copy === handed.copy) this.copy = null;
    window.setTimeout(() => this.unload(handed.copy), (seconds * 1000) + 50);
  }

  private ramp(param: AudioParam, to: number, seconds: number) {
    const now = this.context!.currentTime;
    const { value } = param;
    param.cancelScheduledValues(now);
    param.setValueAtTime(value, now);
    param.linearRampToValueAtTime(to, now + seconds);
  }

  /** How long the copy can play the song out for */
  private outSeconds(copy: SongCopy) {
    const left = this.songLength
      ? this.songLength - this.host.songTime()
      : SKIP_OUT_SECONDS;
    return Math.min(
      SKIP_OUT_SECONDS,
      left - 0.2,
      copy.shadow.ahead(copy.audio.currentTime) - 0.2,
    );
  }

  /* Following the player ----------------------------------------------- */

  private readonly tick = () => {
    this.follow();
    this.loadCopy();
    this.syncCopy();
    this.fadeInIfPlaying();
    this.fadeAtEnd();
  };

  private readonly onTimeUpdate = () => {
    this.follow();
    const { video } = this.host;
    if (video.paused || video.seeking) return;
    this.lastTime = this.host.songTime();
    this.songStart = video.currentTime - this.lastTime;
    // Later on it can already be the next song's (see engine.playingDuration)
    if (!this.songLength) this.songLength = this.host.songLength();
    this.fadeInIfPlaying();
  };

  private readonly onPlaying = () => {
    this.follow();
    this.fadeInIfPlaying();
  };

  private readonly onPause = () => {
    const { video, api } = this.host;
    if (!this.host.active()) return;
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = window.setTimeout(() => {
      if (!video.paused || api.getPlayerState() !== PLAYER_PAUSED) return;
      this.dropHanded(0.01);
      this.copy?.audio.pause();
      this.dropTails(0.1);
    }, PAUSE_CONFIRM_MS);
    if (this.host.mix() || video.ended || this.atNaturalEnd()) return;
    this.stopFade();
    // Silent until it plays again: `play` fires after sound can start
    this.setGain(0);
  };

  private atNaturalEnd() {
    return (
      this.songLength > 0 &&
      this.songLength - this.lastTime < NATURAL_END_SECONDS
    );
  }

  /** `fadeAtEnd` will need the copy in a moment */
  private endIsNear() {
    return (
      this.songLength >= 3 * END_FADE_SECONDS &&
      this.songLength - this.host.songTime() <
        END_FADE_SECONDS + PREPARE_SECONDS &&
      this.host.endsUnmixed()
    );
  }

  /** No transition will come: move on in time for a plain fade */
  private fadeAtEnd() {
    const { video } = this.host;
    if (
      !this.copy?.aligned ||
      this.handed ||
      this.songLength < 3 * END_FADE_SECONDS ||
      this.songLength - this.host.songTime() > END_FADE_SECONDS ||
      this.endedFor === this.songId ||
      video.paused ||
      video.seeking ||
      this.host.mix() ||
      !this.host.endsUnmixed() ||
      this.outSeconds(this.copy) < 3
    ) {
      return;
    }
    this.endedFor = this.songId;
    this.host.next();
  }

  readonly follow = () => {
    let id: string | undefined;
    try {
      id = this.host.api.getVideoData()?.video_id;
    } catch {
      return;
    }
    if (!id || id === this.songId) return;
    const first = this.songId === null;
    const mix = this.host.mix();
    if (first || mix?.ownChange || !this.host.active()) {
      this.dropHanded(0.05);
      this.dropCopy();
    } else {
      if (mix) this.host.releaseMix();
      this.leaveSong(Boolean(mix));
    }
    this.songId = id;
    this.endedFor = null;
    this.songLength = 0;
    this.lastTime = 0;
    this.loadCopy();
  };

  /** The player has just left a song: play it out from our copy */
  private leaveSong(afterMix = false) {
    const { handed } = this;
    if (!handed && this.atNaturalEnd()) {
      // On its own, and maybe into the next song on the same timeline
      this.loadCopy();
      return;
    }
    this.stopFade();
    this.setGain(0);
    if (handed) {
      window.clearTimeout(handed.timer);
      this.handed = null;
      this.copy = null;
      this.playOut(handed.copy);
    } else {
      // After a transition the user left, what fades out is the old song
      if (!afterMix) this.dropTails(HURRY_SECONDS);
      this.loadCopy();
    }
  }

  private playOut(copy: SongCopy) {
    const seconds = Math.max(0.05, this.outSeconds(copy));
    this.ramp(copy.gain.gain, 0, seconds);
    const done = () => this.unload(copy);
    let ending = window.setTimeout(done, (seconds * 1000) + 100);
    this.addTail((sooner) => {
      this.ramp(copy.gain.gain, 0, sooner);
      window.clearTimeout(ending);
      ending = window.setTimeout(done, (sooner * 1000) + 100);
    }, seconds);
  }

  /* The silent copy ---------------------------------------------------- */

  private unload(copy: SongCopy) {
    copy.shadow.unload();
    copy.delay.disconnect();
    copy.gain.disconnect();
  }

  private dropCopy() {
    if (this.copy) this.unload(this.copy);
    this.copy = null;
  }

  /** Only there while it's about to be needed: it costs a second decoder */
  private loadCopy() {
    const { context } = this;
    const { video } = this.host;
    if (this.handed) return;
    const needed =
      this.host.active() && (this.wanted || this.endIsNear()) && !video.paused;
    if (this.copy && (!needed || this.copySrc !== video.src)) this.dropCopy();
    if (!needed || this.copy || !context) return;
    const shadow = openShadow(video);
    if (!shadow) return;
    const { audio } = shadow;
    const source = context.createMediaElementSource(audio);
    const delay = context.createDelay(MAX_DELAY_SECONDS);
    const gain = context.createGain();
    const tap = context.createAnalyser();
    gain.gain.value = 0;
    tap.fftSize = 32768;
    source.connect(tap);
    source.connect(delay).connect(gain).connect(context.destination);
    this.copySrc = video.src;
    this.copy = { shadow, audio, delay, gain, tap, aligned: false, measureAt: 0 };
  }

  /** Keeps the copy going a little ahead of the player, and measures by how much */
  private syncCopy() {
    const { video } = this.host;
    const { copy } = this;
    if (!copy || this.handed) return;
    const { audio } = copy;
    // The player only follows AutoMix's own copy then, and isn't heard
    if (video.paused || this.host.mix()?.copyPlays) {
      if (!audio.paused) audio.pause();
      copy.aligned = false;
      return;
    }
    if (video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      copy.aligned = false;
      return;
    }
    const now = performance.now();
    const ahead = audio.currentTime - video.currentTime;
    if (audio.paused || Math.abs(ahead - LEAD_SECONDS) > 0.1) {
      copy.aligned = false;
      if (now < copy.measureAt) return;
      const start = video.currentTime + LEAD_SECONDS;
      if (copy.shadow.ahead(start) < MIN_OUT_SECONDS) return;
      audio.playbackRate = video.playbackRate;
      audio.currentTime = start;
      audio.play().catch(() => {});
      copy.measureAt = now + SETTLE_MS;
      return;
    }
    if (audio.playbackRate !== video.playbackRate) {
      audio.playbackRate = video.playbackRate;
      copy.aligned = false;
      copy.measureAt = now + SETTLE_MS;
    }
    if (now < copy.measureAt) return;
    const delay = this.measure(copy);
    if (delay === null) return;
    // Only believed when two in a row agree
    copy.aligned =
      Math.abs(delay - copy.delay.delayTime.value) <
      1.5 / this.context!.sampleRate;
    if (copy.aligned) copy.measureAt = now + RECHECK_MS;
    else copy.delay.delayTime.value = delay;
  }

  /** How far the copy's audio is ahead of the player's, read from both */
  private measure(copy: SongCopy) {
    const { context, tap } = this;
    if (!context || !tap) return null;
    const player = new Float32Array(tap.fftSize);
    const ours = new Float32Array(copy.tap.fftSize);
    tap.getFloatTimeDomainData(player);
    copy.tap.getFloatTimeDomainData(ours);
    const { sampleRate } = context;
    const needle = player.subarray(
      player.length - Math.round(MATCH_SECONDS * sampleRate),
    );
    let power = 0;
    for (const value of needle) power += value * value;
    if (power / needle.length < 1e-7) return null;
    const hay = new AudioBuffer({
      length: ours.length,
      numberOfChannels: 1,
      sampleRate,
    });
    hay.copyToChannel(ours, 0);
    const latest = (ours.length - needle.length) / sampleRate;
    const found = locateCapture(needle, hay, latest - MAX_DELAY_SECONDS, latest);
    return found && found.score > MATCH_MIN_SCORE ? latest - found.time : null;
  }
}
