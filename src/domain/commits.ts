/**
 * Commit parsing - convert raw commit data to structured commits.
 *
 * Pure functions, no I/O.
 *
 * NOTE: parseGitLog is in clients/git/parse.ts (git-format-specific).
 */

import type { RevisionId } from './vcs.ts';
import type { Commit, CommitType } from './types.ts';

/** Every CommitType, for checking a parsed type against. */
export const COMMIT_TYPES: readonly CommitType[] = [
  'feat',
  'fix',
  'perf',
  'refactor',
  'docs',
  'style',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
];

// Conventional commit header: type(scope)!: description
const HEADER_REGEX = /^(\w+)(?:\(([^)]+)\))?(!)?: (.+)$/;

// A breaking-change footer (Conventional Commits 1.0.0): the uppercase token
// at the start of a line, then a colon, a space and the description.
// BREAKING-CHANGE is a synonym of BREAKING CHANGE. The words inside a sentence
// are prose and declare nothing.
const BREAKING_FOOTER_REGEX = /^BREAKING[ -]CHANGE: \S/m;

function asCommitType(word: string): CommitType | null {
  const type = word.toLowerCase();
  return COMMIT_TYPES.find((known) => known === type) ?? null;
}

/**
 * Parse a single commit message into structured format.
 *
 * A header whose first word is not a CommitType is not sorted by type, even
 * when it has the shape of one: "core: ..." names a component, as in Go or
 * the Linux kernel, and "core" as a changelog section would say nothing about
 * the change. Such a commit keeps its whole header as the description and
 * has no type. A breaking change it declares, with "!" or a footer, still
 * counts: releasing it as a patch would be the worse mistake.
 */
export function parseCommitMessage(
  rev: RevisionId,
  message: string,
): Commit | null {
  const lines = message.split('\n');
  const header = lines[0]?.trim();
  if (!header) return null;

  const fullBody = lines.slice(1).join('\n').trim();
  const breakingFooter = BREAKING_FOOTER_REGEX.test(fullBody);
  const body = fullBody || null;

  const match = header.match(HEADER_REGEX);
  const type = match ? asCommitType(match[1]) : null;
  const bang = match?.[3] === '!';

  if (!match || type === null) {
    return {
      rev,
      type: null,
      scope: null,
      description: header,
      breaking: bang || breakingFooter,
      body,
      merge: false,
    };
  }

  const [, , scope, , description] = match;

  return {
    rev,
    type,
    scope: scope || null,
    description,
    breaking: bang || breakingFooter,
    body,
    merge: false,
  };
}

/**
 * Commits whose header does not start with a CommitType. pls cannot tell
 * what they change and counts them as patch changes.
 */
export function untypedCommits(commits: Commit[]): Commit[] {
  return commits.filter((c) => c.type === null);
}

/**
 * Filter commits that should trigger a release.
 * Excludes merge commits, release commits, etc.
 */
export function filterReleasableCommits(commits: Commit[]): Commit[] {
  return commits.filter((c) => {
    // Skip release commits
    if (c.description.startsWith('release v')) return false;
    if (c.description.startsWith('chore: release')) return false;

    // Skip merge commits (prefer structured field, fall back to message heuristic)
    if (c.merge) return false;
    if (c.description.startsWith('Merge ')) return false;

    return true;
  });
}

/**
 * Group commits by type for changelog generation.
 */
export function groupByType(commits: Commit[]): Map<CommitType | null, Commit[]> {
  const groups = new Map<CommitType | null, Commit[]>();

  for (const commit of commits) {
    const existing = groups.get(commit.type) || [];
    existing.push(commit);
    groups.set(commit.type, existing);
  }

  return groups;
}
