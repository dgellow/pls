/** Shared helpers for tool adapters: locations and subprocess execution. */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../github/subprocess.ts';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
/** Tool installations and build outputs. Not committed. */
export const cacheDir = `${repoRoot}/sim/.cache`;

export async function run(
  cwd: string,
  argv: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const out = await runProcess(argv[0], argv.slice(1), { cwd, env });
  const stdout = new TextDecoder().decode(out.stdout).trim();
  if (out.code !== 0) {
    const stderr = new TextDecoder().decode(out.stderr).trim();
    throw new Error(`${argv.join(' ')} failed (${out.code})\n${stdout}\n${stderr}`);
  }
  return stdout;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Download a URL to a file with curl, which follows the machine's proxy settings. */
export async function download(url: string, path: string): Promise<void> {
  await run(cacheDir, ['curl', '-fsSL', '--retry', '3', '-o', path, url]);
}

/** Hex SHA-256 of a file. */
export async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}
