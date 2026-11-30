/**
 * Shared test helpers for integration/e2e tests.
 *
 * Provides createTestRepo(), run(), runProgram(), gitEnvironment() and
 * plsCommand() used across test files. Written against node: APIs, so the
 * tests that use them run on Node and on Deno, on Linux, macOS and Windows.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { LocalGit } from '../../src/clients/git/local.ts';

const MAIN = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));

/**
 * The pls command that tests which start pls as a process run: the source,
 * with Deno, or the program named by PLS_COMMAND, a JSON array such as
 * `["/abs/npm/pls-linux-x64/bin/pls"]` or `["node", "/abs/node_modules/@dgellow/pls/pls.js"]`.
 * CI sets it to test the executables that are published.
 *
 * The source runs on the Deno that runs the tests, or under Node on the
 * `deno` found on PATH.
 */
export function plsCommand(): string[] {
  const configured = process.env.PLS_COMMAND;
  if (!configured) {
    const deno = process.versions.deno === undefined ? 'deno' : process.execPath;
    return [deno, 'run', '-A', MAIN];
  }

  let command: unknown;
  try {
    command = JSON.parse(configured);
  } catch {
    throw new Error(`PLS_COMMAND is not JSON: ${configured}`);
  }
  if (
    !Array.isArray(command) || command.length === 0 ||
    !command.every((part) => typeof part === 'string')
  ) {
    throw new Error(`PLS_COMMAND must be a JSON array of strings: ${configured}`);
  }
  // The tests start pls in other directories than this one.
  for (const part of command) {
    if ((part.includes('/') || part.includes(sep)) && !isAbsolute(part)) {
      throw new Error(`PLS_COMMAND must name files by absolute path: "${part}"`);
    }
  }
  return command;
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
