/**
 * Changelog generation - convert commits to markdown.
 *
 * Pure functions, no I/O.
 *
 * One rendering of a release serves CHANGELOG.md and the release PR, so the
 * PR shows what gets merged. The PR adds a reference to each entry's commit,
 * in the form its code host links (DescriptionFormat.commitReference).
 */

import type { Commit, CommitType, VersionBump } from './types.ts';
import type { RevisionId } from './vcs.ts';
import { groupByType } from './commits.ts';

/** Section headings for commit types */
const TYPE_LABELS: Record<CommitType, string> = {
  feat: 'Features',
  fix: 'Bug Fixes',
  perf: 'Performance Improvements',
  refactor: 'Code Refactoring',
  docs: 'Documentation',
  style: 'Styles',
  test: 'Tests',
  build: 'Build System',
  ci: 'CI',
  chore: 'Chores',
  revert: 'Reverts',
};

/** Section heading for commits without a type (see Commit.type) */
export const UNTYPED_LABEL = 'Other Changes';

/**
 * Order of the changelog sections. Commits without a type come after the
 * changes users see and before the internal ones: they can be anything,
 * features included.
 */
export const SECTION_ORDER: ReadonlyArray<CommitType | null> = [
  'feat',
  'fix',
  'perf',
  null,
  'refactor',
  'docs',
  'style',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
];

/** Text that refers to the commit `rev` in the output being written. */
export type CommitReference = (rev: RevisionId) => string;

/**
 * Format a single commit for changelog.
 * @param inBreakingSection Whether this is shown in the dedicated breaking changes section
 */
function formatCommit(
  commit: Commit,
  inBreakingSection: boolean,
  reference: CommitReference | undefined,
): string {
  const scope = commit.scope ? `**${commit.scope}:** ` : '';
  // Only show breaking prefix if not already in breaking section
  const breaking = commit.breaking && !inBreakingSection ? '⚠️ BREAKING: ' : '';
  const ref = reference ? ` (${reference(commit.rev)})` : '';
  return `- ${breaking}${scope}${commit.description}${ref}`;
}

/**
 * Generate changelog section for a commit type.
 */
function formatSection(
  type: CommitType | null,
  commits: Commit[],
  reference: CommitReference | undefined,
): string {
  const label = type === null ? UNTYPED_LABEL : TYPE_LABELS[type];
  const items = commits.map((c) => formatCommit(c, false, reference)).join('\n');
  return `### ${label}\n\n${items}`;
}

/**
 * The changelog entries of a version bump, by section, without the version
 * heading. With `reference`, each entry ends with a reference to its commit.
 */
export function generateChangelog(bump: VersionBump, reference?: CommitReference): string {
  const sections: string[] = [];

  // Group commits by type
  const groups = groupByType(bump.commits);

  // Breaking changes first (special section)
  const breakingCommits = bump.commits.filter((c) => c.breaking);
  if (breakingCommits.length > 0) {
    const items = breakingCommits.map((c) => formatCommit(c, true, reference)).join('\n');
    sections.push(`### ⚠️ Breaking Changes\n\n${items}`);
  }

  // Other sections in order
  for (const type of SECTION_ORDER) {
    const commits = groups.get(type);
    if (!commits || commits.length === 0) continue;

    // Skip breaking commits (already shown)
    const nonBreaking = commits.filter((c) => !c.breaking);
    if (nonBreaking.length === 0) continue;

    sections.push(formatSection(type, nonBreaking, reference));
  }

  return sections.join('\n\n');
}

/**
 * The CHANGELOG.md entry of a version bump: its `## version` heading and the
 * entries. Commit bodies are not part of it; the commits hold them.
 */
export function generateReleaseNotes(bump: VersionBump): string {
  const header = `## ${bump.to}`;
  const body = generateChangelog(bump);
  return body ? `${header}\n\n${body}` : header;
}

/**
 * Generate commit list (simple format for tag messages).
 */
export function generateCommitList(commits: Commit[]): string {
  return commits
    .map((c) => {
      if (c.type === null) return `- ${c.description}`;
      const scope = c.scope ? `(${c.scope})` : '';
      return `- ${c.type}${scope}: ${c.description}`;
    })
    .join('\n');
}

/**
 * The entry for `version` in a CHANGELOG.md: its `## version` heading and
 * everything up to the next entry. Null if the file has no such entry.
 */
export function extractChangelogEntry(changelog: string, version: string): string | null {
  const lines = changelog.split('\n');
  const start = lines.findIndex((line) => line.trimEnd() === `## ${version}`);
  if (start === -1) return null;

  let end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  if (end === -1) end = lines.length;

  return lines.slice(start, end).join('\n').trimEnd();
}

/**
 * The same changelog entry under another version's heading.
 */
export function retitleChangelogEntry(entry: string, version: string): string {
  const lines = entry.split('\n');
  lines[0] = `## ${version}`;
  return lines.join('\n');
}
