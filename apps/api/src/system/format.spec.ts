import { describe, expect, it } from 'vitest';
import { formatBytes, formatUptime } from './format.js';

describe('formatBytes', () => {
  it('uses binary multiples, as df -h does', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 ** 3)).toBe('1.0 GB');
    expect(formatBytes(1024 ** 4)).toBe('1.0 TB');
  });

  it('drops the decimal once it stops carrying information', () => {
    expect(formatBytes(150 * 1024 ** 3)).toBe('150 GB');
  });

  it('does not invent a unit past petabytes', () => {
    expect(formatBytes(1024 ** 6)).toBe('1024 PB');
  });

  it('refuses to format a number that is not one', () => {
    expect(formatBytes(Number.NaN)).toBe('?');
    expect(formatBytes(-1)).toBe('?');
  });
});

describe('formatUptime', () => {
  it('scales the unit to the magnitude', () => {
    expect(formatUptime(0)).toBe('0m');
    expect(formatUptime(90)).toBe('1m');
    expect(formatUptime(3_600 * 3 + 60 * 20)).toBe('3h 20m');
    expect(formatUptime(86_400 * 2 + 3_600 * 3)).toBe('2d 3h');
  });

  it('refuses a number that is not one', () => {
    expect(formatUptime(Number.NaN)).toBe('?');
  });
});
