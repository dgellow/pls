/**
 * CLI output formatting.
 *
 * Consistent, scannable output with prefixes.
 */

import { bold, cyan, green, red, setColorEnabled, yellow } from '@std/fmt/colors';
import { dirname } from '@std/path';
import type { Commit } from '../domain/types.ts';
import { PlsError } from '../lib/error.ts';
import * as runtime from '../lib/runtime.ts';

export { bold, cyan, green, red, yellow };

/**
 * Turn colours off when NO_COLOR is set and not empty (https://no-color.org),
 * as Deno does. @std/fmt/colors reads NO_COLOR only on Deno (Deno.noColor), so
 * pls applies it itself: the binaries run on Node.
 */
export function applyNoColor(): void {
  const noColor = runtime.env('NO_COLOR');
  setColorEnabled(noColor === undefined || noColor === '');
}

// When this module loads: the help texts are coloured as their modules load,
// and every module that colours text imports this one, so it loads first.
applyNoColor();

/**
 * Print section header.
 */
export function header(text: string): void {
  console.log(bold(text));
  console.log();
}

/**
 * Print info line.
 */
export function info(label: string, value: string): void {
  console.log(`${label}: ${cyan(value)}`);
}

/**
 * Print success message.
 */
export function success(message: string): void {
  console.log(green(`✅ ${message}`));
}

/**
 * Print warning message.
 */
export function warn(message: string): void {
  console.log(yellow(`⚠️  ${message}`));
}

/**
 * Print error message.
 */
export function error(message: string, details?: string): void {
  console.error(red(`❌ ${message}`));
  if (details) {
    console.error(red(`   ${details}`));
  }
}

/**
 * Print dry run notice.
 */
export function dryRun(): void {
  console.log();
  console.log(yellow('DRY RUN — use --execute to apply changes'));
  console.log();
}

/**
 * Print version bump.
 */
export function versionBump(from: string, to: string, type: string): void {
  console.log(`Version: ${cyan(from)} → ${green(to)} (${type})`);
}

/**
 * Print file changes.
 */
export function fileChanges(files: Map<string, string>): void {
  console.log();
  console.log('Files to update:');
  for (const [path] of files) {
    console.log(`  ${cyan(path)}`);
  }
}

/**
 * Print commits.
 */
export function commits(count: number): void {
  console.log(`Commits: ${green(String(count))}`);
}

/**
 * Print the manifests of workspace members that get the release version.
 * Prints nothing outside a workspace.
 */
export function workspaceManifests(paths: string[]): void {
  if (paths.length === 0) return;
  info('Workspace members', paths.join(', '));
}

/**
 * Warn about commits without a Conventional Commits type, which count as
 * patch changes, and list them. Prints nothing when there are none.
 */
export function untypedCommits(commits: Commit[], hint?: string): void {
  if (commits.length === 0) return;
  const subject = commits.length === 1
    ? '1 commit has no Conventional Commits type (feat:, fix:, ...) and counts'
    : `${commits.length} commits have no Conventional Commits type (feat:, fix:, ...) and count`;
  warn(`${subject} as a patch change:`);
  for (const commit of commits) {
    console.log(`   ${commit.rev.slice(0, 7)} ${commit.description}`);
  }
  if (hint) console.log(`   ${hint}`);
}

/**
 * Print PR info.
 */
export function pr(url: string): void {
  console.log();
  success(`Release PR: ${url}`);
}

/**
 * Print release info.
 */
export function release(tag: string, url?: string | null): void {
  console.log();
  success(`Released ${tag}`);
  if (url) {
    console.log(`   ${url}`);
  }
}

/**
 * Print help text.
 */
export function help(text: string): void {
  console.log(text);
}

/**
 * What a failed command writes to its --json-output file, so that a program
 * running pls reads the failure from the file and not from the printed text.
 * `code` is the PlsError code (UNEXPECTED_ERROR for anything else), and
 * `details` its structured facts.
 */
export interface JsonError {
  error: { code: string; message: string; details: Record<string, unknown> | null };
}

export function jsonError(error: unknown): JsonError {
  if (error instanceof PlsError) {
    return { error: { code: error.code, message: error.message, details: error.details ?? null } };
  }
  return {
    error: {
      code: 'UNEXPECTED_ERROR',
      message: error instanceof Error ? error.message : String(error),
      details: null,
    },
  };
}

/**
 * Write structured JSON output to a file.
 */
export async function writeJsonOutput(
  path: string,
  data: unknown,
): Promise<void> {
  try {
    // The directory may not exist yet: a CI step often names a fresh one.
    await runtime.ensureDir(dirname(path));
    await runtime.writeTextFile(path, JSON.stringify(data, null, 2) + '\n');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlsError(
      `Could not write the JSON result to "${path}": ${reason}\n` +
        `The command itself has finished: what it did is done, and only this file is missing. ` +
        `Check that the path can be written.`,
      'JSON_OUTPUT_FAILED',
    );
  }
}
