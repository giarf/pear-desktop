/** What the web app's player object has that song changes go through */
interface PlayerControls {
  loadVideoByPlayerVars: (vars: { video_id?: string } | null) => unknown;
  stopVideo: () => unknown;
  seekTo: (seconds: number, ...rest: unknown[]) => unknown;
}

export interface GateHost {
  /**
   * The app wants another song (null: the playing one from its start).
   * True when `run`, which does it, has been kept for later
   */
  hold: (videoId: string | null, run: () => void) => boolean;
  /** Whether `hold` would keep a change now */
  holds: () => boolean;
}

/** For gapless accounts the app stops the player right before a song change */
const STOP_GRACE_MS = 50;

/**
 * Every song change (the queue, lists, search, next / previous, media keys)
 * ends in one call from the web app to its player, once the queue is already
 * updated. Keeping that call back leaves the current song playing for as
 * long as it takes to get a transition ready, with nothing else changed.
 */
export class ChangeGate {
  private controls: PlayerControls | null = null;
  private readonly undo: (() => void)[] = [];
  private stopTimer: number | undefined;

  constructor(private readonly host: GateHost) {}

  /** The app can set its player object up anew, so this is called regularly */
  attach() {
    const controls = document.querySelector<
      HTMLElement & { queue?: { playerApi?: PlayerControls } }
    >('#queue')?.queue?.playerApi;
    if (
      !controls?.loadVideoByPlayerVars ||
      (this.controls === controls && controls.loadVideoByPlayerVars === this.load)
    ) {
      return;
    }
    this.detach();
    this.controls = controls;
    const original = {
      load: controls.loadVideoByPlayerVars,
      stop: controls.stopVideo,
      seek: controls.seekTo,
    };

    this.load = (vars) => {
      const stopped = this.stopTimer !== undefined;
      window.clearTimeout(this.stopTimer);
      this.stopTimer = undefined;
      const run = () => original.load.call(controls, vars);
      if (vars?.video_id && this.host.hold(vars.video_id, run)) return undefined;
      if (stopped) original.stop.call(controls);
      return run();
    };
    const stop = () => {
      if (!this.host.holds()) return original.stop.call(controls);
      window.clearTimeout(this.stopTimer);
      this.stopTimer = window.setTimeout(() => {
        this.stopTimer = undefined;
        original.stop.call(controls);
      }, STOP_GRACE_MS);
      return undefined;
    };
    const seek = (seconds: number, ...rest: unknown[]) => {
      const run = () => original.seek.call(controls, seconds, ...rest);
      return seconds === 0 && this.host.hold(null, run) ? undefined : run();
    };

    controls.loadVideoByPlayerVars = this.load;
    controls.stopVideo = stop;
    controls.seekTo = seek;
    this.undo.push(() => {
      if (controls.loadVideoByPlayerVars === this.load) {
        controls.loadVideoByPlayerVars = original.load;
      }
      if (controls.stopVideo === stop) controls.stopVideo = original.stop;
      if (controls.seekTo === seek) controls.seekTo = original.seek;
    });
  }

  detach() {
    for (const undo of this.undo.splice(0)) undo();
    this.controls = null;
  }

  private load: PlayerControls['loadVideoByPlayerVars'] | null = null;
}
