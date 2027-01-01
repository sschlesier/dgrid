// Checks that background mode is compiled out of release builds: builds the release app and
// verifies its binary holds nothing of the mode, while the debug binary (the control) does.
// Run with `npm run check:release-no-background`; `-- --no-build` reuses existing binaries.
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.join(repoRoot, 'src-tauri', 'target');
const releaseBinary = path.join(targetDir, 'release', 'dgrid');
const debugBinary = path.join(targetDir, 'debug', 'dgrid');
const skipBuild = process.argv.includes('--no-build');

// Text that exists in the binary only when the background mode is compiled in.
const markers = ['DGRID_E2E_BACKGROUND', '_setWindowOcclusionDetectionEnabled:'];

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with code ${result.status}`);
  }
}

async function exists(file) {
  return await access(file).then(
    () => true,
    () => false
  );
}

async function missingMarkers(file) {
  const contents = await readFile(file);
  return markers.filter((marker) => !contents.includes(marker));
}

if (!skipBuild) {
  run('npm', ['run', 'tauri', '--', 'build', '--no-bundle', '--ci']);
  if (!(await exists(debugBinary))) {
    run('npm', ['run', 'tauri', '--', 'build', '--debug', '--no-bundle', '--ci']);
  }
}

const problems = [];

const debugMissing = await missingMarkers(debugBinary);
if (debugMissing.length > 0) {
  problems.push(
    `Control failed: the debug binary lacks ${debugMissing.join(', ')}, so this check would pass vacuously.`
  );
}

const releaseMissing = await missingMarkers(releaseBinary);
const releasePresent = markers.filter((marker) => !releaseMissing.includes(marker));
if (releasePresent.length > 0) {
  problems.push(`The release binary contains background mode: ${releasePresent.join(', ')}.`);
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('Release binary has no background mode; the debug binary does.');
