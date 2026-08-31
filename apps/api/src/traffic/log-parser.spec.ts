import { describe, expect, it } from 'vitest';
import { createParser, parseClfTime } from './log-parser.js';

const json = createParser('json');
const combined = createParser('combined');

const JSON_LINE = JSON.stringify({
  time: '2026-08-30T12:34:56+09:00',
  host: 'api.example.com',
  method: 'GET',
  uri: '/v1/users?page=2',
  status: '502',
  bytes: '1234',
  rt: '0.482',
  upstream: '172.18.0.4:3000',
});

describe('json parser', () => {
  it('reads every field the documented log_format emits', () => {
    const entry = json(JSON_LINE);
    expect(entry).toMatchObject({
      host: 'api.example.com',
      method: 'GET',
      path: '/v1/users',
      status: 502,
      bytes: 1234,
      latencyMs: 482,
      upstream: '172.18.0.4:3000',
    });
    expect(entry?.at.toISOString()).toBe('2026-08-30T03:34:56.000Z');
  });

  it('keeps the upstream that actually answered after a retry', () => {
    const line = JSON.stringify({ status: '200', upstream: '10.0.0.1:80, 10.0.0.2:80' });
    expect(json(line)?.upstream).toBe('10.0.0.2:80');
  });

  it('treats nginx placeholders as absent rather than as values', () => {
    const line = JSON.stringify({ status: '200', host: '-', upstream: '-', rt: '-' });
    const entry = json(line);
    expect(entry?.host).toBeUndefined();
    expect(entry?.upstream).toBeUndefined();
    expect(entry?.latencyMs).toBeUndefined();
  });

  it('rejects lines it cannot use instead of inventing a status', () => {
    expect(json('not json at all')).toBeNull();
    expect(json('{"broken":')).toBeNull();
    expect(json(JSON.stringify({ host: 'x' }))).toBeNull();
  });
});

describe('combined parser', () => {
  const line =
    '192.0.2.10 - - [30/Aug/2026:12:34:56 +0900] "GET /health?deep=1 HTTP/1.1" 200 612 ' +
    '"-" "curl/8.4.0"';

  it('extracts what the combined format carries', () => {
    expect(combined(line)).toMatchObject({
      method: 'GET',
      path: '/health',
      status: 200,
      bytes: 612,
    });
  });

  it('has no host, upstream or latency to report', () => {
    const entry = combined(line);
    expect(entry?.host).toBeUndefined();
    expect(entry?.upstream).toBeUndefined();
    expect(entry?.latencyMs).toBeUndefined();
  });

  it('handles a missing body size', () => {
    const noBytes = '192.0.2.10 - - [30/Aug/2026:12:34:56 +0000] "HEAD / HTTP/1.1" 304 -';
    expect(combined(noBytes)?.bytes).toBe(0);
  });

  it('returns null for a line in a different format', () => {
    expect(combined(JSON_LINE)).toBeNull();
  });
});

describe('parseClfTime', () => {
  it('applies the timezone offset', () => {
    expect(parseClfTime('30/Aug/2026:12:34:56 +0900')?.toISOString()).toBe(
      '2026-08-30T03:34:56.000Z',
    );
    expect(parseClfTime('30/Aug/2026:12:34:56 -0500')?.toISOString()).toBe(
      '2026-08-30T17:34:56.000Z',
    );
  });

  it('rejects garbage', () => {
    expect(parseClfTime('yesterday')).toBeNull();
    expect(parseClfTime('30/Xxx/2026:12:34:56 +0000')).toBeNull();
  });
});
