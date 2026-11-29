/**
 * Shared test helpers for integration/e2e tests.
 *
 * Provides createTestRepo(), run() and plsCommand() used across test files.
 */

import { fromFileUrl, isAbsolute } from '@std/path';
import { LocalGit } from '../../src/clients/git/local.ts';

const MAIN = fromFileUrl(new URL('../../src/cli/main.ts', import.meta.url));

/**
 * The pls command that tests which start pls as a process run: the source,
 * with this Deno, or the program named by PLS_COMMAND, a JSON array such as
 * `["/abs/npm/pls-linux-x64/bin/pls"]` or `["node", "/abs/node_modules/@dgellow/pls/pls.js"]`.
 * CI sets it to test the executables that are published.
 */
export function plsCommand(): string[] {
  const configured = Deno.env.get('PLS_COMMAND');
  if (!configured) return [Deno.execPath(), 'run', '-A', MAIN];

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
    if (part.includes('/') && !isAbsolute(part)) {
      throw new Error(`PLS_COMMAND must name files by absolute path: "${part}"`);
    }
  }
  return command;
}

/**
 * Helper to create a test git repository with initial setup.
 */
export async function createTestRepo(): Promise<{
  dir: string;
  git: LocalGit;
  cleanup: () => Promise<void>;
}> {
  const dir = await Deno.makeTempDir({ prefix: 'pls-test-' });

  // Initialize git repo with explicit branch name
  await run(dir, ['git', 'init', '-b', 'main']);

  // Configure git user for commits
  await run(dir, ['git', 'config', 'user.email', 'test@example.com']);
  await run(dir, ['git', 'config', 'user.name', 'Test User']);

  // Disable commit signing (may be enabled globally in some environments)
  await run(dir, ['git', 'config', 'commit.gpgsign', 'false']);
  await run(dir, ['git', 'config', 'tag.gpgsign', 'false']);

  const git = new LocalGit(dir);

  const cleanup = async () => {
    await Deno.remove(dir, { recursive: true });
  };

  return { dir, git, cleanup };
}

/**
 * Run a command in a directory.
 */
export async function run(cwd: string, cmd: string[]): Promise<string> {
  const command = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd,
    stdout: 'piped',
    stderr: 'piped',
  });

  const { code, stdout, stderr } = await command.output();

  if (code !== 0) {
    const error = new TextDecoder().decode(stderr);
    throw new Error(`Command failed: ${cmd.join(' ')}\n${error}`);
  }

  return new TextDecoder().decode(stdout).trim();
}
