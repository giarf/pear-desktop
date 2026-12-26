/**
 * A second, silent player of what the page's player is playing, for when a
 * song has to fade out after the player has left it and there's no time (or
 * no way) to download it. The compressed audio the player appends to its own
 * buffer is noted down, a few MB at most; only when a Shadow is opened does
 * anything play.
 */

interface Segment {
  data: Uint8Array<ArrayBuffer>;
  timestampOffset: number;
  windowStart: number;
  windowEnd: number;
}
type Op = Segment | { type: string } | 'abort';

/** Most compressed audio kept per song: several minutes */
const MAX_BYTES = 6 * 1024 * 1024;

const createObjectURL = URL.createObjectURL.bind(URL);
const { addSourceBuffer } = MediaSource.prototype;
const { appendBuffer, abort, changeType } = SourceBuffer.prototype;

const startsWith = (data: Uint8Array, at: number, bytes: number[]) =>
  bytes.every((byte, i) => data[at + i] === byte);
/** The start of a file: a WebM header, or an MP4 "ftyp" box */
const isHeader = (data: Uint8Array) =>
  startsWith(data, 0, [0x1a, 0x45, 0xdf, 0xa3]) ||
  startsWith(data, 4, [0x66, 0x74, 0x79, 0x70]);
/** Where playing can start: a WebM cluster, or an MP4 "moof" box */
const isEntry = (data: Uint8Array) =>
  startsWith(data, 0, [0x1f, 0x43, 0xb6, 0x75]) ||
  startsWith(data, 4, [0x6d, 0x6f, 0x6f, 0x66]);

const CLUSTER = [0x1f, 0x43, 0xb6, 0x75];

/** Where a WebM cluster starts in the song (seconds), null if it isn't one */
const clusterTime = (data: Uint8Array, at: number) => {
  if (!startsWith(data, at, CLUSTER) || at + 24 > data.length) return null;
  // Its size (1-8 bytes, told by the leading zeros), then its timecode
  let i = at + 4 + Math.clz32(data[at + 4]) - 24 + 1;
  if (data[i] !== 0xe7) return null;
  const length = data[i + 1] & 0x7f;
  if (length < 1 || length > 6) return null;
  let time = 0;
  for (const end = (i += 2) + length; i < end; i++) time = (time * 256) + data[i];
  return time / 1000;
};

/** What the player has appended to one audio buffer */
class Feed {
  /** The file's header, up to its first audio */
  private header: Segment[] = [];
  private inHeader = false;
  private ops: Op[] = [];
  private bytes = 0;
  private readonly open = new Set<Shadow>();

  constructor(private type: string) {}

  push(op: Op) {
    for (const shadow of this.open) shadow.push(op);
    if (op !== 'abort' && 'type' in op) {
      this.type = op.type;
      this.header = [];
      this.ops = [];
      this.bytes = 0;
      return;
    }
    if (op !== 'abort') {
      if (isHeader(op.data)) {
        this.header = [];
        this.inHeader = true;
      } else if (isEntry(op.data)) {
        this.inHeader = false;
      }
      if (this.inHeader) {
        this.header.push(op);
        return;
      }
      this.bytes += op.data.length;
    }
    this.ops.push(op);
    if (this.bytes > MAX_BYTES) this.trim();
  }

  /** Lets go of the oldest audio, up to a point playing can start from */
  private trim() {
    let { bytes } = this;
    for (let i = 0; i < this.ops.length; i++) {
      const op = this.ops[i];
      if (op === 'abort' || 'type' in op) continue;
      if (bytes <= MAX_BYTES / 2 && isEntry(op.data)) {
        this.ops = this.ops.slice(i);
        this.bytes = bytes;
        return;
      }
      bytes -= op.data.length;
    }
  }

  /**
   * The audio from the cluster playing at `from` on, up to `to` (both on the
   * player's timeline), as a file of its own. WebM only
   */
  excerpt(from: number, to: number) {
    const clusters = new Map<number, Uint8Array[]>();
    let current: Uint8Array[] | null = null;
    for (const op of this.ops) {
      if (op === 'abort' || 'type' in op) {
        current = null;
        continue;
      }
      let start = 0;
      for (let i = op.data.indexOf(CLUSTER[0]); i >= 0; i = op.data.indexOf(CLUSTER[0], i + 1)) {
        const time = clusterTime(op.data, i);
        if (time === null) continue;
        if (i > start) current?.push(op.data.subarray(start, i));
        // Appended again after a seek: the newest one counts
        current = [];
        clusters.set(time + op.timestampOffset, current);
        start = i;
      }
      current?.push(op.data.subarray(start));
    }
    const times = [...clusters.keys()].sort((a, b) => a - b);
    const first = times.filter((time) => time <= from).pop();
    if (first === undefined || this.header.length === 0) return null;
    const parts = [
      ...this.header.map(({ data }) => data),
      ...times
        .filter((time) => time >= first && time < to)
        .flatMap((time) => clusters.get(time)!),
    ];
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return { bytes, start: first };
  }

  play() {
    const shadow = new Shadow(this.type, [...this.header, ...this.ops], () =>
      this.open.delete(shadow),
    );
    this.open.add(shadow);
    return shadow;
  }
}

export class Shadow {
  readonly audio = new Audio();
  private readonly media = new MediaSource();
  private readonly url = createObjectURL(this.media);
  private buffer: SourceBuffer | null = null;
  private dead = false;

  constructor(
    type: string,
    private readonly ops: Op[],
    private readonly onUnload: () => void,
  ) {
    this.media.addEventListener(
      'sourceopen',
      () => {
        if (this.dead) return;
        this.buffer = addSourceBuffer.call(this.media, type);
        this.buffer.addEventListener('updateend', this.pump);
        this.pump();
      },
      { once: true },
    );
    this.audio.preload = 'auto';
    this.audio.src = this.url;
  }

  push(op: Op) {
    if (this.dead) return;
    this.ops.push(op);
    this.pump();
  }

  /** Seconds that can be played from `time` on without a break */
  ahead(time: number) {
    const { buffered } = this.audio;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= time && buffered.end(i) > time) {
        return buffered.end(i) - time;
      }
    }
    return 0;
  }

  unload() {
    if (this.dead) return;
    this.dead = true;
    this.ops.length = 0;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    URL.revokeObjectURL(this.url);
    this.onUnload();
  }

  private readonly pump = () => {
    const { buffer, ops } = this;
    while (buffer && ops.length > 0 && !buffer.updating && !this.dead) {
      const op = ops[0];
      try {
        if (op === 'abort') abort.call(buffer);
        else if ('type' in op) changeType.call(buffer, op.type);
        else {
          if (buffer.timestampOffset !== op.timestampOffset) {
            buffer.timestampOffset = op.timestampOffset;
          }
          // In this order the window is never empty
          buffer.appendWindowStart = 0;
          buffer.appendWindowEnd = op.windowEnd;
          buffer.appendWindowStart = op.windowStart;
          appendBuffer.call(buffer, op.data);
        }
        ops.shift();
      } catch (error) {
        console.warn('[AutoMix] could not follow the player', error);
        this.unload();
        return;
      }
    }
  };
}

const mediaByUrl = new Map<string, WeakRef<MediaSource>>();
const feedOf = new WeakMap<MediaSource, Feed>();
const feedOfBuffer = new WeakMap<SourceBuffer, Feed>();
let watching = false;

/**
 * What `video` has buffered from where it is now, decoded: however long the
 * song, only this much of it. `start` is on the player's timeline
 */
export const decodeBuffered = async (
  video: HTMLMediaElement,
  sampleRate: number,
) => {
  const media = mediaByUrl.get(video.src)?.deref();
  const feed = media && feedOf.get(media);
  const now = video.currentTime;
  const { buffered } = video;
  let end = 0;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= now && buffered.end(i) > now) end = buffered.end(i);
  }
  const excerpt = feed?.excerpt(now, end);
  if (!excerpt) return null;
  const buffer = await new OfflineAudioContext(2, 1, sampleRate).decodeAudioData(
    excerpt.bytes.buffer,
  );
  // The video track may be buffered less far; a hole would make it shorter
  if (excerpt.start + buffer.duration < end - 1) return null;
  return { buffer, start: excerpt.start };
};

/** A silent player of what `video` plays, if that can be followed */
export const openShadow = (video: HTMLMediaElement) => {
  const media = mediaByUrl.get(video.src)?.deref();
  return media && feedOf.get(media)?.play();
};

/** Starts following the page's player; has to run before it loads a song */
export const watchPlayer = () => {
  if (watching) return;
  watching = true;

  URL.createObjectURL = (object: Blob | MediaSource) => {
    const url = createObjectURL(object);
    if (object instanceof MediaSource) {
      for (const [old, media] of mediaByUrl) {
        if (!media.deref()) mediaByUrl.delete(old);
      }
      mediaByUrl.set(url, new WeakRef(object));
    }
    return url;
  };

  MediaSource.prototype.addSourceBuffer = function (type) {
    const buffer = addSourceBuffer.call(this, type);
    if (type.startsWith('audio/')) {
      const feed = new Feed(type);
      feedOf.set(this, feed);
      feedOfBuffer.set(buffer, feed);
    }
    return buffer;
  };

  SourceBuffer.prototype.appendBuffer = function (data) {
    const { timestampOffset, appendWindowStart, appendWindowEnd } = this;
    appendBuffer.call(this, data);
    const feed = feedOfBuffer.get(this);
    if (!feed) return;
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    feed.push({
      data: view.slice(),
      timestampOffset,
      windowStart: appendWindowStart,
      windowEnd: appendWindowEnd,
    });
  };

  SourceBuffer.prototype.abort = function () {
    abort.call(this);
    feedOfBuffer.get(this)?.push('abort');
  };

  SourceBuffer.prototype.changeType = function (type) {
    changeType.call(this, type);
    feedOfBuffer.get(this)?.push({ type });
  };
};
