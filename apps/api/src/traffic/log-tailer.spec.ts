import { mkdtemp, rm, rename, appendFile, writeFile, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LogTailer } from './log-tailer.js';

const POLL_MS = 25;

/** Resolves once `lines` has reached `count`, or rejects when the deadline passes. */
async function waitFor(lines: string[], count: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (lines.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`expected ${count} line(s), got ${lines.length}: ${JSON.stringify(lines)}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS / 2));
  }
}

describe('LogTailer', () => {
  let dir: string;
  let path: string;
  let tailer: LogTailer;
  let lines: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'watchcat-tail-'));
    path = join(dir, 'access.log');
    lines = [];
  });

  afterEach(async () => {
    tailer?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  function start(): void {
    tailer = new LogTailer(path, { pollMs: POLL_MS });
    tailer.on('line', (line: string) => lines.push(line));
    tailer.start();
  }

  it('starts at the end so a restart does not replay history', async () => {
    await writeFile(path, 'old-1\nold-2\n');
    start();
    await new Promise((r) => setTimeout(r, POLL_MS * 4));
    await appendFile(path, 'new-1\n');

    await waitFor(lines, 1);
    expect(lines).toEqual(['new-1']);
  });

  it('holds a partial line until its newline arrives', async () => {
    await writeFile(path, '');
    start();
    await new Promise((r) => setTimeout(r, POLL_MS * 3));

    await appendFile(path, 'half-a-');
    await new Promise((r) => setTimeout(r, POLL_MS * 3));
    expect(lines).toEqual([]);

    await appendFile(path, 'line\n');
    await waitFor(lines, 1);
    expect(lines).toEqual(['half-a-line']);
  });

  it('follows a rename-and-reopen rotation', async () => {
    await writeFile(path, '');
    start();
    await new Promise((r) => setTimeout(r, POLL_MS * 3));

    await appendFile(path, 'before\n');
    await waitFor(lines, 1);

    await rename(path, `${path}.1`);
    await writeFile(path, 'after\n');

    await waitFor(lines, 2);
    expect(lines).toEqual(['before', 'after']);
  });

  it('recovers from a copytruncate rotation', async () => {
    await writeFile(path, '');
    start();
    await new Promise((r) => setTimeout(r, POLL_MS * 3));

    await appendFile(path, 'first-and-quite-long\n');
    await waitFor(lines, 1);

    await truncate(path, 0);
    await new Promise((r) => setTimeout(r, POLL_MS * 3));
    await appendFile(path, 'short\n');

    await waitFor(lines, 2);
    expect(lines).toEqual(['first-and-quite-long', 'short']);
  });

  it('waits for a log file that does not exist yet', async () => {
    const missing: string[] = [];
    tailer = new LogTailer(path, { pollMs: POLL_MS });
    tailer.on('line', (line: string) => lines.push(line));
    tailer.on('missing', (p: string) => missing.push(p));
    tailer.start();

    await new Promise((r) => setTimeout(r, POLL_MS * 4));
    expect(missing).toEqual([path]);

    await writeFile(path, 'created\n');
    await waitFor(lines, 1);
    expect(lines).toEqual(['created']);
  });

  it('does not split a multi-byte character across reads', async () => {
    await writeFile(path, '');
    start();
    await new Promise((r) => setTimeout(r, POLL_MS * 3));

    const buffer = Buffer.from('요청-완료\n', 'utf8');
    await appendFile(path, buffer.subarray(0, 4));
    await new Promise((r) => setTimeout(r, POLL_MS * 3));
    await appendFile(path, buffer.subarray(4));

    await waitFor(lines, 1);
    expect(lines).toEqual(['요청-완료']);
  });
});
