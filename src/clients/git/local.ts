/**
 * Local git client - wraps git CLI commands.
 *
 * Implements LocalRepo, BranchSyncable, and RemoteDetectable from domain/vcs.ts.
 */

import { dirname, join } from '@std/path';
import type { Commit } from '../../domain/types.ts';
import type { BranchSyncable, LocalRepo, RemoteDetectable } from '../../domain/vcs.ts';
import { parseGitLogWithParents } from './parse.ts';
import { PlsError } from '../../lib/error.ts';
import * as runtime from '../../lib/runtime.ts';

export class LocalGit implements LocalRepo, BranchSyncable, RemoteDetectable {
  /** Set once the history is known to be complete (see ensureFullHistory). */
  private fullHistory = false;

  private cwd: string;

  constructor(cwd: string = runtime.cwd()) {
    this.cwd = cwd;
  }

  /**
   * The client for the repository that contains `dir`, rooted at its top
   * level. pls reads and writes paths relative to the root, so it works the
   * same from any directory of the repository. Outside a repository it stops
   * here, rather than report later that pls was never initialised.
   */
  static async open(dir: string = runtime.cwd()): Promise<LocalGit> {
    const root = await new LocalGit(dir).execSafe(['rev-parse', '--show-toplevel']);
    if (!root) {
      throw new PlsError(
        `Not in a git repository: ${dir}\n` +
          `Run pls from the working tree of a git repository.`,
        'NOT_A_GIT_REPOSITORY',
      );
    }
    return new LocalGit(root);
  }

  /**
   * Execute a git command and return stdout.
   */
  private async exec(args: string[]): Promise<string> {
    let result: runtime.CommandResult;
    try {
      result = await runtime.runCommand('git', args, { cwd: this.cwd });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Deno refuses to start a program it was not given permission for.
      const notAllowed = error instanceof Error &&
        (error.name === 'NotCapable' || error.name === 'PermissionDenied');
      throw new PlsError(
        `Could not start git in ${this.cwd}: ${reason}\n` +
          (notAllowed
            ? `pls needs permission to run git: add --allow-run=git to the deno command.`
            : `Check that git is installed and on your PATH, and that the directory exists.`),
        'GIT_NOT_STARTED',
        { args, cwd: this.cwd },
      );
    }
    const { code, stdout, stderr } = result;

    if (code !== 0) {
      throw new PlsError(
        `Git command failed: git ${args.join(' ')}\n${stderr}`,
        'GIT_ERROR',
        { args, error: stderr },
      );
    }

    return stdout.trim();
  }

  /**
   * Execute git command, returning null on failure instead of throwing.
   */
  private async execSafe(args: string[]): Promise<string | null> {
    try {
      return await this.exec(args);
    } catch (error) {
      // "git answered no" is an answer. "git could not be started" is not:
      // treating it as one would report an empty repository.
      if (error instanceof PlsError && error.code === 'GIT_NOT_STARTED') throw error;
      return null;
    }
  }

  // --- Reading ---

  async readFile(path: string): Promise<string | null> {
    try {
      return await runtime.readTextFile(join(this.cwd, path));
    } catch (error) {
      // "There is no such file" is an answer. A file that is there and cannot
      // be read is not: reported as missing, it sends the user to `pls init`.
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;

      const reason = error instanceof Error ? error.message : String(error);
      throw new PlsError(
        `Could not read ${path}: ${reason}\n` +
          `The path exists in ${this.cwd} but is not a file pls can read. Check what is there and its permissions.`,
        'FILE_READ_FAILED',
      );
    }
  }

  async fileExists(path: string): Promise<boolean> {
    return await runtime.pathExists(join(this.cwd, path));
  }

  async listDirectories(path: string): Promise<string[]> {
    try {
      return await runtime.listDirectories(join(this.cwd, path));
    } catch (error) {
      // No directory there is an answer, as in readFile. One that is there
      // and cannot be read is not: its packages would be left out.
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];

      const reason = error instanceof Error ? error.message : String(error);
      throw new PlsError(
        `Could not list the directories in ${path}: ${reason}\n` +
          `The path exists in ${this.cwd} but is not a directory pls can read. Check its permissions.`,
        'DIRECTORY_READ_FAILED',
        { path },
      );
    }
  }

  // --- Git History ---

  async getCommitsSince(rev: string | null, until?: string): Promise<Commit[]> {
    await this.ensureFullHistory();

    // A repository without commits has no history to list.
    const head = await this.execSafe(['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (!head) return [];

    // The caller may ask about a commit newer than the checkout: the branch
    // moved after this clone was made. Fetch it rather than answer for HEAD.
    if (until && !(await this.revExists(until))) {
      const fetched = await this.execSafe(['fetch', '--quiet', 'origin', until]);
      if (fetched === null || !(await this.revExists(until))) {
        throw new PlsError(
          `Commit ${until.slice(0, 7)} is on the remote but not in this clone, ` +
            `and fetching it failed.\n` +
            `Update the clone (git fetch origin) and run the command again.`,
          'GIT_REVISION_MISSING',
          { rev: until },
        );
      }
    }

    if (rev && !(await this.revExists(rev))) {
      throw new PlsError(
        `Commit ${rev.slice(0, 7)} (the last release) is not in this repository's history, ` +
          `so the changes since then cannot be listed.\n` +
          `Check that the release tag points at a commit on this branch, ` +
          `and that the clone has it: git fetch origin --tags`,
        'GIT_REVISION_MISSING',
        { rev },
      );
    }

    const tip = until ?? 'HEAD';
    const range = rev ? `${rev}..${tip}` : tip;
    const format = '%H%n%P%n%B%n---commit---';

    const output = await this.exec(['log', range, `--format=${format}`]);
    if (!output) return [];

    return parseGitLogWithParents(output);
  }

  /**
   * Make sure the whole history is present.
   *
   * A shallow clone (the default of actions/checkout) holds only the newest
   * commits. Listing changes since the last release, or finding the commit
   * that set a version, would then come back empty or wrong without any
   * error. The missing history is fetched once; if that is not possible the
   * run fails and says how to get a full clone.
   */
  private async ensureFullHistory(): Promise<void> {
    if (this.fullHistory) return;

    const shallow = await this.execSafe(['rev-parse', '--is-shallow-repository']);
    if (shallow === 'true') {
      console.warn(
        '⚠️  Shallow clone: fetching the full history. ' +
          'Set "fetch-depth: 0" on actions/checkout to avoid this extra fetch.',
      );
      try {
        await this.exec(['fetch', '--quiet', '--unshallow', 'origin']);
      } catch (error) {
        const reason = error instanceof PlsError
          ? String((error.details as { error?: string } | undefined)?.error ?? error.message).trim()
          : String(error);
        throw new PlsError(
          `This is a shallow clone, and fetching the missing history failed:\n${reason}\n\n` +
            `pls needs the commits since the last release.\n` +
            `  In GitHub Actions: set "fetch-depth: 0" on actions/checkout\n` +
            `  Locally: git fetch --unshallow`,
          'GIT_SHALLOW_CLONE',
          { reason },
        );
      }
    }

    this.fullHistory = true;
  }

  async getHeadRevision(): Promise<string> {
    return await this.exec(['rev-parse', 'HEAD']);
  }

  async getCommitMessage(ref: string): Promise<string> {
    return await this.exec(['log', '-1', '--format=%B', ref]);
  }

  // --- Tags ---

  async getTagRevision(tag: string): Promise<string | null> {
    // Get the commit revision the tag points to (dereference annotated tags)
    return await this.execSafe(['rev-list', '-1', tag]);
  }

  async getTagMessage(tag: string): Promise<string | null> {
    // Get annotated tag message
    return await this.execSafe(['tag', '-l', '--format=%(contents)', tag]);
  }

  async tagExists(tag: string): Promise<boolean> {
    const result = await this.execSafe(['tag', '-l', tag]);
    return result === tag;
  }

  // --- Writing ---

  async writeFile(path: string, content: string): Promise<void> {
    const fullPath = join(this.cwd, path);
    await runtime.ensureDir(dirname(fullPath));
    await runtime.writeTextFile(fullPath, content);
  }

  async commit(message: string, paths: string[]): Promise<string> {
    // A path the repository ignores stays out of the commit, as it does with
    // any `git add`. check-ignore prints the ignored ones, one per line, and
    // fails when there are none.
    const ignored = await this.execSafe(['check-ignore', '--', ...paths]);
    const skipped = new Set((ignored ?? '').split('\n').filter(Boolean));
    const included = paths.filter((path) => !skipped.has(path));
    if (included.length === 0) {
      throw new PlsError(
        `Nothing to commit: every file of this commit is ignored by .gitignore ` +
          `(${paths.join(', ')}). Remove them from .gitignore, then run the command again.`,
        'NOTHING_TO_COMMIT',
        { paths },
      );
    }

    // `add` so that files git does not know yet are included. `--only` so
    // that the commit holds these paths and not what else is in the index.
    await this.exec(['add', '--', ...included]);
    await this.exec(['commit', '-m', message, '--only', '--', ...included]);

    return await this.getHeadRevision();
  }

  /**
   * Commit everything in the working tree, untracked files included. Not part
   * of LocalRepo: a release never does this. Tests build repositories with it.
   */
  async commitAll(message: string): Promise<string> {
    await this.exec(['add', '-A']);
    await this.exec(['commit', '-m', message]);

    return await this.getHeadRevision();
  }

  async createTag(name: string, message: string): Promise<void> {
    // verbatim: by default git drops the lines of a tag message that start
    // with "#", which are the headings of the changelog in it.
    await this.exec(['tag', '-a', name, '--cleanup=verbatim', '-m', message]);
  }

  async push(ref: string): Promise<void> {
    await this.exec(['push', 'origin', ref]);
  }

  // --- Additional utilities ---

  /**
   * Check if a revision exists in the repository.
   */
  async revExists(rev: string): Promise<boolean> {
    const result = await this.execSafe(['cat-file', '-e', `${rev}^{commit}`]);
    return result !== null;
  }

  /**
   * Search for commit that changed a file to contain a specific string.
   * Used for fallback revision detection when tag is missing.
   */
  async findCommitByContent(
    searchString: string,
    filePath: string,
  ): Promise<string | null> {
    await this.ensureFullHistory();

    const output = await this.execSafe([
      'log',
      '-S',
      searchString,
      '--format=%H',
      '--',
      filePath,
    ]);

    if (!output) return null;

    // Return first (most recent) match
    const lines = output.split('\n').filter((l) => l.trim());
    return lines[0] || null;
  }

  // --- RemoteDetectable ---

  async getRemoteInfo(): Promise<{ owner: string; repo: string } | null> {
    const url = await this.execSafe(['remote', 'get-url', 'origin']);
    if (!url) return null;

    // Parse GitHub URL
    const patterns = [
      /github\.com[:/]([^/]+)\/([^/.]+)/,
    ];

    for (const pattern of patterns) {
      const match = url.match(pattern);
      if (match) {
        return { owner: match[1], repo: match[2] };
      }
    }

    return null;
  }

  // --- BranchSyncable ---

  async fetch(remote = 'origin'): Promise<void> {
    await this.exec(['fetch', remote]);
  }

  async checkoutBranch(branch: string, fromRef: string): Promise<void> {
    await this.exec(['checkout', '-B', branch, fromRef]);
  }

  async rebase(onto: string): Promise<boolean> {
    const result = await this.execSafe(['rebase', onto]);
    if (result === null) {
      // Rebase failed - abort
      await this.execSafe(['rebase', '--abort']);
      return false;
    }
    return true;
  }

  async pushForceWithLease(remote: string, branch: string): Promise<boolean> {
    const result = await this.execSafe(['push', '--force-with-lease', remote, branch]);
    return result !== null;
  }

  /**
   * Get current branch name.
   */
  async getCurrentBranch(): Promise<string> {
    return await this.exec(['rev-parse', '--abbrev-ref', 'HEAD']);
  }
}
