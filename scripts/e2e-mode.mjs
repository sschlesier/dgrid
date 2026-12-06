// Decisions the E2E runner makes about background mode, kept pure so they can be tested.

// Local macOS runs keep the app under test in the background; CI, other platforms and
// `--headed` runs show and focus its windows.
export function isBackgroundRun({ platform, isCi, isHeaded }) {
  return platform === 'darwin' && !isCi && !isHeaded;
}

// Describes how a background run broke its promise, from the focus watcher's counts, or
// returns null when the run was clean and the watcher actually saw the app's windows.
export function describeFocusProblem(result) {
  if (result.frontmostSamples > 0) {
    return `Background mode violated: the app was the frontmost application in ${result.frontmostSamples} of ${result.samples} samples.`;
  }
  if (result.coverSamples > 0) {
    return `Background mode violated: an app window was above another app's window in ${result.coverSamples} of ${result.samples} samples.`;
  }
  if (result.windowSamples === 0) {
    return 'Background focus check never saw an app window, so it proved nothing.';
  }
  return null;
}
