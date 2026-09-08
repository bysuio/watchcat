import { describe, expect, it } from 'vitest';
import { bandFor, pollsToSustain, SustainTracker } from './thresholds.js';

describe('bandFor', () => {
  const thresholds = { warnPercent: 80, criticalPercent: 90 };

  it('places a reading in the right band', () => {
    expect(bandFor(79.9, thresholds)).toBe('ok');
    expect(bandFor(80, thresholds)).toBe('warning');
    expect(bandFor(89.9, thresholds)).toBe('warning');
    expect(bandFor(90, thresholds)).toBe('critical');
    expect(bandFor(100, thresholds)).toBe('critical');
  });

  it('lets critical win when the two thresholds are the same', () => {
    expect(bandFor(80, { warnPercent: 80, criticalPercent: 80 })).toBe('critical');
  });
});

describe('pollsToSustain', () => {
  it('alerts on the first reading when no window is configured', () => {
    expect(pollsToSustain(0, 60)).toBe(1);
  });

  it('rounds up so the window is never cut short', () => {
    expect(pollsToSustain(5, 60)).toBe(5);
    // 5 minutes at 90s per poll is 3.33 polls; 3 would alert at 4m30s.
    expect(pollsToSustain(5, 90)).toBe(4);
  });

  it('never asks for less than one poll', () => {
    expect(pollsToSustain(1, 3600)).toBe(1);
  });
});

describe('SustainTracker', () => {
  it('alerts only once the streak reaches the requirement', () => {
    const tracker = new SustainTracker();
    expect(tracker.record('cpu', 'warning', 3)).toBe(false);
    expect(tracker.record('cpu', 'warning', 3)).toBe(false);
    expect(tracker.record('cpu', 'warning', 3)).toBe(true);
  });

  it('keeps alerting while the condition holds', () => {
    const tracker = new SustainTracker();
    tracker.record('cpu', 'critical', 1);
    expect(tracker.record('cpu', 'critical', 1)).toBe(true);
  });

  it('resets the streak as soon as a reading comes back in band', () => {
    const tracker = new SustainTracker();
    tracker.record('cpu', 'warning', 3);
    tracker.record('cpu', 'warning', 3);
    expect(tracker.record('cpu', 'ok', 3)).toBe(false);
    expect(tracker.streak('cpu')).toBe(0);
    expect(tracker.record('cpu', 'warning', 3)).toBe(false);
  });

  it('counts an escalation from warning to critical on the same streak', () => {
    const tracker = new SustainTracker();
    tracker.record('cpu', 'warning', 3);
    tracker.record('cpu', 'warning', 3);
    expect(tracker.record('cpu', 'critical', 3)).toBe(true);
  });

  it('forgets keys that are no longer watched', () => {
    const tracker = new SustainTracker();
    tracker.record('a:cpu', 'warning', 5);
    tracker.record('b:cpu', 'warning', 5);
    tracker.retain(new Set(['a:cpu']));
    expect(tracker.streak('a:cpu')).toBe(1);
    expect(tracker.streak('b:cpu')).toBe(0);
  });
});
