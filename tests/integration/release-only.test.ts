// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/release-only.sh');

const packageJson = (version: string, svelte = '1.0.0') =>
  JSON.stringify({ version, dependencies: { svelte } });
const lockfile = (version: string, svelte = '1.0.0') =>
  JSON.stringify({
    version,
    packages: { '': { version }, 'node_modules/svelte': { version: svelte } },
  });
const cargoToml = (version: string, dependency = '1') =>
  `[package]\nname = "dgrid"\nversion = "${version}"\n\n[dependencies.serde]\nversion = "${dependency}"\n`;

const base: Record<string, string> = {
  'CHANGES.md': 'changes\n',
  'package.json': packageJson('1.0.0'),
  'package-lock.json': lockfile('1.0.0'),
  'src-tauri/tauri.conf.json': JSON.stringify({ version: '1.0.0', productName: 'DGrid' }),
  'src-tauri/Cargo.toml': cargoToml('1.0.0'),
  'src-tauri/Cargo.lock': 'lock\n',
};

const bump: Record<string, string> = {
  'package.json': packageJson('1.0.1'),
  'package-lock.json': lockfile('1.0.1'),
  'src-tauri/tauri.conf.json': JSON.stringify({ version: '1.0.1', productName: 'DGrid' }),
  'src-tauri/Cargo.toml': cargoToml('1.0.1'),
  'src-tauri/Cargo.lock': 'regenerated\n',
};

describe('release-only.sh', () => {
  let repo: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();

  const commit = (files: Record<string, string>) => {
    for (const [file, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), contents);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };

  const releaseOnly = (changes: Record<string, string>) => {
    const before = git('rev-parse', 'HEAD');
    const after = commit(changes);
    return execFileSync('bash', [script, before, after], {
      cwd: repo,
      encoding: 'utf-8',
    }).trim();
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'dgrid-release-only-'));
    git('init', '-q');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'core.hooksPath', '/dev/null');
    commit(base);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('accepts a version bump', () => {
    expect(releaseOnly(bump)).toBe('true');
  });

  it('accepts a changelog edit', () => {
    expect(releaseOnly({ 'CHANGES.md': 'more changes\n' })).toBe('true');
  });

  it.each<[string, Record<string, string>]>([
    ['a package.json dependency', { 'package.json': packageJson('1.0.0', '2.0.0') }],
    ['a locked dependency', { 'package-lock.json': lockfile('1.0.0', '2.0.0') }],
    ['a Cargo.toml dependency table', { 'src-tauri/Cargo.toml': cargoToml('1.0.0', '2') }],
    [
      'a Cargo.toml rust-version',
      { 'src-tauri/Cargo.toml': cargoToml('1.0.0').replace('\n\n', '\nrust-version = "1.90"\n\n') },
    ],
    ['Cargo.lock without a version bump', { 'src-tauri/Cargo.lock': 'updated\n' }],
    ['a source file', { 'src/main.ts': 'export {};\n' }],
    ['a dependency inside a bump', { ...bump, 'package.json': packageJson('1.0.1', '2.0.0') }],
    ['nothing', {}],
  ])('rejects %s', (_name, changes) => {
    expect(releaseOnly(changes)).toBe('false');
  });
});

describe('install script allow list', () => {
  it('lets only esbuild and mongodb-memory-server run scripts, strictly', () => {
    const { allowScripts } = JSON.parse(readFileSync('package.json', 'utf-8'));

    expect(allowScripts).toEqual({
      esbuild: true,
      'mongodb-memory-server': true,
      edgedriver: false,
      fsevents: false,
      geckodriver: false,
    });
    expect(readFileSync('.npmrc', 'utf-8')).toMatch(/^strict-allow-scripts=true$/m);
  });
});
