import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLogChunk, splitCompleteLines } from './logs.js';

describe('splitCompleteLines', () => {
  it('returns whole lines and how many bytes they used', () => {
    expect(splitCompleteLines(Buffer.from('a\nb\n'))).toEqual({ lines: ['a', 'b'], consumed: 4 });
  });

  it('holds back a partial trailing line', () => {
    // `c` has no newline yet: the writer is mid-line, and emitting it would truncate a request.
    expect(splitCompleteLines(Buffer.from('a\nb\nc'))).toEqual({ lines: ['a', 'b'], consumed: 4 });
  });

  it('consumes nothing when no line is complete', () => {
    expect(splitCompleteLines(Buffer.from('partial'))).toEqual({ lines: [], consumed: 0 });
  });

  it('never splits a multi-byte character', () => {
    // Cutting at an arbitrary byte would corrupt the Korean text; cutting at \n cannot.
    const buffer = Buffer.from('한국어 경로\n다음 줄');
    const { lines, consumed } = splitCompleteLines(buffer);
    expect(lines).toEqual(['한국어 경로']);
    expect(buffer.subarray(consumed).toString('utf8')).toBe('다음 줄');
  });

  it('drops blank lines rather than reporting them as records', () => {
    expect(splitCompleteLines(Buffer.from('a\n\nb\n')).lines).toEqual(['a', 'b']);
  });
});

describe('readLogChunk', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'watchcat-logs-'));
    path = join(dir, 'access.log');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads from the start and reports where to resume', async () => {
    await writeFile(path, 'one\ntwo\n');
    const chunk = await readLogChunk(path, 0);
    expect(chunk.lines).toEqual(['one', 'two']);
    expect(chunk.nextOffset).toBe(8);
    expect(chunk.size).toBe(8);
    expect(chunk.rotated).toBe(false);
  });

  it('returns only what is new since the last offset', async () => {
    await writeFile(path, 'one\ntwo\n');
    const first = await readLogChunk(path, 0);
    await appendFile(path, 'three\n');
    const second = await readLogChunk(path, first.nextOffset);
    expect(second.lines).toEqual(['three']);
  });

  it('returns nothing when nothing was appended', async () => {
    await writeFile(path, 'one\n');
    const chunk = await readLogChunk(path, 4);
    expect(chunk.lines).toEqual([]);
    expect(chunk.nextOffset).toBe(4);
  });

  it('restarts from the beginning when the file was truncated in place', async () => {
    await writeFile(path, 'one\ntwo\nthree\n');
    const before = await readLogChunk(path, 0);
    // logrotate copytruncate: same inode, size back to near zero.
    await writeFile(path, 'fresh\n');
    const after = await readLogChunk(path, before.nextOffset);
    expect(after.rotated).toBe(true);
    expect(after.offset).toBe(0);
    expect(after.lines).toEqual(['fresh']);
  });

  it('does not report a rotation when the offset merely sits at the end', async () => {
    await writeFile(path, 'one\n');
    expect((await readLogChunk(path, 4)).rotated).toBe(false);
  });

  it('holds back a line the writer has not finished', async () => {
    await writeFile(path, 'done\nhalf-writ');
    const chunk = await readLogChunk(path, 0);
    expect(chunk.lines).toEqual(['done']);
    // Resuming here re-reads the partial line once it is complete.
    expect(chunk.nextOffset).toBe(5);
  });

  it('stops at the byte cap and says more is waiting', async () => {
    await writeFile(path, 'aaaa\n'.repeat(100));
    const chunk = await readLogChunk(path, 0, 20);
    expect(chunk.lines).toEqual(['aaaa', 'aaaa', 'aaaa', 'aaaa']);
    expect(chunk.nextOffset).toBe(20);
    expect(chunk.size).toBe(500);
    // nextOffset < size is how the caller knows to come back immediately.
    expect(chunk.nextOffset).toBeLessThan(chunk.size);
  });

  it('skips a single line longer than the cap rather than stalling forever', async () => {
    await writeFile(path, `${'x'.repeat(50)}\nafter\n`);
    const chunk = await readLogChunk(path, 0, 10);
    expect(chunk.skippedOversizedLine).toBe(true);
    expect(chunk.lines).toEqual([]);
    // Without advancing, every later line would be unreachable behind this one.
    expect(chunk.nextOffset).toBe(10);
  });

  it('rejects a path that is not there', async () => {
    await expect(readLogChunk(join(dir, 'missing.log'), 0)).rejects.toThrow();
  });
});
