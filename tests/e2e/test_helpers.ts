/**
 * Shared test helpers for integration/e2e tests.
 *
 * Provides createTestRepo(), run(), runProgram(), gitEnvironment(),
 * plsCommand() and denoExecutable() used across test files. Written against node: APIs, so the
 * tests that use them run on Node and on Deno, on Linux, macOS and Windows.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { LocalGit } from '../../src/clients/git/local.ts';
import { NODE_OPTIONS } from '../../scripts/node_options.ts';

const MAIN = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
/** Where scripts/install_npm_build installs the npm packages scripts/build_npm.ts built. */
const INSTALLED = fileURLToPath(
  new URL('../../.cache/npm-install/app/node_modules/@dgellow/', import.meta.url),
);

/**
 * The pls that tests which start pls as a process run, as PLS_UNDER_TEST
 * chooses:
 *
 * - `source` (the default): src/cli/main.ts, run by the runtime that runs
 *   the tests: Node, with the options pls always runs with on Node
 *   (scripts/node_options.ts), or Deno with every permission.
 * - `npm`: the npm package as scripts/install_npm_build installed it, run by
 *   the Node that runs the tests, as `npx pls` runs it: the wrapper, which
 *   starts this platform's executable, or on macOS x64 runs the bundle.
 * - `executable`: the single executable application of this platform's npm
 *   package, as installed.
 *
 * CI runs the tests in each mode on every platform pls ships for.
 */
export function plsCommand(): string[] {
  const underTest = process.env.PLS_UNDER_TEST ?? 'source';
  switch (underTest) {
    case 'source':
      return process.versions.deno === undefined
        ? [process.execPath, ...NODE_OPTIONS, MAIN]
        : [process.execPath, 'run', '-A', MAIN];
    case 'npm': {
      if (process.versions.deno !== undefined) {
        throw new Error(
          'PLS_UNDER_TEST=npm runs the npm package with the Node that runs the tests. ' +
            'Run them on Node: scripts/test_node.',
        );
      }
      return [process.execPath, installed('pls/pls.js')];
    }
    case 'executable': {
      const platform = `${process.platform}-${process.arch}`;
      if (platform === 'darwin-x64') {
        throw new Error(
          'pls for darwin-x64 has no executable: it runs on the system Node. ' +
            'Test it with PLS_UNDER_TEST=npm.',
        );
      }
      const binary = process.platform === 'win32' ? 'pls.exe' : 'pls';
      return [installed(`pls-${platform}/bin/${binary}`)];
    }
    default:
      throw new Error(`PLS_UNDER_TEST is "${underTest}". Use source, npm or executable.`);
  }
}

/**
 * The Deno to start: the one that runs the tests, or under Node the `deno` on
 * PATH. For the tests of what pls does on Deno, and of what deno fmt does.
 */
export function denoExecutable(): string {
  return process.versions.deno === undefined ? 'deno' : process.execPath;
}

/** A file of the installed npm packages, which must exist. */
function installed(path: string): string {
  const file = join(INSTALLED, path);
  if (!existsSync(file)) {
    throw new Error(
      `${file} does not exist. Build and install the npm packages first: ` +
        'deno run -A scripts/build_npm.ts && scripts/install_npm_build',
    );
  }
  return file;
}

/** A temporary directory, by the path git reports for it (no symbolic link, no short name). */
export async function makeTempDir(prefix: string, parent: string = tmpdir()): Promise<string> {
  return await realpath(await mkdtemp(join(parent, prefix)));
}

/** Remove a directory and everything in it. Retries where a file is briefly held (Windows). */
export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}

/**
 * Helper to create a test git repository with initial setup.
 */
export async function createTestRepo(): Promise<{
  dir: string;
  git: LocalGit;
  cleanup: () => Promise<void>;
}> {
  const dir = await makeTempDir('pls-test-');

  // Initialize git repo with explicit branch name
  await run(dir, ['git', 'init', '-b', 'main']);

  // Configure git user for commits
  await run(dir, ['git', 'config', 'user.email', 'test@example.com']);
  await run(dir, ['git', 'config', 'user.name', 'Test User']);

  // Disable commit signing (may be enabled globally in some environments)
  await run(dir, ['git', 'config', 'commit.gpgsign', 'false']);
  await run(dir, ['git', 'config', 'tag.gpgsign', 'false']);

  // Files as written, on every platform (Windows defaults to CRLF in the working tree).
  await run(dir, ['git', 'config', 'core.autocrlf', 'false']);

  const git = new LocalGit(dir);

  const cleanup = async () => {
    await removeDir(dir);
  };

  return { dir, git, cleanup };
}

export interface ProgramOutput {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a program to its end and collect its output, without a shell. `env`
 * is added to this process's environment, or is all of it with `clearEnv`.
 * Rejects when the program cannot be started.
 */
export function runProgram(
  program: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; clearEnv?: boolean } = {},
): Promise<ProgramOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.clearEnv ? options.env ?? {} : { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    child.stdout.on('data', (chunk: Uint8Array) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Uint8Array) => stderr.push(chunk));
    child.on('error', (error) => {
      reject(new Error(`Could not start ${program} ${args.join(' ')}: ${error.message}`));
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout: decode(stdout), stderr: decode(stderr) });
    });
  });
}

/**
 * Run a command in a directory.
 */
export async function run(cwd: string, cmd: string[]): Promise<string> {
  const { code, stdout, stderr } = await runProgram(cmd[0], cmd.slice(1), { cwd });

  if (code !== 0) {
    throw new Error(`Command failed: ${cmd.join(' ')}\n${stderr}`);
  }

  return stdout.trim();
}

/**
 * An environment for git that reads no configuration of this machine: only
 * `configFile`, written here with a committer and LF line endings. Without
 * prompts, and without a proxy for the simulator at 127.0.0.1.
 */
export async function gitEnvironment(configFile: string): Promise<Record<string, string>> {
  await writeFile(
    configFile,
    '[user]\n\tname = m\n\temail = m@example.com\n[core]\n\tautocrlf = false\n',
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    GIT_CONFIG_GLOBAL: configFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  };
  // What a program needs on Windows to start at all.
  if (process.platform === 'win32') {
    for (const name of ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
  }
  return env;
}

function decode(chunks: Uint8Array[]): string {
  const decoder = new TextDecoder();
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') +
    decoder.decode();
}
