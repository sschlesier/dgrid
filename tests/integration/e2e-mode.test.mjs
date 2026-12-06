import { describe, expect, it } from 'vitest';
import { describeFocusProblem, isBackgroundRun } from '../../scripts/e2e-mode.mjs';

describe('isBackgroundRun', () => {
  it('is on for a local macOS run', () => {
    expect(isBackgroundRun({ platform: 'darwin', isCi: false, isHeaded: false })).toBe(true);
  });

  it('is off for a headed macOS run', () => {
    expect(isBackgroundRun({ platform: 'darwin', isCi: false, isHeaded: true })).toBe(false);
  });

  it('is off for a CI run on macOS', () => {
    expect(isBackgroundRun({ platform: 'darwin', isCi: true, isHeaded: false })).toBe(false);
  });

  it.each(['linux', 'win32'])('is off on %s', (platform) => {
    expect(isBackgroundRun({ platform, isCi: false, isHeaded: false })).toBe(false);
  });
});

describe('describeFocusProblem', () => {
  const clean = { samples: 100, windowSamples: 40, frontmostSamples: 0, coverSamples: 0 };

  it('reports nothing for a clean run', () => {
    expect(describeFocusProblem(clean)).toBeNull();
  });

  it('reports the app being frontmost', () => {
    expect(describeFocusProblem({ ...clean, frontmostSamples: 3 })).toContain(
      'frontmost application in 3 of 100 samples'
    );
  });

  it('reports a window above another app', () => {
    expect(describeFocusProblem({ ...clean, coverSamples: 2 })).toContain(
      "above another app's window in 2 of 100 samples"
    );
  });

  it('accepts a run in which the watcher saw a single window', () => {
    expect(describeFocusProblem({ ...clean, windowSamples: 1 })).toBeNull();
  });

  it('reports a watcher that never saw a window', () => {
    expect(describeFocusProblem({ ...clean, windowSamples: 0 })).toContain(
      'never saw an app window'
    );
  });
});
