import { EventEmitter } from 'node:events';
import { open, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const CHUNK_SIZE = 64 * 1024;
/** A "line" longer than this is not a log line; drop the buffer rather than grow forever. */
const MAX_CARRY_BYTES = 1024 * 1024;

export interface LogTailerOptions {
  /** How often to stat the file. */
  pollMs?: number;
  /** Read the file from byte 0 instead of starting at its current end. */
  fromStart?: boolean;
}

/**
 * Follows an append-only log file and emits complete lines.
 *
 * Uses stat polling rather than `fs.watch`: inotify events are unreliable across Docker bind
 * mounts and overlayfs, which is exactly where this runs. One stat per second is free.
 *
 * Rotation is handled two ways, because nginx logrotate is configured both ways in the wild:
 *   - rename + reopen (new inode)  -> read the new file from the start
 *   - copytruncate (size shrinks)  -> reset the offset to 0
 *
 * Emits: `line` (string), `error` (Error), `rotate` (void), `missing` (path).
 */
export class LogTailer extends EventEmitter {
  private readonly pollMs: number;
  private readonly fromStart: boolean;
  private timer: NodeJS.Timeout | null = null;
  private position = 0;
  private inode: number | null = null;
  private decoder = new StringDecoder('utf8');
  private carry = '';
  private reading = false;
  private missingReported = false;
  private stopped = false;
  /**
   * True until the first stat decides where to start reading. Skipping to EOF is only correct
   * for a log that already existed when we attached; a file that appears afterwards (nginx
   * started after watchcat, or a rotation) must be read from byte 0 or its first requests are
   * lost silently.
   */
  private attaching = true;

  constructor(
    private readonly path: string,
    options: LogTailerOptions = {},
  ) {
    super();
    this.pollMs = options.pollMs ?? 1_000;
    this.fromStart = options.fromStart ?? false;
  }

  start(): void {
    this.stopped = false;
    this.attaching = true;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.reading || this.stopped) return;
    this.reading = true;

    try {
      const stats = await stat(this.path);
      this.missingReported = false;

      if (this.attaching) {
        // The log already existed when we attached: start at its end so a watchcat restart
        // does not replay the whole file.
        this.attaching = false;
        this.inode = stats.ino;
        this.position = this.fromStart ? 0 : stats.size;
      } else if (this.inode === null || stats.ino !== this.inode) {
        this.inode = stats.ino;
        this.position = 0;
        this.resetBuffers();
        this.emit('rotate');
      } else if (stats.size < this.position) {
        this.position = 0;
        this.resetBuffers();
        this.emit('rotate');
      }

      if (stats.size > this.position) await this.readTo(stats.size);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // The file can legitimately be absent at startup, or between a rotation and the first
        // new write. Either way there is no history to skip, so read it from the start.
        this.attaching = false;
        this.inode = null;
        this.position = 0;
        if (!this.missingReported) {
          this.missingReported = true;
          this.emit('missing', this.path);
        }
      } else {
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.reading = false;
    }
  }

  private async readTo(end: number): Promise<void> {
    const handle = await open(this.path, 'r');
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);

    try {
      while (this.position < end && !this.stopped) {
        const want = Math.min(CHUNK_SIZE, end - this.position);
        const { bytesRead } = await handle.read(buffer, 0, want, this.position);
        if (bytesRead === 0) break;
        this.position += bytesRead;
        // StringDecoder holds back a trailing partial multi-byte character until its rest arrives.
        this.consume(this.decoder.write(buffer.subarray(0, bytesRead)));
      }
    } finally {
      await handle.close();
    }
  }

  private consume(text: string): void {
    this.carry += text;
    if (this.carry.length > MAX_CARRY_BYTES) {
      this.emit(
        'error',
        new Error(`dropped ${this.carry.length} bytes without a newline from ${this.path}`),
      );
      this.carry = '';
      return;
    }

    let newlineAt = this.carry.indexOf('\n');
    while (newlineAt !== -1) {
      const line = this.carry.slice(0, newlineAt).replace(/\r$/, '');
      this.carry = this.carry.slice(newlineAt + 1);
      if (line.length > 0) this.emit('line', line);
      newlineAt = this.carry.indexOf('\n');
    }
  }

  private resetBuffers(): void {
    this.decoder = new StringDecoder('utf8');
    this.carry = '';
  }
}
