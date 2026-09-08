import { open, stat } from 'node:fs/promises';

/** Most a single request will carry. Bounds both the agent's memory and the response body. */
export const MAX_CHUNK_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

export interface LogChunk {
  path: string;
  /** Where this read actually started, which differs from the request after a rotation. */
  offset: number;
  /** Where to resume: the byte after the last complete line returned. */
  nextOffset: number;
  /** Current size of the file. `nextOffset < size` means more is waiting. */
  size: number;
  lines: string[];
  /** The file shrank below the requested offset, so reading restarted from the beginning. */
  rotated: boolean;
  /** A line longer than `MAX_CHUNK_BYTES` was skipped rather than stall the stream forever. */
  skippedOversizedLine: boolean;
}

/**
 * Splits a byte range into complete lines.
 *
 * Cutting at the last newline is what makes this safe for UTF-8: `0x0a` never appears inside a
 * multi-byte sequence, so the prefix up to a newline is always a whole number of characters.
 * Decoding the raw chunk instead would corrupt whatever character straddles the boundary.
 */
export function splitCompleteLines(buffer: Buffer): { lines: string[]; consumed: number } {
  const lastNewline = buffer.lastIndexOf(NEWLINE);
  if (lastNewline === -1) return { lines: [], consumed: 0 };

  const complete = buffer.subarray(0, lastNewline + 1).toString('utf8');
  return {
    lines: complete.split('\n').filter((line) => line !== ''),
    consumed: lastNewline + 1,
  };
}

/**
 * Reads complete log lines starting at `offset`.
 *
 * The agent never looks inside a line. Which web server wrote it, and in what format, is the
 * watchcat server's problem — that is what keeps one agent working for nginx, Apache, or
 * anything else that appends to a file (docs/decisions/0003-agent-access-logs.md).
 */
export async function readLogChunk(
  path: string,
  requestedOffset: number,
  maxBytes = MAX_CHUNK_BYTES,
): Promise<LogChunk> {
  const info = await stat(path);
  const size = info.size;

  // Both rotation styles land here: `copytruncate` shrinks the file, and a rename+reopen leaves
  // a new, shorter one at the same path. Either way the old offset points past the end, and
  // resuming there would silently skip every line written since.
  const rotated = requestedOffset > size;
  const offset = rotated || requestedOffset < 0 ? 0 : requestedOffset;

  if (offset >= size) {
    return { path, offset, nextOffset: offset, size, lines: [], rotated, skippedOversizedLine: false };
  }

  const toRead = Math.min(maxBytes, size - offset);
  const buffer = Buffer.allocUnsafe(toRead);
  const handle = await open(path, 'r');
  let bytesRead: number;
  try {
    ({ bytesRead } = await handle.read(buffer, 0, toRead, offset));
  } finally {
    await handle.close();
  }

  const { lines, consumed } = splitCompleteLines(buffer.subarray(0, bytesRead));

  // No newline in a full buffer means a single line longer than the cap. Advancing past it
  // loses that line; not advancing loses every line after it, forever.
  if (consumed === 0 && bytesRead === maxBytes) {
    return {
      path,
      offset,
      nextOffset: offset + bytesRead,
      size,
      lines: [],
      rotated,
      skippedOversizedLine: true,
    };
  }

  return {
    path,
    offset,
    nextOffset: offset + consumed,
    size,
    lines,
    rotated,
    skippedOversizedLine: false,
  };
}
